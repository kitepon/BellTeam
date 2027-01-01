import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'
import { BotScheduler } from '../src/scheduler.mjs'

const bot = { id: 'bot-owner', project: '/synthetic' }
const schedule = { id: 'failure-1', name: 'check', command: 'synthetic' }

test('nonzero, signal and runner exception each notify the schedule owner and user once', async () => {
  for (const outcome of [
    { code: 7, signal: null, stdout: '', stderr: 'one\ntwo\nthree\nfour\nfive\nsix' },
    { code: null, signal: 'SIGTERM', stdout: 'signal failure', stderr: '' },
    new Error('runner failed'),
  ]) {
    const sent = []
    let runs = 0
    const scheduler = new BotScheduler({ registry: {}, messenger: { sendmessage(input) { sent.push(input) } },
      runCommand: async () => { runs++; if (outcome instanceof Error) throw outcome; return outcome } })
    const result = await scheduler.runCommandSchedule(bot, schedule)
    assert.equal(runs, 1)
    assert.equal(scheduler.commandJobs.size, 0)
    assert.deepEqual(sent.map(({ from, target }) => ({ from, target })), [
      { from: 'scheduler', target: bot.id }, { from: bot.id, target: 'user' },
    ])
    assert.equal(sent[0].message, sent[1].message)
    assert.ok(sent[0].message.includes('[BellTeam schedule failure-1]'))
    if (outcome instanceof Error) assert.equal(result.stderr, outcome.message)
    else assert.equal(result, outcome)
    if (result.code === 7) assert.ok(sent[0].message.endsWith('two\nthree\nfour\nfive\nsix'))
    else assert.ok(sent[0].message.endsWith(result.stderr || result.stdout))
  }
})

test('either notification may fail without blocking the other, and both outcomes are awaited', async () => {
  for (const failedTargets of [[bot.id], ['user'], [bot.id, 'user']]) {
    const calls = [], pending = Promise.withResolvers()
    const errors = Object.fromEntries(failedTargets.map(target => [target, new Error(target)]))
    const result = Object.freeze({ code: 1, signal: null, stdout: '', stderr: 'retained incident reference' })
    const scheduler = new BotScheduler({ registry: {}, runCommand: async () => result,
      messenger: { sendmessage(input) {
        calls.push(input)
        if (input.target === bot.id) { if (errors[bot.id]) throw errors[bot.id]; return { delivery: 'running' } }
        return pending.promise
      } } })
    let settled = false
    const operation = scheduler.runCommandSchedule(bot, schedule)
    operation.then(() => { settled = true }, () => { settled = true })
    await setImmediate()
    assert.deepEqual(calls.map(input => input.target), [bot.id, 'user'])
    assert.equal(settled, false)
    assert.equal(scheduler.commandJobs.size, 1)
    if (errors.user) pending.reject(errors.user)
    else pending.resolve({ delivery: 'delivered' })
    await assert.rejects(operation, error => failedTargets.length === 1 ? error === errors[failedTargets[0]]
      : error instanceof AggregateError && error.errors[0] === errors[bot.id] && error.errors[1] === errors.user)
    assert.equal(scheduler.commandJobs.size, 0)
    assert.equal(result.code, 1)
    assert.equal(calls.length, 2)
  }
})

test('healthy and interrupted commands produce no owner or user notification', async () => {
  const sent = [], done = Promise.withResolvers()
  const scheduler = new BotScheduler({ registry: {}, messenger: { sendmessage(input) { sent.push(input) } },
    runCommand: async () => ({ code: 0, signal: null, stdout: 'healthy', stderr: '' }) })
  await scheduler.runCommandSchedule(bot, schedule)
  scheduler.runCommand = () => done.promise
  const operation = scheduler.runCommandSchedule(bot, schedule)
  const [job] = scheduler.commandJobs
  assert.equal(job.runner.value, 'running')
  job.controller.abort()
  assert.equal(job.runner.value, 'aborting')
  const result = { code: null, signal: 'SIGTERM', stdout: '', stderr: '', stopConfirmed: true }
  done.resolve(result)
  assert.equal(await operation, result)
  assert.deepEqual(sent, [])
})

