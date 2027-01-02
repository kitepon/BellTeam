import assert from 'node:assert/strict'
import test from 'node:test'
import { BotScheduler } from '../src/scheduler.mjs'

const bot = { id: 'bot-owner', project: '/synthetic' }
const connect = { project: 'bellteam', plan: 'p1', task: 't1' }
const schedule = { id: 's-1', name: 'ci check', kind: 'interval_hours', command: 'synthetic', connect, enabled: true, revision: 3,
  intervalHours: 1, startHour: 0, endHour: 23, minute: 0, lastRunAt: null, nextRunAt: '2026-11-15T00:00:00.000Z' }

// facade answers: show -> the lane; resolve/remove -> `answer`.
function harness({ outcome, answer = { exitCode: 0, result: { unchanged: false } }, lane = 'bot-lane', lattice = true, stored = schedule, status = 'in-progress', showError }) {
  const sent = [], calls = [], saved = [], shows = [], removed = []
  const facade = { run: async input => {
    if (input.args[1] === 'show') {
      shows.push(input)
      return showError ?? { exitCode: 0, result: { task: { lane }, state: { status } } }
    }
    calls.push(input)
    if (answer instanceof Error) throw answer
    return answer
  } }
  const registry = { get: id => id === 'bot-lane' || id === bot.id ? { id } : undefined,
    listSchedules: async () => [stored], setSchedule: async (id, input) => { saved.push([id, input]) },
    removeSchedule: async (id, scheduleId) => { removed.push([id, scheduleId]) } }
  const scheduler = new BotScheduler({ registry, messenger: { sendmessage(input) { sent.push(input) } },
    runCommand: async () => outcome, lattice: () => lattice ? facade : null })
  return { scheduler, sent, calls, saved, shows, removed }
}
const done = { code: 0, signal: null, stdout: 'a\nb\nc\nd\ne\nf', stderr: '' }

test('L21 waits once only for add and distinguishes refusal from ambiguous completion', async () => {
  const args = ['todo', 'connect', 'condition', 'add', '--plan', 'p1', '--task', 't1', '--to', 'schedule:s-1', '--reason', schedule.name]
  const calls = []
  let answer
  const scheduler = new BotScheduler({ lattice: () => ({ run(...input) {
    calls.push(input)
    if (answer instanceof Error) throw answer
    return answer
  } }) })
  const run = verbs => scheduler.runLattice(bot.id, connect.project, verbs)
  for (const unchanged of [true, false]) {
    answer = { exitCode: 0, result: { unchanged } }
    assert.deepEqual(await run(args), { ok: true, value: answer })
  }
  for (const [reply, reason, outcome] of [
    [{ exitCode: 2, result: { code: 'INVALID', next_action: 'link the wait' } }, 'INVALID', 'not_accepted'],
    [new Error('unavailable', { cause: 'CHILD_NOT_ACCEPTED' }), 'unavailable', 'not_accepted'],
    [new Error('transport'), 'transport', 'unknown'],
    [null, 'LATTICE_RESULT_MISSING', 'unknown'],
    [{ exitCode: null, result: { code: 'LATTICE_WRITE_PENDING' } }, 'LATTICE_WRITE_PENDING', 'unknown'],
  ]) {
    answer = reply
    // A refusal keeps Lattice's answer: the set_schedule caller is told its next_action.
    assert.deepEqual(await run(args), { ok: false, reason, outcome, ...(reply?.exitCode === 2 && { value: reply }) })
  }
  assert.equal(calls.length, 7)
  for (const call of calls) assert.deepEqual(call, [{ from: bot.id, projectId: connect.project, args }, { waitForCompletion: true }])
  scheduler.lattice = null
  assert.deepEqual(await run(args), { ok: false, reason: 'LATTICE_UNAVAILABLE', outcome: 'not_accepted' })
})

