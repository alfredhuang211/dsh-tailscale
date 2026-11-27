/* dsh-tailscale — 浏览器半边（手写产物，无需构建步骤）。
 *
 * 形态：自注册 classic script —— 加载时调用 window.__ModuleLoader__.load({id, factory})，
 * factory 内用注入的 require 走平台模块表（React 由宿主提供，不打包进来）。
 *
 * 为什么插件自带界面：宿主会为导出了 volatile Config 的插件生成「表单投影」，
 * 但当前版本没有已发布的客户端渲染它，所以配置界面要插件自己提供。
 *
 * 界面做三件事，按用户的心智顺序排列：
 *   1. 现在通没通（状态 + 地址 + 可复制）；
 *   2. 没通的话缺什么（auth key / 批准设备 / 信任配置）；
 *   3. 怎么改（节点名、传输方式、谁能登录）。
 * 秘密只进不出：auth key 与 client secret 提交后只回报「已保存」，
 * 服务端也不会把值发回浏览器。
 *
 * ── 布局约束 ──────────────────────────────────────────────────────────
 * 卡片会被塞进设置侧栏那种很窄的列里，所以：
 *  - 一律 width:100% + boxSizing:border-box + minWidth:0，绝不横向滚动；
 *  - 字段纵向堆叠，长地址 break-all；
 *  - 只用宿主 token（--dsw-alias-*），不引入图标库、不自选字体。
 * ─────────────────────────────────────────────────────────────────────
 */
