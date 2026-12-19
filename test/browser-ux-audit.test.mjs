import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { normalizeUxInput, pageAudit, runUxAudit } from '../src/browser/ux-audit.mjs'
import { createBrowserService } from '../src/browser/engine.mjs'
import { assertSafeNavigationUrl } from '../src/browser/settings.mjs'
import { callBrowserTool } from '../src/browser/mcp.mjs'

const MCP_IMAGE = Symbol.for('bellteam.mcp.image')
const assertSafe = u => assertSafeNavigationUrl(u)
const AUDIT = { lang: 'ja', title: 'T', innerWidth: 390, innerHeight: 844, devicePixelRatio: 1, overflow: { overflowX: false, scrollWidth: 390, innerWidth: 390, offenders: [] }, contrast: { checked: 3, unknown: 0, failures: 0, worst: [] }, targets: { checked: 2, small: 0, list: [] } }

// Fake single-tab CDP handle: Page.navigate fires the page's events, then the measurements answer from canned values.
function fakeCdp({ finalUrl = 'https://example.org/', loads = true, motion = [{ running: 3, infinite: 1 }, { running: 0, infinite: 0 }] } = {}) {
  const log = []; const listeners = new Set(); let m = 0
  const emit = (method, params) => listeners.forEach(l => l({ method, params }))
  return {
    log,
    onEvent: fn => { listeners.add(fn); return () => listeners.delete(fn) },
    async send(method, params = {}) {
      log.push({ method, params })
      if (method === 'Page.navigate') {
        emit('Network.responseReceived', { type: 'Document', response: { status: 200 } })
        emit('Runtime.consoleAPICalled', { type: 'error', args: [{ value: 'boom https://example.org/a?token=SECRET#x' }] })
        emit('Runtime.exceptionThrown', { exceptionDetails: { text: 'Uncaught', exception: { description: 'TypeError: x' } } })
        emit('Network.loadingFailed', { canceled: false })
        if (loads) emit('Page.loadEventFired', {})
        return {}
      }
      if (method === 'Page.captureScreenshot') return { data: 'AAAA' }
      if (method === 'Runtime.evaluate') {
        if (params.expression === 'location.href') return { result: { value: finalUrl } }
        if (params.expression.includes('getAnimations')) return { result: { value: motion[Math.min(m++, motion.length - 1)] } }
        return { result: { value: AUDIT } }
      }
      return {}
    },
  }
}
const run = (cdp, over = {}) => runUxAudit({ cdp, input: normalizeUxInput({ url: 'https://example.org/' }), assertSafe, sleep: async () => {}, ...over })

test('ux-input: defaults are 390x844@100% and 320x700@200%, zoomPercent applies to viewports without their own, bad values are refused', () => {
  assert.deepEqual(normalizeUxInput({ url: 'https://a.test/' }).viewports, [{ width: 390, height: 844, zoomPercent: 100 }, { width: 320, height: 700, zoomPercent: 200 }])
  assert.deepEqual(normalizeUxInput({ url: 'https://a.test/', zoomPercent: 150 }).viewports.map(v => v.zoomPercent), [150, 150])
  assert.deepEqual(normalizeUxInput({ url: 'https://a.test/', viewports: [{ width: 800, height: 600 }, { width: 400, height: 800, zoomPercent: 300 }], zoomPercent: 125 }).viewports.map(v => v.zoomPercent), [125, 300])
  assert.equal(normalizeUxInput({ url: 'https://a.test/' }).reducedMotion, true)
  assert.equal(normalizeUxInput({ url: 'https://a.test/', reducedMotion: false }).reducedMotion, false)
  for (const bad of [{ viewports: [] }, { viewports: [{ width: 10, height: 800 }] }, { viewports: new Array(5).fill({ width: 400, height: 800 }) }, { zoomPercent: 1000 }, { zoomPercent: 1.5 }]) {
    assert.throws(() => normalizeUxInput({ url: 'https://a.test/', ...bad }), e => e.code === 'BROWSER_UX_AUDIT_INVALID')
  }
})

