import assert from 'node:assert/strict'
import { BotScheduler } from '../src/scheduler.mjs'
import { createLatticeFacade } from '../src/lattice-facade.mjs'
import test from 'node:test'
import { createMembersAssembly, syncMembersDocs } from '../src/members-assembly.mjs'
import { MembersAdmission } from '../src/members-admission.mjs'
import { createMembersOwnerAuthorization } from '../src/members-owner-authorization.mjs'

test('assembly uses one gate/controller and dispatches only fixed effects with original capabilities', async () => {
  const gate = new MembersAdmission(), authority = createMembersOwnerAuthorization()
  let hooks, currentBridge = { token: 'private-a' }, callbackContext, projects = 0, cli = 0
  const assembly = createMembersAssembly({ root: '/synthetic', membersAdmission: gate, membersAuthorization: authority,
    diagnostics: { record() {} }, aiterm: {}, settings: { configuration: () => currentBridge }, models: { forHarness: async () => ({ efforts: [], models: [] }) },
    dependencies: () => ({ memory: { async ensureScope() { return { private: true } } } }),
    seatRuntime: {
      async membersProject(method, params) { projects++; assert.equal(method, 'project.claim'); assert.deepEqual(params, { botId: 'bot-test' }); return null },
      async configureMembersHarnesses(read, aiterm, callBridge) { cli++; assert.equal(callBridge(), currentBridge); assert.deepEqual(await read(), ['bot-test']) },
    }, createProcess(options) {
      hooks = options; assert.equal(options.membersAdmission, gate)
      return { async start() {
        const ticket = gate.close(); gate.adopt(ticket, 'current'); options.onGeneration('current')
        const context = { generation: 'current', leaseId: null, rootId: 'initialize', ownerWrite: false, continuation: false }
        for (const record of [{ type: 'snapshot-start', revision: 0 }, { type: 'profile', revision: 0, bot: { id: 'bot-test', name: 'test', harness: 'codex', session: '' } }, { type: 'snapshot-end', revision: 0 }]) await options.onProjection(record, context)
        gate.resume(ticket)
      }, async callback(method, params, context) { callbackContext = context; assert.equal(method, 'profiles.cli'); return { botIds: ['bot-test'] } } }
    } })
  await assembly.controller.start()
  assert.equal(assembly.bots.size, 1); assert.equal(assembly.bots.projectPath('bot-test'), '/synthetic/bots/bot-test')
  assert.throws(() => assembly.bots.projectPath('../other'))
  const lease = gate.enter(), effect = Object.freeze({})
  const context = { generation: 'current', leaseId: lease.leaseId, rootId: 'root', ownerWrite: false, continuation: false, membersLease: lease, membersEffect: effect }
  await hooks.onEffect('project.claim', { botId: 'bot-test' }, context)
  currentBridge = { token: 'private-b' }
  await hooks.onEffect('cli.configure', { botIds: ['stale'] }, context)
  assert.equal(callbackContext.membersLease, lease); assert.equal(callbackContext.membersEffect, effect)
  await assert.rejects(hooks.onEffect('memory.ensureScope', { botId: 'bot-test' }, context), { code: 'MEMBERS_INPUT_INVALID' })
  await assert.rejects(hooks.onEffect('arbitrary.exec', {}, context))
  assert.equal(projects, 1); assert.equal(cli, 1)
  hooks.onState({ available: false }); assert.equal(assembly.projection.snapshot().stale, true)
  gate.finish(lease)
  await assert.rejects(hooks.onEffect('project.claim', { botId: 'bot-test' }, context), { status: 503 })
})

// a153 (BugHub ef83d4ee 11/15 06:15Z): GET /api/rooms got 503 MEMBERS_PROJECTION_INVALID when the exchange's quiesce began while the old
// child was still sending a snapshot: state(quiescing) cleared the pending snapshot and the next record was refused.
test('a153: a planned quiesce keeps the snapshot the old child is still sending; a real loss still clears it', async () => {
  const gate = new MembersAdmission()
  let hooks, ticket
  const assembly = createMembersAssembly({ root: '/synthetic', membersAdmission: gate, membersAuthorization: createMembersOwnerAuthorization(),
    diagnostics: { record() {} }, aiterm: {}, settings: { configuration: () => ({}) }, models: { forHarness: async () => ({ efforts: [], models: [] }) },
    dependencies: () => ({}), createProcess(options) { hooks = options; return { async start() { ticket = gate.close(); gate.adopt(ticket, 'g'); options.onGeneration('g'); gate.resume(ticket) } } } })
  await assembly.controller.start()
  const context = { generation: 'g', leaseId: null, rootId: 'initialize', ownerWrite: false, continuation: false }
  const bot = { id: 'bot-test', name: 'test', harness: 'codex', session: '' }
  await hooks.onProjection({ type: 'snapshot-start', revision: 1 }, context)
  await hooks.onProjection({ type: 'profile', revision: 1, bot }, context)
  hooks.onState({ available: false, phase: 'quiescing' })
  await hooks.onProjection({ type: 'snapshot-end', revision: 1 }, context) // before: MEMBERS_PROJECTION_INVALID
  assert.equal(assembly.projection.snapshot().available, true)
  hooks.onState({ available: false, phase: 'unavailable' })
  assert.equal(assembly.projection.snapshot().available, false)
})