test('L21 reads keep the one-argument facade call; every write waits for completion', async () => {
  const calls = []
  const scheduler = new BotScheduler({ lattice: () => ({ run(...input) { calls.push(input); return { exitCode: 0 } } }) })
  for (const args of [['todo', 'show'], ['todo', 'connect', 'condition', 'resolve'], ['todo', 'connect', 'condition', 'remove']]) {
    await scheduler.runLattice(bot.id, connect.project, args)
    const [params, options] = calls.pop()
    assert.deepEqual(params, { from: bot.id, projectId: connect.project, args })
    assert.deepEqual(options, args[1] === 'show' ? undefined : { waitForCompletion: true })
  }
})

test('a scheduler tick expires connected and result polling before their next run', async () => {
  const deadline = '2026-11-15T01:00:00.000Z'
  const { connect: _, ...unconnected } = schedule
  for (const [waiting, target] of [
    [{ ...schedule, template: { kind: 'pr-merged', params: { repo: 'o/r', number: '5' }, until: deadline } }, 'bot-lane'],
    [{ ...unconnected, notify: 'result', until: deadline }, bot.id],
  ]) {
    let stored = { ...waiting, nextRunAt: '2026-11-15T09:00:00.000Z' }
    const { scheduler, sent, calls } = harness({ stored })
    const operations = []
    Object.assign(scheduler.registry, {
      refresh: async () => {},
      values: () => [bot],
      listSchedules: async () => [stored],
      claimDue: async () => { operations.push('claim') },
      setSchedule: async (_id, update) => {
        operations.push('disable')
        stored = { ...stored, ...update, revision: stored.revision + 1 }
      },
    })
    scheduler.runCommand = async () => { operations.push('spawn'); return done }
    scheduler.now = () => new Date('2026-11-15T00:59:59.999Z')
    await scheduler.runDue(scheduler.now())
    assert.deepEqual([operations, sent], [[], []])
    await scheduler.runDue(new Date(deadline))
    await Promise.all([...scheduler.commandJobs].map(job => job.completion))
    await scheduler.runDue(new Date(deadline))
    assert.deepEqual(operations, ['disable'])
    assert.equal(stored.enabled, false)
    assert.deepEqual(calls, [])
    assert.deepEqual(sent.map(message => message.target), [target])
  }
})

test('exit 0 resolves the connection, disables the schedule and sends no message', async () => {
  const { scheduler, sent, calls, saved } = harness({ outcome: done })
  await scheduler.runCommandSchedule(bot, schedule)
  assert.deepEqual(calls, [{ from: bot.id, projectId: 'bellteam', args: ['todo', 'connect', 'condition', 'resolve', '--plan', 'p1', '--task', 't1', '--to', 'schedule:s-1', '--message', 'b\nc\nd\ne\nf'] }])
  assert.deepEqual(sent, [])
  assert.equal(saved.length, 1)
  assert.equal(saved[0][1].enabled, false)
  assert.equal(saved[0][1].id, 's-1')
  assert.equal(Object.hasOwn(saved[0][1], 'nextRunAt'), false)
})

test('an edited schedule (newer revision) or an already disabled one is not disabled again', async () => {
  for (const stored of [{ ...schedule, revision: 4 }, { ...schedule, enabled: false }]) {
    const { scheduler, saved } = harness({ outcome: done, stored })
    await scheduler.runCommandSchedule(bot, schedule)
    assert.deepEqual(saved, [])
  }
})

test('exit 75 touches nothing', async () => {
  const { scheduler, sent, calls, saved } = harness({ outcome: { code: 75, signal: null, stdout: 'not yet', stderr: '' } })
  await scheduler.runCommandSchedule(bot, schedule)
  assert.deepEqual([calls, sent, saved], [[], [], []])
})

test('exit 75 on a once schedule is a failure: it is never checked again', async () => {
  const once = { ...schedule, kind: 'once', enabled: false }
  const { scheduler, sent } = harness({ outcome: { code: 75, signal: null, stdout: 'not yet', stderr: '' }, stored: once })
  await scheduler.runCommandSchedule(bot, once)
  assert.deepEqual(sent.map(({ target }) => target), ['bot-lane'])
})

