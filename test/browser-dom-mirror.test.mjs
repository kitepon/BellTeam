import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createBrowserService } from '../src/browser/engine.mjs'
import { optInAuto } from './browser-opt-in-auto.mjs'
import { sanitizeMirrorHtml } from '../src/browser/dom-mirror.mjs'

test('ミラーのHTMLからscript/noscript/object/embed・on*・javascript:を除き、CSPとbaseを入れる', () => {
  const out = sanitizeMirrorHtml('<!doctype html><html><head><base href=x><meta http-equiv=refresh content=0></head><body>'
    + '<script>alert(1)</script><SCRIPT src=a></SCRIPT><img src=x onerror=alert(1)><a href=" Java\tScript:alert(1)" onclick="x()">a</a>'
    + '<iframe srcdoc="<script>1</script>"></iframe><noscript>n</noscript><object data=x></object><embed src=y><input value="a>b" data-bt-id=bt-1></body></html>', 'https://e.com/a?b="1')
  assert.doesNotMatch(out, /<script|<noscript|<object|<embed|onerror|onclick|javascript|srcdoc|refresh/iu)
  assert.match(out, /<meta http-equiv="Content-Security-Policy" content="script-src 'none'; object-src 'none';">/u)
  assert.match(out, /<base href="https:\/\/e\.com\/a\?b=&quot;1">/u)
  assert.match(out, /<input value="a>b" data-bt-id=bt-1>/u)
})

function setup({ signals = [], html = '<html><head></head><body><button data-bt-id="bt-1">go</button><script>x()</script></body></html>' } = {}) {
  const listeners = new Set()
  const calls = { snapshot: 0, watch: 0, unwatch: 0, screencast: 0, unscreencast: 0, inputs: [] }
  const state = { signals, html }
  let n = 0
  const driver = {
    onTargetEvent: fn => { listeners.add(fn); return () => listeners.delete(fn) },
    createTab: async url => ({ targetId: 't' + ++n, url, title: url }),
    closeTab: async () => {}, close: async () => {},
    startScreencast: async () => { calls.screencast++ }, stopScreencast: async () => { calls.unscreencast++ },
    startDomWatch: async () => { calls.watch++ }, stopDomWatch: async () => { calls.unwatch++ },
    domSnapshot: async () => { calls.snapshot++; return { html: state.html, baseUrl: 'https://example.org/', viewport: { width: 1280, height: 800 }, docHeight: 3000, scrollX: 0, scrollY: 0, signals: state.signals } },
    domInput: async (_t, msg) => { calls.inputs.push(msg) },
  }
  const sub = () => { const handlers = {}; return { got: [], handlers, send(m) { this.got.push(m) }, close() {}, on(ev, fn) { handlers[ev] = fn } } }
  return { driver, calls, state, emit: ev => { for (const fn of listeners) fn(ev) }, sub }
}
const until = async fn => { for (let i = 0; i < 100 && !fn(); i++) await new Promise(r => setTimeout(r, 10)); assert.ok(fn(), 'condition not reached') }
const types = s => s.got.map(m => m.type)

async function open(t, options) {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-dom-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const env = setup(options)
  const bots = new Map(); bots.refresh = async () => {}
  const browser = createBrowserService({ root, bots, driverFactory: async () => env.driver })
  await browser.initialize()
  t.after(() => browser.close())
  const session = await browser.openSession({ actorKind: 'owner', url: 'https://example.org/' })
  optInAuto(browser, session.sessionId, env.calls)
  const attach = () => { const s = env.sub(); browser.attachLiveSubscriber(session.sessionId, s); return s }
  const send = (s, msg) => s.handlers.message(JSON.stringify(msg))
  return { ...env, browser, session, attach, send }
}

