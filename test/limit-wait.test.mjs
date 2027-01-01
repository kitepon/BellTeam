import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AitermTransport } from '../src/aiterm-transport.mjs'
import { antigravityModelId } from '../src/antigravity-model-id.mjs'

test('a stored <family>-<effort> Antigravity name reads as family + effort; the saved effort wins', () => {
  assert.deepEqual(antigravityModelId('gemini-4-neon-high', 'high'), { model: 'gemini-4-neon', reasoningEffort: 'high' })
  assert.deepEqual(antigravityModelId('gemini-4-neon-high', 'low'), { model: 'gemini-4-neon', reasoningEffort: 'low' })
  assert.deepEqual(antigravityModelId('gemini-4-neon-max', ''), { model: 'gemini-4-neon', reasoningEffort: 'max' })
  assert.deepEqual(antigravityModelId('gemini-pro-orchestrator-neon', 'high'), { model: 'gemini-pro-orchestrator-neon', reasoningEffort: 'high' })
})

function world({ patterns = [] } = {}) {
  let now = Date.parse('2026-12-30T00:00:00.000Z')
  const limits = { antigravity: '2027-01-03T00:00:00.000Z', codex: '2026-12-30T01:00:00.000Z' }
  const bot = { id: 'bot-a', harness: 'antigravity', model: 'gemini-4-neon', reasoningEffort: 'high' }
  const accounts = { now: () => now, watch: () => () => {}, knownLimit: async () => null,
    limitFor: harness => limits[harness] ? [{ resetAt: limits[harness] }] : [] }
  const transport = new AitermTransport({ accounts, client: { call: async () => assert.fail('no Aiterm call') },
    now: () => new Date(now).toISOString(), rateLimitFallback: async () => ({ patterns }) })
  transport.resolveBot = () => bot
  return { transport, bot, limits, pass: ms => { now += ms } }
}

test('a limited member without a usable fallback is judged before any dispatch, by its own list only', async () => {
  const other = { steps: [{ harness: 'grok', model: 'x' }, { harness: 'codex', model: 'y' }] }
  const { transport, limits } = world({ patterns: [other] })
  assert.deepEqual(await transport.judgeLimitWait('bot-a'), { resetAt: '2027-01-03T00:00:00.000Z' })
  delete limits.antigravity
  assert.equal(await transport.judgeLimitWait('bot-a'), null)
})

test('the remembered wait ends at its reset, on a model change, and when nothing re-asks; a cut turn stays while the home is limited', () => {
  const { transport, bot, limits, pass } = world()
  transport.noteLimitWait(bot, limits.antigravity)
  assert.deepEqual(transport.limitWait('bot-a'), { resetAt: limits.antigravity })
  pass(7 * 3600_000 + 1); assert.equal(transport.limitWait('bot-a'), null, 'no held message re-asked')
  transport.noteLimitWait(bot, limits.antigravity, true)
  pass(12 * 3600_000); assert.deepEqual(transport.limitWait('bot-a'), { resetAt: limits.antigravity })
  bot.model = 'other'; assert.equal(transport.limitWait('bot-a'), null)
  transport.noteLimitWait(bot, null, true)
  delete limits.antigravity; assert.equal(transport.limitWait('bot-a'), null)
  transport.noteLimitWait(bot, '2026-12-29T00:00:00.000Z'); assert.equal(transport.limitWait('bot-a'), null)
})

test('a seat hibernated under the old Antigravity name is not stale, so it keeps its conversation', async () => {
  const { transport, bot } = world()
  transport.runtimeLaunches = null
  const path = join(await mkdtemp(join(tmpdir(), 'limit-wait-')), 'runtime-launches.json')
  await writeFile(path, JSON.stringify({ launches: { s: { harness: 'antigravity-machine', settings: { model: 'gemini-4-neon-high', reasoningEffort: 'high', fastMode: false } } } }))
  transport.runtimeLaunchesPath = path
  transport.observeForDispatch = async () => ({ state: 'hibernated' })
  assert.equal(await transport.hibernatedStaleSettings(bot, 's'), false)
  assert.equal(await transport.hibernatedStaleSettings({ ...bot, model: 'gemini-4-neon-high' }, 's'), false)
  assert.equal(await transport.hibernatedStaleSettings({ ...bot, reasoningEffort: 'low' }, 's'), true)
})

test('the row follows limit-wait.machine.json: account changes release a held wait only; an accept or a switch releases both', () => {
  const { transport, bot, limits } = world()
  transport.noteLimitWait(bot, limits.antigravity)
  transport.clearLimitWait('bot-a', 'ACCOUNTS_CHANGED'); assert.equal(transport.limitWait('bot-a'), null)
  for (const event of ['ACCEPTED', 'SWITCHING']) {
    transport.noteLimitWait(bot, limits.antigravity, true)
    transport.clearLimitWait('bot-a', 'ACCOUNTS_CHANGED'); assert.deepEqual(transport.limitWait('bot-a'), { resetAt: limits.antigravity })
    transport.clearLimitWait('bot-a', event); assert.equal(transport.limitWait('bot-a'), null)
  }
})
