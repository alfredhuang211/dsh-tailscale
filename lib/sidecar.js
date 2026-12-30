/**
 * sidecar 进程的生命周期：参数拼装、环境清理、stdout 事件解析、退避重启。
 *
 * 为什么用 ctx.subprocess 而不是 node:child_process：
 *  - 它与宿主共用一套托管进程语义（grace、进程组、退出时强制回收），
 *    插件卸载或 DSH 退出时 sidecar 不会变成孤儿进程继续挂在 tailnet 上；
 *  - 它的 stdout/stderr 采集有界，sidecar 的 verbose 日志不会吃掉内存。
 *
 * 与 sidecar 的契约（sidecar/main.go）：
 *  - stdin 收到一行 JSON：{secret, authKey, clientSecret}，读完即关闭；
 *  - stdout 每行一个 JSON 事件，type ∈ ready|state|auth-url|error|log。
 */
import { chmodSync, existsSync, mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createMobileControl } from './mobile-control.js'

/** sidecar 二进制在包内的相对路径（按平台 + 架构命名） */
export function sidecarPath(platform = process.platform, arch = process.arch) {
  const file = `dsh-tsnet-helper-${platform === 'win32' ? 'windows' : platform}-${arch}${platform === 'win32' ? '.exe' : ''}`
  return join(fileURLToPath(new URL('..', import.meta.url)), 'bin', file)
}

/** 采集模式：保留尾部若干字节，够解析事件即可 */
const COLLECT = { maxBytes: 64 * 1024 }
/** HTTP shutdown 与 tsnet.Close 需顺序完成，留足注销节点的宽限期。 */
const GRACE_MS = 20_000

/**
 * 计算 sidecar 的 argv。
 * @param {object} input
 * @param {string} input.target - 本地 DSH origin
 * @param {object} input.config - 归一化后的插件配置
 */
export function buildArgs({ target, config }) {
  const args = [
    '--target', target,
    '--hostname', config.hostname,
    '--dir', config.stateDir,
    '--listen', `:${config.port}`,
    '--mode', config.mode,
    `--allow-tagged=${config.allowTagged === true}`
  ]
  if (typeof config.tag === 'string' && config.tag.length > 0) args.push('--tag', config.tag)
  return args
}

/**
 * 启动一个受管的 sidecar 进程。
 * @param {object} deps
 * @param {object} deps.subprocess - ctx.subprocess
 * @param {object} deps.logger - ({info,warn,error}) 记录器
 * @param {(event: object) => void} deps.onEvent - 逐行事件回调
 * @param {(info: {exitCode: number|null, signal: string|null}) => void} [deps.onExit]
 * @returns {{handle: object, stop: () => Promise<void>}}
 */
