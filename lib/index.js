/**
 * dsh-tailscale —— 用内嵌 tsnet 把当前 DSH 接入 tailnet 的 host 插件。
 *
 * 形态要点：
 *  - `inject` 只声明真正必需的 `webServer`：没有 Web GUI 的 profile 里
 *    这个插件没有意义，但也不该把别的东西一起拖下水；
 *  - `subprocess` / `credentials` / `connection.authentication` / `configEditor`
 *    都是**可选**依赖，用 ctx.inject 等它们出现；
 *  - 配置全部 volatile：设置页改完不重启插件，由插件自己决定何时 bounce sidecar；
 *  - sidecar 的 auth key 与共享密钥只进 credentials 记录，永不进 patch 文件、
 *    不进日志、不回浏览器。
 */
import { randomBytes } from 'node:crypto'
import { Config, NS, liveConfig, normalizeConfig, resolveStateDirFrom } from './config.js'
import { verifySidecarIdentity, trustedAuthorityFor, publicUrlFor } from './identity.js'
import { spawnSidecar, backoffDelay, sidecarPath } from './sidecar.js'
import { registerRoutes, UiFailure, ROUTE_PREFIX } from './api.js'

export const name = NS
export const inject = ['webServer']
export { Config }
export { ROUTE_PREFIX }

/** 凭据记录键：值不进配置文件，只能经 credentials 服务读写 */
const SECRET_KEY = 'tailscale/proxy-secret'
const AUTH_KEY_KEY = 'tailscale/auth-key'
const CLIENT_SECRET_KEY = 'tailscale/client-secret'

/** 最多自动重启几次；超过后停在「需人工处理」状态，避免无限风暴 */
const MAX_RESTARTS = 5

