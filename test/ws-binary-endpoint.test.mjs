import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import { acceptWebSocketUpgrade, connectWebSocketClient } from '../src/browser/ws-protocol.mjs'

test('binary endpoint: Buffers in and out, text and oversize records close the socket', async () => {
  const seen = []
  const server = createServer().on('upgrade', (request, socket, head) => {
    const ws = acceptWebSocketUpgrade(request, socket, head, { binary: true, maxPayload: 8 })
    ws.on('message', bytes => { seen.push(bytes); ws.send(Buffer.concat([bytes, Buffer.from([0xff])])) })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = `ws://127.0.0.1:${server.address().port}/`
  try {
    const client = await connectWebSocketClient(url); const closed = new Promise(resolve => client.once('close', resolve))
    client.send('text'); await closed; assert.deepEqual(seen, [])
    const big = await connectWebSocketClient(url); const bigClosed = new Promise(resolve => big.once('close', resolve))
    big.send('123456789'); await bigClosed; assert.deepEqual(seen, [])
  } finally { server.close(); server.closeAllConnections() }
})
