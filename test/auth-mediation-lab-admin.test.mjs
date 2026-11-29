import assert from 'node:assert/strict'
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createLabAuthOperator } from '../src/auth-mediation-lab-operator.mjs'
import { createAuthMediationService } from '../src/auth-mediation/service.mjs'
import { readLabAuthEnrollment, createPolicyStore } from '../src/auth-mediation/policy.mjs'

const labEnrollment = { botId: 'bot-12345678', vault: 'disposable-vault' }

test('signed lab marker distinguishes a lab without an enrollment from the ordinary image', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'lab-admin-policy-'))
  t.after(() => rm(dir, { recursive: true }))
  const marker = join(dir, 'marker')
  const path = join(dir, 'enrollment')
  await writeFile(path, JSON.stringify(labEnrollment), { mode: 0o666 })
  assert.equal(await readLabAuthEnrollment({ marker, path }), undefined)
  await writeFile(marker, '')
  assert.equal(await readLabAuthEnrollment({ marker, path: join(dir, 'missing') }), null)
  await assert.rejects(readLabAuthEnrollment({ marker, path }), /AUTH_LAB_ENROLLMENT_INVALID/)
  assert.deepEqual((await createPolicyStore(join(dir, 'policy'), ['bot-a5022c62'], null).read()).admins, [])
})

test('the private lab intake uses only the approved admin and routes the token through the existing secret effect', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'lab-admin-socket-'))
  t.after(() => rm(dir, { recursive: true }))
  const service = createAuthMediationService({
    policyPath: join(dir, 'policy'), auditPath: join(dir, 'audit'),
    firstAdmins: ['bot-a5022c62'], labEnrollment, appendLine: async () => {},
  })
  const writes = []
  const effect = async (method, input) => {
    if (method === 'members.roots') return { roots: { 'bot-87654321': '/seat' } }
    if (method === 'secret.put') writes.push(input.value)
    else assert.fail(method)
  }
  const operator = createLabAuthOperator(labEnrollment, dir)
  const close = await operator.bind(({ verb, args }) => service.admin({ botId: operator.botId, verb, args }, effect))
  try {
    const path = join(dir, 'auth-operator.sock')
    assert.equal((await stat(path)).mode & 0o777, 0o600)
    const request = (verb, args = {}, extra = {}) => new Promise((resolve, reject) => {
      const socket = connect(path)
      socket.setEncoding('utf8')
      let response = ''
      socket.on('error', reject)
      socket.on('data', chunk => { response += chunk })
      socket.on('end', () => resolve(JSON.parse(response)))
      socket.on('connect', () => socket.write(JSON.stringify({ op: 'admin', verb, args, ...extra }) + '\n'))
    })
    const show = await request('show')
    assert.equal(show.outcome, 'ok')
    assert.deepEqual(show.policy.admins, [operator.botId])
    assert.equal(show.policy.vault, labEnrollment.vault)
    assert.equal((await service.admin({ cwd: '/seat', verb: 'show' }, effect)).outcome, 'denied')
    assert.equal((await request('show', {}, { botId: 'bot-87654321' })).outcome, 'error')
    assert.equal((await request('grant', { unit: '/example', command: 'http test' })).outcome, 'error')
    assert.deepEqual(await request('token.set', { value: 'disposable-token' }), { outcome: 'ok' })
    assert.deepEqual(writes, ['disposable-token'])
  } finally { await close() }
})
