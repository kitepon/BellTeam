import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DurableMessageReceipts } from '../src/durable-message-receipts.mjs'

const resetAt = '2027-01-03T00:10:04.000Z'
async function setup(t, judgeLimitWait) {
  const root = await mkdtemp(join(tmpdir(), 'receipt-waiting-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const bots = new Map([['bot-sender', { id: 'bot-sender', name: 'S' }], ['bot-target', { id: 'bot-target', name: 'T' }]])
  const receipts = new DurableMessageReceipts({ root, bots, requireAccess: () => {}, judgeLimitWait, judgeLimitWaitMs: 20,
    dispatch: async () => ({ delivery: 'running' }) })
  return (from = 'bot-sender') => receipts.sendmessage({ from, target: 'bot-target', message: 'x' })
}

test('the queued answer of a Bot sender says that the member waits for a limit, and until when', async t => {
  const asked = []
  const send = await setup(t, async (...args) => { asked.push(args); return { resetAt } })
  const answer = await send()
  assert.equal(answer.delivery, 'queued')
  assert.deepEqual(answer.waiting, { code: 'BOT_RATE_LIMIT_WAIT', resetAt })
  assert.deepEqual(asked, [['bot-target', { cloneId: null }]])
  assert.equal((await send('scheduler')).waiting, undefined)
})

test('no wait, a failing judge and a judge that never answers leave the plain queued answer', async t => {
  for (const judge of [async () => null, async () => { throw new Error('boom') }, () => new Promise(() => {}), undefined]) {
    const answer = await (await setup(t, judge))()
    assert.equal(answer.delivery, 'queued')
    assert.equal(Object.hasOwn(answer, 'waiting'), false)
  }
})
