import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createExecutionDispatcher, EXECUTION_STATE_COMPATIBILITY } from '../src/execution-dispatcher.mjs'
import { createExecutionGeneration } from '../src/execution-generation.mjs'
import { AitermTransport } from '../src/aiterm-transport.mjs'
import { MembersAdmission } from '../src/members-admission.mjs'

const deferred = () => { let resolve; const promise = new Promise(yes => { resolve = yes }); return { promise, resolve } }
const until = async (check, what) => { for (let n = 0; n < 400; n++) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 5)) } assert.fail(`timeout: ${what}`) }
const settle = () => new Promise(resolve => setTimeout(resolve, 50))
const receiptFor = session => ({ mode: 'agent_dispatch', session_id: session, vendor: 'codex', launch_id: 'a'.repeat(32), event_cursor: 1, wait_process: { executable: 'stub', args: [] } })

async function fixture(t, { send = null, read = null, waitResult = null } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'shutdown-waits-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }))
  const bot = { id: 'bot-synthetic', session: 'synthetic', harness: 'codex', project: root }, bots = new Map([[bot.id, bot]])
  bots.refresh = async () => {}
  const waits = [], calls = [], statuses = [], launches = []
  const waitProcess = (process, signal) => {
    if (process.executable !== 'stub') return new Promise(() => {})
    const wait = { signal }; waits.push(wait)
    if (waitResult) return Promise.resolve(waitResult)
    return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(Object.assign(Error('ABORT_ERR'), { name: 'AbortError' })), { once: true }))
  }
  const ports = { bots, rooms: {}, configurationStorage: { root: join(root, 'intents'), ownerUid: process.getuid() },
    membersAdmission: new MembersAdmission(), access: { assertWorkAllowed() {} }, storage: {}, observer: { report() {} }, seat: { waitProcess },
    native: { launchOptions: async () => ({}), async call(name, args) {
      calls.push(name)
      if (name === 'pty_send') { await send?.promise; return { structuredContent: receiptFor(args.session_id) } }
      if (name === 'pty_read' && read) return read.promise
      if (name === 'pty_observe') return { structuredContent: { exists: true } }
      if (name === 'pty_list') return { structuredContent: { sessions: [] } }
      if (name === 'agent_launch') { launches.push(args); return { structuredContent: { schema: 'aiterm.agent-launch-result.v1', session_id: args.session_name, startup: { status: 'ready' }, initial_prompt: { status: 'not_requested' } } } }
      return {}
    }, async close() {} } }
  const engine = async generation => {
    const value = createExecutionDispatcher({ generation, ports })
    await value.control('initialize')
    t.after(() => value.disconnect({ shutdown: true }))
    return value
  }
  const targets = async () => { try { return JSON.parse(await readFile(join(root, 'execution-activity.json'), 'utf8')).targets.map(row => row.botId) } catch { return [] } }
  const notify = (value, options = {}) => value.dispatch({ method: 'transport.notify', args: [bot, 'WORK', { onStatus: status => statuses.push(status), ...options }] })
  return { bot, waits, calls, statuses, launches, engine, targets, notify }
}

test('a running wait is aborted and left unsettled; the resume record stays and the next Body resumes once', async t => {
  const f = await fixture(t), first = await f.engine('one')
  await f.notify(first)
  await until(() => f.waits.length === 1, 'wait started')
  await until(async () => (await f.targets()).length === 1, 'activity saved')
  const before = [...f.statuses]
  assert.deepEqual(await first.disconnect({ shutdown: true }), { closed: true })
  await settle()
  assert.equal(f.waits[0].signal.aborted, true); assert.equal(f.waits.length, 1)
  assert.deepEqual(f.statuses, before); assert.deepEqual(await f.targets(), [f.bot.id])
  await f.engine('two')
  await until(() => f.launches.length === 1, 'resume launch')
  await settle()
  assert.equal(f.launches.length, 1); assert.equal(f.launches[0].require_existing_resume, true)
})

