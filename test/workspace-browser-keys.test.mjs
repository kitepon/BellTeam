import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import { PANEL_CSP, panelModule } from '../src/workspace/http-api.mjs'
import { WORKSPACE_PANEL_JS } from '../src/workspace/panel-client.mjs'
import { renderWorkspacePanelHtml, WORKSPACE_PANEL_CSS } from '../src/workspace/panel-html.mjs'
import { connectClient, findChromium, startChromium } from './fixtures/browser/cdp-harness.mjs'

// The real panel in a real browser; only its server and the live WebSocket are stand-ins.
const binary = findChromium()
const sleep = ms => new Promise(r => setTimeout(r, ms))
// No deadline: a slow host is not a failure, and the runner's --test-timeout ends a hang.
const until = async check => { for (;;) { const found = await check(); if (found) return found; await sleep(25) } }
// The panel's 400 ms height check and 3000 ms ICE timeout wait until the test expires them, so the host's speed decides neither.
const HELD_TIMERS = `;{ const real = setTimeout.bind(window), clear = clearTimeout.bind(window), held = new Map()
  window.setTimeout = (run, ms, ...args) => { const name = ms === 400 ? 'height' : ms > 2800 && ms <= 3000 ? 'ice' : ''; if (!name) return real(run, ms, ...args); const id = real(() => {}); held.set(id, [name, run]); return id }
  window.clearTimeout = id => { held.delete(id); clear(id) }
  window.expire = name => { let ran = 0; for (const [id, [kind, run]] of held) if (kind === name) { held.delete(id); run(); ran++ } return ran } }`
const FAKE_WS = `window.sent = []; window.WebSocket = class {
  static OPEN = 1
  constructor(url) { this.url = url; this.readyState = 1; window.socket = this; setTimeout(() => { this.onopen?.(); this.onmessage?.({ data: '{"type":"renderMode","mode":"video"}' }) }) }
  send(text) { const m = JSON.parse(text); if (m.type.startsWith('webrtc_') || m.type === 'domFallback') (window.rtc ||= []).push(m.type + (m.reason ? ' ' + m.reason : '')); if (['insertText', 'key', 'mouse'].includes(m.type)) window.sent.push(m.type === 'mouse' ? m.action : m.text ?? 'key:' + m.key) }
  close() {}
}`