test('a stop during the result notice leaves the run settling, then ended', async () => {
  const notice = Promise.withResolvers()
  const scheduler = new BotScheduler({ registry: {}, messenger: { sendmessage: () => notice.promise },
    runCommand: async () => ({ code: 1, signal: null, stdout: '', stderr: 'no' }) })
  const operation = scheduler.runCommandSchedule(bot, schedule)
  const [job] = scheduler.commandJobs
  await setImmediate()
  assert.equal(job.runner.value, 'settling')
  job.controller.abort()
  assert.equal(job.runner.value, 'settling')
  notice.resolve()
  await operation
  assert.equal(job.runner.value, 'ended')
})

test('notify=result delivers exit 0 to the owner Bot only, stays quiet on 75 for repeating checks, fails 75 on once, and disables+notifies on deadline expiry', async () => {
  const resultSchedule = { ...schedule, kind: 'cron', expression: '*/5 * * * *', notify: 'result', until: '2026-11-12T02:00:00.000Z', enabled: true, revision: 2 }
  for (const [outcome, targets] of [
    [{ code: 0, signal: null, stdout: 'a\nb\nc\nd\ne\nnpm has 0.89.0', stderr: 'noise' }, [bot.id]],
    [{ code: 75, signal: null, stdout: 'pending', stderr: '' }, []],
    [{ code: 1, signal: null, stdout: '', stderr: 'gh failed' }, [bot.id]],
  ]) {
    const sent = []
    const scheduler = new BotScheduler({ registry: {}, messenger: { sendmessage(input) { sent.push(input) } }, runCommand: async () => outcome, now: () => new Date('2026-11-12T01:00:00.000Z') })
    assert.equal(await scheduler.runCommandSchedule(bot, resultSchedule), outcome)
    assert.deepEqual(sent.map(input => input.target), targets)
    if (outcome.code === 0) {
      assert.equal(sent[0].from, 'scheduler')
      assert.ok(sent[0].message.includes('終了コード0'))
      assert.ok(sent[0].message.endsWith('b\nc\nd\ne\nnpm has 0.89.0'))
    }
  }

  // once + notify=result + exit 75 is never checked again, so it must fail loudly rather than staying silent.
  const onceSent = []
  const onceScheduler = new BotScheduler({ registry: {}, messenger: { sendmessage(input) { onceSent.push(input) } },
    runCommand: async () => ({ code: 75, signal: null, stdout: 'not yet', stderr: '' }) })
  await onceScheduler.runCommandSchedule(bot, { ...schedule, kind: 'once', notify: 'result' })
  assert.deepEqual(onceSent.map(input => input.target), [bot.id])

  // Once `now >= until`, performCommandSchedule skips spawning sh -c, disables the repeating schedule once, and wakes the owning Bot only.
  const expiredSent = [], saved = []
  let runs = 0
  const registry = {
    listSchedules: async () => [resultSchedule],
    setSchedule: async (id, input) => { saved.push([id, input]) },
  }
  const expiredScheduler = new BotScheduler({
    registry,
    messenger: { sendmessage(input) { expiredSent.push(input) } },
    runCommand: async () => { runs++; return { code: 75, signal: null, stdout: '', stderr: '' } },
    now: () => new Date('2026-11-12T02:00:00.000Z'),
  })
  const expiredResult = await expiredScheduler.runCommandSchedule(bot, resultSchedule)
  assert.equal(runs, 0)
  assert.equal(expiredResult.expired, true)
  assert.equal(saved.length, 1)
  assert.equal(saved[0][1].enabled, false)
  assert.equal(saved[0][1].until, resultSchedule.until)
  assert.deepEqual(expiredSent.map(({ from, target }) => ({ from, target })), [{ from: 'scheduler', target: bot.id }])
  assert.ok(expiredSent[0].message.includes('期限（2026-11-12T02:00:00.000Z）を過ぎたため、予定を止めた'))
})

