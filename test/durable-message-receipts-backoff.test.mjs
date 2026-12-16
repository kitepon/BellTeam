import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DurableMessageReceipts } from '../src/durable-message-receipts.mjs'

// The timer clock can fire before Date.now() reaches notBefore (1 of 400 20 ms timers, 1 ms early): the spent timer must still make the ID askable.
test('the wait timer ends the wait itself, so an early-firing timer cannot leave the ID skipped', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const pending = []
  const r = Object.assign(Object.create(DurableMessageReceipts.prototype), { backoff: new Map(), report: run => run(), onPending: d => pending.push(d) })
  r.delayAsk('d'); r.waitUntilReset('w', 'bot-target', new Date(Date.now() + 5000).toISOString())
  t.mock.timers.tick(10_000) // fires at once, while the real Date.now() is still before notBefore
  assert.deepEqual(pending.sort(), ['d', 'w'])
  for (const id of ['d', 'w']) assert.equal(r.backoff.get(id).notBefore > Date.now(), false)
})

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

// A deleted target ends failed once: no queued, no ask.
test('a not-started BOT_NOT_FOUND refusal ends failed and is never asked again', async t => {
  const root = await mkdtemp(join(tmpdir(), 'receipt-gone-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const id = '33333333-3333-4333-8333-333333333333'
  const bots = new Map([['bot-sender', { id: 'bot-sender', name: 'S' }], ['bot-target', { id: 'bot-target', name: 'T' }]])
  let attempts = 0
  const receipts = new DurableMessageReceipts({ root, bots, requireAccess: () => {}, deliveryId: () => id, onPending: () => {},
    dispatch: async () => { attempts++; throw Object.assign(new Error('BOT_NOT_FOUND: bot-target'), { effect: 'not_started' }) } })
  await receipts.sendmessage({ from: 'bot-sender', target: 'bot-target', message: 'x' })
  assert.equal((await receipts.dispatchSaved(id)).delivery, 'failed')
  assert.equal(receipts.backoff.has(id), false)
  assert.deepEqual(await receipts.drain(), [])
  assert.equal(attempts, 1)
})