async function openPanel(t, extraScript = '') {
  let sessions = [{ sessionId: 's1', ownerBotId: 'bot-1' }]
  const server = createServer((req, res) => {
    const path = req.url.split('?')[0]
    const reply = (type, body, headers = {}) => { res.writeHead(200, { 'content-type': type + '; charset=utf-8', ...headers }); res.end(body) }
    const csp = { 'content-security-policy': PANEL_CSP }
    if (path === '/panel') return reply('text/html', renderWorkspacePanelHtml({ initialBotId: 'bot-1', tab: 'browser' }), csp)
    if (path === '/parent') return reply('text/html', '<input id="p" autofocus><script>setTimeout(() => { const f = document.createElement("iframe"); f.src = "/panel"; f.width = 800; f.height = 600; document.body.append(f) }, 100)</script>')
    if (path === '/api/workspace/panel/app.js') return reply('text/javascript', WORKSPACE_PANEL_JS, csp)
    const script = path.startsWith('/api/workspace/panel/') ? panelModule(path.slice('/api/workspace/panel/'.length)) : null
    if (script !== null) return reply('text/javascript', script, csp)
    if (path === '/api/workspace/panel/styles.css') return reply('text/css', WORKSPACE_PANEL_CSS, csp)
    if (path === '/api/workspace/bots') return reply('application/json', '{"bots":[{"id":"bot-1","name":"a"}]}')
    if (path === '/api/workspace/files') return reply('application/json', '{"root":"/w","files":["a.md","b.md"]}')
    if (path === '/api/browser/sessions') return reply('application/json', JSON.stringify({ sessions }))
    res.writeHead(404, { 'content-type': 'application/json' }); res.end('{}')
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  t.after(() => { server.closeAllConnections(); server.close() })
  const ui = await connectClient(await startChromium(t, binary))
  const { targetId } = await ui.send('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await ui.send('Target.attachToTarget', { targetId, flatten: true })
  const send = (method, params) => ui.send(method, params, sessionId)
  await send('Page.enable')
  await send('Page.addScriptToEvaluateOnNewDocument', { source: FAKE_WS + HELD_TIMERS + extraScript })
  const run = async expression => (await send('Runtime.evaluate', { expression, returnByValue: true })).result.value
  // Runs after every zero-delay timer the page has already queued.
  const settle = () => send('Runtime.evaluate', { expression: 'new Promise(r => setTimeout(r))', awaitPromise: true })
  const goto = async path => {
    await send('Page.navigate', { url: 'http://127.0.0.1:' + server.address().port + path })
    // Loaded: the panel has connected and given its keyboard sink the focus; in a frame it leaves the focus to the parent.
    await until(() => run(path === '/panel' ? 'Boolean(window.socket) && document.activeElement?.id === "browserKeys"' : 'Boolean(document.querySelector("iframe")?.contentWindow.socket)'))
    await settle()
    await run('if (document.getElementById("browserEmptyHint")) browserEmptyHint.style.display = "none"') // no picture is faked, so the hint would cover it
  }
  const key = async (name, code, extra = {}) => {
    await send('Input.dispatchKeyEvent', { type: extra.text ? 'keyDown' : 'rawKeyDown', key: name, windowsVirtualKeyCode: code, ...extra })
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: name, windowsVirtualKeyCode: code })
  }
  const click = async selector => {
    const { x, y } = await run(`(() => { const r = document.querySelector('${selector}').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 } })()`)
    for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1, pointerType: 'mouse' })
    await settle()
  }
  const type = async text => { for (const c of text) await key(c, c.toUpperCase().charCodeAt(0), { text: c }) }
  const compose = text => send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length })
  const commit = text => send('Input.insertText', { text })
  const paste = () => key('v', 86, { modifiers: 2, commands: ['paste'] })
  const take = async () => { await settle(); return run('window.sent.splice(0)') }
  const copy = async text => {
    await run(`(() => { const a = document.createElement('textarea'); document.body.append(a); a.value = ${JSON.stringify(text)}; a.select(); document.execCommand('copy'); a.remove() })()`)
  }
  return { goto, run, settle, click, type, key, compose, commit, paste, take, copy, list: next => { sessions = next } }
}

test('keys, IME and paste reach the live socket from the panel', { skip: binary ? false : 'no chromium' }, async t => {
  const p = await openPanel(t)
  await p.goto('/panel')

  await t.test('letters arrive without a press on the picture, once', async () => {
    await p.type('abc')
    assert.deepEqual(await p.take(), ['a', 'b', 'c'])
  })

  await t.test('an IME commit is sent once', async () => {
    await p.click('#browserCanvas'); await p.take()
    await p.compose('にほん'); await p.commit('日本')
    assert.deepEqual(await p.take(), ['日本'])
  })

  await t.test('paste is sent once', async () => {
    await p.copy('pasted'); await p.click('#browserCanvas'); await p.take()
    await p.paste()
    assert.deepEqual(await p.take(), ['pasted'])
  })

  await t.test('other keys stay key messages; a panel button does not keep the keyboard', async () => {
    await p.click('#navReloadBtn')
    await p.type('x'); await p.key('Backspace', 8); await p.key('Enter', 13)
    assert.deepEqual(await p.take(), ['x', 'key:Backspace', 'key:Enter'])
  })

  await t.test('a press while composing sends the text to the old field first', async () => {
    await p.compose('かな')
    await p.click('#browserCanvas')
    assert.deepEqual(await p.take(), ['かな', 'mousePressed', 'mouseReleased'])
    await p.type('z')
    assert.deepEqual(await p.take(), ['z'])
  })

  await t.test('a hidden document keeps the keyboard', async () => {
    await p.run('Object.defineProperty(document, "hidden", { configurable: true, value: true }); document.dispatchEvent(new Event("visibilitychange"))')
    await p.run('delete document.hidden; document.dispatchEvent(new Event("visibilitychange"))')
    await p.type('h')
    assert.deepEqual(await p.take(), ['h'])
  })

  await t.test('the address field keeps its own typing', async () => {
    await p.click('#browserUrlInput'); await p.type('u')
    assert.deepEqual(await p.take(), [])
  })

  await t.test('a session the list switched to gets neither the composition nor the keys', async () => {
    await p.click('#browserCanvas'); await p.take()
    await p.compose('ひみつ')
    p.list([{ sessionId: 's2', ownerBotId: 'bot-1' }])
    await until(() => p.run('socket.url.includes("/s2/")')) // the 5 s list
    await p.settle()
    await p.type('q')
    assert.deepEqual(await p.take(), [])
  })

  await t.test('a panel loading in a frame does not take the parent field keyboard', async () => {
    await p.goto('/parent')
    assert.equal(await p.run('document.activeElement.id'), 'p')
  })
})

