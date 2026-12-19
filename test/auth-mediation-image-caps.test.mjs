import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { connect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import { relayAnswer, RELAY_MAX_FRAME_BYTES } from '../src/auth-mediation-relay.mjs'
import { createAuthMediationChildChannel, createAuthMediationParentChannel } from '../src/auth-mediation-ipc.mjs'
import { SHOW_IMAGE_BODY_BYTES } from '../src/mcp-show-image.mjs'
import { EVIDENCE_IMAGE_MAX } from '../src/member-docs.mjs'
import { createAuthMediationDispatcher } from '../src/auth-mediation-dispatcher.mjs'
import { createAuthMediationCallerSockets } from '../src/auth-mediation-caller-sockets.mjs'
import { createAuthCore } from '../src/auth-mediation/core.mjs'
import { createItemCache } from '../src/auth-mediation/items.mjs'
import { emptyPolicy } from '../src/auth-mediation/policy.mjs'
import { AUTH_LINE_MAX, AUTH_REPLY_MAX, HTTP_REQUEST_B64_MAX, HTTP_REQUEST_BODY_MAX, HTTP_RESPONSE_B64_MAX, HTTP_RESPONSE_BODY_MAX, validateAuthMediationRequest, validateAuthMediationResult } from '../src/auth-mediation-protocol.mjs'

// The http op carries show_image (10 MiB per image, 20 MiB per call) in and read_evidence_image (10 MiB) out, base64 at each hop (README F14).
const MiB = 1 << 20, RELAY = new URL('../scripts/auth-mediation/relay.py', import.meta.url).pathname
const image = bytes => Buffer.alloc(bytes, 7).toString('base64') // a "bytes"-long image as base64 text
const exchange = (path, text) => new Promise((resolve, reject) => { const c = connect(path), parts = []; c.on('error', reject); c.on('data', d => parts.push(d)); c.on('end', () => resolve(Buffer.concat(parts).toString())); c.on('connect', () => c.write(text)) })

test('caps: derived from the contract, relay.py uses the same numbers', () => {
  assert.equal(HTTP_REQUEST_BODY_MAX, SHOW_IMAGE_BODY_BYTES); assert.equal(HTTP_RESPONSE_BODY_MAX, Math.ceil(EVIDENCE_IMAGE_MAX / 3) * 4 + MiB) // the owners' numbers; this module declares its own
  assert.equal(AUTH_LINE_MAX, RELAY_MAX_FRAME_BYTES) // the body-side relay frame derives the same way from SHOW_IMAGE_BODY_BYTES
  assert.ok(HTTP_REQUEST_BODY_MAX >= 27 * MiB && HTTP_RESPONSE_BODY_MAX >= 14 * MiB && AUTH_LINE_MAX >= 36 * MiB)
  const py = spawnSync('python3', ['-I', '-c', 'import importlib.util as u,sys; s=u.spec_from_file_location("r", sys.argv[1]); m=u.module_from_spec(s); s.loader.exec_module(m); print(m.MAX_REQUEST, m.MAX_REPLY)', RELAY], { encoding: 'utf8' })
  assert.equal(py.stdout.trim(), AUTH_LINE_MAX + ' ' + AUTH_REPLY_MAX)
})

const upstream = JSON.stringify({ images: [{ data: image(10 * MiB) }, { data: image(10 * MiB) }] }), answer = JSON.stringify({ data: image(10 * MiB) })
function httpCore() { // the real http op over a fake upstream that records the body size it got
  const policy = { ...emptyPolicy(), vault: 'v', units: { '/u': { grants: [{ command: 'http bt' }] } } }, seen = []
  const fetchImpl = async (url, options) => { seen.push(options.body.length); return new Response(answer, { status: 200 }) }
  const items = createItemCache({ runOp: async () => JSON.stringify({ fields: [{ label: 'http_base', value: 'https://api.example.com' }, { label: 'http_auth', value: 'none' }, { label: 'http_methods', value: 'POST' }] }) })
  return { core: createAuthCore({ store: { read: async () => structuredClone(policy) }, items, audit: () => {}, roots: () => ({}), fetchImpl }), seen }
}

test('http op: a call of 20 MiB of images goes in and a 10 MiB image comes back whole, through the protocol checks', async () => {
  const { core, seen } = httpCore()
  const params = { name: 'bt', method: 'POST', path: '/show', via: 'caller-socket', unit: '/u', body: Buffer.from(upstream).toString('base64') }
  assert.ok(Buffer.byteLength(upstream) <= HTTP_REQUEST_BODY_MAX)
  assert.doesNotThrow(() => validateAuthMediationRequest('http', params, { generation: 'g1' }))
  const r = await core.http(params)
  assert.equal(r.outcome, 'granted'); assert.equal(r.truncated, false); assert.equal(seen[0], Buffer.byteLength(upstream))
  assert.equal(Buffer.from(r.body, 'base64').toString(), answer)
  assert.doesNotThrow(() => validateAuthMediationResult('http', r))
})

test('child IPC: the same call and answer cross the real parent and child channels (payloadLimit) into the real dispatcher and http op', async () => {
  const [parentEnd, childEnd] = [new EventEmitter(), new EventEmitter()]
  for (const [local, peer] of [[parentEnd, childEnd], [childEnd, parentEnd]]) { local.connected = true; local.send = (frame, callback) => queueMicrotask(() => { peer.emit('message', frame); callback() }); local.disconnect = () => { local.connected = false; local.emit('disconnect') } }
  const { core, seen } = httpCore(), generation = 'builtin:caps-test'
  const child = createAuthMediationChildChannel({ dispatcher: createAuthMediationDispatcher({ core }), event: childEnd, versionId: null })
  const parent = createAuthMediationParentChannel(parentEnd, { generation, onEffect: async () => null })
  await parent.control('initialize', { generation, mode: 'bootstrap' }); await parent.ready; await parent.control('resume', {})
  const r = await parent.request('http', { name: 'bt', method: 'POST', path: '/show', via: 'caller-socket', unit: '/u', body: Buffer.from(upstream).toString('base64') })
  assert.equal(r.outcome, 'granted'); assert.equal(seen[0], Buffer.byteLength(upstream)); assert.equal(Buffer.from(r.body, 'base64').toString(), answer)
  await parent.control('quiesce', {}); await parent.control('exit', {}); child.close()
})

test('caller socket: a ~36 MiB line is read within LINE_MS (no per-chunk re-join) and a ~19 MiB reply comes back', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'caps-')); t.after(() => rm(dir, { recursive: true, force: true }))
  const physicalRoot = join(dir, 'protected'); await mkdir(join(physicalRoot, 'books'), { recursive: true, mode: 0o750 })
  let got = 0
  const facade = { http: async p => { got = p.body.length; return { outcome: 'granted', status: 200, body: 'A'.repeat(HTTP_RESPONSE_B64_MAX) } } }
  const hosted = createAuthMediationCallerSockets({ facade, root: join(dir, 'logical'), physicalRoot, names: ['books'], streamDir: join(dir, '.streams') })
  await hosted.start(); t.after(() => hosted.close())
  const started = Date.now()
  const reply = await exchange(join(physicalRoot, 'books', 'books.sock'), JSON.stringify({ op: 'http', name: 'x', method: 'POST', path: '/', body: 'A'.repeat(36 * MiB) }) + '\n')
  assert.ok(Date.now() - started < 8000, 'elapsed ' + (Date.now() - started)) // LINE_MS is 10 s; it is not raised
  assert.equal(got, 36 * MiB); assert.equal(JSON.parse(reply).body.length, HTTP_RESPONSE_B64_MAX)
})