test('failure notifies the lane Bot only, keeps the connection and disables the schedule', async () => {
  for (const outcome of [{ code: 1, signal: null, stdout: '', stderr: 'gh failed' }, { code: null, signal: 'SIGKILL', stdout: '', stderr: '' }]) {
    const { scheduler, sent, calls, saved, shows } = harness({ outcome })
    await scheduler.runCommandSchedule(bot, schedule)
    assert.deepEqual([calls, shows.length], [[], 2])
    assert.deepEqual(sent.map(({ from, target }) => ({ from, target })), [{ from: 'scheduler', target: 'bot-lane' }])
    assert.ok(sent[0].message.includes('[BellTeam schedule s-1]') && sent[0].message.includes('p1/t1') && sent[0].message.includes('接続'))
    assert.equal(saved.length, 1)
  }
})

test('a lane that is not a Bot falls back to the schedule owner', async () => {
  for (const lane of ['owner', null]) {
    const { scheduler, sent } = harness({ outcome: { code: 2, signal: null, stdout: '', stderr: 'x' }, lane })
    await scheduler.runCommandSchedule(bot, schedule)
    assert.deepEqual(sent.map(input => input.target), [bot.id])
  }
})

test('a resolve that is pending, unsent, thrown or without a facade gives one lane notice and disables', async () => {
  for (const [answer, lattice] of [
    [{ exitCode: null, result: { code: 'LATTICE_WRITE_PENDING' } }, true],
    [{ exitCode: 1, result: { code: 'CONNECTION_INVALID' } }, true],
    [undefined, false],
  ]) {
    const { scheduler, sent, saved } = harness({ outcome: done, answer, lattice })
    await scheduler.runCommandSchedule(bot, schedule)
    assert.equal(sent.length, 1)
    assert.equal(sent[0].target, lattice ? 'bot-lane' : bot.id)
    assert.ok(sent[0].message.includes('接続の完了を記録できなかった'))
    assert.equal(saved.length, 1)
  }
})

test('an unconnected schedule keeps the existing contract (owner and user, no facade, no disable)', async () => {
  const { connect: _, ...plain } = schedule
  const { scheduler, sent, calls, saved } = harness({ outcome: { code: 1, signal: null, stdout: '', stderr: 'bad' } })
  await scheduler.runCommandSchedule(bot, plain)
  assert.deepEqual(sent.map(({ from, target }) => ({ from, target })), [{ from: 'scheduler', target: bot.id }, { from: bot.id, target: 'user' }])
  assert.deepEqual([calls, saved], [[], []])
})

test('releaseConnection removes the connection as the owner Bot and notifies the lane once if that fails', async () => {
  const ok = harness({ outcome: done })
  await ok.scheduler.releaseConnection(bot.id, schedule)
  assert.deepEqual(ok.calls, [{ from: bot.id, projectId: 'bellteam', args: ['todo', 'connect', 'condition', 'remove', '--plan', 'p1', '--task', 't1', '--to', 'schedule:s-1', '--reason', 'schedule removed'] }])
  assert.deepEqual(ok.sent, [])
  const failed = harness({ outcome: done, answer: { exitCode: 1, result: { code: 'LATTICE_INVALID' } } })
  await failed.scheduler.releaseConnection(bot.id, schedule)
  assert.deepEqual(failed.sent.map(input => input.target), ['bot-lane'])
  const gone = harness({ outcome: done, answer: { exitCode: 1, result: { code: 'CONNECTION_INVALID', detail: { reason: 'connection_not_found' } } } })
  await gone.scheduler.releaseConnection(bot.id, schedule)
  assert.deepEqual(gone.sent, [])
})

test('a done, retired or missing task: no run, no notice, the schedule is removed once', async () => {
  for (const extra of [{ status: 'done' }, { status: 'retired' }, { showError: { exitCode: 1, result: { code: 'NOTE_TASK_NOT_FOUND' } } }]) {
    let ran = 0
    const { scheduler, sent, calls, saved, removed } = harness({ outcome: done, ...extra })
    scheduler.runCommand = async () => { ran++; return done }
    await scheduler.runCommandSchedule(bot, schedule)
    assert.deepEqual([ran, sent, calls, saved, removed], [0, [], [], [], [[bot.id, 's-1']]])
  }
})

