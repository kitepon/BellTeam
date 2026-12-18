// Read-only sanitized DOM structure extractor for live UI incidents (kitepon/BellTeam is public: the output must carry no PII or secret).
//   node test/fixtures/browser/extract-dom-structure.mjs --endpoint http://127.0.0.1:9222 [--target <targetId>] > test/fixtures/browser/<name>.json
// One Runtime.evaluate, no input, no navigation. The page returns raw structure over the local CDP socket only; sanitize() is the single gate before anything is printed.
// Kept: tag, id, name, type, class, role, aria-*, disabled, contenteditable, data-test-id/-mode-id/-bt-seen/-challengetype, rect, clientRectsCount, visibility, offsetParent.
// Rewritten: data-identifier -> user@example.test; href/src -> origin + static path (no query/hash, ids -> :id, non-Google hosts -> example.test); aria-label/title/text -> UI allowlist or [label].
// shortcut: node's WebSocket global (Node 22+) and loopback endpoints only; upgrade to an authenticated CDP bridge when the sidecar is not reachable on loopback.

const KEEP = ['id', 'name', 'type', 'class', 'role', 'disabled', 'contenteditable', 'data-test-id', 'data-mode-id', 'data-bt-seen', 'data-challengetype', 'data-identifier',
  'aria-label', 'aria-invalid', 'aria-busy', 'aria-disabled', 'aria-checked', 'aria-pressed', 'aria-hidden', 'aria-live', 'aria-describedby', 'href', 'src', 'title']
const LABEL_TAGS = ['button', 'a', 'label', 'li', 'span', 'div']

export const LABEL_ALLOWLIST = new Set(['常に許可', 'Always allow', '許可しない', "Don't allow", '今回のみ許可', 'Allow once', '回答を停止', 'Stop', 'Stop response', 'Send', 'Send message', '送信', 'thumb_up', 'thumb_down',
  'Sign in', 'Log in', 'ログイン', 'Next', '次へ', 'Back', '戻る', 'Cancel', 'Try another way', '別の方法を試す', 'Use another account', '別のアカウントを使用', 'Enter your password', 'パスワードを入力', 'Show password', 'reCAPTCHA'])
const GOOGLE_HOST = /(^|\.)(google\.com|gstatic\.com)$/u

export const scrubLabel = v => (LABEL_ALLOWLIST.has(String(v ?? '').replace(/\s+/gu, ' ').trim()) ? String(v).replace(/\s+/gu, ' ').trim() : '[label]')
export const scrubToken = v => String(v ?? '').replace(/[A-Za-z0-9_-]{24,}/gu, ':id').replace(/\b[a-f0-9]{10,}\b/gu, ':id')
export function scrubUrl(v) {
  let u
  try { u = new URL(String(v), 'https://accounts.google.com') } catch { return '[url]' }
  const host = GOOGLE_HOST.test(u.hostname) ? u.origin : 'https://external.example.test'
  return host + u.pathname.split('/').map(s => (/^[a-f0-9]{10,}$/iu.test(s) || s.length >= 24 ? ':id' : s)).join('/')
}

// Runs in the page; the result stays on the local CDP socket until sanitize() has run.
export const DOM_STRUCTURE_EXPR = `(() => {
  const KEEP = ${JSON.stringify(KEEP)}, LABELS = ${JSON.stringify(LABEL_TAGS)}
  let budget = 2000
  const walk = e => {
    if (budget-- <= 0) return null
    const tag = e.tagName.toLowerCase()
    const attrs = {}
    for (const k of KEEP) if (e.hasAttribute(k)) attrs[k] = e.getAttribute(k)
    const r = e.getBoundingClientRect()
    const node = { tag, attrs, clientRectsCount: e.getClientRects().length, rect: [Math.round(r.width), Math.round(r.height)], visibility: getComputedStyle(e).visibility, offsetParent: e.offsetParent !== null }
    const own = [...e.childNodes].filter(n => n.nodeType === 3).map(n => n.textContent).join(' ').trim()
    if (LABELS.includes(tag) || e.getAttribute('role') === 'button') { const t = own || (e.children.length === 0 ? e.innerText : ''); if (t) node.text = t.slice(0, 200) }
    node.children = tag === 'script' || tag === 'style' || tag === 'svg' ? [] : [...e.children].map(walk).filter(Boolean)
    return node
  }
  return { path: location.pathname, readyState: document.readyState, top: window.top === window, root: walk(document.body) }
})()`

const EMAIL_OK = /^[^\s@]+@example\.test$/u
export function sanitize(raw) {
  const attr = (k, v) => k === 'data-identifier' ? 'user@example.test'
    : k === 'href' || k === 'src' ? scrubUrl(v)
    : k === 'aria-label' || k === 'title' ? scrubLabel(v)
    : scrubToken(v)
  const clean = n => {
    const out = { tag: n.tag, attrs: {}, clientRectsCount: n.clientRectsCount, rect: n.rect, visibility: n.visibility, offsetParent: n.offsetParent }
    for (const [k, v] of Object.entries(n.attrs ?? {})) out.attrs[k] = attr(k, v)
    if (n.text) out.text = scrubLabel(n.text)
    out.children = (n.children ?? []).map(clean)
    return out
  }
  const fixture = { path: String(raw.path).split('?')[0].split('/').map(s => (/^[a-f0-9]{10,}$/iu.test(s) ? ':id' : s)).join('/'), readyState: raw.readyState, top: raw.top, root: clean(raw.root) }
  const emails = JSON.stringify(fixture).match(/[^\s"@]*@[^\s"]*/gu) ?? []
  if (emails.some(e => !EMAIL_OK.test(e))) throw new Error('fixture still contains an e-mail address')
  return fixture
}

async function main(argv) {
  const arg = k => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined }
  const endpoint = new URL(arg('--endpoint') ?? 'http://127.0.0.1:9222')
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname)) throw new Error('loopback CDP endpoints only')
  const targets = await (await fetch(new URL('/json', endpoint))).json()
  const t = targets.find(x => x.type === 'page' && (!arg('--target') || x.id === arg('--target')))
  if (!t) throw new Error('no page target')
  const ws = new WebSocket(t.webSocketDebuggerUrl.replace(/^ws:\/\/[^/]+/u, 'ws://' + endpoint.host))
  const value = await new Promise((resolve, reject) => {
    ws.onerror = () => reject(new Error('cdp socket error'))
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: DOM_STRUCTURE_EXPR, returnByValue: true } }))
    ws.onmessage = m => { const d = JSON.parse(m.data); if (d.id === 1) { resolve(d.result?.result?.value); ws.close() } }
  })
  process.stdout.write(JSON.stringify(sanitize(value), null, 2) + '\n')
}
if (import.meta.url === `file://${process.argv[1]}`) main(process.argv.slice(2)).catch(e => { console.error(String(e.message)); process.exit(1) })
