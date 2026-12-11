import assert from 'node:assert/strict'
import { createServer, request } from 'node:http'
import { once } from 'node:events'
import { rm } from 'node:fs/promises'
import test from 'node:test'
import { createHttpGateway } from '../src/http-gateway.mjs'

test('受付は、応答前にクライアント側が閉じた要求を1行残し、正常な要求は残さない (BugHub 52b5ec54)', async t => {
  const socketPath = `/tmp/gw-abort-log-${process.pid}.sock`
  const up = createServer((req, res) => { if (req.url.includes('slow')) return; res.end('ok') })
  up.listen(socketPath); await once(up, 'listening')
  const lines = [], gateway = createHttpGateway({ socketPath, log: line => lines.push(line) })
  gateway.server.listen(0, '127.0.0.1'); await once(gateway.server, 'listening')
  t.after(async () => { up.closeAllConnections(); await gateway.close(); up.close(); await rm(socketPath, { force: true }) })
  const port = gateway.server.address().port
  const get = path => { const req = request({ port, host: '127.0.0.1', path }); req.on('error', () => {}); req.end(); return req }
  const okReq = get('/api/rooms/room-6d9a1bb0/messages'); await once(okReq, 'response')
  const slow = get('/api/rooms/room-6d9a1bb0/messages?slow=1'); await new Promise(r => setTimeout(r, 100)); slow.destroy()
  await new Promise(r => setTimeout(r, 200))
  assert.equal(lines.length, 1)
  assert.match(lines[0], /GET \/api\/rooms\/:id\/messages client_closed_first \d+ms\n$/u)
})