test('relay.py -> http op: a 20 MiB-image call and a 10 MiB image answer round-trip through the real relay and the real op', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'caps-')), bodyPath = join(dir, 'body.sock'); t.after(() => rm(dir, { recursive: true, force: true }))
  const { core, seen } = httpCore()
  const body = createServer(c => { const parts = []; c.on('data', d => { parts.push(d); if (d.includes(10)) void relayAnswer(JSON.parse(Buffer.concat(parts)), core).then(reply => c.end(JSON.stringify(reply) + '\n')) }) })
  await new Promise(r => body.listen(bodyPath, r))
  const relay = spawn(RELAY, [], { env: { ...process.env, AUTH_RELAY_DIR: join(dir, 'share'), AUTH_RELAY_BODY: bodyPath, AUTH_RELAY_SEAT_UID: String(process.getuid()) } })
  t.after(() => { relay.kill('SIGTERM'); body.close() })
  await new Promise(resolve => relay.stdout.once('data', resolve))
  const started = Date.now()
  const reply = await exchange(join(dir, 'share', 'host.sock'), JSON.stringify({ op: 'http', method: 'POST', body: Buffer.from(upstream).toString('base64'), unit: '/u', cwd: '/u', name: 'bt', path: '/show' }) + '\n')
  assert.ok(Date.now() - started < 8000, 'elapsed ' + (Date.now() - started))
  const r = JSON.parse(reply); assert.equal(r.outcome, 'granted'); assert.equal(seen[0], Buffer.byteLength(upstream)); assert.equal(Buffer.from(r.body, 'base64').toString(), answer)
})
