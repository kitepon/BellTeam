// Appleアプリの認証画面試験用。公式CLIと資格情報には接続しない。
import { createServer } from 'node:http'

const harnesses = [
  { id: 'claude', name: 'Claude', members: 10, startWarning: null },
  { id: 'codex', name: 'Codex', members: 19, startWarning: 'Codexは、認証し直しを始めた時点で今の認証が消えます。途中でやめても元に戻りません。認証が済むまで、Codexを使うメンバーは起動できません。' },
  { id: 'grok', name: 'Grok', members: 3, startWarning: 'Grokは、認証し直しを途中でやめた時に今の認証が残るかを確かめられていません。' },
  { id: 'cursor', name: 'Cursor', members: 1, startWarning: null },
  { id: 'antigravity', name: 'Antigravity', members: 1, startWarning: null, reloginSupported: false },
]
let status = 'authenticated'
let failStatus = null
let blocked = null
let unreadable = null
let accounts = null // null: older body (404). 'fable': 1st limited for Fable. 'both': both slots limited for Fable.
let requests = []
let secondLimits = []
// opencode-seat.md "Ports for the apps": `/test/reset?opencode=1` adds the row with its data terms and the key setting.
let openCode = false
let openCodeKey = true
const openCodeRow = { id: 'opencode', name: 'OpenCode', members: 0, startWarning: null, startTerms: 'Google AI Ultraに入っている個人のGoogleアカウントで許可してください。お試し枠で送った内容は、Googleが製品の改善に使い、人が読むことがあります。' }
let antigravityLimits = []
// Claudeのslotごとの段階（Appleの認証の状態機械の撮影用）。null は従来の status に従う。
let claude = {}
const binding = { session_id: 'ui-session', launch_id: null, metadata_identity: 'metadata', native_id: 'native', pane_id: 'pane',
  server_pid: 101, server_started: '2026-11-11T11:00:00Z', pane_pid: 102, pane_started: '2026-11-11T11:00:01Z' }
const ui = (stage, extra = {}) => ({ schema: 'aiterm.auth-ui.v1', stage, binding: null, url: null, user_code: null, input: null,
  prompt_digest: null, choices: [], ...extra })