export function spawnSidecar(deps, options) {
  const { subprocess, logger, onEvent, onExit, onMobileFailure } = deps
  const { target, config, secret, authKey, clientSecret } = options

  // `bin` 可注入：测试要在没有本平台产物的机器上验证接线，而产品路径
  // 永远按平台决定，注入只影响调用方显式传入的情况。
  const bin = options.bin ?? sidecarPath()
  assertExecutable(bin)
  mkdirSync(config.stateDir, { recursive: true, mode: 0o700 })

  const payload = JSON.stringify({ secret, authKey: authKey ?? '', clientSecret: clientSecret ?? '' })
  const handle = subprocess.spawn({
    argv: [bin, ...buildArgs({ target, config })],
    cwd: config.stateDir,
    graceMs: GRACE_MS,
    stdio: {
      stdin: { data: payload },
      stdout: COLLECT,
      stderr: COLLECT,
      control: 'pipe'
    },
    env: scopedEnv()
  })
  // 管道由 subprocess provider 注入 fd 7 和 DSH_SUBPROCESS_CONTROL；保持写端
  // 存活，进程或宿主退出后 EOF 才触发 sidecar 的父进程存活保护。
  const control = handle.control
  control?.on('error', error => logger.warn(`sidecar 控制管道出错：${error.message}`))
  const mobile = control && process.platform !== 'win32' ? createMobileControl(control, () => onMobileFailure?.()) : undefined

  let cursorOut = 0
  let cursorErr = 0
  const pump = () => {
    const out = drain(handle.collected.stdout, cursorOut, onEvent, logger, 'stdout')
    cursorOut = out
    const err = drainLines(handle.collected.stderr, cursorErr, line => {
      if (line.length === 0) return
      logger.warn(`[sidecar] ${line}`)
    })
    cursorErr = err
  }
  const timer = setInterval(pump, 250)
  // 采集轮询是纯粹的"锦上添花"：不该因为它而让宿主进程无法退出。
  // unref 之后，事件循环不会为了它保持存活；stop() 与 handle 结束时仍会清掉它。
  timer.unref?.()
  // 首帧可能早于第一次轮询；立即泵一次，减少「已就绪但面板还在转」的窗口。
  pump()

  handle.done.then(
    outcome => {
      clearInterval(timer)
      control?.destroy()
      pump()
      logger.info(`sidecar 退出：code=${String(outcome.exitCode)} signal=${String(outcome.signal)}`)
      onExit?.(outcome)
    },
    error => {
      clearInterval(timer)
      control?.destroy()
      logger.error(`sidecar 失败：${error instanceof Error ? error.message : String(error)}`)
      onExit?.({ exitCode: null, signal: null })
    }
  )

  let stopping
  return {
    handle,
    mobile,
    stop: () => stopping ??= (async () => {
      clearInterval(timer)
      let deadline
      const controller = new AbortController()
      try {
        handle.terminate()
        const exited = await Promise.race([
          handle.waitForExit(controller.signal),
          new Promise(resolve => { deadline = setTimeout(() => resolve(false), GRACE_MS + 2000) })
        ])
        if (exited !== true) throw new Error('未能确认 sidecar 已退出')
      } catch (error) {
        logger.warn(`停止 sidecar 时出错：${error instanceof Error ? error.message : String(error)}`)
        throw error
      } finally {
        controller.abort()
        clearTimeout(deadline)
        control?.destroy()
      }
    })().catch(error => { stopping = undefined; throw error })
  }
}

/** 逐行解析 stdout；返回新的字节偏移 */
function drain(reader, from, onEvent, logger, label) {
  return drainLines(reader, from, line => {
    if (line.length === 0) return
    const trimmed = line.startsWith('{') ? line : line.slice(line.indexOf('{'))
    if (trimmed.length === 0) return
    let event
    try {
      event = JSON.parse(trimmed)
    } catch {
      logger.warn(`[sidecar ${label}] 非 JSON 输出：${line.slice(0, 200)}`)
      return
    }
    if (event === null || typeof event !== 'object') return
    onEvent(event)
  })
}

function drainLines(reader, from, onLine) {
  if (reader === undefined || reader === null) return from
  let read
  try {
    read = reader.readFrom(from)
  } catch {
    return from
  }
  if (typeof read?.text !== 'string' || read.text.length === 0) return read?.nextOffset ?? from
  for (const line of read.text.split('\n')) onLine(line.trim())
  return read.nextOffset ?? from
}

/** 只把必要变量交给 sidecar：宿主环境里可能有 API key 等无关凭据 */
function scopedEnv() {
  const keep = ['PATH', 'HOME', 'TMPDIR', 'SSH_AUTH_SOCK', 'LANG', 'LC_ALL', 'TZ']
  const env = {}
  for (const key of keep) {
    const value = process.env[key]
    if (typeof value === 'string' && value.length > 0) env[key] = value
  }
  return env
}

/** npm 解包常丢执行位；缺执行位时补上，缺失文件才是真错误 */
function assertExecutable(path) {
  if (!existsSync(path)) {
    throw new Error(
      `找不到 sidecar 可执行文件：${path}\n`
      + `已随包提供：${availableBinaries().join('、') || '（无）'}\n`
      + `当前是 ${process.platform}/${process.arch}。如需该平台产物，在包目录运行 \`npm run build:sidecar\`（需要 Go 1.27+）。`
    )
  }
  if (process.platform !== 'win32') {
    try {
      chmodSync(path, 0o755)
    } catch {
      /* 只读安装目录时就地失败比报权限错更糟；执行时会给出更准确的错误 */
    }
  }
}

/** 已随包提供的 sidecar 文件名，用于缺失时的诊断信息 */
export function availableBinaries() {
  try {
    return readdirSync(join(fileURLToPath(new URL('..', import.meta.url)), 'bin'))
      .filter(name => name.startsWith('dsh-tsnet-helper-'))
      .sort()
  } catch {
    return []
  }
}

/** 退避表：首败 1s，之后翻倍，最多 5 次 */
export function backoffDelay(attempt) {
  return Math.min(30_000, 1000 * 2 ** Math.max(0, attempt - 1))
}
