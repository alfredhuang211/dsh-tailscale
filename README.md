# @alfredhuang211/dsh-tailscale

用**内嵌 tsnet 节点**把 DeepSeek Harness 的 Web GUI 接入 tailnet：手机等 tailnet 设备打开一个地址就能用，不需要复制令牌，也不需要在这台机器上安装 tailscaled。

## 它做什么

```
手机 / 平板
   │  HTTPS  https://<节点名>.<tailnet>.ts.net/
   ▼
[sidecar: dsh-tsnet-helper]   ← 进程内 tsnet 节点（userspace，无需 root）
   │  保留/改写 Host、校验 Origin、签发身份 HMAC
   ▼  http://127.0.0.1:<DSH 监听端口>
[DSH Web GUI]
```

- **sidecar**（`bin/dsh-tsnet-helper-*`）：Go + `tailscale.com/tsnet`，自己就是一个 tailnet 节点，`ListenTLS` 拿 Tailscale 签发的证书，把请求反代给 DSH。
- **Host 半**（`lib/`）：用 `ctx.subprocess` 托管 sidecar，读 `ctx.webServer.getOrigin()` 拿到真实监听地址（Desktop 是随机端口），把 tailnet 身份换成 owner Peer。
- **Client 半**（`client.js`）：设置 → Tailscale 面板，看状态、粘 auth key、改节点名与访问规则。

## 安装

```sh
# 从 npm（发布后）
dsh plugin --profile <profile> add @alfredhuang211/dsh-tailscale

# 或直接从 GitHub
dsh plugin --profile <profile> add github:alfredhuang211/dsh-tailscale
```

装好后在 **设置 → Tailscale** 里粘贴 auth key（`tskey-auth-…`），节点会自动入网。

### 预编译二进制

| 平台 | 文件 | 状态 |
|---|---|---|
| macOS Apple Silicon | `bin/dsh-tsnet-helper-darwin-arm64` | 已提供 |
| macOS Intel | `bin/dsh-tsnet-helper-darwin-x64` | 已提供（Rosetta 下实测可运行） |
| Windows x64 | `bin/dsh-tsnet-helper-windows-x64.exe` | 已提供 |
| Linux | — | 未提供；在该平台执行 `npm run build:sidecar` |

全部为 `CGO_ENABLED=0` 纯静态构建，Windows 版不需要额外安装 VC++ 运行库。重新生成全部产物：

```sh
npm run build:sidecar     # 需要 Go 1.27+
```

文件名规则是 `dsh-tsnet-helper-<平台>-<arch>`，其中 arch 跟随 Node 的 `process.arch`（即 `x64`，不是 Go 的 `amd64`）；Windows 版带 `.exe`。

## 首次接入清单

1. tailnet 管理台开启 **MagicDNS** 与 **HTTPS Certificates**（否则拿不到证书、也没有 `.ts.net` 名字）。
2. 生成 auth key：推荐 *reusable* + *pre-authorized*，可选 *ephemeral*；用完建议删掉。
3. 粘贴到设置页 → 等待状态变「已在线」。
4. 手机装 Tailscale 并登录同一 tailnet，打开面板上显示的地址。

## 认证模型（为什么手机不用输令牌）

分两层，缺一不可：

1. **tailnet 层**：WireGuard 密钥 + ACL 决定「谁能连到这个端口」。
2. **DSH 层**：插件在 `connection.authentication` 注册 Provider，只接受 sidecar 用安装级共享密钥（HMAC-SHA256）签过的身份头；命中后返回**同一个** owner Peer。

因此：

- **未签名的 `Tailscale-User-*` 一律忽略**，本机任意进程伪造该头拿不到 owner。
- 签名带时间戳，超过 2 分钟即失效。
- `accessMode = tailnet` 时任何 tailnet 用户可用；`allowlist` 时只认列出的邮箱。
- **不要开 Funnel**：它会把服务暴露到公网，届时 ACL 不再是唯一边界。

## 关于 trustedHosts / publicUrl

DSH 的来源栅栏只认字面 `Host`，所以 tailnet 域名必须出现在 `connection.trustedHosts` 里。插件拿到 FQDN 后会经 `configEditor` 自动写入这一行，并把 `web-runtime.publicUrl` 公告成 `https://<fqdn>/`。

如果当前 profile 没有 `configEditor`，面板会给出需要手动添加的 authority 文本。

## 配置项

| 字段 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 接入开关 |
| `hostname` | `dsh` | 节点名，最终地址 `<name>.<tailnet>.ts.net` |
| `mode` | `tls` | `tls` 用 Tailscale 证书；`http` 仅供排查 |
| `port` | `443` | tailnet 监听端口；只有 443 能拿到有效证书 |
| `tag` | `` | 可选，如 `tag:dsh`；tag 节点没有用户身份 |
| `accessMode` | `tailnet` | `tailnet` 或 `allowlist` |
| `allowedLogins` | `[]` | `allowlist` 模式下的邮箱 |
| `allowTagged` | `false` | 是否接受 tag 设备 |
| `stateDir` | `''` | tsnet 状态目录，留空 `$DSH_HOME/tsnet` |
| `restartOnDrop` | `true` | 意外退出自动重启（最多 5 次） |

## 已知限制

- 设置页的 `isLoopback` 派生入口在 tailnet 访问时不可用（页面 authority 不是回环），这是 DSH 的既有语义。
- 入网用的是节点状态目录里的凭据；删掉 `$DSH_HOME/tsnet` 等于退网，需要重新授权。
- 同一 `hostname` 在 tailnet 里只能有一个节点，两份 DSH 用同一名字会互相踢下线。

## 开发

```sh
npm test               # 无宿主接线测试（8 个用例）
npm run build:sidecar  # 重新编译全部平台 sidecar
npm run release        # 产出发布包，并在临时目录里验证能装能跑
```

### 发布

发布包就是 `npm pack` 的产物，可直接安装：

```sh
npm install ./alfredhuang211-dsh-tailscale-0.1.2.tgz
# 或装进某个 profile：
dsh plugin --profile <profile> add ./alfredhuang211-dsh-tailscale-0.1.2.tgz
```

包内 17 个文件：`lib/`、`bin/`（三个平台二进制）、`client.js`、`cordis.patch.yml`、
`locale/`、`icon.svg`、`docs/`、`README.md`、`LICENSE`。`sidecar/` 源码与 `test/`
不入包（它们随仓库分发）。

**发布流程：**

1. 改版本号并提交：`npm version patch --no-git-tag-version`
2. `npm run release` —— 打包 + 干净安装验证
3. 打 tag 并推送，触发 CI 发布：

```sh
git tag v0.1.2 && git push origin v0.1.2
```

`publish.yml` 从 tag 触发，走 npm OIDC trusted publishing（不读任何 `NPM_TOKEN`），
发布前会校验 tag 与 `package.json` 版本一致、并重跑测试。

**CI（`.github/workflows/test.yml`）** 做两件事：跑测试与 `npm pack --dry-run`
（Node 22/24 两个版本）；以及在 `macos-14`、`macos-13`、`windows-latest` 上分别执行
对应二进制，断言它在缺失 secret 时返回 1 并输出合法 JSON 事件——二进制是随包产物，
"交叉编译通过"不算数。

## License

MIT

## 仓库

<https://github.com/alfredhuang211/dsh-tailscale>
