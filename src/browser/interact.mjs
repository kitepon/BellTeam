// Click-target resolution for browser_interact (sidecar). Runs in the page; the driver turns its result into a real mouse click or a loud error.

function resolveClickTarget(selector, text) {
  const visible = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden' }
  const clickable = 'a,button,input[type=button],input[type=submit],[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],summary,label,[onclick]'
  const label = e => (e.innerText || e.value || e.getAttribute('aria-label') || '').trim().toLowerCase()
  let base = selector || ''
  let wanted = text || ''
  const has = /:has-text\((["'])(.*?)\1\)\s*$/u.exec(base)
  if (has) { wanted = has[2]; base = base.slice(0, has.index) }
  else if (/^text=/u.test(base)) { wanted = base.slice(5).replace(/^["']|["']$/gu, ''); base = '' }
  let pool
  try { pool = [...document.querySelectorAll(base || clickable)] } catch { return { error: 'INVALID_SELECTOR' } }
  const shown = pool.filter(visible)
  const q = wanted.trim().toLowerCase()
  const el = q ? (shown.find(e => label(e) === q) || shown.find(e => label(e).includes(q))) : (shown[0] ?? pool[0])
  if (!el) return { error: 'NOT_FOUND' }
  el.scrollIntoView({ block: 'center', inline: 'center' })
  const r = el.getBoundingClientRect()
  if (!r.width || !r.height) return { error: 'NOT_VISIBLE' }
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
}

export const clickTargetExpression = ({ selector, text }) =>
  `(${resolveClickTarget.toString()})(${JSON.stringify(typeof selector === 'string' ? selector : '')}, ${JSON.stringify(typeof text === 'string' ? text : '')})`

export const CLICK_ERRORS = {
  INVALID_SELECTOR: 'The selector is not valid CSS (use CSS, text=..., or CSS:has-text("..."))',
  NOT_FOUND: 'No visible element matched the selector/text',
  NOT_VISIBLE: 'The matched element has no visible area',
}