// A peer whose offer is still pending when the view goes away: closing it rejects createOffer.
const FAKE_PEER = `;window.peers = 0; window.RTCPeerConnection = class {
  constructor() { window.peers++ }
  addTransceiver() {}
  createOffer() { return new Promise((_, reject) => { this.reject = reject }) }
  close() { this.reject?.(new Error('closed')) }
}`

test('a peer dropped while its offer is pending does not turn WebRTC off', { skip: binary ? false : 'no chromium' }, async t => {
  const p = await openPanel(t, FAKE_PEER)
  await p.goto('/panel')
  await p.run('socket.onmessage({ data: JSON.stringify({ type: "renderMode", mode: "video", webrtcAvailable: true }) })')
  assert.equal(await p.run('window.peers'), 1)
  await p.run('Object.defineProperty(document, "hidden", { configurable: true, value: true }); document.dispatchEvent(new Event("visibilitychange"))')
  await p.settle()
  await p.run('delete document.hidden; document.dispatchEvent(new Event("visibilitychange"))')
  assert.equal(await p.run('window.peers'), 2)
})

// A peer that sends its offer; the test plays the first frame.
const LIVE_PEER = `;window.peers = []; HTMLMediaElement.prototype.play = async () => {}; window.MediaStream = class {}; Object.defineProperty(HTMLMediaElement.prototype, 'srcObject', { configurable: true, set() {} }); window.RTCPeerConnection = class {
  constructor() { window.peers.push(this) }
  addTransceiver() {}
  async createOffer() { return { type: 'offer', sdp: 'o' } }
  async setLocalDescription(d) { this.localDescription = d }
  close() {}
  frame() { this.ontrack({ streams: [{}] }); rtcVideo.onplaying() }
}`

test('the WebRTC peer follows rtc.machine.json', { skip: binary ? false : 'no chromium' }, async t => {
  const p = await openPanel(t, LIVE_PEER)
  await p.goto('/panel')
  const server = msg => p.run(`socket.onmessage({ data: JSON.stringify(${JSON.stringify(msg)}) })`)
  const mode = mode => server({ type: 'renderMode', mode, webrtcAvailable: true })
  await p.run('socket.send = (send => function (text) { window.lastPeer = JSON.parse(text).peerId || window.lastPeer; send.call(this, text) })(socket.send); 0')
  const sent = async () => { await p.settle(); return p.run('(window.rtc || []).splice(0)') }
  const picture = () => p.run('document.querySelector(".browser-stage").classList.contains("rtc-on")')
  const count = () => p.run('window.peers.length')
  const close = async reason => server({ type: 'webrtc_close', peerId: await p.run('window.lastPeer'), reason })

  await mode('video')
  assert.deepEqual(await sent(), ['webrtc_offer'])
  await p.run('peers.at(-1).frame()')
  assert.equal(await picture(), true)
  for (let i = 0; i < 3; i++) { await close('navigated'); await sent() }
  assert.equal(await count(), 4)
  await close('navigated')
  await sent()
  assert.equal(await count(), 4, 'the fourth restart without a frame stays on JPEG')
  assert.equal(await picture(), false)

  await mode('dom'); await mode('video')
  assert.equal(await count(), 5)
  await sent()
  assert.equal(await p.run('expire("ice")'), 1)
  assert.deepEqual(await sent(), ['webrtc_fallback ice_timeout'])
  await mode('video')
  assert.equal(await count(), 5, 'failed stays until the mode changes')

  await mode('dom'); await mode('video'); await sent()
  await mode('dom')
  assert.deepEqual(await sent(), ['webrtc_close'])
})

