import assert from 'node:assert/strict'
import { generateKeyPairSync, createPrivateKey } from 'node:crypto'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createAuthMediationService } from '../src/auth-mediation/service.mjs'
import { createProviderClient } from '../src/auth-mediation/direct-entry.mjs'
import { createProviderIngress } from '../src/auth-mediation-provider-ingress.mjs'
import { EventEmitter } from 'node:events'
import { authMediationRootTimeout } from '../src/auth-mediation-ipc.mjs'
import { validateAuthMediationEffect, validateAuthMediationRequest, validateAuthMediationResult } from '../src/auth-mediation-protocol.mjs'

const CWD = '/srv/bellteam/bots/bot-a', KEY = 'mac-1 qa-main password', SECRET = 'synthetic-pw-not-real', device = generateKeyPairSync('ed25519')
const ctx = { generation: 'g1' }

async function boot() {
  const dir = await mkdtemp(join(tmpdir(), 'f26-')), policyPath = join(dir, 'policy.json'), frames = []
  await writeFile(policyPath, JSON.stringify({ version: 2, vault: 'v', cache_seconds: 0, admins: [], bots: { 'bot-a': { grants: [{ command: 'direct-entry ' + KEY }] } }, units: {}, stopped: [],
    direct_entries: { [KEY]: { origin: 'https://example.test', user: 'qa@example.test', label: 'QA account', device_key: device.publicKey.export({ type: 'spki', format: 'pem' }) } } }))
  const service = createAuthMediationService({ policyPath, auditPath: join(dir, 'audit.jsonl'), opExe: '/none', runOp: async () => JSON.stringify({ fields: [{ label: 'entry_secret', value: SECRET }] }), runHost: null })
  const effect = async (method, params) => method === 'members.roots' ? { roots: { 'bot-a': CWD } } : method === 'provider.frame' ? (frames.push(Buffer.from(params.bytes, 'base64')), { accepted: true }) : Promise.reject(new Error('x'))
  const server = createPrivateKey(await readFile(join(dir, 'direct-entry-server.pem')))
  return { service, effect, frames, server, serverPublicKey: server }
}
const tick = () => new Promise(r => setTimeout(r, 30))
// Frames are sent asynchronously: wait for the frame itself, not for a fixed delay (a loaded runner outlasts it).
const frame = async queue => {
  for (let i = 0; i < 1000 && !queue.length; i++) await new Promise(r => setTimeout(r, 10))
  assert.ok(queue.length, 'no frame within 10 s')
  return queue.shift()
}

test('provider ingress through the service: open stays pending, frames travel as effects, data frames go in, the seat gets one status', async () => {
  const t = await boot(), seat = t.service['direct-entry']({ device: 'mac-1', account: 'qa-main', field: 'password', botId: 'bot-a', via: 'mcp' }, t.effect)
  await tick()
  let closed = null; const open = t.service['provider-open']({ handle: 7 }, t.effect).then(v => { closed = v }); await tick()
  const hello = await frame(t.frames); assert.equal(t.frames.length, 0); assert.equal(closed, null) // the hello left; the call is still open
  const client = createProviderClient({ device: 'mac-1', deviceKey: device.privateKey, serverPublicKey: t.server, services: [{ type: 'url', identifier: 'https://example.test/' }] })
  const send = async bytes => (await t.service['provider-data']({ handle: 7, bytes: bytes.toString('base64') }, t.effect)).accepted
  assert.equal(await send(client.hello(hello)), true); await tick()
  const listed = client.open(await frame(t.frames)); assert.equal(listed.label, 'QA account')
  assert.equal(await send(client.seal({ t: 'select', challenge: listed.challenge })), true); await tick()
  assert.equal(client.open(await frame(t.frames)).password, SECRET)
  assert.deepEqual(await seat, { status: 'indeterminate' })
  await open; assert.deepEqual(closed, { closed: true }) // F26 closed the session: provider-open ends
  assert.deepEqual(await t.service['provider-data']({ handle: 7, bytes: 'AAAA' }, t.effect), { accepted: false })
})