test('ux-ok: every viewport is measured with the browser-zoom equivalent metrics, the screenshot is the first viewport, and the tab state is restored', async () => {
  const cdp = fakeCdp()
  const r = await run(cdp)
  const metrics = cdp.log.filter(c => c.method === 'Emulation.setDeviceMetricsOverride').map(c => c.params)
  assert.deepEqual(metrics, [{ width: 390, height: 844, deviceScaleFactor: 1, mobile: false }, { width: 160, height: 350, deviceScaleFactor: 2, mobile: false }])
  assert.deepEqual(cdp.log.filter(c => c.method === 'Emulation.setScrollbarsHidden').map(c => c.params), [{ hidden: true }, { hidden: true }]) // classic scrollbars would narrow the layout by 15px
  assert.equal(cdp.log.filter(c => c.method === 'Page.captureScreenshot').length, 1)
  assert.equal(r.screenshot, 'AAAA')
  assert.deepEqual([r.status, r.lang, r.title, r.failedRequests, r.url], [200, 'ja', 'T', 1, 'https://example.org/'])
  assert.deepEqual(r.viewports.map(v => v.viewport), [{ width: 390, height: 844, zoomPercent: 100 }, { width: 320, height: 700, zoomPercent: 200 }])
  assert.equal(cdp.log.at(-1).method, 'Emulation.clearDeviceMetricsOverride')
  // page errors: kept, with the query string of a URL in the message dropped
  assert.deepEqual(r.errors.map(e => e.kind), ['console', 'exception'])
  assert.ok(!JSON.stringify(r.errors).includes('SECRET') && r.errors[0].message.includes('https://example.org/a'))
})

test('ux-reduced-motion: the check runs under prefers-reduced-motion: reduce and says whether animations stopped', async () => {
  const cdp = fakeCdp()
  const r = await run(cdp)
  assert.deepEqual(cdp.log.filter(c => c.method === 'Emulation.setEmulatedMedia').map(c => c.params.features[0].value), ['no-preference', 'reduce'])
  assert.deepEqual([r.reducedMotion.normal.running, r.reducedMotion.reduced.running, r.reducedMotion.honored], [3, 0, true])
  assert.equal((await run(fakeCdp({ motion: [{ running: 2, infinite: 2 }] }))).reducedMotion.honored, false)
  const off = fakeCdp(); const r2 = await runUxAudit({ cdp: off, input: normalizeUxInput({ url: 'https://example.org/', reducedMotion: false }), assertSafe, sleep: async () => {} })
  assert.equal(r2.reducedMotion, null)
})

test('ux-ssrf-refused: an internal or non-http URL is refused before any tab exists, and a redirect that ends on an internal host is refused after load (ux-final-url-blocked)', async () => {
  const cdp = fakeCdp()
  await assert.rejects(run(cdp, { input: normalizeUxInput({ url: 'http://127.0.0.1:8080/' }) }), e => e.code === 'BROWSER_SSRF_BLOCKED')
  assert.ok(!cdp.log.some(c => c.method === 'Page.navigate'))
  await assert.rejects(run(fakeCdp({ finalUrl: 'http://169.254.169.254/latest' })), e => e.code === 'BROWSER_SSRF_BLOCKED')
  await assert.rejects(run(fakeCdp(), { input: normalizeUxInput({ url: 'file:///etc/passwd' }) }), e => e.code === 'BROWSER_URL_SCHEME_FORBIDDEN')
})

test('ux-load-timeout: a page that never finishes loading fails with BROWSER_UX_AUDIT_TIMEOUT and the tab emulation is cleared', async () => {
  const cdp = fakeCdp({ loads: false })
  await assert.rejects(run(cdp, { loadTimeoutMs: 20 }), e => e.code === 'BROWSER_UX_AUDIT_TIMEOUT')
  assert.equal(cdp.log.at(-1).method, 'Emulation.clearDeviceMetricsOverride')
})

test('ux-total-timeout: a CDP call that hangs is cut by the overall deadline', async () => {
  const cdp = { ...fakeCdp(), send: () => new Promise(() => {}) }
  await assert.rejects(run(cdp, { totalTimeoutMs: 20 }), e => e.code === 'BROWSER_UX_AUDIT_TIMEOUT')
})