window.__ModuleLoader__.load({
  id: '@alfredhuang211/dsh-tailscale',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback, useRef } = React

    const API = '/tailscale'
    const NS = 'tailscale'

    /* ── 文案 ──────────────────────────────────────────────────────────
     * 两份内嵌字典：cookie/view 里的语言拿不到宿主字典时仍能工作。
     * 宿主 locale 服务存在时优先用它（见 pickDict）。 */
    const DICT = {
      zh: {
        title: 'Tailscale',
        subtitle: '让手机通过 tailnet 直接连上这台机器的 Harness。',
        statusIdle: '未接入',
        statusStarting: '正在连接',
        statusRunning: '已在线',
        statusError: '需要处理',
        statusStopped: '接入已关闭',
        address: '访问地址',
        copy: '复制',
        copied: '已复制',
        refresh: '刷新',
        restart: '重新连接',
        reconnecting: '正在重连…',
        open: '打开',
        notReady: '还没有可用地址 —— 先完成接入。',
        enable: '通过 Tailscale 暴露这台 Host',
        enableHint: '关闭后内嵌节点会下线，tailnet 地址立刻不可用。',
        hostname: '节点名',
        hostnameHint: '最终地址是 <节点名>.<tailnet>.ts.net',
        mode: '传输方式',
        modeTls: 'HTTPS（Tailscale 签发证书）',
        modeHttp: 'HTTP（仅排查用）',
        port: 'tailnet 端口',
        tag: '节点 tag',
        tagHint: '可选，例如 tag:dsh。tag 节点没有用户身份。',
        access: '谁可以登录',
        accessTailnet: 'tailnet 内任何人',
        accessAllowlist: '仅下面列出的登录名',
        allowTagged: '接受 tag 设备',
        allowTaggedHint: 'tag 设备没有用户身份，无法与登录名比对。',
        allowedLogins: '允许的登录名',
        allowedLoginsHint: '一行一个 Tailscale 账号邮箱。',
        restartOnDrop: '自动重连',
        restartOnDropHint: '意外退出后自动重启，最多五次。',
        save: '保存',
        saving: '保存中…',
        saved: '已保存',
        advanced: '高级',
        credTitle: '加入 tailnet',
        authKey: 'Auth key',
        authKeyHint: 'tskey-auth-… 只需首次入网；节点状态保存在插件的状态目录里。',
        clientSecret: 'OAuth client secret',
        clientSecretHint: 'tskey-client-… 与 auth key 二选一。',
        keySaved: '已保存',
        keyMissing: '未保存',
        clear: '移除',
        placeholder: '粘贴到这里 —— 保存后不会再显示',
        approveTitle: '批准这台设备',
        approveBody: '打开链接并在 tailnet 里批准该节点；上线后本页会自动更新。',
        trustTitle: 'Host 信任',
        trustAuto: '已自动把 tailnet 名字写进 connection.trustedHosts 与 web-runtime.publicUrl。',
        trustManual: '当前 profile 没有 configEditor，需手动把 {authority} 加进 connection.trustedHosts，并设置 web-runtime.publicUrl。',
        errLoad: '读取状态失败',
        errSave: '保存失败',
        errCred: '凭据保存失败',
        errRestart: '重连失败',
        loginNote: '手机装好 Tailscale 并登录同一账号后，直接打开上面的地址即可，不需要再复制令牌。',
        keyGen: '生成 auth key',
        keyGenHint: '需要先在 Tailscale 管理台创建 OAuth client（含 auth_keys 权限）。',
        sectionTitle: 'Tailscale'
      },
      en: {
        title: 'Tailscale',
        subtitle: 'Reach this Host from your phone over your tailnet.',
        statusIdle: 'Not connected',
        statusStarting: 'Connecting',
        statusRunning: 'Online',
        statusError: 'Needs attention',
        statusStopped: 'Access off',
        address: 'Address',
        copy: 'Copy',
        copied: 'Copied',
        refresh: 'Refresh',
        restart: 'Reconnect',
        reconnecting: 'Reconnecting…',
        open: 'Open',
        notReady: 'No address yet — connect first.',
        enable: 'Expose this Host over Tailscale',
        enableHint: 'When off, the embedded node goes offline and the address stops working.',
        hostname: 'Node name',
        hostnameHint: 'Appears as <name>.<tailnet>.ts.net',
        mode: 'Transport',
        modeTls: 'HTTPS (Tailscale certificate)',
        modeHttp: 'HTTP (troubleshooting only)',
        port: 'Tailnet port',
        tag: 'Node tag',
        tagHint: 'Optional, for example tag:dsh. A tagged node has no user identity.',
        access: 'Who may sign in',
        accessTailnet: 'Anyone in this tailnet',
        accessAllowlist: 'Only the logins listed below',
        allowTagged: 'Accept tagged devices',
        allowTaggedHint: 'Tagged devices carry no user identity, so they cannot be matched against the list.',
        allowedLogins: 'Allowed logins',
        allowedLoginsHint: 'One Tailscale account email per line.',
        restartOnDrop: 'Reconnect automatically',
        restartOnDropHint: 'Restart the node after an unexpected exit, up to five times.',
        save: 'Save',
        saving: 'Saving…',
        saved: 'Saved',
        advanced: 'Advanced',
        credTitle: 'Joining the tailnet',
        authKey: 'Auth key',
        authKeyHint: 'tskey-auth-… Only needed the first time; node state is kept on disk.',
        clientSecret: 'OAuth client secret',
        clientSecretHint: 'tskey-client-… An alternative to an auth key.',
        keySaved: 'saved',
        keyMissing: 'not saved',
        clear: 'Remove',
        placeholder: 'Paste here — never displayed again',
        approveTitle: 'Approve this device',
        approveBody: 'Open the link and approve the node in your tailnet. This page updates once it is online.',
        trustTitle: 'Host trust',
        trustAuto: 'The tailnet name was written into connection.trustedHosts and web-runtime.publicUrl.',
        trustManual: 'This profile has no config editor. Add {authority} to connection.trustedHosts and set web-runtime.publicUrl by hand.',
        errLoad: 'Could not read the status',
        errSave: 'Could not save',
        errCred: 'Could not save the credential',
        errRestart: 'Could not reconnect',
        loginNote: 'Install Tailscale on the phone, sign in to the same account, then open the address above. No token needed.',
        keyGen: 'Generate auth key',
        keyGenHint: 'Requires an OAuth client with auth_keys permission in the Tailscale admin console.',
        sectionTitle: 'Tailscale'
      }
    }

    function pickLang(ctx) {
      try {
        const active = ctx?.locale?.getSnapshot?.()?.active
        if (typeof active === 'string' && active.length > 0) return active.startsWith('zh') ? 'zh' : 'en'
      } catch { /* locale 服务不可用时退回浏览器语言 */ }
      try {
        const nav = globalThis.navigator?.language
        if (typeof nav === 'string' && nav.toLowerCase().startsWith('zh')) return 'zh'
      } catch { /* ignore */ }
      return 'en'
    }

    /* ── 样式（只用宿主 token，带兜底值） ─────────────────────────────── */
    const token = (name, fallback) => `var(${name}, ${fallback})`
    const border = `1px solid ${token('--dsw-alias-border-l1', '#d0d0d0')}`
    const cPrimary = token('--dsw-alias-label-primary', '#222')
    const cSecondary = token('--dsw-alias-label-secondary', '#666')
    const cAccent = token('--dsw-alias-brand-primary', '#4a7dff')
    const cDanger = token('--dsw-alias-state-error-primary', '#d33')
    const cOk = token('--dsw-alias-state-success-primary', '#1a7f37')
    const cWarn = token('--dsw-alias-state-warn-primary', '#9a6700')

    const caption = { fontSize: '12px', color: cSecondary, lineHeight: 1.5 }
    const rootStyle = {
      padding: '4px 0', width: '100%', maxWidth: '100%', minWidth: 0,
      boxSizing: 'border-box', color: cPrimary, overflowWrap: 'anywhere'
    }
    function cardStyle() {
      return {
        width: '100%', maxWidth: '100%', minWidth: 0, boxSizing: 'border-box',
        padding: '12px', border, borderRadius: '10px',
        background: token('--dsw-alias-bg-layer-1', 'transparent')
      }
    }
    function inputStyle(bad) {
      return {
        padding: '6px 8px', borderRadius: '6px',
        border: bad ? `1px solid ${cDanger}` : border,
        background: token('--dsw-alias-bg-base', 'transparent'),
        color: 'inherit', fontSize: '13px', width: '100%', maxWidth: '100%',
        minWidth: 0, boxSizing: 'border-box', fontFamily: 'inherit'
      }
    }
    function buttonStyle(kind) {
      const primary = kind === 'primary'
      return {
        padding: '5px 10px', borderRadius: '6px', cursor: 'pointer', fontSize: '12px',
        fontFamily: 'inherit',
        border: primary ? `1px solid ${cAccent}` : border,
        background: primary ? cAccent : 'transparent',
        color: primary ? '#fff' : 'inherit', maxWidth: '100%',
        opacity: kind === 'disabled' ? 0.55 : 1
      }
    }
    function badgeStyle(tone) {
      const color = tone === 'ok' ? cOk : tone === 'warn' ? cWarn : tone === 'danger' ? cDanger : cSecondary
      return {
        display: 'inline-flex', alignItems: 'center', gap: '5px',
        fontSize: '11px', padding: '2px 8px', borderRadius: '999px', border,
        color, whiteSpace: 'nowrap'
      }
    }
    function dotStyle(tone) {
      const color = tone === 'ok' ? cOk : tone === 'warn' ? cWarn : tone === 'danger' ? cDanger : cSecondary
      return { width: '7px', height: '7px', borderRadius: '50%', background: color, flex: '0 0 auto' }
    }

    /* ── HTTP ──────────────────────────────────────────────────────── */
    async function api(path, init) {
      const res = await fetch(API + path, init)
      const body = await res.json().catch(() => null)
      if (!res.ok || !body || body.ok !== true) {
        throw new Error((body && body.error && body.error.message) || ('HTTP ' + res.status))
      }
      return body.value
    }
    const getJson = (path) => api(path)
    const postJson = (path, payload) => api(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload || {})
    })

    /* ── 基础控件 ──────────────────────────────────────────────────── */
    function Field(props) {
      return h('label', { style: { display: 'flex', flexDirection: 'column', gap: '4px', margin: '10px 0', minWidth: 0 } },
        h('span', { style: { ...caption, fontWeight: 500 } }, props.label),
        props.as === 'textarea'
          ? h('textarea', {
              value: props.value, rows: props.rows || 3, placeholder: props.placeholder || '',
              style: { ...inputStyle(props.invalid), resize: 'vertical', minHeight: '54px' },
              onChange: (e) => props.onChange(e.target.value)
            })
          : props.as === 'select'
            ? h('select', {
                value: props.value, style: inputStyle(props.invalid),
                onChange: (e) => props.onChange(e.target.value)
              }, props.options.map(o => h('option', { key: o.value, value: o.value }, o.label)))
            : h('input', {
                type: props.type || 'text', value: props.value, placeholder: props.placeholder || '',
                autoComplete: 'off', spellCheck: false, 'aria-invalid': props.invalid ? 'true' : undefined,
                style: inputStyle(props.invalid),
                onChange: (e) => props.onChange(e.target.value)
              }),
        props.hint ? h('span', { style: caption }, props.hint) : null,
        props.error ? h('span', { style: { ...caption, color: cDanger }, role: 'alert' }, props.error) : null)
    }

    function Toggle(props) {
      return h('label', {
        style: { display: 'flex', alignItems: 'flex-start', gap: '8px', margin: '10px 0', fontSize: '13px', minWidth: 0, cursor: 'pointer' }
      },
      h('input', {
        type: 'checkbox', checked: Boolean(props.checked), disabled: props.disabled,
        style: { marginTop: '2px', flex: '0 0 auto' },
        onChange: (e) => props.onChange(e.target.checked)
      }),
      h('span', { style: { minWidth: 0 } },
        h('span', { style: { display: 'block' } }, props.label),
        props.hint ? h('span', { style: { ...caption, display: 'block' } }, props.hint) : null))
    }

    function Section(props) {
      return h('section', { style: { ...cardStyle(), marginBottom: '12px' } },
        h('div', { style: { fontSize: '13px', fontWeight: 600, marginBottom: '2px' } }, props.title),
        props.hint ? h('div', { style: { ...caption, marginBottom: '6px' } }, props.hint) : null,
        props.children)
    }

    /* ── 状态卡：用户先看这里 ─────────────────────────────────────── */
    function StatusCard(props) {
      const { status, t, busy, onRestart } = props
      const [copied, setCopied] = useState(false)
      const tone = status.phase === 'running' ? 'ok'
        : status.phase === 'error' ? 'danger'
          : status.phase === 'starting' ? 'warn' : undefined
      const label = status.phase === 'running' ? t.statusRunning
        : status.phase === 'error' ? t.statusError
          : status.phase === 'starting' ? t.statusStarting
            : status.phase === 'stopped' ? t.statusStopped : t.statusIdle

      const copy = useCallback(async () => {
        if (!status.url) return
        try {
          await navigator.clipboard.writeText(status.url)
          setCopied(true)
          setTimeout(() => setCopied(false), 1600)
        } catch { /* 复制失败就保持原样，用户可手动选中 */ }
      }, [status.url])

      const facts = []
      if (status.fqdn) facts.push(['FQDN', status.fqdn])
      if (status.ip4) facts.push(['IPv4', status.ip4])
      if (status.ip6) facts.push(['IPv6', status.ip6])
      if (status.helperVersion) facts.push(['helper', status.helperVersion])

      return h(Section, { title: t.title, hint: t.subtitle },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginBottom: '8px' } },
          h('span', { style: badgeStyle(tone) }, h('span', { style: dotStyle(tone) }), label),
          status.message ? h('span', { style: caption }, status.message) : null),
        status.url
          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '4px' } },
              h('div', { style: caption }, t.address),
              h('div', {
                style: {
                  fontSize: '13px', padding: '6px 8px', borderRadius: '6px', border,
                  background: token('--dsw-alias-bg-layer-2', 'transparent'), wordBreak: 'break-all'
                }
              }, status.url),
              h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
                h('button', { type: 'button', style: buttonStyle('primary'), onClick: copy }, copied ? t.copied : t.copy),
                h('a', {
                  href: status.url, target: '_blank', rel: 'noreferrer',
                  style: { ...buttonStyle(), textDecoration: 'none', display: 'inline-flex', alignItems: 'center' }
                }, t.open)),
              h('div', { style: caption }, t.loginNote))
          : h('div', { style: caption }, t.notReady),
        status.authUrl
          ? h('div', {
              style: {
                marginTop: '10px', padding: '10px', borderRadius: '8px',
                border: `1px solid ${cWarn}`, background: token('--dsw-alias-bg-layer-2', 'transparent')
              }
            },
            h('div', { style: { fontSize: '13px', fontWeight: 600, marginBottom: '4px' } }, t.approveTitle),
            h('div', { style: { ...caption, marginBottom: '6px' } }, t.approveBody),
            h('a', { href: status.authUrl, target: '_blank', rel: 'noreferrer', style: { fontSize: '12px', color: cAccent, wordBreak: 'break-all' } }, status.authUrl))
          : null,
        facts.length > 0
          ? h('dl', { style: { display: 'grid', gridTemplateColumns: 'auto minmax(0, 1fr)', gap: '2px 10px', margin: '10px 0 0', fontSize: '12px' } },
              facts.flatMap(([k, v]) => [
                h('dt', { key: 'k' + k, style: { color: cSecondary } }, k),
                h('dd', { key: 'v' + k, style: { margin: 0, wordBreak: 'break-all' } }, v)
              ]))
          : null,
        h('div', { style: { display: 'flex', gap: '6px', marginTop: '10px', flexWrap: 'wrap' } },
          h('button', {
            type: 'button', style: buttonStyle(busy ? 'disabled' : undefined), disabled: busy,
            onClick: () => onRestart()
          }, busy ? t.reconnecting : t.restart)))
    }

    /* ── 凭据卡：只进不出 ─────────────────────────────────────────── */
    function CredentialCard(props) {
      const { status, t, onSaved, setError } = props
      const [authKey, setAuthKey] = useState('')
      const [clientSecret, setClientSecret] = useState('')
      const [busy, setBusy] = useState('')

      const submit = async (kind, value, clear) => {
        setBusy(kind)
        setError('')
        try {
          await postJson('/credentials', { kind, value, clear })
          setAuthKey(''); setClientSecret('')
          await onSaved()
        } catch (error) {
          setError(t.errCred + '：' + (error.message || String(error)))
        } finally {
          setBusy('')
        }
      }

      const row = (kind, label, hint, value, setValue, saved) => h('div', { style: { marginBottom: '4px' } },
        h(Field, {
          label: `${label} · ${saved ? t.keySaved : t.keyMissing}`,
          hint: hint,
          type: 'password',
          value,
          placeholder: t.placeholder,
          onChange: setValue
        }),
        h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '-4px' } },
          h('button', {
            type: 'button', style: buttonStyle(value.length > 0 && !busy ? 'primary' : 'disabled'),
            disabled: busy !== '' || value.trim().length === 0,
            onClick: () => submit(kind, value, false)
          }, busy === kind ? t.saving : t.save),
          saved
            ? h('button', {
                type: 'button', style: buttonStyle(busy ? 'disabled' : undefined), disabled: busy !== '',
                onClick: () => submit(kind, '', true)
              }, t.clear)
            : null))

      return h(Section, { title: t.credTitle },
        row('auth-key', t.authKey, t.authKeyHint, authKey, setAuthKey, status.hasAuthKey),
        row('client-secret', t.clientSecret, t.clientSecretHint, clientSecret, setClientSecret, status.hasClientSecret))
    }

    /* ── 表单卡：设置 ─────────────────────────────────────────────── */
    function ConfigCard(props) {
      const { t, config, onSaved, setError } = props
      const [draft, setDraft] = useState(config)
      const [busy, setBusy] = useState(false)
      const [savedAt, setSavedAt] = useState(0)
      const dirty = useRef(false)

      useEffect(() => {
        if (!dirty.current) setDraft(config)
      }, [config])

      const set = (key) => (value) => {
        dirty.current = true
        setDraft((prev) => ({ ...prev, [key]: value }))
      }

      const save = async () => {
        setBusy(true); setError('')
        try {
          await postJson('/config', {
            enabled: draft.enabled,
            hostname: draft.hostname,
            mode: draft.mode,
            port: Number(draft.port) || 443,
            tag: draft.tag,
            accessMode: draft.accessMode,
            allowedLogins: String(draft.allowedLoginsText ?? '').split('\n').map(s => s.trim()).filter(Boolean),
            allowTagged: draft.allowTagged,
            restartOnDrop: draft.restartOnDrop
          })
          dirty.current = false
          setSavedAt(Date.now())
          await onSaved()
          setTimeout(() => setSavedAt(0), 1600)
        } catch (error) {
          setError(t.errSave + '：' + (error.message || String(error)))
        } finally {
          setBusy(false)
        }
      }

      const portNumber = Number(draft.port)
      const portBad = !Number.isInteger(portNumber) || portNumber < 1 || portNumber > 65535

      return h(Section, { title: t.advanced },
        h(Toggle, {
          checked: Boolean(draft.enabled), label: t.enable, hint: t.enableHint,
          onChange: (value) => set('enabled')(value)
        }),
        h(Field, {
          label: t.hostname, value: draft.hostname, hint: t.hostnameHint,
          onChange: set('hostname')
        }),
        h(Field, {
          label: t.mode, as: 'select', value: draft.mode, onChange: set('mode'),
          options: [{ value: 'tls', label: t.modeTls }, { value: 'http', label: t.modeHttp }]
        }),
        h(Field, {
          label: t.port, value: String(draft.port), invalid: portBad,
          error: portBad ? '1–65535' : undefined,
          onChange: (value) => set('port')(value.replace(/[^0-9]/g, ''))
        }),
        h(Field, {
          label: t.tag, value: draft.tag, hint: t.tagHint, placeholder: 'tag:dsh',
          onChange: set('tag')
        }),
        h(Field, {
          label: t.access, as: 'select', value: draft.accessMode, onChange: set('accessMode'),
          options: [{ value: 'tailnet', label: t.accessTailnet }, { value: 'allowlist', label: t.accessAllowlist }]
        }),
        draft.accessMode === 'allowlist'
          ? h(Field, {
              label: t.allowedLogins, as: 'textarea', rows: 3,
              value: draft.allowedLoginsText ?? '',
              hint: t.allowedLoginsHint,
              placeholder: 'you@example.com',
              onChange: (value) => { dirty.current = true; setDraft((prev) => ({ ...prev, allowedLoginsText: value })) }
            })
          : null,
        h(Toggle, {
          checked: Boolean(draft.allowTagged), label: t.allowTagged, hint: t.allowTaggedHint,
          onChange: (value) => set('allowTagged')(value)
        }),
        h(Toggle, {
          checked: Boolean(draft.restartOnDrop), label: t.restartOnDrop, hint: t.restartOnDropHint,
          onChange: (value) => set('restartOnDrop')(value)
        }),
        h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center', marginTop: '8px', flexWrap: 'wrap' } },
          h('button', {
            type: 'button', style: buttonStyle(busy ? 'disabled' : 'primary'), disabled: busy || portBad,
            onClick: save
          }, busy ? t.saving : t.save),
          savedAt ? h('span', { style: { ...caption, color: cOk } }, t.saved) : null))
    }

    /* ── 主卡片 ───────────────────────────────────────────────────── */
    function Card(props) {
      const ctx = props.ctx
      const lang = useRef(pickLang(ctx))
      const t = DICT[lang.current]
      const [status, setStatus] = useState(undefined)
      const [config, setConfig] = useState(undefined)
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      const alive = useRef(true)

      const load = useCallback(async () => {
        try {
          const [nextStatus, nextConfig] = await Promise.all([getJson('/status'), getJson('/config')])
          if (!alive.current) return
          setStatus(nextStatus)
          setConfig({ ...nextConfig, allowedLoginsText: (nextConfig.allowedLogins || []).join('\n') })
          setError('')
        } catch (err) {
          if (alive.current) setError(t.errLoad + '：' + (err.message || String(err)))
        }
      }, [t])

      useEffect(() => {
        alive.current = true
        void load()
        const timer = setInterval(() => { void load() }, 4000)
        return () => { alive.current = false; clearInterval(timer) }
      }, [load])

      const restart = useCallback(async () => {
        setBusy(true); setError('')
        try {
          const next = await postJson('/restart', {})
          setStatus(next)
        } catch (err) {
          setError(t.errRestart + '：' + (err.message || String(err)))
        } finally {
          setBusy(false)
        }
      }, [t])

      const authority = status && status.fqdn
        ? (status.port === (status.mode === 'tls' ? 443 : 80) ? status.fqdn : `${status.fqdn}:${status.port}`)
        : ''

      return h('div', { style: rootStyle },
        error ? h('div', {
          role: 'alert',
          style: { ...caption, color: cDanger, marginBottom: '10px', padding: '8px', border: `1px solid ${cDanger}`, borderRadius: '8px' }
        }, error) : null,
        status ? h(StatusCard, { status, t, busy, onRestart: restart }) : h('div', { style: caption }, '…'),
        status ? h(CredentialCard, { status, t, onSaved: load, setError }) : null,
        status && status.canEditHostTrust === false && authority
          ? h(Section, { title: t.trustTitle },
              h('div', { style: caption }, t.trustManual.replace('{authority}', authority)),
              h('div', { style: { ...caption, marginTop: '6px', color: cSecondary } }, authority))
          : status && status.canEditHostTrust !== undefined
            ? h(Section, { title: t.trustTitle }, h('div', { style: caption }, t.trustAuto))
            : null,
        config ? h(ConfigCard, { t, config, onSaved: load, setError }) : null)
    }

    function apply(ctx) {
      try {
        ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: NS,
          order: 70,
          label: () => DICT[pickLang(ctx)].sectionTitle,
          inject: () => ({})
        }, () => h(Card, { ctx }))), 'tailscale: settings section')
      } catch (err) {
        try { console.error('[tailscale] 注册设置分区失败', err) } catch { /* ignore */ }
      }
    }

    const moduleExports = { inject: ['slots'], apply, name: NS }
    return moduleExports
  }
})
