import test from 'node:test'
import assert from 'node:assert/strict'
import { TeamBackgroundSummary, backgroundSummaryText } from '../src/team-background-summary.mjs'
import { createBackgroundSummaryRunner } from '../src/background-summary-runner.mjs'
import { createWorkerPool } from '../src/background-summary-worker.mjs'
import { AitermTransport } from '../src/aiterm-transport.mjs'
import { createConversationExecutionEffects } from '../src/conversation-execution-effects.mjs'
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once, EventEmitter } from 'node:events'
import { createExecutionAssembly } from '../src/execution-assembly.mjs'
import { createExecutionDispatcher } from '../src/execution-dispatcher.mjs'
import { MembersAdmission } from '../src/members-admission.mjs'

const deferred = () => Promise.withResolvers()
// Z-b2: the runner spawns the captured absolute CLI path, never a PATH lookup.
const releaseRuntime = { generation: 'a'.repeat(64), components: {
  'runtime-claude-code': { origin: 'release', bin: { claude: '/rt/claude/bin/claude' } }, 'runtime-codex': { origin: 'release', bin: { codex: '/rt/codex/bin/codex' } } } }
const tick = () => new Promise(resolve => setImmediate(resolve))
const first = { revision: '11111111-1111-4111-8111-111111111111', selection: { harness: 'claude', model: 'chosen', reasoningEffort: 'high' } }
const second = { revision: '22222222-2222-4222-8222-222222222222', selection: { ...first.selection, model: 'other' } }
const input = (botId = 'bot-a', inputRevision = 'input-a') => ({ botId, sessionId: botId, launchId: 'a'.repeat(32), inputRevision,
  deliveryId: 'delivery-a', context: 'direct', contextId: botId })
const authority = () => ({ context: { actor: { kind: 'owner' }, rootMethod: 'user.turn' }, assertCurrent: () => true })
const fallback = { state: 'unknown', summary: null, summaryStatus: 'missing', summaryUpdatedAt: null, observedAt: null, source: null }
function fixture(t, options = {}) {
  let selected = first
  const events = [], calls = []
  const worker = new TeamBackgroundSummary({ configuration: async () => selected,
    readInput: async value => ({ ...value, text: value.inputRevision, progress: 'running' }),
    run: async (selection, prompt) => { calls.push({ selection, prompt }); return '修理を確認中' },
    notify: botId => events.push(botId), ...options })
  t.after(() => worker.close())
  return { worker, events, calls, select(value) { selected = value; worker.configure(value) }, view: botId => worker.snapshot(botId, botId, fallback) }
}

// A fake persistent Claude CLI: every user line is answered by `answer(text, index, child)` (a string, a result object, or an Error to exit).
function fakeSpawn(answer, spawned = []) {
  const spawnProcess = (command, args) => {
    const child = new EventEmitter(); let index = 0, buffer = ''
    child.args = args; child.killed = false
    child.stdin = new EventEmitter(); child.stderr = { resume() {} }
    child.stdout = new EventEmitter(); child.stdout.setEncoding = () => {}
    child.kill = () => { if (child.killed) return; child.killed = true; setImmediate(() => child.emit('close', null, 'SIGTERM')) }
    child.stdin.write = line => {
      buffer += line
      for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
        const message = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1)
        child.messages = [...(child.messages ?? []), message]
        Promise.resolve(answer(message.message.content, index++, child)).then(value => {
          if (child.killed) return
          if (value instanceof Error) { child.kill(); return }
          child.stdout.emit('data', JSON.stringify({ type: 'system', subtype: 'init' }) + '\n')
          child.stdout.emit('data', JSON.stringify(typeof value === 'object' ? value : { type: 'result', subtype: 'success', is_error: false, result: value }) + '\n')
        })
      }
    }
    spawned.push(child)
    return child
  }
  return { spawnProcess, spawned }
}
const claudeArgs = child => child.args.slice(child.args.indexOf('/rt/claude/bin/claude') + 1)
const poolRunner = (spawnProcess, extra = {}) => createBackgroundSummaryRunner({ project: '/unused', spawnProcess,
  models: { forHarness: async () => ({ models: [{ id: 'chosen', efforts: ['high'] }, { id: 'other', efforts: ['high'] }, { id: 'third', efforts: ['high'] }] }) },
  captureRuntime: async () => releaseRuntime, ...extra })

test('Claude summary runs with the login of the slot in use; only the slot name is in argv, and another slot is another worker', async () => {
  const fake = fakeSpawn(text => `確認 ${text}`), { spawned } = fake
  let slot = '2nd'
  const run = poolRunner(fake.spawnProcess, { claudeSlot: async () => slot })
  const selection = { harness: 'claude', model: 'chosen', reasoningEffort: 'high' }
  await run(selection, 'one'); slot = '1st'; await run(selection, 'two')
  assert.equal(spawned.length, 2)
  for (const [index, name] of ['2nd', '1st'].entries()) {
    const at = spawned[index].args.findIndex(value => value.endsWith('/run-summary-claude.mjs'))
    assert.deepEqual(spawned[index].args.slice(at + 1, at + 3), [name, '/rt/claude/bin/claude'])
    assert.ok(!spawned[index].args.some(value => value.includes('sk-ant-')))
  }
  await run.close()
})

test('the summary launcher puts the slot token in the CLI environment only', async t => {
  const { execFile } = await import('node:child_process'), { promisify } = await import('node:util')
  const { mkdtemp, mkdir, rm, writeFile } = await import('node:fs/promises'), { tmpdir } = await import('node:os'), { join } = await import('node:path')
  const home = await mkdtemp(join(tmpdir(), 'summary-login-')); t.after(() => rm(home, { recursive: true, force: true }))
  const token = 'sk-ant-oat01-' + 'x'.repeat(24), folder = join(home, '.bellteam-accounts/claude/1st')
  const launch = () => promisify(execFile)(process.execPath, [new URL('../src/run-summary-claude.mjs', import.meta.url).pathname, '1st',
    process.execPath, '-e', 'process.stdout.write(process.env.CLAUDE_CODE_OAUTH_TOKEN ?? "none")'], { env: { PATH: process.env.PATH, BELLTEAM_HOME: home } })
  assert.equal((await launch()).stdout, 'none') // no token file in the 1st slot: the CLI's own login, as before
  await mkdir(folder, { recursive: true }); await writeFile(join(folder, 'oauth-token'), token + '\n')
  assert.equal((await launch()).stdout, token)
})

