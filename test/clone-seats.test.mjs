import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AitermTransport } from '../src/aiterm-transport.mjs'
import { AitermClient } from '../src/aiterm-client.mjs'
import { RemoteSeats } from '../src/remote-seats.mjs'

const CLONE = '0123456789ab'
const NAME = `bot-aaaa1111-clone-${CLONE}`

async function fixture(t, { launch = null, send = null, project = null, launchGate = null } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'clone-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const calls = [], tracked = [], seats = new Map()
  let finish
  const turn = new Promise(resolve => { finish = resolve })
  const client = { call: async (name, args, options) => {
    calls.push({ name, args, options })
    const id = args.session_id ?? args.session_name
    if (name === 'agent_launch') {
      await options?.privateEnv?.resolve()
      if (launch) await launch(args, calls)
      seats.set(id, 'idle')
      return { structuredContent: { schema: 'aiterm.agent-launch-result.v1', session_id: id, harness: args.harness, launch_id: 'b'.repeat(32), startup: { status: 'ready' }, initial_prompt: { status: 'not_requested' } } }
    }
    if (name === 'pty_observe') {
      const state = seats.get(id) ?? 'missing'
      return { structuredContent: { schema: 'aiterm.pty-observe-result.v1', session_id: id, exists: state !== 'missing', state, launch_id: state === 'missing' ? null : 'b'.repeat(32) } }
    }
    if (name === 'pty_send') {
      if (send) await send(args)
      if (seats.get(id) === 'busy') return { structuredContent: { mode: 'agent_steer' } }
      seats.set(id, 'busy')
      return { structuredContent: { mode: 'agent_dispatch', input_id: 'a'.repeat(32), event_cursor: 1, wait_process: { command: 'wait', args: ['--session', id] } } }
    }
    if (name === 'pty_close') { if (args.hibernate) seats.set(id, 'hibernated'); else seats.delete(id) }
    if (name === 'pty_read') return { structuredContent: { schema: 'aiterm.pty-read-result.v1', mode: 'agent_transcript', text: 'the answer' } }
    return { content: [], structuredContent: {} }
  } }
  const transport = new AitermTransport({ client, waitProcess: async () => { await turn; seats.set(NAME, 'idle'); return { outcome: 'done' } },
    runtimeLaunchesPath: join(root, 'state', 'launches.json'), trackCompletion: promise => tracked.push(promise), interimInterval: 60_000, launchGate,
    requestStop: async sessions => ({ status: 'sent', targets: sessions.map(session_id => ({ session_id, status: 'sent' })) }) })
  transport.captureLaunchRuntime = async () => null
  const bot = { id: 'bot-aaaa1111', name: 'Aaaa', harness: 'claude', project: project ?? root }
  transport.resolveBot = () => bot
  const input = extra => ({ bot, cloneId: CLONE, sessionName: NAME, project: bot.project, cwd: join(bot.project, 'work', '.clones', CLONE),
    resume: false, origin: 'sweep', addendumPrompt: 'your task', initialPrompt: 'go', ...extra })
  const registry = async () => JSON.parse(await readFile(join(root, 'state', 'clone-seats.json'), 'utf8'))
  return { transport, bot, calls, tracked, seats, input, finish: () => finish(), registry }
}

