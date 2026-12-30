import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createBrowserService } from '../src/browser/engine.mjs'
import { optInAuto } from './browser-opt-in-auto.mjs'
import { isAuthUrl } from '../src/browser/login.mjs'

test('App Store Connectの/loginも認証ページとして扱う', () => {
  assert.equal(isAuthUrl('https://appstoreconnect.apple.com/login'), true)
  assert.equal(isAuthUrl('https://appstoreconnect.apple.com/login/x'), true)
  assert.equal(isAuthUrl('https://appstoreconnect.apple.com/apps'), false)
})

function setup({ dom = true, delay = 0, shot = true } = {}) {
  const listeners = new Set()
  const calls = { shots: [], screencasts: 0 }
  let n = 0
  const driver = {
    onTargetEvent: fn => { listeners.add(fn); return () => listeners.delete(fn) },
    createTab: async url => ({ targetId: 't' + ++n, url, title: url }),
    closeTab: async () => {}, close: async () => {},
    startScreencast: async () => { calls.screencasts++ }, stopScreencast: async () => {},
    ...(shot ? { screenshot: async (t, opts) => { calls.shots.push([t, opts]); await new Promise(r => setTimeout(r, delay)); return { mime: 'image/jpeg', base64: 'SHOT' + calls.shots.length } } } : {}),
    ...(dom ? {
      startDomWatch: async () => {}, stopDomWatch: async () => {},
      domSnapshot: async () => ({ html: '<html><head></head><body>x</body></html>', baseUrl: 'https://example.org/', viewport: { width: 1, height: 1 }, docHeight: 1, scrollX: 0, scrollY: 0, signals: [] }),
    } : {}),
  }
  const sub = () => { const handlers = {}; return { got: [], handlers, send(m) { this.got.push(m) }, close() {}, on(ev, fn) { handlers[ev] = fn } } }
  return { driver, calls, emit: ev => { for (const fn of listeners) fn(ev) }, sub }
}
const until = async fn => { for (let i = 0; i < 100 && !fn(); i++) await new Promise(r => setTimeout(r, 10)); assert.ok(fn(), 'condition not reached') }
async function open(t, options, url = 'https://example.org/') {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-instant-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const env = setup(options)
  const bots = new Map(); bots.refresh = async () => {}
  const browser = createBrowserService({ root, bots, driverFactory: async () => env.driver })
  await browser.initialize()
  t.after(() => browser.close())
  const session = await browser.openSession({ actorKind: 'owner', url })
  optInAuto(browser, session.sessionId, env.calls)
  const s = env.sub(); browser.attachLiveSubscriber(session.sessionId, s)
  return { ...env, s, session, attach: () => { const x = env.sub(); browser.attachLiveSubscriber(session.sessionId, x); return x }, send: (x, msg) => x.handlers.message(JSON.stringify(msg)) }
}
const frames = s => s.got.filter(m => m.type === 'frame')

test('DOM→映像の切替で、Screencastの最初のフレームを待たず即1枚を送りlastFrameに残す（後から来た端末にも渡る）', async t => {
  const e = await open(t)
  await until(() => e.s.got.some(m => m.type === 'dom_snapshot'))
  assert.equal(e.calls.shots.length, 0)
  e.send(e.s, { type: 'setRenderMode', pinned: 'video' })
  await until(() => frames(e.s).length === 1)
  assert.equal(frames(e.s)[0].data, 'SHOT1')
  assert.equal(frames(e.s)[0].targetId, e.session.activeTargetId)
  assert.deepEqual(e.calls.shots[0], [e.session.activeTargetId, { quality: 80 }])
  const late = e.attach()
  assert.equal(frames(late)[0].data, 'SHOT1')
  assert.equal(e.calls.shots.length, 1)
})

test('最初の接続が映像モード（認証ページ）でも即1枚。実フレームが先に来たらスクリーンショットで上書きしない', async t => {
  const e = await open(t, { delay: 40 }, 'https://appstoreconnect.apple.com/login')
  await until(() => e.s.got.some(m => m.type === 'renderMode' && m.mode === 'video'))
  assert.equal(e.s.got.filter(m => m.type === 'renderMode').at(-1).reason, 'login_page')
  e.emit({ type: 'frame', targetId: e.session.activeTargetId, data: 'REAL', mime: 'image/jpeg' })
  await until(() => e.calls.shots.length >= 1)
  await new Promise(r => setTimeout(r, 80))
  assert.deepEqual(frames(e.s).map(m => m.data), ['REAL'])
})

test('撮っている間にモードが変わったらその1枚は捨てる。ドライバーにscreenshotが無ければ何もしない', async t => {
  const e = await open(t, { delay: 60 })
  await until(() => e.s.got.some(m => m.type === 'dom_snapshot'))
  e.send(e.s, { type: 'setRenderMode', pinned: 'video' })
  await until(() => e.calls.shots.length === 1)
  e.send(e.s, { type: 'setRenderMode', pinned: 'dom' })
  await new Promise(r => setTimeout(r, 120))
  assert.equal(frames(e.s).length, 0)

  const bare = await open(t, { dom: false, shot: false })
  await new Promise(r => setTimeout(r, 100))
  assert.equal(frames(bare.s).length, 0)
})
