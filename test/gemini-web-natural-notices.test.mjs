import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { BotScheduler } from '../src/scheduler.mjs'
import { ProcessWaitHost } from '../src/members/process-waits.mjs'

const gemini = { id: 'bot-g', project: '/synthetic', harness: 'gemini-web' }
const cli = { id: 'bot-c', project: '/synthetic', harness: 'claude' }
const schedule = { id: 'sched-1', name: 'check', command: 'secret-cmd --flag' }
const CLI_LEAK = /\[BellTeam|secret-cmd|終了コード|シグナル|extend_process_wait|cancel_process_wait|list_process_waits|NOTE_TASK/u

async function run(bot, result, sched = schedule) {
  const sent = []
  const scheduler = new BotScheduler({ registry: {}, messenger: { sendmessage(input) { sent.push(input) } }, runCommand: async () => result })
  await scheduler.runCommandSchedule(bot, { ...sched, notify: 'result' })
  return sent
}

test('gemini-web command schedule results and failures are plain sentences; other seats keep the tag', async () => {
  for (const result of [{ code: 0, signal: null, stdout: 'ok', stderr: '' }, { code: 7, signal: null, stdout: '', stderr: 'bad' }, { code: null, signal: 'SIGTERM', stdout: '', stderr: 'bad' }]) {
    const [message] = await run(gemini, result)
    assert.doesNotMatch(message.message, CLI_LEAK)
    assert.ok(message.message.includes('「check」（ID: sched-1）'))
    assert.match((await run(cli, result))[0].message, /^\[BellTeam schedule sched-1\]/u)
  }
  assert.match((await run(gemini, { code: 0, signal: null, stdout: '', stderr: '' }, { ...schedule, name: '' }))[0].message, /名前のない予定/u)
})

test('gemini-web prompt schedule is the bare prompt', async () => {
  for (const [bot, expected] of [[gemini, 'do it\n\n（この予定のID: sched-1）'], [cli, '[BellTeam schedule sched-1] do it']]) {
    const sent = []
    await new BotScheduler({ registry: {}, messenger: { sendmessage(input) { sent.push(input) } } }).dispatchBotSchedule(bot, { id: 'sched-1', prompt: 'do it' })
    assert.equal(sent[0].message, expected)
  }
})

test('connected schedule release and lane notices follow the recipient lane Bot harness', async () => {
  for (const [lane, natural] of [[gemini, true], [cli, false]]) {
    const sent = []
    const scheduler = new BotScheduler({ registry: { get: id => id === lane.id ? lane : undefined },
      messenger: { sendmessage(input) { sent.push(input) } }, lattice: () => ({ run: async ({ args }) => args[1] === 'show' ? { exitCode: 0, result: { task: { lane: lane.id } } } : { exitCode: 1, result: { code: 'NOTE_TASK_NOT_FOUND' } } }) })
    const connect = { project: 'p', plan: 'pl', task: 't' }
    await scheduler.releaseConnection('bot-owner', { id: 'sched-1', name: 'check', command: 'secret-cmd', connect }, undefined, undefined)
    await scheduler.notifyLane('bot-owner', connect, n => n ? '平文' : '[BellTeam schedule sched-1] tagged')
    assert.equal(sent[0].target, lane.id)
    if (natural) { assert.doesNotMatch(sent[0].message, CLI_LEAK); assert.equal(sent[1].message, '平文') }
    else { assert.match(sent[0].message, /^\[BellTeam schedule sched-1\]/u); assert.match(sent[1].message, /tagged/u) }
  }
})

test('gemini-web process-wait notices carry no tag, tool name, exit code or reason code', async () => {
  for (const [bot, natural] of [[gemini, true], [cli, false]]) {
    const sent = []
    const service = new ProcessWaitHost({ file: join(mkdtempSync(join(tmpdir(), 'gw-natural-')), 'waits.json'), registry: { get: () => bot }, messenger: { sendmessage(input) { sent.push(input.message) } }, runLattice: async () => ({ ok: true }) })
    service.save = () => {}
    const base = { id: 'pw-1', name: 'build', ownerId: bot.id, startedAt: '2026-12-17T00:00:00.000Z', checkAfter: '2026-12-17T00:10:00.000Z', leaseCount: 1, tail: 'tail', connect: { project: 'p', plan: 'pl', task: 't' } }
    await service.notifyDecision({ ...base, status: 'needs_decision' })
    for (const extra of [{ terminalOutcome: 'completed' }, { reason: 'body_restarted' }, { reason: 'connect_unknown' }, { reason: 'exit_3' }]) {
      await service.settle({ ...base, ...extra, status: 'settling', settleAction: 'resolve', settleAttempts: 0, latticeDone: true, told: false, endedAt: '2026-12-17T00:05:00.000Z' })
    }
    assert.equal(sent.length, 5)
    // Both seat kinds get the same todo start line, on completion only.
    assert.deepEqual(sent.map(message => message.endsWith('まず Lattice で p/pl/t を todo start してから作業を再開すること。')), [false, true, false, false, false])
    for (const message of sent) natural ? assert.doesNotMatch(message, CLI_LEAK) : assert.match(message, /^\[BellTeam process wait pw-1\]/u)
  }
})