test('one actual run across bots; new queued input replaces only its earlier input', async t => {
  const held = deferred(), starts = []; let live = 0, maximum = 0
  const f = fixture(t, { run: async (_s, prompt) => {
    maximum = Math.max(maximum, ++live); const key = JSON.parse(prompt).text; starts.push(key)
    try { if (key === 'input-a') await held.promise; return `確認 ${key}` } finally { live-- }
  } })
  f.worker.accept(input(), authority()); await tick()
  f.worker.accept(input('bot-b', 'old-b'), authority()); f.worker.accept(input('bot-b', 'new-b'), authority())
  await tick(); assert.deepEqual(starts, ['input-a'])
  held.resolve(); await f.worker.draining
  assert.equal(maximum, 1); assert.deepEqual(starts, ['input-a', 'new-b'])
  assert.equal(f.view('bot-b').source, 'background_agent'); assert.equal(f.view('bot-b').summary, '確認 new-b')
})
test('new input cancels old result but holds the global slot until actual settlement', async t => {
  const held = deferred(), starts = []; let signal
  const f = fixture(t, { run: async (_s, prompt, options) => {
    const key = JSON.parse(prompt).text; starts.push(key)
    if (key === 'input-a') { signal = options.signal; await held.promise }
    return `作業 ${key}`
  } })
  f.worker.accept(input(), authority()); await tick()
  f.worker.accept(input('bot-a', 'new'), authority()); await tick()
  assert.equal(signal.aborted, true); assert.deepEqual(starts, ['input-a']); assert.equal(f.view('bot-a').summary, null)
  held.resolve(); await f.worker.draining
  assert.equal(f.view('bot-a').summary, '作業 new'); assert.deepEqual(starts, ['input-a', 'new'])
})
test('configuration change invalidates all summaries and rejects the late old-model result', async t => {
  const held = deferred(), starts = []
  const f = fixture(t, { run: async selection => { starts.push(selection.model); if (selection.model === 'chosen') await held.promise; return selection.model } })
  f.worker.accept(input(), authority()); await tick(); f.select(second)
  assert.equal(f.view('bot-a').summary, null); assert.deepEqual(starts, ['chosen'])
  held.resolve(); await f.worker.draining
  assert.deepEqual(starts, ['chosen', 'other']); assert.equal(f.view('bot-a').summary, 'other')
  f.select(second); await tick(); assert.equal(starts.length, 2)
})
test('secret actor, wrong reader identity, invalid output and failed runs do not retry on GET', async t => {
  let reads = 0, runs = 0
  const f = fixture(t, { readInput: async value => { reads++; return { ...value, inputRevision: 'wrong', text: 'x', progress: '' } },
    run: async () => { runs++; throw Error('unknown') } })
  f.worker.accept(input(), { context: { actor: { kind: 'usage', source: 'secret' }, rootMethod: 'user.post' }, assertCurrent: () => true })
  await tick(); assert.equal(reads, 0)
  f.worker.accept(input(), authority()); await f.worker.draining
  for (let i = 0; i < 3; i++) assert.equal(f.view('bot-a').summary, null)
  assert.equal(reads, 1); assert.equal(runs, 0)
  f.worker.readInput = async value => ({ ...value, text: 'x', progress: '' })
  f.worker.accept(input('bot-a', 'input-b'), authority()); await f.worker.draining
  await tick(); assert.equal(runs, 1); assert.equal(f.view('bot-a').summaryStatus, 'missing')
  assert.equal(backgroundSummaryText('line\n\tsecond\u0000 third'), 'line second third')
  assert.throws(() => backgroundSummaryText('  \n '))
})
test('a summary is one clean line; over the 160 DTO bound it is cut with an ellipsis, never dropped or regenerated', async t => {
  assert.equal(backgroundSummaryText(` ${'猫'.repeat(100)} `), '猫'.repeat(100))
  assert.equal(backgroundSummaryText('猫'.repeat(161)), '猫'.repeat(159) + '…')
  assert.equal([...backgroundSummaryText('猫'.repeat(500))].length, 160)
  assert.equal(backgroundSummaryText('猫'.repeat(500), { limit: Infinity }), '猫'.repeat(500))
  const prompts = []
  const answers = ['猫'.repeat(60), '猫'.repeat(161)]
  const f = fixture(t, { run: async (_s, prompt) => { prompts.push(JSON.parse(prompt)); return answers.shift() } })
  f.worker.accept(input(), authority()); await f.worker.draining
  assert.equal(f.view('bot-a').summary, '猫'.repeat(60))
  f.worker.accept(input('bot-a', 'input-b'), authority()); await f.worker.draining
  assert.equal(prompts.length, 2, 'never regenerated')
  assert.equal(f.view('bot-a').summaryStatus, 'current'); assert.equal(f.view('bot-a').summary, '猫'.repeat(159) + '…')
})
test('TTL and summary remain independent of native state; unknown never invents working', async t => {
  let clock = 0, live = true
  const f = fixture(t, { monotonic: () => clock })
  f.worker.accept(input(), { ...authority(), assertCurrent: () => live }); await f.worker.draining
  const current = f.view('bot-a'); assert.equal(current.state, 'unknown'); assert.equal(current.summaryStatus, 'current')
  const observed = { ...fallback, state: 'working', observedAt: '2026-11-04T23:00:00Z' }
  assert.equal(f.worker.snapshot('bot-a', 'bot-a', observed).state, 'working')
  clock = 600_000
  assert.deepEqual(f.view('bot-a'), { ...current, summary: null, summaryStatus: 'stale' })
  live = false
  const invalid = f.worker.snapshot('bot-a', 'bot-a', observed)
  assert.equal(invalid.state, 'working'); assert.equal(invalid.observedAt, observed.observedAt)
  assert.equal(invalid.summaryStatus, 'missing'); assert.equal(invalid.source, null)
  assert.equal(f.calls.length, 1)
})
test('unconfigured/invalid input and unsupported harness never start a process or choose another model', async t => {
  const f = fixture(t, { configuration: async () => ({ revision: null, selection: null }) })
  assert.throws(() => f.worker.configure({ ...first, selection: null }), /BACKGROUND_SUMMARY_INVALID/)
  f.worker.accept(input(), authority()); await f.worker.draining
  assert.equal(f.calls.length, 0); assert.equal(f.view('bot-a').summaryStatus, 'missing')
  let processes = 0
  const run = createBackgroundSummaryRunner({ project: '/unused', models: { forHarness: async () => ({ models: [{ id: 'chosen', efforts: ['high'] }] }) }, runner: async () => { processes++ } })
  await assert.rejects(run({ ...first.selection, harness: 'antigravity' }, '{}'), { code: 'BACKGROUND_SUMMARY_HARNESS_UNSUPPORTED' })
  await assert.rejects(run({ ...first.selection, model: 'missing' }, '{}'), { code: 'BACKGROUND_SUMMARY_MODEL_INVALID' })
  assert.equal(processes, 0)
})
test('runner pins selected model/effort, disables tools and MCP, keeps one warm Claude worker and rejects malformed results', async () => {
  const { spawnProcess, spawned } = fakeSpawn((text, index) => index === 2 ? { type: 'result', subtype: 'success', is_error: true, result: 'login' } : '確認中')
  const run = poolRunner(spawnProcess)
  assert.equal(await run(first.selection, '{"text":"限定本文"}'), '確認中')
  assert.equal(await run(first.selection, '{"text":"二つ目"}'), '確認中')
  assert.equal(spawned.length, 1, 'the second summary reuses the warm worker')
  assert.deepEqual(spawned[0].messages.map(message => message.message.content), ['{"text":"限定本文"}', '{"text":"二つ目"}'])
  const args = claudeArgs(spawned[0])
  assert.equal(args[args.indexOf('--tools') + 1], '')
  assert.ok(args.includes('--safe-mode')); assert.ok(args.includes('--strict-mcp-config')); assert.ok(args.includes('--no-session-persistence'))
  assert.equal(args[args.indexOf('--input-format') + 1], 'stream-json'); assert.equal(args[args.indexOf('--output-format') + 1], 'stream-json')
  assert.equal(args[args.indexOf('--model') + 1], 'chosen'); assert.equal(args[args.indexOf('--effort') + 1], 'high')
  assert.match(args[args.indexOf('--system-prompt') + 1], /各メッセージは互いに無関係/)
  // An error result retires that worker; the next summary starts a fresh one.
  await assert.rejects(run(first.selection, '{}'), { code: 'BACKGROUND_SUMMARY_RESULT_INVALID' })
  assert.equal(await run(first.selection, '{}'), '確認中'); assert.equal(spawned.length, 2)
  await run.close()
  assert.ok(spawned.every(child => child.killed))
})
test('codex runner uses exec JSONL without user config/MCP/rules, read-only sandbox, stdin input, and only a completed agent message', async () => {
  const lines = events => ({ stdout: events.map(event => JSON.stringify(event)).join('\n') + '\n' })
  const message = { type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: '修正を実装中' } }
  let captured, response = lines([{ type: 'thread.started', thread_id: 't' }, { type: 'turn.started' }, message, { type: 'turn.completed', usage: {} }])
  const run = createBackgroundSummaryRunner({ project: '/unused', models: { forHarness: async harness => {
    assert.equal(harness, 'codex'); return { models: [{ id: 'gpt-6-luna', efforts: ['low'] }] } } },
    runner: async (...args) => { captured = args; return response }, captureRuntime: async () => releaseRuntime })
  const selection = { harness: 'codex', model: 'gpt-6-luna', reasoningEffort: 'low' }
  assert.equal(await run(selection, '{"text":"限定本文"}'), '修正を実装中')
  const [command, args, options] = captured
  assert.equal(command, '/rt/codex/bin/codex'); assert.equal(args[0], 'exec')
  for (const flag of ['--json', '--ephemeral', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check']) assert.ok(args.includes(flag), flag)
  assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only'); assert.equal(args[args.indexOf('-C') + 1], '/unused')
  assert.equal(args[args.indexOf('-m') + 1], 'gpt-6-luna'); assert.ok(args.includes('model_reasoning_effort="low"'))
  // The account plugins' MCPs (xcodebuildmcp via npx) must stay off although --ignore-user-config skips the config stubs (respawned every few seconds, 11-27).
  for (const name of ['xcodebuildmcp', 'openai-api-key-local-confirmation']) for (const kv of [`mcp_servers.${name}.command="true"`, `mcp_servers.${name}.enabled=false`]) assert.ok(args.includes(kv), kv)
  assert.equal(options.input, '{"text":"限定本文"}'); assert.equal(options.maxBuffer, 65_536)
  for (const bad of [lines([message]), lines([message, { type: 'turn.failed', error: {} }, { type: 'turn.completed' }]),
    lines([{ type: 'turn.completed' }]), { stdout: 'not jsonl' }]) {
    response = bad; await assert.rejects(run(selection, '{}'), { code: 'BACKGROUND_SUMMARY_RESULT_INVALID' })
  }
  await assert.rejects(run({ ...selection, reasoningEffort: 'high' }, '{}'), { code: 'BACKGROUND_SUMMARY_MODEL_INVALID' })
})
test('worker pool: at most two live processes, an idle one is evicted for another key, idle workers close after the idle time', async () => {
  const { spawnProcess, spawned } = fakeSpawn(async (_text, _index, child) => { await new Promise(resolve => setTimeout(resolve, 15)); return child.args[child.args.indexOf('--model') + 1] })
  const pool = createWorkerPool({ max: 2, idleMs: 40 })
  const run = poolRunner(spawnProcess, { pool })
  const live = () => spawned.filter(child => !child.killed).length
  const models = ['chosen', 'other', 'third']
  const results = await Promise.all(models.map(model => run({ ...first.selection, model }, '{}')))
  assert.deepEqual(results, models)
  assert.equal(spawned.length, 3, 'the third key waited for a slot and then evicted an idle worker')
  assert.ok(live() <= 2)
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.equal(live(), 0, 'idle = no process')
  assert.equal(pool.live, 0)
  await run.close()
})
test('worker pool: a codex run holds a slot of the same pool and no global lock is used', async () => {
  const held = deferred(); let running = 0, maximum = 0
  const { spawnProcess } = fakeSpawn(() => '確認中')
  const codexLine = JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '実装中' } }) + '\n' + JSON.stringify({ type: 'turn.completed' })
  const run = createBackgroundSummaryRunner({ project: '/unused', spawnProcess, pool: createWorkerPool({ max: 2, idleMs: 1000 }),
    models: { forHarness: async () => ({ models: [{ id: 'chosen', efforts: ['high'] }, { id: 'gpt', efforts: ['low'] }] }) }, captureRuntime: async () => releaseRuntime,
    runner: async command => { assert.notEqual(command, 'flock'); maximum = Math.max(maximum, ++running); try { await held.promise; return { stdout: codexLine } } finally { running-- } } })
  const codex = { harness: 'codex', model: 'gpt', reasoningEffort: 'low' }
  const runs = [run(codex, '{}'), run(codex, '{}'), run(codex, '{}')]
  await tick(); await tick(); assert.equal(maximum, 2)
  held.resolve(); assert.deepEqual(await Promise.all(runs), ['実装中', '実装中', '実装中'])
  await run.close()
})
test('transport accepts real launch receipt only, shares parent worker and rejects old self writer', async t => {
  const accepted = [], invalidated = []
  const transport = new AitermTransport({ client: { close: async () => {} }, backgroundSummary: {
    accept: (...args) => accepted.push(args), invalidate: (...args) => invalidated.push(args), snapshot: (_id, _session, value) => value,
  } })
  t.after(() => transport.close())
  const bot = { id: 'bot-a', session: 'bot-a', harness: 'claude' }
  const job = { bot, id: 'input-a', info: { groupId: 'delivery-a', context: 'direct', contextId: 'bot-a' } }
  const receipt = { schema: 'aiterm.pty-send-result.v1', session_id: 'bot-a', launch_id: 'a'.repeat(32) }
  transport.latestSummaryInputs.set(bot.id, job.id)
  // The sender's request ended at acceptance (2026-11-08 production: every summary died here); the job still runs.
  const original = authority()
  original.context = { ...original.context, operationContext: {}, admissionCheck() {} }
  original.assertCurrent = () => { throw Object.assign(new Error('MODULE_OPERATION_NOT_ACCEPTED'), { code: 'MODULE_OPERATION_NOT_ACCEPTED' }) }
  transport.startWorkSummary(job, { receipt, session: 'bot-a' }, original, undefined)
  assert.equal(accepted.length, 1)
  assert.deepEqual(accepted[0][1].context, { actor: { kind: 'owner' }, rootMethod: 'user.turn' })
  assert.equal(accepted[0][1].assertCurrent(accepted[0][0]), true)
  transport.latestSummaryInputs.set(bot.id, 'new'); assert.equal(accepted[0][1].assertCurrent(accepted[0][0]), false)
  assert.equal(transport.currentWorkBinding(bot), null); assert.throws(() => transport.updateWorkSummary(), { code: 'CURRENT_WORK_FORBIDDEN' })
  transport.startWorkSummary(job, { receipt: { ...receipt, launch_id: null }, session: 'bot-a' }, original, undefined)
  assert.equal(accepted.length, 1)
})
test('parent effect captures original normal authority and structurally excludes secret input', async () => {
  const bot = { id: 'bot-a' }, options = []
  const services = { aiControl: { assertEnabled() {} }, bots: { async refresh() {}, get: () => bot }, transport: { notify: async (_bot, _text, value) => { options.push(value); return { delivery: 'running' } } } }
  const effect = createConversationExecutionEffects({ getServices: () => services, getController: () => ({ callback() {} }), admission: { assertCurrentLease() {}, assertDelivery() {} } })
  const context = { actor: { kind: 'bot', botId: 'sender' }, rootMethod: 'direct.post', conversationLease: {}, conversationDelivery: {}, actualCompletion: Promise.resolve(), operationContext: {}, admissionCheck() {} }
  const params = { target: bot.id, deliveryId: 'delivery-a', message: 'normal', queue: {}, images: [] }
  await effect('execution.notify', params, context)
  assert.equal(options[0].summaryAuthority.context, context)
  await effect('execution.notify', params, { ...context, actor: { kind: 'usage', source: 'secret' } })
  assert.equal(options[1].summaryAuthority, null)
})

