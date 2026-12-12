import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, request as httpRequest } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { createHttpGatewayProcess } from '../src/http-gateway-process.mjs'

const appRoot = fileURLToPath(new URL('../', import.meta.url))

test('the upgrade whitelist forwards the literal provider path and nothing near it', { timeout: 5000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-gateway-provider-'))
  const socketPath = join(root, 'backend.sock'), upgraded = []
  const backend = createServer((request, response) => response.end())
  backend.on('upgrade', (request, socket) => { upgraded.push(request.url); socket.end('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n') })
  backend.listen(socketPath); await once(backend, 'listening')
  const gateway = createHttpGatewayProcess({ socketPath, port: 0, appRoot })
  t.after(async () => { await gateway.close(); await new Promise(resolve => backend.close(resolve)); await rm(root, { recursive: true, force: true }) })
  await gateway.start()
  const attempt = path => new Promise(resolve => {
    const request = httpRequest({ host: '127.0.0.1', port: gateway.address.port, path, headers: { connection: 'Upgrade', upgrade: 'websocket' } })
    request.once('upgrade', (_, socket) => { socket.destroy(); resolve('upgrade') })
    request.once('response', response => { response.resume(); resolve(response.statusCode) })
    request.once('error', () => resolve('error')); request.end()
  })
  assert.equal(await attempt('/api/auth-mediation/provider'), 'upgrade')
  assert.equal(await attempt('/api/auth-mediation/provider?x=1'), 410)
  assert.equal(await attempt('/api/auth-mediation/other'), 410)
  assert.deepEqual(upgraded, ['/api/auth-mediation/provider'])
})
