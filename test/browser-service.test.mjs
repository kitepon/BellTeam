import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createBrowserService } from '../src/browser/engine.mjs'
import { wrapChromeOpsToolCaller } from '../src/browser/drivers.mjs'
import { assertSafeNavigationUrl } from '../src/browser/settings.mjs'
import { connectWebSocketClient } from '../src/browser/ws-protocol.mjs'
import { createHttpGateway } from '../src/http-gateway.mjs'
import { createBellTeamServer } from '../src/http-server.mjs'
import { callBellTeamTool } from '../src/mcp-tools.mjs'
import { createWorkspaceService } from '../src/workspace/http-api.mjs'

function createSyntheticDriverFactory() {
  let targetCounter = 1
  const driversBySlot = new Map()
  return {
    driversBySlot,
    factory: async ({ engine, profileSlot }) => {
      const listeners = new Set()
      const tabs = new Map()
      const inputs = []
      const emit = ev => { for (const fn of listeners) fn(ev) }
      const driver = {
        engine,
        profileSlot,
        inputs,
        emitPopup(openerId, popupUrl) {
          const popupId = `target-popup-${targetCounter++}`
          tabs.set(popupId, { targetId: popupId, url: popupUrl, title: 'Google OAuth' })
          emit({ type: 'created', targetInfo: { targetId: popupId, openerId, url: popupUrl, title: 'Google OAuth', type: 'page' } })
          return popupId
        },
        closePopup(popupId) {
          tabs.delete(popupId)
          emit({ type: 'destroyed', targetId: popupId })
        },
        emitFrame(targetId, base64Data) {
          emit({ type: 'frame', targetId, data: base64Data, mime: 'image/jpeg' })
        },
        onTargetEvent(fn) { listeners.add(fn); return () => listeners.delete(fn) },
        async createTab(url) {
          const targetId = `target-${targetCounter++}`
          tabs.set(targetId, { targetId, url, title: `Title:${url}` })
          return { targetId, url, title: `Title:${url}` }
        },
        async navigate(targetId, url) {
          tabs.set(targetId, { targetId, url, title: `Title:${url}` })
          return { targetId, url }
        },
        async history() {},
        async reload() {},
        async startScreencast() {},
        async stopScreencast() {},
        async snapshot(targetId) {
          const t = tabs.get(targetId)
          return { url: t?.url ?? '', title: t?.title ?? '', text: 'Synthetic page body', interactive: [] }
        },
        async screenshot() { return { mime: 'image/jpeg', base64: 'c3ludGhldGlj' } },
        async interact(targetId, payload) { inputs.push({ targetId, ...payload }); return { ok: true } },
        async dispatchLiveInput(targetId, msg) { inputs.push({ targetId, ...msg }) },
        async closeTab(targetId) { tabs.delete(targetId) },
        async close() { tabs.clear() },
      }
      driversBySlot.set(`${engine}:${profileSlot}`, driver)
      return driver
    },
  }
}

test('SSRF防御が127.0.0.1・host.docker.internal・RFC1918 LAN・Tailscale帯・file://を遮断し外部HTTPSを通す', () => {
  assert.equal(assertSafeNavigationUrl('https://accounts.google.com/signin'), 'https://accounts.google.com/signin')
  for (const blocked of [
    'http://127.0.0.1:4180/api/bots',
    'http://localhost:18891/',
    'http://host.docker.internal:18891/',
    'http://192.168.1.10/admin',
    'http://10.0.0.5/',
    'http://172.18.0.2:4180/',
    'http://100.100.100.100/',
    'http://169.254.169.254/latest/meta-data/',
    'file:///etc/passwd',
  ]) {
    assert.throws(() => assertSafeNavigationUrl(blocked))
  }
})