const claudeAuth = state => ({
  paste: { status: 'waiting', url: 'https://claude.ai/oauth/authorize', user_code: null, input_required: true, message: null, session_id: 'ui-session',
    auth_ui: ui('paste_code', { title: '認証コードを貼り付けてください', message: '公式サイトで承認すると表示されるコードを貼り付けます。', binding,
      url: 'https://claude.ai/oauth/authorize', input: 'authorization_code', prompt_digest: 'a'.repeat(64) }) },
  checking: { status: 'waiting', url: null, user_code: null, input_required: false, message: null, session_id: 'ui-session',
    auth_ui: ui('waiting', { title: '確認しています', message: '公式の応答を待っています。', binding }) },
  done: { status: 'authenticated', url: null, user_code: null, input_required: false, message: null, session_id: null,
    auth_ui: ui('complete', { title: 'ログイン状態を確認しました', message: '' }) },
  failed: { status: 'failed', url: null, user_code: null, input_required: false, session_id: null,
    message: '認証の状態を確かめられませんでした（通信できないか、認証の期限が切れています）。「認証し直す」で入り直せます。',
    auth_ui: ui('unavailable', { title: 'ログインの案内を取得できません', message: '認証の手順を確認できませんでした。' }) },
  blocked: { status: 'blocked', url: null, user_code: null, input_required: false, session_id: null,
    message: 'このAIは認証されていないか、認証の期限が切れています。「認証する」から公式サイトで認証してください。',
    auth_ui: ui('unavailable', { title: 'ログインの案内を取得できません', message: '認証の手順を確認できませんでした。' }) },
})[state]
let inputDelay = 0
// a451: per-AI install state (harness-cli.md). Absent = an older body without `install`. A press turns busy, then installed after installMs.
const installs = {}
let installMs = 3000
const reasons = { CLI_INSTALL_NETWORK: '通信できませんでした。', CLI_INSTALL_TIMEOUT: '時間内に終わりませんでした。' }
const installBody = (state, { busy = false, source = null, error = null } = {}) => {
  const reason = error ? reasons[error] ?? '入れる途中で失敗しました。' : ''
  const message = busy && state === 'installed' ? '最新版を入れています。今の版はそのまま使えます。'
    : error && state === 'installed' ? `前回、最新版を入れられませんでした。${reason}今の版はそのまま使えます。`
    : { checking: '確認しています。', not_installed: 'まだ入っていません。「最新版を入れる」で入れてください。', installing: '入れています。数分かかることがあります。',
        failed: `入れられませんでした。${reason}もう一度「最新版を入れる」を押してください。`,
        installed: source === 'image' ? '入っています（バージョン 2.1.0）。BellTeamに最初から入っている物です。「最新版を入れる」で、最新版をあなたの領域へ入れてそちらを使います。'
          : '入っています（バージョン 2.1.0）。「最新版を入れる」で最新版にできます。' }[state]
  const pressable = !busy && state !== 'checking'
  return { state, version: state === 'installed' ? '2.1.0' : null, source, busy, lastError: error ? { code: error, message: reason } : null,
    message, action: pressable ? 'install' : null, label: pressable ? '最新版を入れる' : null }
}
const missing = harness => ['not_installed', 'installing', 'failed'].includes(installs[harness]?.state)
const auth = harness => {
  const current = harness === blocked ? 'blocked' : status
  return { status: current, url: current === 'waiting' ? 'https://example.com/auth' : null,
    user_code: current === 'waiting' ? 'UI-TEST-CODE' : null, input_required: current === 'waiting',
    message: current === 'blocked' ? '認証し直すで入り直せます。' : null }
}
const openCodeSetting = () => ({ id: 'openCodeCredit', title: 'OpenCodeでGemini APIキーを使う', enabled: false,
  status: openCodeKey ? 'disabled' : 'unconfigured', fields: [{ key: 'apiKey', label: 'Gemini APIキー', secret: true, value: '', configured: openCodeKey, required: true }],
  guide: { steps: ['Google AI Studioで、Gemini APIのキーを作ります。', '料金は、キーを作ったGoogleのプロジェクトにかかります。', 'キーを下の欄に貼って、オンにします。'], link: { label: 'Google AI Studio', url: 'https://aistudio.google.com/apikey' } } })
