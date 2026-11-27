/**
 * 插件配置 schema。
 *
 * 形态约定（与 dsh 0.2.x 的 loader 一致）：
 *  - 模块顶层导出 `Config`，宿主据此校验 patch 行里的 config 并填默认值；
 *  - 所有字段都标 `.volatile()`：设置页改完只更新引用值，**不重启插件**，
 *    由插件自己决定什么时候 bounce sidecar；
 *  - schemastery 的 `Config({})` 不填默认值，默认值只能从 schema 的 meta 取。
 */
import Schema from '@deepseek-ai/schemastery'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'

/** patch 行 id，同时也是设置命名空间 */
export const NS = 'tailscale'

/** sidecar 的两种监听方式：tls 用 tailnet 签发的证书，http 走明文 */
export const MODES = ['tls', 'http']

/**
 * accessMode 决定“谁能以 owner 身份进来”：
 *  - 'tailnet'   任何通过 WireGuard 认证、且被 ACL 放行的 tailnet 用户；
 *  - 'allowlist' 只有 allowedLogins 里列出的登录名（邮箱）。
 */
export const ACCESS_MODES = ['tailnet', 'allowlist']

export const SHAPE = {
  enabled: Schema.boolean().default(true)
    .description('接入开关：关闭时停止 sidecar 并断开 tailnet 入口'),
  hostname: Schema.string().default('dsh')
    .description('节点在 tailnet 里的名字，最终地址是 <hostname>.<tailnet>.ts.net'),
  mode: Schema.union(MODES).default('tls')
    .description('tls = 用 tailnet 签发的证书提供 HTTPS（推荐）；http = 明文，仅供排查'),
  port: Schema.number().min(1).max(65535).default(443)
    .description('在 tailnet 上监听的端口；tls 模式下 443 才能拿到有效证书'),
  tag: Schema.string().default('')
    .description('节点 tag（如 tag:dsh），留空表示用用户身份入网'),
  accessMode: Schema.union(ACCESS_MODES).default('tailnet')
    .description('谁可以免令牌进入：整个 tailnet，或仅白名单里的登录名'),
  allowedLogins: Schema.array(Schema.string()).default([])
    .description('accessMode=allowlist 时允许的登录名（Tailscale 账号邮箱）'),
  allowTagged: Schema.boolean().default(false)
    .description('允许 tag 节点（无用户身份）访问；默认关闭，因为无法核对用户'),
  stateDir: Schema.string().default('')
    .description('tsnet 节点状态目录（含节点私钥）；留空 = $DSH_HOME/tsnet'),
  restartOnDrop: Schema.boolean().default(true)
    .description('sidecar 意外退出时自动重启（指数退避，最多 5 次）')
}

const VOLATILE_KEYS = new Set(Object.keys(SHAPE))

/** 宿主用来校验并填默认值的 schema */
export const Config = Schema.object(Object.fromEntries(
  Object.entries(SHAPE).map(([key, schema]) => [key, schema.volatile()])
))

const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')

/** @returns 是否为 schemastery `.volatile()` 产出的配置引用 */
export function isVolatileConfig(value) {
  return typeof value === 'object' && value !== null && VOLATILE_WRITE in value
}

/** 递归解包 volatile 引用 */
export function unwrapConfig(value) {
  if (isVolatileConfig(value)) return unwrapConfig(value.get())
  if (Array.isArray(value)) return value.map(unwrapConfig)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, unwrapConfig(child)]))
  }
  return value
}

/** schema 里声明的默认值 */
export function defaults() {
  const out = {}
  for (const [key, schema] of Object.entries(SHAPE)) {
    const value = schema.meta?.default
    out[key] = Array.isArray(value) ? [...value] : value
  }
  return out
}

/** 装载时的 config → 带默认值的纯对象 */
export function normalizeConfig(raw = {}) {
  const plain = unwrapConfig(raw ?? {})
  return { ...defaults(), ...(plain && typeof plain === 'object' ? plain : {}) }
}

/** 每次读都取当下值的配置视图（volatile 字段会就地更新） */
export function liveConfig(source) {
  const read = () => normalizeConfig(source)
  return new Proxy({}, {
    get: (_t, key) => read()[key],
    has: (_t, key) => key in read(),
    ownKeys: () => Reflect.ownKeys(read()),
    getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true })
  })
}

/** $DSH_HOME：显式 DSH_HOME > ~/.dsh */
export function resolveDshHome(env = process.env, home = homedir()) {
  const explicit = env?.DSH_HOME
  if (typeof explicit === 'string' && explicit.length > 0) return explicit
  return join(home, '.dsh')
}

/** tsnet 状态目录：$DSH_HOME/tsnet（含节点私钥，权限 0700） */
export function resolveStateDir(env, home) {
  return join(resolveDshHome(env, home), 'tsnet')
}

/** 允许把状态目录挪到别处（测试/多 tailnet 并行时用） */
export function resolveStateDirFrom(config, env, home) {
  const configured = typeof config?.stateDir === 'string' ? config.stateDir.trim() : ''
  if (configured.length === 0) return resolveStateDir(env, home)
  if (configured.startsWith('~/')) return join(home ?? homedir(), configured.slice(2))
  return isAbsolute(configured) ? configured : join(resolveDshHome(env, home), configured)
}