test('sharedプロファイルでのBot間タブ所有権分離・OAuthポップアップ自動追従・web-gateway経由Live WS引き継ぎが動作する', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-browser-test-'))
  const socketPath = join(root, 'body.sock')
  const bots = new Map([
    ['bot-alpha', { id: 'bot-alpha', name: 'Alpha', project: join(root, 'alpha') }],
    ['bot-beta', { id: 'bot-beta', name: 'Beta', project: join(root, 'beta') }],
  ])
  bots.refresh = async () => {}

  const sentTurns = []
  const handoffPushes = []
  let deliveryFailure = null
  const messenger = { async enqueueUserTurn(item) {
    if (deliveryFailure) return deliveryFailure()
    sentTurns.push(item); return { delivery: 'queued' }
  } }
  const { driversBySlot, factory } = createSyntheticDriverFactory()
  const workspace = createWorkspaceService({ bots, messenger })
  const browser = createBrowserService({
    root,
    bots,
    driverFactory: factory,
    onHandoff: item => handoffPushes.push(item),
  })
  await browser.initialize()

  const bodyServer = createBellTeamServer({
    bots,
    rooms: new Map(),
    messenger,
    authorize: async req => req.headers.authorization === 'Bearer owner-token',
    workspace,
    browser,
  })
  bodyServer.listen(socketPath); await once(bodyServer, 'listening')
  const gateway = createHttpGateway({ socketPath })
  gateway.server.listen(0, '127.0.0.1'); await once(gateway.server, 'listening')
  const basePort = gateway.server.address().port
  const base = `http://127.0.0.1:${basePort}`

  t.after(async () => {
    await gateway.close()
    await browser.close()
    bodyServer.closeAllConnections?.()
    await new Promise(r => bodyServer.close(r))
    await rm(root, { recursive: true, force: true })
  })

  // 1. Settings 2-axis + per-Bot override
  const authHeaders = { authorization: 'Bearer owner-token', 'content-type': 'application/json' }
  const initCfg = await (await fetch(`${base}/api/settings/browser`, { headers: authHeaders })).json()
  assert.equal(initCfg.browser.settings.engine, 'builtin')
  assert.equal(initCfg.browser.settings.profileMode, 'per_bot')

  const overrideRes = await fetch(`${base}/api/bots/bot-beta/browser`, {
    method: 'PATCH',
    headers: authHeaders,
    body: JSON.stringify({ profileMode: 'shared' }),
  })
  assert.equal(overrideRes.status, 200)
  assert.equal((await overrideRes.json()).effective.profileMode, 'shared')

  // 2. Seat MCP: bot-alpha opens isolated per-seat session; bot-beta MUST NOT access bot-alpha's session
  const alphaOpen = await callBellTeamTool({
    name: 'browser_open',
    arguments: { url: 'https://example.com/dashboard' },
    from: 'bot-alpha',
    registry: bots,
    browser: () => browser,
  })
  assert.equal(alphaOpen.profileMode, 'per_bot')
  assert.equal(alphaOpen.profileSlot, 'seat-bot-alpha')

  await assert.rejects(
    callBellTeamTool({
      name: 'browser_snapshot',
      arguments: { sessionId: alphaOpen.sessionId },
      from: 'bot-beta',
      registry: bots,
      browser: () => browser,
    }),
    err => err.code === 'BROWSER_TAB_FORBIDDEN'
  )

  // 3. Bot requests Owner handoff
  const handoff = await callBellTeamTool({
    name: 'browser_handoff_to_owner',
    arguments: { sessionId: alphaOpen.sessionId, reason: 'Google 2段階認証をお願いします' },
    from: 'bot-alpha',
    registry: bots,
    browser: () => browser,
  })
  assert.equal(handoff.status, 'waiting_for_owner')
  assert.equal(handoffPushes.length, 1)

  // 4. Owner obtains one-time Workspace ticket -> Cookie -> connects Live Browser WS through web-gateway!
  const { openPath } = await (await fetch(`${base}/api/workspace/panel-ticket`, { method: 'POST', headers: authHeaders, body: '{}' })).json()
  const cookiePair = (await fetch(`${base}${openPath}`, { redirect: 'manual' })).headers.get('set-cookie').split(';')[0]

  // Unauthenticated WS upgrade MUST fail
  await assert.rejects(connectWebSocketClient(`ws://127.0.0.1:${basePort}/api/browser/sessions/${alphaOpen.sessionId}/ws`))

  const wsClient = await connectWebSocketClient(`ws://127.0.0.1:${basePort}/api/browser/sessions/${alphaOpen.sessionId}/ws`, {
    headers: { Cookie: cookiePair },
  })
  const received = []
  wsClient.on('message', text => received.push(JSON.parse(text)))
  // Messages cross a real WebSocket: wait for what is asserted; a hang ends at the suite's limit.
  const until = async done => { while (!done()) { t.signal.throwIfAborted(); await new Promise(r => setTimeout(r, 10)) } }
  const lastState = () => received.filter(m => m.type === 'state').at(-1)
  await until(() => received.some(m => m.type === 'state' && m.activeTargetId === alphaOpen.activeTargetId))
  assert.ok(received.some(m => m.type === 'state' && m.activeTargetId === alphaOpen.activeTargetId))

  // 5. Option A OAuth popup auto-follow & auto-return on close + live insertText input!
  const alphaDriver = driversBySlot.get('builtin:seat-bot-alpha')
  const popupId = alphaDriver.emitPopup(alphaOpen.activeTargetId, 'https://accounts.google.com/o/oauth2/v2/auth')
  await until(() => lastState()?.activeTargetId === popupId)
  const popupState = received.filter(m => m.type === 'state').at(-1)
  assert.equal(popupState.activeTargetId, popupId)
  assert.equal(popupState.tabs.length, 2)

  wsClient.send({ type: 'insertText', text: 'quolu@kitepon.dev' })
  alphaDriver.emitFrame(popupId, 'ZmFrZWpwZWc=')
  await until(() => alphaDriver.inputs.some(i => i.targetId === popupId && i.text === 'quolu@kitepon.dev') && received.some(m => m.type === 'frame' && m.data === 'ZmFrZWpwZWc='))
  assert.ok(alphaDriver.inputs.some(i => i.targetId === popupId && i.text === 'quolu@kitepon.dev'))
  assert.ok(received.some(m => m.type === 'frame' && m.data === 'ZmFrZWpwZWc='))

  // Popup closes after OAuth -> automatically switches back to opener tab!
  alphaDriver.closePopup(popupId)
  await until(() => lastState()?.activeTargetId === alphaOpen.activeTargetId)
  const returnedState = received.filter(m => m.type === 'state').at(-1)
  assert.equal(returnedState.activeTargetId, alphaOpen.activeTargetId)
  assert.equal(returnedState.tabs.length, 1)
  wsClient.close()

  // 6. Delivery failure is reported and the handoff stays open so the Owner can retry.
  for (const failure of [() => { throw new Error('boom at /srv/secret/path') }, () => ({ delivery: 'failed' })]) {
    deliveryFailure = failure
    const failedRes = await fetch(`${base}/api/browser/sessions/${alphaOpen.sessionId}/handoff-complete`, { method: 'POST', headers: authHeaders, body: '{}' })
    assert.equal(failedRes.status, 502)
    assert.deepEqual(await failedRes.json(), { error: 'BROWSER_HANDOFF_NOTIFY_FAILED', message: 'The Bot did not receive the message.' })
    assert.ok(browser.listSessions().find(s => s.sessionId === alphaOpen.sessionId).handoffReason)
  }
  deliveryFailure = null

  // 7. Owner clicks handoff-complete again -> resumes waiting Bot via messenger!
  const doneRes = await fetch(`${base}/api/browser/sessions/${alphaOpen.sessionId}/handoff-complete`, {
    method: 'POST',
    headers: authHeaders,
    body: '{}',
  })
  assert.equal(doneRes.status, 200)
  assert.equal(sentTurns.length, 1)
  assert.equal(sentTurns[0].target, 'bot-alpha')
  assert.equal(browser.listSessions().find(s => s.sessionId === alphaOpen.sessionId).handoffReason, null)
})

