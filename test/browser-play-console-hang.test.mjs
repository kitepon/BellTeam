import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { createCdpSidecarDriver } from '../src/browser/drivers.mjs'
import { createBrowserService } from '../src/browser/engine.mjs'
import { clickTargetExpression } from '../src/browser/interact.mjs'
import { acceptWebSocketUpgrade } from '../src/browser/ws-protocol.mjs'
import { callBrowserTool } from '../src/browser/mcp.mjs'

// A fake sidecar: HTTP ensure + a CDP WebSocket whose answers each test scripts.
async function fakeSidecar(t, script) {
  const log = []
  const server = createServer((req, res) => {
    req.resume()
    req.on('end', () => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ wsEndpoint: 'ws://sidecar/v1/cdp/x' })) })
  })
  server.on('upgrade', (req, socket, head) => {
    const conn = acceptWebSocketUpgrade(req, socket, head)
    conn.on('message', raw => {
      const msg = JSON.parse(raw)
      log.push(msg)
      const reply = result => conn.send({ id: msg.id, result })
      const outcome = script(msg, { reply, event: e => conn.send(e), conn })
      if (outcome !== undefined) reply(outcome)
    })
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  t.after(() => { server.closeAllConnections?.(); server.close() })
  const endpoint = `http://127.0.0.1:${server.address().port}`
  return { log, driver: async options => createCdpSidecarDriver({ sidecarEndpoint: endpoint, profileSlot: 'shared', ...options }) }
}
const base = msg => ({
  'Target.setDiscoverTargets': {}, 'Target.createTarget': { targetId: 'T1' }, 'Target.attachToTarget': { sessionId: 'S1' },
  'Page.enable': {}, 'Runtime.enable': {}, 'Page.addScriptToEvaluateOnNewDocument': {}, 'Input.dispatchMouseEvent': {},
}[msg.method])

test('「このページを離れますか」ダイアログは自動で答え、navigateが固まらない', async t => {
  let answerNavigate
  const sc = await fakeSidecar(t, (msg, { reply, event }) => {
    if (msg.method === 'Page.navigate') { answerNavigate = reply; event({ method: 'Page.javascriptDialogOpening', sessionId: 'S1', params: { type: 'beforeunload' } }); return undefined }
    if (msg.method === 'Page.handleJavaScriptDialog') { reply({}); answerNavigate?.({}); return undefined }
    return base(msg) ?? {}
  })
  const driver = await sc.driver()
  const { targetId } = await driver.createTab('https://example.org/')
  const nav = sc.log.find(m => m.method === 'Page.navigate')
  assert.ok(nav)
  let handled // the driver's answer crosses a real socket; a hang ends at the suite's limit
  while (!(handled = sc.log.find(m => m.method === 'Page.handleJavaScriptDialog'))) { t.signal.throwIfAborted(); await new Promise(r => setTimeout(r, 10)) }
  assert.deepEqual([handled.params.accept, handled.sessionId], [true, 'S1'])
  assert.equal(targetId, 'T1')
  await driver.close()
})

test('答えないCDP呼び出しはBROWSER_CDP_TIMEOUTで終わる', async t => {
  const sc = await fakeSidecar(t, msg => (msg.method === 'Runtime.evaluate' ? undefined : base(msg) ?? {}))
  // createTab's real calls must answer inside this limit too, so it is not a few tens of ms.
  const driver = await sc.driver({ cdpTimeoutMs: 5000 })
  await driver.createTab('https://example.org/')
  await assert.rejects(driver.snapshot('T1'), { code: 'BROWSER_CDP_TIMEOUT', status: 504 })
  await driver.close()
})

test('drv-cdp-closed: 閉じたCDP接続への送信と途中の切断は20秒待たず即座にBROWSER_CDP_CLOSEDで終わる', async t => {
  const sc = await fakeSidecar(t, (msg, { conn }) => {
    if (msg.method === 'Page.reload') { conn.close(); return undefined }
    return base(msg) ?? {}
  })
  const driver = await sc.driver({ cdpTimeoutMs: 60_000 })
  await driver.createTab('https://example.org/')
  const t0 = Date.now()
  await assert.rejects(driver.reload('T1'), { code: 'BROWSER_CDP_CLOSED', status: 502 })
  await assert.rejects(driver.createTab('https://example.org/'), { code: 'BROWSER_CDP_CLOSED', status: 502 })
  assert.ok(Date.now() - t0 < 20_000) // the real requirement: a closed link is not waited out for 20 s
})

test('clickは見つからない・ページ内エラー・指定なしをエラーで返し、見つかれば実マウスで押す。snapshotは件数を受ける', async t => {
  let evalResult = {}
  const sc = await fakeSidecar(t, msg => (msg.method === 'Runtime.evaluate' ? evalResult : base(msg) ?? {}))
  const driver = await sc.driver()
  await driver.createTab('https://example.org/')
  evalResult = { result: { value: { x: 10, y: 20 } } }
  assert.deepEqual(await driver.interact('T1', { action: 'click', text: '13 件の変更を審査に送信' }), { ok: true })
  assert.deepEqual(sc.log.filter(m => m.method === 'Input.dispatchMouseEvent').map(m => [m.params.type, m.params.x, m.params.y]), [['mousePressed', 10, 20], ['mouseReleased', 10, 20]])
  evalResult = { result: { value: { error: 'NOT_FOUND' } } }
  await assert.rejects(driver.interact('T1', { action: 'click', selector: 'button:has-text("x")' }), { code: 'BROWSER_INTERACT_NOT_FOUND' })
  evalResult = { result: {}, exceptionDetails: { text: 'boom', exception: { description: 'SyntaxError: bad' } } }
  await assert.rejects(driver.interact('T1', { action: 'click', selector: '#a' }), { code: 'BROWSER_INTERACT_FAILED' })
  await assert.rejects(driver.interact('T1', { action: 'click' }), { code: 'BROWSER_INTERACT_NO_TARGET' })
  evalResult = { result: { value: 'NOT_FOUND' } }
  await assert.rejects(driver.interact('T1', { action: 'type', selector: '#nope', text: 'x' }), { code: 'BROWSER_INTERACT_NOT_FOUND' })
  evalResult = { result: { value: { url: '', title: '', text: '', interactive: [] } } }
  await driver.snapshot('T1', { maxInteractive: 150 })
  assert.match(sc.log.filter(m => m.method === 'Runtime.evaluate').at(-1).params.expression, /slice\(0, 150\)/u)
  await driver.close()
})

// A tiny DOM for the page-side resolver.
function fakeDom(elements, { badSelector = null } = {}) {
  const el = (label, rect = { width: 100, height: 20, left: 10, top: 30 }) => ({
    innerText: label, value: '', getAttribute: () => '', scrollIntoView() {}, rect,
    getBoundingClientRect() { return { left: rect.left, top: rect.top, width: rect.width, height: rect.height } },
  })
  const nodes = elements.map(([label, rect]) => el(label, rect))
  return {
    document: { querySelectorAll(selector) { if (selector === badSelector) throw new SyntaxError('bad'); return nodes } },
    getComputedStyle: () => ({ visibility: 'visible' }),
  }
}
const resolve = (dom, payload) => JSON.parse(JSON.stringify(runInNewContext(clickTargetExpression(payload), dom)))

test('クリック先の解決: text= / :has-text / text、見えない要素は飛ばし、不正セレクタと不在は名前付きのエラー', () => {
  const dom = fakeDom([['キャンセル', { width: 80, height: 20, left: 0, top: 0 }], ['隠し', { width: 0, height: 0, left: 0, top: 0 }], ['13 件の変更を審査に送信', { width: 200, height: 40, left: 100, top: 200 }]])
  assert.deepEqual(resolve(dom, { text: '審査に送信' }), { x: 200, y: 220 })
  assert.deepEqual(resolve(dom, { selector: 'text=キャンセル' }), { x: 40, y: 10 })
  assert.deepEqual(resolve(dom, { selector: 'button:has-text("審査に送信")' }), { x: 200, y: 220 })
  assert.deepEqual(resolve(dom, { text: '存在しない' }), { error: 'NOT_FOUND' })
  assert.deepEqual(resolve(dom, { text: '隠し' }), { error: 'NOT_FOUND' })
  assert.deepEqual(resolve(fakeDom([['x']], { badSelector: '###' }), { selector: '###' }), { error: 'INVALID_SELECTOR' })
})

test('ハンドオフ中のセッションが一覧の先頭。完了時、ログイン画面のままなら再読込する', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-hang-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  let n = 0
  const calls = { reloads: [], snaps: [] }
  const driver = {
    onTargetEvent: () => () => {}, createTab: async url => ({ targetId: 't' + ++n, url, title: url }), closeTab: async () => {}, close: async () => {},
    startScreencast: async () => {}, stopScreencast: async () => {},
    reload: async id => { calls.reloads.push(id) }, snapshot: async (id, o) => { calls.snaps.push(o); return { url: '', title: '', text: '', interactive: [] } },
  }
  const bots = new Map([['bot-a', { id: 'bot-a' }], ['bot-b', { id: 'bot-b' }]]); bots.refresh = async () => {}
  const browser = createBrowserService({ root, bots, driverFactory: async () => driver })
  await browser.initialize()
  t.after(() => browser.close())
  const a = await browser.openSession({ actorKind: 'bot', botId: 'bot-a', url: 'https://example.org/' })
  const b = await browser.openSession({ actorKind: 'bot', botId: 'bot-b', url: 'https://accounts.google.com/v3/signin' })
  await browser.handoffToOwner({ botId: 'bot-b', sessionId: b.sessionId, reason: 'login' })
  await browser.completeHandoff(b.sessionId)
  await new Promise(r => setTimeout(r, 10))
  assert.deepEqual(calls.reloads, ['t2'])
  await browser.handoffToOwner({ botId: 'bot-a', sessionId: a.sessionId, reason: 'otp' })
  await browser.completeHandoff(a.sessionId)
  assert.deepEqual(calls.reloads, ['t2'])
  await browser.snapshot({ actorKind: 'bot', botId: 'bot-a', sessionId: a.sessionId, maxInteractive: 200 })
  assert.deepEqual(calls.snaps.at(-1), { maxInteractive: 200, maxText: undefined })
})

test('browser_screenshotは画像ブロック用のデータを持つ', async () => {
  const browser = { screenshot: async () => ({ mime: 'image/jpeg', base64: 'QUJD' }) }
  const out = await callBrowserTool({ name: 'browser_screenshot', args: { sessionId: 's' }, from: 'bot-a', browser })
  assert.deepEqual(out[Symbol.for('bellteam.mcp.image')], { data: 'QUJD', mimeType: 'image/jpeg' })
  assert.equal(out.bytes, 3)
})
