import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { spawn, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { connect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createAuthMediationCallerSockets } from '../src/auth-mediation-caller-sockets.mjs'
import { createAuthCore } from '../src/auth-mediation/core.mjs'
import { createItemCache } from '../src/auth-mediation/items.mjs'
import { emptyPolicy } from '../src/auth-mediation/policy.mjs'
import { relayAnswer } from '../src/auth-mediation-relay.mjs'
import { createAuthMediationChildChannel, createAuthMediationParentChannel } from '../src/auth-mediation-ipc.mjs'
import { createAuthMediationDispatcher } from '../src/auth-mediation-dispatcher.mjs'
import { MESSAGE_MAX_BYTES } from '../src/message-assets.mjs'
import { HTTP_ANSWER_SECONDS, HTTP_BODY_CEILING, HTTP_LINE_CEILING, validateAuthMediationRequest, validateAuthMediationResult } from '../src/auth-mediation-protocol.mjs'

// The http op carries full-size tool images (no count, per-call or per-image cap of its own): the only limit is one in-memory ceiling per read (OOM protection, Owner-ruled image ceiling).
const MiB = 1 << 20, RELAY = new URL('../scripts/auth-mediation/relay.py', import.meta.url).pathname
const image = bytes => Buffer.alloc(bytes, 7).toString('base64')
const exchange = (path, text) => new Promise((resolve, reject) => { const c = connect(path), parts = []; c.on('error', reject); c.on('data', d => parts.push(d)); c.on('end', () => resolve(Buffer.concat(parts).toString())); c.on('connect', () => c.write(text)) })
// three 15 MiB "PNGs" in one call, and one 15 MiB PNG back
const upstream = JSON.stringify({ images: [1, 2, 3].map(() => ({ data: image(15 * MiB) })) }), answer = JSON.stringify({ data: image(15 * MiB) })
function httpCore() {
  const policy = { ...emptyPolicy(), vault: 'v', units: { '/u': { grants: [{ command: 'http bt' }] } } }, seen = []
  const fetchImpl = async (url, options) => { seen.push(options.body.length); return new Response(answer, { status: 200 }) }
  const items = createItemCache({ runOp: async () => JSON.stringify({ fields: [{ label: 'http_base', value: 'https://api.example.com' }, { label: 'http_auth', value: 'none' }, { label: 'http_methods', value: 'POST' }] }) })
  return { core: createAuthCore({ store: { read: async () => structuredClone(policy) }, items, audit: () => {}, roots: () => ({}), fetchImpl }), seen }
}
const params = () => ({ name: 'bt', method: 'POST', path: '/show', via: 'caller-socket', unit: '/u', body: Buffer.from(upstream).toString('base64') })

test('the one ceiling is the Owner-ruled message ceiling, and relay.py holds the same number', () => {
  assert.equal(HTTP_BODY_CEILING, MESSAGE_MAX_BYTES) // this module writes the number itself (it ships alone); the owner's number is pinned here
  const py = spawnSync('python3', ['-I', '-c', 'import importlib.util as u,sys; s=u.spec_from_file_location("r", sys.argv[1]); m=u.module_from_spec(s); s.loader.exec_module(m); print(m.MAX_REQUEST, m.MAX_REPLY, m.HTTP_ANSWER_SECONDS)', RELAY], { encoding: 'utf8' })
  assert.equal(py.stdout.trim(), HTTP_LINE_CEILING + ' ' + HTTP_LINE_CEILING + ' ' + HTTP_ANSWER_SECONDS)
})

test('http op: a call of three 15 MiB images goes in and a 15 MiB image comes back whole, through the protocol checks', async () => {
  const { core, seen } = httpCore(), p = params()
  assert.doesNotThrow(() => validateAuthMediationRequest('http', p, { generation: 'g1' }))
  const r = await core.http(p)
  assert.equal(r.outcome, 'granted'); assert.equal(r.truncated, false); assert.equal(seen[0], Buffer.byteLength(upstream)); assert.equal(Buffer.from(r.body, 'base64').toString(), answer)
  assert.doesNotThrow(() => validateAuthMediationResult('http', r))
})

test('child IPC: the same call and answer cross the real parent and child channels into the real dispatcher and http op', async () => {
  const [parentEnd, childEnd] = [new EventEmitter(), new EventEmitter()]
  for (const [local, peer] of [[parentEnd, childEnd], [childEnd, parentEnd]]) { local.connected = true; local.send = (frame, callback) => queueMicrotask(() => { peer.emit('message', frame); callback() }); local.disconnect = () => { local.connected = false; local.emit('disconnect') } }
  const { core, seen } = httpCore(), generation = 'builtin:caps-test'
  const child = createAuthMediationChildChannel({ dispatcher: createAuthMediationDispatcher({ core }), event: childEnd, versionId: null })
  const parent = createAuthMediationParentChannel(parentEnd, { generation, onEffect: async () => null })
  await parent.control('initialize', { generation, mode: 'bootstrap' }); await parent.ready; await parent.control('resume', {})
  const r = await parent.request('http', params())
  assert.equal(r.outcome, 'granted'); assert.equal(seen[0], Buffer.byteLength(upstream)); assert.equal(Buffer.from(r.body, 'base64').toString(), answer)
  await parent.control('quiesce', {}); await parent.control('exit', {}); child.close()
})

test('caller socket: a 60 MiB line and a 20 MiB reply pass; a line over the ceiling is refused for that request alone and the socket keeps serving', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'caps-')); t.after(() => rm(dir, { recursive: true, force: true }))
  const physicalRoot = join(dir, 'protected'); await mkdir(join(physicalRoot, 'books'), { recursive: true, mode: 0o750 })
  let got = 0
  const facade = { http: async p => { got = p.body.length; return { outcome: 'granted', status: 200, body: 'A'.repeat(20 * MiB) } } }
  const hosted = createAuthMediationCallerSockets({ facade, root: join(dir, 'logical'), physicalRoot, names: ['books'], streamDir: join(dir, '.streams') })
  await hosted.start(); t.after(() => hosted.close())
  const sock = join(physicalRoot, 'books', 'books.sock'), line = n => JSON.stringify({ op: 'http', name: 'x', method: 'POST', path: '/', body: 'A'.repeat(n) }) + '\n'
  const reply = await exchange(sock, line(60 * MiB))
  assert.equal(got, 60 * MiB); assert.equal(JSON.parse(reply).body.length, 20 * MiB)
  assert.deepEqual(JSON.parse(await exchange(sock, line(HTTP_LINE_CEILING + 1))), { outcome: 'error', error: 'The request is too large.' })
  assert.equal(JSON.parse(await exchange(sock, line(1))).outcome, 'granted')
})