test('既定はdom: サニタイズ済みdom_snapshotを送り、Screencastは動かさず、2台目は再取得せず同じ絵を受ける', async t => {
  const e = await open(t)
  const a = e.attach()
  await until(() => types(a).includes('dom_snapshot'))
  assert.deepEqual(a.got.find(m => m.type === 'renderMode'), { type: 'renderMode', mode: 'dom', reason: 'default', pinned: 'auto', webrtcAvailable: false, iceServers: [] })
  const snap = a.got.find(m => m.type === 'dom_snapshot')
  assert.equal(snap.seq, 1)
  assert.doesNotMatch(snap.html, /<script/u)
  assert.match(snap.html, /script-src 'none'/u)
  assert.equal(e.calls.screencast, 0)
  const b = e.attach()
  assert.deepEqual(types(b), ['state', 'renderMode', 'dom_snapshot'])
  assert.equal(e.calls.snapshot, 1)
  assert.equal(e.calls.watch, 1)
})

test('サーバー側の合図とdom_size_limitでvideoへ落ち、その間DOMは止まりScreencastだけが動く', async t => {
  for (const signal of ['large_canvas_or_webgl', 'active_video', 'large_cross_origin_iframe']) {
    const e = await open(t, { signals: [signal] })
    const a = e.attach()
    await until(() => a.got.some(m => m.type === 'renderMode' && m.mode === 'video'))
    assert.equal(a.got.at(-1).reason, signal)
    assert.equal(types(a).includes('dom_snapshot'), false)
    assert.equal(e.calls.screencast, 1)
    assert.equal(e.calls.unwatch, 1)
  }
  const big = await open(t, { html: '<html><head></head><body>' + 'x'.repeat(1.6 * 1024 * 1024) + '</body></html>' })
  const b = big.attach()
  await until(() => b.got.some(m => m.type === 'renderMode' && m.mode === 'video'))
  assert.equal(b.got.at(-1).reason, 'dom_size_limit')
})

test('renderModeの遷移: domFallbackはauto時だけ、setRenderModeで固定、autoへ戻すと再びdomを試す', async t => {
  const e = await open(t)
  const a = e.attach()
  await until(() => types(a).includes('dom_snapshot'))
  e.send(a, { type: 'domFallback', reason: 'bogus' })
  e.send(a, { type: 'domFallback', reason: 'asset_error_burst' })
  await until(() => a.got.some(m => m.type === 'renderMode' && m.mode === 'video'))
  assert.equal(a.got.at(-1).reason, 'asset_error_burst')
  assert.equal(e.calls.screencast, 1)
  e.send(a, { type: 'setRenderMode', pinned: 'dom' })
  await until(() => a.got.at(-1).type === 'renderMode' && a.got.at(-1).mode === 'dom')
  assert.deepEqual(a.got.at(-1), { type: 'renderMode', mode: 'dom', reason: 'user', pinned: 'dom', webrtcAvailable: false, iceServers: [] })
  assert.equal(e.calls.unscreencast >= 1, true)
  e.send(a, { type: 'domFallback', reason: 'asset_error_burst' })
  await new Promise(r => setTimeout(r, 30))
  assert.equal(a.got.at(-1).mode === 'dom' || a.got.at(-1).type === 'dom_snapshot', true)
  e.send(a, { type: 'setRenderMode', pinned: 'video' })
  await until(() => a.got.at(-1).type === 'renderMode' && a.got.at(-1).pinned === 'video')
  assert.equal(a.got.at(-1).mode, 'video')
})

test('videoへ落ちたautoは、別URLへ移ると再びdomを試す', async t => {
  const e = await open(t, { signals: ['active_video'] })
  const a = e.attach()
  await until(() => a.got.some(m => m.type === 'renderMode' && m.mode === 'video'))
  e.state.signals = []
  e.emit({ type: 'changed', targetInfo: { targetId: e.session.activeTargetId, url: 'https://example.org/', title: 't' } })
  await new Promise(r => setTimeout(r, 30))
  assert.equal(a.got.filter(m => m.type === 'renderMode').at(-1).mode, 'video')
  e.emit({ type: 'changed', targetInfo: { targetId: e.session.activeTargetId, url: 'https://example.org/next', title: 't' } })
  await until(() => a.got.some(m => m.type === 'dom_snapshot'))
  assert.equal(a.got.filter(m => m.type === 'renderMode').at(-1).mode, 'dom')
})

