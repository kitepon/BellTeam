import assert from 'node:assert/strict'
import test from 'node:test'
import { createAuthCore } from '../src/auth-mediation/core.mjs'
import { createItemCache, itemNotFound } from '../src/auth-mediation/items.mjs'
import { emptyPolicy } from '../src/auth-mediation/policy.mjs'
import { validateAuthMediationRequest, validateAuthMediationResult } from '../src/auth-mediation-protocol.mjs'

const WHO = 'internal:bellteam-opencode', NAME = 'geminikey opencode', KEY = 'AIzaSECRET123', BOT = 'bot-00000001'
function setup({ grants = [NAME], stopped = [], item = { gemini_api_key: KEY }, bots = {} } = {}) {
  const policy = { ...emptyPolicy(), vault: 'v', bots, units: { [WHO]: { grants: grants.map(command => ({ command })) } }, stopped }, lines = []
  let reads = 0
  const items = createItemCache({ runOp: async args => { reads++; if (!item || args[2] !== NAME) throw itemNotFound(); return JSON.stringify({ fields: Object.entries(item).map(([label, value]) => ({ label, value })) }) } })
  const core = createAuthCore({ store: { read: async () => structuredClone(policy), write: async () => {} }, items, audit: l => lines.push(l), roots: () => ({ [BOT]: '/srv/x' }), now: () => new Date(0) })
  return { core, lines, reads: () => reads }
}

test('the granted internal caller gets the key; the audit holds no value', async () => {
  const t = setup()
  assert.deepEqual(await t.core.geminiKey(), { ok: true, key: KEY })
  assert.equal(t.lines.at(-1).caller, WHO); assert.equal(t.lines.at(-1).outcome, 'granted')
  assert.doesNotMatch(JSON.stringify(t.lines), /SECRET/u)
})

test('no grant, a stop, a missing item and an unfit item give no key', async () => {
  const none = setup({ grants: [] }); assert.deepEqual(await none.core.geminiKey(), { ok: false, outcome: 'denied' }); assert.equal(none.reads(), 0)
  assert.deepEqual(await setup({ stopped: [NAME] }).core.geminiKey(), { ok: false, outcome: 'stopped' })
  assert.deepEqual(await setup({ item: null }).core.geminiKey(), { ok: false, outcome: 'not-registered' })
  for (const item of [{}, { gemini_api_key: '' }, { gemini_api_key: 'a b' }]) assert.deepEqual(await setup({ item }).core.geminiKey(), { ok: false, outcome: 'error' })
})

test('a seat gets nothing through exec, even with a grant', async () => {
  const t = setup({ item: { gemini_api_key: KEY, GEMINI_API_KEY: KEY }, bots: { [BOT]: { grants: [{ command: NAME }] } } })
  const answer = await t.core.resolve({ command: NAME.split(' '), cwd: '/srv/x', via: 'container-socket', botId: BOT })
  assert.equal(answer.outcome, 'denied'); assert.equal(t.reads(), 0)
})

test('protocol: nothing in, a key or an outcome out', () => {
  const at = { generation: 'g' }
  validateAuthMediationRequest('geminiKey.acquire', {}, at)
  assert.throws(() => validateAuthMediationRequest('geminiKey.acquire', { botId: BOT }, at))
  validateAuthMediationResult('geminiKey.acquire', { ok: true, key: KEY }); validateAuthMediationResult('geminiKey.acquire', { ok: false, outcome: 'denied' })
  assert.throws(() => validateAuthMediationResult('geminiKey.acquire', { ok: false, outcome: 'denied', key: KEY }))
})
