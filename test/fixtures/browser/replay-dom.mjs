// Minimal DOM over a sanitized fixture (see extract-dom-structure.mjs): just enough for google-login's STATE_EXPR selectors.
// shortcut: selector subset (tag, #id, [attr], [attr="v"], [attr*="v"], comma lists), no combinators; upgrade to a real DOM library when a selector needs more.
const flat = n => [n, ...n.children.flatMap(flat)]
const wrap = n => ({
  getClientRects: () => Array.from({ length: n.clientRectsCount }),
  getAttribute: k => n.attrs[k] ?? null,
  hasAttribute: k => k in n.attrs,
  get innerText() { return n.text ?? '' },
  get href() { return n.attrs.href ?? '' },
})
function matches(n, sel) {
  const m = /^([a-z0-9]*)(?:#([\w-]+))?((?:\[[^\]]+\])*)$/iu.exec(sel.trim())
  if (!m) throw new Error('unsupported selector ' + sel)
  if (m[1] && n.tag !== m[1]) return false
  if (m[2] && n.attrs.id !== m[2]) return false
  for (const [, k, op, v] of m[3].matchAll(/\[([\w-]+)(?:(\*?=)"([^"]*)")?\]/gu)) {
    const a = n.attrs[k]
    if (a === undefined) return false
    if (op === '=' && a !== v) return false
    if (op === '*=' && !a.includes(v)) return false
  }
  return true
}
// new Function('document', 'location', 'window', 'return ' + expression)(...domGlobals(fixture))
export function domGlobals(fixture) {
  const nodes = flat(fixture.root)
  const document = { readyState: fixture.readyState, querySelectorAll: s => nodes.filter(n => s.split(',').some(p => matches(n, p))).map(wrap), querySelector: () => null }
  const location = { href: 'https://accounts.google.com' + fixture.path }
  const win = {}
  win.top = fixture.top ? win : {}
  return [document, location, win]
}
