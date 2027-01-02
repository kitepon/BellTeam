import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MEMBER_HARNESSES, ALL_MEMBER_HARNESSES, HARNESS_TABLE, appHarnessRows, createHarnessGate } from '../src/members/harnesses.mjs'
import { createMemberProfileApi } from '../src/members/profiles-http.mjs'
import { validateMembersRequest, validateMembersResult } from '../src/members/protocol.mjs'
import { loadBots } from '../src/bots.mjs'
import { validateMembersEffect, validateMembersEffectResult } from '../src/members/protocol.mjs'

const commercial = ALL_MEMBER_HARNESSES.filter(id => id !== 'gemini-web')
const context = { generation: 'g', leaseId: 'l', rootId: '1', ownerWrite: false, continuation: false }

test('developer profile lists gemini-web and opencode, and bots.mjs accepts the structural set', async () => {
  assert.deepEqual(MEMBER_HARNESSES, ALL_MEMBER_HARNESSES)
  const path = join(await mkdtemp(join(tmpdir(), 'bots-')), 'bots.json')
  const bot = harness => ({ id: 'bot-x', harness, session: 's', project: 'p' })
  await writeFile(path, JSON.stringify({ schema: 'bellteam.bots.v1', bots: [bot('gemini-web')] }))
  assert.equal((await loadBots(path)).get('bot-x').harness, 'gemini-web')
  await writeFile(path, JSON.stringify({ schema: 'bellteam.bots.v1', bots: [bot('opencode')] }))
  assert.equal((await loadBots(path)).get('bot-x').harness, 'opencode')
  await writeFile(path, JSON.stringify({ schema: 'bellteam.bots.v1', bots: [bot('gemini')] }))
  await assert.rejects(loadBots(path), /BOT_HARNESS_INVALID/u)
})

test('a commercial-profile child asks the parent only for developer harnesses, once, and follows the answer', async () => {
  let asks = 0
  const gate = createHarnessGate({ own: commercial, ask: async () => { asks++; return { harnesses: [...ALL_MEMBER_HARNESSES] } } })
  await gate(undefined); await gate('claude')
  assert.equal(asks, 0)
  await gate('opencode')
  assert.equal(asks, 0)
  await gate('gemini-web')
  assert.equal(asks, 1)
  const refusing = createHarnessGate({ own: commercial, ask: async () => ({ harnesses: commercial }) })
  await assert.rejects(refusing('gemini-web'), { code: 'MEMBERS_INPUT_INVALID', status: 400 })
  await refusing('opencode')
})

test('a failed ask is not remembered and a developer-profile child never asks', async () => {
  let calls = 0
  const gate = createHarnessGate({ own: commercial, ask: async () => { if (++calls === 1) throw new Error('MEMBERS_UNAVAILABLE'); return { harnesses: ALL_MEMBER_HARNESSES } } })
  await assert.rejects(gate('gemini-web'), /MEMBERS_UNAVAILABLE/u)
  await gate('gemini-web')
  assert.equal(calls, 2)
  await createHarnessGate({ own: ALL_MEMBER_HARNESSES, ask: () => assert.fail('own list holds it') })('gemini-web')
})

test('harnesses.read has a closed effect shape', () => {
  validateMembersEffect('harnesses.read', {}, context)
  assert.throws(() => validateMembersEffect('harnesses.read', { harness: 'x' }, context), { code: 'MEMBERS_INPUT_INVALID' })
  validateMembersEffectResult('harnesses.read', { harnesses: commercial })
  for (const bad of [{}, { harnesses: ['gemini'] }, { harnesses: ['claude', 'claude'] }, { harnesses: commercial, extra: 1 }])
    assert.throws(() => validateMembersEffectResult('harnesses.read', bad), { code: 'MEMBERS_RESULT_INVALID' })
})

test('every row has the same fields, and a reason for each thing it cannot do', () => {
  const fields = Object.keys(HARNESS_TABLE.claude).sort()
  for (const [id, row] of Object.entries(HARNESS_TABLE)) {
    assert.deepEqual(Object.keys(row).sort(), fields, id)
    assert.ok(Object.values(row).every(value => value !== undefined), id)
    for (const field of ['fork', 'machineTakesFast', 'goal', 'background', 'planMode', 'fallbackTarget'])
      if (!row[field]) assert.ok(row.why[field], `${id}.why.${field}`)
  }
})

test('only claude and opencode have native Code Mode', () => {
  for (const [id, row] of Object.entries(HARNESS_TABLE)) assert.equal(row.nativeCodeMode, id === 'claude' || id === 'opencode', id)
})

test('GET /api/harnesses offers what this distribution serves and the members child accepts', async () => {
  const api = createMemberProfileApi({ bots: { acceptedHarnesses: async () => ['claude', 'grok', 'gemini-web'] } })
  let body
  await api({ method: 'GET', headers: {} }, { writeHead: () => {}, end: chunk => { body = JSON.parse(chunk) } }, new URL('http://x/api/harnesses'))
  assert.deepEqual(body.harnesses, appHarnessRows(['claude', 'grok', 'gemini-web']))
  assert.deepEqual(body.harnesses.map(row => [row.id, row.planMode, row.uses.length]), [['claude', true, 4], ['grok', false, 4], ['gemini-web', false, 2]])
  validateMembersResult('harnesses.list', { harnesses: [...ALL_MEMBER_HARNESSES] })
})
