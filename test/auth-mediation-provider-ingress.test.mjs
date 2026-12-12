import assert from 'node:assert/strict'
import { generateKeyPairSync, createPrivateKey } from 'node:crypto'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createAuthMediationService } from '../src/auth-mediation/service.mjs'
import { createProviderClient } from '../src/auth-mediation/direct-entry.mjs'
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

test('provider ingress through the service: open stays pending, frames travel as effects, data frames go in, the seat gets one status', async () => {
  const t = await boot(), seat = t.service['direct-entry']({ device: 'mac-1', account: 'qa-main', field: 'password', botId: 'bot-a', via: 'mcp' }, t.effect)
  await tick()
  let closed = null; const open = t.service['provider-open']({ handle: 7 }, t.effect).then(v => { closed = v }); await tick()
  assert.equal(t.frames.length, 1); assert.equal(closed, null) // the hello left; the call is still open
  const client = createProviderClient({ device: 'mac-1', deviceKey: device.privateKey, serverPublicKey: t.server, services: [{ type: 'url', identifier: 'https://example.test/' }] })
  const send = async bytes => (await t.service['provider-data']({ handle: 7, bytes: bytes.toString('base64') }, t.effect)).accepted
  assert.equal(await send(client.hello(t.frames.shift())), true); await tick()
  const listed = client.open(t.frames.shift()); assert.equal(listed.label, 'QA account')
  assert.equal(await send(client.seal({ t: 'select', challenge: listed.challenge })), true); await tick()
  assert.equal(client.open(t.frames.shift()).password, SECRET)
  assert.deepEqual(await seat, { status: 'indeterminate' })
  await open; assert.deepEqual(closed, { closed: true }) // F26 closed the session: provider-open ends
  assert.deepEqual(await t.service['provider-data']({ handle: 7, bytes: 'AAAA' }, t.effect), { accepted: false })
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