test('full transport acceptance starts a shared summary for Claude and completion invalidates it', async t => {
  const done = deferred(), f = fixture(t), bot = { id: 'bot-a', session: 'bot-a', harness: 'claude' }
  const transport = new AitermTransport({ client: { close: async () => {} }, backgroundSummary: f.worker })
  t.after(() => transport.close())
  transport.dispatchInOrder = async () => ({ session: bot.id, imageFiles: [], receipt: {
    schema: 'aiterm.pty-send-result.v1', mode: 'agent_dispatch', session_id: bot.id, launch_id: 'a'.repeat(32),
  } })
  transport.followAcceptedDelivery = () => ({ followed: true, steered: false })
  transport.waitForTurnCompletion = () => done.promise
  // The native completion watch runs beside the turn wait; a synthetic receipt has no wait_process to spawn.
  transport.waitUntilDone = () => done.promise
  assert.deepEqual(await transport.notify(bot, 'synthetic', { queue: { groupId: 'delivery-a', context: 'direct', contextId: bot.id },
    summaryAuthority: authority() }), { delivery: 'running' })
  const job = [...transport.jobs][0]
  await f.worker.draining
  assert.equal(transport.currentWork(bot).summary, '修理を確認中')
  assert.equal(transport.currentWork(bot).state, 'working') // a held delivery, before any read
  assert.equal(transport.currentWork(bot).source, 'background_agent')
  done.resolve({ turn_id: 'main-turn' }); await job.completion
  assert.equal(transport.currentWork(bot).summaryStatus, 'missing')
})

