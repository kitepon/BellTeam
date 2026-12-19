// browser_ux_audit (README "UX 監査"): one page, measured at several viewports/zooms over a single-tab CDP handle. Read-only: no input, no clicks; the page is only loaded and measured.
// The engine owns the session (isolated, cookie-less tab) and the secret-entry guard; this file owns the measurement. Contract: audit-gemini-web-wave2 (Trony) port "browser_ux_audit".
import { browserError } from './settings.mjs'

const DEFAULT_VIEWPORTS = [{ width: 390, height: 844, zoomPercent: 100 }, { width: 320, height: 700, zoomPercent: 200 }]
const MAX_VIEWPORTS = 4
const int = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi

export function normalizeUxInput({ url, viewports, zoomPercent, reducedMotion } = {}) {
  if (typeof url !== 'string' || !url.trim()) throw browserError('BROWSER_URL_INVALID', 400, 'Valid http/https URL is required')
  if (zoomPercent !== undefined && !int(zoomPercent, 50, 500)) throw browserError('BROWSER_UX_AUDIT_INVALID', 400, 'zoomPercent must be an integer 50..500')
  if (viewports !== undefined && (!Array.isArray(viewports) || !viewports.length || viewports.length > MAX_VIEWPORTS)) throw browserError('BROWSER_UX_AUDIT_INVALID', 400, 'viewports must hold 1..' + MAX_VIEWPORTS + ' entries')
  // Omitted viewports: the two standard ones (a phone at 100% and a small phone at 200%); an explicit zoomPercent replaces both zooms.
  const list = (viewports ?? DEFAULT_VIEWPORTS.map(v => ({ width: v.width, height: v.height, ...(zoomPercent === undefined ? { zoomPercent: v.zoomPercent } : {}) })))
    .map(v => {
      const zoom = v?.zoomPercent ?? zoomPercent ?? 100
      if (!int(v?.width, 200, 2000) || !int(v?.height, 200, 3000) || !int(zoom, 50, 500)) throw browserError('BROWSER_UX_AUDIT_INVALID', 400, 'viewport needs integer width 200..2000, height 200..3000, zoomPercent 50..500')
      return { width: v.width, height: v.height, zoomPercent: zoom }
    })
  return { url: url.trim(), viewports: list, reducedMotion: reducedMotion !== false }
}

