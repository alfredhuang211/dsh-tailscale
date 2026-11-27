# Tailscale 接入

把当前 Harness 接进 tailnet，让手机等设备免令牌打开 Web 界面。

## 工作方式

插件启动一个内嵌 tsnet 节点（Go 写的 sidecar），它自己加入 tailnet 并用 Tailscale 签发的证书提供 HTTPS，再把请求反代到 DSH 真正监听的端口。手机在 tailnet 内打开 `https://<节点名>.<tailnet>.ts.net/` 即可。

## 首次接入

1. tailnet 管理台开启 MagicDNS 与 HTTPS Certificates。
2. 在管理台生成 auth key（reusable + pre-authorized）。
3. 设置 → Tailscale → 粘贴 auth key。
4. 状态变「已在线」后，把地址发到手机上打开。

## 手机为什么不需要令牌

tailnet 身份由 sidecar 用 `WhoIs` 取得并经 HMAC 签名传给 DSH；插件把它换成 owner Peer。未签名的身份头一律忽略，所以本机其他进程无法冒充。

## 注意

- 不要开启 Funnel。它会把服务暴露到公网，ACL 不再是唯一边界。
- 插件会自动把 tailnet 域名写进 `connection.trustedHosts` 与 `web-runtime.publicUrl`；没有 `configEditor` 的 profile 需要手动加。
- 删除 `$DSH_HOME/tsnet` 等于退网。