test('an open task or an unreadable one runs the command; an edited schedule is not removed', async () => {
  for (const extra of [{ status: 'in-progress' }, { status: 'pending' }, { showError: { exitCode: 1, result: { code: 'LATTICE_INVALID' } } }, { lattice: false }]) {
    let ran = 0
    const { scheduler, removed } = harness({ outcome: done, ...extra })
    scheduler.runCommand = async () => { ran++; return { code: 75, signal: null, stdout: '', stderr: '' } }
    await scheduler.runCommandSchedule(bot, schedule)
    assert.deepEqual([ran, removed], [1, []])
  }
  const edited = harness({ outcome: done, status: 'done', stored: { ...schedule, revision: 4 } })
  await edited.scheduler.runCommandSchedule(bot, schedule)
  assert.deepEqual(edited.removed, [])
})

test('an expired template/until deadline on a connected schedule skips command execution, disables once, and notifies the lane Bot', async () => {
  const expiring = { ...schedule, template: { kind: 'pr-merged', params: { repo: 'o/r', number: '5' }, until: '2026-11-15T01:00:00.000Z' } }
  let ran = 0
  const { scheduler, sent, calls, saved } = harness({ outcome: { code: 75, signal: null, stdout: '', stderr: '' }, stored: expiring })
  scheduler.now = () => new Date('2026-11-15T01:00:00.000Z')
  scheduler.runCommand = async () => { ran++; return { code: 75, signal: null, stdout: '', stderr: '' } }
  await scheduler.runCommandSchedule(bot, expiring)
  assert.equal(ran, 0)
  assert.deepEqual(calls, [])
  assert.equal(saved.length, 1)
  assert.equal(saved[0][1].enabled, false)
  assert.deepEqual(sent.map(({ from, target }) => ({ from, target })), [{ from: 'scheduler', target: 'bot-lane' }])
  assert.ok(sent[0].message.includes('deadline passed: 2026-11-15T01:00:00.000Z'))
})

test('expired connected schedule does not emit a false stop notice when disable fails, and retries cleanly on next tick', async () => {
  let stored = { ...schedule, revision: 1, template: { kind: 'pr-merged', params: { repo: 'o/r', number: '5' }, until: '2026-11-15T01:00:00.000Z' } }
  let spawned = 0, failDisable = true
  const sent = []
  const scheduler = new BotScheduler({
    registry: {
      get: id => id === 'bot-lane' ? { id } : null,
      listSchedules: async () => [stored],
      setSchedule: async (_id, input) => {
        if (failDisable) throw new Error('TRANSIENT_WRITE_ERROR')
        stored = { ...stored, ...input, revision: stored.revision + 1 }
        return stored
      },
    },
    messenger: { sendmessage: async value => { sent.push(value) } },
    runCommand: async () => { spawned += 1; return { code: 75, signal: null, stdout: '', stderr: '' } },
    lattice: () => ({ run: async () => ({ exitCode: 0, result: { task: { lane: 'bot-lane' }, state: { status: 'open' } } }) }),
    now: () => new Date('2026-11-15T02:00:00.000Z'),
  })
  await scheduler.runCommandSchedule(bot, stored)
  assert.equal(spawned, 0)
  assert.equal(stored.enabled, true)
  assert.equal(sent.length, 0)

  failDisable = false
  await scheduler.runCommandSchedule(bot, stored)
  assert.equal(spawned, 0)
  assert.equal(stored.enabled, false)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].target, 'bot-lane')
  assert.match(sent[0].message, /この予定は止めた/u)
})

test('expired connected schedule whose stop notice fails is re-enabled so the next tick notifies again', async () => {
  let stored = { ...schedule, revision: 1, template: { kind: 'pr-merged', params: { repo: 'o/r', number: '5' }, until: '2026-11-15T01:00:00.000Z' } }
  let failSend = true
  const sent = []
  const scheduler = new BotScheduler({
    registry: {
      get: id => id === 'bot-lane' ? { id } : null,
      listSchedules: async () => [stored],
      setSchedule: async (_id, input) => { stored = { ...stored, ...input, revision: stored.revision + 1 }; return stored },
    },
    messenger: { sendmessage: async value => { if (failSend) throw new Error('MESSENGER_DOWN'); sent.push(value) } },
    runCommand: async () => ({ code: 75, signal: null, stdout: '', stderr: '' }),
    lattice: () => ({ run: async () => ({ exitCode: 0, result: { task: { lane: 'bot-lane' }, state: { status: 'open' } } }) }),
    now: () => new Date('2026-11-15T02:00:00.000Z'),
  })
  await assert.rejects(scheduler.runCommandSchedule(bot, stored), /MESSENGER_DOWN/)
  assert.equal(stored.enabled, true)
  failSend = false
  await scheduler.runCommandSchedule(bot, stored)
  assert.equal(stored.enabled, false)
  assert.equal(sent.length, 1)
})