test('runClone launches in the clone folder apart from the main seat and reports the finished turn', async t => {
  const f = await fixture(t)
  const turns = []
  f.transport.onCloneTurn(turn => turns.push(turn))
  assert.deepEqual(await f.transport.runClone(f.input()), { accepted: true, sessionName: NAME })
  const launched = f.calls.find(call => call.name === 'agent_launch')
  assert.equal(launched.args.cwd, join(f.bot.project, 'work', '.clones', CLONE))
  assert.equal(launched.args.append_system_prompt, 'your task')
  assert.deepEqual(launched.options.cloneEnv, { THROUGHLINE_SESSION_KIND: 'clone', THROUGHLINE_CLONE_ID: CLONE, THROUGHLINE_PROJECT_PATH: f.bot.project })
  assert.equal(f.calls.find(call => call.name === 'pty_send').args.session_id, NAME)
  assert.equal(f.transport.isIdle(f.bot.id), true)
  assert.deepEqual(f.transport.cloneLoad(), [{ sessionName: NAME, botId: f.bot.id, harness: 'claude', turn: 'working' }])
  assert.deepEqual(await f.transport.cloneStatus(f.input()), { state: 'live', turn: 'working' })
  assert.deepEqual(await f.transport.stopClone(f.input()), { result: 'busy' })
  f.finish()
  await Promise.all(f.tracked)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(turns.map(turn => [turn.sessionName, turn.outcome, turn.answer]), [[NAME, 'completed', 'the answer']])
  assert.equal((await f.registry())[NAME].phase, 'open')
  assert.deepEqual(await f.transport.stopClone(f.input()), { result: 'absent' })
  assert.deepEqual(await f.registry(), {})
  assert.deepEqual(await f.transport.cloneStatus(f.input()), { state: 'absent', turn: 'idle' })
})

test('a wrong folder or name is refused before anything is launched, and a sweep launch waits while memory is full', async t => {
  const f = await fixture(t, { launchGate: { tight: async () => true, launched: () => null, record: null } })
  await assert.rejects(f.transport.runClone(f.input({ cwd: f.bot.project })), { code: 'CLONE_LAUNCH_FAILED', permanent: true })
  await assert.rejects(f.transport.runClone(f.input({ sessionName: f.bot.id })), { code: 'CLONE_LAUNCH_FAILED' })
  await assert.rejects(f.transport.runClone(f.input()), { code: 'CLONE_LAUNCH_HELD_MEMORY', effect: 'not_started' })
  assert.equal(f.calls.length, 0)
})

test('a refused first launch leaves no row', async t => {
  const f = await fixture(t, { launch: () => { throw Object.assign(new Error('aiterm: AGENT_STARTUP_BLOCKED'), { aitermResponseReturned: true }) } })
  await assert.rejects(f.transport.runClone(f.input()), { code: 'CLONE_LAUNCH_FAILED', effect: 'not_started' })
  assert.deepEqual(await f.registry(), {})
})

test('a hibernated clone wakes with its conversation; a definitive resume refusal makes it absent', async t => {
  let refuse = false
  const f = await fixture(t, { launch: args => { if (refuse && args.require_existing_resume) throw Object.assign(new Error('aiterm: AGENT_RESUME_FAILED: gone'), { aitermResponseReturned: true }) } })
  await f.transport.runClone(f.input())
  f.finish()
  await Promise.all(f.tracked)
  await f.transport.closeIdleClones({ bots: new Map([[f.bot.id, f.bot]]), idleMs: 0 })
  assert.equal(f.calls.some(call => call.args.hibernate), false, 'an observation without the quiet facts keeps the seat')
  f.seats.set(NAME, 'hibernated')
  assert.deepEqual(await f.transport.sendClone(NAME, 'more'), { accepted: true })
  assert.equal(f.calls.filter(call => call.name === 'agent_launch').at(-1).args.require_existing_resume, true)
  await Promise.all(f.tracked)
  f.seats.set(NAME, 'hibernated')
  refuse = true
  await assert.rejects(f.transport.sendClone(NAME, 'again'), { code: 'CLONE_GONE', effect: 'not_started' })
  assert.deepEqual(await f.transport.cloneStatus(f.input()), { state: 'absent', turn: 'idle' })
  await assert.rejects(f.transport.runClone(f.input({ resume: true })), { code: 'CLONE_RESUME_UNAVAILABLE' })
})