// Runs in the page. Self-contained (it is sent as source): no outer references. Returns structure and numbers only, never page text.
export function pageAudit() {
  const CAP = 1500
  const rootEl = document.documentElement
  const visible = e => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' }
  const label = e => e.tagName.toLowerCase() + (e.id ? '#' + String(e.id).slice(0, 40) : '') + (typeof e.className === 'string' && e.className.trim() ? '.' + e.className.trim().split(/\s+/)[0].slice(0, 40) : '')
  const parse = s => { const m = /^rgba?\(([^)]+)\)$/.exec(String(s).trim()); if (!m) return null; const p = m[1].split(/[ ,\/]+/).filter(Boolean).map(Number); return p.length >= 3 && p.every(Number.isFinite) ? { r: p[0], g: p[1], b: p[2], a: p[3] ?? 1 } : null }
  const over = (top, bottom) => ({ r: top.r * top.a + bottom.r * (1 - top.a), g: top.g * top.a + bottom.g * (1 - top.a), b: top.b * top.a + bottom.b * (1 - top.a), a: 1 })
  const lum = c => { const f = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4 }; return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b) }
  const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05) }
  // Backdrops an element can sit on: layers from the element up to the first opaque colour, composited over white. A gradient contributes each of its colour stops as an alternative (the text is judged against the worst one); a url() image, or a gradient with no readable stop, makes it unknowable (null).
  const backdrops = el => {
    const layers = []
    for (let e = el; e; e = e.parentElement) {
      const s = getComputedStyle(e)
      const img = s.backgroundImage
      if (img && img !== 'none') {
        const stops = /gradient\(/.test(img) && !/url\(/.test(img) ? (img.match(/rgba?\([^)]*\)/g) || []).map(parse).filter(Boolean) : []
        if (!stops.length) return null
        layers.push(stops)
      }
      const c = parse(s.backgroundColor)
      if (c && c.a > 0) { layers.push([c]); if (c.a === 1) break }
    }
    return layers.reduceRight((unders, alts) => { const out = []; for (const u of unders) for (const a of alts) { const k = over(a, u); if (!out.some(o => Math.abs(o.r - k.r) + Math.abs(o.g - k.g) + Math.abs(o.b - k.b) < 1)) out.push(k) } return out.slice(0, 64) }, [{ r: 255, g: 255, b: 255, a: 1 }])
  }

  const overflow = { overflowX: rootEl.scrollWidth > innerWidth + 1, scrollWidth: rootEl.scrollWidth, innerWidth, offenders: [] }
  const all = [...document.querySelectorAll('body *')].slice(0, CAP)
  for (const e of all) {
    if (overflow.offenders.length >= 5) break
    const r = e.getBoundingClientRect()
    if (r.right > innerWidth + 1 && r.width > 0 && visible(e)) overflow.offenders.push({ el: label(e), right: Math.round(r.right), width: Math.round(r.width) })
  }

  const contrast = { checked: 0, unknown: 0, failures: 0, worst: [] }
  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE'])
  for (const e of all) {
    if (SKIP.has(e.tagName)) continue
    const own = [...e.childNodes].some(n => n.nodeType === 3 && n.textContent.trim())
    if (!own || !visible(e)) continue
    const s = getComputedStyle(e)
    const fg = parse(s.color), bgs = backdrops(e)
    if (!fg || !bgs) { contrast.unknown++; continue }
    const size = parseFloat(s.fontSize), large = size >= 24 || (size >= 18.66 && Number(s.fontWeight) >= 700)
    const need = large ? 3 : 4.5
    const got = Math.min(...bgs.map(bg => ratio(over({ ...fg, a: fg.a * (Number(s.opacity) || 1) }, bg), bg)))
    contrast.checked++
    if (got < need) { contrast.failures++; contrast.worst.push({ el: label(e), ratio: Math.round(got * 100) / 100, required: need, fontSize: Math.round(size) }) }
  }
  contrast.worst.sort((a, b) => a.ratio - b.ratio); contrast.worst.length = Math.min(contrast.worst.length, 10)

  const targets = { checked: 0, small: 0, list: [] }
  const INTERACTIVE = 'a[href], button, input:not([type="hidden"]), select, textarea, summary, [role="button"], [role="link"], [role="checkbox"], [role="radio"], [role="switch"], [role="tab"], [role="menuitem"], [tabindex]:not([tabindex="-1"])'
  for (const e of [...document.querySelectorAll(INTERACTIVE)].slice(0, CAP)) {
    if (e.disabled || !visible(e)) continue
    const s = getComputedStyle(e)
    if (e.tagName === 'A' && s.display === 'inline') continue // WCAG 2.5.8: a link inside a line of text is exempt
    const r = e.getBoundingClientRect()
    targets.checked++
    if (r.width < 44 || r.height < 44) { targets.small++; if (targets.list.length < 20) targets.list.push({ el: label(e), width: Math.round(r.width), height: Math.round(r.height) }) }
  }
  return { lang: rootEl.lang || '', title: document.title || '', innerWidth, innerHeight, devicePixelRatio, overflow, contrast, targets }
}
export const PAGE_AUDIT_EXPR = '(' + pageAudit.toString() + ')()'
export const MOTION_EXPR = "(() => { const a = document.getAnimations().filter(x => x.playState === 'running'); return { running: a.length, infinite: a.filter(x => x.effect?.getComputedTiming().iterations === Infinity).length } })()"

