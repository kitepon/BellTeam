// seat-clones C3: clone identity on process waits, the clone schedule check and the removal order (modules/members/process-waits.md "Seat-clone waits").
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { startMemberRemoval } from '../src/members/deletion.mjs'
import { ProcessWaitHost } from '../src/members/process-waits.mjs'
import { scheduleToolHandlers } from '../src/members/schedules-mcp.mjs'

const connect = { project: 'bellteam', plan: 'p', task: 't' }
const clone = { cloneId: 'aaaaaaaaaaaa', sessionName: 'bot-a-clone-aaaaaaaaaaaa', taskKeys: ['bellteam/p/first', 'bellteam/p/t'], cloneDir: '/proj/work/.clones/aaaaaaaaaaaa' }
const refused = { code: 'CLONE_MAIN_MUTATION_REFUSED', status: 403 }
const tick = () => new Promise(resolve => setImmediate(resolve))

function setup({ add = Promise.resolve({ ok: true, value: {} }) } = {}) {
  const runs = [], sent = []
  const host = new ProcessWaitHost({
    file: join(mkdtempSync(join(tmpdir(), 'pwc-')), 'pw.json'),
    registry: { get: () => ({ id: 'bot-a', project: '/proj' }) },
    messenger: { sendmessage: async message => { sent.push(message) } },
    runLattice: (from, project, args) => args[3] === 'add' ? add : Promise.resolve({ ok: true, value: {} }),
    runCommand: request => new Promise(resolve => {
      runs.push({ ...request, finish: () => resolve({ code: 0, signal: null, stdout: '', stderr: '' }) })
      request.signal.addEventListener('abort', () => resolve({ code: null, signal: 'SIGTERM', stdout: '', stderr: '', stopConfirmed: true }))
    }),
    log: () => {},
  })
  const start = extra => host.startWait({ ownerId: 'bot-a', name: 'ci', command: 'true', checkAfterMinutes: 5, connect, ...extra })
  return { host, runs, sent, start }
}

test('a clone wait runs in cloneDir with the Bot project env, notifies the clone, and is its own', async () => {
  const s = setup()
  await assert.rejects(s.start({ clone, connect: { ...connect, task: 'other' } }), refused)
  const main = (await s.start()).wait, mine = (await s.start({ clone })).wait
  await tick()
  assert.deepEqual([s.runs[1].cwd, s.runs[1].project, s.runs[0].cwd], [clone.cloneDir, '/proj', '/proj'])
  assert.deepEqual(s.host.list({ ownerId: 'bot-a', clone }).waits.map(wait => wait.id), [mine.id])
  assert.equal(s.host.list({ ownerId: 'bot-a' }).waits.length, 2)
  assert.deepEqual(s.host.readSchedules().map(row => row.cloneId), [undefined, clone.cloneId])
  await assert.rejects(s.host.cancel({ ownerId: 'bot-a', clone, id: main.id }), refused)
  await assert.rejects(s.host.extend({ ownerId: 'bot-a', clone, id: main.id, checkAfterMinutes: 1 }), refused)
  s.runs[1].finish(); await tick(); await tick()
  assert.equal(s.sent[0].target, 'bot-a#' + clone.cloneId)
})

test('cancelClone stops only that clone, even while the connection add is in flight', async () => {
  let added
  const s = setup({ add: new Promise(resolve => { added = resolve }) })
  const starting = s.start({ clone })
  await assert.rejects(s.host.cancelClone({ ownerId: 'bot-a' }), { code: 'PROCESS_WAIT_INVALID' })
  const cancelling = s.host.cancelClone({ ownerId: 'bot-a', cloneId: clone.cloneId })
  added({ ok: true, value: {} })
  assert.deepEqual(await cancelling, { stopConfirmed: true })
  await starting
  assert.equal(s.runs.length, 0, 'the command never ran')
  assert.equal([...s.host.records.values()][0].reason, 'clone_stopped')
  assert.deepEqual(s.sent, [])
})

test('a clone sets and removes only schedules connected to its own task', async () => {
  const stored = [{ id: 'mine', connect }, { id: 'other', connect: { ...connect, task: 'other' } }, { id: 'bare' }], writes = []
  const registry = { get: () => ({}), listSchedules: async () => stored,
    setSchedule: async (botId, input) => (writes.push(input), input), removeSchedule: async (botId, id) => { writes.push(id) } }
  const call = (name, args, caller) => scheduleToolHandlers[name]({ registry, from: 'bot-a', args, clone: caller })
  for (const args of [{ command: 'x' }, { connect: { ...connect, task: 'other' } }, { id: 'other', connect }, { id: 'bare', connect }, { botId: 'bot-b', connect }])
    await assert.rejects(call('set_schedule', args, clone), refused)
  for (const id of ['other', 'bare', 'missing']) await assert.rejects(call('remove_schedule', { id }, clone), refused)
  assert.deepEqual(writes, [])
  await call('set_schedule', { id: 'mine', connect, command: 'x' }, clone)
  await call('remove_schedule', { id: 'mine' }, clone)
  await call('remove_schedule', { id: 'bare' })
  assert.equal(writes.length, 3)
})

async function remove(seatClones, { failRemove = false } = {}) {
  const order = [], logs = []
  let done
  await startMemberRemoval('bot-a', {
    bots: { get: () => ({ id: 'bot-a' }), remove: async () => { order.push('bots.remove'); if (failRemove) throw new Error('disk') } },
    rooms: { removeBot: async () => {} }, transport: { stop: async () => { order.push('transport.stop') } },
    writeLog: line => logs.push(line), onRemoved: () => {}, trackCompletion: completion => { done = completion },
    seatClones: Object.fromEntries(Object.entries(seatClones).map(([name, run]) => [name, async (...args) => { order.push(name); return run(...args) }])),
  })
  await done
  return { order, logs }
}
const clones = stopBot => ({ stopBot, abortBotRemoval: () => {}, removeBot: () => {} })
const confirmed = () => ({ unconfirmedCloneSessions: [], commandsConfirmed: false })

test('removal stops clones before the folder goes, halts on an unconfirmed session and lifts the barrier', async () => {
  assert.deepEqual((await remove(clones(confirmed))).order, ['transport.stop', 'stopBot', 'bots.remove', 'removeBot'])
  assert.deepEqual((await remove(clones(() => ({ unconfirmedCloneSessions: ['bot-a-clone-x'] })))).order, ['transport.stop', 'stopBot', 'abortBotRemoval'])
  assert.deepEqual((await remove(clones(confirmed), { failRemove: true })).order, ['transport.stop', 'stopBot', 'bots.remove', 'abortBotRemoval'])
  const down = await remove(clones(() => { throw new Error('SEAT_CLONES_UNAVAILABLE') }))
  assert.deepEqual(down.order, ['transport.stop', 'stopBot', 'bots.remove', 'removeBot'])
  assert.match(down.logs.join(''), /SEAT_CLONES_UNAVAILABLE/)
})
