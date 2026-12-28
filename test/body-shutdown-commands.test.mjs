import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ProcessWaitHost } from '../src/members/process-waits.mjs'
import { BotScheduler } from '../src/scheduler.mjs'

const connect = { project: 'bellteam', plan: 'p', task: 't' }
const bot = { id: 'bot-a', project: '/proj' }
const registry = { get: id => id === bot.id ? bot : undefined }
const turn = () => new Promise(resolve => setImmediate(resolve))

function setup({ add } = {}) {
  const calls = [], sent = [], runs = []
  const file = join(mkdtempSync(join(tmpdir(), 'pw-')), 'pw.json')
  const messenger = { sendmessage: async m => sent.push(m) }
  const runLattice = async (from, project, args) => {
    calls.push(args[1] === 'show' ? 'show' : args[3])
    if (args[1] === 'show') return { ok: true, value: { result: { task: { lane: bot.id }, state: { status: 'in-progress' } } } }
    return args[3] === 'add' && add ? add : { ok: true, value: {} }
  }
  // A command that ends only when aborted.
  const runCommand = ({ signal }) => new Promise(resolve => {
    runs.push(signal)
    signal.addEventListener('abort', () => resolve({ code: null, signal: 'SIGTERM', stdout: '', stderr: '', stopConfirmed: true }))
  })
  const make = bootId => new ProcessWaitHost({ file, registry, messenger, runLattice, runCommand, bootId, log: () => {}, killGroup: async () => {} })
  const waits = make('boot-1')
  const scheduler = new BotScheduler({ registry, messenger, runCommand, processWaits: () => waits })
  scheduler.runLattice = runLattice
  return { calls, sent, runs, waits, scheduler, make }
}
const start = waits => waits.startWait({ ownerId: bot.id, name: 'ci', command: 'true', checkAfterMinutes: 5, connect })

test('stop kills a running wait without Lattice or notice; the next boot settles it once', async () => {
  const s = setup()
  const { wait } = await start(s.waits)
  await turn()
  await s.scheduler.shutdownCommands()
  await s.waits.tick()
  assert.equal(s.runs[0].aborted, true)
  assert.deepEqual([s.waits.records.get(wait.id).status, s.waits.records.get(wait.id).reason], ['settling', 'body_restarted'])
  assert.deepEqual(s.calls, ['add'])
  assert.equal(s.sent.length, 0)
  const next = s.make('boot-2')
  await next.reconcileBoot(); await next.tick()
  assert.equal(next.records.get(wait.id).status, 'closed')
  assert.equal(s.sent.length, 1)
  assert.equal(s.runs.length, 1)
})

test('a wait still connecting at stop is recorded and never spawned', async () => {
  let answer
  const s = setup({ add: new Promise(resolve => { answer = resolve }) })
  const starting = start(s.waits)
  await s.scheduler.shutdownCommands()
  answer({ ok: true, value: {} })
  assert.equal((await starting).wait.status, 'settling')
  assert.equal(s.runs.length, 0)
})

const later = new Date(Date.now() + 60_000).toISOString()
for (const [name, schedule, notices] of [
  ['once', { kind: 'once', at: later }, 1],
  ['connected once', { kind: 'once', at: later, connect }, 1],
  ['repeating', { kind: 'cron' }, 0],
]) test(`stop aborts a ${name} schedule command (${notices} notice)`, async () => {
  const s = setup()
  const run = s.scheduler.runCommandSchedule(bot, { id: 's1', command: 'true', ...schedule })
  while (!s.runs.length) await turn()
  await s.scheduler.shutdownCommands()
  await run
  assert.equal(s.sent.length, notices)
  if (notices) assert.match(s.sent[0].message, /再実行はしていない/)
  assert.ok(!s.calls.includes('resolve'))
  // A command dispatched after the stop never starts.
  await s.scheduler.runCommandSchedule(bot, { id: 's2', command: 'true', kind: 'cron' })
  assert.equal(s.runs.length, 1)
})
