/**
 * 无宿主的接线测试：用假 ctx 跑一遍 apply()，验证
 *  - 可选服务出现/消失时不会炸；
 *  - sidecar 事件被翻译成状态；
 *  - 认证 Provider 只认签名头；
 *  - 配置文件写入走 configEditor 且不动别人的行。
 *
 * 运行：node test/wiring.test.mjs
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'

import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 测试必须落在临时目录：真实 $DSH_HOME 可能已被宿主设置且受沙箱保护。
process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'dsh-tailscale-test-'))

const { apply, Config } = await import('../lib/index.js')
const { defaults } = await import('../lib/config.js')

/** 测试里直接用解包后的配置（宿主给的是 volatile 引用，apply 内部自己解包） */
const plain = (overrides = {}) => ({ ...defaults(), ...overrides })

/**
 * 一个"存在即可执行"的占位文件：接线测试不该要求本机有对应平台的 sidecar 产物
 * （CI 跑 Linux，而 Linux 产物暂不发布）。
 */
function fakeHelper() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-tsnet-helper-'))
  const file = join(dir, process.platform === 'win32' ? 'dsh-tsnet-helper.exe' : 'dsh-tsnet-helper')
  writeFileSync(file, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  return file
}

/** 轮询直到 predicate 成立（默认 5s 上限）：CI 比本机慢得多，固定睡眠必然抖动 */
async function until(predicate, what, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await predicate()) return
    if (Date.now() > deadline) throw new Error(`等待超时：${what}`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

/** 所有创建过的 ctx：用例结束统一回收，避免 sidecar 的轮询定时器把进程挂住 */
const CONTEXTS = []
after(async () => {
  // 倒序回收，但不要原地反转 CONTEXTS —— 用例自己可能已经 dispose 过，
  // 原地反转会让后续用例按错误顺序遍历同一个数组。
  for (const ctx of [...CONTEXTS].reverse()) await ctx.__dispose()
})

/** 最小 cordis ctx：effect / inject / on / logger / webServer */
function makeCtx(services, routes = []) {
  const effects = []
  const injects = []
  const ctx = {
    webServer: {
      getOrigin: () => 'http://127.0.0.1:51234',
      register: (route) => {
        routes.push(route)
        return () => {}
      }
    },
    logger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
    effect: (fn, label) => {
      const dispose = fn()
      effects.push({ dispose, label })
      return dispose
    },
    inject: (deps, callback) => {
      injects.push({ deps, callback })
      return { then: () => {} }
    },
    on: () => () => {}
  }
  // 让插件里 `ctx.inject` 的回调都跑一遍（依赖都存在时）
  ctx.__providers = []
  ctx.__activate = () => {
    for (const { deps, callback } of injects) {
      const scoped = { ...services }
      if (deps.includes('connection.authentication')) scoped['connection.authentication'] = services.authentication
      if (scoped.connection === undefined) scoped.connection = services.connection
      callback(scoped)
    }
  }
  let disposed = false
  ctx.__dispose = async () => {
    if (disposed) return
    disposed = true
    for (const { dispose } of [...effects].reverse()) {
      if (typeof dispose !== 'function') continue
      // 清理必须尽力而为：一个 effect 抛错不能让后面的（尤其 sidecar 停止）漏掉。
      try { await dispose() } catch { /* ignore */ }
    }
  }
  CONTEXTS.push(ctx)
  return ctx
}

/** 记录 spawn 请求并伪造 sidecar 输出的假 subprocess */
function makeSubprocess() {
  const spawned = []
  return {
    spawned,
    spawn(spec) {
      // 一个可按需喂数据的「采集输出」：text 是 sidecar 写出的全部字节
      const out = { text: '', cursor: 0 }
      const reader = {
        readFrom(from) {
          const slice = out.text.slice(from)
          return { text: slice, nextOffset: out.text.length, lossy: false }
        }
      }
      const handle = {
        done: new Promise(() => {}),
        terminate() {},
        waitForExit: async () => true,
        collected: { stdout: reader, stderr: reader },
        emit(line) { out.text += line + '\n' },
        spec
      }
      spawned.push({ spec, handle })
      return handle
    }
  }
}

function makeCredentials() {
  const records = new Map()
  return {
    records,
    async readRecord(key) { return records.get(key) },
    async modifyRecord(key, mutate) {
      const next = await mutate(records.get(key))
      if (next !== undefined) records.set(key, next)
      return records.get(key)
    },
    async deleteRecord(key) { records.delete(key) }
  }
}

function makeAuthentication() {
  const providers = []
  return {
    providers,
    register(provider) {
      providers.push(provider)
      return async () => {
        const index = providers.indexOf(provider)
        if (index >= 0) providers.splice(index, 1)
      }
    },
    authenticate(request) {
      for (const provider of providers) {
        const peer = provider.authenticate(request)
        if (peer !== undefined) return { peer }
      }
      return { rejection: 401 }
    }
  }
}

test('默认配置合法且带默认值', () => {
  const parsed = Config({})
  assert.equal(typeof parsed.enabled, 'object', 'schemastery 把 volatile 字段包成引用')
  const direct = defaults()
  assert.equal(direct.enabled, true)
  assert.equal(direct.hostname, 'dsh')
  assert.equal(direct.mode, 'tls')
  assert.equal(direct.accessMode, 'tailnet')
})

test('apply 在缺失可选服务时也能装载并注册路由', async () => {
  const routes = []
  const ctx = makeCtx({}, routes)
  const plugin = apply(ctx, plain(), { helperPath: fakeHelper() })
  assert.equal(routes.length, 1)
  assert.equal(routes[0].path, '/tailscale')
  assert.equal(routes[0].kind, 'prefix')
  const status = await plugin.status()
  assert.equal(status.enabled, true)
  await ctx.__dispose()
})

test('服务就绪后会 spawn sidecar，并把凭据通过 stdin 传入而非 argv', async () => {
  const routes = []
  const subprocess = makeSubprocess()
  const credentials = makeCredentials()
  const ctx = makeCtx({ subprocess, credentials }, routes)
  const plugin = apply(ctx, plain({ hostname: 'dsh-test' }), { helperPath: fakeHelper() })
  ctx.__activate()
  // 等到首轮 async start() 真正 spawn 出进程（不猜时长）
  await until(() => subprocess.spawned.length > 0, 'sidecar 被 spawn')
  const probe = await plugin.status()
  assert.equal(subprocess.spawned.length, 1, 'phase=' + probe.phase + ' message=' + probe.message)
  const { spec } = subprocess.spawned[0]
  assert.ok(spec.argv[0].includes('dsh-tsnet-helper'))
  assert.ok(spec.argv.includes('--hostname'))
  assert.ok(!spec.argv.join(' ').includes('tskey-'), 'argv 里不能出现密钥')
  const payload = JSON.parse(spec.stdio.stdin.data)
  assert.equal(payload.secret.length, 64)
  assert.equal(payload.authKey, '')
  // 共享密钥落进 credentials，而不是配置文件
  assert.ok(credentials.records.has('tailscale/proxy-secret'))
  await ctx.__dispose()
})

test('认证 Provider 只认签名头，且共享同一个 owner Peer', async () => {
  const routes = []
  const subprocess = makeSubprocess()
  const credentials = makeCredentials()
  const authentication = makeAuthentication()
  const created = []
  const ctx = makeCtx({
    subprocess,
    credentials,
    authentication,
    connection: {
      createPeer: (options) => {
        const peer = { id: 'peer-' + (created.length + 1), ...options, dispose: async () => {} }
        created.push(peer)
        return peer
      }
    }
  }, routes)
  apply(ctx, plain({ accessMode: 'allowlist', allowedLogins: ['me@example.com'] }), { helperPath: fakeHelper() })
  ctx.__activate()
  await until(() => authentication.providers.length === 1, '认证 Provider 注册完成')

  const { createHmac } = await import('node:crypto')
  const secret = credentials.records.get('tailscale/proxy-secret').key
  const issued = String(Math.floor(Date.now() / 1000))
  const sign = (login, node) => createHmac('sha256', secret).update(`${login}\u0000${node}\u0000${issued}`).digest('hex')
  const signed = (login, node) => ({
    headers: {
      'x-dsh-tsnet-user': login,
      'x-dsh-tsnet-node': node,
      'x-dsh-tsnet-issued': issued,
      'x-dsh-tsnet-sig': sign(login, node)
    }
  })

  assert.equal(authentication.providers[0].authenticate({ headers: {} }), undefined)
  assert.equal(
    authentication.providers[0].authenticate({ headers: { 'tailscale-user-login': 'me@example.com' } }),
    undefined,
    '未签名的 Tailscale 头必须被忽略'
  )
  const first = authentication.providers[0].authenticate(signed('me@example.com', 'iphone'))
  assert.ok(first)
  const second = authentication.providers[0].authenticate(signed('me@example.com', 'ipad'))
  assert.equal(first, second, '同一插件实例共用一个 owner Peer')
  assert.equal(
    authentication.providers[0].authenticate(signed('other@example.com', 'iphone')),
    undefined,
    '白名单外的登录名被拒'
  )
  // 篡改登录名但沿用签名
  const tampered = signed('me@example.com', 'iphone')
  tampered.headers['x-dsh-tsnet-user'] = 'evil@example.com'
  assert.equal(authentication.providers[0].authenticate(tampered), undefined)
  await ctx.__dispose()
})

test('三个平台的 sidecar 二进制都已随包提供，命名跟随 Node 的 arch', async () => {
  const { sidecarPath, availableBinaries } = await import('../lib/sidecar.js')
  const { existsSync } = await import('node:fs')
  const expected = [
    ['darwin', 'arm64', 'dsh-tsnet-helper-darwin-arm64'],
    ['darwin', 'x64', 'dsh-tsnet-helper-darwin-x64'],
    ['win32', 'x64', 'dsh-tsnet-helper-windows-x64.exe']
  ]
  for (const [platform, arch, file] of expected) {
    const resolved = sidecarPath(platform, arch)
    assert.ok(resolved.endsWith(file), `${platform}/${arch} 应解析到 ${file}，实际 ${resolved}`)
    assert.ok(existsSync(resolved), `${file} 必须存在`)
  }
  // Linux 暂不提供，但诊断信息要能说明现状
  const linux = sidecarPath('linux', 'x64')
  assert.ok(linux.endsWith('dsh-tsnet-helper-linux-x64'))
  assert.equal(existsSync(linux), false, 'Linux 产物暂不随包提供')
  assert.ok(availableBinaries().length >= 3)
})

test('sidecar 的 Running / NeedsLogin 状态大小写不影响判定', async () => {
  const routes = []
  const subprocess = makeSubprocess()
  const credentials = makeCredentials()
  const ctx = makeCtx({ subprocess, credentials }, routes)
  const plugin = apply(ctx, plain(), { helperPath: fakeHelper() })
  ctx.__activate()
  await until(() => subprocess.spawned.length > 0, 'sidecar 被 spawn')
  const handle = subprocess.spawned[0].handle

  // ready 之后 phase 必须是 running
  handle.emit(JSON.stringify({ type: 'ready', state: 'running', fqdn: 'dsh.example.ts.net', url: 'https://dsh.example.ts.net', version: '0.1.0' }))
  await until(async () => (await plugin.status()).phase === 'running', 'ready 事件把 phase 推到 running')
  let status = await plugin.status()
  assert.equal(status.phase, 'running', 'ready 后应为 running')
  assert.equal(status.fqdn, 'dsh.example.ts.net')

  // 关键回归：sidecar 周期性上报的是 ipn.BackendState（首字母大写），
  // 不能让 phase 掉回 starting，否则面板永远显示「正在连接」。
  handle.emit(JSON.stringify({ type: 'state', state: 'Running', url: 'https://dsh.example.ts.net' }))
  await until(async () => (await plugin.status()).message === '已接入 tailnet', '大写 Running 被正确识别')
  status = await plugin.status()
  assert.equal(status.phase, 'running', '大写 Running 不应把 phase 打回 starting')
  assert.equal(status.message, '已接入 tailnet')

  // NeedsLogin 仍然要如实反映
  handle.emit(JSON.stringify({ type: 'state', state: 'NeedsLogin' }))
  await until(async () => (await plugin.status()).phase === 'starting', 'NeedsLogin 让 phase 回到 starting')
  status = await plugin.status()
  assert.equal(status.phase, 'starting')
  assert.equal(status.message, '需要在浏览器里批准这台设备')
  await ctx.__dispose()
})

test('保存配置会写回 volatile 配置并触发重连', async () => {
  const routes = []
  const subprocess = makeSubprocess()
  const credentials = makeCredentials()
  const edits = []
  const entry = { options: { id: 'tailscale' } }
  const ctx = makeCtx({
    subprocess,
    credentials,
    configEditor: {
      configuration: () => [{ entry, inherited: {}, override: {} }],
      edit: async (target, change) => {
        edits.push(change({ hostname: 'dsh' }, {}))
      }
    }
  }, routes)
  apply(ctx, plain(), { helperPath: fakeHelper() })
  ctx.__activate()
  await until(() => subprocess.spawned.length > 0, 'sidecar 被 spawn')
  const before = subprocess.spawned.length
  const route = routes[0]
  const res = await callRoute(route, 'POST', '/config', { hostname: 'My DSH', port: 8443, mode: 'tls' })
  assert.equal(res.status, 200, JSON.stringify(res.body))
  assert.equal(edits.length, 1)
  assert.equal(edits[0].hostname, 'my-dsh', '节点名会被规范化成 DNS 标签')
  assert.equal(edits[0].port, 8443)
  await until(() => subprocess.spawned.length > before, '配置变化后重启 sidecar')
  await ctx.__dispose()
})

test('来源栅栏拒绝跨站请求', async () => {
  const routes = []
  const subprocess = makeSubprocess()
  const credentials = makeCredentials()
  const ctx = makeCtx({ subprocess, credentials }, routes)
  const plugin = apply(ctx, plain(), { helperPath: fakeHelper() })
  ctx.__activate()
  await until(() => subprocess.spawned.length > 0, 'sidecar 被 spawn')
  // 伪造 sidecar 的 ready 事件，让 allowedOrigins 知道 tailnet authority
  const handle = subprocess.spawned[0].handle
  handle.emit(JSON.stringify({ type: 'ready', state: 'running', fqdn: 'dsh.example.ts.net', url: 'https://dsh.example.ts.net/', version: '0.1.0' }))
  await until(async () => (await plugin.status()).fqdn === 'dsh.example.ts.net', 'ready 事件带上 FQDN')
  const route = routes[0]
  const bad = await callRoute(route, 'GET', '/status', undefined, {
    'sec-fetch-site': 'cross-site'
  })
  assert.equal(bad.status, 403)
  const evilOrigin = await callRoute(route, 'GET', '/status', undefined, {
    host: '127.0.0.1:51234',
    origin: 'http://evil.example'
  })
  assert.equal(evilOrigin.status, 403)
  const good = await callRoute(route, 'GET', '/status', undefined, {
    host: '127.0.0.1:51234',
    origin: 'http://127.0.0.1:51234'
  })
  assert.equal(good.status, 200)
  const proxied = await callRoute(route, 'GET', '/status', undefined, {
    host: '127.0.0.1:51234',
    origin: 'https://dsh.example.ts.net'
  })
  assert.equal(proxied.status, 200, 'sidecar 改写 Host 后 Origin 仍是 ts.net')
  await ctx.__dispose()
})

/** 直接调用路由 handler，模拟 Node 的 req/res */
async function callRoute(route, method, path, body, headers = {}) {
  const req = new EventEmitter()
  req.method = method
  req.url = route.path + path
  req.headers = { host: '127.0.0.1:51234', ...headers }
  // 路由用 `for await (const chunk of req)` 读 body，假 req 必须可异步迭代
  const bodyChunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
  req[Symbol.asyncIterator] = async function* () {
    for (const chunk of bodyChunks) yield chunk
  }
  const chunks = []
  const res = {
    statusCode: 200,
    headers: {},
    writeHead(status, extra) {
      this.statusCode = status
      Object.assign(this.headers, extra ?? {})
      return this
    },
    end(text) {
      if (typeof text === 'string') chunks.push(text)
      this.done?.()
    }
  }
  const done = new Promise(resolve => { res.done = resolve })
  const run = route.handler(req, res)
  await Promise.race([run, done])
  const text = chunks.join('')
  let parsed
  try { parsed = JSON.parse(text) } catch { parsed = undefined }
  return { status: res.statusCode, body: parsed }
}
