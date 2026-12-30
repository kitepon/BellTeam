import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BotRegistry } from '../src/bot-registry.mjs'
import { DurableMessageReceipts } from '../src/durable-message-receipts.mjs'
import { releaseHeldOnSave } from '../src/limit-wait-release.mjs'

const hours = n => new Date(Date.now() + n * 3_600_000).toISOString()

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'limit-wait-release-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const seedPath = join(root, 'bots.json')
  await writeFile(seedPath, JSON.stringify({ schema: 'bellteam.bots.v1', bots: [] }))
  const bots = new BotRegistry({ seedPath, botsRoot: join(root, 'bots'), models: { forHarness: async () => [] } })
  await bots.initialize()
  for (const id of ['bot-sender', 'bot-target']) await bots.create({ name: id, harness: 'codex', model: 'old' }, { id })
  const state = { limited: new Set(['old']), resetAt: hours(1), arrived: [], asked: [] }
  let next = 0
  const receipts = new DurableMessageReceipts({ root, bots, requireAccess: () => {}, onPending: id => state.asked.push(id),
    deliveryId: () => `33333333-3333-4333-8333-33333333333${next++}`,
    dispatch: async input => {
      if (state.limited.has(bots.get('bot-target').model))
        throw Object.assign(new Error('BOT_RATE_LIMIT_WAIT'), { code: 'BOT_RATE_LIMIT_WAIT', effect: 'not_started', resetAt: state.resetAt })
      state.arrived.push(input.queue.message)
      await input.callbacks.onStatus('running'); return { delivery: 'running' }
    } })
  // The same object shape as the usage settings facade.
  const settings = { updateRateLimitFallback: async input => input }
  const reviewed = []
  releaseHeldOnSave({ bots, settings, receipts, reviewCutTurns: botIds => { reviewed.push(botIds) } })
  const ids = []
  for (const message of ['one', 'two', 'three']) ids.push((await receipts.sendmessage({ from: 'bot-sender', target: 'bot-target', message })).delivery_id)
  await receipts.drain()
  assert.deepEqual(await receipts.drain(), []) // held: execution is not asked again
  state.asked.length = 0
  return { bots, receipts, settings, state, ids, reviewed }
}

test('a changed model releases the held messages, which arrive in saved order', async t => {
  const { bots, receipts, state, ids, reviewed } = await setup(t)
  await bots.update('bot-sender', { model: 'new' })
  await bots.update('bot-target', { name: 'renamed' })
  assert.deepEqual(state.asked, []) // another member, or nothing execution launches with
  await bots.update('bot-target', { model: 'new' })
  assert.deepEqual(state.asked, ids)
  await receipts.drain()
  assert.deepEqual(state.arrived, ['one', 'two', 'three'])
  assert.deepEqual(reviewed, [['bot-sender'], ['bot-target']]) // each model save, not the rename
})

test('a change to a model that is limited too keeps them queued until the new reset time', async t => {
  const { bots, receipts, state, ids } = await setup(t)
  state.limited.add('also-limited')
  state.resetAt = hours(3)
  await bots.update('bot-target', { model: 'also-limited' })
  await receipts.drain()
  assert.deepEqual(state.arrived, [])
  assert.deepEqual((await receipts.pending()).map(record => record.delivery_id), ids)
  for (const id of ids) assert.ok(receipts.backoff.get(id).notBefore > Date.parse(hours(2)))
})

test('a saved fallback list releases every held message', async t => {
  const { settings, state, ids, reviewed } = await setup(t)
  assert.deepEqual(await settings.updateRateLimitFallback({ patterns: [] }), { patterns: [] })
  assert.deepEqual(state.asked, ids)
  await new Promise(setImmediate)
  assert.deepEqual(reviewed, [undefined]) // every recorded cut
})