test('pty_send returning after leaving keeps the resume record and starts no wait', async t => {
  const send = deferred(), f = await fixture(t, { send }), engine = await f.engine('one')
  const delivery = f.notify(engine); delivery.catch(() => {})
  await until(() => f.calls.includes('pty_send'), 'send in flight')
  await engine.disconnect({ shutdown: true })
  send.resolve()
  await settle()
  assert.equal(f.waits.length, 0); assert.deepEqual(await f.targets(), [f.bot.id]); assert.equal(f.statuses.includes('failed'), false)
})

test('an answer read in flight at leaving keeps the resume record', async t => {
  const read = deferred(), answers = []
  const f = await fixture(t, { read, waitResult: { outcome: 'done', turn_id: 'turn' } }), engine = await f.engine('one')
  await f.notify(engine, { onAnswer: text => answers.push(text) })
  await until(() => f.calls.includes('pty_read'), 'answer read in flight')
  await engine.disconnect({ shutdown: true })
  read.resolve({ content: [{ type: 'text', text: 'LATE' }] })
  await settle()
  assert.deepEqual(await f.targets(), [f.bot.id]); assert.deepEqual(answers, []); assert.equal(f.statuses.includes('delivered'), false)
})

test('shutdown disconnect during a full drain closes at once and ends the drain', async t => {
  const f = await fixture(t), engine = await f.engine('one')
  await f.notify(engine)
  await until(() => f.waits.length === 1, 'wait started')
  const drain = engine.control('quiesce', { timeoutMs: 60_000 }), ended = assert.rejects(drain) // never resolves as quiesced once a shutdown retire took the engine
  const started = Date.now()
  assert.deepEqual(await engine.disconnect({ shutdown: true }), { closed: true })
  await ended
  assert.ok(Date.now() - started < 2000); assert.equal(f.waits[0].signal.aborted, true)
})

test('waitStep: a fork wait with no signal is aborted, a tool-list read in flight starts nothing, and agent_wait never falls back', async () => {
  const started = [], waitProcess = (process, signal) => { started.push(signal); return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(Error('ABORT_ERR')), { once: true })) }
  const receipt = { wait_process: { executable: 'stub', args: ['wait.js', '--session', 'seat', '--cursor', '1'] } }
  const list = deferred(), agentWaits = []
  const client = listed => ({ readToolSchemas: () => listed, call: (name, input, { signal }) => { agentWaits.push(signal); return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(Error('closed')), { once: true })) } })
  const transport = new AitermTransport({ waitProcess, client: {} })
  let settled = 0
  const track = pending => pending.then(() => settled++, () => settled++)
  track(transport.waitStep(receipt, null, 'seat'))
  track(transport.waitStep(receipt, null, 'seat', client(Promise.resolve([{ name: 'agent_wait' }]))))
  await settle()
  transport.agentWaitSeen = null
  track(transport.waitStep(receipt, null, 'seat', client(list.promise)))
  transport.endTurnWaits()
  list.resolve([{ name: 'agent_wait' }])
  track(transport.waitStep(receipt, null, 'seat'))
  await settle()
  assert.equal(started.length, 1); assert.equal(started[0].aborted, true)
  assert.equal(agentWaits.length, 1); assert.equal(agentWaits[0].aborted, true)
  assert.equal(settled, 0)
})

test('generation close reaches an old engine that is still finishing, and one failure does not skip the current one', async () => {
  const left = []
  const factory = versionId => Object.freeze({ versionId, sourceCommit: 'c'.repeat(40), createExecutionDispatcher: () => ({
    validateRequest() {}, dispatch() {}, project: () => [], exportState: () => null,
    control: async action => action === 'initialize' ? { stateCompatibility: EXECUTION_STATE_COMPATIBILITY }
      : versionId ? { quiesced: true } : Promise.reject(Error('refused')),
    disconnect: async options => {
      if (options?.shutdown) left.push(versionId)
      if (!versionId) throw Error('old engine failure')
      return { closed: true }
    },
  }) })
  const controller = createExecutionGeneration({ ports: {}, loadFactory: async versionId => factory(versionId), onAdopt: async () => {} })
  await controller.start()
  await controller.replace('b'.repeat(64))
  await controller.close()
  assert.deepEqual(left.sort(), ['b'.repeat(64), null].sort())
  assert.equal(controller.snapshot().phase, 'closed')
})