test('relay.py -> http op: three 15 MiB images in and a 15 MiB image out round-trip through the real relay and the real op; a line over the ceiling is refused alone', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'caps-')), bodyPath = join(dir, 'body.sock'); t.after(() => rm(dir, { recursive: true, force: true }))
  const { core, seen } = httpCore()
  const body = createServer(c => { const parts = []; c.on('data', d => { parts.push(d); if (d.includes(10)) void relayAnswer(JSON.parse(Buffer.concat(parts)), core).then(reply => c.end(JSON.stringify(reply) + '\n')) }) })
  await new Promise(r => body.listen(bodyPath, r))
  const relay = spawn(RELAY, [], { env: { ...process.env, AUTH_RELAY_DIR: join(dir, 'share'), AUTH_RELAY_BODY: bodyPath, AUTH_RELAY_SEAT_UID: String(process.getuid()) } })
  t.after(() => { relay.kill('SIGTERM'); body.close() })
  await new Promise(resolve => relay.stdout.once('data', resolve))
  const sock = join(dir, 'share', 'host.sock')
  const reply = await exchange(sock, JSON.stringify({ op: 'http', method: 'POST', body: Buffer.from(upstream).toString('base64'), unit: '/u', cwd: '/u', name: 'bt', path: '/show' }) + '\n')
  const r = JSON.parse(reply); assert.equal(r.outcome, 'granted'); assert.equal(seen[0], Buffer.byteLength(upstream)); assert.equal(Buffer.from(r.body, 'base64').toString(), answer)
  assert.deepEqual(JSON.parse(await exchange(sock, 'x'.repeat(HTTP_LINE_CEILING + 1) + '\n')), { outcome: 'error', error: 'The request is too large.' })
  assert.equal(JSON.parse(await exchange(sock, JSON.stringify({ op: 'http', method: 'POST', body: 'AA==', unit: '/u', cwd: '/u', name: 'bt', path: '/show' }) + '\n')).outcome, 'granted')
})
