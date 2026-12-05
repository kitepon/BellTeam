import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DurableMessageReceipts } from '../src/durable-message-receipts.mjs'

// BugHub 3beb1932: a not-started launch refusal is asked again after a growing wait, not at once.
test('not-started refusal waits with a growing delay and ends when the launch is accepted', async t => {
  const root = await mkdtemp(join(tmpdir(), 'receipt-backoff-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const id = '22222222-2222-4222-8222-222222222222'
  const bots = new Map([['bot-sender', { id: 'bot-sender', name: 'S' }], ['bot-target', { id: 'bot-target', name: 'T' }]])
  const pending = []
  let attempts = 0
  const receipts = new DurableMessageReceipts({ root, bots, requireAccess: () => {}, deliveryId: () => id, onPending: d => pending.push(d),
    dispatch: async input => {
      if (++attempts <= 2) throw Object.assign(new Error('BOT_LAUNCH_FAILED'), { code: 'BOT_LAUNCH_FAILED', effect: 'not_started' })
      await input.callbacks.onStatus('running'); return { delivery: 'running' }
    } })
  await receipts.sendmessage({ from: 'bot-sender', target: 'bot-target', message: 'x' })
  pending.length = 0
  assert.equal((await receipts.dispatchSaved(id)).delivery, 'queued')
  assert.deepEqual(await receipts.drain(), []) // inside the wait: not asked again
  assert.equal(attempts, 1)
  receipts.backoff.get(id).notBefore = 0 // the wait ended
  assert.equal((await receipts.drain())[0].delivery, 'queued')
  assert.equal(receipts.backoff.get(id).failures, 2) // doubled
  receipts.backoff.get(id).notBefore = 0
  assert.equal((await receipts.drain())[0].delivery, 'running')
  assert.equal(receipts.backoff.has(id), false)
})