const clean = text => String(text ?? '').replace(/(https?:\/\/[^\s?#]+)[?#]\S*/gu, '$1').replace(/\s+/gu, ' ').slice(0, 200) // a query string can carry a token

export async function runUxAudit({ cdp, input, guard = () => {}, assertSafe, sleep = ms => new Promise(r => setTimeout(r, ms)), loadTimeoutMs = 20_000, totalTimeoutMs = 60_000, settleMs = 500 }) {
  const { url, viewports, reducedMotion } = input
  const errors = []
  let status = null
  let failedRequests = 0
  let onLoad
  const loaded = new Promise(r => { onLoad = r })
  const off = cdp.onEvent(msg => {
    const p = msg.params ?? {}
    if (msg.method === 'Page.loadEventFired') onLoad()
    else if (msg.method === 'Network.responseReceived' && p.type === 'Document') status = p.response?.status ?? status // the last document wins: redirects end at the final one
    else if (msg.method === 'Network.loadingFailed' && !p.canceled) failedRequests++
    else if (msg.method === 'Runtime.exceptionThrown' && errors.length < 20) errors.push({ kind: 'exception', message: clean(p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text) })
    else if (msg.method === 'Runtime.consoleAPICalled' && (p.type === 'error' || p.type === 'assert') && errors.length < 20) errors.push({ kind: 'console', message: clean((p.args ?? []).map(a => a.value ?? a.description ?? '').join(' ')) })
    else if (msg.method === 'Log.entryAdded' && p.entry?.level === 'error' && errors.length < 20) errors.push({ kind: p.entry.source ?? 'log', message: clean(p.entry.text) })
  })
  let timer
  const deadline = new Promise((_, rej) => { timer = setTimeout(() => rej(browserError('BROWSER_UX_AUDIT_TIMEOUT', 504, 'UX audit timed out')), totalTimeoutMs) })
  const evaluate = async expression => {
    guard()
    const res = await cdp.send('Runtime.evaluate', { expression, returnByValue: true })
    if (res?.exceptionDetails) throw browserError('BROWSER_UX_AUDIT_FAILED', 502, 'The page measurement threw')
    return res?.result?.value
  }
  const run = async () => {
    for (const d of ['Page', 'Network', 'Runtime', 'Log']) await cdp.send(d + '.enable')
    await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] })
    guard()
    await cdp.send('Page.navigate', { url: assertSafe(url) })
    let loadTimer
    await Promise.race([loaded, new Promise((_, rej) => { loadTimer = setTimeout(() => rej(browserError('BROWSER_UX_AUDIT_TIMEOUT', 504, 'The page did not finish loading')), loadTimeoutMs) })]).finally(() => clearTimeout(loadTimer))
    await sleep(settleMs)
    const finalUrl = assertSafe(await evaluate('location.href')) // a redirect to an internal host is refused after the fact; the sidecar egress rules block the connection itself
    const results = []
    let shot = null
    for (const v of viewports) {
      const z = v.zoomPercent / 100
      // Browser zoom Z% on a W x H device viewport is a W/Z x H/Z CSS viewport at devicePixelRatio Z. Never mobile: Chromium's mobile mode widens the layout viewport to the content (innerWidth = content width, or 980 without a meta viewport), which hides horizontal overflow.
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: Math.round(v.width / z), height: Math.round(v.height / z), deviceScaleFactor: z, mobile: false })
      await cdp.send('Emulation.setScrollbarsHidden', { hidden: true }) // the sidecar Chromium draws a classic 15px scrollbar that narrows the layout (390 -> 375) and re-wraps the page; Playwright's baseline has none
      await sleep(300)
      const m = await evaluate(PAGE_AUDIT_EXPR)
      results.push({ viewport: v, ...m })
      if (!shot) { guard(); shot = (await cdp.send('Page.captureScreenshot', { format: 'png' }))?.data ?? null }
    }
    let motion = null
    if (reducedMotion) {
      const normal = await evaluate(MOTION_EXPR)
      await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
      await sleep(300)
      const reduced = await evaluate(MOTION_EXPR)
      motion = { normal, reduced, honored: reduced.running < normal.running || normal.running === 0, note: 'honored = fewer running animations under prefers-reduced-motion: reduce (or none to begin with)' }
    }
    const first = results[0]
    return { url: finalUrl, status, lang: first.lang, title: first.title, errors, failedRequests, viewports: results.map(({ lang, title, ...rest }) => rest), reducedMotion: motion, screenshot: shot }
  }
  try { return await Promise.race([run(), deadline]) } finally {
    clearTimeout(timer); off()
    void cdp.send('Emulation.clearDeviceMetricsOverride').catch(() => {}) // not awaited: a hung handle must not hold the audit; the tab is closed right after anyway
  }
}