test('SEC-277: eight idle unauthenticated connections on the real ingress do not keep the registered client out', async () => {
  const t = await boot(), sockets = []
  const socket = () => Object.assign(new EventEmitter(), { sent: [], closed: false, send(b) { this.sent.push(b) }, close() { if (this.closed) return; this.closed = true; this.emit('close') } })
  // The parent facade over the service; a child frame goes back out through the ingress, as in the Body.
  let ingress
  const effect = async (method, params) => method === 'provider.frame' ? ingress.frame(params) : t.effect(method, params)
  ingress = createProviderIngress({ facade: () => ({ providerOpen: p => t.service['provider-open'](p, effect), providerData: p => t.service['provider-data'](p, effect), providerClose: p => t.service['provider-close'](p, effect) }) })
  const seat = t.service['direct-entry']({ device: 'mac-1', account: 'qa-main', field: 'password', botId: 'bot-a', via: 'mcp' }, t.effect)
  await tick()
  for (let i = 0; i < 8; i++) { sockets.push(socket()); ingress.accept(sockets.at(-1)); await tick() }
  assert.deepEqual(sockets.map(s => s.closed), [true, true, false, false, false, false, false, false])
  const real = socket(); ingress.accept(real); await tick()
  assert.equal(real.closed, false)
  const client = createProviderClient({ device: 'mac-1', deviceKey: device.privateKey, serverPublicKey: t.server, services: [{ type: 'url', identifier: 'https://example.test/' }] })
  real.emit('message', client.hello(await frame(real.sent))); await tick()
  const listed = client.open(await frame(real.sent))
  for (let i = 0; i < 8; i++) { sockets.push(socket()); ingress.accept(sockets.at(-1)); await tick() }
  assert.equal(real.closed, false) // bound: never evicted
  real.emit('message', client.seal({ t: 'select', challenge: listed.challenge })); await tick()
  assert.equal(client.open(await frame(real.sent)).password, SECRET)
  assert.deepEqual(await seat, { status: 'indeterminate' })
  t.service.closeProviders()
})

test('a handle opened twice or closed by the parent, and quiesce, end the session without a leak', async () => {
  const t = await boot(); let done = 0
  const a = t.service['provider-open']({ handle: 1 }, t.effect).then(() => done++); await tick()
  await assert.rejects(t.service['provider-open']({ handle: 1 }, t.effect))
  assert.deepEqual(await t.service['provider-close']({ handle: 1 }, t.effect), { closed: true }); await a; assert.equal(done, 1)
  const b = t.service['provider-open']({ handle: 2 }, t.effect).then(() => done++); await tick(); t.service.closeProviders(); await b; assert.equal(done, 2)
  assert.deepEqual(await t.service['provider-close']({ handle: 9 }, t.effect), { closed: true }) // unknown handle: nothing to close
})

test('the wire: handles are local integers, frames base64 within 64 KiB, results and the frame effect are exact, direct-entry and provider-open outlive the 60 s default', () => {
  validateAuthMediationRequest('provider-open', { handle: 3 }, ctx); validateAuthMediationRequest('provider-data', { handle: 3, bytes: 'AAAA' }, ctx); validateAuthMediationRequest('provider-close', { handle: 3 }, ctx)
  for (const [m, p] of [['provider-open', { handle: 0 }], ['provider-open', { handle: '3' }], ['provider-open', { handle: 1, x: 1 }], ['provider-data', { handle: 1, bytes: '!!' }], ['provider-data', { handle: 1, bytes: 'A'.repeat(90000) }], ['provider-data', { handle: 1 }]])
    assert.throws(() => validateAuthMediationRequest(m, p, ctx), JSON.stringify([m, p]))
  validateAuthMediationEffect('provider.frame', { handle: 3, bytes: 'AAAA' }); assert.throws(() => validateAuthMediationEffect('provider.frame', { handle: 3, bytes: 'AAAA', extra: 1 }))
  validateAuthMediationResult('provider-open', { closed: true }); validateAuthMediationResult('provider-data', { accepted: false })
  assert.throws(() => validateAuthMediationResult('provider-open', { closed: false }))
  assert.ok(authMediationRootTimeout('direct-entry', {}) > 120000 && authMediationRootTimeout('provider-open', {}) > 150000 && authMediationRootTimeout('status', {}) === 60000)
})