test('docs sync forwards the selected endpoints and only the contracted Members receipt', async () => {
  const input = { botId: 'bot-test', from: 'container', to: 'fixture-terminal' }
  const observedAt = '2026-12-09T10:00:00.000Z'
  const success = { ...input, observedAt, reason: null, sourceExists: true, sourceFiles: 2, skipped: 0,
    written: ['new.md'], same: [], conflicts: [{ path: 'kept.md', reason: 'NOT_A_FILE' }] }
  const unavailable = { ...input, observedAt, reason: 'TERMINAL_UNAVAILABLE', action: 'Connect the terminal' }
  let receipt = success
  const terminals = { docs: { async sync(request) {
    assert.deepEqual(request, input)
    return { ...receipt, providerMetadata: 'outside-members-contract' }
  } } }
  assert.deepEqual(await syncMembersDocs(terminals, input), success)
  receipt = unavailable
  assert.deepEqual(await syncMembersDocs(terminals, input), unavailable)
  await assert.rejects(syncMembersDocs({}, input), { code: 'TERMINALS_UNAVAILABLE', status: 503 })
})

test('docs sync is never dispatched from a profile read pin', async () => {
  const gate = new MembersAdmission()
  const pin = gate.enterReadPin('profile.read')
  let hooks
  createMembersAssembly({ root: '/synthetic', membersAdmission: gate,
    dependencies: () => ({ terminals: { docs: { sync: () => assert.fail('read pin attempted a write') } } }),
    createProcess(options) { hooks = options; return {} },
  })
  await assert.rejects(hooks.onEffect('terminals.docs.sync', { botId: 'bot-test', from: 'container', to: 'fixture-terminal' },
    { generation: pin.generation, membersReadPin: pin }), { code: 'MEMBERS_EFFECT_UNSUPPORTED' })
  gate.finishReadPin(pin)
})

test('the terminal workspace watch refreshes bound profiles, hydrates a new generation, and unsubscribes on close', async () => {
  const gate = new MembersAdmission()
  let hooks, listener, generation, revision = 0, reads = 0
  let projectRoot = '/Users/member/BellTeam/bots/bot-test'
  const publish = (context, root) => {
    const current = ++revision
    hooks.onProjection({ type: 'snapshot-start', revision: current }, context)
    hooks.onProjection({ type: 'profile', revision: current, bot: {
      id: 'bot-test', name: 'test', harness: 'codex', session: '', terminalId: 'mac', projectRoot: root,
    } }, context)
    hooks.onProjection({ type: 'snapshot-end', revision: current }, context)
    return current
  }
  const initialize = name => {
    generation = name
    const ticket = gate.close()
    gate.adopt(ticket, generation)
    hooks.onGeneration(generation)
    publish({ generation, leaseId: null, rootId: 'initialize', ownerWrite: false, continuation: false }, '')
    gate.resume(ticket)
    hooks.onState({ available: true, generation })
  }
  const assembly = createMembersAssembly({
    root: '/synthetic', membersAdmission: gate, membersAuthorization: createMembersOwnerAuthorization(),
    dependencies: () => ({}), diagnostics: { record() {} },
    createProcess(options) {
      hooks = options
      return {
        async request(method, params, { membersReadPin }) {
          reads++
          assert.equal(method, 'profiles.read')
          assert.equal(assembly.projection.snapshot().stale, true)
          gate.assertReadPin(membersReadPin, { method, generation })
          return { revision: publish({
            generation, leaseId: membersReadPin.leaseId, rootId: 'refresh', ownerWrite: false, continuation: false,
          }, projectRoot) }
        },
        close() {},
      }
    },
  })
  initialize('first')
  await assembly.watchTerminalWorkspaces({ watchWorkspaceRoot(callback) {
    listener = callback
    return () => { listener = undefined }
  } })
  assert.equal(assembly.bots.get('bot-test').projectRoot, projectRoot)
  await listener({ terminalId: 'other' })
  assert.equal(reads, 1)
  projectRoot = '/Users/member/New/bots/bot-test'
  await listener({ terminalId: 'mac' })
  assert.equal(assembly.bots.get('bot-test').projectRoot, projectRoot)
  assert.equal(reads, 2)
  initialize('second')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(assembly.bots.get('bot-test').projectRoot, projectRoot)
  assert.equal(reads, 3)
  await assembly.close()
  assert.equal(listener, undefined)
})

