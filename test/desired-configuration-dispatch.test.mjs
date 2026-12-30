import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createManagedTransport } from '../src/aiterm-transport.mjs'
import { ConfigurationIntents } from '../src/configuration-intents.mjs'
import { ConfigurationRequests } from '../src/configuration-requests.mjs'
import { BellTeamMessenger } from '../src/messenger.mjs'

async function fixture(t, exists, harness = 'codex') {
  const root = await mkdtemp(join(tmpdir(), 'desired-dispatch-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const bot = { id: 'bot-target', name: 'Target', session: exists ? 'bot-target' : null, project: root,
    harness, model: 'desired-model', reasoningEffort: 'high', fastMode: false }
  const f = { exists, launch: 'a'.repeat(32), calls: [], diagnostics: [], observationError: null, applyError: null }
  const client = { async call(name, args) {
    f.calls.push({ name, args: structuredClone(args) })
    if (name === 'pty_observe') {
      if (f.observationError) throw f.observationError
      return { structuredContent: { schema: 'aiterm.pty-observe-result.v1', session_id: bot.session ?? bot.id,
        exists: f.exists, launch_id: f.exists ? f.launch : null, state: f.state ?? 'idle' } }
    }
    if (name === 'agent_configure') {
      await f.onConfigure?.(args)
      if (f.applyError) throw f.applyError
      // Aiterm refuses a configure while a turn runs: terminal, never issued to the CLI (production 2026-11-13 06:33Z).
      // A terminal request stays terminal: its ID never turns into an applied receipt.
      if (f.refused?.has(args.request.id) || f.refuseConfigure && f.refuseConfigure-- > 0) {
        f.refused ??= new Set(); f.refused.add(args.request.id)
        const refused = { schema: 'aiterm.agent-configure-request-result.v1',
        binding: { ...args.request, session_id: args.session_id }, request_state: 'terminal', outcome: 'not_applied',
        later_effect: 'excluded', terminal_at: '2026-11-13T06:33:29.063Z', observed_at: '2026-11-13T06:33:29.109Z',
        current: { availability: 'unsupported' }, result: null }
        // a78: Aiterm's picker refusal is an isError reply with its code in _meta (AitermClient: configureRefusal); a
        // running-turn refusal has none.
        if (f.pickerRefusal && args.action === 'apply') throw Object.assign(new Error('aiterm: CLAUDE_MODEL_NOT_IN_PICKER vendor=claude session=x\nClaude Codeの /model の選ぶ画面に fable がありません。'),
          { aitermResponseReturned: true, configureRefusal: { code: 'CLAUDE_MODEL_NOT_IN_PICKER', relaunch: true } })
        return { structuredContent: refused }
      }
      return { structuredContent: { schema: 'aiterm.agent-configure-request-result.v1',
        binding: { ...args.request, session_id: args.session_id }, request_state: 'terminal', outcome: 'applied',
        later_effect: 'unconfirmed', terminal_at: '2026-11-06T15:00:00.000Z', observed_at: '2026-11-06T15:00:00.000Z',
        current: { availability: 'unsupported' }, result: { schema: 'aiterm.agent-configure-result.v1',
          session_id: args.session_id, provider: 'codex', harness: 'codex-cli', model: args.model ?? bot.model,
          reasoning_effort: args.reasoning_effort ?? bot.reasoningEffort, fast: args.fast ?? bot.fastMode } } }
    }
    if (name === 'agent_launch') {
      f.exists = true
      return { structuredContent: { schema: 'aiterm.agent-launch-result.v1', session_id: args.session_name,
        launch_id: f.launch, fast: false, startup: { status: 'ready' }, initial_prompt: { status: 'not_requested' } } }
    }
    if (name === 'pty_send' && !f.exists) throw Object.assign(Error('agent missing, input not sent'), { code: 'AGENT_SESSION_REQUIRED' })
    if (name === 'pty_send' && f.onSend) return f.onSend(args)
    if (name === 'pty_send') return { structuredContent: { schema: 'aiterm.pty-send-result.v1', mode: 'agent_dispatch',
      session_id: bot.session ?? bot.id, launch_id: f.launch, event_cursor: 1, wait_process: { executable: 'fixture', args: [] } } }
    if (name === 'pty_read') return { structuredContent: { mode: 'agent_transcript', text: 'reply' } }
    if (name === 'pty_close') { f.exists = false; return { structuredContent: { schema: 'aiterm.pty-close-result.v1', session_id: args.session_id, outcome: 'closed' } } }
    throw Error(`unexpected ${name}`)
  } }
  const intents = new ConfigurationIntents(join(root, 'configuration-intents'), { ownerUid: process.getuid() })
  const requests = new ConfigurationRequests({ client, intents })
  const transport = createManagedTransport({ client, configurationRequests: requests,
    handoffContext: async () => '', waitProcess: async () => { await f.onWait?.(); return { outcome: 'done' } }, reportError: value => f.diagnostics.push(value) })
  const logPath = join(root, 'messages.jsonl')
  const messenger = new BellTeamMessenger({ bots: new Map([[bot.id, bot]]), transport, logPath })
  return Object.assign(f, { root, bot, client, intents, requests, transport, messenger, logPath })
}

test('Owner input to an existing busy Codex seat does not configure or require an applied audit', async t => {
  const f = await fixture(t, true)
  f.state = 'busy'
  f.onSend = () => ({ structuredContent: { mode: 'agent_steer' } })
  const input = f.messenger.userTurn({ target: f.bot.id, message: 'go' })
  assert.equal((await input.accepted).delivery, 'steered')
  await input
  assert.equal(f.calls.filter(c => c.name === 'pty_send').length, 1)
  assert.equal(f.calls.some(c => c.name === 'agent_configure'), false)
  assert.equal(f.calls.some(c => c.name === 'pty_observe'), false)
  assert.equal(f.requests.view(f.bot.id), null)
  const records = (await readFile(f.logPath, 'utf8')).trim().split('\n').map(JSON.parse)
  assert.equal(records.some(row => row.delivery === 'failed' || row.delivery_error), false)
})

test('successful input never waits for observation, even if observation is unavailable', async t => {
  const f = await fixture(t, true)
  for (const observation of [null, { schema: 'wrong', exists: false }, { schema: 'aiterm.pty-observe-result.v1', session_id: 'wrong-seat', exists: false, launch_id: null }]) {
    f.transport.observe = async () => { if (observation === null) throw Error('observation unavailable'); return observation }
    await f.messenger.userTurn({ target: f.bot.id, message: 'independent new input' })
  }
  assert.equal(f.calls.filter(c => c.name === 'pty_send').length, 3)
  assert.equal(f.calls.some(c => ['agent_configure', 'agent_launch', 'pty_close'].includes(c.name)), false)
})

test('saved settings wait for the captured turn, allow Owner steer, and persist before the next turn', { timeout: 3000 }, async t => {
  const f = await fixture(t, true)
  const done = Promise.withResolvers(), applying = Promise.withResolvers(), applied = Promise.withResolvers()
  f.onWait = () => done.promise
  let sends = 0
  f.onSend = () => ({ structuredContent: ++sends === 2 ? { mode: 'agent_steer' }
    : { mode: 'agent_dispatch', event_cursor: sends, wait_process: { executable: 'fixture', args: [] } } })
  const first = f.transport.turn(f.bot, 'first', { queue: { groupId: 'first' } })
  await first.accepted
  const old = { ...f.bot }
  f.bot.model = 'new-model'
  f.bot.reasoningEffort = 'medium'
  f.bot.fastMode = true
  f.onConfigure = async () => { applying.resolve(); await applied.promise }
  const change = f.transport.reconfigure(old, f.bot)
  const steer = f.messenger.userTurn({ target: f.bot.id, message: 'go' })
  assert.equal((await steer.accepted).delivery, 'steered')
  assert.equal(f.calls.some(c => c.name === 'agent_configure'), false)
  done.resolve()
  // Queue as soon as the boundary is reached, before the earlier transcript/callback work finishes. The turns share one wait
  // process (#2711), so the boundary now takes a few ticks after the wait settles; wait for it instead of racing it.
  while (!f.transport.activity.configurationChanges.get(f.bot.id)?.atBoundary?.()) await new Promise(resolve => setImmediate(resolve))
  const next = f.transport.turn(f.bot, 'next', { queue: { groupId: 'next' } })
  await applying.promise
  assert.equal(sends, 2, 'next turn waits for actual settings apply')
  applied.resolve()
  await change
  assert.equal(f.requests.view(f.bot.id).receipt_persisted, true)
  assert.equal(f.requests.view(f.bot.id).receipt.outcome, 'applied')
  assert.deepEqual(f.requests.view(f.bot.id).requested, { model: 'new-model', reasoning_effort: 'medium', fast: true })
  await Promise.all([first, steer, next])
  const names = f.calls.filter(c => ['agent_configure', 'pty_send'].includes(c.name)).map(c => c.name)
  assert.deepEqual(names, ['pty_send', 'pty_send', 'agent_configure', 'pty_send'])
  assert.equal(f.transport.queueItems().some(row => row.status === 'failed'), false)
})

test('a confirmed absent seat still launches once with saved settings', async t => {
  const f = await fixture(t, false)
  await f.messenger.userTurn({ target: f.bot.id, message: 'first after restart' })
  const launch = f.calls.find(c => c.name === 'agent_launch').args
  assert.equal(launch.model, f.bot.model)
  assert.equal(launch.reasoning_effort, 'high')
  assert.equal(launch.fast, false)
  assert.equal(f.calls.filter(c => c.name === 'agent_launch').length, 1)
  assert.equal(f.calls.filter(c => c.name === 'pty_send').length, 2)
  assert.equal(f.calls.some(c => c.name === 'agent_configure'), false)
})


test('native completion rejection remains visible without blocking an independent next input', async t => {
  const f = await fixture(t, true)
  f.onWait = async () => { throw Error('native completion unavailable') }
  const first = f.transport.turn(f.bot, 'first', { onStatus: async () => { await new Promise(resolve => setImmediate(resolve)) } })
  await first.accepted
  await assert.rejects(first, /native completion unavailable/)
  f.onWait = null
  const next = f.transport.turn(f.bot, 'independent next input')
  await next.accepted
  await next
  assert.equal(f.calls.filter(c => c.name === 'pty_send').length, 2)
})


test('refusal recovery never replaces a seat on uncertain input, and never closes on invalid identity evidence', async t => {
  const f = await fixture(t, true)
  f.transport.observe = async () => ({ schema: 'aiterm.pty-observe-result.v1', session_id: f.bot.id, exists: false, launch_id: null })
  f.onSend = () => { throw Object.assign(Error('BOT_SEND_OUTCOME_UNKNOWN'), { code: 'BOT_SEND_OUTCOME_UNKNOWN' }) }
  await assert.rejects(f.transport.turn(f.bot, 'independent input'), error => error.code === 'BOT_SEND_OUTCOME_UNKNOWN')
  assert.equal(f.calls.some(c => ['agent_launch', 'pty_close'].includes(c.name)), false)
  // An unreadable observation closes nothing; the seat's own launch is still attempted (wake-first).
  for (const observed of [{ schema: 'wrong', exists: false },
    { schema: 'aiterm.pty-observe-result.v1', session_id: 'other-seat', exists: false, launch_id: null }]) {
    f.transport.observe = async () => observed
    f.onSend = () => { throw Object.assign(Error('BOT_INPUT_NOT_READY'), { code: 'BOT_INPUT_NOT_READY' }) }
    await f.transport.turn(f.bot, 'independent input').catch(() => {})
  }
  assert.equal(f.calls.some(c => c.name === 'pty_close'), false)
  assert.equal(f.calls.filter(c => c.name === 'agent_launch').length, 2)
})

// A turn may end only after the transport has handled the refusal (its stderr line); a fixed sleep lost this race under host load.
function refusalHandled(t) {
  const handled = Promise.withResolvers(), write = process.stderr.write
  process.stderr.write = function (chunk, ...rest) { if (String(chunk).includes('not applied while a turn runs')) handled.resolve(); return write.call(this, chunk, ...rest) }
  t.after(() => { process.stderr.write = write })
  return handled.promise
}

// a53 (production 2026-11-13 06:33Z): the after_turn delivery started the next turn before BellTeam saw the captured turn end.
// The apply then met a running turn, Aiterm refused it (not_applied, not issued), and nothing applied it later.
test('settings refused because a new turn already runs are applied again when that turn ends', { timeout: 3000 }, async t => {
  const f = await fixture(t, true)
  const waits = [Promise.withResolvers(), Promise.withResolvers()]
  let waitIndex = 0, sends = 0
  f.onWait = () => waits[waitIndex++].promise
  f.onSend = () => ({ structuredContent: { mode: 'agent_dispatch', event_cursor: ++sends, wait_process: { executable: 'fixture', args: [] } } })
  const first = f.transport.turn(f.bot, 'first', { queue: { groupId: 'first' } })
  await first.accepted
  const old = { ...f.bot }
  f.bot.model = 'opus'
  const requestId = '6f1c2d3e-4a5b-4c6d-8e7f-0123456789ab'
  const change = f.transport.reconfigure(old, f.bot, { requestId })
  // The CLI already ended 'first'; Aiterm takes the continuation as a new turn before BellTeam's completion wait returns.
  const next = f.transport.turn(f.bot, 'continue', { queue: { groupId: 'next' } })
  await next.accepted
  f.refuseConfigure = 1
  const handled = refusalHandled(t)
  waits[0].resolve()
  await handled
  assert.equal(f.calls.filter(c => c.name === 'agent_configure').length, 1, 'refused while the new turn runs')
  waits[1].resolve()
  await change.catch(() => {})
  const ids = f.calls.filter(c => c.name === 'agent_configure').map(c => c.args.request.id)
  assert.equal(ids.length, 2)
  assert.equal(ids[0], requestId)
  assert.notEqual(ids[1], requestId, 'the retry is a new request; the refused ID stays terminal')
  const result = await change
  assert.equal(result.configurationRequest.binding.id, ids[1])
  assert.equal(f.requests.view(f.bot.id).receipt.outcome, 'applied')
  assert.equal(f.requests.view(f.bot.id).requested.model, 'opus')
  await Promise.all([first, next])
})

// a78 (2026-11-14): Aiterm refused in the model picker while the continuation turn ran. That refusal names its code; it is not a
// running-turn refusal, so it ends at once as a visible not_applied with its reason and is never retried behind the next turn.
test('a picker refusal at the boundary is not retried as a running-turn refusal', { timeout: 3000 }, async t => {
  const f = await fixture(t, true)
  const waits = [Promise.withResolvers(), Promise.withResolvers()]
  let waitIndex = 0, sends = 0
  f.onWait = () => waits[waitIndex++].promise
  f.onSend = () => ({ structuredContent: { mode: 'agent_dispatch', event_cursor: ++sends, wait_process: { executable: 'fixture', args: [] } } })
  const first = f.transport.turn(f.bot, 'first', { queue: { groupId: 'first' } })
  await first.accepted
  const old = { ...f.bot }
  f.bot.model = 'fable'
  const change = f.transport.reconfigure(old, f.bot, { requestId: '7a1c2d3e-4a5b-4c6d-8e7f-0123456789ab' })
  const next = f.transport.turn(f.bot, 'continue', { queue: { groupId: 'next' } })
  await next.accepted
  f.refuseConfigure = 1; f.pickerRefusal = true
  waits[0].resolve()
  const error = await change.then(() => assert.fail('a picker refusal must reject'), value => value)
  assert.equal(error.code, 'CONFIGURATION_NOT_APPLIED')
  assert.deepEqual(error.refusal, { code: 'CLAUDE_MODEL_NOT_IN_PICKER', relaunch: true })
  assert.match(error.reason, /fable がありません/u)
  assert.equal(f.calls.filter(c => c.name === 'agent_configure' && c.args.action === 'apply').length, 1, 'never retried')
  waits[1].resolve()
  await Promise.all([first, next])
})

// b8 (2026-11-15): Claude's picker switches the model while a turn runs, so a model/effort-only change does not wait for the turn.
test('a Claude model change is applied while its turn runs, without waiting for the turn', { timeout: 3000 }, async t => {
  const f = await fixture(t, true, 'claude')
  const wait = Promise.withResolvers()
  f.onWait = () => wait.promise
  f.onSend = () => ({ structuredContent: { mode: 'agent_dispatch', event_cursor: 1, wait_process: { executable: 'fixture', args: [] } } })
  const first = f.transport.turn(f.bot, 'first', { queue: { groupId: 'first' } })
  await first.accepted
  const old = { ...f.bot }
  f.bot.model = 'fable'
  const result = await f.transport.reconfigure(old, f.bot, { requestId: '8b1c2d3e-4a5b-4c6d-8e7f-0123456789ab' })
  assert.equal(f.calls.filter(c => c.name === 'agent_configure' && c.args.action === 'apply').length, 1, 'applied before the turn ended')
  assert.equal(result.configurationRequest.outcome ?? f.requests.view(f.bot.id).receipt.outcome, 'applied')
  wait.resolve()
  await first
})

test('a Claude fast change and a non-Claude model change still wait for the running turn', { timeout: 3000 }, async t => {
  for (const [harness, change] of [['claude', bot => { bot.fastMode = true }], ['codex', bot => { bot.model = 'opus' }]]) {
    const f = await fixture(t, true, harness)
    const wait = Promise.withResolvers()
    f.onWait = () => wait.promise
    f.onSend = () => ({ structuredContent: { mode: 'agent_dispatch', event_cursor: 1, wait_process: { executable: 'fixture', args: [] } } })
    const first = f.transport.turn(f.bot, 'first', { queue: { groupId: 'first' } })
    await first.accepted
    const old = { ...f.bot }
    change(f.bot)
    const pending = f.transport.reconfigure(old, f.bot, { requestId: '9b1c2d3e-4a5b-4c6d-8e7f-0123456789ab' })
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(f.calls.some(c => c.name === 'agent_configure' && c.args.action === 'apply'), false, `${harness} waits`)
    wait.resolve()
    await Promise.all([first, pending.catch(() => {})])
  }
})

test('a Claude in-turn apply that Aiterm refuses while the turn runs is applied again at the end of the turn', { timeout: 3000 }, async t => {
  const f = await fixture(t, true, 'claude')
  const wait = Promise.withResolvers()
  f.onWait = () => wait.promise
  f.onSend = () => ({ structuredContent: { mode: 'agent_dispatch', event_cursor: 1, wait_process: { executable: 'fixture', args: [] } } })
  const first = f.transport.turn(f.bot, 'first', { queue: { groupId: 'first' } })
  await first.accepted
  const old = { ...f.bot }
  f.bot.model = 'opus'
  f.refuseConfigure = 1
  const requestId = 'ab1c2d3e-4a5b-4c6d-8e7f-0123456789ab'
  const handled = refusalHandled(t)
  const change = f.transport.reconfigure(old, f.bot, { requestId })
  await handled
  assert.equal(f.calls.filter(c => c.name === 'agent_configure' && c.args.action === 'apply').length, 1, 'refused mid-turn')
  wait.resolve()
  await change
  const ids = f.calls.filter(c => c.name === 'agent_configure' && c.args.action === 'apply').map(c => c.args.request.id)
  assert.equal(ids.length, 2)
  assert.notEqual(ids[1], requestId)
  assert.equal(f.requests.view(f.bot.id).receipt.outcome, 'applied')
  await first
})

// a425 (BugHub b515): root Aiterm refuses a tracked configure to a terminal (REMOTE_UNSUPPORTED), so a remote seat gets the untracked call.
test('a remote seat model change is applied by the untracked configure, a local seat keeps the tracked one', { timeout: 3000 }, async t => {
  for (const remote of [true, false]) {
    const f = await fixture(t, true, 'claude')
    if (remote) Object.assign(f.bot, { terminalId: 'terminal-mac', projectRoot: '/Users/x/p' })
    f.onConfigure = args => { if (remote && (args.request || args.action)) throw Object.assign(new Error('aiterm: REMOTE_UNSUPPORTED: tracked configuration requires the exact local connection; not issued'), { aitermResponseReturned: true }) }
    const old = { ...f.bot }
    f.bot.model = 'opus'
    const result = await f.transport.reconfigure(old, f.bot)
    const [call] = f.calls.filter(c => c.name === 'agent_configure')
    assert.equal(result.mode, 'configure')
    assert.equal(call.args.model, 'opus')
    assert.equal(Boolean(call.args.request), !remote)
    assert.equal(Boolean(result.configurationRequest), !remote)
  }
})
