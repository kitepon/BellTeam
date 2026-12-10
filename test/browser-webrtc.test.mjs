import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createBrowserService } from '../src/browser/engine.mjs'
import { writeAtomic } from '../src/json-file.mjs'
import { webrtcConfig } from '../src/browser/webrtc.mjs'

test('WebRTCは明示の宣言が無ければ無効で、ICEサーバーは配列の形だけ受ける', () => {
  assert.deepEqual(webrtcConfig({}), { enabled: false, iceServers: [] })
  assert.deepEqual(webrtcConfig({ BELLTEAM_BROWSER_WEBRTC: '1', BELLTEAM_BROWSER_ICE_SERVERS: '[{"urls":"stun:s:3478"},{"x":1}]' }), { enabled: true, iceServers: [{ urls: 'stun:s:3478' }] })
  assert.deepEqual(webrtcConfig({ BELLTEAM_BROWSER_WEBRTC: '1', BELLTEAM_BROWSER_ICE_SERVERS: 'oops' }), { enabled: true, iceServers: [] })
})

function setup({ rtc = true } = {}) {
  const listeners = new Set()
  const calls = { screencast: 0, unscreencast: 0, offers: [], ice: [], closed: [], fail: false }
  let n = 0
  const driver = {
    onTargetEvent: fn => { listeners.add(fn); return () => listeners.delete(fn) },
    createTab: async url => ({ targetId: 't' + ++n, url, title: url }),
    closeTab: async () => {}, close: async () => {},
    startScreencast: async () => { calls.screencast++ }, stopScreencast: async () => { calls.unscreencast++ },
    startDomWatch: async () => {}, stopDomWatch: async () => {},
    domSnapshot: async () => ({ html: '<html><head></head><body>x</body></html>', baseUrl: 'https://example.org/', viewport: { width: 1, height: 1 }, docHeight: 1, scrollX: 0, scrollY: 0, signals: [] }),
    ...(rtc ? {
      webrtcAnswer: async (t, p, sdp, ice) => { if (calls.fail) throw new Error('x'); calls.offers.push([t, p, sdp, ice]); return 'answer-sdp' },
      webrtcIce: async (t, p, c) => { calls.ice.push([t, p, c]) },
      webrtcClose: async (t, p) => { calls.closed.push([t, p]) },
    } : {}),
  }
  const sub = () => { const handlers = {}; return { got: [], handlers, send(m) { this.got.push(m) }, close() {}, on(ev, fn) { handlers[ev] = fn } } }
  return { driver, calls, emit: ev => { for (const fn of listeners) fn(ev) }, sub }
}
const until = async fn => { for (let i = 0; i < 100 && !fn(); i++) await new Promise(r => setTimeout(r, 10)); assert.ok(fn(), 'condition not reached') }

async function open(t, { rtc = true, enabled = true } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-rtc-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const env = setup({ rtc })
  const bots = new Map(); bots.refresh = async () => {}
  const browser = createBrowserService({ writeAtomic, root, bots, driverFactory: async () => env.driver, webrtc: { enabled, iceServers: [{ urls: 'stun:s:3478' }] } })
  await browser.initialize()
  t.after(() => browser.close())
  const session = await browser.openSession({ actorKind: 'owner', url: 'https://example.org/' })
  const attach = () => { const s = env.sub(); browser.attachLiveSubscriber(session.sessionId, s); return s }
  const send = (s, msg) => s.handlers.message(JSON.stringify(msg))
  return { ...env, browser, session, attach, send }
}
const PEER = 'peer-0001-aaaa'

test('到達できない設定・ドライバーではwebrtcAvailable=falseで、offerはwebrtc_closeで断る', async t => {
  for (const options of [{ enabled: false }, { rtc: false }]) {
    const e = await open(t, options)
    const a = e.attach()
    assert.equal(a.got.find(m => m.type === 'renderMode').webrtcAvailable, false)
    e.send(a, { type: 'setRenderMode', pinned: 'video' })
    e.send(a, { type: 'webrtc_offer', peerId: PEER, sdp: 'v=0' })
    await until(() => a.got.some(m => m.type === 'webrtc_close'))
    assert.equal(a.got.at(-1).reason, 'unavailable')
  }
})