test('notify and until are validated and preserved across protocol boundaries', async () => {
  const { normalizeSchedule } = await import('../src/schedule-definition.mjs')
  const now = new Date('2026-11-12T00:00:00Z')
  const once = { id: 's', kind: 'once', at: '2026-11-12T01:00:00Z', command: 'true' }
  const cron = { id: 's', kind: 'cron', expression: '*/5 * * * *', command: 'true' }
  assert.equal(normalizeSchedule({ ...once, notify: 'result' }, now).notify, 'result')
  assert.equal(normalizeSchedule({ ...cron, notify: 'result', until: '2026-11-12T03:00:00Z' }, now).until, '2026-11-12T03:00:00.000Z')
  assert.equal(Object.hasOwn(normalizeSchedule({ ...once, notify: 'failure' }, now), 'notify'), false)
  for (const bad of [{ ...once, notify: 'always' }, { id: 's', kind: 'once', at: once.at, prompt: 'p', notify: 'result' }])
    assert.throws(() => normalizeSchedule(bad, now), /SCHEDULE_NOTIFY_INVALID/)
  for (const badUntil of [
    { ...once, notify: 'result', until: '2026-11-12T03:00:00Z' },
    { ...cron, until: '2026-11-12T03:00:00Z' },
    { ...cron, notify: 'result', until: 'not-a-date' },
    { id: 's', kind: 'cron', expression: '*/5 * * * *', prompt: 'p', until: '2026-11-12T03:00:00Z' },
  ]) assert.throws(() => normalizeSchedule(badUntil, now), /SCHEDULE_UNTIL_INVALID/)
  const { validateMembersRequest, validateMembersResult } = await import('../src/members/protocol.mjs')
  const context = { generation: 'g', leaseId: 'l', rootId: 'r', ownerWrite: false, continuation: false }
  validateMembersRequest('schedules.set', { ownerKind: 'bot', ownerId: 'bot-a', input: { ...cron, notify: 'result', until: '2026-11-12T03:00:00Z' } }, context)
  validateMembersResult('schedules.set', { schedule: { ...normalizeSchedule({ ...cron, notify: 'result', until: '2026-11-12T03:00:00Z' }, now), revision: 1 } })
})

test('expired notify=result does not emit a false stop notice when disable fails or revision is stale, and retries cleanly on next tick', async () => {
  const sent = []
  let spawned = 0
  let saved = {
    id: 'sched-retry', name: 'retry-wait', kind: 'cron', expression: '*/5 * * * *', timezone: 'UTC',
    command: 'exit 75', notify: 'result', until: '2026-11-12T00:00:00.000Z', enabled: true, revision: 1,
  }
  let failDisable = true
  const registry = {
    async listSchedules() { return [saved] },
    async setSchedule(_id, input) {
      if (failDisable) throw new Error('TRANSIENT_WRITE_ERROR')
      saved = { ...saved, ...input, revision: saved.revision + 1 }
      return saved
    },
  }
  const scheduler = new BotScheduler({
    registry,
    messenger: { async sendmessage(input) { sent.push(input) } },
    runCommand: async () => { spawned += 1; return { code: 75, signal: null, stdout: '', stderr: '' } },
    now: () => new Date('2026-11-12T01:00:00.000Z'),
  })
  await scheduler.runCommandSchedule(bot, saved)
  assert.equal(spawned, 0)
  assert.equal(saved.enabled, true)
  assert.equal(sent.length, 0)

  // Stale revision (editor updated meanwhile) also emits no false stop notice.
  failDisable = false
  await scheduler.runCommandSchedule(bot, { ...saved, revision: 0 })
  assert.equal(saved.enabled, true)
  assert.equal(sent.length, 0)

  // Next tick with matching revision disables and sends the notice exactly once.
  await scheduler.runCommandSchedule(bot, saved)
  assert.equal(spawned, 0)
  assert.equal(saved.enabled, false)
  assert.equal(sent.length, 1)
  assert.match(sent[0].message, /期限.*過ぎたため、予定を止めた/u)
})
