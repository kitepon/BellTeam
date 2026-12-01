import assert from 'node:assert/strict'
import test from 'node:test'
import { createAuthCore } from '../src/auth-mediation/core.mjs'
import { createItemCache } from '../src/auth-mediation/items.mjs'
import { emptyPolicy } from '../src/auth-mediation/policy.mjs'
import { validateAuthMediationResult } from '../src/auth-mediation-protocol.mjs'

const UNIT = '/srv/bellteam/shared/tools/auth-mediation/callers/mmobank/mmobank.sock'

test('every key-use answer carries the request_id of its audit line (refusals and granted), and the wire contract admits it', async () => {
  const lines = []
  const store = { policy: { ...emptyPolicy(), vault: 'v', units: { [UNIT]: { grants: [{ command: 'sshkey a sign' }] } } }, read: async () => structuredClone(store.policy) }
  const core = createAuthCore({ store, items: createItemCache({ runOp: async () => JSON.stringify({ fields: [] }) }), audit: l => lines.push(l), roots: () => ({}) })
  const ask = (name, extra = {}) => core.keyuse({ action: 'ssh-identity', name, via: 'caller-socket', cwd: UNIT, unit: UNIT, ...extra })
  const denied = await ask('other'), broken = await ask('a'), stranger = await ask('a', { unit: undefined, cwd: '/nowhere' })
  await new Promise(r => setImmediate(r))
  for (const answer of [denied, broken, stranger]) {
    assert.match(answer.request_id, /^[0-9a-f-]{36}$/u)
    assert.ok(lines.some(l => l.request_id === answer.request_id), 'the id is in the audit')
    assert.doesNotThrow(() => validateAuthMediationResult('keyuse', answer))
  }
  assert.deepEqual([denied.outcome, broken.outcome, stranger.outcome], ['denied', 'error', 'unknown-caller'])
  assert.equal(new Set([denied, broken, stranger].map(a => a.request_id)).size, 3)
})
