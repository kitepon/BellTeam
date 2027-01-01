import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import { WORKSPACE_PANEL_JS } from '../src/workspace/panel-client.mjs'
import { renderWorkspacePanelHtml, WORKSPACE_PANEL_CSS } from '../src/workspace/panel-html.mjs'
import { connectClient, findChromium, startChromium } from './fixtures/browser/cdp-harness.mjs'

// The real panel in a real browser; only its server and the live WebSocket are stand-ins.
const binary = findChromium()
const sleep = ms => new Promise(r => setTimeout(r, ms))
const FAKE_WS = `window.sent = []; window.WebSocket = class {
  static OPEN = 1
  constructor(url) { this.url = url; this.readyState = 1; window.socket = this; setTimeout(() => { this.onopen?.(); this.onmessage?.({ data: '{"type":"renderMode","mode":"video"}' }) }) }
  send(text) { const m = JSON.parse(text); if (['insertText', 'key', 'mouse'].includes(m.type)) window.sent.push(m.type === 'mouse' ? m.action : m.text ?? 'key:' + m.key) }
  close() {}
}`

async function openPanel(t, extraScript = '') {
  let sessions = [{ sessionId: 's1', ownerBotId: 'bot-1' }]
  const server = createServer((req, res) => {
    const path = req.url.split('?')[0]
    const reply = (type, body) => { res.writeHead(200, { 'content-type': type + '; charset=utf-8' }); res.end(body) }
    if (path === '/panel') return reply('text/html', renderWorkspacePanelHtml({ initialBotId: 'bot-1', tab: 'browser' }))
    if (path === '/parent') return reply('text/html', '<input id="p" autofocus><script>setTimeout(() => { const f = document.createElement("iframe"); f.src = "/panel"; f.width = 800; f.height = 600; document.body.append(f) }, 100)</script>')
    if (path === '/api/workspace/panel/app.js') return reply('text/javascript', WORKSPACE_PANEL_JS)
    if (path === '/api/workspace/panel/styles.css') return reply('text/css', WORKSPACE_PANEL_CSS)
    if (path === '/api/workspace/bots') return reply('application/json', '{"bots":[{"id":"bot-1","name":"a"}]}')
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
  await send('Page.addScriptToEvaluateOnNewDocument', { source: FAKE_WS + extraScript })
  const run = async expression => (await send('Runtime.evaluate', { expression, returnByValue: true })).result.value
  const goto = async path => {
    await send('Page.navigate', { url: 'http://127.0.0.1:' + server.address().port + path })
    await ui.until(() => run(path === '/panel' ? 'Boolean(window.socket)' : 'Boolean(document.querySelector("iframe")?.contentWindow.socket)'), 'panel socket')
    await sleep(300)
    await run('if (document.getElementById("browserEmptyHint")) browserEmptyHint.style.display = "none"') // no picture is faked, so the hint would cover it
  }
  const key = async (name, code, extra = {}) => {
    await send('Input.dispatchKeyEvent', { type: extra.text ? 'keyDown' : 'rawKeyDown', key: name, windowsVirtualKeyCode: code, ...extra })
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: name, windowsVirtualKeyCode: code })
  }
  const click = async selector => {
    const { x, y } = await run(`(() => { const r = document.querySelector('${selector}').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 } })()`)
    for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1, pointerType: 'mouse' })
    await sleep(50)
  }
  const type = async text => { for (const c of text) await key(c, c.toUpperCase().charCodeAt(0), { text: c }) }
  const compose = text => send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length })
  const commit = text => send('Input.insertText', { text })
  const paste = () => key('v', 86, { modifiers: 2, commands: ['paste'] })
  const take = async () => { await sleep(100); return run('window.sent.splice(0)') }
  const copy = async text => {
    await run(`(() => { const a = document.createElement('textarea'); document.body.append(a); a.value = ${JSON.stringify(text)}; a.select(); document.execCommand('copy'); a.remove() })()`)
  }
  return { goto, run, click, type, key, compose, commit, paste, take, copy, list: next => { sessions = next } }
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
    await sleep(5600) // the 5 s list
    await p.type('q')
    assert.deepEqual(await p.take(), [])
  })

  await t.test('a panel loading in a frame does not take the parent field keyboard', async () => {
    await p.goto('/parent')
    await sleep(500)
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
  await sleep(100)
  await p.run('delete document.hidden; document.dispatchEvent(new Event("visibilitychange"))')
  assert.equal(await p.run('window.peers'), 2)
})
