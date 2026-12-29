import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { createBrowserService } from '../src/browser/engine.mjs'
import { optInAuto } from './browser-opt-in-auto.mjs'
import { FALLBACK_REASONS } from '../src/browser/dom-mirror.mjs'
import { isAuthUrl, LOGIN_PAGE_REASON, PASSKEY_SHIM_SOURCE } from '../src/browser/login.mjs'

test('パスキーのshim: WebAuthnは即NotAllowedError、利用可否はfalse、publicKey以外は素通し', async () => {
  const seen = []
  const PublicKeyCredential = { isUserVerifyingPlatformAuthenticatorAvailable: () => Promise.resolve(true), isConditionalMediationAvailable: () => Promise.resolve(true) }
  const navigator = { credentials: { get: async o => { seen.push(['get', o]); return 'pw' }, create: async o => { seen.push(['create', o]); return 'made' } } }
  const sandbox = { DOMException, navigator, window: { PublicKeyCredential } }
  runInNewContext(PASSKEY_SHIM_SOURCE, sandbox)
  assert.equal(await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable(), false)
  assert.equal(await PublicKeyCredential.isConditionalMediationAvailable(), false)
  for (const name of ['get', 'create']) {
    await assert.rejects(navigator.credentials[name]({ publicKey: {} }), { name: 'NotAllowedError' })
  }
  assert.equal(await navigator.credentials.get({ password: true }), 'pw')
  assert.equal(await navigator.credentials.create({ password: true }), 'made')
  assert.deepEqual(seen.map(s => s[0]), ['get', 'create'])
})

test('認証ホストの判定', () => {
  for (const url of ['https://accounts.google.com/v3/signin', 'https://appleid.apple.com/', 'https://idmsa.apple.com/x', 'https://login.microsoftonline.com/common', 'https://github.com/login', 'https://github.com/login/oauth']) assert.equal(isAuthUrl(url), true, url)
  for (const url of ['https://github.com/kitepon', 'https://example.org/login', 'https://accounts.google.com.evil.test/', 'not a url']) assert.equal(isAuthUrl(url), false, url)
})

function setup(signals = []) {
  const listeners = new Set()
  const calls = { snapshots: 0, screencasts: 0 }
  let n = 0
  const state = { signals }
  const driver = {
    onTargetEvent: fn => { listeners.add(fn); return () => listeners.delete(fn) },
    createTab: async url => ({ targetId: 't' + ++n, url, title: url }),
    closeTab: async () => {}, close: async () => {},
    startScreencast: async () => { calls.screencasts++ }, stopScreencast: async () => {},
    startDomWatch: async () => {}, stopDomWatch: async () => {},
    domSnapshot: async () => { calls.snapshots++; return { html: '<html><head></head><body>x</body></html>', baseUrl: 'https://example.org/', viewport: { width: 1, height: 1 }, docHeight: 1, scrollX: 0, scrollY: 0, signals: state.signals } },
  }
  const sub = () => { const handlers = {}; return { got: [], handlers, send(m) { this.got.push(m) }, close() {}, on(ev, fn) { handlers[ev] = fn } } }
  return { driver, calls, state, emit: ev => { for (const fn of listeners) fn(ev) }, sub }
}
const until = async fn => { for (let i = 0; i < 100 && !fn(); i++) await new Promise(r => setTimeout(r, 10)); assert.ok(fn(), 'condition not reached') }
async function open(t, url, signals) {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-login-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const env = setup(signals)
  const bots = new Map(); bots.refresh = async () => {}
  const browser = createBrowserService({ root, bots, driverFactory: async () => env.driver })
  await browser.initialize()
  t.after(() => browser.close())
  const session = await browser.openSession({ actorKind: 'owner', url })
  optInAuto(browser, session.sessionId, env.calls)
  const s = env.sub(); browser.attachLiveSubscriber(session.sessionId, s)
  return { ...env, s, session, send: msg => s.handlers.message(JSON.stringify(msg)) }
}
const modes = s => s.got.filter(m => m.type === 'renderMode')

test('ログイン用の理由はクライアントの固定一覧に入れない（Milkの境界を壊さない）', () => {
  assert.equal(FALLBACK_REASONS.includes(LOGIN_PAGE_REASON), false)
})

test('認証ホストはDOMを取らずにvideoへ。同じ認証ホスト内の遷移では戻らず、離れるとDOMを試し直す。固定dom中は従わない', async t => {
  const e = await open(t, 'https://accounts.google.com/v3/signin')
  await until(() => modes(e.s).some(m => m.mode === 'video'))
  assert.equal(modes(e.s).at(-1).reason, 'login_page')
  assert.equal(e.calls.snapshots, 0)
  assert.equal(e.calls.screencasts, 1)
  const id = e.session.activeTargetId
  e.emit({ type: 'changed', targetInfo: { targetId: id, url: 'https://accounts.google.com/v3/signin/challenge/pwd', title: 't' } })
  await new Promise(r => setTimeout(r, 50))
  assert.equal(modes(e.s).at(-1).mode, 'video')
  e.emit({ type: 'changed', targetInfo: { targetId: id, url: 'https://myaccount.google.com/', title: 't' } })
  await until(() => modes(e.s).at(-1).mode === 'dom')
  await until(() => e.s.got.some(m => m.type === 'dom_snapshot'))
  e.send({ type: 'setRenderMode', pinned: 'dom' })
  e.emit({ type: 'changed', targetInfo: { targetId: id, url: 'https://accounts.google.com/again', title: 't' } })
  await new Promise(r => setTimeout(r, 50))
  assert.equal(modes(e.s).at(-1).mode, 'dom')
})

test('見えているパスワード欄（ページ側の合図 login_page）でもvideoへ落ちる', async t => {
  const e = await open(t, 'https://shop.example/signin', ['login_page'])
  await until(() => modes(e.s).some(m => m.mode === 'video'))
  assert.equal(modes(e.s).at(-1).reason, 'login_page')
  assert.equal(e.s.got.some(m => m.type === 'dom_snapshot'), false)
})