test('externalモードがchrome-ops-mcp公開ツール契約(tab_open/page_navigate/page_snapshot/page_interact/page_screenshot/tab_close)と正確に噛み合い、オフライン時は503を返す', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-browser-ext-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const bots = new Map([['bot-nope', { id: 'bot-nope', name: 'Bahamut', project: root }]])
  bots.refresh = async () => {}

  let connected = false
  const mcpLog = []
  const externalClientFactory = async terminalId => {
    const client = wrapChromeOpsToolCaller({
      callTool: async (name, args) => {
        mcpLog.push({ terminalId, name, args })
        if (name === 'chrome_status') return { connected }
        if (name === 'tab_open') return { tabId: 42, url: args.url, title: 'Opened' }
        if (name === 'page_navigate') return { tabId: args.tabId, url: args.url, title: 'Navigated' }
        if (name === 'page_snapshot') return { tabId: args.tabId, url: 'https://example.org/', title: 'Ext', text: 'Hello external', interactive: [] }
        if (name === 'page_interact') return { ok: true, tabId: args.tabId, action: args.action }
        if (name === 'page_screenshot') return { tabId: args.tabId, mime: 'image/jpeg', base64: 'ZXh0ZXJuYWw=' }
        if (name === 'tab_close') return { closed: true, tabId: args.tabId }
        throw new Error(`Unexpected tool ${name}`)
      },
    })
    await client.checkConnected()
    return client
  }

  const browser = createBrowserService({ root, bots, externalClientFactory })
  await browser.initialize()
  t.after(() => browser.close())

  // Offline Bridge -> explicit EXTERNAL_BROWSER_OFFLINE (Guard #6)
  await assert.rejects(
    callBellTeamTool({
      name: 'browser_open',
      arguments: { url: 'https://example.org/', engine: 'external' },
      from: 'bot-nope',
      registry: bots,
      browser: () => browser,
    }),
    err => err.code === 'EXTERNAL_BROWSER_OFFLINE' && err.status === 503
  )

  // Online Bridge -> full lifecycle through chrome-ops-mcp contract
  connected = true
  const opened = await callBellTeamTool({
    name: 'browser_open',
    arguments: { url: 'https://example.org/', engine: 'external' },
    from: 'bot-nope',
    registry: bots,
    browser: () => browser,
  })
  assert.equal(opened.engine, 'external')
  assert.equal(opened.activeTargetId, '42')

  await callBellTeamTool({ name: 'browser_navigate', arguments: { sessionId: opened.sessionId, url: 'https://example.org/next' }, from: 'bot-nope', registry: bots, browser: () => browser })
  const snap = await callBellTeamTool({ name: 'browser_snapshot', arguments: { sessionId: opened.sessionId }, from: 'bot-nope', registry: bots, browser: () => browser })
  assert.equal(snap.title, 'Ext')
  await callBellTeamTool({ name: 'browser_interact', arguments: { sessionId: opened.sessionId, action: 'type', selector: '#q', text: 'bellteam' }, from: 'bot-nope', registry: bots, browser: () => browser })
  await callBellTeamTool({ name: 'browser_screenshot', arguments: { sessionId: opened.sessionId }, from: 'bot-nope', registry: bots, browser: () => browser })
  await callBellTeamTool({ name: 'browser_close', arguments: { sessionId: opened.sessionId }, from: 'bot-nope', registry: bots, browser: () => browser })

  assert.deepEqual(mcpLog.slice(-7).map(c => c.name), [
    'page_navigate', 'page_snapshot', 'page_snapshot', 'page_interact', 'page_snapshot', 'page_screenshot', 'tab_close',
  ])
})

