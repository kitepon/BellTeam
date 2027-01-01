import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ProcessWaitHost } from '../src/members/process-waits.mjs'
import { BotScheduler } from '../src/scheduler.mjs'

const base = { id: 'pw-1', name: 'build', ownerId: 'bot-a', startedAt: '2026-12-17T00:00:00.000Z', checkAfter: '2026-12-17T00:10:00.000Z', leaseCount: 1, tail: '', connect: { project: 'p', plan: 'pl', task: 't' },
  status: 'settling', settleAction: 'remove', reason: 'exit_3', settleAttempts: 0, latticeDone: false, told: true, endedAt: '2026-12-17T00:05:00.000Z' }
const host = out => new ProcessWaitHost({ file: join(mkdtempSync(join(tmpdir(), 'pw-settle-')), 'w.json'), registry: { get: () => ({ id: 'bot-a' }) }, messenger: { sendmessage() {} }, runLattice: async () => out, log() {} })

test('a remove refused as CONNECTION_INVALID + connection_not_found closes the wait instead of retrying forever', async () => {
  for (const out of [{ ok: false, reason: 'CONNECTION_INVALID', value: { result: { code: 'CONNECTION_INVALID', message: 'connection_not_found' } } },
    { ok: false, reason: 'CONNECTION_INVALID', value: { result: { code: 'CONNECTION_INVALID', detail: { reason: 'connection_not_found' } } } }]) {
    const record = { ...base }
    await host(out).settle(record)
    assert.equal(record.latticeDone, true)
    assert.equal(record.status, 'closed')
  }
})

test('a resolve whose connection vanished closes the wait; other resolve refusals keep retrying', async () => {
  const refusal = message => ({ ok: false, reason: 'CONNECTION_INVALID', value: { result: { code: 'CONNECTION_INVALID', message, detail: { reason: message } } } })
  const gone = { ...base, settleAction: 'resolve', reason: 'exit_0' }
  await host(refusal('connection_not_found')).settle(gone)
  assert.equal(gone.status, 'closed')
  const other = { ...base, settleAction: 'resolve', reason: 'exit_0' }
  await host(refusal('something else')).settle(other)
  assert.equal(other.status, 'settling')
})

test('any other refusal keeps retrying', async () => {
  const record = { ...base }
  await host({ ok: false, reason: 'CONNECTION_INVALID', value: { result: { code: 'CONNECTION_INVALID', message: 'something else' } } }).settle(record)
  assert.equal(record.latticeDone, false)
  assert.equal(record.status, 'settling')
})

test('scheduler runLattice waits for completion on every write, not only add', async () => {
  const seen = []
  const scheduler = new BotScheduler({ registry: {}, lattice: () => ({ run: async (_params, options) => { seen.push(options); return { exitCode: 0, result: {} } } }) })
  for (const args of [['todo', 'connect', 'condition', 'add'], ['todo', 'connect', 'condition', 'remove'], ['todo', 'connect', 'condition', 'resolve']]) await scheduler.runLattice('bot-a', 'p', args)
  assert.deepEqual(seen, Array(3).fill({ waitForCompletion: true }))
})