test('a resume Aiterm answers as unavailable is a gone conversation, and the clone then launches fresh', async t => {
  const aiterm = new AitermClient()
  aiterm.client = { request: async () => ({ tools: [{ name: 'agent_launch', inputSchema: { properties: { harness: { enum: ['claude-machine'] }, require_existing_resume: { type: 'boolean' } } } }] }),
    callTool: async () => ({ isError: true, content: [], _meta: { 'aiterm/resume_unavailable': { schema: 'aiterm.agent-resume-unavailable.v1',
      code: 'AGENT_RESUME_UNAVAILABLE', session_id: NAME, outcome: 'unavailable', effect: 'not_started', input: 'not_sent' } } }) }
  const f = await fixture(t, { launch: args => args.require_existing_resume ? aiterm.call('agent_launch', args) : undefined })
  await f.transport.runClone(f.input())
  f.finish()
  await Promise.all(f.tracked)
  f.seats.set(NAME, 'hibernated')
  await assert.rejects(f.transport.runClone(f.input({ resume: true })), { code: 'CLONE_RESUME_UNAVAILABLE', effect: 'not_started' })
  assert.deepEqual(await f.transport.cloneStatus(f.input()), { state: 'absent', turn: 'idle' })
  assert.deepEqual(await f.transport.runClone(f.input()), { accepted: true, sessionName: NAME })
})

test('a resume sends the launched arguments, whatever the Bot settings are by then', async t => {
  const f = await fixture(t)
  await f.transport.runClone(f.input())
  f.finish()
  await Promise.all(f.tracked)
  f.seats.set(NAME, 'hibernated')
  f.bot.fastMode = !f.bot.fastMode
  await f.transport.sendClone(NAME, 'more')
  const [first, resumed] = f.calls.filter(call => call.name === 'agent_launch').map(call => call.args)
  assert.equal(resumed.require_existing_resume, true)
  for (const key of ['harness', 'model', 'reasoning_effort', 'fast']) assert.equal(resumed[key], first[key], key)
})

test('notify with clone reports only its status, and an unknown clone is gone', async t => {
  const f = await fixture(t)
  await f.transport.runClone(f.input())
  f.finish()
  await Promise.all(f.tracked)
  const statuses = []
  const clone = { cloneId: CLONE, sessionName: NAME }
  assert.deepEqual(await f.transport.notify(f.bot, 'reply', { clone, onStatus: async status => statuses.push(status) }), { delivery: 'running' })
  await Promise.all(f.tracked)
  assert.deepEqual(statuses, ['running', 'delivered'])
  await assert.rejects(f.transport.notify(f.bot, 'reply', { clone: { cloneId: 'ffffffffffff', sessionName: 'bot-aaaa1111-clone-ffffffffffff' } }), { code: 'CLONE_GONE' })
})

test('a file steered into a busy clone stays readable until its next new turn', async t => {
  const f = await fixture(t)
  await f.transport.runClone(f.input())
  const image = { data: Buffer.from('png').toString('base64'), mime: 'image/png' }
  assert.deepEqual(await f.transport.notify(f.bot, 'look', { clone: { cloneId: CLONE, sessionName: NAME }, images: [image] }), { delivery: 'steered' })
  await new Promise(resolve => setTimeout(resolve, 20))
  const [path] = f.calls.filter(call => call.name === 'pty_send').at(-1).args.image
  assert.equal(await readFile(path, 'utf8'), 'png')
  f.finish()
  await Promise.all(f.tracked)
  assert.equal(await readFile(path, 'utf8'), 'png')
  await f.transport.sendClone(NAME, 'next')
  await assert.rejects(readFile(path), { code: 'ENOENT' })
})