const server = createServer(async (request, response) => {
  const url = new URL(request.url, 'http://localhost')
  const path = url.pathname
  const json = value => { response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify(value)) }
  if (path === '/test/reset') {
    status = 'authenticated'; failStatus = null; requests = []; claude = {}; inputDelay = 0
    for (const key of Object.keys(installs)) delete installs[key]
    installMs = Number(url.searchParams.get('installMs') ?? 3000)
    blocked = url.searchParams.get('blocked'); unreadable = url.searchParams.get('unreadable'); accounts = url.searchParams.get('accounts')
    secondLimits = accounts === 'reset' ? [{ scope: 'sonnet', limitId: 'fixture-second' }] : []
    antigravityLimits = accounts === 'reset' ? [{ scope: 'all', resetAt: '2026-12-31T03:00:00.000Z', limitId: 'fixture-antigravity' }, { scope: 'third_party', resetAt: null, limitId: 'fixture-third-party' }] : []
    openCode = url.searchParams.get('opencode') === '1'; openCodeKey = true
    return json({ ok: true })
  }
  // 一覧が全AIを読むので、失敗は対象のAIだけに当てる。
  if (path === '/test/fail-status') { failStatus = url.searchParams.get('harness') ?? 'codex'; return json({ ok: true }) }
  if (path === '/test/claude') {
    claude[url.searchParams.get('slot') ?? '1st'] = url.searchParams.get('state')
    inputDelay = Number(url.searchParams.get('delay') ?? inputDelay)
    return json({ ok: true })
  }
  if (path === '/test/install') {
    const harness = url.searchParams.get('harness')
    installs[harness] = { state: url.searchParams.get('state'), busy: url.searchParams.get('busy') === '1', source: url.searchParams.get('source'), error: url.searchParams.get('error') }
    return json({ ok: true })
  }
  if (path === '/test/proof') return json({ requests })
  const installRoute = path.match(/^\/api\/harness-auth\/([a-z]+)\/install$/)
  if (installRoute) {
    const harness = installRoute[1]
    requests.push({ path, method: request.method, body: null })
    const current = installs[harness]
    if (!current) { response.statusCode = 404; return json({ error: 'NOT_FOUND' }) }
    if (request.method === 'POST' && !current.busy) {
      current.busy = true; current.error = null
      if (current.state !== 'installed') current.state = 'installing'
      setTimeout(() => { installs[harness] = { state: 'installed', busy: false, source: 'user', error: null } }, installMs)
    }
    return json({ harness, install: installBody(current.state, current) })
  }
  if (path === '/api/harness-auth') return json({ harnesses: [...harnesses, ...(openCode ? [openCodeRow] : [])].map(h => installs[h.id] ? { ...h, install: installBody(installs[h.id].state, installs[h.id]) } : h) })
  if (path === '/api/accounts') {
    if (!accounts) { response.statusCode = 404; return json({ error: 'NOT_FOUND' }) }
    const exact = url.searchParams.get('limitScopes') === 'exact'
    requests.push({ path, exact, method: request.method })
    const oneSlot = (harness, limits) => ({ harness, slots: [{ slot: '1st', limits, seats: [] }], allLimited: [] })
    const at = hours => new Date(Date.now() + hours * 3600_000).toISOString()
    const fable = hours => [{ scope: 'fable', since: at(-1), resetAt: at(hours), resetSource: 'message' }]
    return json({ rules: [], harnesses: [{ harness: 'claude', slots: [
      { slot: '1st', loggedIn: true, label: 'owner@example.com', history: 'shared', limits: fable(2), seats: ['bot-one'] },
      { slot: '2nd', loggedIn: accounts !== 'signedout', signedOutAt: accounts === 'signedout' ? at(-1) : null, label: 'second@example.com', history: 'shared', limits: accounts === 'both' ? fable(30) : secondLimits, seats: accounts === 'both' ? [] : ['bot-three'] },
    ], allLimited: accounts === 'both' ? [{ scope: 'fable', earliestResetAt: at(2) }] : [] },
    oneSlot('antigravity', exact ? antigravityLimits : antigravityLimits.filter(limit => limit.scope === 'all')),
    ...(exact && accounts === 'reset' ? [
      oneSlot('codex', [{ scope: 'all', limitId: 'fixture-codex' }]),
      oneSlot('grok', [{ scope: 'all', limitId: 'fixture-grok' }]),
      oneSlot('cursor', [{ scope: 'other_models:cursor-smart', limitId: 'fixture-cursor' }]),
    ] : [])] })
  }
  if (request.method === 'POST' && path === '/api/accounts/claude/2nd/limits/reset' && accounts === 'reset') {
    let text = ''
    for await (const chunk of request) text += chunk
    const body = JSON.parse(text)
    requests.push({ path, exact: url.searchParams.get('limitScopes') === 'exact', method: request.method, body })
    const clearedScopes = secondLimits.filter(limit => body.observedLimits.some(observed =>
      observed.scope === limit.scope && observed.limitId === limit.limitId)).map(limit => limit.scope)
    secondLimits = secondLimits.filter(limit => !clearedScopes.includes(limit.scope))
    return json({ slot: '2nd', clearedScopes, limits: secondLimits })
  }
  if (request.method === 'POST' && path === '/api/accounts/antigravity/1st/limits/reset' && accounts === 'reset') {
    let text = ''
    for await (const chunk of request) text += chunk
    const body = JSON.parse(text)
    requests.push({ path, exact: url.searchParams.get('limitScopes') === 'exact', method: request.method, body })
    const clearedScopes = antigravityLimits.filter(limit => body.observedLimits.some(observed =>
      observed.scope === limit.scope && observed.limitId === limit.limitId)).map(limit => limit.scope)
    antigravityLimits = antigravityLimits.filter(limit => !clearedScopes.includes(limit.scope))
    return json({ slot: '1st', clearedScopes, limits: antigravityLimits })
  }
  if (path.startsWith('/api/harness-auth/')) {
    let text = ''
    for await (const chunk of request) text += chunk
    const body = text ? JSON.parse(text) : null
    requests.push({ path, method: request.method, body })
    const harness = path.split('/')[3]
    if (missing(harness) && !path.endsWith('/cancel')) { response.statusCode = 409; return json({ error: 'HARNESS_NOT_INSTALLED', message: 'まだ入っていません。AIの認証から入れてください。' }) }
    const slot = url.searchParams.get('slot') ?? '1st'
    if (harness === 'claude' && claude[slot]) {
      if (path.endsWith('/start')) claude[slot] = 'paste'
      if (path.endsWith('/cancel')) { claude[slot] = 'blocked'; return json({ harness, slot, auth: null }) }
      if (path.endsWith('/input')) {
        await new Promise(resolve => setTimeout(resolve, inputDelay))
        claude[slot] = 'checking'
      }
      return json({ harness, slot, auth: claudeAuth(claude[slot]) })
    }
    if (request.method === 'GET' && (harness === failStatus || harness === unreadable)) {
      if (harness === failStatus) failStatus = null
      response.statusCode = 500
      return json({ error: 'AUTH_STATUS_FAILED', message: '試験の通信エラーです。状態を更新してください。' })
    }
    // Antigravityは認証済みなら何も変えず、未認証なら公式の認証を始める。
    if (path.endsWith('/start') && path.includes('/antigravity/') && harness !== blocked) return json({ harness, auth: auth(harness) })
    if (harness === 'opencode') {
      if (path.endsWith('/start') && body?.terms_shown !== true) { response.statusCode = 409; return json({ error: 'HARNESS_AUTH_TERMS_REQUIRED', message: 'アプリの更新が必要です。' }) }
      return json({ harness, startTerms: openCodeRow.startTerms, auth: { status: 'blocked', url: null, user_code: null, input_required: false, message: null } })
    }
    if (path.endsWith('/start')) { status = 'waiting'; blocked = null }
    if (path.endsWith('/input') && body?.text) status = 'authenticated'
    if (path.endsWith('/cancel')) { status = 'blocked'; return json({ harness: 'codex', auth: null }) }
    return json({ harness, auth: auth(harness) })
  }
  if (path === '/api/settings/rateLimitFallback' && accounts === 'reset') {
    return json({ rateLimitFallback: { revision: 'fixture', patterns: [{ steps: [
      { harness: 'codex', model: 'codex-home' }, { harness: 'grok', model: 'grok-skipped' },
      { harness: 'cursor', model: 'cursor-available' },
    ] }] } })
  }
  if (path === '/api/models' && accounts === 'reset') return json({ models: {} })
  if (openCode && path === '/api/settings/openCodeCredit' && request.method === 'PATCH') {
    let text = ''
    for await (const chunk of request) text += chunk
    const body = JSON.parse(text)
    requests.push({ path, method: request.method, body })
    if (body.values?.apiKey === '') openCodeKey = false
    return json({ setting: openCodeSetting() })
  }
  if (path === '/api/session' && openCode) return json({ authenticated: true, authMode: 'none' })
  if (path === '/api/settings') return json({ settings: openCode ? [openCodeSetting()] : [] })
  if (path === '/api/subscription') return json({ subscription: { accessMode: 'developer', entitled: false, canUseAI: true } })
  response.statusCode = 404
  json({ error: 'NOT_FOUND' })
})
server.listen(0, '127.0.0.1', () => console.log(JSON.stringify({ url: `http://127.0.0.1:${server.address().port}` })))
