import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createAuthMediationFacade, createAuthMediationRepoRead } from '../src/auth-mediation-facade.mjs'
import { createLatticeEffects } from '../src/lattice-facade.mjs'
import { validateAuthMediationRequest } from '../src/auth-mediation-protocol.mjs'
import { validateLatticeEffectResult } from '../src/lattice-protocol.mjs'

test('diagrams.credential reaches repoRead.acquire and returns its answer unchanged', async () => {
  const calls = []
  for (const answer of [{ ok: true, token: 'dummy-token' }, { ok: false, outcome: 'denied' }]) {
    const controller = { request: async (method, params) => { calls.push([method, params]); validateAuthMediationRequest(method, params, { generation: 'g' }); return answer } }
    const effect = createLatticeEffects({ bots: {}, repoRead: createAuthMediationRepoRead({ controller }) })
    const value = await effect('diagrams.credential', { repository: 'quolu/ReminderBOT' })
    assert.deepEqual(value, answer)
    validateLatticeEffectResult('diagrams.credential', value)
  }
  assert.deepEqual(calls[0], ['repoRead.acquire', { repository: 'quolu/ReminderBOT' }])
})

test('without the authentication module the credential answers error; the seat facade has no token port', async () => {
  const value = await createLatticeEffects({ bots: {} })('diagrams.credential', { repository: 'quolu/x' })
  assert.deepEqual(value, { ok: false, outcome: 'error' })
  validateLatticeEffectResult('diagrams.credential', value)
  assert.equal(createAuthMediationFacade({ controller: {}, bots: {} }).repoRead, undefined)
})