test('video中のoffer→answer、ICEの往復、WebRTC中の購読者へJPEGは送らず、全員WebRTCならScreencastを止める', async t => {
  const e = await open(t)
  const a = e.attach()
  const jpeg = e.attach()
  e.send(a, { type: 'setRenderMode', pinned: 'video' })
  await until(() => a.got.some(m => m.type === 'renderMode' && m.mode === 'video'))
  assert.deepEqual(a.got.filter(m => m.type === 'renderMode').at(-1).iceServers, [{ urls: 'stun:s:3478' }])
  assert.equal(a.got.filter(m => m.type === 'renderMode').at(-1).webrtcAvailable, true)
  e.send(a, { type: 'webrtc_offer', peerId: PEER, sdp: 'v=0 offer' })
  await until(() => a.got.some(m => m.type === 'webrtc_answer'))
  assert.deepEqual(a.got.at(-1), { type: 'webrtc_answer', peerId: PEER, sdp: 'answer-sdp' })
  assert.deepEqual(e.calls.offers[0], ['t1', PEER, 'v=0 offer', [{ urls: 'stun:s:3478' }]])
  e.send(a, { type: 'webrtc_ice', peerId: PEER, candidate: { candidate: 'c1', sdpMid: '0', sdpMLineIndex: 0 } })
  await until(() => e.calls.ice.length === 1)
  e.send(jpeg, { type: 'webrtc_ice', peerId: PEER, candidate: { candidate: 'stolen' } })
  await new Promise(r => setTimeout(r, 20))
  assert.equal(e.calls.ice.length, 1)
  e.emit({ type: 'webrtcIce', targetId: 't1', payload: JSON.stringify({ peerId: PEER, candidate: { candidate: 'srv' } }) })
  assert.deepEqual(a.got.at(-1), { type: 'webrtc_ice', peerId: PEER, candidate: { candidate: 'srv' } })
  assert.equal(jpeg.got.some(m => m.type === 'webrtc_ice'), false)
  e.emit({ type: 'frame', targetId: 't1', data: 'F1', mime: 'image/jpeg' })
  assert.equal(a.got.some(m => m.type === 'frame'), false)
  assert.equal(jpeg.got.some(m => m.type === 'frame'), true)
  const stops = e.calls.unscreencast
  jpeg.handlers.close()
  assert.equal(e.calls.unscreencast, stops + 1)
})

test('webrtc_fallbackでそのpeerだけ壊してJPEGに戻り、webrtc_closeも同じ。DOMへ戻る・全員切断で全peerを閉じる', async t => {
  const e = await open(t)
  const a = e.attach()
  e.send(a, { type: 'setRenderMode', pinned: 'video' })
  await until(() => a.got.some(m => m.type === 'renderMode' && m.mode === 'video'))
  e.send(a, { type: 'webrtc_offer', peerId: PEER, sdp: 'v=0' })
  await until(() => a.got.some(m => m.type === 'webrtc_answer'))
  await until(() => e.calls.unscreencast >= 1)
  const starts = e.calls.screencast
  e.send(a, { type: 'webrtc_fallback', peerId: PEER, reason: 'ice_timeout' })
  await until(() => e.calls.closed.length === 1)
  assert.equal(e.calls.screencast, starts + 1)
  e.emit({ type: 'frame', targetId: 't1', data: 'F2', mime: 'image/jpeg' })
  assert.equal(a.got.at(-1).type, 'frame')

  const P2 = 'peer-0002-bbbb'
  e.send(a, { type: 'webrtc_offer', peerId: P2, sdp: 'v=0' })
  await until(() => a.got.filter(m => m.type === 'webrtc_answer').length === 2)
  e.send(a, { type: 'setRenderMode', pinned: 'dom' })
  await until(() => a.got.some(m => m.type === 'webrtc_close' && m.peerId === P2))
  assert.equal(a.got.find(m => m.type === 'webrtc_close' && m.peerId === P2).reason, 'stream_stopped')
  assert.equal(e.calls.closed.length, 2)

  e.send(a, { type: 'setRenderMode', pinned: 'video' })
  await until(() => a.got.filter(m => m.type === 'renderMode').at(-1).mode === 'video')
  const P3 = 'peer-0003-cccc'
  e.send(a, { type: 'webrtc_offer', peerId: P3, sdp: 'v=0' })
  await until(() => a.got.filter(m => m.type === 'webrtc_answer').length === 3)
  a.handlers.close()
  assert.equal(e.calls.closed.length, 3)
})

test('offerの失敗はwebrtc_closeで知らせてJPEGを続け、不正なpeerIdは断る', async t => {
  const e = await open(t)
  const a = e.attach()
  e.send(a, { type: 'setRenderMode', pinned: 'video' })
  await until(() => a.got.some(m => m.type === 'renderMode' && m.mode === 'video'))
  e.send(a, { type: 'webrtc_offer', peerId: '../x', sdp: 'v=0' })
  await until(() => a.got.some(m => m.type === 'webrtc_close' && m.reason === 'invalid_offer'))
  e.calls.fail = true
  e.send(a, { type: 'webrtc_offer', peerId: PEER, sdp: 'v=0' })
  await until(() => a.got.some(m => m.type === 'webrtc_close' && m.reason === 'offer_failed'))
  assert.equal(a.got.some(m => m.type === 'webrtc_answer'), false)
  e.emit({ type: 'frame', targetId: 't1', data: 'F3', mime: 'image/jpeg' })
  assert.equal(a.got.at(-1).type, 'frame')
})
