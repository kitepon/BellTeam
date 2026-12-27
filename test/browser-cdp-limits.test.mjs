import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import { acceptWebSocketUpgrade, connectWebSocketClient } from '../src/browser/ws-protocol.mjs'

test('cdp-large-reply a sidecar reply over the 2 MiB app cap arrives whole when the client raises its limit', async t => {
  const big = 'x'.repeat(5 * 1024 * 1024)
  const server = createServer()
  const sockets = []
  server.on('upgrade', (req, socket, head) => { sockets.push(socket); const ws = acceptWebSocketUpgrade(req, socket, head); ws.send(big); ws.send('after') })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  t.after(() => { for (const s of sockets) s.destroy(); server.close() })
  const ws = await connectWebSocketClient('ws://127.0.0.1:' + server.address().port, { maxPayload: 64 * 1024 * 1024 })
  t.after(() => ws.close())
  const got = []
  await new Promise(resolve => ws.on('message', text => { if (got.push(text) === 2) resolve() }))
  assert.equal(got[0].length, big.length)
  assert.equal(got[1], 'after')
})
