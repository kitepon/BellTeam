import assert from 'node:assert/strict'
import test from 'node:test'
import { createAuthCore } from '../src/auth-mediation/core.mjs'
import { createItemCache, itemNotFound } from '../src/auth-mediation/items.mjs'
import { emptyPolicy } from '../src/auth-mediation/policy.mjs'
import { validateAuthMediationRequest, validateAuthMediationResult } from '../src/auth-mediation-protocol.mjs'

const WHO = 'internal:bellteam-diagrams', TOKEN = 'github_pat_SECRET123'
const GOOD = { http_auth: 'bearer', http_base: 'https://api.github.com/repos/quolu', http_secret: TOKEN }
function setup({ grants = ['repo-read quolu'], stopped = [], item = GOOD } = {}) {
  const policy = { ...emptyPolicy(), vault: 'v', units: { [WHO]: { grants: grants.map(command => ({ command })) } }, stopped }, lines = []
  let reads = 0
  const items = createItemCache({ runOp: async args => { reads++; if (args[2] !== 'http github-quolu') throw itemNotFound(); return JSON.stringify({ fields: Object.entries(item).map(([label, value]) => ({ label, value })) }) } })
  const core = createAuthCore({ store: { read: async () => structuredClone(policy), write: async () => {} }, items, audit: l => lines.push(l), roots: () => ({}), now: () => new Date(0) })
  return { core, lines, reads: () => reads }
}
const ask = (t, repository = 'quolu/ReminderBOT') => t.core.repoRead({ repository })

test('a granted account answers the token for any of its repositories; the audit holds no value', async () => {
  const t = setup()
  for (const repository of ['quolu/ReminderBOT', 'Quolu/other.repo']) assert.deepEqual(await ask(t, repository), { ok: true, token: TOKEN })
  assert.equal(t.lines.at(-1).caller, WHO); assert.equal(t.lines.at(-1).repository, 'Quolu/other.repo'); assert.equal(t.lines.at(-1).outcome, 'granted')
  assert.doesNotMatch(JSON.stringify(t.lines), /SECRET/u)
})

test('no grant, another account, a stop and a missing item give no value', async () => {
  const none = setup({ grants: [] }); assert.deepEqual(await ask(none), { ok: false, outcome: 'denied' }); assert.equal(none.reads(), 0)
  assert.deepEqual(await ask(setup(), 'kitepon/BellTeam'), { ok: false, outcome: 'denied' })
  assert.deepEqual(await ask(setup({ stopped: ['repo-read quolu'] })), { ok: false, outcome: 'stopped' })
  assert.deepEqual(await ask(setup({ stopped: ['http github-quolu'] })), { ok: false, outcome: 'stopped' })
  assert.deepEqual(await ask(setup({ grants: ['repo-read kitepon'] }), 'kitepon/BellTeam'), { ok: false, outcome: 'not-registered' })
})

test('an item that is not the bearer token of this account for the GitHub API is error', async () => {
  for (const item of [{ ...GOOD, http_auth: 'basic' }, { ...GOOD, http_base: 'https://api.example.com/repos/quolu' }, { ...GOOD, http_base: 'https://api.github.com/repos/kitepon' }, { ...GOOD, http_secret: '' }])
    assert.deepEqual(await ask(setup({ item })), { ok: false, outcome: 'error' })
})

test('protocol: a repository name in, a token or an outcome out', () => {
  const at = { generation: 'g' }
  validateAuthMediationRequest('repoRead.acquire', { repository: 'quolu/ReminderBOT' }, at)
  for (const params of [{ repository: 'quolu' }, { repository: 'quolu/..' }, { repository: 'a/b/c' }, { repository: 'quolu/x', extra: 1 }]) assert.throws(() => validateAuthMediationRequest('repoRead.acquire', params, at))
  validateAuthMediationResult('repoRead.acquire', { ok: true, token: TOKEN }); validateAuthMediationResult('repoRead.acquire', { ok: false, outcome: 'denied' })
  assert.throws(() => validateAuthMediationResult('repoRead.acquire', { ok: false, outcome: 'denied', token: TOKEN }))
})
