// browser-cdp against a real Chromium (skipped where none is installed).
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import test from 'node:test'
import { chromiumRelay, findChromium, startChromium, startStack } from './fixtures/browser/cdp-harness.mjs'

const binary = findChromium()
const SECRET = 'cookie-secret-7f3a'

async function site(t) {
  const sockets = new Set()
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': `sid=${SECRET}; Path=/; HttpOnly` })
    res.end(`<title>${req.url.split('/').pop()}</title><a href="#">x</a>`)
  })
  server.on('connection', s => { sockets.add(s) })
  server.on('upgrade', (req, socket) => {
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSet-Cookie: ws=${SECRET}; Path=/\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  t.after(() => { for (const s of sockets) s.destroy(); server.close() })
  const origin = `http://127.0.0.1:${server.address().port}`
  return { origin, page: name => `${origin}/api/workspace/preview/${name}` }
}

async function setup(t) {
  const web = await site(t)
  const stack = await startStack(t, { cdp: chromiumRelay(await startChromium(t, binary)), settings: { profileMode: 'shared' }, serviceOptions: { allowInternalPreviewOrigin: web.origin } })
  return { web, stack }
}

// What KiteTab's relay does for each of its clients: a browser-level session with auto-attach.
async function client(stack, botId) {
  const c = await stack.connect(botId)
  // Puppeteer resumes every session it is told about; Chromium holds a popup until it does.
  c.ws.on('message', text => {
    const { method, params } = JSON.parse(text)
    if (method === 'Target.attachedToTarget' && params.targetInfo.type !== 'browser') void c.send('Runtime.runIfWaitingForDebugger', {}, params.sessionId).catch(() => {})
  })
  await c.send('Target.setDiscoverTargets', { discover: true })
  const { sessionId: browser } = await c.send('Target.attachToBrowserTarget')
  await c.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, browser)
  const open = async url => {
    const { targetId } = await c.send('Target.createTarget', { url: 'about:blank' }, browser)
    const { sessionId } = await c.send('Target.attachToTarget', { targetId }, browser)
    await c.send('Page.enable', {}, sessionId)
    await c.send('Network.enable', {}, sessionId)
    await c.send('Page.navigate', { url }, sessionId)
    await c.until(async () => (await c.send('Runtime.evaluate', { expression: 'document.readyState + location.href', returnByValue: true }, sessionId)).result.value === `complete${url}`, url)
    return { targetId, sessionId }
  }
  const urls = async () => (await c.send('Target.getTargets', {}, browser)).targetInfos.filter(i => i.type === 'page').map(i => i.url).sort()
  const announced = () => c.events.filter(e => e.params?.targetInfo).map(e => e.params.targetInfo)
  return { ...c, browser, open, urls, announced }
}

test('pc-real two connections and an engine tab on one shared Chromium stay invisible to each other, and closing closes own tabs only', { skip: !binary }, async t => {
  const { web, stack } = await setup(t)
  const session = await stack.browser.openSession({ actorKind: 'bot', botId: 'bot-e', url: web.page('engine') })
  const a = await client(stack, 'bot-a'), b = await client(stack, 'bot-b')
  await a.open(web.page('a'))
  const theirs = await b.open(web.page('b'))
  assert.deepEqual(await a.urls(), [web.page('a')])
  assert.deepEqual(await b.urls(), [web.page('b')])
  for (const info of a.announced()) assert.ok(!/engine|\/b$/u.test(info.url), `leaked ${info.type} ${info.url}`)
  await assert.rejects(a.send('Target.attachToTarget', { targetId: theirs.targetId }, a.browser), /not a target/u)
  await assert.rejects(a.send('Target.attachToTarget', { targetId: session.activeTargetId }, a.browser), /not a target/u)
  await assert.rejects(a.send('Runtime.evaluate', { expression: '1' }, theirs.sessionId), /unknown session/u)
  a.close()
  await b.until(async () => (await b.send('Browser.getVersion')) && true)
  await new Promise(r => setTimeout(r, 300))
  const c = await client(stack, 'bot-c')
  assert.deepEqual(await c.urls(), [])
  assert.deepEqual(await b.urls(), [web.page('b')])
  assert.ok((await stack.browser.snapshot({ actorKind: 'bot', botId: 'bot-e', sessionId: session.sessionId })).url.endsWith('/engine'))
})

test('pc-real popups, noopener included, belong to the opener connection, and the wrapping tab target is shown to it alone', { skip: !binary }, async t => {
  const { web, stack } = await setup(t)
  const a = await client(stack, 'bot-a'), b = await client(stack, 'bot-b')
  // Puppeteer's way: auto-attach to tab targets, then to the page under each.
  await a.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true, filter: [{ type: 'page', exclude: true }, {}] }, a.browser)
  const page = await a.open(web.page('opener'))
  for (const [name, features] of [['popup', ''], ['lonely', 'noopener']]) {
    await a.send('Runtime.evaluate', { expression: `window.open('${web.page(name)}', '_blank', '${features}'); 1`, userGesture: true }, page.sessionId)
  }
  await a.until(async () => (await a.urls()).length === 3, 'popups')
  await a.until(() => a.announced().filter(i => i.type === 'tab').length >= 1, 'tab target')
  assert.deepEqual(await b.urls(), [])
  assert.deepEqual(b.announced().filter(i => i.type !== 'browser'), [])
  a.close()
  await b.until(async () => {
    const { targetInfos } = await b.send('Target.getTargets', {}, b.browser)
    return targetInfos.length === 0
  })
})

test('pc-real no cookie value crosses the port, a WebSocket page included', { skip: !binary }, async t => {
  const { web, stack } = await setup(t)
  const a = await client(stack, 'bot-a')
  const seen = []
  a.ws.on('message', text => seen.push(text))
  const page = await a.open(web.page('cookie'))
  await a.send('Page.reload', {}, page.sessionId)
  await a.send('Runtime.evaluate', { expression: `new Promise(r => { const s = new WebSocket(location.origin.replace('http', 'ws') + '/ws'); s.onopen = () => r(1); s.onerror = () => r(0) })`, awaitPromise: true }, page.sessionId)
  await a.until(() => a.events.some(e => e.method === 'Network.webSocketHandshakeResponseReceived'), 'handshake')
  const responses = a.events.filter(e => e.method === 'Network.responseReceived')
  // Puppeteer (chrome-devtools-mcp) keeps a response pending while an ExtraInfo event is promised.
  assert.ok(responses.length && responses.every(e => e.params.hasExtraInfo === false))
  assert.equal(seen.filter(text => text.includes(SECRET)).length, 0, seen.find(text => text.includes(SECRET))?.slice(0, 400))
})
