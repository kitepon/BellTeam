import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createHttpGateway } from '../src/http-gateway.mjs'
import { createBellTeamServer } from '../src/http-server.mjs'
import { createDeviceRoleApi } from '../src/usage/device-roles.mjs'

const APP = 'dev.kitepon.bellbot'
const BASE = '/api/device-roles'
const ORDER = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n

function device() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const { x, y } = publicKey.export({ format: 'jwk' })
  return { key: Buffer.concat([Buffer.from([4]), Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url')]).toString('base64url'), privateKey }
}

function signature(device, fields) {
  const bytes = sign('sha256', Buffer.from(fields.join('\n')), { key: device.privateKey, dsaEncoding: 'ieee-p1363' })
  const s = BigInt('0x' + bytes.subarray(32).toString('hex'))
  if (s > ORDER / 2n) bytes.write((ORDER - s).toString(16).padStart(64, '0'), 32, 'hex')
  return bytes.toString('base64url')
}

function signed(device, origin, path, value = {}) {
  const body = JSON.stringify(value), time = Date.now(), nonce = randomBytes(16).toString('base64url')
  const hash = createHash('sha256').update(body).digest('base64url')
  const sig = signature(device, ['lbk1', 'req', APP, device.key, 'POST', path, hash, origin, time, nonce])
  return { method: 'POST', body, headers: { 'login-billing-key': `v1 k=${device.key} t=${time} n=${nonce} s=${sig}` } }
}

function addChild(parent, child) {
  const issued = Date.now()
  const s = signature(parent, ['lbk1', 'add', APP, child.key, 'child', issued, parent.key])
  return { key: child.key, role: 'child', issued, signer: parent.key, s }
}

const options = { bots: new Map(), rooms: new Map(), store: {}, messenger: {}, transport: {}, authorize: () => false, writeLog: () => {} }
const close = server => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))

test('the public gateway preserves keyhole signatures and the original entry across body restart', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-device-roles-'))
  const socketPath = join(root, 'body.sock')
  const gateway = createHttpGateway({ socketPath })
  let body
  const startBody = async () => {
    body = createBellTeamServer({ ...options, deviceRoles: createDeviceRoleApi({ root, publicUrl: () => 'https://bellteam.example' }) })
    body.listen(socketPath)
    await once(body, 'listening')
  }
  t.after(async () => {
    await gateway.close()
    if (body?.listening) await close(body)
    await rm(root, { recursive: true, force: true })
  })
  await startBody()
  gateway.server.listen(0, '127.0.0.1')
  await once(gateway.server, 'listening')
  const origin = `http://127.0.0.1:${gateway.server.address().port}`
  const api = async (name, options) => {
    const response = await fetch(`${origin}${BASE}/keys/${name}`, options)
    return { status: response.status, body: await response.json() }
  }
  const request = (device, name, value, audience = origin) => signed(device, audience, `${BASE}/keys/${name}`, value)
  const parent = device(), child = device(), replacement = device()
  assert.deepEqual(await api('me', { method: 'POST' }), { status: 401, body: { error: 'key_invalid' } })
  assert.deepEqual(await api('me', request(parent, 'me', {}, 'http://other.local')), { status: 401, body: { error: 'key_invalid' } })
  const secure = request(parent, 'me', {}, 'https://bellteam.example')
  const proxyRequest = httpRequest(`${origin}${BASE}/keys/me`, {
    method: secure.method, headers: { ...secure.headers, host: 'bellteam.example' },
  })
  const proxyResponse = once(proxyRequest, 'response')
  proxyRequest.end(secure.body)
  const [upstream] = await proxyResponse
  assert.equal(upstream.statusCode, 401)
  const chunks = []
  for await (const chunk of upstream) chunks.push(chunk)
  assert.deepEqual(JSON.parse(Buffer.concat(chunks)), { error: 'not_signed_in' })
  const largeBody = new ReadableStream({
    start(controller) { controller.enqueue(Buffer.alloc(4097)); controller.close() },
  })
  assert.deepEqual(await api('me', { method: 'POST', body: largeBody, duplex: 'half', headers: { 'login-billing-key': 'test' } }),
    { status: 413, body: { error: 'payload_too_large' } })
  const start = request(parent, 'start', { role: 'parent' })
  const entry = await api('start', start)
  assert.equal(entry.status, 200)
  assert.equal(entry.body.role, 'parent')
  const expected = role => ({ status: 200, body: { entry: entry.body.entry, role } })
  assert.deepEqual(await api('accept', request(child, 'accept', { add: addChild(parent, child) })), expected('child'))
  await close(body)
  await startBody()
  assert.deepEqual(await api('start', start), { status: 401, body: { error: 'key_replayed' } })
  assert.deepEqual(await api('me', request(child, 'me')), expected('child'))
  const snapshot = await api('recovery', request(child, 'recovery'))
  assert.deepEqual(snapshot, { status: 200, body: { ...expected('child').body, parent: parent.key } })
  assert.deepEqual(await api('recover', request(child, 'recover', { entry: entry.body.entry, parent: parent.key })), expected('parent'))
  assert.deepEqual(await api('me', request(parent, 'me')), { status: 401, body: { error: 'not_signed_in' } })
  assert.deepEqual(await api('accept', request(replacement, 'accept', { add: addChild(child, replacement) })), expected('child'))
})

