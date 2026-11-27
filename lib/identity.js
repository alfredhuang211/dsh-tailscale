/**
 * tailnet 身份 → owner Peer 的判定层。
 *
 * 安全模型（必须与 sidecar 一起读）：
 *  1. sidecar 是唯一能连到 DSH 的入口，它把请求改写成 loopback 调用，
 *     所以 DSH 的来源栅栏在这一跳上不需要 trustedHosts。
 *  2. sidecar 用 WhoIs 拿到**经过 WireGuard 密钥验证**的 tailnet 身份，
 *     再用安装级共享密钥做 HMAC-SHA256，写进 X-Dsh-Tsnet-* 头。
 *  3. 本文件只认签名头；**任何未签名的 Tailscale-User-*** 一律忽略，
 *     否则本机任意进程一行 curl 就能冒充 owner。
 */
import { createHmac, timingSafeEqual } from 'node:crypto'

/** 签名头有效期：sidecar 与本进程在同一台机器，2 分钟足够且能挡住重放 */
export const SIGNATURE_TTL_MS = 120_000

/**
 * 校验一条请求是否来自本插件的 sidecar。
 * @param {object} request - ConnectionTrustRequest（headers 为 Headers 或普通对象）
 * @param {object} options
 * @param {string} options.secret - 安装级共享密钥
 * @param {string[]} [options.allowedLogins] - 白名单；空数组表示不限制
 * @param {boolean} [options.allowTagged] - 是否放行 tag 节点
 * @param {number} [options.now] - 便于测试的时钟
 * @returns {{ok: true, login: string, node: string, tagged: boolean}
 *          | {ok: false, reason: string}}
 */
export function verifySidecarIdentity(request, options) {
  const { secret, allowedLogins = [], allowTagged = false, now = Date.now() } = options
  if (typeof secret !== 'string' || secret.length === 0) return { ok: false, reason: 'no-secret' }
  const header = name => readHeader(request?.headers, name)

  const login = header('x-dsh-tsnet-user') ?? ''
  const node = header('x-dsh-tsnet-node') ?? ''
  const issuedText = header('x-dsh-tsnet-issued') ?? ''
  const signature = header('x-dsh-tsnet-sig') ?? ''
  const tagged = header('x-dsh-tsnet-tagged') === '1'
  if (signature.length === 0) return { ok: false, reason: 'unsigned' }
  if (login.length === 0 && node.length === 0) return { ok: false, reason: 'no-identity' }

  const issued = Number.parseInt(issuedText, 10)
  if (!Number.isFinite(issued)) return { ok: false, reason: 'bad-timestamp' }
  const age = now - issued * 1000
  if (age > SIGNATURE_TTL_MS) return { ok: false, reason: 'expired' }
  // 时钟回拨或伪造的未来时间同样拒绝，但不因几秒漂移误杀。
  if (age < -SIGNATURE_TTL_MS) return { ok: false, reason: 'future' }

  const expected = createHmac('sha256', secret)
    .update(`${login}\u0000${node}\u0000${issuedText}`)
    .digest('hex')
  if (!safeEqualHex(expected, signature)) return { ok: false, reason: 'bad-signature' }

  if (tagged) {
    if (!allowTagged) return { ok: false, reason: 'tagged-refused' }
    return { ok: true, login, node, tagged: true }
  }
  const list = Array.isArray(allowedLogins) ? allowedLogins.filter(v => typeof v === 'string' && v.length > 0) : []
  if (list.length > 0 && !list.some(entry => entry.toLowerCase() === login.toLowerCase())) {
    return { ok: false, reason: 'not-allowed' }
  }
  if (login.length === 0) return { ok: false, reason: 'no-login' }
  return { ok: true, login, node, tagged: false }
}

/** 定长比较，避免按字符提前返回泄露前缀信息 */
function safeEqualHex(a, b) {
  const left = Buffer.from(a, 'hex')
  const right = Buffer.from(b, 'hex')
  if (left.length === 0 || left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

function readHeader(headers, name) {
  if (headers === undefined || headers === null) return undefined
  if (typeof headers.get === 'function') {
    const value = headers.get(name)
    return typeof value === 'string' ? value : undefined
  }
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== name) continue
    if (typeof value === 'string') return value
    if (Array.isArray(value) && typeof value[0] === 'string') return value[0]
  }
  return undefined
}

/**
 * 把 URL 里的 authority 与 tailnet FQDN 对齐，得到 trustedHosts 需要的裸 authority。
 * @param {string|undefined} fqdn - sidecar 上报的 FQDN
 * @param {number} port - tailnet 监听端口
 * @param {'tls'|'http'} mode
 * @returns {string|undefined}
 */
export function trustedAuthorityFor(fqdn, port, mode) {
  if (typeof fqdn !== 'string' || fqdn.length === 0) return undefined
  const defaultPort = mode === 'tls' ? 443 : 80
  return port === defaultPort ? fqdn : `${fqdn}:${port}`
}

/**
 * 公告给浏览器的应用根。
 * @returns {string|undefined}
 */
export function publicUrlFor(fqdn, port, mode) {
  if (typeof fqdn !== 'string' || fqdn.length === 0) return undefined
  const scheme = mode === 'tls' ? 'https' : 'http'
  const defaultPort = mode === 'tls' ? 443 : 80
  return port === defaultPort ? `${scheme}://${fqdn}/` : `${scheme}://${fqdn}:${port}/`
}