test('manual run-now of a connected once schedule disables before announcing stop and does not lie when disable fails', async () => {
  const onceBase = {
    id: 's-once', name: 'once-wait', kind: 'once', at: '2099-01-01T00:00:00.000Z',
    command: 'exit 1', connect: { project: 'bellteam', plan: 'p1', task: 't1' }, enabled: true, revision: 1,
  }
  let stored = { ...onceBase }
  let failDisable = true
  const sent = []
  const scheduler = new BotScheduler({
    registry: {
      refresh: async () => {},
      get: id => id === bot.id ? bot : id === 'bot-lane' ? { id } : null,
      listSchedules: async () => [stored],
      setSchedule: async (_id, input) => {
        if (failDisable) throw new Error('TRANSIENT_WRITE_ERROR')
        stored = { ...stored, ...input, revision: stored.revision + 1 }
        return stored
      },
    },
    messenger: { sendmessage: async value => { sent.push(value) } },
    runCommand: async () => ({ code: 1, signal: null, stdout: '', stderr: 'boom' }),
    lattice: () => ({ run: async () => ({ exitCode: 0, result: { task: { lane: 'bot-lane' }, state: { status: 'open' } } }) }),
  })

  // Manual run-now with disable failure: schedule stays enabled and no false stop notice is sent.
  await scheduler.runBotSchedule(bot.id, onceBase.id)
  await Promise.all([...scheduler.commandJobs].map(job => job.completion))
  assert.equal(stored.enabled, true)
  assert.equal(sent.length, 0)

  // Manual run-now with disable success: schedule is disabled and lane is notified.
  failDisable = false
  await scheduler.runBotSchedule(bot.id, onceBase.id)
  await Promise.all([...scheduler.commandJobs].map(job => job.completion))
  assert.equal(stored.enabled, false)
  assert.equal(sent.length, 1)
  assert.match(sent[0].message, /この予定は止めた/u)

  // Manual run-now on an already-disabled once schedule announces accurate stopped state.
  await scheduler.runBotSchedule(bot.id, onceBase.id)
  await Promise.all([...scheduler.commandJobs].map(job => job.completion))
  assert.equal(stored.enabled, false)
  assert.equal(sent.length, 2)
  assert.match(sent[1].message, /この予定は停止中のまま/u)
})

test('releaseConnection remembers only schedules removed by their own Bot, for one day, bounded', async () => {
  let clock = Date.parse('2026-12-16T00:00:00Z')
  const h = harness({ outcome: done })
  h.scheduler.now = () => new Date(clock)
  await h.scheduler.releaseConnection(bot.id, { ...schedule, id: 'self' }, undefined, bot.id)
  await h.scheduler.releaseConnection(bot.id, { ...schedule, id: 'owner' }, undefined, 'owner')
  await h.scheduler.releaseConnection(bot.id, { ...schedule, id: 'system' }, undefined, 'system')
  await h.scheduler.releaseConnection(bot.id, { ...schedule, id: 'unknown' })
  await h.scheduler.releaseConnection(bot.id, { ...schedule, id: 'other-bot' }, undefined, 'bot-other')
  assert.deepEqual(h.scheduler.selfRemovedIds(), ['self'])
  clock += 24 * 60 * 60 * 1000 + 1
  assert.deepEqual(h.scheduler.selfRemovedIds(), [])
  for (let i = 0; i < 1100; i++) await h.scheduler.releaseConnection(bot.id, { ...schedule, id: 's' + i }, undefined, bot.id)
  assert.equal(h.scheduler.selfRemovedIds().length, 1000)
})