export function apply(ctx, config = {}, options = {}) {
  const live = liveConfig(config)
  const logger = makeLogger(ctx)
  const stateDir = () => resolveStateDirFrom({ stateDir: live.stateDir }, process.env)

  /** 可选服务句柄：由 ctx.inject 填充，缺失时为 undefined */
  const services = { subprocess: undefined, credentials: undefined, authentication: undefined, configEditor: undefined, connection: undefined }

  /** 运行状态（对设置页可见的部分） */
  const status = {
    phase: 'idle',        // idle | starting | running | error | stopped
    message: '',
    fqdn: undefined,
    url: undefined,
    ip4: undefined,
    ip6: undefined,
    peers: undefined,
    authUrl: undefined,
    restarts: 0,
    since: undefined,
    helperVersion: undefined,
    binary: undefined
  }

  /** sidecar 二进制路径；测试可经 options.helperPath 覆盖 */
  const helperPath = () => options?.helperPath ?? sidecarPath()

  let generation = 0
  let running
  let restartTimer
  let sharedPeer
  let disposed = false
  let lifecycle = Promise.resolve()
  let preparation = new AbortController()
  const cancelled = Symbol('cancelled startup')
  const mobileListeners = new Set()
  let mobileState = { phase: 'stopped', tailnetIp4: undefined }
  let mobileRevision = 0
  let mobileQueue = Promise.resolve()
  let mobileStarting
  const mobileSnapshot = () => ({ ...mobileState, tailnetIp4: status.phase === 'running' ? status.ip4 : undefined })
  const publishMobile = patch => {
    mobileState = { ...mobileState, ...patch }
    const value = mobileSnapshot()
    for (const listener of mobileListeners) { try { listener(value) } catch {} }
  }
  const failMobile = () => {
    mobileRevision++
    if (mobileState.phase !== 'stopped') {
      const current = running
      // A status failure does not prove the bridge listener has stopped. EOF
      // forces sidecar cleanup; this process cannot be reused until confirmed dead.
      if (current?.mobile) {
        current.mobileInterrupted = true
        if (!current.mobile.closed) current.mobile.close()
      }
      publishMobile({ phase: 'error', port: undefined, error: 'sidecar_unavailable' })
    }
  }
  const enqueueMobile = fn => {
    const result = mobileQueue.then(fn)
    mobileQueue = result.catch(() => {})
    return result
  }
  const mobileService = {
    status: mobileSnapshot,
    subscribe(listener) { mobileListeners.add(listener); return () => mobileListeners.delete(listener) },
    start(input, signal) {
      const revision = mobileRevision
      return enqueueMobile(async () => {
        const { expectedTailnetIp4, port, socketPath, token } = input ?? {}
        if (disposed || signal?.aborted || revision !== mobileRevision) throw new Error('mobile bridge start aborted')
        if (mobileState.phase !== 'stopped' && mobileState.phase !== 'error') throw new Error('mobile bridge already active')
        if (status.phase !== 'running' || status.ip4 !== expectedTailnetIp4 || !running?.mobile || running.mobile.closed || running.mobileInterrupted || process.platform === 'win32') throw new Error('sidecar unavailable or address changed')
        if (!Number.isInteger(port) || port < 1 || port > 65535 || typeof socketPath !== 'string' || !socketPath.startsWith('/') || !/^[a-f0-9]{64}$/.test(token ?? '')) throw new Error('invalid bridge parameters')
        const current = running
        mobileStarting = current
        const abort = () => {
          ++mobileRevision
          current.mobileInterrupted = true
          current.mobile.close()
          failMobile()
        }
        signal?.addEventListener('abort', abort, { once: true })
        publishMobile({ phase: 'starting', port, error: undefined })
        try {
          await current.mobile.command('start', { expectedTailnetIp4, port, socketPath, token })
          if (revision !== mobileRevision || current !== running || status.phase !== 'running' || status.ip4 !== expectedTailnetIp4) throw new Error('sidecar changed during start')
          publishMobile({ phase: 'running', port, error: undefined })
          return mobileSnapshot()
        } catch (error) {
          if (current.mobile.closed) {
            current.mobileInterrupted = true
            try {
              await current.stop()
              if (running === current) {
                running = undefined
                status.phase = 'stopped'
                status.message = '已断开 tailnet'
              }
            } catch (cleanupError) {
              failMobile()
              throw cleanupError
            }
          }
          if (revision === mobileRevision) publishMobile({ phase: 'error', port: undefined, error: 'start_failed' })
          throw error
        } finally {
          signal?.removeEventListener('abort', abort)
          if (mobileStarting === current) mobileStarting = undefined
        }
      })
    },
    stop() {
      ++mobileRevision
      const interrupted = mobileStarting
      const requested = interrupted ?? running
      if (!interrupted && mobileState.phase === 'stopped' && !requested?.mobileInterrupted) return enqueueMobile(async () => {})
      if (interrupted) {
        interrupted.mobileInterrupted = true
        interrupted.mobile.close()
        failMobile()
      }
      return enqueueMobile(async () => {
        const current = requested
        try {
          if (current?.mobileInterrupted || current?.mobile?.closed) {
            await current.stop()
            if (running === current) {
              running = undefined
              status.phase = 'stopped'
              status.message = '已断开 tailnet'
            }
          } else if (current?.mobile) await current.mobile.command('stop')
        } catch (error) {
          failMobile()
          if (current?.mobile?.closed) {
            current.mobileInterrupted = true
            await current.stop()
            if (running === current) {
              running = undefined
              status.phase = 'stopped'
              status.message = '已断开 tailnet'
            }
            publishMobile({ phase: 'stopped', port: undefined, error: undefined })
            return
          }
          throw error
        }
        publishMobile({ phase: 'stopped', port: undefined, error: undefined })
      })
    }
  }

  // 底层凭据服务不一定支持取消；只取消本次等待，并始终观察原 Promise
  // 的结果，避免迟到的 rejection 变成未处理异常。
  const waitForPreparation = (promise, signal) => new Promise((resolve, reject) => {
    if (signal.aborted) {
      Promise.resolve(promise).catch(() => {})
      reject(cancelled)
      return
    }
    const abort = () => { cleanup(); reject(cancelled) }
    const cleanup = () => signal.removeEventListener('abort', abort)
    signal.addEventListener('abort', abort, { once: true })
    Promise.resolve(promise).then(
      value => { cleanup(); resolve(value) },
      error => { cleanup(); reject(error) }
    )
  })

  // 所有启动/停止操作共用队列；拒绝的操作不阻断后续清理。
  const enqueue = (operation) => {
    const result = lifecycle.then(operation)
    lifecycle = result.catch(() => {})
    return result
  }
  const invalidate = () => {
    generation += 1
    preparation.abort()
    preparation = new AbortController()
    if (restartTimer !== undefined) clearTimeout(restartTimer)
    restartTimer = undefined
    return generation
  }

  const log = (message) => logger.info(message)

  /** 把 sidecar 事件翻译成状态 */
  const onEvent = (event) => {
    switch (event.type) {
      case 'state': {
        // sidecar 上报的是 ipn.BackendState（"Running"、"NeedsLogin"…），
        // 大小写与本地枚举不一致，必须先归一化再比较 —— 否则「已上线」会被
        // 下一次状态轮询打回 starting，面板就永远停在「正在连接」。
        const state = typeof event.state === 'string' ? event.state.toLowerCase() : ''
        if (state.length > 0) {
          status.phase = state === 'running' ? 'running' : 'starting'
          status.message = linesForState(state)
          if (state !== 'running') failMobile()
        }
        if (typeof event.url === 'string' && event.url.length > 0) status.url = event.url
        if (typeof event.fqdn === 'string' && event.fqdn.length > 0) status.fqdn = event.fqdn
        break
      }
      case 'ready':
        if (status.ip4 !== undefined && status.ip4 !== event.ip4) failMobile()
        status.phase = 'running'
        status.message = '已接入 tailnet'
        // ready 只在监听器真正 bind 成功后才发；没有 FQDN 说明 tailnet 侧异常。
        status.fqdn = event.fqdn
        status.url = event.url
        status.ip4 = event.ip4
        status.ip6 = event.ip6
        status.peers = event.peers
        status.authUrl = undefined
        status.since = Date.now()
        status.helperVersion = event.version
        publishMobile({})
        log(`tailnet 就绪：${event.url ?? event.fqdn ?? '?'}`)
        void syncHostTrust(generation)
        break
      case 'auth-url':
        failMobile()
        status.authUrl = event.url
        status.phase = 'starting'
        status.message = '等待在浏览器里批准这台设备加入 tailnet'
        log(`需要交互式登录：${event.url}`)
        break
      case 'error':
        failMobile()
        status.phase = 'error'
        status.message = event.message ?? 'sidecar 报错'
        logger.error(`sidecar: ${event.message ?? ''}`)
        break
      case 'log':
        if (typeof event.message === 'string') logger.debug?.(`sidecar: ${event.message}`)
        break
      default:
        break
    }
  }

  /** 启动 sidecar（幂等：重复调用会先停掉旧的） */
  const start = async (reason, mine, signal) => {
    if (disposed || mine !== generation) return
    const subprocess = services.subprocess
    if (subprocess === undefined) {
      status.phase = 'error'
      status.message = '当前 profile 没有 subprocess 服务，无法启动 sidecar'
      return
    }
    const target = ctx.webServer.getOrigin()
    const secret = await ensureSecret(signal)
    if (disposed || mine !== generation) return
    if (secret === undefined) {
      status.phase = 'error'
      status.message = '无法取得共享密钥（当前 profile 没有 credentials 服务）'
      return
    }
    const authKey = await waitForPreparation(readCredential(AUTH_KEY_KEY), signal)
    if (disposed || mine !== generation) return
    const clientSecret = await waitForPreparation(readCredential(CLIENT_SECRET_KEY), signal)
    if (disposed || mine !== generation) return
    secretCache = secret
    if (live.enabled !== true) {
      status.phase = 'stopped'
      status.message = '已关闭接入'
      return
    }

    status.phase = 'starting'
    status.message = `连接到 tailnet（${reason}）`
    status.restarts = reason === 'auto-restart' ? status.restarts + 1 : 0
    status.fqdn = undefined
    status.url = undefined
    status.authUrl = undefined

    try {
      running = spawnSidecar(
        { subprocess, logger, onEvent: event => { if (!disposed && mine === generation) onEvent(event) }, onExit: outcome => onSidecarExit(mine, outcome), onMobileFailure: () => { if (!disposed && mine === generation) failMobile() } },
        {
          target,
          secret,
          authKey,
          clientSecret,
          bin: helperPath(),
          config: { ...normalizeConfig(config), stateDir: stateDir() }
        }
      )
      status.binary = sidecarPath()
    } catch (error) {
      running = undefined
      status.phase = 'error'
      status.message = error instanceof Error ? error.message : String(error)
      logger.error(status.message)
      return
    }

    // 首帧 ready 之前也把 --dir 建好，避免 sidecar 自己 mkdir 时与 0700 冲突。
    status.message = '等待 tailnet 上线'
  }

  const stop = async () => {
    failMobile()
    const current = running
    if (current !== undefined) {
      try {
        await current.stop()
      } catch (error) {
        status.phase = 'error'
        status.message = `停止 sidecar 失败：${messageOf(error)}`
        throw error
      }
      if (running === current) running = undefined
    }
    status.phase = 'stopped'
    status.message = '已断开 tailnet'
    status.fqdn = undefined
    status.url = undefined
    status.authUrl = undefined
  }

  const restart = (reason) => {
    if (disposed) return Promise.resolve()
    const mine = invalidate()
    const signal = preparation.signal
    return enqueue(async () => {
      if (disposed || mine !== generation) return
      await stop()
      if (!disposed && mine === generation) {
        try {
          await start(reason, mine, signal)
        } catch (error) {
          if (error !== cancelled) throw error
        }
      }
    })
  }

  const dispose = () => {
    disposed = true
    invalidate()
    return enqueue(stop)
  }

  /** sidecar 退出后的处理：按配置退避重启 */
  const onSidecarExit = (mine, outcome) => {
    if (disposed || mine !== generation) return
    failMobile()
    if (running?.mobileInterrupted) {
      status.phase = 'stopped'
      status.message = '已断开 tailnet'
      return
    }
    // done 只报告主进程退出（也可能因 provider 故障而拒绝），不能证明
    // 整个托管范围已退出。保留句柄，重启前由 stop/waitForExit 确认。
    if (live.enabled !== true) return
    if (live.restartOnDrop !== true) {
      status.phase = 'error'
      status.message = `sidecar 已退出（code=${String(outcome.exitCode)}），自动重启已关闭`
      return
    }
    if (status.restarts >= MAX_RESTARTS) {
      status.phase = 'error'
      status.message = `sidecar 连续退出 ${status.restarts} 次，已停止自动重启`
      return
    }
    const delay = backoffDelay(status.restarts + 1)
    status.phase = 'starting'
    status.message = `${Math.round(delay / 1000)} 秒后重试连接`
    restartTimer = setTimeout(() => {
      restartTimer = undefined
      void restart('auto-restart').catch(error => logger.error(`自动重启失败：${messageOf(error)}`))
    }, delay)
  }

  // ── 共享密钥与凭据 ──────────────────────────────────────────────────────

  /** 读安装级共享密钥；没有就生成一条 0600 记录 */
  const ensureSecret = async (signal) => {
    const credentials = services.credentials
    if (credentials === undefined) return undefined
    const existing = await waitForPreparation(readRecordValue(SECRET_KEY), signal)
    if (signal.aborted) throw cancelled
    if (typeof existing === 'string' && existing.length >= 32) return existing
    const created = randomBytes(32).toString('hex')
    await waitForPreparation(writeRecordValue(SECRET_KEY, created, signal), signal)
    return created
  }

  const readRecordValue = async (key) => {
    const credentials = services.credentials
    if (credentials === undefined) return undefined
    try {
      const record = await credentials.readRecord(key)
      if (record === undefined) return undefined
      if (record.kind === 'api-key') {
        if (typeof record.key === 'string' && record.key.length > 0) return record.key
        const first = Object.values(record.env ?? {})[0]
        return typeof first === 'string' ? first : undefined
      }
      const payload = record.payload
      if (typeof payload === 'string') return payload
      if (payload !== null && typeof payload === 'object' && typeof payload.value === 'string') return payload.value
      return undefined
    } catch (error) {
      logger.warn(`读取凭据 ${key} 失败：${messageOf(error)}`)
      return undefined
    }
  }

  const writeRecordValue = async (key, value, signal) => {
    const credentials = services.credentials
    if (credentials === undefined) throw new UiFailure('unsupported', '当前 profile 没有 credentials 服务，无法保存密钥')
    await credentials.modifyRecord(key, async () => signal?.aborted ? undefined : ({ kind: 'api-key', key: value }))
  }

  const deleteRecord = async (key) => {
    const credentials = services.credentials
    if (credentials === undefined) return
    await credentials.deleteRecord(key)
  }

  const readCredential = (key) => readRecordValue(key)

  // ── 让 DSH 接受 tailnet authority ──────────────────────────────────────

  /**
   * trustedHosts 与 publicUrl 都是**别人的**配置行，插件只能通过 configEditor 改。
   * 只有拿到 FQDN 之后才知道该写什么，所以放在 sidecar 就绪事件里做。
   */
  const syncHostTrust = async (mine) => {
    const editor = services.configEditor
    const fqdn = status.fqdn
    if (editor === undefined || typeof fqdn !== 'string' || fqdn.length === 0) return
    const authority = trustedAuthorityFor(fqdn, live.port, live.mode)
    const publicUrl = publicUrlFor(fqdn, live.port, live.mode)
    if (authority === undefined || publicUrl === undefined) return
    try {
      const rows = editor.configuration()
      const connectionRow = rows.find(row => row.entry.options.id === 'connection')
      const webRow = rows.find(row => row.entry.options.id === 'web-runtime')
      if (connectionRow !== undefined) {
        const current = Array.isArray(connectionRow.override.trustedHosts) ? connectionRow.override.trustedHosts : []
        if (!current.includes(authority)) {
          await editor.edit(connectionRow.entry, (currentRaw, inherited) => {
            if (disposed || mine !== generation) return currentRaw
            const base = Array.isArray(currentRaw.trustedHosts)
              ? currentRaw.trustedHosts
              : Array.isArray(inherited.trustedHosts) ? inherited.trustedHosts : []
            const merged = [...new Set([...base.filter(v => typeof v === 'string'), authority])]
            return { ...currentRaw, trustedHosts: merged }
          })
          log(`已把 ${authority} 写入 connection.trustedHosts`)
        }
      } else {
        logger.warn('没有找到 connection 配置行，需要手动在 profile patch 里加 trustedHosts')
      }
      if (!disposed && mine === generation && webRow !== undefined && webRow.override.publicUrl !== publicUrl) {
        await editor.edit(webRow.entry, (currentRaw) => disposed || mine !== generation ? currentRaw : ({ ...currentRaw, publicUrl }))
        log(`已把 publicUrl 公告为 ${publicUrl}`)
      }
    } catch (error) {
      logger.warn(`同步 trustedHosts/publicUrl 失败：${messageOf(error)}（可手动写进 profile patch）`)
    }
  }

  // ── 认证 Provider（模式 B：tailnet 身份 → owner Peer） ──────────────────

  /**
   * 注册到 connection.authentication 的验证器。
   *
   * 只认 sidecar 的 HMAC 签名头；命中后返回**同一个**共享 owner Peer，
   * 与 Desktop 宿主用 dsh-desktop-session 换 owner Peer 是同一套机制。
   */
  const authenticate = (request) => {
    if (live.enabled !== true) return undefined
    const secret = secretCache
    if (typeof secret !== 'string' || secret.length === 0) return undefined
    const verdict = verifySidecarIdentity(request, {
      secret,
      allowedLogins: live.accessMode === 'allowlist' ? (live.allowedLogins ?? []) : [],
      allowTagged: live.allowTagged === true
    })
    if (!verdict.ok) {
      if (verdict.reason !== 'unsigned' && verdict.reason !== 'no-identity') {
        log(`拒绝 tailnet 请求：${verdict.reason}`)
      }
      return undefined
    }
    if (sharedPeer === undefined) {
      const connection = services.connection
      if (connection === undefined) return undefined
      sharedPeer = connection.createPeer({ principal: { kind: 'owner' }, interactions: 'answer' })
      ctx.effect(() => () => {
        const peer = sharedPeer
        sharedPeer = undefined
        void peer?.dispose()
      }, 'tailscale: shared owner Peer')
    }
    return sharedPeer
  }

  let secretCache

  // ── 路由与生命周期 ────────────────────────────────────────────────────

  const handlers = {
    /**
     * sidecar 改写 Host 之后，唯一可信的 Origin 是当前 tailnet 的 authority。
     * mode 用 a=FQDN 反推：fqdn 已就绪时端口/传输方式与 sidecar 实际监听一致，
     * 所以这里读配置即可，不额外缓存。
     */
    allowedOrigins: () => {
      const port = live.port
      const authority = status.fqdn === undefined
        ? undefined
        : trustedAuthorityFor(status.fqdn, port, live.mode)
      const origins = []
      if (authority !== undefined) origins.push(authority)
      return origins
    },
    status: async () => await publicStatus(),
    config: () => publicConfig(),
    save: async (body) => saveConfig(body),
    credentials: async (body) => saveCredential(body),
    restart: async () => {
      await restart('manual-restart')
      return await publicStatus()
    },
    generateKey: async () => generateAuthKey(),
    loginUrl: async () => loginUrl()
  }

  const publicStatus = async () => ({
    phase: status.phase,
    message: status.message,
    enabled: live.enabled === true,
    hostname: live.hostname,
    mode: live.mode,
    port: live.port,
    accessMode: live.accessMode,
    allowedLogins: live.allowedLogins ?? [],
    allowTagged: live.allowTagged === true,
    fqdn: status.fqdn,
    url: status.url,
    ip4: status.ip4,
    ip6: status.ip6,
    peers: status.peers,
    authUrl: status.authUrl,
    restarts: status.restarts,
    since: status.since,
    helperVersion: status.helperVersion,
    binary: status.binary,
    hasAuthKey: Boolean(await hasCredential(AUTH_KEY_KEY)),
    hasClientSecret: Boolean(await hasCredential(CLIENT_SECRET_KEY)),
    canEditHostTrust: services.configEditor !== undefined,
    canStoreSecrets: services.credentials !== undefined
  })

  const publicConfig = () => ({
    enabled: live.enabled === true,
    hostname: live.hostname,
    mode: live.mode,
    port: live.port,
    tag: live.tag ?? '',
    accessMode: live.accessMode,
    allowedLogins: live.allowedLogins ?? [],
    allowTagged: live.allowTagged === true,
    restartOnDrop: live.restartOnDrop === true,
    stateDir: live.stateDir ?? ''
  })

  const hasCredential = async (key) => (await readRecordValue(key)) !== undefined

  /** 设置页保存：写回 volatile 配置，再按需重启 sidecar */
  const saveConfig = async (body) => {
    const editor = services.configEditor
    if (editor === undefined) throw new UiFailure('unsupported', '当前 profile 没有 configEditor，无法从界面保存配置')
    const row = editor.configuration().find(item => item.entry.options.id === NS)
    if (row === undefined) throw new UiFailure('unsupported', `找不到配置行 ${NS}`)
    const next = sanitizeConfig(body, publicConfig())
    const before = JSON.stringify(publicConfig())
    await editor.edit(row.entry, currentRaw => ({ ...currentRaw, ...next }))
    const after = JSON.stringify({ ...publicConfig(), ...next })
    if (before !== after) await restartForConfig()
    return await publicStatus()
  }

  const restartForConfig = async () => {
    await restart('config-changed')
  }

  /**
   * 凭据写入。支持 auth key 与 OAuth client secret 两种接入方式：
   *  - authKey：一次性入网密钥（推荐 pre-authorized + reusable）；
   *  - clientSecret：OAuth client secret，sidecar 会自己换 auth key。
   * 也都支持 clear 删除。
   */
  const saveCredential = async (body) => {
    if (services.credentials === undefined) throw new UiFailure('unsupported', '当前 profile 没有 credentials 服务')
    const kind = typeof body.kind === 'string' ? body.kind : ''
    const value = typeof body.value === 'string' ? body.value.trim() : ''
    const clear = body.clear === true
    const key = kind === 'auth-key' ? AUTH_KEY_KEY : kind === 'client-secret' ? CLIENT_SECRET_KEY : undefined
    if (key === undefined) throw new UiFailure('invalid-args', 'kind 必须是 auth-key 或 client-secret')
    if (clear) {
      await deleteRecord(key)
    } else {
      if (value.length === 0) throw new UiFailure('invalid-args', '凭据不能为空')
      if (kind === 'auth-key' && !/^tskey-[A-Za-z0-9-]{8,}$/.test(value)) {
        throw new UiFailure('invalid-args', 'auth key 形如 tskey-auth-xxxx 或 tskey-client-xxxx')
      }
      await writeRecordValue(key, value)
    }
    // 凭据变化一律重启 sidecar：节点可能停在 NeedsLogin，只有重启才会拿新 key
    // 重新入网；已在线时用新 key 也无害（节点状态已在，key 会被忽略）。
    await restartForConfig()
    return { ...(await publicStatus()), changed: kind }
  }

  /**
   * 生成一条 tailnet auth key。
   *
   * 需要 OAuth client secret（tskey-client-…）才能调用控制面 API；
   * 这里只做「用现有凭据换一条新 key」的便利操作，不做任何隐式安装。
   */
  const generateAuthKey = async () => {
    const clientSecret = await readCredential(CLIENT_SECRET_KEY)
    if (clientSecret === undefined) {
      throw new UiFailure('invalid-args', '先在「更多认证方式」里保存 OAuth client secret（tskey-client-…）')
    }
    throw new UiFailure(
      'unsupported',
      '自动签发 auth key 需要 Tailscale OAuth client（并授予 auth_keys 权限），当前版本请到管理台生成后粘贴，或使用设备批准流程'
    )
  }

  /**
   * 给手机用的登录链接。
   *
   * 模式 B 下 tailnet 身份本身就是凭据，所以这里返回的是**公告地址**，
   * 不带任何进程令牌 —— 拿着它的人也必须在同一 tailnet 里。
   */
  const loginUrl = async () => {
    if (typeof status.url !== 'string' || status.url.length === 0) {
      throw new UiFailure('invalid-args', 'sidecar 还没就绪，暂无可用地址')
    }
    return { url: status.url, fqdn: status.fqdn ?? '', requiresTailnet: true }
  }

  // ── 服务发现与效果注册 ────────────────────────────────────────────────

  // 可选服务：逐个 ctx.inject 等待出现。缺失时插件照常运行，只是该能力不可用。
  ctx.inject(['subprocess'], (scoped) => {
    services.subprocess = scoped.subprocess
    // 可选服务可能晚于 apply 就绪：一出现就补一次启动
    scheduleInitialStart()
    return () => { services.subprocess = undefined }
  })
  ctx.inject(['credentials'], (scoped) => {
    services.credentials = scoped.credentials
    scheduleInitialStart()
    return () => { services.credentials = undefined }
  })
  ctx.inject(['configEditor'], (scoped) => {
    services.configEditor = scoped.configEditor
    return () => { services.configEditor = undefined }
  })
  ctx.inject(['connection'], (scoped) => {
    services.connection = scoped.connection
    return () => { services.connection = undefined }
  })
  ctx.inject(['connection.authentication'], (scoped) => {
    const authentication = scoped['connection.authentication']
    if (authentication === undefined) return () => {}
    const dispose = authentication.register({ authenticate })
    services.authentication = authentication
    return () => {
      services.authentication = undefined
      return dispose()
    }
  })

  ctx.effect(() => registerRoutes(ctx.webServer, handlers), 'tailscale: ui routes')
  if (typeof ctx.provide === 'function') ctx.provide('tailscaleMobile', mobileService)

  // 清理必须把 Promise 交回去：cordis 会 await effect 的返回值，
  // 而 stop() 要等 sidecar 真的退出。这里若 `void stop()`，卸载/进程退出时
  // 我们既不知道它何时结束，也让那个 GRACE_MS 兜底定时器继续挂着事件循环。
  ctx.effect(() => dispose, 'tailscale: sidecar lifecycle')

  // 首次启动：依赖可能晚到，所以由 scheduleInitialStart 反复尝试，成功一次即止。
  let initialStarted = false
  let initialPending = false
  function scheduleInitialStart() {
    if (disposed || initialStarted || initialPending) return
    if (services.subprocess === undefined || services.credentials === undefined) return
    initialPending = true
    void (async () => {
      try {
        initialStarted = true
        await restart('initial')
      } catch (error) {
        if (!disposed) {
          status.phase = 'error'
          status.message = `启动 sidecar 失败：${messageOf(error)}`
          logger.error(status.message)
        }
      } finally {
        initialPending = false
      }
    })()
  }
  scheduleInitialStart()

  logger.info(`已装载（${NS}），sidecar=${sidecarPath()}`)
  return { status: () => publicStatus(), restart: async () => { await restartForConfig(); return await publicStatus() } }
}

