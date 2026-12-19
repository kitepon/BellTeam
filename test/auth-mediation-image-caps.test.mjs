import assert from 'node:assert/strict'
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
import { AUTH_LINE_MAX, AUTH_REPLY_MAX, HTTP_REQUEST_B64_MAX, HTTP_REQUEST_BODY_MAX, HTTP_RESPONSE_B64_MAX, HTTP_RESPONSE_BODY_MAX, validateAuthMediationRequest, validateAuthMediationResult } from '../src/auth-mediation-protocol.mjs'

// The http op carries show_image (10 MiB per image, 20 MiB per call) in and read_evidence_image (10 MiB) out, base64 at each hop (README F14).
const MiB = 1 << 20, RELAY = new URL('../scripts/auth-mediation/relay.py', import.meta.url).pathname
const image = bytes => Buffer.alloc(bytes, 7).toString('base64') // a "bytes"-long image as base64 text
const exchange = (path, text) => new Promise((resolve, reject) => { const c = connect(path), parts = []; c.on('error', reject); c.on('data', d => parts.push(d)); c.on('end', () => resolve(Buffer.concat(parts).toString())); c.on('connect', () => c.write(text)) })

test('caps: derived from the contract, relay.py uses the same numbers', () => {
  assert.ok(HTTP_REQUEST_BODY_MAX >= 27 * MiB && HTTP_RESPONSE_BODY_MAX >= 14 * MiB && AUTH_LINE_MAX >= 36 * MiB)
  const py = spawnSync('python3', ['-I', '-c', 'import importlib.util as u,sys; s=u.spec_from_file_location("r", sys.argv[1]); m=u.module_from_spec(s); s.loader.exec_module(m); print(m.MAX_REQUEST, m.MAX_REPLY)', RELAY], { encoding: 'utf8' })
  assert.equal(py.stdout.trim(), AUTH_LINE_MAX + ' ' + AUTH_REPLY_MAX)
})

test('http op: a call of 20 MiB of images goes in and a 10 MiB image comes back whole, through the protocol checks', async () => {
  const policy = { ...emptyPolicy(), vault: 'v', units: { '/u': { grants: [{ command: 'http bt' }] } } }, seen = []
  const upstream = JSON.stringify({ images: [{ data: image(10 * MiB) }, { data: image(10 * MiB) }] }), answer = JSON.stringify({ data: image(10 * MiB) })
  const fetchImpl = async (url, options) => { seen.push(options.body.length); return new Response(answer, { status: 200 }) }
  const items = createItemCache({ runOp: async () => JSON.stringify({ fields: [{ label: 'http_base', value: 'https://api.example.com' }, { label: 'http_auth', value: 'none' }, { label: 'http_methods', value: 'POST' }] }) })
  const core = createAuthCore({ store: { read: async () => structuredClone(policy) }, items, audit: () => {}, roots: () => ({}), fetchImpl })
  const params = { name: 'bt', method: 'POST', path: '/show', via: 'caller-socket', unit: '/u', body: Buffer.from(upstream).toString('base64') }
  assert.ok(Buffer.byteLength(upstream) <= HTTP_REQUEST_BODY_MAX)
  assert.doesNotThrow(() => validateAuthMediationRequest('http', params, { generation: 'g1' }))
  const r = await core.http(params)
  assert.equal(r.outcome, 'granted'); assert.equal(r.truncated, false); assert.equal(seen[0], Buffer.byteLength(upstream))
  assert.equal(Buffer.from(r.body, 'base64').toString(), answer)
  assert.doesNotThrow(() => validateAuthMediationResult('http', r))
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

test('relay.py: the same ~36 MiB line goes through to the body and the ~19 MiB reply comes back unchanged', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'caps-')), bodyPath = join(dir, 'body.sock'); t.after(() => rm(dir, { recursive: true, force: true }))
  let got = 0
  const body = createServer(c => { const parts = []; c.on('data', d => { parts.push(d); if (d.includes(10)) { got = JSON.parse(Buffer.concat(parts)).request.body.length; c.end(JSON.stringify({ outcome: 'granted', status: 200, body: 'A'.repeat(HTTP_RESPONSE_B64_MAX) }) + '\n') } }) })
  await new Promise(r => body.listen(bodyPath, r))
  const relay = spawn(RELAY, [], { env: { ...process.env, AUTH_RELAY_DIR: join(dir, 'share'), AUTH_RELAY_BODY: bodyPath, AUTH_RELAY_SEAT_UID: String(process.getuid()) } })
  t.after(() => { relay.kill('SIGTERM'); body.close() })
  await new Promise(resolve => relay.stdout.once('data', resolve))
  const started = Date.now()
  const reply = await exchange(join(dir, 'share', 'host.sock'), JSON.stringify({ op: 'http', name: 'x', method: 'POST', path: '/', body: 'A'.repeat(36 * MiB), unit: '/u', cwd: '/u' }) + '\n')
  assert.ok(Date.now() - started < 8000, 'elapsed ' + (Date.now() - started))
  assert.equal(got, 36 * MiB); assert.equal(JSON.parse(reply).body.length, HTTP_RESPONSE_B64_MAX)
})
