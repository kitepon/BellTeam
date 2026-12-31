// Hosting of the seat-clones child: the real manager behind the real IPC, and the seat MCP entrance (SC3, SC7).
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

import { createBellTeamServer } from '../src/http-server.mjs'
import { openSendGate } from '../src/conversation/send-gate.mjs'
import { createSeatClonesDispatcher } from '../src/seat-clones-dispatcher.mjs'
import { createSeatClonesChildChannel, createSeatClonesParentChannel } from '../src/seat-clones-ipc.mjs'
import { createActiveCounts, createCloneWorkspacePort, createSeatClonesEffects, createSeatClonesFacade } from '../src/seat-clones-parent.mjs'
import { createChildPorts } from '../src/seat-clones/child-ports.mjs'
import { createCloneManager } from '../src/seat-clones/manager.mjs'
import { SEAT_HEADER, bindAskerSeat, createSeatMcp, resolveCloneSeat } from '../src/seat-mcp.mjs'

const temp = async t => {
  const dir = await mkdtemp(join(tmpdir(), 'seat-clones-child-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test('the manager runs in the child and reaches every neighbor through Body effects', async t => {
  const dir = await temp(t)
  const project = join(dir, 'bot-a')
  await mkdir(project)
  const bot = { id: 'bot-a', project, harness: 'claude-machine', model: 'm1' }
  const bots = new Map([[bot.id, bot]])
  bots.refresh = async () => {}
  const launches = [], starts = []
  const transport = {
    onCloneTurn: async () => {},
    runClone: async input => { launches.push(input); return { accepted: true } },
    cloneStatus: async () => ({ state: 'live', turn: 'working' }),
    stopClone: async () => ({ result: 'absent' }),
  }
  const ends = [new EventEmitter(), new EventEmitter()]
  ends.forEach((end, i) => Object.assign(end, { connected: true, disconnect() { this.connected = false },
    send: (message, done) => { setImmediate(() => ends[1 - i].emit('message', structuredClone(message))); done?.(); return true } }))
  const generation = 'test:1'
  const activeCounts = createActiveCounts()
  const changes = []
  activeCounts.watch(botIds => changes.push(botIds))
  const channel = createSeatClonesParentChannel(ends[0], { generation, onEffect: createSeatClonesEffects({ bots, transport,
    lattice: () => ({ tasksState: async ({ taskKeys }) => ({ states: Object.fromEntries(taskKeys.map(key => [key, { status: 'ready', openWait: 'none', holderSession: null }])) }),
      tasksStart: async input => { starts.push(input); return { started: true } } }),
    processWaits: () => ({ cancelClone: async () => ({ stopConfirmed: true }) }), conversation: {}, workspace: createCloneWorkspacePort({ bots }), activeCounts }) })
  createSeatClonesChildChannel({ event: ends[1], versionId: null, dispatcher: createSeatClonesDispatcher({ createManager: ({ paused, effect }) =>
    createCloneManager({ stateFile: join(dir, 'state.json'), paused, log: () => {}, ...createChildPorts(effect) }) }) })
  await channel.control('initialize', { generation, mode: 'bootstrap', paused: false })
  await channel.ready
  await channel.control('resume')
  t.after(() => channel.dispose())
  const facade = createSeatClonesFacade({ controller: { request: channel.request }, transport, activeCounts })

  const { spawnedCloneId } = await facade.dispatch({ botId: 'bot-a', mainRunning: true, nudgePrompt: 'ready tasks', readyTasks: [{ taskKey: 'p/x/1', conflict: 'clear' }] })
  assert.match(spawnedCloneId, /^[0-9a-f]{12}$/u)
  for (let i = 0; i < 200 && !launches.length; i++) await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(launches[0].bot.model, 'm1')
  const sessionName = launches[0].sessionName
  assert.deepEqual(starts, [{ botId: 'bot-a', sessionName, taskKey: 'p/x/1' }])
  const seat = await facade.resolveSession({ sessionName })
  assert.equal(seat.cloneDir, join(project, 'work/.clones', spawnedCloneId))
  assert.equal(existsSync(seat.cloneDir), true)
  await facade.bind({ sessionName, taskKey: 'p/x/1' })
  await facade.confirm({ sessionName, taskKey: 'p/x/1' })
  assert.equal((await facade.leaseOf({ taskKey: 'p/x/1' })).cloneId, spawnedCloneId)
  await facade.sweep()
  assert.deepEqual(facade.activeCounts(), { 'bot-a': 1 })
  assert.deepEqual(changes, [['bot-a']])
  assert.deepEqual(facade.addressableClones(), { 'bot-a': [{ cloneId: spawnedCloneId, number: 1 }] })
  await channel.control('quiesce', {}, 30_000)
})

test('the workspace port runs the CLI as the seat user and only touches clone folders of registered Bots', async t => {
  const dir = await temp(t)
  const bots = new Map([['bot-a', { id: 'bot-a', project: dir }]])
  const runnerFor = project => async (command, args, { input }) => {
    assert.equal(project, dir)
    const run = spawnSync(command, args, { input, encoding: 'utf8' })
    assert.equal(run.status, 0, run.stderr)
    return { stdout: run.stdout }
  }
  const workspace = createCloneWorkspacePort({ bots, runnerFor })
  const cloneDir = join(dir, 'work/.clones/0123456789ab')
  await workspace('createWorkspace', cloneDir, { taskText: 'task' })
  assert.equal((await workspace('capture', cloneDir)).files.length, 0)
  await workspace('remove', cloneDir)
  assert.equal(existsSync(cloneDir), false)
  for (const wrong of [dir, join(dir, 'work'), '/srv/other/work/.clones/0123456789ab'])
    await assert.rejects(workspace('remove', wrong), { code: 'CLONE_WORKSPACE_INVALID' })
})

test('the workspace port joins an identical running capture, queues a different one and rethrows the seat failure', async t => {
  const dir = await temp(t)
  const bots = new Map([['bot-a', { id: 'bot-a', project: dir }]])
  const calls = []
  const workspace = createCloneWorkspacePort({ bots, runnerFor: () => async (command, [, op]) => {
    calls.push(op)
    await new Promise(resolve => setTimeout(resolve, 5))
    return { stdout: JSON.stringify(op === 'remove' ? { ok: false, code: 'EACCES', message: 'denied' } : { ok: true, value: calls.length }) }
  } })
  const cloneDir = join(dir, 'work/.clones/0123456789ab')
  const first = workspace('capture', cloneDir), again = workspace('capture', cloneDir), other = workspace('remove', cloneDir)
  assert.equal(first, again)
  await assert.rejects(other, { code: 'EACCES', message: 'denied' })
  assert.deepEqual(calls, ['capture', 'remove'])
})

test('a starting child rejects as unavailable instead of looking absent', async () => {
  const facade = createSeatClonesFacade({ controller: { request: async () => { throw Object.assign(new Error('x'), { code: 'SEAT_CLONES_NOT_ACCEPTING' }) } }, transport: {} })
  await assert.rejects(facade.held({ botId: 'bot-a' }), { code: 'SEAT_CLONES_UNAVAILABLE', status: 503 })
})

test('seat MCP resolves a clone by the live registry, counts it apart and refuses it only the browser', async t => {
  const session = 'bot-a-clone-0123456789ab'
  const bots = Object.assign(new Map([['bot-a', { id: 'bot-a', name: 'A', project: '/p' }]]), {
    async refresh() {}, async update(id, changes) { return { ...this.get(id), ...changes } },
  })
  let down = false
  const cloneSeat = async name => {
    if (down) throw new Error('restarting')
    return name === session ? { botId: 'bot-a', cloneId: '0123456789ab', cloneNumber: 2, taskKeys: [], cloneDir: '/p/work/.clones/0123456789ab' } : null
  }
  const sent = [], configured = [], relayedAs = []
  const callBridge = () => ({ url: 'http://bridge.invalid/mcp', open: async ({ headers }) => { relayedAs.push(Object.values(headers)); throw new Error('not reached') } })
  const seatMcp = createSeatMcp({ bots, cloneSeat, callBridge, tools: { registry: bots, sendGate: openSendGate,
    deliverMessage: async value => { sent.push(value); return { delivery: 'running' } },
    configure: async (botId, changes) => { configured.push([botId, changes]); return { bot: { id: botId } } },
    configureFromMcp: async () => assert.fail('a clone has no main turn to hand off') } })
  const server = createBellTeamServer({ bots, authorize: async () => true, messenger: {}, transport: {}, store: {}, internal: true, seatMcp, cloneSeat })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const url = `http://127.0.0.1:${server.address().port}/mcp`
  const client = new Client({ name: 'test', version: '0' }, { capabilities: {} })
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { [SEAT_HEADER]: session } } }))
  t.after(() => client.close())
  const call = (name, args) => client.callTool({ name, arguments: args }).catch(error => ({ isError: true, content: [{ text: error.message }] }))
  const ok = async (name, args) => { const result = await call(name, args); assert.equal(result.isError ?? false, false, result.content[0].text) }
  await ok('update_self', { model: 'm' })
  await ok('update_bot', { botId: 'bot-a', name: 'B' })
  assert.deepEqual(configured, [['bot-a', { model: 'm' }]])
  await ok('sendmessage', { target: 'user', message: 'x', image: 'out/a.png' })
  assert.equal(sent[0].image.path, '/p/work/.clones/0123456789ab/out/a.png')
  assert.match((await call('browser_snapshot', {})).content[0].text, /CLONE_MAIN_MUTATION_REFUSED/u)
  const bridged = await fetch(`${url}/call-bridge`, { method: 'POST', headers: { 'content-type': 'application/json', [SEAT_HEADER]: session }, body: '{}' })
  assert.equal((await bridged.json()).error, 'CALL_BRIDGE_UNREACHABLE')
  assert.ok(relayedAs[0].includes('bot-a'))
  assert.equal((await call('get_self', {})).isError ?? false, false)
  assert.equal(seatMcp.callCount('bot-a'), 0)
  assert.ok(seatMcp.callCount(session) > 0)
  const post = name => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', [SEAT_HEADER]: name }, body: '{}' })
  assert.equal((await (await post('bot-a-clone-ffffffffffff')).json()).error, 'BELLTEAM_SEAT_UNRESOLVED')
  const bound = { [Symbol.asyncIterator]: async function* () { yield Buffer.from('{}') }, headers: {} }
  await bindAskerSeat(bound, null, (await resolveCloneSeat(session, bots, cloneSeat)).clone)
  const chunks = []
  for await (const chunk of bound) chunks.push(chunk)
  assert.deepEqual(JSON.parse(Buffer.concat(chunks)).askerSeat, { kind: 'clone', cloneId: '0123456789ab', cloneNumber: 2 })
  down = true
  assert.equal((await post(session)).status, 503)
})

test('without a clone-capable engine nothing is offered, dispatched or watched, and a swapped engine is watched again', async () => {
  let engine = null, watches = 0
  const calls = []
  const facade = createSeatClonesFacade({ engine: () => engine, transport: { onCloneTurn: async () => { watches++ } },
    controller: { request: async method => { calls.push(method); return { openKeys: ['a'], leasedTaskKeys: ['b'] } } } })
  assert.deepEqual(await facade.held({}), { openKeys: [], leasedTaskKeys: ['b'] })
  assert.deepEqual(await facade.dispatch({}), { spawnedCloneId: null })
  await facade.sweep()
  assert.deepEqual([calls, watches], [['held'], 0])
  engine = 'g1'; await facade.sweep(); await facade.sweep()
  engine = 'g2'; await facade.sweep()
  assert.equal(watches, 2)
})