// a164 (lattice README L21): the parent adds the Lattice 接続 right after a save that carries `connect`; members never calls Lattice.
test('a164: set_schedule with connect adds the 接続 once, never with the command; a refused add leaves no schedule change', async () => {
  const calls = []
  let added = { exitCode: 0 }, scheduler = null, saveFails = false
  const row = (id, connect, name = 'ci') => ({ id, name, kind: 'cron', expression: '* * * * *', command: 'x', lastRunAt: null, nextRunAt: null, revision: 1, connect })
  const connect = { project: 'bellteam', plan: 'plan-a', task: 'task-b' }
  const assembly = createMembersAssembly({ root: '/synthetic', membersAdmission: new MembersAdmission(), membersAuthorization: createMembersOwnerAuthorization(),
    diagnostics: { record() {} }, aiterm: {}, settings: { configuration: () => ({}) }, models: { forHarness: async () => ({ efforts: [], models: [] }) },
    dependencies: () => ({ scheduler }),
    createProcess: () => ({ async request(method, params) {
      calls.push(method)
      if (method === 'schedules.list') return { schedules: [row('sch-old', connect), row('sch-plain', undefined, '')] }
      if (method === 'schedules.set') {
        if (saveFails) throw Object.assign(new Error('SAVE_FAILED'), { code: 'SAVE_FAILED' })
        return { schedule: row(params.input.id ?? 'sch-new', params.input.connect ?? connect, params.input.name ?? 'ci') }
      }
      return { removed: params.scheduleId }
    } }) })
  const lattice = []
  // Startup window: no scheduler yet -> refused before the save.
  await assert.rejects(assembly.bots.setSchedule('bot-test', { kind: 'cron', command: 'x', connect }), { code: 'SCHEDULE_CONNECT_FAILED' })
  assert.deepEqual(calls, [])
  const facade = createLatticeFacade({ controller: { async request(method, { from, projectId, args }) {
    lattice.push([from, projectId, args]); calls.push('lattice ' + args[3])
    return args[3] === 'add' ? added : { exitCode: 0 }
  } } })
  scheduler = new BotScheduler({ lattice: () => facade })
  const saved = await assembly.bots.setSchedule('bot-test', { kind: 'cron', command: 'x', connect })
  assert.equal(saved.id, 'sch-new')
  assert.deepEqual(lattice.at(-1), ['bot-test', 'bellteam', ['todo', 'connect', 'condition', 'add', '--plan', 'plan-a', '--task', 'task-b', '--to', 'schedule:sch-new', '--reason', 'ci']])
  lattice.length = 0; calls.length = 0
  await assembly.bots.setSchedule('bot-test', { id: 'sch-old', enabled: false }) // the scheduler's own disable: no connect in the input
  await assembly.bots.setSchedule('bot-test', { id: 'sch-old', kind: 'cron', command: 'x', connect }) // an editor echoing the same connect back: Lattice would reopen a settled 接続
  assert.deepEqual(lattice, [])
  calls.length = 0; added = { exitCode: null, result: { code: 'LATTICE_WRITE_PENDING' } }
  await assert.rejects(assembly.bots.setSchedule('bot-test', { kind: 'cron', command: 'x', connect }), { code: 'SCHEDULE_CONNECT_FAILED', message: /LATTICE_WRITE_PENDING.*schedule:sch-new/ })
  assert.deepEqual(calls, ['schedules.set', 'lattice add'])
  calls.length = 0; added = { exitCode: 1, result: { code: 'LATTICE_CONNECTION_SEMANTIC_REJECTED', next_action: 'drop the wait' } }
  await assert.rejects(assembly.bots.setSchedule('bot-test', { kind: 'cron', command: 'x', connect }), { code: 'SCHEDULE_CONNECT_FAILED', next_action: 'drop the wait', message: /drop the wait/ })
  assert.deepEqual(calls, ['schedules.set', 'lattice add', 'schedules.remove'])
  // An update that adds `connect` adds first: a refusal saves nothing. The reason is the name, never the command.
  const update = { id: 'sch-plain', kind: 'cron', command: 'secret --token=1', connect }
  calls.length = 0; lattice.length = 0
  await assert.rejects(assembly.bots.setSchedule('bot-test', update), { code: 'SCHEDULE_CONNECT_FAILED', next_action: 'drop the wait' })
  assert.deepEqual(calls, ['schedules.list', 'lattice add'])
  assert.equal(lattice.at(-1)[2].at(-1), 'command schedule')
  calls.length = 0; added = { exitCode: 0 }
  await assembly.bots.setSchedule('bot-test', { ...update, name: 'store review' })
  assert.deepEqual(calls, ['schedules.list', 'lattice add', 'schedules.set'])
  assert.equal(lattice.at(-1)[2].at(-1), 'store review')
  calls.length = 0; saveFails = true
  await assert.rejects(assembly.bots.setSchedule('bot-test', update), { code: 'SAVE_FAILED' })
  assert.deepEqual(calls, ['schedules.list', 'lattice add', 'schedules.set', 'lattice remove'])
  calls.length = 0; saveFails = false; added = { exitCode: null, result: { code: 'LATTICE_WRITE_PENDING' } }
  await assert.rejects(assembly.bots.setSchedule('bot-test', update), { code: 'SCHEDULE_CONNECT_FAILED', message: /schedule:sch-plain retained/ })
  assert.deepEqual(calls, ['schedules.list', 'lattice add', 'schedules.set'])
})