test('rm-dom-error-retry a DOM capture failure or a failed DOM watch falls back to video for that page only', async t => {
  for (const broken of ['domSnapshot', 'startDomWatch']) {
    const e = await open(t)
    const real = e.driver[broken]
    e.driver[broken] = async () => { throw new Error('boom') }
    const a = e.attach()
    await until(() => a.got.some(m => m.type === 'renderMode' && m.reason === 'dom_render_error'))
    e.driver[broken] = real
    e.emit({ type: 'changed', targetInfo: { targetId: e.session.activeTargetId, url: 'https://example.org/next', title: 't' } })
    await until(() => a.got.filter(m => m.type === 'renderMode').at(-1).mode === 'dom')
  }
})

test('domInputはbtIdとx,yを渡し、不正な操作とvideo中は無視する。DOM変化はseq付き再取得、scrollはdom_scroll', async t => {
  const e = await open(t)
  const a = e.attach()
  await until(() => types(a).includes('dom_snapshot'))
  e.send(a, { type: 'domInput', action: 'click', btId: 'bt-1', x: 3, y: 4 })
  e.send(a, { type: 'domInput', action: 'input', btId: 'bt-2', value: 'Crucial DDR5' })
  e.send(a, { type: 'domInput', action: 'drop-table' })
  await until(() => e.calls.inputs.length === 2)
  assert.deepEqual(e.calls.inputs.map(i => [i.action, i.btId, i.x, i.y, i.value]), [['click', 'bt-1', 3, 4, ''], ['input', 'bt-2', undefined, undefined, 'Crucial DDR5']])
  e.state.html = '<html><head></head><body>changed</body></html>'
  e.emit({ type: 'domChanged', targetId: e.session.activeTargetId, payload: 'd' })
  await until(() => a.got.filter(m => m.type === 'dom_snapshot').length >= 2)
  assert.equal(a.got.filter(m => m.type === 'dom_snapshot').at(-1).seq >= 2, true)
  e.emit({ type: 'domChanged', targetId: e.session.activeTargetId, payload: 's:0,480' })
  assert.deepEqual(a.got.at(-1), { type: 'dom_scroll', targetId: e.session.activeTargetId, scrollX: 0, scrollY: 480 })
  e.send(a, { type: 'setRenderMode', pinned: 'video' })
  await until(() => e.calls.screencast === 1)
  e.send(a, { type: 'domInput', action: 'click', btId: 'bt-1' })
  await new Promise(r => setTimeout(r, 20))
  assert.equal(e.calls.inputs.length, 2)
})

test('購読者が0になるとDOM配信もScreencastも止まり、再接続で再開する', async t => {
  const e = await open(t)
  const a = e.attach()
  await until(() => types(a).includes('dom_snapshot'))
  a.handlers.close()
  assert.equal(e.calls.unwatch, 1)
  assert.equal(e.calls.unscreencast, 1)
  const before = e.calls.snapshot
  e.emit({ type: 'domChanged', targetId: e.session.activeTargetId, payload: 'd' })
  await new Promise(r => setTimeout(r, 250))
  assert.equal(e.calls.snapshot, before)
  const b = e.attach()
  await until(() => types(b).includes('dom_snapshot'))
  assert.equal(e.calls.watch, 2)
})

test('rm-default rm-close a new session starts pinned to video: no DOM work until dom is asked, and closing stops it', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-dom-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const env = setup()
  const bots = new Map(); bots.refresh = async () => {}
  const browser = createBrowserService({ root, bots, driverFactory: async () => env.driver })
  await browser.initialize()
  t.after(() => browser.close())
  const { sessionId } = await browser.openSession({ actorKind: 'owner', url: 'https://example.org/' })
  const s = env.sub(); browser.attachLiveSubscriber(sessionId, s)
  assert.deepEqual(s.got.find(m => m.type === 'renderMode'), { type: 'renderMode', mode: 'video', reason: 'default', pinned: 'video', webrtcAvailable: false, iceServers: [] })
  assert.deepEqual([env.calls.screencast, env.calls.watch, env.calls.snapshot], [1, 0, 0])
  s.handlers.message(JSON.stringify({ type: 'setRenderMode', pinned: 'dom' }))
  await until(() => types(s).includes('dom_snapshot'))
  await browser.close()
  assert.equal(env.calls.unwatch > 0, true)
})