test('ux-secret-guard: the audit stops when the tab is a secret-entry tab, before any measurement or screenshot', async () => {
  const cdp = fakeCdp()
  await assert.rejects(run(cdp, { guard: () => { throw Object.assign(new Error('x'), { code: 'BROWSER_TARGET_SECRET_ENTRY' }) } }), e => e.code === 'BROWSER_TARGET_SECRET_ENTRY')
  assert.ok(!cdp.log.some(c => c.method === 'Page.captureScreenshot' || c.method === 'Page.navigate'))
})

// A stub DOM: just the members pageAudit reads.
function stubDom(specs, { innerWidth = 390 } = {}) {
  const mk = s => {
    const el = { tagName: (s.tag ?? 'div').toUpperCase(), id: s.id ?? '', className: s.cls ?? '', disabled: s.disabled, parentElement: null, childNodes: s.text ? [{ nodeType: 3, textContent: s.text }] : [],
      style: { color: 'rgb(0, 0, 0)', backgroundColor: 'rgba(0, 0, 0, 0)', backgroundImage: 'none', fontSize: '16px', fontWeight: '400', opacity: '1', visibility: 'visible', display: 'block', ...s.style },
      rect: { width: 100, height: 20, right: 100, ...s.rect }, interactive: !!s.interactive }
    el.getBoundingClientRect = () => el.rect
    return el
  }
  const els = specs.map(mk)
  const body = mk({ tag: 'body', style: { backgroundColor: 'rgb(255, 255, 255)' } })
  els.forEach(e => { e.parentElement = body })
  const document = {
    documentElement: { lang: 'en', scrollWidth: Math.max(innerWidth, ...els.map(e => e.rect.right)) }, title: 'Stub',
    querySelectorAll: sel => sel === 'body *' ? els : els.filter(e => e.interactive),
  }
  const fn = new Function('document', 'getComputedStyle', 'innerWidth', 'innerHeight', 'devicePixelRatio', 'return (' + pageAudit.toString() + ')()')
  return fn(document, e => e.style, innerWidth, 844, 1)
}

test('ux-page-audit: contrast (large-text threshold, image backdrops unknown), 44x44 targets (inline links exempt, disabled skipped) and horizontal overflow', () => {
  const r = stubDom([
    { text: 'ok', style: { color: 'rgb(0, 0, 0)' } },
    { id: 'grey', text: 'SENTINEL-LOW', style: { color: 'rgb(153, 153, 153)' } },
    { text: 'SENTINEL-BIG', style: { color: 'rgb(130, 130, 130)', fontSize: '28px' } },
    { text: 'on image', style: { backgroundImage: 'url(x.png)' } },
    { text: 'on gradient ok', style: { color: 'rgb(0, 0, 0)', backgroundImage: 'linear-gradient(rgba(255, 255, 255, 0.5), rgba(0, 0, 0, 0))' } },
    { id: 'grad-bad', text: 'SENTINEL-GRAD', style: { color: 'rgb(0, 0, 0)', backgroundImage: 'linear-gradient(rgb(255, 255, 255), rgb(10, 10, 10))' } },
    { tag: 'button', id: 'tiny', interactive: true, rect: { width: 30, height: 30, right: 30 } },
    { tag: 'button', interactive: true, rect: { width: 48, height: 48, right: 48 } },
    { tag: 'a', interactive: true, style: { display: 'inline' }, rect: { width: 20, height: 12, right: 20 } },
    { tag: 'button', interactive: true, disabled: true, rect: { width: 10, height: 10, right: 10 } },
    { id: 'wide', rect: { width: 600, height: 20, right: 600 } },
  ])
  assert.deepEqual([r.contrast.checked, r.contrast.failures, r.contrast.unknown], [5, 2, 1]) // gradient stops are measured, the worst stop decides
  assert.deepEqual(r.contrast.worst.map(w => [w.el, w.required]), [['div#grad-bad', 4.5], ['div#grey', 4.5]])
  assert.ok(r.contrast.worst[1].ratio > 2.8 && r.contrast.worst[1].ratio < 2.9 && r.contrast.worst[0].ratio < 1.1)
  assert.deepEqual([r.targets.checked, r.targets.small, r.targets.list[0].el], [2, 1, 'button#tiny'])
  assert.deepEqual([r.overflow.overflowX, r.overflow.offenders.map(o => o.el)], [true, ['div#wide']])
  assert.deepEqual([r.lang, r.title], ['en', 'Stub'])
  assert.ok(!JSON.stringify(r).includes('SENTINEL'), 'no page text in the report')
})