test('schedules.connectionRemoved releases as the scheduler, so its notice is not refused as the removing Bot', async () => {
  const gate = new MembersAdmission(), seen = []
  let hooks, scope = { actor: { kind: 'bot', botId: 'bot-test' } }
  const within = async (next, operation) => { const before = scope; scope = next; try { return await operation() } finally { scope = before } }
  const conversationAssembly = { run: (actor, operation, parent) => within({ actor, parent }, operation),
    memberEffect: (context, operation) => within(scope, () => operation('captured-operation')) }
  const assembly = createMembersAssembly({ root: '/synthetic', membersAdmission: gate, membersAuthorization: createMembersOwnerAuthorization(),
    diagnostics: { record() {} }, aiterm: {}, settings: { configuration: () => ({}) }, models: { forHarness: async () => ({ efforts: [], models: [] }) },
    dependencies: () => ({ conversationAssembly, scheduler: { releaseConnection: async (botId, schedule, operationContext) => { seen.push([scope.actor.kind, scope.parent.operationContext, operationContext]) } } }),
    createProcess(options) { hooks = options; return { async start() { const ticket = gate.close(); gate.adopt(ticket, 'current'); options.onGeneration('current'); gate.resume(ticket) } } } })
  await assembly.controller.start()
  const lease = gate.enter()
  const context = { generation: 'current', leaseId: lease.leaseId, rootId: 'root', ownerWrite: false, continuation: false, membersLease: lease, membersEffect: Object.freeze({}) }
  const schedule = { id: 'sch-1', name: 'ci', command: 'x', connect: { project: 'bellteam', plan: 'plan-a', task: 'task-b' } }
  await hooks.onEffect('schedules.connectionRemoved', { botId: 'bot-test', schedule, removedBy: 'bot-test' }, context)
  assert.deepEqual(seen, [['scheduler', 'captured-operation', 'captured-operation']])
  gate.finish(lease)
})

test('a164: the effect schedules.connectionRemoved calls the parent scheduler once and answers nothing', async () => {
  const gate = new MembersAdmission(), released = []
  let hooks
  const assembly = createMembersAssembly({ root: '/synthetic', membersAdmission: gate, membersAuthorization: createMembersOwnerAuthorization(),
    diagnostics: { record() {} }, aiterm: {}, settings: { configuration: () => ({}) }, models: { forHarness: async () => ({ efforts: [], models: [] }) },
    dependencies: () => ({ scheduler: { releaseConnection: async (botId, schedule) => { released.push([botId, schedule.id]) } } }),
    createProcess(options) { hooks = options; return { async start() { const ticket = gate.close(); gate.adopt(ticket, 'current'); options.onGeneration('current'); gate.resume(ticket) } } } })
  await assembly.controller.start()
  const lease = gate.enter()
  const context = { generation: 'current', leaseId: lease.leaseId, rootId: 'root', ownerWrite: false, continuation: false, membersLease: lease, membersEffect: Object.freeze({}) }
  const schedule = { id: 'sch-1', name: 'ci', command: 'x', connect: { project: 'bellteam', plan: 'plan-a', task: 'task-b' } }
  assert.equal(await hooks.onEffect('schedules.connectionRemoved', { botId: 'bot-test', schedule }, context), undefined)
  assert.deepEqual(released, [['bot-test', 'sch-1']])
  await assert.rejects(hooks.onEffect('schedules.connectionRemoved', { botId: 'bot-test', schedule: { ...schedule, connect: { project: 'x' } } }, context), { code: 'MEMBERS_INPUT_INVALID' })
  gate.finish(lease)
})