test('the render mode follows render-mode.machine.json: client fallback only under auto', { skip: binary ? false : 'no chromium' }, async t => {
  const p = await openPanel(t)
  await p.goto('/panel')
  const server = async msg => { await p.run(`socket.onmessage({ data: JSON.stringify(${JSON.stringify(msg)}) })`); await p.settle() }
  const snapshot = async n => {
    await server({ type: 'dom_snapshot', targetId: 't' + n, baseUrl: 'https://x/', html: '<p>a</p>', docHeight: 5000 })
    await until(() => p.run('expire("height")')) // set once the frame has loaded
  }
  const look = () => p.run('({ sent: (window.rtc || []).splice(0), dom: document.querySelector(".browser-stage").classList.contains("dom-on"), active: document.querySelector("[data-rm].active")?.dataset.rm ?? null })')

  await server({ type: 'renderMode', mode: 'dom', pinned: 'dom' })
  await snapshot(1)
  assert.deepEqual(await look(), { sent: [], dom: true, active: 'dom' })

  await server({ type: 'renderMode', mode: 'dom', pinned: 'auto' })
  await server({ type: 'renderMode', mode: 'nonsense' })
  assert.deepEqual(await look(), { sent: [], dom: true, active: 'dom' })
  await snapshot(2)
  assert.deepEqual(await look(), { sent: ['domFallback height_mismatch'], dom: false, active: 'video' })

  await server({ type: 'renderMode', mode: null })
  assert.deepEqual(await look(), { sent: [], dom: false, active: null })
})

test('the panel view follows view.machine.json: Home stays through a close, a pick leaves it', { skip: binary ? false : 'no chromium' }, async t => {
  const p = await openPanel(t)
  await p.goto('/panel')
  const act = async expression => { await p.run(expression); await p.settle() }
  const look = () => p.run('({ empty: document.querySelector(".app").classList.contains("is-empty"), chips: [...document.querySelectorAll(".tab-chip")].map(c => c.classList.contains("active")) })')
  const add = kind => act(`document.querySelector('[data-add="${kind}"]').click()`)

  assert.deepEqual(await look(), { empty: false, chips: [true] })
  await add('diff')
  assert.deepEqual(await look(), { empty: false, chips: [false, true] })
  await act('homeBtn.click()')
  assert.deepEqual(await look(), { empty: true, chips: [false, false] })
  await act('document.querySelectorAll(".tab-chip .x")[1].click()')
  assert.deepEqual(await look(), { empty: true, chips: [false] })
  await act('document.querySelector(".tab-chip").click()')
  assert.deepEqual(await look(), { empty: false, chips: [true] })
  await add('diff')
  await act('document.querySelectorAll(".tab-chip .x")[1].click()')
  assert.deepEqual(await look(), { empty: false, chips: [true] })
  await act('document.querySelector(".tab-chip .x").click()')
  assert.deepEqual(await look(), { empty: true, chips: [] })
})

test('quick open and full-text search follow search.machine.json', { skip: binary ? false : 'no chromium' }, async t => {
  const p = await openPanel(t)
  await p.goto('/panel')
  const act = async expression => { await p.run(expression); await p.settle() }
  const rows = () => p.run('[...document.querySelectorAll(".modal-item")].map(e => e.textContent)')
  const type = value => act(`modalSearchInput.value = '${value}'; modalSearchInput.dispatchEvent(new Event('input'))`)
  await act('quickOpenBtn.click()')
  await until(async () => (await rows()).length === 2)
  await type('b')
  assert.deepEqual(await rows(), ['b.md'])
  await act('closeModalBtn.click()')
  assert.equal(await p.run('searchModal.classList.contains("open")'), false)
  await act('globalSearchBtn.click()')
  await type('')
  assert.deepEqual(await rows(), [], 'full-text search never shows the quick open list')
})
