import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { readLabEnrollment } from '../src/auth-mediation/policy.mjs'
import { createAuthMediationService } from '../src/auth-mediation/service.mjs'

const dir = await mkdtemp(join(tmpdir(), 'lab-issuer-'))
test.after(() => rm(dir, { recursive: true, force: true }))
const keygen = name => { assert.equal(spawnSync('ssh-keygen', ['-q', '-N', '', '-t', 'ed25519', '-f', join(dir, name)]).status, 0); return readFile(join(dir, name), 'utf8') }
const LAB = { botId: 'bot-12345678', item: 'sshkey rabbit-acp-lab' }, MEMBER = '/lab/member', CALLER = '/lab/caller'

test('lab enrollment: no file is the ordinary image; a file that is not exactly the approved shape refuses to start', async () => {
  const path = join(dir, 'enrollment'), me = process.getuid()
  assert.equal(await readLabEnrollment(join(dir, 'missing'), me), undefined)
  await writeFile(path, JSON.stringify(LAB), { mode: 0o644 })
  assert.deepEqual(await readLabEnrollment(path, me), LAB)
  await assert.rejects(readLabEnrollment(path, me + 1), /AUTH_LAB_ENROLLMENT_INVALID/) // not root-owned
  await chmod(path, 0o666); await assert.rejects(readLabEnrollment(path, me), /AUTH_LAB_ENROLLMENT_INVALID/)
  for (const bad of [{ ...LAB, vault: 'v' }, { botId: 'bot-a5022c62x', item: LAB.item }, { botId: LAB.botId, item: 'gh' }, { botId: LAB.botId, item: 'sshkey a/b' }]) {
    await writeFile(path, JSON.stringify(bad), { mode: 0o644 }); await chmod(path, 0o644)
    await assert.rejects(readLabEnrollment(path, me), /AUTH_LAB_ENROLLMENT_INVALID/)
  }
})

test('lab: the approved member is the only admin, one key item is served from the custody slot, revoke and token.clear end it', async () => {
  const key = await keygen('k'), secret = []
  const roots = { [LAB.botId]: MEMBER, 'bot-a5022c62': '/seat/sakura', 'bot-87654321': CALLER }
  const effect = async (method, input) => {
    if (method === 'members.roots') return { roots }
    if (method === 'secret.put') { secret[0] = input.value; return { stored: true } }
    if (method === 'secret.erase') { secret.length = 0; return { erased: true } }
    if (method === 'secret.get') return secret.length ? { value: secret[0] } : { unavailable: true }
    assert.fail(method)
  }
  const service = createAuthMediationService({ policyPath: join(dir, 'policy'), auditPath: join(dir, 'audit'), firstAdmins: ['bot-a5022c62', 'bot-24c81542'], lab: LAB, appendLine: async () => {} })
  const admin = (cwd, verb, args = {}) => service.admin({ cwd, verb, args }, effect)
  assert.equal((await admin(MEMBER, 'show')).outcome, 'ok')
  assert.deepEqual((await admin(MEMBER, 'show')).policy.admins, [LAB.botId])
  assert.equal((await admin('/seat/sakura', 'show')).outcome, 'denied') // the production first admin has no power in a lab
  assert.equal((await admin(CALLER, 'token.set', { value: 'x' })).outcome, 'denied')
  assert.equal((await admin(MEMBER, 'token.set', { value: key })).outcome, 'ok')
  const ask = (name, action = 'ssh-identity') => service.keyuse({ action, name, via: 'container-socket', cwd: CALLER }, effect)
  assert.equal((await ask('rabbit-acp-lab')).outcome, 'denied') // no grant yet
  assert.equal((await admin(MEMBER, 'grant', { bot: 'bot-87654321', command: 'sshkey rabbit-acp-lab sign', cwd: CALLER })).outcome, 'ok')
  const id = await ask('rabbit-acp-lab'); assert.equal(id.outcome, 'granted'); assert.match(id.data, /^[A-Za-z0-9+/]+=*$/u)
  // one-key boundary: even a granted second item cannot be read, and no 1Password path exists
  assert.equal((await admin(MEMBER, 'grant', { bot: 'bot-87654321', command: 'sshkey other sign', cwd: CALLER })).outcome, 'ok')
  assert.notEqual((await ask('other')).outcome, 'granted')
  const shown = JSON.stringify((await admin(MEMBER, 'show')).policy); assert.ok(!shown.includes('PRIVATE KEY'))
  // revoke readback
  assert.equal((await admin(MEMBER, 'revoke', { bot: 'bot-87654321', command: 'sshkey rabbit-acp-lab sign', cwd: CALLER })).outcome, 'ok')
  assert.equal((await ask('rabbit-acp-lab')).outcome, 'denied')
  assert.ok(!JSON.stringify((await admin(MEMBER, 'show')).policy.bots).includes('rabbit-acp-lab'))
  assert.equal((await admin(MEMBER, 'grant', { bot: 'bot-87654321', command: 'sshkey rabbit-acp-lab sign', cwd: CALLER })).outcome, 'ok')
  assert.equal((await admin(MEMBER, 'token.clear')).outcome, 'ok')
  assert.notEqual((await ask('rabbit-acp-lab')).outcome, 'granted') // the key is gone with the slot
})

test('outside a lab the ordinary route is unchanged: production first admins, no lab provider', async () => {
  const service = createAuthMediationService({ policyPath: join(dir, 'policy2'), auditPath: join(dir, 'audit2'), firstAdmins: ['bot-a5022c62'], appendLine: async () => {}, runOp: async () => { throw new Error('op') } })
  const effect = async method => method === 'members.roots' ? { roots: { 'bot-a5022c62': '/seat/sakura', [LAB.botId]: MEMBER } } : assert.fail(method)
  assert.equal((await service.admin({ cwd: '/seat/sakura', verb: 'show', args: {} }, effect)).outcome, 'ok')
  assert.equal((await service.admin({ cwd: MEMBER, verb: 'show', args: {} }, effect)).outcome, 'denied')
})
