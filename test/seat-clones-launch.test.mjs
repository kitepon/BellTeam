// Focused tests for on-demand clone launch (p_clone_launch), C4 DM hand-back, and C5 report/planKey/archive rulings.
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createSeatClonesDispatcher } from '../src/seat-clones-dispatcher.mjs'
import { createSeatClonesChildChannel, createSeatClonesParentChannel } from '../src/seat-clones-ipc.mjs'
import { createActiveCounts, createCloneWorkspacePort, createSeatClonesEffects, createSeatClonesFacade } from '../src/seat-clones-parent.mjs'
import { createChildPorts } from '../src/seat-clones/child-ports.mjs'
import { adhocPlanKey, createCloneManager } from '../src/seat-clones/manager.mjs'

const temp = async t => {
  const dir = await mkdtemp(join(tmpdir(), 'seat-clones-launch-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

const makeHarness = async (t, overrides = {}) => {
  const dir = await temp(t)
  const project = join(dir, 'bot-a')
  await mkdir(project, { recursive: true })
  const bot = { id: 'bot-a', project, harness: 'claude-machine', model: 'm1' }
  const order = []
  const stateMap = new Map()
  const launches = [], notes = [], reports = [], returned = [], archived = [], created = [], started = [], released = []
  let failArchiveCount = overrides.failArchiveCount ?? 0
  let runCloneBehavior = overrides.runCloneBehavior ?? (async input => { launches.push(input); return { accepted: true } })
  let statusBehavior = overrides.statusBehavior ?? (async () => ({ state: 'live', turn: 'idle' }))
  let manifestOverride = overrides.manifestOverride ?? { worktrees: [], repositories: [], files: [], skipped: [] }

  const manager = await createCloneManager({
    stateFile: join(dir, 'state.json'),
    paused: overrides.paused ?? false,
    log: () => {},
    members: {
      bot: async id => id === 'bot-a' ? bot : null,
      cancelClone: async () => ({ stopConfirmed: true }),
    },
    lattice: {
      taskStates: async ({ taskKeys }) => ({
        states: Object.fromEntries(taskKeys.map(k => [k, stateMap.get(k) ?? { status: 'in-progress', openWait: 'none', holderSession: launches[0]?.sessionName ?? null }])),
      }),
      taskNote: async input => { order.push('writeNotes'); notes.push(input); return { ok: true } },
      taskStart: async input => { order.push('taskStart'); started.push(input); return overrides.taskStartResult ?? { started: true } },
      taskRelease: async input => { order.push('taskRelease'); released.push(input); return { released: true } },
      taskCreateAdhoc: async input => { order.push('taskCreateAdhoc'); created.push(input); return overrides.createAdhocResult ?? { started: true, taskKey: `${input.botId}/${input.planKey}/run` } },
      taskArchiveAdhoc: async input => {
        order.push('taskArchiveAdhoc')
        if (failArchiveCount > 0) { failArchiveCount--; throw Object.assign(new Error('temp'), { code: 'LATTICE_UNAVAILABLE' }) }
        archived.push(input)
        return { archived: true }
      },
    },
    execution: {
      runClone: runCloneBehavior,
      sendClone: async () => ({ accepted: true }),
      cloneStatus: statusBehavior,
      stopClone: async () => ({ result: 'absent' }),
    },
    conversation: {
      recordCloneTurn: async () => ({ accepted: true }),
      releaseCloneDeliveries: async () => {},
      deliverCloneReport: async input => { order.push('deliverCloneReport'); reports.push(input); return { accepted: true } },
      returnOffloadedDm: async input => { order.push('returnOffloadedDm'); returned.push(input); return { accepted: true } },
    },
    workspace: {
      META: '.bellteam-clone',
      hasArtifacts: m => m.files.length > 0 || m.repositories.length > 0 || (m.skipped?.length ?? 0) > 0,
      retained: m => m.files.length > 0 || m.repositories.length > 0 || (m.skipped?.length ?? 0) > 0,
      createWorkspace: async () => {},
      capture: async () => manifestOverride,
      captureReadOnly: async () => manifestOverride,
      integrate: async (_dir, { manifest }) => ({ worktrees: manifest?.worktrees ?? [], retained: false }),
      recycle: async () => {},
      cleanup: async () => {},
      reclaim: async () => ({ removed: true }),
      list: async () => [],
      keepsFolder: m => m.repositories.length > 0 || (m.skipped?.length ?? 0) > 0,
      looseFiles: m => m.files,
      remove: async () => {},
      probe: async () => ({ ready: true }),
    },
  })
  return { dir, manager, order, stateMap, launches, notes, reports, returned, archived, created, started, released }
}

test('adhocPlanKey stays clean for short safe ids and hashes long or sanitized ids (C5-2)', () => {
  assert.equal(adhocPlanKey('dm_offload', 'abc-123'), 'dm-abc-123')
  assert.equal(adhocPlanKey('manual', 'req-1'), 'manual-req-1')
  const a = adhocPlanKey('manual', 'foo_bar')
  const b = adhocPlanKey('manual', 'foo bar')
  assert.notEqual(a, b)
  assert.match(a, /^manual-foo-bar-[0-9a-f]{8}$/u)
  const longKey = adhocPlanKey('dm_offload', 'x'.repeat(80))
  assert.ok(longKey.length <= 64, `expected <=64, got ${longKey.length}`)
  assert.match(longKey, /^dm-x+-[0-9a-f]{8}$/u)
})

test('launch enforces recursion guard, stop flag, and bot presence', async t => {
  const { manager, created } = await makeHarness(t)
  await assert.rejects(
    manager.launch({ botId: 'bot-a', callerSession: 'bot-a-clone-0123456789ab', origin: 'manual', mode: 'adhoc', adhoc: { requestId: 'r1', title: 'T', prompt: 'P' } }),
    { code: 'CLONE_RECURSION_REFUSED' },
  )
  await assert.rejects(
    manager.launch({ botId: 'bot-a', callerSession: 'bot-a-fork-abc123', origin: 'manual', mode: 'adhoc', adhoc: { requestId: 'r1', title: 'T', prompt: 'P' } }),
    { code: 'CLONE_RECURSION_REFUSED' },
  )
  await assert.rejects(
    manager.launch({ botId: 'bot-missing', origin: 'manual', mode: 'adhoc', adhoc: { requestId: 'r1', title: 'T', prompt: 'P' } }),
    { code: 'BOT_NOT_FOUND' },
  )
  assert.equal(created.length, 0)

  const stopped = await makeHarness(t, { paused: true })
  await assert.rejects(
    stopped.manager.launch({ botId: 'bot-a', origin: 'manual', mode: 'adhoc', adhoc: { requestId: 'r1', title: 'T', prompt: 'P' } }),
    { code: 'AI_STOPPED' },
  )
})

test('adhoc dm_offload launch is idempotent and returns offloaded DM on spawn failure before archive (C4 + C5-3)', async t => {
  const h = await makeHarness(t, {
    runCloneBehavior: async () => { throw Object.assign(new Error('oom'), { code: 'CLONE_LAUNCH_HELD_MEMORY', effect: 'not_started' }) },
  })
  const first = await h.manager.launch({
    botId: 'bot-a', origin: 'dm_offload', mode: 'adhoc',
    adhoc: { requestId: 'del-1', title: 'DM task', prompt: 'handle dm' },
    dmOffload: { deliveryId: 'del-1' },
  })
  assert.equal(first.accepted, true)
  assert.equal(first.adhocPlan, true)
  await h.manager.settled()
  assert.equal(h.released.length, 1)
  assert.equal(h.returned.length, 1)
  assert.equal(h.returned[0].deliveryId, 'del-1')
  assert.equal(h.archived.length, 1)
  assert.equal(h.order.indexOf('returnOffloadedDm') < h.order.indexOf('taskArchiveAdhoc'), true)
})

test('adhoc done skips returnOffloadedDm and forces deliverCloneReport when outFiles or unmerged worktrees exist (C4 + C5-1)', async t => {
  const h = await makeHarness(t, {
    manifestOverride: { worktrees: [], repositories: [], files: [], skipped: [], outFiles: ['report.txt'] },
  })
  const res = await h.manager.launch({
    botId: 'bot-a', origin: 'dm_offload', mode: 'adhoc', reportBack: false,
    adhoc: { requestId: 'del-2', title: 'DM done', prompt: 'do work' },
    dmOffload: { deliveryId: 'del-2' },
  })
  await h.manager.settled()
  h.stateMap.set(res.taskKey, { status: 'done', openWait: 'none', holderSession: res.sessionName, evidence: 'done ok' })
  await h.manager.onCloneTurn({ sessionName: res.sessionName, cloneId: res.cloneId, turnId: 't1', outcome: 'completed', answer: 'finished', at: Date.now() })
  await h.manager.settled()
  assert.equal(h.returned.length, 0)
  assert.equal(h.reports.length, 1)
  assert.equal(h.reports[0].outcome, 'done')
  assert.equal(h.archived.length, 1)
  assert.ok(h.order.indexOf('writeNotes') < h.order.indexOf('deliverCloneReport'))
  assert.ok(h.order.indexOf('deliverCloneReport') < h.order.indexOf('taskArchiveAdhoc'))
})

test('retracted dm_offload retries transient archive failure on tick before cleaning (C4 + C5-3)', async t => {
  const h = await makeHarness(t, { failArchiveCount: 2 })
  const res = await h.manager.launch({
    botId: 'bot-a', origin: 'dm_offload', mode: 'adhoc', reportBack: true,
    adhoc: { requestId: 'del-3', title: 'DM retract', prompt: 'maybe' },
    dmOffload: { deliveryId: 'del-3' },
  })
  await h.manager.settled()
  h.stateMap.set(res.taskKey, { status: 'ready', openWait: 'none', holderSession: null })
  await h.manager.onCloneTurn({ sessionName: res.sessionName, cloneId: res.cloneId, turnId: 't1', outcome: 'completed', answer: 'retracted', at: Date.now() })
  await h.manager.settled()
  assert.equal(h.reports.length, 1)
  assert.equal(h.reports[0].outcome, 'retracted')
  assert.equal(h.returned.length, 1)
  assert.equal(h.returned[0].deliveryId, 'del-3')
  // Archive failed in settle and again in integrate -> stays unarchived until tick retries and succeeds.
  assert.equal(h.archived.length, 0)
  await h.manager.tick()
  assert.equal(h.archived.length, 1)
  assert.ok(h.order.indexOf('writeNotes') < h.order.indexOf('deliverCloneReport'))
  assert.ok(h.order.indexOf('deliverCloneReport') < h.order.indexOf('returnOffloadedDm'))
  assert.ok(h.order.indexOf('returnOffloadedDm') < h.order.indexOf('taskArchiveAdhoc'))
})

test('launch and new effects cross parent/child IPC cleanly', async t => {
  const dir = await temp(t)
  const project = join(dir, 'bot-a')
  await mkdir(project, { recursive: true })
  await writeFile(join(project, 'dummy'), '')
  const bot = { id: 'bot-a', project, harness: 'claude-machine', model: 'm1' }
  const bots = new Map([[bot.id, bot]])
  bots.refresh = async () => {}
  const created = []
  const transport = {
    onCloneTurn: async () => {},
    runClone: async () => ({ accepted: true }),
    cloneStatus: async () => ({ state: 'live', turn: 'working' }),
    stopClone: async () => ({ result: 'absent' }),
  }
  const ends = [new EventEmitter(), new EventEmitter()]
  ends.forEach((end, i) => Object.assign(end, { connected: true, disconnect() { this.connected = false },
    send: (message, done) => { setImmediate(() => ends[1 - i].emit('message', structuredClone(message))); done?.(); return true } }))
  const generation = 'test:launch'
  const activeCounts = createActiveCounts()
  const channel = createSeatClonesParentChannel(ends[0], {
    generation,
    onEffect: createSeatClonesEffects({
      bots, transport, activeCounts,
      lattice: () => ({
        tasksState: async ({ taskKeys }) => ({ states: Object.fromEntries(taskKeys.map(k => [k, { status: 'ready', openWait: 'none', holderSession: null }])) }),
        tasksNote: async () => ({ ok: true }),
        tasksStart: async () => ({ started: true }),
        tasksRelease: async () => ({ released: true }),
        tasksCreateAdhoc: async input => { created.push(input); return { started: true, taskKey: `${input.botId}/${input.planKey}/run` } },
        tasksArchiveAdhoc: async () => ({ archived: true }),
      }),
      processWaits: () => ({ cancelClone: async () => ({ stopConfirmed: true }) }),
      conversation: {
        recordCloneTurn: async () => ({ accepted: true }),
        releaseCloneDeliveries: async () => {},
        deliverCloneReport: async () => ({ accepted: true }),
        returnOffloadedDm: async () => ({ accepted: true }),
      },
      workspace: createCloneWorkspacePort({ bots }),
    }),
  })
  createSeatClonesChildChannel({
    event: ends[1], versionId: null,
    dispatcher: createSeatClonesDispatcher({
      createManager: ({ paused, effect }) => createCloneManager({ stateFile: join(dir, 'state.json'), paused, log: () => {}, ...createChildPorts(effect) }),
    }),
  })
  await channel.control('initialize', { generation, mode: 'bootstrap', paused: false })
  await channel.ready
  await channel.control('resume')
  t.after(() => channel.dispose())
  const facade = createSeatClonesFacade({ controller: { request: channel.request }, transport, activeCounts })
  const res = await facade.launch({
    botId: 'bot-a', origin: 'manual', mode: 'adhoc', reportBack: true,
    adhoc: { requestId: 'ipc-1', title: 'IPC Launch', prompt: 'run via ipc' },
  })
  assert.equal(res.accepted, true)
  assert.equal(created.length, 1)
  assert.equal(created[0].planKey, 'manual-ipc-1')
  const again = await facade.launch({
    botId: 'bot-a', origin: 'manual', mode: 'adhoc', reportBack: true,
    adhoc: { requestId: 'ipc-1', title: 'IPC Launch', prompt: 'run via ipc' },
  })
  assert.equal(again.reused, true)
  assert.equal(again.cloneId, res.cloneId)
  await channel.control('quiesce', {}, 30_000)
})
