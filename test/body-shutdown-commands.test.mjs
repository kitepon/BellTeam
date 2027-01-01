import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ProcessWaitHost } from '../src/members/process-waits.mjs'
import { BotScheduler, runShellCommand } from '../src/scheduler.mjs'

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

const noSend = { sendmessage: async () => assert.fail('no send') }

test('interruptCommands confirms a connected schedule that never ran a process', async () => {
  let answer
  const scheduler = new BotScheduler({ registry: { listSchedules: async () => [] }, messenger: noSend, runCommand: async () => assert.fail('no run') })
  scheduler.runLattice = () => new Promise(resolve => { answer = resolve })
  const done = scheduler.runCommandSchedule(bot, { id: 's', command: 'true', connect })
  const interrupted = scheduler.interruptCommands()
  answer({ ok: true, value: { result: { state: { status: 'done' } } } })
  assert.equal(await interrupted, true)
  await done
})

test('interruptCommands during the post-command notice confirms the stop', async () => {
  let refuse
  const scheduler = new BotScheduler({ registry: {}, messenger: { sendmessage: () => new Promise((_, reject) => { refuse = reject }) },
    runCommand: async () => ({ code: 0, signal: null, stdout: 'ok', stderr: '' }) })
  scheduler.runCommandSchedule(bot, { id: 's', command: 'true', notify: 'result' }).catch(() => {})
  while (!refuse) await turn()
  const interrupted = scheduler.interruptCommands()
  refuse(new Error('unsent'))
  assert.equal(await interrupted, true)
})

for (const body of [{ prompt: 'x' }, { command: 'true' }]) test(`a ${Object.keys(body)[0]} claim resolving after shutdownCommands sends nothing and keeps the once due`, async () => {
  let claim, stored = { id: 's', kind: 'once', ...body, enabled: true, nextRunAt: new Date(0).toISOString() }
  const scheduler = new BotScheduler({ messenger: noSend, runCommand: async () => assert.fail('no run'), registry: {
    refresh: async () => {}, values: () => [bot], get: () => bot,
    listSchedules: async () => [stored],
    claimDue: () => new Promise(resolve => { claim = () => { stored = { ...stored, enabled: false }; resolve(stored) } }),
    setSchedule: async (_, input) => { stored = { ...stored, ...input } },
  } })
  const run = scheduler.runDue()
  while (!claim) await turn()
  await scheduler.shutdownCommands()
  claim()
  await run
  assert.equal(scheduler.commandJobs.size, 0)
  assert.equal(stored.enabled, true)
  await assert.rejects(scheduler.runBotSchedule(bot.id, 's'), { code: 'BODY_STOPPING' })
})

test('an aborted command settles while a process outside its group holds the pipes', { skip: process.platform === 'win32', timeout: 120_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'pipe-holder-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const marker = join(root, 'pid')
  const controller = new AbortController()
  // The holder outlives the time limit, so the run can only settle if the abort does not wait for its pipes.
  const code = "const c=require('node:child_process').spawn('sleep',['300'],{detached:true,stdio:['ignore','inherit','inherit']});const f=require('node:fs');f.writeFileSync('pid.tmp',String(c.pid));f.renameSync('pid.tmp','pid');setTimeout(()=>{},300000)"
  const run = runShellCommand({ command: `"${process.execPath}" -e "${code}"`, cwd: root, signal: controller.signal })
  let pid
  while (!pid) { pid = Number(await readFile(marker, 'utf8').catch(() => '')); await new Promise(resolve => setTimeout(resolve, 20)) }
  controller.abort()
  const result = await run
  process.kill(pid, 'SIGKILL')
  assert.equal(result.stopConfirmed, true)
})