test('real engine exchange keeps one parent worker and an old factory accepts unchanged closed ports', async t => {
  const root = await mkdtemp(join(tmpdir(), 'summary-assembly-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const bot = { id: 'bot-a', session: 'bot-a', harness: 'claude' }, seen = [], projections = []
  const shared = { invalidate() {}, snapshot: (_bot, _session, value) => { projections.push(value); return value } }
  const ports = { native: { call: async () => ({}), close: async () => {} }, membersAdmission: new MembersAdmission(),
    bots: new Map([[bot.id, bot]]), rooms: {}, configurationStorage: { root: join(root, 'intents'), ownerUid: process.getuid() },
    access: { assertWorkAllowed() {} } }
  const assembly = createExecutionAssembly({ ports, backgroundSummary: shared, onAdopt: async () => {},
    loadFactory: async versionId => Object.freeze({ versionId, sourceCommit: 'c'.repeat(40), createExecutionDispatcher: params => {
      seen.push(params.backgroundSummary); assert.equal(Object.hasOwn(params.ports, 'backgroundSummary'), false)
      // The old selected factory ignores the additive top-level argument.
      return versionId === null ? createExecutionDispatcher({ generation: params.generation, ports: params.ports, handoff: params.handoff })
        : createExecutionDispatcher(params)
    } }), requestStop: async () => {}, watchQueue: () => () => {} })
  t.after(() => assembly.controller.close())
  await assembly.controller.start(); assembly.transport.currentWork(bot)
  assert.equal(projections.length, 0)
  await assembly.controller.replace('b'.repeat(64)); assembly.transport.currentWork(bot)
  assert.deepEqual(seen, [shared, shared]); assert.equal(projections.length, 1)
})

test('request summary: once per group, after the in-flight member-card run, any length kept, forgotten on release', async t => {
  const runs = [], ready = []
  let width = 30
  const f = fixture(t, { run: async (_s, prompt, options) => {
    const value = JSON.parse(prompt); runs.push({ purpose: options?.purpose ?? 'work', ...value })
    if (options?.purpose !== 'request') return '修理を確認中'
    return 'あ'.repeat(width / 2)
  } })
  let live = true
  f.worker.accept(input(), authority())
  f.worker.request('group-1', '表示幅を直してください', { current: () => live, ready: () => ready.push('group-1') })
  f.worker.request('group-1', 'second responder of the same post', { current: () => live, ready: () => ready.push('dup') })
  await f.worker.draining
  // The member card already in flight, then one request run.
  assert.deepEqual(runs.map(run => run.purpose).sort(), ['request', 'work'])
  assert.equal(f.worker.requestSummary('group-1'), 'あ'.repeat(15)); assert.deepEqual(ready, ['group-1'])
  // Long output is kept as is: one run, no regeneration.
  width = 100
  f.worker.request('group-2', '別の依頼', { current: () => true, ready: () => {} })
  await f.worker.draining
  assert.equal(runs.length, 3)
  assert.equal(f.worker.requestSummary('group-2'), 'あ'.repeat(50))
  f.worker.forgetRequest('group-1'); assert.equal(f.worker.requestSummary('group-1'), null)
  // A group that left the queue during its run stores nothing; invalid input never runs.
  const before = runs.length
  f.worker.request('group-3', '依頼', { current: () => false, ready: () => ready.push('group-3') })
  f.worker.request('group-4', '', { current: () => true, ready: () => {} })
  await f.worker.draining
  assert.equal(runs.length, before); assert.equal(f.worker.requestSummary('group-3'), null); assert.equal(ready.includes('group-3'), false)
})

test('request summary: requests and member cards run in separate lanes, neither waits behind the other', async t => {
  const heldCard = deferred(), heldRequest = deferred(), started = []
  const f = fixture(t, { run: async (_s, prompt, options) => {
    started.push(options?.purpose ?? JSON.parse(prompt).text)
    if (options?.purpose === 'request') { await heldRequest.promise; return '依頼' }
    if (JSON.parse(prompt).text === 'input-a') await heldCard.promise
    return '作業中'
  } })
  f.worker.accept(input('bot-a', 'input-a'), authority()); f.worker.accept(input('bot-b', 'input-b'), authority())
  f.worker.request('group-1', '依頼の本文', { current: () => true, ready: () => {} })
  await tick(); await tick()
  assert.deepEqual([...started].sort(), ['input-a', 'request'], 'a held card does not block the request, a held request does not block the cards')
  heldRequest.resolve(); heldCard.resolve(); await f.worker.draining
  assert.deepEqual([...started].sort(), ['input-a', 'input-b', 'request'])
  assert.equal(f.view('bot-b').summary, '作業中')
})
test('live refresh: a changed progress re-runs while the old summary stays; an unchanged one only renews the TTL; a failed refresh keeps the summary', async t => {
  let clock = 0, progress = 'one', failing = false; const held = deferred(); let hold = false; const runs = []
  const f = fixture(t, { monotonic: () => clock,
    readInput: async value => ({ ...value, text: 'ask', progress }),
    run: async (_s, prompt) => { runs.push(JSON.parse(prompt).progress); if (failing) throw Object.assign(new Error('x'), { code: 'OTHER' }); if (hold) await held.promise; return `作業 ${progress}` } })
  f.worker.accept(input(), authority()); await f.worker.draining
  assert.equal(f.view('bot-a').summary, '作業 one')
  // Too early: nothing is queued.
  clock = 10_000; f.worker.refresh(); await f.worker.draining; assert.equal(runs.length, 1)
  // Unchanged input: no model run, TTL renewed so a long healthy turn never goes stale.
  clock = 500_000; f.worker.refresh(); await f.worker.draining; assert.equal(runs.length, 1)
  clock = 1_050_000; assert.equal(f.view('bot-a').summaryStatus, 'current'); assert.equal(f.view('bot-a').summary, '作業 one')
  // Changed progress: the previous summary stays visible while the refresh runs.
  progress = 'two'; hold = true; clock = 1_040_000; f.worker.refresh(); await tick(); await tick()
  assert.equal(runs.length, 2); assert.equal(f.view('bot-a').summary, '作業 one'); assert.equal(f.view('bot-a').summaryStatus, 'current')
  held.resolve(); await f.worker.draining
  assert.equal(f.view('bot-a').summary, '作業 two')
  // A failing refresh never clears the summary.
  progress = 'three'; failing = true; clock = 1_200_000; f.worker.refresh(); await f.worker.draining
  assert.equal(runs.length, 3); assert.equal(f.view('bot-a').summary, '作業 two'); assert.equal(f.view('bot-a').summaryStatus, 'current')
})
test('a transient worker failure is retried once; other failures and a second transient failure are not', async t => {
  const outcomes = [['SEAT_PROCESS_FAILED', 'ok'], ['BACKGROUND_SUMMARY_WORKER_EXIT', 'BACKGROUND_SUMMARY_TIMEOUT'], ['OTHER']]
  let attempts = 0, script = outcomes[0]
  const f = fixture(t, { run: async () => { const step = script[attempts++]; if (step === 'ok') return '再試行で成功'; throw Object.assign(new Error(step), { code: step }) } })
  f.worker.accept(input('bot-a', 'a'), authority()); await f.worker.draining
  assert.equal(attempts, 2); assert.equal(f.view('bot-a').summary, '再試行で成功')
  attempts = 0; script = outcomes[1]; f.worker.accept(input('bot-b', 'b'), authority()); await f.worker.draining
  assert.equal(attempts, 2); assert.equal(f.view('bot-b').summaryStatus, 'missing')
  attempts = 0; script = outcomes[2]; f.worker.accept(input('bot-c', 'c'), authority()); await f.worker.draining
  assert.equal(attempts, 1); assert.equal(f.view('bot-c').summaryStatus, 'missing')
})
test('runner: the request purpose uses its own instruction; an unknown purpose is refused', async () => {
  const { spawnProcess, spawned } = fakeSpawn(() => 'x')
  const runner = poolRunner(spawnProcess)
  await runner(first.selection, '{}', { purpose: 'request' }); await runner(first.selection, '{}')
  const seen = spawned.map(child => claudeArgs(child)).map(args => args[args.indexOf('--system-prompt') + 1])
  assert.match(seen[0], /依頼要約専用/); assert.match(seen[1], /仕事要約専用/)
  assert.equal(spawned.length, 2, 'each purpose has its own warm worker')
  await assert.rejects(runner(first.selection, '{}', { purpose: 'other' }), { code: 'BACKGROUND_SUMMARY_PURPOSE_INVALID' })
  await runner.close()
})

test('transport: Bot-sent groups get one request run, rows carry requestSummary, the last release forgets it', async () => {
  const requests = [], forgotten = [], summaries = new Map([['g1', '表示幅を直してほしい']])
  const backgroundSummary = { invalidate() {}, accept() {}, snapshot: (_b, _s, value) => value,
    request: (key, text, options) => requests.push({ key, text, options }), requestSummary: key => summaries.get(key) ?? null,
    forgetRequest: key => forgotten.push(key) }
  const transport = new AitermTransport({ backgroundSummary, client: { call: async () => ({}) } })
  const job = (id, botId, info) => ({ id, bot: { id: botId }, startedAt: 't', info: { groupId: 'g1', context: 'room', contextId: 'r', message: '幅を直して', ...info } })
  const a = job('j1', 'bot-a'), b = job('j2', 'bot-b'), owner = job('j3', 'bot-c', { groupId: 'g2', context: 'direct' })
  for (const value of [a, b, owner]) transport.activity.admit(value)
  const bot = { context: { actor: { kind: 'bot' } } }
  transport.startRequestSummary(a, bot); transport.startRequestSummary(owner, { context: { actor: { kind: 'owner' } } })
  assert.deepEqual(requests.map(value => [value.key, value.text]), [['g1', '幅を直して']])
  assert.deepEqual(transport.queueItems().map(item => [item.id, item.requestSummary]), [['j1', '表示幅を直してほしい'], ['j2', '表示幅を直してほしい'], ['j3', null]])
  assert.equal(requests[0].options.current(), true)
  transport.activity.release(a); assert.deepEqual(forgotten, [])
  transport.activity.release(b); assert.deepEqual(forgotten, ['g1']); assert.equal(requests[0].options.current(), false)
  transport.activity.release(owner)
})

test('transport: the request summary is handed to each registered delivery once as delivery.summary, cut to 200, never failing the delivery', async () => {
  const requests = [], summaries = new Map([['g1', '表示幅を直してほしい']]), calls = []
  const backgroundSummary = { invalidate() {}, accept() {}, snapshot: (_b, _s, value) => value,
    request: (key, text, options) => requests.push({ key, text, options }), requestSummary: key => summaries.get(key) ?? null, forgetRequest() {} }
  const transport = new AitermTransport({ backgroundSummary, client: { call: async () => ({}) } })
  const job = (id, botId, extra = {}) => ({ id, bot: { id: botId }, startedAt: 't', info: { groupId: 'g1', context: 'direct', contextId: botId, message: '幅を直して' }, ...extra })
  const a = job('j1', 'bot-a', { onSummary: async text => { calls.push(['a', text]) } }), b = job('j2', 'bot-b', { onSummary: () => { throw new Error('closed') } }), c = job('j3', 'bot-c')
  for (const value of [a, b, c]) transport.activity.admit(value)
  transport.startRequestSummary(a, { context: { actor: { kind: 'bot' } } })
  requests[0].options.ready(); await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls, [['a', '表示幅を直してほしい']], 'a delivery without the kind and a failing callback are skipped silently')
  summaries.set('g1', 'あ'.repeat(300)); calls.length = 0
  requests[0].options.ready(); await new Promise(resolve => setImmediate(resolve))
  assert.equal([...calls[0][1]].length, 200); assert.ok(calls[0][1].endsWith('…'))
  summaries.delete('g1'); calls.length = 0
  requests[0].options.ready(); await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls, [], 'no summary, no callback')
  for (const value of [a, b, c]) transport.activity.release(value)
})
test('grok and cursor run tool-free, one process per run; a tool, a tool list or a refused model publishes nothing', async () => {
  const init = { type: 'system', subtype: 'init', tools: [], mcp_servers: [], skills: [] }
  const result = { type: 'result', subtype: 'success', is_error: false, result: '修正を実装中' }
  let captured, response
  const run = createBackgroundSummaryRunner({ project: '/unused', models: { forHarness: async () => ({ models: [{ id: 'm', efforts: ['low'] }] }) },
    runner: async (...args) => { captured = args; return response }, captureRuntime: async () => assert.fail('no runtime component') })
  const answer = (events, extra = {}) => ({ stdout: events.map(event => JSON.stringify(event)).join('\n') + '\n', stderr: '', code: 0, signal: null, ...extra })
  const pick = harness => ({ harness, model: 'm', reasoningEffort: 'low' })
  for (const [harness, good, bad] of [
    ['grok', [init, result], [[result], [{ ...init, tools: ['read_file'] }, result], [{ ...init, skills: ['x'] }, result], [init, { ...result, is_error: true }]]],
    ['cursor', [result], [[{ type: 'tool_call' }, result], [result, result], []]],
  ]) {
    response = answer(good)
    assert.equal(await run(pick(harness), '{"text":"限定本文"}'), '修正を実装中')
    const [command, args, options] = captured
    assert.equal(command, 'sh'); assert.equal(args[0], '-c'); assert.match(args[1], /trap/); assert.ok(options.input.includes('限定本文'))
    if (harness === 'grok') { assert.equal(args[args.indexOf('--tools') + 1], 'web_search'); assert.ok(args.includes('--disable-web-search')); assert.equal(args[args.indexOf('--reasoning-effort') + 1], 'low') }
    else { assert.equal(args[args.indexOf('--mode') + 1], 'ask'); assert.equal(args[args.indexOf('--model') + 1], 'm-low'); assert.match(args[1], /failClosed/); assert.equal(args[3], '/unused/cursor-home') }
    for (const events of bad) { response = answer(events); await assert.rejects(run(pick(harness), '{}'), { code: 'BACKGROUND_SUMMARY_RESULT_INVALID' }) }
    response = answer([], { code: 1, stderr: 'ActionRequiredError: Model unavailable on Plus' })
    await assert.rejects(run(pick(harness), '{}'), { code: 'BACKGROUND_SUMMARY_MODEL_UNAVAILABLE' })
    response = answer([{ type: 'error', message: 'ActionRequiredError: Model unavailable' }], { code: 1 })
    await assert.rejects(run(pick(harness), '{}'), { code: 'BACKGROUND_SUMMARY_MODEL_UNAVAILABLE' })
    response = answer([], { code: 1 })
    await assert.rejects(run(pick(harness), '{}'), { code: 'SEAT_PROCESS_FAILED' })
    const phrase = 'ActionRequiredError: Model unavailable'
    response = answer([{ type: 'user', message: phrase }], { code: 1, stderr: 'network error' })
    await assert.rejects(run(pick(harness), phrase), { code: 'SEAT_PROCESS_FAILED' })
  }
  await run.close()
})

