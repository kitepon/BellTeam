import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { connect } from 'node:net'
import test from 'node:test'
import { acceptWebSocketUpgrade, connectWebSocketClient } from '../src/browser/ws-protocol.mjs'

test('binary endpoint: a masked 0x02 frame is delivered as a Buffer and the reply is an unmasked 0x02 frame', async () => {
  const seen = []
  const server = createServer().on('upgrade', (request, socket, head) => {
    const ws = acceptWebSocketUpgrade(request, socket, head, { binary: true, maxPayload: 8 })
    ws.on('message', bytes => { seen.push(bytes); ws.send(Buffer.concat([bytes, Buffer.from([0xff])])) })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const socket = connect(server.address().port, '127.0.0.1')
  try {
    socket.write('GET / HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n')
    let data = Buffer.alloc(0)
    const until = test => new Promise(resolve => { const on = chunk => { data = Buffer.concat([data, chunk]); if (test(data)) { socket.off('data', on); resolve() } }; socket.on('data', on); on(Buffer.alloc(0)) })
    await until(buffer => buffer.includes('\r\n\r\n'))
    data = data.subarray(data.indexOf('\r\n\r\n') + 4)
    const mask = Buffer.from([1, 2, 3, 4]), payload = Buffer.from([0x10, 0x20, 0x30])
    socket.write(Buffer.concat([Buffer.from([0x82, 0x80 | payload.length]), mask, Buffer.from(payload.map((byte, i) => byte ^ mask[i & 3]))]))
    await until(buffer => buffer.length >= 2 + 4)
    assert.deepEqual(seen, [payload])
    assert.deepEqual([...data.subarray(0, 6)], [0x82, 4, 0x10, 0x20, 0x30, 0xff])
  } finally { socket.destroy(); server.close(); server.closeAllConnections() }
})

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
