// seat-clones C3: clone identity on process waits, the clone schedule check and the removal order (modules/members/process-waits.md "Seat-clone waits").
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { startMemberRemoval } from '../src/members/deletion.mjs'
import { ProcessWaitHost } from '../src/members/process-waits.mjs'
import { scheduleToolHandlers } from '../src/members/schedules-mcp.mjs'
import { callMemberTool } from '../src/members/profiles-mcp.mjs'

const connect = { project: 'bellteam', plan: 'p', task: 't' }
const clone = { cloneId: 'aaaaaaaaaaaa', sessionName: 'bot-a-clone-aaaaaaaaaaaa', taskKeys: ['bellteam/p/first', 'bellteam/p/t'], cloneDir: '/proj/work/.clones/aaaaaaaaaaaa' }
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

test('a clone wait on its own task runs in cloneDir with the Bot project env and notifies the clone', async () => {
  const s = setup()
  const main = (await s.start()).wait, mine = (await s.start({ clone })).wait
  await tick()
  assert.deepEqual([s.runs[1].cwd, s.runs[1].project, s.runs[0].cwd], [clone.cloneDir, '/proj', '/proj'])
  assert.deepEqual(s.host.list({ ownerId: 'bot-a', clone }).waits.map(wait => wait.id), [main.id, mine.id])
  assert.deepEqual(s.host.readSchedules().map(row => row.cloneId), [undefined, clone.cloneId])
  await s.host.extend({ ownerId: 'bot-a', clone, id: main.id, checkAfterMinutes: 1 })
  await s.host.cancel({ ownerId: 'bot-a', clone, id: main.id })
  s.runs[1].finish(); await tick(); await tick()
  assert.equal(s.sent.at(-1).target, 'bot-a#' + clone.cloneId)
})

test('a clone wait on a task it does not hold is saved as the main seat\'s and survives the clone', async () => {
  const s = setup()
  await s.start({ clone, connect: { ...connect, task: 'other' } })
  await tick()
  assert.equal(s.runs[0].cwd, '/proj')
  assert.equal('cloneId' in s.host.readSchedules()[0], false)
  assert.deepEqual(await s.host.cancelClone({ ownerId: 'bot-a', cloneId: clone.cloneId }), { stopConfirmed: true })
  s.runs[0].finish(); await tick(); await tick()
  assert.equal(s.sent[0].target, 'bot-a')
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

test('a clone sets and removes schedules under the main seat\'s rules', async () => {
  const writes = []
  const registry = { get: () => ({}), setSchedule: async (botId, input) => (writes.push(botId), input), removeSchedule: async botId => { writes.push(botId) } }
  const call = (name, args) => scheduleToolHandlers[name]({ registry, from: 'bot-a', args, clone })
  await call('set_schedule', { command: 'x' })
  await call('set_schedule', { botId: 'bot-b', connect: { ...connect, task: 'other' } })
  await call('remove_schedule', { id: 'bare' })
  assert.deepEqual(writes, ['bot-a', 'bot-b', 'bot-a'])
})

test('update_user_rules cites only what the Owner told the calling seat', async () => {
  const rows = [
    { id: 'to-main', kind: 'message', direction: 'outgoing', message: 'main order', at: 1 },
    { id: 'to-clone', kind: 'message', direction: 'outgoing', message: 'clone order', at: 2, to_seat: { kind: 'clone', clone_id: clone.cloneId } },
  ]
  const cited = async seat => {
    let instruction
    await callMemberTool({ name: 'update_user_rules', args: { text: 'new' }, from: 'bot-a', clone: seat,
      registry: { get: () => ({ id: 'bot-a' }) }, store: { timeline: async () => rows }, deliverMessage: async () => {},
      userRules: { get: async () => 'old', botUpdate: async (text, meta) => (instruction = meta.instruction, { text }) } })
    return instruction?.messageId
  }
  assert.equal(await cited(undefined), 'to-main')
  assert.equal(await cited(clone), 'to-clone')
  assert.equal(await cited({ ...clone, cloneId: 'bbbbbbbbbbbb' }), undefined)
})

test('set_avatar resolves a clone relative path from its own folder', async () => {
  const cloneDir = mkdtempSync(join(tmpdir(), 'clone-'))
  writeFileSync(join(cloneDir, 'a.png'), 'png')
  const registry = { get: () => ({ id: 'bot-a', project: '/nowhere' }), update: async (id, changes) => (saved = changes, { id }) }
  let saved
  await callMemberTool({ name: 'set_avatar', args: { path: 'a.png' }, from: 'bot-a', registry, clone: { ...clone, cloneDir } })
  assert.equal(saved.avatar, 'data:image/png;base64,' + Buffer.from('png').toString('base64'))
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

test('a terminal clone keeps its cloneId and runs in the Bot project; set_avatar reads the server project, not cloneDir', async () => {
  const s = setup()
  s.host.registry = { get: () => ({ id: 'bot-a', project: '/proj', terminalId: 'mac' }) }
  await s.start({ clone: { ...clone, cloneDir: '/Users/x/bots/bot-a/work/.clones/aaaaaaaaaaaa' } })
  await tick()
  assert.equal(s.runs[0].cwd, '/proj')
  assert.equal(s.host.readSchedules()[0].cloneId, clone.cloneId)
  s.runs[0].finish(); await tick(); await tick()
  assert.equal(s.sent.at(-1).target, 'bot-a#' + clone.cloneId)

  const project = mkdtempSync(join(tmpdir(), 'terminal-bot-'))
  writeFileSync(join(project, 'a.png'), 'png')
  let saved
  const registry = { get: () => ({ id: 'bot-a', project, terminalId: 'mac' }), update: async (_, changes) => { saved = changes; return { id: 'bot-a' } } }
  await callMemberTool({ name: 'set_avatar', args: { path: 'a.png' }, from: 'bot-a', registry, clone: { ...clone, cloneDir: '/Users/x/nowhere' } })
  assert.match(saved.avatar, /^data:image\/png;base64,/)
})