async function service(t, driver, extra = {}) {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-ux-')); t.after(() => rm(root, { recursive: true, force: true }))
  const bots = new Map([['bot-a', { id: 'bot-a' }]]); bots.refresh = async () => {}
  let made = 0
  const browser = createBrowserService({ root, bots, driverFactory: async () => { made++; return driver }, ...extra })
  await browser.initialize(); t.after(() => browser.close())
  return { browser, made: () => made }
}
const auditDriver = (over = {}) => {
  const closed = []; const cdp = fakeCdp()
  return { closed, cdp, onTargetEvent: () => () => {}, sweepTabs: async () => 0, close: async () => {}, closeTab: async id => { closed.push(id) },
    createIsolatedTab: async () => ({ targetId: 'iso1' }), cdpForTarget: async () => ({ send: cdp.send, onEvent: cdp.onEvent, dispose() {} }), ...over }
}

test('ux-engine: the audit runs in an isolated tab that is closed afterwards, success or failure; an internal URL never builds a driver', async t => {
  const driver = auditDriver()
  const { browser, made } = await service(t, driver)
  await assert.rejects(browser.uxAudit({ botId: 'bot-a', url: 'http://localhost:3000/' }), e => e.code === 'BROWSER_SSRF_BLOCKED')
  assert.equal(made(), 0)
  const r = await browser.uxAudit({ botId: 'bot-a', url: 'https://example.org/', sleep: async () => {} })
  assert.equal(r.status, 200)
  assert.deepEqual(driver.closed, ['iso1'])
  const failing = auditDriver({ cdpForTarget: async () => { throw new Error('gone') } })
  const s2 = await service(t, failing)
  await assert.rejects(s2.browser.uxAudit({ botId: 'bot-a', url: 'https://example.org/' }))
  assert.deepEqual(failing.closed, ['iso1'])
})

test('ux-unsupported: a driver without isolated tabs (external Chrome) is refused, and a third concurrent audit is refused (ux-capacity)', async t => {
  const { browser } = await service(t, auditDriver({ createIsolatedTab: undefined }))
  await assert.rejects(browser.uxAudit({ botId: 'bot-a', url: 'https://example.org/' }), e => e.code === 'BROWSER_UX_AUDIT_UNSUPPORTED')
  const hang = auditDriver({ createIsolatedTab: () => new Promise(() => {}) })
  const s = await service(t, hang)
  const a = s.browser.uxAudit({ botId: 'bot-a', url: 'https://example.org/' }).catch(() => {}); const b = s.browser.uxAudit({ botId: 'bot-a', url: 'https://example.org/' }).catch(() => {})
  await new Promise(r => setImmediate(r))
  await assert.rejects(s.browser.uxAudit({ botId: 'bot-a', url: 'https://example.org/' }), e => e.code === 'BROWSER_CAPACITY_REACHED')
  void a; void b
})

test('ux-mcp: browser_ux_audit returns the screenshot as an image block and keeps the base64 out of the text result', async () => {
  const browser = { uxAudit: async args => ({ status: 200, viewports: [], screenshot: 'AAAA', args }) }
  const r = await callBrowserTool({ name: 'browser_ux_audit', args: { url: 'https://example.org/' }, from: 'bot-a', browser })
  assert.deepEqual(r[MCP_IMAGE], { data: 'AAAA', mimeType: 'image/png' })
  assert.deepEqual(r.screenshot, { mime: 'image/png', bytes: 3 })
  assert.equal(r.args.botId, 'bot-a')
  assert.ok(!JSON.stringify(r).includes('AAAA'))
})
