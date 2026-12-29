import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createBrowserService } from '../src/browser/engine.mjs'
import { optInAuto } from './browser-opt-in-auto.mjs'
import { domSplice } from '../src/browser/dom-mirror.mjs'

const sleep = ms => new Promise(r => setTimeout(r, ms))
const until = async fn => { for (let i = 0; i < 100 && !fn(); i++) await sleep(10); assert.ok(fn(), 'condition not reached') }
const of = (sub, type) => sub.got.filter(m => m.type === type)
const pictures = sub => sub.got.filter(m => ['frame', 'dom_snapshot', 'dom_patch', 'dom_scroll'].includes(m.type))

async function open(t, first) {
  const listeners = new Set()
  const calls = { captures: 0, screencast: 0, stopScreencast: 0, watch: 0, stopWatch: 0, front: 0 }
  const page = { body: 'one', scrollY: 0 }
  const driver = {
    onTargetEvent: fn => { listeners.add(fn) },
    createTab: async url => ({ targetId: 't1', url, title: url }),
    closeTab: async () => {}, close: async () => {}, navigate: async () => {},
    bringToFront: async () => { calls.front++ }, setViewport: async () => {},
    startScreencast: async () => { calls.screencast++ }, stopScreencast: async () => { calls.stopScreencast++ },
    screenshot: async () => ({ base64: 'SHOT' }),
    startDomWatch: async () => { calls.watch++ }, stopDomWatch: async () => { calls.stopWatch++ },
    domSnapshot: async () => { calls.captures++; return { html: '<html><head></head><body>' + page.body + '</body></html>', baseUrl: 'https://example.org/', viewport: { width: 1, height: 1 }, docHeight: 1, scrollX: 0, scrollY: page.scrollY, signals: [] } },
    webrtcAnswer: async () => 'sdp',
  }
  const root = await mkdtemp(join(tmpdir(), 'bellteam-flow-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const bots = new Map(); bots.refresh = async () => {}
  const browser = createBrowserService({ root, bots, driverFactory: async () => driver })
  await browser.initialize()
  t.after(() => browser.close())
  const { sessionId } = await browser.openSession({ actorKind: 'owner', url: 'https://example.org/' })
  optInAuto(browser, sessionId, calls)
  const attach = options => {
    const handlers = {}
    const sub = { got: [], handlers, congested: false, closed: false, send(m) { this.got.push(m) }, on(ev, fn) { handlers[ev] = fn }, close() { this.closed = true; handlers.close?.() } }
    browser.attachLiveSubscriber(sessionId, sub, options)
    return sub
  }
  const send = (sub, msg) => sub.handlers.message(JSON.stringify(msg))
  const change = async body => { page.body = body; const n = calls.captures; for (const fn of listeners) fn({ type: 'domChanged', targetId: 't1', payload: 'd' }); await until(() => calls.captures > n); await sleep(20) }
  const sub = attach(first)
  return { browser, sessionId, calls, page, attach, send, change, sub, emit: ev => { for (const fn of listeners) fn(ev) } }
}

test('lf-pause a paused subscriber gets no picture while another keeps watching', async t => {
  const e = await open(t)
  const other = e.attach()
  await until(() => of(other, 'dom_snapshot').length === 1)
  e.send(e.sub, { type: 'visibility', visible: false })
  const before = pictures(e.sub).length
  await e.change('two')
  assert.equal(pictures(e.sub).length, before)
  assert.equal(of(other, 'dom_snapshot').length, 2)
  assert.equal(e.calls.stopWatch, 0)
})

test('lf-pause-last the page work stops when the last active subscriber pauses or leaves', async t => {
  const e = await open(t)
  const other = e.attach()
  await until(() => of(e.sub, 'dom_snapshot').length === 1)
  e.send(e.sub, { type: 'visibility', visible: false })
  other.close()
  assert.equal(e.calls.stopWatch, 1)
  const captures = e.calls.captures
  e.emit({ type: 'domChanged', targetId: 't1', payload: 'd' })
  await sleep(200)
  assert.equal(e.calls.captures, captures)
  assert.equal(e.browser.listSessions().length, 1)
})

test('lf-resume visibility true sends a fresh picture and only a moved scroll for an unchanged page', async t => {
  const e = await open(t)
  await until(() => of(e.sub, 'dom_snapshot').length === 1)
  e.send(e.sub, { type: 'visibility', visible: false })
  e.page.scrollY = 40
  e.send(e.sub, { type: 'visibility', visible: true })
  await until(() => of(e.sub, 'dom_scroll').length === 1)
  assert.equal(of(e.sub, 'dom_scroll')[0].scrollY, 40)
  assert.equal(of(e.sub, 'dom_snapshot').length, 1)
  e.send(e.sub, { type: 'visibility', visible: false })
  e.page.body = 'two'
  e.send(e.sub, { type: 'visibility', visible: true })
  await until(() => of(e.sub, 'dom_snapshot').length === 2)
})

test('lf-paused-attach a hidden panel opens without any page work', async t => {
  const e = await open(t, { visible: false })
  await sleep(50)
  assert.deepEqual([e.calls.front, e.calls.watch, e.calls.captures, pictures(e.sub).length], [0, 0, 0, 0])
  e.send(e.sub, { type: 'visibility', visible: true })
  await until(() => of(e.sub, 'dom_snapshot').length === 1)
})

test('lf-paused-change changes while nobody watches drop the cache and refuse WebRTC', async t => {
  const e = await open(t)
  await until(() => of(e.sub, 'dom_snapshot').length === 1)
  e.send(e.sub, { type: 'visibility', visible: false })
  await e.browser.navigate({ actorKind: 'owner', sessionId: e.sessionId, url: 'https://example.org/next' })
  const late = e.attach({ visible: false })
  e.send(late, { type: 'webrtc_offer', peerId: 'peer-0001', sdp: 'v=0' })
  await until(() => of(late, 'webrtc_close').length === 1)
  assert.equal(of(late, 'webrtc_close')[0].reason, 'unavailable')
  const next = e.attach()
  assert.equal(of(next, 'dom_snapshot').length, 0) // the old page is not replayed
  await until(() => of(next, 'dom_snapshot').length === 1)
})

test('lf-slow-peer a congested subscriber keeps only the newest mirror', async t => {
  const e = await open(t)
  await until(() => of(e.sub, 'dom_snapshot').length === 1)
  e.sub.congested = true
  await e.change('two')
  await e.change('three')
  assert.equal(of(e.sub, 'dom_snapshot').length, 1)
  e.sub.congested = false
  e.sub.handlers.drain()
  assert.equal(of(e.sub, 'dom_snapshot').length, 2)
  assert.match(of(e.sub, 'dom_snapshot')[1].html, /three/)
})

test('lf-base-patch a subscriber that opted in gets a splice of the mirror it has', async t => {
  const e = await open(t)
  await until(() => of(e.sub, 'dom_snapshot').length === 1)
  e.send(e.sub, { type: 'domPatch' })
  await sleep(20)
  assert.equal(of(e.sub, 'dom_snapshot').length, 1) // opting in does not resend
  await e.change('two')
  const [base] = of(e.sub, 'dom_snapshot'), [patch] = of(e.sub, 'dom_patch')
  assert.equal(patch.baseSeq, base.seq)
  assert.equal(patch.html, undefined)
  const html = base.html.slice(0, patch.prefix) + patch.insert + base.html.slice(base.html.length - patch.suffix)
  assert.match(html, /<body>two<\/body>/)
})

test('lf-base-same an unchanged capture is not sent again', async t => {
  const e = await open(t)
  await until(() => of(e.sub, 'dom_snapshot').length === 1)
  await e.change('one')
  assert.equal(pictures(e.sub).length, 1)
})

test('lf-base-resync a lost base gets the full mirror again', async t => {
  const e = await open(t, { domPatch: true })
  await until(() => of(e.sub, 'dom_snapshot').length === 1)
  e.send(e.sub, { type: 'domPatch', baseSeq: 0 }) // opting in with an older base: the newer one is already on the way
  await sleep(20)
  assert.equal(of(e.sub, 'dom_snapshot').length, 1)
  e.send(e.sub, { type: 'domPatch', baseSeq: null })
  await until(() => of(e.sub, 'dom_snapshot').length === 2)
})

test('lf-cdp-close sessions of a dead CDP connection leave the list and their sockets close', async t => {
  const e = await open(t)
  await until(() => of(e.sub, 'dom_snapshot').length === 1)
  e.emit({ type: 'closed' })
  assert.equal(e.sub.closed, true)
  assert.deepEqual(e.browser.listSessions(), [])
})

test('lf-gone a closed subscriber leaves nothing behind and a gone session is refused', async t => {
  const e = await open(t, { domPatch: true })
  await until(() => of(e.sub, 'dom_snapshot').length === 1)
  e.sub.close()
  assert.equal(e.calls.stopWatch, 1)
  const again = e.attach({ domPatch: true })
  await until(() => of(again, 'dom_snapshot').length === 1) // full mirror, no base carried over
  e.emit({ type: 'closed' })
  assert.throws(() => e.attach(), { code: 'BROWSER_SESSION_NOT_FOUND' })
})

test('domSplice never overlaps and never splits a surrogate pair', () => {
  for (const [a, b] of [['<a></a><a></a>', '<a></a>'], ['x😀y', 'x😁y'], ['', 'abc'], ['abc', ''], ['aaaa', 'aaaaaa'], ['q\u{1F600}', 'q\u{1F200}']]) {
    const { prefix, suffix, insert } = domSplice(a, b)
    assert.ok(prefix + suffix <= a.length && prefix + suffix <= b.length)
    assert.equal(a.slice(0, prefix) + insert + a.slice(a.length - suffix), b)
    assert.ok(!/^[\udc00-\udfff]|[\ud800-\udbff]$/.test(insert))
  }
})