test('a refused model is probed for cursor only and remembered for the current revision until a success or a new one', async () => {
  let outcome = 'refused', runs = 0
  const summary = new TeamBackgroundSummary({ configuration: async () => null, readInput: async () => null, run: async () => {
    runs++
    if (outcome === 'ok') return '実装中'
    throw Object.assign(new Error(outcome), { code: outcome === 'refused' ? 'BACKGROUND_SUMMARY_MODEL_UNAVAILABLE' : 'SEAT_PROCESS_FAILED' })
  } })
  const selection = { harness: 'cursor', model: 'm', reasoningEffort: '' }
  assert.equal(await summary.refused({ ...selection, harness: 'grok' }), false); assert.equal(runs, 0)
  assert.equal(await summary.refused(selection), true); assert.equal(summary.refusedRevision(), null, 'a probe is not a real run')
  const revision = '00000000-0000-4000-8000-000000000001', options = { signal: new AbortController().signal }
  summary.configure({ revision, selection })
  await assert.rejects(summary.summarize(selection, '{}', options, 160)); assert.equal(summary.refusedRevision(), revision)
  outcome = 'ok'; await summary.summarize(selection, '{}', options, 160); assert.equal(summary.refusedRevision(), null)
  outcome = 'refused'; await assert.rejects(summary.summarize(selection, '{}', options, 160))
  summary.configure({ revision: revision.replace(/1$/, '2'), selection }); assert.equal(summary.refusedRevision(), null)
  outcome = 'failed'; assert.equal(await summary.refused(selection), false)
  await summary.close()
})

