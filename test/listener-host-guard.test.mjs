import assert from 'node:assert/strict'
import { request } from 'node:http'
import test from 'node:test'
import { hostRefusal } from '../src/server-address.mjs'
import { once } from 'node:events'
import { createRemoteSeatServer } from '../src/seat-mcp.mjs'
import { createBellTeamServer } from '../src/http-server.mjs'

// SEC-177: Host / Origin rules of the three listeners.
const req = (headers, url = '/api/x') => ({ headers, url })

test('owner listener, local mode: a local Host works, a rebound name is refused, the public host works', () => {
  const owner = host => hostRefusal(req({ host }), { kind: 'owner', local: true, publicHost: 'bell.example.com' })
  assert.equal(owner('192.168.1.2:18891'), null)
  assert.equal(owner('localhost:18891'), null)
  assert.equal(owner('bell.example.com'), null)
  assert.equal(owner('rebind.example:18891'), 'HOST_NOT_ALLOWED')
  assert.equal(owner('rebind.example:18891'.replace('rebind', '192.168.1.2.rebind')), 'HOST_NOT_ALLOWED')
  assert.equal(hostRefusal(req({ host: 'rebind.example:18891' }, '/healthz'), { kind: 'owner', local: true }), null) // monitors; reads nothing
  assert.equal(hostRefusal(req({ host: 'rebind.example' }), { kind: 'owner', local: false }), null) // Cloudflare mode judges by Access
  assert.equal(hostRefusal(req({}), { kind: 'owner', local: true }), null) // private socket caller without Host: as before
})

test('internal listener: loopback Host with its own port, no Origin', () => {
  const internal = headers => hostRefusal(req(headers, '/mcp'), { kind: 'loopback', port: 4181 })
  assert.equal(internal({ host: '127.0.0.1:4181' }), null)
  assert.equal(internal({ host: 'localhost:4181' }), null)
  assert.equal(internal({ host: '[::1]:4181' }), null)
  assert.equal(internal({ host: 'rebind.example:4181' }), 'HOST_NOT_ALLOWED')
  assert.equal(internal({ host: '127.0.0.1:4999' }), 'HOST_NOT_ALLOWED')
  assert.equal(internal({ host: '192.168.1.2:4181' }), 'HOST_NOT_ALLOWED')
  assert.equal(internal({ host: '127.0.0.1:4181', origin: 'https://evil.example' }), 'ORIGIN_NOT_ALLOWED')
  assert.equal(internal({}), 'HOST_NOT_ALLOWED')
})

test('remote-seat listener answers 421 (not 403) to a rebound Host or any Origin, and still reaches its ingress for a loopback Host', async t => {
  let reached = 0
  const server = createRemoteSeatServer(async (_request, response) => { reached++; response.writeHead(204); response.end() })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const call = headers => new Promise((resolve, reject) => {
    const r = request({ host: '127.0.0.1', port: server.address().port, method: 'POST', path: '/api/seat-mcp', headers }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)) })
    r.on('error', reject); r.end()
  })
  assert.equal(await call({ host: 'rebind.example:4183' }), 421)
  assert.equal(await call({ host: '127.0.0.1:4183', origin: 'https://evil.example' }), 421)
  assert.equal(reached, 0)
  assert.equal(await call({ host: '127.0.0.1:50123' }), 204) // the terminal-side forward port differs from 4183
  assert.equal(reached, 1)
})

// The real listeners: the refusal comes before any route (a route that would answer 401/404 is never reached).
test('createBellTeamServer: owner listener (local mode) and internal listener refuse before any route', async t => {
  const make = options => createBellTeamServer({ bots: new Map(), messenger: {}, store: {}, transport: {}, ...options })
  const owner = make({ authorize: () => true, authMode: () => 'local' }), internal = make({ authorize: () => true, internal: true })
  for (const server of [owner, internal]) { server.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => server.close()) }
  const call = (server, headers, path = '/api/session') => new Promise((resolve, reject) => {
    const r = request({ host: '127.0.0.1', port: server.address().port, path, headers }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)) })
    r.on('error', reject); r.end()
  })
  const ownerPort = owner.address().port, internalPort = internal.address().port
  assert.equal(await call(owner, { host: `rebind.example:${ownerPort}` }), 421)
  assert.equal(await call(owner, { host: `192.168.1.2:${ownerPort}` }), 200)
  assert.equal(await call(owner, { host: `rebind.example:${ownerPort}` }, '/healthz'), 200)
  assert.equal(await call(internal, { host: `rebind.example:${internalPort}` }), 421)
  assert.equal(await call(internal, { host: `127.0.0.1:${internalPort}`, origin: 'https://evil.example' }, '/mcp'), 421)
  assert.notEqual(await call(internal, { host: `127.0.0.1:${internalPort}` }, '/mcp'), 421) // no Origin, own loopback Host: reaches its routes
})