test('a Bot stop closes its clones, and removal halts while a close is unanswered', async t => {
  const f = await fixture(t)
  await f.transport.runClone(f.input())
  const original = f.transport.client.call
  f.transport.client.call = async (name, args, options) => {
    if (name === 'pty_close' && args.session_id === NAME) throw new Error('timeout')
    return original(name, args, options)
  }
  await assert.rejects(f.transport.stop(f.bot, undefined, { allSessions: true }), { code: 'BOT_STOP_UNCONFIRMED' })
  assert.deepEqual((await f.transport.interruptMany([f.bot])).unconfirmedBotIds, [f.bot.id])
  f.transport.client.call = original
  assert.deepEqual((await f.transport.interruptMany([f.bot])).unconfirmedBotIds, [])
  assert.deepEqual(await f.registry(), {})
  f.finish()
})

test('a gemini-web clone without its chat record is gone and reads absent', async t => {
  const f = await fixture(t)
  let lost = false
  f.transport.geminiWebSeats.owns = () => true
  f.transport.geminiWebSeats.assertBrowserInput = () => {}
  f.transport.geminiWebSeats.gate = () => {}
  f.transport.geminiWebSeats.port = { run: async ({ emit }) => {
    if (lost) throw Object.assign(new Error('GEMINI_WEB_CLONE_GONE'), { code: 'GEMINI_WEB_CLONE_GONE' })
    emit({ kind: 'sent' })
    return { text: 'ok' }
  } }
  f.bot.harness = 'gemini-web'
  await f.transport.runClone(f.input())
  await Promise.all(f.tracked)
  lost = true
  await assert.rejects(f.transport.sendClone(NAME, 'more'), { code: 'CLONE_GONE', effect: 'not_started' })
  assert.deepEqual(await f.transport.cloneStatus(f.input()), { state: 'absent', turn: 'idle' })
  assert.equal(f.calls.length, 0, 'no Aiterm call')
})

test('notify hands a gemini-web clone images the port can read, and files as bytes', async t => {
  const f = await fixture(t), runs = []
  f.transport.geminiWebSeats.owns = () => true
  f.transport.geminiWebSeats.assertBrowserInput = () => {}
  f.transport.geminiWebSeats.gate = () => {}
  f.transport.geminiWebSeats.port = { run: async ({ text, images, files, emit }) => { runs.push({ text, images, files }); emit({ kind: 'sent' }); return { text: 'ok' } } }
  f.bot.harness = 'gemini-web'
  await f.transport.runClone(f.input())
  await Promise.all(f.tracked)
  await f.transport.notify(f.bot, 'look', { clone: { cloneId: CLONE, sessionName: NAME },
    images: [{ data: 'aGk=', mime: 'image/jpeg' }, { path: '/shared/a.png' }], files: [{ name: 'note.txt', mime: 'text/plain', data: 'aGk=' }] })
  await Promise.all(f.tracked)
  assert.deepEqual(runs[1].images, [{ data: 'aGk=', mime: 'image/jpeg' }, '/shared/a.png'])
  assert.match(runs[1].text, /^look\n\n[\s\S]*- note\.txt（text\/plain、2バイト）$/u)
  assert.deepEqual(runs[1].files, [{ name: 'note.txt', mime: 'text/plain', size: 2, data: 'aGk=' }])
})

test('clone words before the answer reach the listener in order, ahead of the turn report', async t => {
  const f = await fixture(t), seen = []
  f.transport.readInterim = async () => ({ event_cursor: 1, words: [
    { seq: 1, text: 'looking', kind: 'interim', at: 'T1' }, { seq: 2, text: 'limit', kind: 'error' }, { seq: 3, text: 'testing', kind: 'interim', at: 'T2' }, { seq: 4, text: 'the answer', kind: 'answer' }] })
  f.transport.onCloneWords(word => seen.push([word.cloneId, word.seq, word.text, word.at]))
  f.transport.onCloneTurn(turn => seen.push(turn.outcome))
  await f.transport.runClone(f.input())
  f.finish()
  await Promise.all(f.tracked)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(seen, [[CLONE, 1, 'looking', 'T1'], [CLONE, 2, 'testing', 'T2'], 'completed'])
})