test('the summary instruction names the user language read at each run; not set stays Japanese', async () => {
  let language
  const prompts = []
  const run = createBackgroundSummaryRunner({ project: '/unused', userLanguage: async () => language,
    models: { forHarness: async () => ({ models: [{ id: 'm', efforts: [] }] }) },
    captureRuntime: async () => ({ components: { 'runtime-codex': { origin: 'builtin' } } }),
    runner: async (_executable, args) => {
      prompts.push(args.at(-1))
      return { stdout: '{"type":"item.completed","item":{"type":"agent_message","text":"ok"}}\n{"type":"turn.completed"}\n' }
    } })
  for (language of [undefined, 'ja', 'fr']) await run({ harness: 'codex', model: 'm', reasoningEffort: '' }, '{}')
  assert.equal(prompts[0], prompts[1])
  assert.match(prompts[0], /日本語の短い句/)
  assert.match(prompts[2], /Frenchの短い句.*必ずFrenchで/s)
  await run.close()
})

test('a used-up limit has its own code and no CLI starts again before the reset it names, else for one hour', async () => {
  let clock = Date.UTC(2027, 0, 1, 20, 0), runs = 0, reply
  const models = { forHarness: async () => ({ models: [{ id: 'm', efforts: [] }] }) }
  const run = createBackgroundSummaryRunner({ project: '/unused', models, now: () => clock, timeZone: 'UTC',
    captureRuntime: async () => ({ components: { 'runtime-codex': { origin: 'builtin' } } }), runner: async () => { runs++; return reply } })
  const pick = { harness: 'codex', model: 'm', reasoningEffort: '' }, limited = { code: 'BACKGROUND_SUMMARY_USAGE_LIMIT' }
  const failed = message => ({ code: 1, signal: null, stderr: '', stdout: JSON.stringify({ type: 'turn.failed', error: { message } }) + '\n' })
  reply = failed('You’ve hit your usage limit. Upgrade to Pro, visit https://chatgpt.com/settings/usage or try again at 9:07 PM.')
  await assert.rejects(run(pick, '{}'), { ...limited, resetAt: '2027-01-01T21:08:00.000Z' })
  await assert.rejects(run(pick, '{}', { purpose: 'request' }), limited)
  assert.equal(runs, 1)
  clock = Date.UTC(2027, 0, 1, 21, 8, 1)
  reply = failed('You have hit your usage limit.')
  await assert.rejects(run(pick, '{}'), { ...limited, resetAt: '2027-01-01T22:08:01.000Z' })
  assert.equal(runs, 2)
  // A busy provider is an ordinary failure, and the prompt repeated on stdout is never read.
  clock += 3_600_001
  reply = { code: 1, signal: null, stderr: 'stream error: rate limit reached', stdout: '{"type":"item.completed","item":{"text":"you hit your usage limit"}}\n' }
  await assert.rejects(run(pick, '{}'), { code: 'SEAT_PROCESS_FAILED' })
  await assert.rejects(run(pick, '{}'), { code: 'SEAT_PROCESS_FAILED' })
  assert.equal(runs, 4)
})

