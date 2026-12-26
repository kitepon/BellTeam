// DOM mirror (Phase 1): page-side capture + server-side sanitising for the sandboxed client iframe.
// Contract: docs/architecture/modules/browser/README.md ("DOM ミラー").

export const DOM_SIZE_LIMIT_BYTES = 1.5 * 1024 * 1024
export const FALLBACK_REASONS = ['large_canvas_or_webgl', 'active_video', 'large_cross_origin_iframe', 'dom_size_limit', 'asset_error_burst', 'height_mismatch', 'dom_render_error']
const BT_ID = /^bt-\d{1,9}$/u

// Runs inside the page. Tags interactive elements, clones the document and returns the clone's HTML + layout signals.
// The clone (not the live page) is stripped, so the page itself is never altered beyond data-bt-id tags.
function capturePage() {
  const interactive = 'a[href],button,input,select,textarea,summary,label,[role=button],[role=link],[onclick],[tabindex]'
  window.__btN ||= 0
  for (const el of document.querySelectorAll(interactive)) if (!el.dataset.btId) el.dataset.btId = 'bt-' + (++window.__btN)
  const vw = innerWidth, vh = innerHeight
  const shown = el => {
    const r = el.getBoundingClientRect()
    if (!el.getClientRects().length || getComputedStyle(el).visibility === 'hidden') return 0
    const w = Math.max(0, Math.min(r.right, vw) - Math.max(r.left, 0)), h = Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0))
    return (w * h) / (vw * vh)
  }
  const signals = []
  if ([...document.querySelectorAll('input[type=password]')].some(el => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden')) signals.push('login_page')
  if ([...document.querySelectorAll('canvas')].some(el => shown(el) >= 0.15)) signals.push('large_canvas_or_webgl')
  if ([...document.querySelectorAll('video')].some(el => shown(el) >= 0.1)) signals.push('active_video')
  if ([...document.querySelectorAll('iframe')].some(el => {
    let cross = true
    try { cross = !el.contentDocument } catch {}
    return cross && shown(el) >= 0.15 && new URL(el.src || 'about:blank', location.href).origin !== location.origin
  })) signals.push('large_cross_origin_iframe')

  const clone = document.documentElement.cloneNode(true)
  const cssText = sheet => { try { return [...sheet.cssRules].map(r => r.cssText).join('\n') } catch { return null } }
  const origStyles = document.querySelectorAll('style'), cloneStyles = clone.querySelectorAll('style')
  origStyles.forEach((el, i) => { const t = el.sheet && cssText(el.sheet); if (t != null && cloneStyles[i]) cloneStyles[i].textContent = t })
  const adopted = (document.adoptedStyleSheets || []).map(cssText).filter(Boolean).join('\n')
  if (adopted) { const s = document.createElement('style'); s.textContent = adopted; clone.querySelector('head')?.append(s) }
  const origFields = document.querySelectorAll('input,textarea,select'), cloneFields = clone.querySelectorAll('input,textarea,select')
  origFields.forEach((el, i) => {
    const c = cloneFields[i]
    if (!c) return
    if (el.tagName === 'TEXTAREA') c.textContent = el.value
    else if (el.tagName === 'SELECT') [...c.options].forEach((o, j) => o.toggleAttribute('selected', el.options[j]?.selected))
    else if (el.type === 'checkbox' || el.type === 'radio') c.toggleAttribute('checked', el.checked)
    else c.setAttribute('value', el.type === 'password' ? '' : el.value)
  })
  clone.querySelectorAll('script,noscript,object,embed').forEach(el => el.remove())
  for (const el of [clone, ...clone.querySelectorAll('*')]) {
    for (const a of [...el.attributes]) if (/^on/i.test(a.name)) el.removeAttribute(a.name)
  }
  return { html: '<!doctype html>' + clone.outerHTML, baseUrl: location.href, viewport: { width: vw, height: vh },
    docHeight: document.documentElement.scrollHeight, scrollX: Math.round(scrollX), scrollY: Math.round(scrollY), signals }
}

// Installed once per page (and on every new document): reports DOM changes and scrolls through the CDP binding, only while watching.
function installWatcher() {
  if (window.__btWatcher) return
  window.__btWatcher = true
  let timer = null
  const ping = payload => { if (window.__btWatch && typeof window.btDomChanged === 'function') window.btDomChanged(payload) }
  const mo = new MutationObserver(records => { if (!window.__btWatch || timer || records.every(r => r.attributeName === 'data-bt-id')) return; timer = setTimeout(() => { timer = null; ping('d') }, 120) })
  mo.observe(document, { subtree: true, childList: true, attributes: true, characterData: true })
  let st = null
  addEventListener('scroll', () => { if (!window.__btWatch || st) return; st = setTimeout(() => { st = null; ping('s:' + Math.round(scrollX) + ',' + Math.round(scrollY)) }, 100) }, { passive: true })
  addEventListener('input', () => ping('d'), true)
}

export const DOM_CAPTURE_EXPRESSION = `(${capturePage.toString()})()`
export const DOM_WATCHER_SOURCE = `(${installWatcher.toString()})()`
export const domWatchExpression = on => `window.__btWatch = ${on ? 'true' : 'false'}`

// Splice from one mirror to the next: next = base.slice(0, prefix) + insert + base.slice(base.length - suffix).
// Offsets are UTF-16 units, never overlap and never split a surrogate pair.
export function domSplice(base, next) {
  const max = Math.min(base.length, next.length)
  let prefix = 0
  while (prefix < max && base.charCodeAt(prefix) === next.charCodeAt(prefix)) prefix++
  if (prefix > 0 && (base.charCodeAt(prefix - 1) & 0xfc00) === 0xd800) prefix--
  let suffix = 0
  while (suffix < max - prefix && base.charCodeAt(base.length - 1 - suffix) === next.charCodeAt(next.length - 1 - suffix)) suffix++
  if (suffix > 0 && (base.charCodeAt(base.length - suffix) & 0xfc00) === 0xdc00) suffix--
  return { prefix, suffix, insert: next.slice(prefix, next.length - suffix) }
}

// Page-side resolution of data-bt-id. Returns the centre of the element (after scrolling it into view) for a trusted CDP click.
export function domTargetExpression(btId) {
  if (!BT_ID.test(btId)) throw new Error('INVALID_BT_ID')
  return `(() => { const el = document.querySelector('[data-bt-id="${btId}"]'); if (!el) return null
    el.scrollIntoView({ block: 'nearest', inline: 'nearest' }); const r = el.getBoundingClientRect()
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 } })()`
}

// Sets a form value the way a user would (native setter + input/change events so React-style apps see it).
export function domSetValueExpression(btId, value) {
  if (!BT_ID.test(btId)) throw new Error('INVALID_BT_ID')
  return `(() => { const el = document.querySelector('[data-bt-id="${btId}"]'); if (!el) return false; el.focus?.()
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype
    const set = Object.getOwnPropertyDescriptor(proto, 'value')?.set
    if (el.type === 'checkbox' || el.type === 'radio') el.checked = ${JSON.stringify(value)} === 'true'; else set ? set.call(el, ${JSON.stringify(value)}) : (el.value = ${JSON.stringify(value)})
    el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return true })()`
}

export const domFocusExpression = btId => {
  if (!BT_ID.test(btId)) throw new Error('INVALID_BT_ID')
  return `document.querySelector('[data-bt-id="${btId}"]')?.focus?.()`
}

const URL_ATTRS = /^(href|src|action|formaction|xlink:href|data|poster|srcdoc)$/iu
const BLOCKED = ['script', 'noscript', 'object', 'embed']

// Second layer after the page-side strip: nothing from the page may reach the client as executable markup.
export function sanitizeMirrorHtml(html, baseUrl) {
  let out = String(html)
  for (const tag of BLOCKED) {
    out = out.replace(new RegExp(`<${tag}\\b[\\s\\S]*?<\\/${tag}\\s*>`, 'giu'), '')
    out = out.replace(new RegExp(`<\\/?${tag}\\b[^>]*>`, 'giu'), '')
  }
  out = out.replace(/<base\b[^>]*>/giu, '').replace(/<meta\b[^>]*http-equiv\s*=[^>]*>/giu, '')
  out = out.replace(/<([a-zA-Z][^\s/>]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/gu, (whole, name, attrs) => {
    const cleaned = attrs.replace(/([^\s"'=/<>]+)(\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/gu, (match, attr, _eq, dq, sq, bare) => {
      if (/^on/iu.test(attr)) return ''
      const value = dq ?? sq ?? bare ?? ''
      if (URL_ATTRS.test(attr) && (/^srcdoc$/iu.test(attr) || /^[\s\u0000-\u001f]*(javascript|vbscript):/iu.test(value.replace(/[\u0000-\u001f\s]/gu, '')) || /^[\s\u0000-\u001f]*(javascript|vbscript):/iu.test(value))) return ''
      return match
    })
    return `<${name}${cleaned}>`
  })
  const head = `<meta http-equiv="Content-Security-Policy" content="script-src 'none'; object-src 'none';"><base href="${String(baseUrl).replace(/[&"<>]/gu, ch => ({ '&': '&amp;', '"': '&quot;', '<': '&lt;', '>': '&gt;' })[ch])}">`
  return /<head\b[^>]*>/iu.test(out) ? out.replace(/<head\b[^>]*>/iu, m => m + head) : /<html\b[^>]*>/iu.test(out) ? out.replace(/<html\b[^>]*>/iu, m => m + head) : head + out
}