test('a first launch without an answer keeps its row until Aiterm shows the seat missing', async t => {
  const f = await fixture(t, { launch: () => { throw new Error('timeout') } })
  await assert.rejects(f.transport.runClone(f.input()), { code: 'CLONE_LAUNCH_UNKNOWN', effect: 'unknown' })
  assert.equal((await f.registry())[NAME].phase, 'launching')
  assert.deepEqual(await f.transport.cloneStatus(f.input()), { state: 'absent', turn: 'idle' })
  assert.deepEqual(await f.registry(), {})
})

test('a launch cut by a lost connection stays unknown and its empty seat is closed once the terminal answers', async t => {
  const lost = () => { throw Object.assign(new Error('aiterm: CONNECTION_LOST: ssh ended'), { aitermResponseReturned: true }) }
  let reachable = false, shell = false
  const f = await fixture(t, { launch: () => { shell = true; lost() } })
  const original = f.transport.client.call
  f.transport.client.call = async (name, args, options) => {
    if (name === 'pty_close') {
      if (!reachable) lost()
      shell = false
    }
    if (name === 'pty_observe' && shell) {
      return { structuredContent: { schema: 'aiterm.pty-observe-result.v1', session_id: NAME, exists: true, pane_alive: true, harness_alive: false, state: 'dead' } }
    }
    return original(name, args, options)
  }
  await assert.rejects(f.transport.runClone(f.input()), { code: 'CLONE_LAUNCH_UNKNOWN', effect: 'unknown' })
  assert.equal((await f.registry())[NAME].phase, 'launching')
  assert.deepEqual(await f.transport.cloneStatus(f.input()), { state: 'unknown', turn: 'unknown' })
  assert.equal((await f.registry())[NAME].phase, 'launching')
  reachable = true
  assert.deepEqual(await f.transport.cloneStatus(f.input()), { state: 'absent', turn: 'idle' })
  assert.equal(shell, false)
  assert.deepEqual(await f.registry(), {})
})

test('a refused first send whose close is not answered leaves an open row', async t => {
  const f = await fixture(t, { send: () => { throw new Error('refused') } })
  const original = f.transport.client.call
  f.transport.client.call = async (name, args, options) => {
    if (name === 'pty_close') throw new Error('timeout')
    return original(name, args, options)
  }
  await assert.rejects(f.transport.runClone(f.input()), { code: 'CLONE_LAUNCH_UNKNOWN' })
  assert.equal((await f.registry())[NAME].phase, 'open')
})