test('a used-up limit of the warm Claude worker stops the next one too', async () => {
  const fake = fakeSpawn(() => ({ type: 'result', subtype: 'success', is_error: true, result: "You've hit your weekly limit · resets 8am (UTC)" }))
  const run = poolRunner(fake.spawnProcess)
  for (let n = 0; n < 2; n++) await assert.rejects(run(first.selection, '{}'), { code: 'BACKGROUND_SUMMARY_USAGE_LIMIT' })
  assert.equal(fake.spawned.length, 1)
  await run.close()
})

test('opencode runs tool-free with the fuel of its model; a trial session is deleted, the switch off starts nothing', async () => {
  const calls = []
  let events = [{ type: 'text', part: { text: '実装中' } }, { type: 'step_finish', part: { reason: 'stop' } }], on = true
  const run = createBackgroundSummaryRunner({ project: '/unused',
    models: { forHarness: async () => ({ models: [{ id: 'google/g', efforts: ['low'] }, { id: 'google-ai-plan/g', efforts: ['low'] }] }) },
    openCode: { creditEnabled: async () => on, key: async () => ({ ok: true, key: 'k', revision: 'r' }) },
    runner: async (command, args, options) => { calls.push({ args, options }); return { code: 0, signal: null, stderr: '', stdout: events.map(event => JSON.stringify({ sessionID: 'ses_a1', ...event })).join('\n') } } })
  const pick = model => ({ harness: 'opencode', model, reasoningEffort: 'low' })
  assert.equal(await run(pick('google/g'), '{}'), '実装中')
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].options.secretEnv, { GEMINI_API_KEY: 'k' })
  assert.deepEqual(calls[0].args.slice(3, 5), ['credit', '{"enabled_providers":["google"],"permission":{"*":"deny"}}'])
  assert.equal(calls[0].args.at(-1), 'google/g#low')
  assert.equal(await run(pick('google-ai-plan/g'), '{}'), '実装中')
  assert.equal(calls[1].options.secretEnv, undefined)
  assert.equal(calls[1].args[3], 'trial')
  assert.deepEqual(calls[2].args.slice(5), ['session', 'delete', '--standalone', 'ses_a1'])
  events = [{ type: 'tool_use', part: {} }, ...events]
  await assert.rejects(run(pick('google/g'), '{}'), { code: 'BACKGROUND_SUMMARY_RESULT_INVALID' })
  events = [{ type: 'error', error: { type: 'provider.quota', message: "You've reached your monthly Google AI allowance in third-party apps. It resets in 2d 3h." } }]
  const started = Date.now()
  await assert.rejects(run(pick('google-ai-plan/g'), '{}'), error => error.code === 'BACKGROUND_SUMMARY_USAGE_LIMIT' && Date.parse(error.resetAt) - started >= 51 * 3_600_000)
  const before = calls.length
  on = false
  await assert.rejects(run(pick('google/g'), '{}'), { code: 'OPENCODE_API_KEY_OFF' })
  assert.equal(calls.length, before)
})

test('the saved choice follows the table: opencode is taken, an AI of a newer version reads as not chosen', () => {
  const engine = new TeamBackgroundSummary({ configuration: async () => null, readInput: async () => null, run: async () => '' })
  const record = harness => ({ revision: first.revision, selection: { harness, model: 'm', reasoningEffort: '' } })
  engine.configure(record('opencode'))
  assert.equal(engine.settings.selection.harness, 'opencode')
  engine.configure(record('newer-ai'))
  assert.deepEqual(engine.settings, { revision: null, selection: null })
  assert.throws(() => engine.configure(record('gemini-web')), /BACKGROUND_SUMMARY_INVALID/)
})