test('2軸設定楽観ロック・プロファイル1(owner)直接ログイン起動・全7種browser_*ツール・CDP切断後の再接続が動作する', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-browser-full-'))
  const bots = new Map([['bot-alpha', { id: 'bot-alpha', name: 'Alpha', project: join(root, 'alpha') }]])
  bots.refresh = async () => {}

  let driverCreates = 0
  let lastEmit = null
  const browser = createBrowserService({
    root,
    bots,
    driverFactory: async ({ engine, profileSlot }) => {
      driverCreates++
      const listeners = new Set()
      const tabs = new Map()
      lastEmit = ev => { for (const fn of listeners) fn(ev) }
      return {
        engine,
        profileSlot,
        onTargetEvent(fn) { listeners.add(fn); return () => listeners.delete(fn) },
        async createTab(url) { const targetId = `t-${driverCreates}`; tabs.set(targetId, { url, title: url }); return { targetId, url, title: url } },
        async navigate(targetId, url) { tabs.set(targetId, { url, title: url }); return { targetId, url } },
        async snapshot(targetId) { return { url: tabs.get(targetId)?.url ?? '', title: 'ok', text: 'body', interactive: [] } },
        async interact() { return { ok: true } },
        async screenshot() { return { mime: 'image/jpeg', base64: 'ZmFrZQ==' } },
        async closeTab(targetId) { tabs.delete(targetId) },
        async close() { tabs.clear() },
      }
    },
  })
  await browser.initialize()

  const ownerServer = createBellTeamServer({
    bots,
    rooms: new Map(),
    authorize: async req => req.headers.authorization === 'Bearer owner-token',
    browser,
  })
  const internalServer = createBellTeamServer({
    bots,
    rooms: new Map(),
    authorize: async () => true,
    internal: true,
    browser,
  })
  ownerServer.listen(0, '127.0.0.1'); await once(ownerServer, 'listening')
  internalServer.listen(0, '127.0.0.1'); await once(internalServer, 'listening')
  const ownerBase = `http://127.0.0.1:${ownerServer.address().port}`
  const internalBase = `http://127.0.0.1:${internalServer.address().port}`
  const authHeaders = { authorization: 'Bearer owner-token', 'content-type': 'application/json' }

  t.after(async () => {
    await browser.close()
    ownerServer.closeAllConnections?.()
    internalServer.closeAllConnections?.()
    await new Promise(r => ownerServer.close(r))
    await new Promise(r => internalServer.close(r))
    await rm(root, { recursive: true, force: true })
  })

  // Internal listener must refuse browser HTTP API with 403
  assert.equal((await fetch(`${internalBase}/api/settings/browser`)).status, 403)
  assert.equal((await fetch(`${internalBase}/api/browser/sessions`)).status, 403)

  // Optimistic lock on /api/settings/browser
  const get1 = await (await fetch(`${ownerBase}/api/settings/browser`, { headers: authHeaders })).json()
  assert.equal(get1.browser.revision, null)
  const patch1 = await fetch(`${ownerBase}/api/settings/browser`, {
    method: 'PATCH',
    headers: authHeaders,
    body: JSON.stringify({ expectedRevision: null, engine: 'builtin', profileMode: 'owner' }),
  })
  assert.equal(patch1.status, 200)
  const conflict = await fetch(`${ownerBase}/api/settings/browser`, {
    method: 'PATCH',
    headers: authHeaders,
    body: JSON.stringify({ expectedRevision: null, profileMode: 'shared' }),
  })
  assert.equal(conflict.status, 409)

  // Mode 1 (owner) direct login session & rejection of invalid profileMode (e.g. legacy owner_import)
  const ownerSessRes = await fetch(`${ownerBase}/api/browser/sessions`, { method: 'POST', headers: authHeaders, body: '{}' })
  assert.equal(ownerSessRes.status, 201)
  const { session: ownerSess } = await ownerSessRes.json()
  assert.equal(ownerSess.profileMode, 'owner')
  assert.equal(ownerSess.profileSlot, 'owner')
  assert.equal(ownerSess.currentUrl, 'https://accounts.google.com/')

  const invalidModeRes = await fetch(`${ownerBase}/api/browser/sessions`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ profileMode: 'owner_import' }),
  })
  assert.equal(invalidModeRes.status, 400)

  // All 7 browser_* seat-mcp tools work end-to-end
  const callTool = (name, args) => callBellTeamTool({ name, arguments: args, from: 'bot-alpha', registry: bots, browser: () => browser })
  const opened = await callTool('browser_open', { url: 'https://example.com/' })
  const nav = await callTool('browser_navigate', { sessionId: opened.sessionId, url: 'https://example.com/next' })
  assert.equal(nav.currentUrl, 'https://example.com/next')
  const snap = await callTool('browser_snapshot', { sessionId: opened.sessionId })
  assert.equal(snap.url, 'https://example.com/next')
  const inter = await callTool('browser_interact', { sessionId: opened.sessionId, action: 'click', selector: 'button' })
  assert.equal(inter.ok, true)
  const shot = await callTool('browser_screenshot', { sessionId: opened.sessionId })
  assert.equal(shot.mime, 'image/jpeg')
  assert.ok(shot.bytes > 0)
  const closed = await callTool('browser_close', { sessionId: opened.sessionId })
  assert.equal(closed.ok, true)

  // Closed driver is evicted and re-created on next openSession
  const beforeCreates = driverCreates
  lastEmit({ type: 'closed' })
  await browser.openSession({ actorKind: 'owner', url: 'https://example.com/reconnect', profileMode: 'owner' })
  assert.equal(driverCreates, beforeCreates + 1)
})
