import test from 'node:test'
import assert from 'node:assert/strict'
import { approvalBoxSecrets } from '../src/application-services.mjs'
import { createApprovalBoxExtensionEffects } from '../src/approval-box-parent-effects.mjs'
import { createUsageAuthority } from '../src/usage/authority.mjs'

// Live data loss 2026-12-16: the Owner actor lacked botId: null, so every secrets.submit/cancel was refused (USAGE_ACTOR_FORBIDDEN) after the secret was taken.
test('Approval Box secrets.submit and secrets.cancel pass the real usage authority as the Owner', async () => {
  const authority = createUsageAuthority(), seen = []
  const requests = { watchLifecycle() {}, submit: async (id, value, token) => { seen.push(['submit', id, authority.authorizeActor('secrets.submit', token)]) }, cancel: async (id, token) => { seen.push(['cancel', id, authority.authorizeActor('secrets.cancel', token)]) } }
  const effects = createApprovalBoxExtensionEffects({ lattice: {}, bots: {}, secrets: approvalBoxSecrets({ capture: authority.capture }, { secretRequests: requests }) })
  assert.deepEqual(await effects('secrets.submit', { id: 'sr-1', value: 'v' }), { ok: true })
  assert.deepEqual(await effects('secrets.cancel', { id: 'sr-1' }), { ok: true })
  assert.deepEqual(seen, [['submit', 'sr-1', { kind: 'owner', botId: null }], ['cancel', 'sr-1', { kind: 'owner', botId: null }]])
})
