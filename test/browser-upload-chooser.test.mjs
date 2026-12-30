import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import { createCdpSidecarDriver } from '../src/browser/drivers.mjs'
import { acceptWebSocketUpgrade } from '../src/browser/ws-protocol.mjs'

// Live crash 2026-12-28: the 5 s chooser timer rejected while the click was still pending or had already thrown, and Node exited.
async function setup(t, { clickTarget, pressDelayMs = 0 }) {
  const unhandled = []
  const onUnhandled = reason => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  t.after(() => process.off('unhandledRejection', onUnhandled))
  const unstaged = []
  const server = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      if (req.url.startsWith('/v1/files/unstage')) unstaged.push(req.url)
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(req.url.startsWith('/v1/files/stage') ? { stagedPath: '/tmp/a.png' } : { wsEndpoint: 'ws://sidecar/v1/cdp/seat-bot-a' }))
    })
  })
  server.on('upgrade', (req, socket, head) => {
    const conn = acceptWebSocketUpgrade(req, socket, head)
    conn.on('message', raw => {
      const msg = JSON.parse(raw)
      const reply = (result = {}) => conn.send({ id: msg.id, result })
      if (msg.method === 'Target.createTarget') return reply({ targetId: 'T1' })
      if (msg.method === 'Target.attachToTarget') return reply({ sessionId: 'S1' })
      if (msg.method === 'Runtime.evaluate') return reply({ result: { value: clickTarget } })
      if (msg.method === 'Input.dispatchMouseEvent' && msg.params.type === 'mousePressed') return setTimeout(reply, pressDelayMs)
      reply()
    })
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  t.after(() => { server.closeAllConnections(); server.close() })
  const driver = await createCdpSidecarDriver({ sidecarEndpoint: `http://127.0.0.1:${server.address().port}`, profileSlot: 'seat-bot-a' })
  t.after(() => driver.close())
  await driver.createTab('https://example.test/')
  const upload = () => driver.uploadFile('T1', { text: 'Upload', buffer: Buffer.from('x'), fileName: 'a.png', bytes: 1 })
  return { upload, unhandled, unstaged }
}

test('up-chooser-timeout a throwing click cancels the chooser timer and leaves no unhandled rejection', async t => {
  const { upload, unhandled, unstaged } = await setup(t, { clickTarget: { error: 'NOT_FOUND' } })
  const set = t.mock.method(globalThis, 'setTimeout')
  const clear = t.mock.method(globalThis, 'clearTimeout')
  await assert.rejects(upload(), { code: 'BROWSER_INTERACT_NOT_FOUND' })
  const timer = set.mock.calls.find(c => c.arguments[1] === 5_000 && String(c.arguments[0]).includes('BROWSER_UPLOAD_CHOOSER_TIMEOUT')).result
  assert.ok(clear.mock.calls.some(c => c.arguments[0] === timer), 'chooser timer cleared')
  assert.equal(unstaged.length, 1)
  assert.deepEqual(unhandled, [])
})

test('up-chooser-timeout a click slower than 5 s ends in BROWSER_UPLOAD_CHOOSER_TIMEOUT, not an unhandled rejection', async t => {
  const { upload, unhandled, unstaged } = await setup(t, { clickTarget: { x: 1, y: 1 }, pressDelayMs: 5_300 })
  await assert.rejects(upload(), { code: 'BROWSER_UPLOAD_CHOOSER_TIMEOUT' })
  assert.equal(unstaged.length, 1)
  assert.deepEqual(unhandled, [])
})