test('a terminal member clone launches on the terminal, forwards its transcript as a clone, and resumes only from a hibernated record', async t => {
  const root = await mkdtemp(join(tmpdir(), 'clone-remote-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const calls = [], tracked = [], revoked = [], ingested = []
  let state = 'missing'
  const client = { call: async (name, args, options) => {
    calls.push({ name, args, options })
    if (name === 'agent_launch') { state = 'idle'; return { structuredContent: { session_id: args.session_name, launch_id: 'b'.repeat(32) } } }
    if (name === 'pty_observe') return { structuredContent: { schema: 'aiterm.pty-observe-result.v1', session_id: args.session_id, exists: state !== 'missing', state } }
    if (name === 'pty_send') return { structuredContent: { mode: 'agent_dispatch', input_id: 'a'.repeat(32), wait_process: { command: 'wait', args: ['--session', args.session_id] } } }
    if (name === 'pty_close') state = args.hibernate ? 'hibernated' : 'missing'
    if (name === 'pty_read') return { structuredContent: { schema: 'aiterm.pty-read-result.v1', mode: 'agent_transcript', text: 'done' } }
    return { content: [], structuredContent: {} }
  } }
  const terminals = { connection: { target: async request => ({ terminal: { ref: 'mac' }, cwd: request.projectRoot, accountOwner: 'user' }) }, watch: () => () => {} }
  const ingress = { seatCredential: { issue: async request => { assert.equal(request.kind, 'clone'); return { url: 'http://127.0.0.1:1/api/seat-mcp', credentialRef: 'ref' } },
    revoke: async request => { revoked.push(request) }, reveal: async () => 'secret' } }
  let transport
  const remoteSeats = new RemoteSeats({ terminals, ingress, launchContext: async () => ({ text: 'RULES' }), recorded: async name => transport.cloneSeats.record(name),
    throughlineBinary: async () => '/bin/throughline', seatCommand: async command => {
      if (command.executable === 'aiterm-transcript-read') return ingested.length ? { entries: [] } : { entries: [{}], cursor: { claudeSessionId: 'c', offset: 1 } }
      ingested.push(command.args)
      return { status: 'ready', ackedCursor: { claudeSessionId: 'c', offset: 1 } }
    } })
  transport = new AitermTransport({ client: remoteSeats.route(client), remoteSeats, waitProcess: remoteSeats.waitProcess(async () => { state = 'idle'; return { outcome: 'done' } }),
    runtimeLaunchesPath: join(root, 'launches.json'), trackCompletion: promise => tracked.push(promise), interimInterval: 60_000 })
  const bot = { id: 'bot-aaaa1111', name: 'Aaaa', harness: 'claude', project: '/srv/bot', terminalId: 'mac-1', projectRoot: '/Users/quo/app' }
  transport.resolveBot = () => bot
  const cwd = `${bot.projectRoot}/work/.clones/${CLONE}`
  const input = extra => ({ bot, cloneId: CLONE, sessionName: NAME, project: bot.projectRoot, cwd, resume: false, origin: 'sweep', addendumPrompt: 'your task', initialPrompt: 'go', ...extra })

  await transport.runClone(input())
  await Promise.all(tracked)
  const first = calls.find(call => call.name === 'agent_launch')
  assert.equal(first.args.cwd, cwd)
  assert.deepEqual(first.args.terminal, { ref: 'mac' })
  assert.equal(first.args.append_system_prompt, 'RULES\n\nyour task')
  assert.equal('require_existing_resume' in first.args, false)
  assert.ok(first.options.env || first.options.launchProject, 'AitermClient sends privateEnv only with the launch options')
  const env = await first.options.privateEnv.resolve()
  assert.deepEqual([env.THROUGHLINE_SESSION_KIND, env.THROUGHLINE_CLONE_ID, env.THROUGHLINE_PROJECT_PATH], ['clone', CLONE, bot.projectRoot])
  assert.equal(ingested.length, 1)
  assert.match(ingested[0].join(' '), /remote-ingest.*--clone.*"sessionKind":"clone"/u)

  await assert.rejects(transport.readSeatImage(bot, `${cwd}/shot.png`, 10), { code: 'IMAGE_REMOTE_READ_UNAVAILABLE' })
  assert.equal(calls.findLast(call => call.name === 'image_read').args.session_id, NAME)

  await transport.client.call('pty_close', { session_id: NAME, hibernate: true })
  assert.equal(revoked.length, 0)
  await transport.runClone(input({ resume: true }))
  await Promise.all(tracked)
  const launches = calls.filter(call => call.name === 'agent_launch')
  assert.equal(launches.length, 2)
  assert.equal('require_existing_resume' in launches[1].args, false)

  state = 'missing'
  await assert.rejects(transport.runClone(input({ resume: true })), { code: 'CLONE_RESUME_UNAVAILABLE', effect: 'not_started' })
  assert.deepEqual(await transport.stopClone(input()), { result: 'absent' })
  assert.equal(revoked.length, 1)
})

test('a Turbo Codex seat on a terminal is told to ask for no approval; a server seat keeps its own config', async () => {
  const sent = []
  const transport = new AitermTransport({ client: { call: async (name, args) => {
    if (name === 'stream_send') sent.push(...args.lines)
    return { structuredContent: { state: { effective: { mode: 'default', auto_approve: true } } } }
  } } })
  await transport.applySavedModes({ id: 'bot-s' }, 'bot-s', 'codex-machine')
  assert.deepEqual(sent, [])
  await transport.applySavedModes({ id: 'bot-r', terminalId: 'mac-1' }, 'bot-r', 'codex-machine')
  assert.deepEqual(sent.map(line => line.request.approvalPolicy), ['never'])
})

// Runs one clone turn that ends with `failure` and returns what reached the account registry.
async function limitedTurn(t, { bot = {}, slot = '2nd', failure }) {
  const f = await fixture(t), recorded = [], now = Date.now()
  Object.assign(f.bot, bot)
  f.transport.accounts = { timeZone: 'UTC', now: () => now, selection: async () => ({ slot }), knownLimit: async () => null, limitFor: () => [],
    seatSlot: () => '1st', turnSucceeded: async () => {},
    recordLimit: async input => { recorded.push(input); return { resetAt: new Date(now + 2 * 60 * 60_000).toISOString() } } }
  if (failure) f.transport.waitUntilDone = async () => { throw Object.assign(new Error('AITERM_TURN_RATE_LIMITED: limit'), failure) }
  else quotaSeat(f)
  await f.transport.runClone(f.input())
  await Promise.all(f.tracked)
  return { f, recorded, now }
}

test('a clone limit is recorded on the slot the clone ran on, and the clone is held until its reset', async t => {
  const limitText = "You've hit your weekly limit · resets 3pm (UTC)"
  const { f, recorded, now } = await limitedTurn(t, { failure: { waitOutcome: 'rate_limited', limitText } })
  assert.deepEqual(recorded, [{ harness: 'claude', slot: '2nd', model: null, text: limitText }])
  assert.equal((await f.registry())[NAME].slot, '2nd')
  const resetAt = new Date(now + 2 * 60 * 60_000).toISOString()
  assert.deepEqual(f.transport.cloneSeats.limitWait(f.bot.id, CLONE), { resetAt })
  await assert.rejects(f.transport.sendClone(NAME, 'more'), { code: 'BOT_RATE_LIMIT_WAIT' })
})

// A codex seat whose wait reports its provider quota, as Aiterm does: the real wait path reads and binds the evidence.
function quotaSeat(f) {
  const call = f.transport.client.call, launch = 'b'.repeat(32)
  f.transport.client.call = async (name, args, options) => {
    if (name === 'pty_list') return { structuredContent: { schema: 'aiterm.pty-list-result.v1', sessions: [{ session_id: NAME, harness: 'codex-machine', launch_id: launch, vendor_session_id: 'thread' }] } }
    const result = await call(name, args, options)
    if (name === 'pty_send') Object.assign(result.structuredContent, { session_id: NAME, harness: 'codex-machine', vendor: 'codex', launch_id: launch })
    return result
  }
  f.transport.waitProcess = async () => ({ schema: 'aiterm.agent-wait-result.v1', outcome: 'rate_limited', session_id: NAME, launch_id: launch, vendor: 'codex',
    vendor_session_id: 'thread', operation_id: 'op', turn_id: 'turn', error_kind: null, reset_at: f.resetAt, quota_exhaustion: { source: 'codex_rollout' },
    failure: { category: 'rate_limited', execution: 'started', terminal: true, future_effects: 'unknown', boundary: { event_cursor: 1, operation_id: 'op', turn_id: 'turn' } } })
  f.resetAt = new Date(Date.now() + 60_000).toISOString()
}

test('a clone limit of a shared provider is recorded on that provider when its quota evidence is bound', async t => {
  const { f, recorded } = await limitedTurn(t, { bot: { harness: 'codex', model: 'gpt' } })
  assert.deepEqual(recorded, [{ harness: 'codex', slot: '1st', model: 'gpt', quotaGroup: undefined, resetAt: f.resetAt, text: 'codex_rollout' }])
})

// OpenCode clones (opencode-parity.md "Clone seats"): one launch set with the main seat, and the fuel checked before each input.
async function openCodeClone(t, { model = 'google/m', port = {}, launch = null } = {}) {
  const f = await fixture(t, { launch })
  Object.assign(f.bot, { harness: 'opencode', model })
  const fuel = { on: true, revision: 'r1', ...port }
  f.transport.openCode = { creditEnabled: async () => fuel.on, key: async () => ({ ok: true, key: 'k', revision: fuel.revision }) }
  const launches = () => f.calls.filter(call => call.name === 'agent_launch')
  const ran = async () => { await f.transport.runClone(f.input()); f.finish(); await Promise.all(f.tracked) }
  return { ...f, fuel, launches, ran }
}

test('an OpenCode clone launches with its fuel set and resumes with a replaced key before the input', async t => {
  const f = await openCodeClone(t)
  await f.ran()
  const [first] = f.launches()
  assert.equal(first.args.harness, 'opencode-machine')
  assert.deepEqual(first.args.allowed_providers, ['google'])
  assert.equal(first.args.auto_approve, true)
  assert.equal(Object.hasOwn(first.args, 'fast'), false)
  assert.deepEqual(first.options.privateEnv.names, ['GEMINI_API_KEY'])
  assert.equal((await f.registry())[NAME].keyRevision, 'r1')
  f.fuel.revision = 'r2'
  f.calls.length = 0
  await f.transport.sendClone(NAME, 'more')
  const names = f.calls.map(call => call.name)
  assert.ok(names.indexOf('pty_close') < names.indexOf('agent_launch') && names.indexOf('agent_launch') < names.indexOf('pty_send'))
  const [resumed] = f.launches()
  assert.equal(resumed.args.require_existing_resume, true)
  assert.equal(resumed.args.model, 'google/m')
  assert.deepEqual(resumed.args.allowed_providers, ['google'])
  assert.equal((await f.registry())[NAME].keyRevision, 'r2')
})

test('an OpenCode clone with the switch off takes nothing and is closed; a running turn is not checked', async t => {
  const f = await openCodeClone(t)
  await f.transport.runClone(f.input())
  f.fuel.on = false
  assert.deepEqual(await f.transport.sendClone(NAME, 'steer'), { accepted: true })
  f.finish()
  await Promise.all(f.tracked)
  f.calls.length = 0
  await assert.rejects(f.transport.sendClone(NAME, 'more'), { code: 'CLONE_LAUNCH_HELD_SEAT', effect: 'not_started' })
  assert.deepEqual(f.calls.filter(call => call.name !== 'pty_observe').map(call => [call.name, call.args.hibernate]), [['pty_close', true]])
})

test('an OpenCode clone whose sign-in is needed is held without a row', async t => {
  const f = await openCodeClone(t, { model: 'google-ai-plan/m', launch: () => { throw Object.assign(new Error('AGENT_MACHINE_UNAVAILABLE: reason=sign_in_required x'), { aitermResponseReturned: true }) } })
  await assert.rejects(f.transport.runClone(f.input()), { code: 'CLONE_LAUNCH_HELD_SEAT' })
  assert.deepEqual(await f.registry(), {})
})

test('a replaced key closes a quiet OpenCode clone at once, and a seat already asleep is left alone', async t => {
  const f = await openCodeClone(t)
  await f.ran()
  const quiet = { state: 'idle', reason: 'composer_ready', activity: { post_startup_process_count: 0 }, pending_child_deliveries: 0 }
  f.transport.cloneSeats.observe = async () => ({ state: f.seats.get(NAME) === 'hibernated' ? 'hibernated' : 'live', seen: quiet })
  const closes = () => f.calls.filter(call => call.name === 'pty_close').length
  await f.transport.cloneSeats.closeStale()
  assert.equal(closes(), 0)
  f.fuel.revision = 'r2'
  await f.transport.cloneSeats.closeStale()
  await f.transport.cloneSeats.closeStale()
  assert.equal(closes(), 1)
})