// ── 小工具 ──────────────────────────────────────────────────────────────

function makeLogger(ctx) {
  let cached
  try {
    cached = typeof ctx.logger === 'function' ? ctx.logger(NS) : undefined
  } catch {
    cached = undefined
  }
  const emit = (level, message) => {
    try {
      const fn = cached?.[level]
      if (typeof fn === 'function') fn.call(cached, message)
    } catch {
      /* 日志失败不能影响插件 */
    }
  }
  return {
    info: message => emit('info', message),
    warn: message => emit('warn', message),
    error: message => emit('error', message),
    debug: message => emit('debug', message)
  }
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/** 把 sidecar 的 BackendState 翻成一句中文，设置页直接显示 */
/** sidecar 的 BackendState 一律按小写匹配，避免大小写差异把状态判错 */
function linesForState(state) {
  switch (String(state ?? '').toLowerCase()) {
    case 'starting': return '正在启动 tailscale 后端'
    case 'needslogin': return '需要在浏览器里批准这台设备'
    case 'needsmachineauth': return '等待管理员在管理台批准'
    case 'stopped': return 'tailscale 已停止'
    case 'running': return '已接入 tailnet'
    default: return String(state ?? '')
  }
}

/** 外部传入的配置只接受已知字段并做类型收敛 */
function sanitizeConfig(body, current) {
  const out = {}
  if (typeof body.hostname === 'string') {
    const value = body.hostname.trim().toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '')
    out.hostname = value.length > 0 ? value.slice(0, 63) : current.hostname
  }
  if (body.mode === 'tls' || body.mode === 'http') out.mode = body.mode
  if (Number.isInteger(body.port) && body.port > 0 && body.port < 65536) out.port = body.port
  if (typeof body.tag === 'string') out.tag = body.tag.trim()
  if (body.accessMode === 'tailnet' || body.accessMode === 'allowlist') out.accessMode = body.accessMode
  if (Array.isArray(body.allowedLogins)) {
    out.allowedLogins = body.allowedLogins
      .filter(value => typeof value === 'string' && value.includes('@'))
      .map(value => value.trim().toLowerCase())
  }
  if (typeof body.allowTagged === 'boolean') out.allowTagged = body.allowTagged
  if (typeof body.restartOnDrop === 'boolean') out.restartOnDrop = body.restartOnDrop
  if (typeof body.enabled === 'boolean') out.enabled = body.enabled
  return out
}
