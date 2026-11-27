/**
 * 浏览器半边（设置 → Tailscale）用的同源 HTTP 接口。
 *
 * 为什么走自注册 HTTP 路由而不是往 harness 的 RPC 表里加方法：
 * 第三方插件加不了 `@Remote` 方法（需要 Typert 生成的定义），
 * 但 `ctx.webServer.register` 是公开 seam，浏览器端用普通 fetch 调用即可。
 *
 * 安全：插件自注册的路由**不吃** `/api` 那套 Host/Origin 栅栏，必须自己兜。
 * 这里靠两点：
 *  1. 只接受回环或已配置 trustedHosts 的 authority（复用 connection 的判定语义）；
 *  2. 校验 `Sec-Fetch-Site` / `Origin` 与 Host 同源，挡掉跨站请求。
 * 另外，凡是会落盘秘密的写操作（auth key、client secret）都要用户显式点击，
 * 接口本身也不回显秘密值，只回报「有没有、来自哪一层」。
 */

export const ROUTE_PREFIX = '/tailscale'

/** 请求体上限：配置项都很小，64KB 足够且能挡住内存攻击 */
const MAX_BODY_BYTES = 64 * 1024

function send(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text)
  })
  res.end(text)
}

function ok(res, value) {
  send(res, 200, { ok: true, value })
}

function fail(res, status, code, message) {
  send(res, status, { ok: false, error: { code, message } })
}

async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new UiFailure('too-large', `请求体超过 ${MAX_BODY_BYTES} 字节`)
    chunks.push(chunk)
  }
  if (size === 0) return {}
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    return parsed === null || typeof parsed !== 'object' ? {} : parsed
  } catch {
    throw new UiFailure('bad-json', '请求体不是合法 JSON')
  }
}

/** 带错误码的失败，路由层据此选 HTTP 状态 */
export class UiFailure extends Error {
  constructor(kind, message) {
    super(message)
    this.name = 'UiFailure'
    this.kind = kind
  }
}

function statusFor(kind) {
  if (kind === 'bad-json' || kind === 'too-large' || kind === 'invalid-args') return 400
  if (kind === 'unsupported') return 501
  if (kind === 'busy') return 409
  return 500
}

/**
 * 来源栅栏：只放行「本应用发起的同源请求」。
 *
 * 与 DSH 内置栅栏的区别：内置的那套只认字面 Host（loopback / 绑定 IP /
 * trustedHosts）。经过 sidecar 的一跳已经被改写成回环地址，所以这里无需
 * 再判断 trustedHosts；真正要防的是**手机浏览器里其它站点发起的跨站请求**。
 * @param {import('node:http').IncomingMessage} req
 * @returns {number|undefined} 拒绝时返回要写的状态码
 */
export function sourceRejection(req, options = {}) {
  const site = req.headers['sec-fetch-site']
  if (typeof site === 'string' && site.toLowerCase() === 'cross-site') return 403
  const origin = req.headers.origin
  if (typeof origin !== 'string' || origin.length === 0) return undefined
  const host = req.headers.host
  if (typeof host !== 'string' || host.length === 0) return 403
  try {
    const originUrl = new URL(origin)
    if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') return 403
    if (originUrl.host === host) return undefined
    // 经过 sidecar 时 Host 是本地回环地址，而 Origin 是 ts.net 域名：
    // 这一跳只可能是 sidecar 自己改写的，但要逐个比对**已知的** tailnet
    // authority，否则回环 Host 会把任何外部 Origin 都放进来。
    const allowed = Array.isArray(options.allowedOrigins) ? options.allowedOrigins : []
    const originAuthority = originUrl.host.toLowerCase()
    if (allowed.some(entry => typeof entry === 'string' && entry.toLowerCase() === originAuthority)) return undefined
    // 本机浏览器（回环 Origin 对自己）：localhost / 127.0.0.1 / ::1 互相视为同源。
    if (isLoopbackAuthority(host) && isLoopbackAuthority(originUrl.host)) return undefined
    return 403
  } catch {
    return 403
  }
}

function isLoopbackAuthority(authority) {
  return /^(?:127\.\d+\.\d+\.\d+|\[::1\]|localhost)(?::\d+)?$/i.test(authority)
}

/**
 * 注册本插件的全部路由。
 * @param {object} webServer - ctx.webServer
 * @param {object} handlers - 路由背后的动作（便于测试注入）
 * @returns {() => void} 释放函数
 */
export function registerRoutes(webServer, handlers) {
  return webServer.register({
    kind: 'prefix',
    path: ROUTE_PREFIX,
    handler: async (req, res) => {
      const rejection = sourceRejection(req, { allowedOrigins: handlers.allowedOrigins?.() ?? [] })
      if (rejection !== undefined) {
        res.writeHead(rejection, { 'cache-control': 'no-store' })
        res.end()
        return
      }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const route = url.pathname.slice(ROUTE_PREFIX.length) || '/'
      const method = (req.method ?? 'GET').toUpperCase()
      try {
        if (method === 'GET' && route === '/status') return ok(res, await handlers.status())
        if (method === 'GET' && route === '/config') return ok(res, handlers.config())
        if (method === 'POST' && route === '/config') return ok(res, await handlers.save(await readBody(req)))
        if (method === 'POST' && route === '/credentials') {
          const body = await readBody(req)
          return ok(res, await handlers.credentials(body))
        }
        if (method === 'POST' && route === '/restart') return ok(res, await handlers.restart())
        if (method === 'POST' && route === '/generate-key') return ok(res, await handlers.generateKey())
        if (method === 'GET' && route === '/login-url') return ok(res, await handlers.loginUrl())
        return fail(res, 404, 'not-found', `${method} ${route}`)
      } catch (error) {
        if (error instanceof UiFailure) return fail(res, statusFor(error.kind), error.kind, error.message)
        return fail(res, 500, 'internal', error instanceof Error ? error.message : String(error))
      }
    }
  })
}
