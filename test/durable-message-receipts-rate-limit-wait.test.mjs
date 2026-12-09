import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DurableMessageReceipts } from '../src/durable-message-receipts.mjs'

const id = '33333333-3333-4333-8333-333333333333'
async function setup(t, resetAt) {
  const root = await mkdtemp(join(tmpdir(), 'receipt-rate-limit-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const bots = new Map([['bot-sender', { id: 'bot-sender', name: 'S' }], ['bot-target', { id: 'bot-target', name: 'T' }]])
  const state = { pending: [], attempts: 0, limited: true }
  const receipts = new DurableMessageReceipts({ root, bots, requireAccess: () => {}, deliveryId: () => id, onPending: d => state.pending.push(d),
    dispatch: async input => {
      state.attempts++
      if (state.limited) throw Object.assign(new Error('BOT_RATE_LIMIT_WAIT'), { code: 'BOT_RATE_LIMIT_WAIT', effect: 'not_started', resetAt: resetAt() })
      await input.callbacks.onStatus('running'); return { delivery: 'running' }
    } })
  await receipts.sendmessage({ from: 'bot-sender', target: 'bot-target', message: 'x' })
  state.pending.length = 0
  return { receipts, state }
}

test('rate-limit wait keeps the receipt queued with zero further execution calls until resetAt', async t => {
  const { receipts, state } = await setup(t, () => new Date(Date.now() + 1100).toISOString())
  assert.equal((await receipts.dispatchSaved(id)).delivery, 'queued')
  assert.deepEqual(await receipts.drain(), []) // waiting: execution is not called
  assert.equal(state.attempts, 1)
  assert.deepEqual(state.pending, [])
  await new Promise(resolve => setTimeout(resolve, 1300)) // resetAt elapsed: the timer re-asks once
  assert.deepEqual(state.pending, [id])
  state.limited = false
  assert.equal((await receipts.drain())[0].delivery, 'running')
  assert.equal(state.attempts, 2)
  assert.equal(receipts.backoff.has(id), false)
})

test('releaseRateLimitWait re-asks waiting receipts at once (slot free / Owner reset), by target', async t => {
  const { receipts, state } = await setup(t, () => new Date(Date.now() + 3_600_000).toISOString())
  await receipts.dispatchSaved(id)
  assert.deepEqual(receipts.releaseRateLimitWait({ target: 'bot-other' }), [])
  assert.deepEqual(receipts.releaseRateLimitWait({ target: 'bot-target' }), [id])
  assert.deepEqual(state.pending, [id])
  state.limited = false
  assert.equal((await receipts.drain())[0].delivery, 'running')
})

test('missing resetAt still waits (bounded) instead of looping', async t => {
  const { receipts, state } = await setup(t, () => undefined)
  await receipts.dispatchSaved(id)
  assert.deepEqual(await receipts.drain(), [])
  assert.equal(state.attempts, 1)
  receipts.releaseRateLimitWait()
})
