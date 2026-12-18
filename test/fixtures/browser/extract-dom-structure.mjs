// Read-only sanitized DOM structure extractor for live UI incidents.
//   node test/fixtures/browser/extract-dom-structure.mjs --endpoint http://127.0.0.1:9222 [--target <targetId>] > test/fixtures/browser/<name>.json
// Sends one Runtime.evaluate (no input, no navigation). Output keeps structure only: tags, data-test-id, role, aria-*, disabled, type, name, class, id,
// rects, control labels. It never keeps values, URLs (only the pathname without query), body text, e-mail addresses or identifiers.
// shortcut: node's WebSocket global (Node 22+) and loopback endpoints only; upgrade to an authenticated CDP bridge when the sidecar is not reachable on loopback.

const KEEP = ['data-test-id', 'data-challengetype', 'role', 'type', 'name', 'class', 'id', 'disabled', 'aria-invalid', 'aria-busy', 'aria-disabled', 'aria-hidden', 'aria-live', 'aria-label', 'aria-describedby']
const LABEL_TAGS = ['button', 'a', 'label', 'li']

export const scrub = text => String(text ?? '').replace(/\S+@\S+/gu, '[email]').replace(/\s+/gu, ' ').trim().slice(0, 60)

// Runs in the page. href/src survive only as the literal that google-login matches on.
export const DOM_STRUCTURE_EXPR = `(() => {
  const KEEP = ${JSON.stringify(KEEP)}, LABELS = ${JSON.stringify(LABEL_TAGS)}
  let budget = 2000
  const walk = (e, ident) => {
    if (budget-- <= 0) return null
    const tag = e.tagName.toLowerCase()
    const attrs = {}
    for (const k of KEEP) if (e.hasAttribute(k)) attrs[k] = e.getAttribute(k)
    const href = e.getAttribute('href') || '', src = e.getAttribute('src') || ''
    if (/accounts\\.google\\.com\\/ServiceLogin/.test(href)) attrs.href = 'accounts.google.com/ServiceLogin'
    if (/recaptcha/.test(src)) attrs.src = 'recaptcha'
    if (e.hasAttribute('data-identifier')) attrs['data-identifier'] = 'redacted'
    const r = e.getBoundingClientRect()
    const node = { tag, attrs, rects: e.getClientRects().length, rect: [Math.round(r.width), Math.round(r.height)] }
    const holdsIdentity = ident || e.hasAttribute('data-identifier') || !!e.querySelector('[data-identifier]')
    const own = [...e.childNodes].filter(n => n.nodeType === 3).map(n => n.textContent).join(' ')
    if (LABELS.includes(tag) || e.getAttribute('role') === 'button') { if (!holdsIdentity) node.text = own || (e.children.length === 0 ? e.innerText : '') }
    node.children = tag === 'script' || tag === 'style' || tag === 'svg' ? [] : [...e.children].map(c => walk(c, holdsIdentity)).filter(Boolean)
    return node
  }
  return { path: location.pathname, readyState: document.readyState, top: window.top === window, root: walk(document.body, false) }
})()`

// Second pass in Node: the page is not trusted to have scrubbed.
export function sanitize(raw) {
  const clean = n => {
    const out = { tag: n.tag, attrs: {}, rects: n.rects, rect: n.rect }
    for (const [k, v] of Object.entries(n.attrs ?? {})) out.attrs[k] = scrub(v)
    if (n.text) out.text = scrub(n.text)
    out.children = (n.children ?? []).map(clean)
    return out
  }
  const fixture = { path: String(raw.path).split('?')[0], readyState: raw.readyState, top: raw.top, root: clean(raw.root) }
  if (/@/u.test(JSON.stringify(fixture))) throw new Error('fixture still contains an @')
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