test('lookalike public paths and the internal listener keep ordinary body authorization', async t => {
  const deviceRoles = () => assert.fail('request escaped its listener or namespace')
  const publicServer = createBellTeamServer({ ...options, deviceRoles })
  const internalServer = createBellTeamServer({ ...options, internal: true, deviceRoles })
  for (const [server, path] of [[publicServer, BASE + '-other/keys/me'], [internalServer, BASE + '/keys/me']]) {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => close(server))
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method: 'POST' })
    assert.equal(response.status, 401)
    assert.deepEqual(await response.json(), { error: 'UNAUTHORIZED' })
  }
})

test('SEC-174: bad signatures spend no budget and new keyhole rows are capped per day', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-device-roles-'))
  const server = createBellTeamServer({ ...options, deviceRoles: createDeviceRoleApi({ root, publicUrl: () => 'https://bellteam.example' }) })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => { await close(server); await rm(root, { recursive: true, force: true }) })
  const origin = `http://127.0.0.1:${server.address().port}`
  const peerOf = n => `10.${n >> 16 & 255}.${n >> 8 & 255}.${n & 255}`
  const api = async (name, device, value, peer) => {
    const request = signed(device, origin, `${BASE}/keys/${name}`, value)
    const response = await fetch(`${origin}${BASE}/keys/${name}`, { ...request, headers: { ...request.headers, 'x-bellteam-peer': peer } })
    return { status: response.status, body: await response.json() }
  }
  const parent = device()
  assert.equal((await api('start', parent, { role: 'parent' }, peerOf(1))).status, 200)
  // 200 requests whose signature fails (body differs from the signed one) leave the shared peer's budget untouched.
  const forged = device(), shared = peerOf(2)
  for (let i = 0; i < 200; i++) {
    const request = signed(forged, origin, `${BASE}/keys/me`, {})
    const response = await fetch(`${origin}${BASE}/keys/me`, { ...request, body: '{"x":1}', headers: { ...request.headers, 'x-bellteam-peer': shared } })
    assert.equal(response.status, 401)
    assert.deepEqual(await response.json(), { error: 'key_invalid' })
  }
  assert.equal((await api('me', parent, {}, shared)).status, 200)
  // signed requests still spend it: 119 more fit in the minute, the next is refused.
  for (let i = 0; i < 119; i++) assert.equal((await api('me', parent, {}, shared)).status, 200)
  assert.deepEqual(await api('me', parent, {}, shared), { status: 429, body: { error: 'rate_limited' } })
  // the cap: 999 more fresh keys fit (1,000 rows today including the first), the 1,001st is refused and not stored.
  for (let i = 0; i < 999; i++) assert.equal((await api('start', device(), { role: 'parent' }, peerOf(100 + i))).status, 200)
  const late = device()
  assert.deepEqual(await api('start', late, { role: 'parent' }, peerOf(5000)), { status: 429, body: { error: 'keyholes_full' } })
  assert.equal((await api('me', parent, {}, peerOf(5001))).status, 200)
  assert.deepEqual(await api('me', late, {}, peerOf(5002)), { status: 401, body: { error: 'not_signed_in' } })
})

test('keys/others: a parent removes the other keyholes and keeps its own; a child is refused', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-device-roles-'))
  const server = createBellTeamServer({ ...options, deviceRoles: createDeviceRoleApi({ root, publicUrl: () => 'https://bellteam.example' }) })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => { await close(server); await rm(root, { recursive: true, force: true }) })
  const origin = `http://127.0.0.1:${server.address().port}`
  const api = async (device, name, value) => {
    const response = await fetch(`${origin}${BASE}/keys/${name}`, signed(device, origin, `${BASE}/keys/${name}`, value))
    return { status: response.status, body: await response.json() }
  }
  const parent = device(), child = device(), other = device()
  const { body: { entry } } = await api(parent, 'start', { role: 'parent' })
  assert.equal((await api(child, 'accept', { add: addChild(parent, child) })).status, 200)
  assert.equal((await api(other, 'accept', { add: addChild(parent, other) })).status, 200)
  assert.deepEqual(await api(child, 'others', {}), { status: 403, body: { error: 'not_parent' } })
  assert.equal((await api(other, 'me', {})).status, 200)
  assert.deepEqual(await api(parent, 'others', {}), { status: 200, body: { removed: 2 } })
  assert.deepEqual(await api(parent, 'me', {}), { status: 200, body: { entry, role: 'parent' } })
  assert.equal((await api(child, 'me', {})).status, 401)
  assert.equal((await api(other, 'me', {})).status, 401)
})

test('F8: a private-LAN http origin is accepted from an IPv4-mapped LAN peer and a public peer is refused', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-device-roles-'))
  const server = createBellTeamServer({ ...options, deviceRoles: createDeviceRoleApi({ root, publicUrl: () => 'https://bellteam.example' }) })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => { await close(server); await rm(root, { recursive: true, force: true }) })
  const origin = `http://127.0.0.1:${server.address().port}`
  const status = async peer => {
    const request = signed(device(), origin, `${BASE}/keys/start`, { role: 'parent' })
    return (await fetch(`${origin}${BASE}/keys/start`, { ...request, headers: { ...request.headers, 'x-bellteam-peer': peer } })).status
  }
  for (const peer of ['192.168.1.5', '::ffff:192.168.1.5', '::ffff:10.0.0.2', '::ffff:172.16.3.4', '::ffff:169.254.1.1', 'fe80::1', 'fd00::1']) assert.equal(await status(peer), 200, peer)
  for (const peer of ['203.0.113.5', '::ffff:8.8.8.8']) assert.equal(await status(peer), 401, peer)
})
