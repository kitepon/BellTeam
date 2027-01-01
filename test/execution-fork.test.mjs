import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AitermTransport } from '../src/aiterm-transport.mjs'
import { RemoteSeats } from '../src/remote-seats.mjs'

import { BOT_GIT_IDENTITY } from '../src/bot-environment.mjs'
const GIT_NAMES = [...(BOT_GIT_IDENTITY ? ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL'] : []), 'CLAUDE_CODE_DISABLE_AUTO_MEMORY']

const banned = { session_id: 'bot-aaaa1111', vendor_session_id: 'v1', write_ban: { path: '/p', method: 'landlock' } }
const receiptOf = (args, extra = {}) => ({ schema: 'aiterm.agent-launch-result.v1', session_id: args.session_name, launch_id: 'b'.repeat(32), input_id: 'a'.repeat(32),
  event_cursor: 1, wait_process: { command: 'wait', args: ['--session', args.session_name] }, initial_prompt: { status: 'started' }, fork_of: banned, ...extra })

async function fixture({ launch = args => ({ structuredContent: receiptOf(args) }), wait = async () => ({ outcome: 'done' }), remoteSeats = null, bot = {} } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'fork-'))
  const calls = [], tracked = []
  const client = { call: async (name, args, options) => {
    calls.push({ name, args, options })
    if (name === 'agent_launch') return launch(args)
    if (name === 'pty_read') return { structuredContent: { schema: 'aiterm.pty-read-result.v1', mode: 'agent_transcript', text: 'the answer' } }
    return { content: [], structuredContent: {} }
  } }
  const transport = new AitermTransport({ client, waitProcess: wait, remoteSeats, trackCompletion: promise => tracked.push(promise), interimInterval: 60_000 })
  transport.captureLaunchRuntime = async () => null
  const member = { id: 'bot-aaaa1111', name: 'Aaaa', harness: 'claude', project: root, session: 'bot-aaaa1111', ...bot }
  return { root, calls, tracked, transport, member }
}

test('local fork: fork_from launch, registry while running, answer then delivered, closed after', async () => {
  const { root, calls, tracked, transport, member } = await fixture()
  try {
    const events = []
    const result = await transport.forkInquiry(member, 'question', { forkId: 'f-1', deliveryId: 'd-1',
      onStatus: async status => events.push(status), onAnswer: async text => events.push(`answer:${text}`) })
    assert.deepEqual(result, { delivery: 'running', forkId: 'f-1' })
    const launch = calls.find(call => call.name === 'agent_launch').args
    assert.match(launch.session_name, /^bot-aaaa1111-fork-[0-9a-f]{12}$/u)
    assert.deepEqual(launch.fork_from, { session_id: 'bot-aaaa1111', fork_id: 'f-1' })
    assert.equal(launch.cwd, root)
    assert.equal(launch.prompt, 'question')
    for (const key of ['write_scope', 'model', 'fast', 'mcp_config', 'require_existing_resume']) assert.equal(Object.hasOwn(launch, key), false, key)
    assert.deepEqual(transport.forkSeat(launch.session_name), { botId: member.id, forkId: 'f-1' })
    const rows = transport.queueItems({ botId: member.id })
    assert.equal(rows.length, 1)
    assert.deepEqual(rows[0].seat, { kind: 'fork', forkId: 'f-1' })
    assert.equal(rows[0].groupId, 'd-1')
    assert.equal(transport.isIdle(member.id), true, 'the main seat stays idle')
    await Promise.all(tracked)
    assert.deepEqual(events, ['running', 'answer:the answer', 'delivered'])
    assert.deepEqual(calls.at(-1), { name: 'pty_close', args: { session_id: launch.session_name }, options: undefined })
    assert.equal(transport.forkSeat(launch.session_name), null)
    assert.equal(transport.queueItems({}).length, 0)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('fork names fit Aiterm while preserving the complete account or fallback parent', async t => {
  const memberId = 'bot-aaaa1111'
  const longMemberId = 'a'.repeat(64)
  const cases = [
    [memberId, `${memberId}-2nd-mx3x1zqi`, `${memberId}-2nd-mx3x1zqi`],
    [memberId, `${memberId}-1st-fallback${'2'.repeat(32)}`, memberId],
    [longMemberId, longMemberId, longMemberId.slice(0, 46)],
  ]
  const names = new Set()
  for (const [id, session, prefix] of cases) {
    const { root, calls, tracked, transport, member } = await fixture({ bot: { id, session } })
    t.after(() => rm(root, { recursive: true, force: true }))
    await transport.forkInquiry(member, 'question', { forkId: 'same-fork-id' })
    const launch = calls.find(call => call.name === 'agent_launch').args
    assert.match(launch.session_name, /^[a-z0-9-]{1,64}$/u)
    assert.equal(launch.session_name.slice(0, -18), prefix)
    assert.deepEqual(launch.fork_from, { session_id: session, fork_id: 'same-fork-id' })
    assert.equal(names.has(launch.session_name), false)
    names.add(launch.session_name)
    await Promise.all(tracked)
    assert.deepEqual(calls.at(-1).args, { session_id: launch.session_name })
  }
})

test('a fork is launched with the main\'s saved model and effort (opusplan Bot: Opus in plan mode); a Bot without them passes neither', async () => {
  const withModel = await fixture({ bot: { model: 'opusplan', reasoningEffort: 'high' } })
  try {
    await withModel.transport.forkInquiry(withModel.member, 'q', { forkId: 'f-m', deliveryId: 'd-m', onStatus: async () => {}, onAnswer: async () => {} })
    const launch = withModel.calls.find(call => call.name === 'agent_launch').args
    assert.equal(launch.model, 'opusplan'); assert.equal(launch.reasoning_effort, 'high')
    assert.equal(Object.hasOwn(launch, 'fast'), false)
    await Promise.all(withModel.tracked)
  } finally { await rm(withModel.root, { recursive: true, force: true }) }
  const plain = await fixture()
  try {
    await plain.transport.forkInquiry(plain.member, 'q', { forkId: 'f-p', deliveryId: 'd-p', onStatus: async () => {}, onAnswer: async () => {} })
    const launch = plain.calls.find(call => call.name === 'agent_launch').args
    assert.deepEqual(['model', 'reasoning_effort'].filter(key => Object.hasOwn(launch, key)), [])
    await Promise.all(plain.tracked)
  } finally { await rm(plain.root, { recursive: true, force: true }) }
})

test('failure after accept: one failed status with FORK_FAILED, the fork is closed', async () => {
  const { root, calls, tracked, transport, member } = await fixture({ wait: async () => ({ outcome: 'error', error: 'boom' }) })
  try {
    const statuses = []
    await transport.forkInquiry(member, 'question', { forkId: 'f-2', onStatus: async (status, error) => statuses.push([status, error?.code]) })
    await Promise.all(tracked)
    assert.deepEqual(statuses, [['running', undefined], ['failed', 'FORK_FAILED']])
    assert.equal(calls.at(-1).name, 'pty_close')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('a533: the failure reason is a token conversation keeps (category, else wait outcome), never the free-text message', async () => {
  const cases = [
    [{ outcome: 'rate_limited', rate_limit: "You've hit your weekly limit", failure: { category: 'rate_limited' } }, 'rate_limited'],
    [{ outcome: 'error', error: 'API Error: 529', failure: { category: 'capacity' } }, 'capacity'],
    [{ outcome: 'error', error: 'boom' }, 'error'],
    [{ outcome: 'closed' }, 'closed'],
  ]
  for (const [result, reason] of cases) {
    const { root, tracked, transport, member } = await fixture({ wait: async () => result })
    try {
      const failures = []
      await transport.forkInquiry(member, 'question', { forkId: `f-${reason}`, onStatus: async (status, error) => { if (status === 'failed') failures.push(error.reason) } })
      await Promise.all(tracked)
      assert.deepEqual(failures, [reason])
    } finally { await rm(root, { recursive: true, force: true }) }
  }
})

test('READONLY_UNENFORCEABLE and a receipt without write_ban are FORK_UNAVAILABLE; nothing stays registered', async () => {
  // The refusal as Aiterm returns it: an answered error with the code in _meta and no effect marker.
  for (const launch of [() => { throw Object.assign(new Error('write ban unavailable'), { aitermResponseReturned: true, aitermErrorCode: 'READONLY_UNENFORCEABLE' }) },
    args => ({ structuredContent: receiptOf(args, { fork_of: undefined }) })]) {
    const { root, calls, transport, member } = await fixture({ launch })
    try {
      await assert.rejects(transport.forkInquiry(member, 'question', { forkId: 'f-3' }), { code: 'FORK_UNAVAILABLE', reason: 'readonly_unenforceable', effect: 'not_started', status: 409 })
      assert.equal(transport.queueItems({}).length, 0)
      // A launch that did start (receipt without the ban) is closed; a refused one has nothing to close.
      assert.equal(calls.some(call => call.name === 'pty_close'), launch.length === 1)
    } finally { await rm(root, { recursive: true, force: true }) }
  }
})

test('Aiterm text-only fork refusal keeps its code, logs typed evidence, and closes no seat', async t => {
  const written = []
  t.mock.method(process.stderr, 'write', line => { written.push(String(line)); return true })
  const forkId = '11111111-1111-4111-8111-111111111111'
  const deliveryId = '22222222-2222-4222-8222-222222222222'
  const launch = () => { throw Object.assign(new Error('aiterm: FORK_SOURCE_UNAVAILABLE: bot-aaaa1111: no managed seat of this harness'), { aitermResponseReturned: true }) }
  const { root, calls, transport, member } = await fixture({ launch })
  try {
    await assert.rejects(transport.forkInquiry(member, 'question', { forkId, deliveryId }), { code: 'FORK_SOURCE_UNAVAILABLE', effect: 'not_started', status: 409 })
    assert.equal(calls.some(call => call.name === 'pty_close'), false)
    assert.equal(transport.queueItems({}).length, 0)
    assert.equal(written.length, 1)
    assert.match(written[0], /^BellTeam fork startup failure: /u)
    assert.deepEqual(JSON.parse(written[0].slice('BellTeam fork startup failure: '.length)), {
      fork_id: forkId, delivery_id: deliveryId, stage: 'agent_launch', request_phase: null,
      returned: true, code: 'FORK_SOURCE_UNAVAILABLE', route: 'local', proven: 'yes',
    })
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('a remote preparation failure logs its stage without launching or logging arbitrary values', async t => {
  const written = []
  t.mock.method(process.stderr, 'write', line => { written.push(String(line)); return true })
  const error = Object.assign(new Error('private preparation detail'), { code: 'CREDENTIAL_UNAVAILABLE' })
  const { root, calls, transport, member } = await fixture({
    bot: { terminalId: 'fox-windows' },
    remoteSeats: { prepare: async () => { throw error } },
  })
  try {
    await assert.rejects(transport.forkInquiry(member, 'private prompt', { forkId: 'unstructured fork id', deliveryId: 'unstructured delivery id' }), error)
    assert.equal(calls.some(call => ['agent_launch', 'pty_close'].includes(call.name)), false)
    assert.equal(written.length, 1)
    assert.deepEqual(JSON.parse(written[0].slice('BellTeam fork startup failure: '.length)), {
      fork_id: null, delivery_id: null, stage: 'remote_preparation', request_phase: null,
      returned: false, code: 'CREDENTIAL_UNAVAILABLE', route: 'terminal', proven: 'yes',
    })
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('fork startup does not record codes derived from untyped error text', async t => {
  const written = []
  t.mock.method(process.stderr, 'write', line => { written.push(String(line)); return true })
  const localError = new Error('PRIVATE_PREFIX: local error detail')
  const nativeError = Object.assign(new Error('aiterm: FORK_PRIVATE_PREFIX: native error detail'), { aitermResponseReturned: true })
  const cases = [
    { error: localError, stage: 'remote_preparation', options: {
      bot: { terminalId: 'fox-windows' }, remoteSeats: { prepare: async () => { throw localError } },
    } },
    { error: nativeError, stage: 'agent_launch', options: { launch: () => { throw nativeError } } },
  ]
  for (const { error, stage, options } of cases) {
    const { root, transport, member } = await fixture(options)
    try {
      await assert.rejects(transport.forkInquiry(member, 'question', { forkId: 'f-1' }), failure => failure === error)
      assert.deepEqual(JSON.parse(written.pop().slice('BellTeam fork startup failure: '.length)), {
        fork_id: null, delivery_id: null, stage, request_phase: null,
        returned: error === nativeError, code: null,
        route: stage === 'agent_launch' ? 'local' : 'terminal', proven: 'yes',
      })
    } finally { await rm(root, { recursive: true, force: true }) }
  }
})

test('remote fork: credential kind fork, same MCP config shape, no launch notice, credential revoked at close', async () => {
  const log = []
  const remoteSeats = new RemoteSeats({
    terminals: { connection: { target: async request => ({ terminal: { ref: 't', target: {} }, cwd: request.projectRoot, accountOwner: 'owner' }) } },
    ingress: { seatCredential: { issue: async request => { log.push(['issue', request]); return { url: 'http://127.0.0.1:4183/api/seat-mcp', credentialRef: {} } },
      revoke: async request => { log.push(['revoke', request]) }, reveal: async () => 'token' } },
    launchContext: async () => ({ text: 'RULES' }),
    throughlineBinary: async () => '/server/bin/throughline',
    seatCommand: async ({ executable, args }) => {
      if (executable === 'aiterm-transcript-read') return log.some(entry => entry[0] === 'ingest') ? { entries: [] } : { entries: ['{}'], cursor: { claudeSessionId: 'c1', offset: 2 } }
      log.push(['ingest', JSON.parse(args[3]), JSON.parse(args.slice(4).join(''))])
      return { status: 'ready', ackedCursor: { claudeSessionId: 'c1', offset: 2 } }
    },
  })
  const { root, calls, tracked, transport, member } = await fixture({ remoteSeats, bot: { terminalId: 'mac-1', projectRoot: '/Users/q/app' } })
  try {
    await transport.forkInquiry(member, 'question', { forkId: 'f-4' })
    await Promise.all(tracked)
    const launch = calls.find(call => call.name === 'agent_launch')
    assert.equal(log[0][1].kind, 'fork')
    assert.equal(log[0][1].sessionName, launch.args.session_name)
    assert.ok(launch.args.mcp_config.mcpServers.bellteam)
    assert.equal(launch.args.cwd, '/Users/q/app')
    assert.deepEqual(launch.options.privateEnv.names, ['BELLTEAM_MCP_TOKEN', ...GIT_NAMES])
    // C7: the fork transcript goes once as `--fork` with labels from the receipt, before close and revoke.
    const ingest = log.find(entry => entry[0] === 'ingest')
    assert.deepEqual(ingest[1], ['remote-ingest', '--fork', '--json'])
    assert.equal(ingest[2].sessionKind, 'fork')
    assert.equal(ingest[2].parentSessionId, 'v1')
    assert.equal(ingest[2].forkId, 'f-4')
    assert.equal(ingest[2].sessionName, launch.args.session_name)
    assert.ok(log.indexOf(ingest) < log.findIndex(entry => entry[0] === 'revoke'))
    assert.deepEqual(log.at(-1), ['revoke', { sessionName: launch.args.session_name }])
    assert.equal(remoteSeats.seats.size, 0, 'a fork is not a remote main seat')
  } finally { await rm(root, { recursive: true, force: true }) }
})

const refusedFork = async launch => {
  const f = await fixture({ launch }), reports = []
  f.transport.reportError = report => { reports.push(report); return Promise.reject(new Error('DIAGNOSTIC_INVALID')) }
  const error = await f.transport.forkInquiry(f.member, 'private prompt', { forkId: 'f-r' }).then(() => null, caught => caught)
  await new Promise(resolve => setImmediate(resolve))
  await rm(f.root, { recursive: true, force: true })
  return { error, reports, closed: f.calls.some(call => call.name === 'pty_close') }
}
const throwing = fields => () => { throw Object.assign(new Error('private detail'), fields) }

test('refused fork launch: each proof ends not_started as 409 without pty_close, reported with closed tokens only', async t => {
  t.mock.method(process.stderr, 'write', () => true)
  const refusal = { schema: 'aiterm.agent-launch-error.v1', harness: 'claude-code', code: 'CWD_UNAVAILABLE', phase: 'terminal',
    effect: 'not_started', session_created: false, action: 'fix it' }
  const vendor = { code: 'AGENT_LAUNCH_NOT_STARTED', phase: 'vendor_launcher', launch_stage: 'spawn', cause_code: 'ENOENT', probe: 'has space' }
  for (const [fields, tokens] of [
    [{ code: 'CWD_UNAVAILABLE', launchRefusal: refusal }, /code=CWD_UNAVAILABLE route=local proven=yes phase=terminal$/u],
    [{ launchMeta: vendor }, /^route=local proven=yes phase=vendor_launcher launch_stage=spawn cause_code=ENOENT$/u],
    [{ effect: 'not_started', code: 'AGENT_HARNESS_UNAVAILABLE' }, /code=AGENT_HARNESS_UNAVAILABLE route=local proven=yes/u],
  ]) {
    const { error, reports, closed } = await refusedFork(throwing(fields))
    assert.deepEqual([error.effect, error.status, closed], ['not_started', 409, false])
    assert.deepEqual(reports.map(report => [report.code, report.module]), [['FORK_LAUNCH_REFUSED', 'execution']])
    assert.match(reports[0].diagnostic_log, tokens)
    assert.doesNotMatch(reports[0].diagnostic_log, /private|has space/u)
  }
  const frozen = await refusedFork(() => { throw Object.freeze(Object.assign(new Error('x'), { code: 'EXECUTION_BUSY', effect: 'not_started' })) })
  assert.deepEqual([frozen.error.effect, frozen.error.status, frozen.closed], ['not_started', undefined, false], 'an outage keeps 503')
})

test('refused fork launch: an unproven failure keeps its effect, is never 4xx and closes the seat; a launch without receipt closes too', async t => {
  t.mock.method(process.stderr, 'write', () => true)
  const lost = await refusedFork(throwing({ code: 'AGENT_LAUNCH_UNCONFIRMED', status: 409 }))
  assert.deepEqual([lost.error.effect, lost.error.status, lost.closed], [undefined, 503, true])
  assert.match(lost.reports[0].diagnostic_log, /proven=no/u)
  const empty = await refusedFork(() => ({}))
  assert.deepEqual([empty.error.code, empty.closed, empty.reports.length], ['FORK_UNAVAILABLE', true, 0])
})

test('refused fork launch: a failed fallback keeps the skipped machine name; a failing fallback lookup finishes the delivery', async t => {
  t.mock.method(process.stderr, 'write', () => true)
  const harnesses = []
  const { reports } = await refusedFork(args => {
    harnesses.push(args.harness)
    throw Object.assign(new Error('x'), { code: harnesses.length === 1 ? 'AGENT_HARNESS_UNAVAILABLE' : 'CWD_UNAVAILABLE', effect: 'not_started' })
  })
  assert.equal(harnesses.length, 2, 'the fallback was tried')
  assert.match(reports[0].diagnostic_log, /code=CWD_UNAVAILABLE .*machine_skipped=AGENT_HARNESS_UNAVAILABLE/u)
  const { root, transport, member } = await fixture()
  try {
    const log = []
    transport.conversationAdmission = admissionStub(log)
    transport.currentFallback = async () => { throw new Error('read failed') }
    await assert.rejects(transport.forkInquiry(member, 'question', { forkId: 'f-x', deliveryId: 'd-x', conversationDelivery: {} }), { effect: 'not_started', status: 409 })
    assert.deepEqual(log.at(-1), ['finish'])
  } finally { await rm(root, { recursive: true, force: true }) }
})

// fork.md B7: from the conversation child, callbacks and lifetime come from the registered delivery.
const admissionStub = log => ({
  claimNative: (lease, binding) => log.push(['claim', binding]),
  callbacks: () => ({ onStatus: async status => log.push(['status', status]), onAnswer: async text => log.push(['answer', text]) }),
  trackCompletion: (lease, completion) => { log.push(['track']); completion.then(() => log.push(['tracked-done'])) },
  trackForkContinuation: () => log.push(['continuation']),
  finish: () => log.push(['finish']),
})

test('conversation delivery: registered callbacks, lease tracks the background and finishes after close', async () => {
  const { root, calls, tracked, transport, member } = await fixture()
  try {
    const log = [], lease = {}
    transport.conversationAdmission = admissionStub(log)
    const result = await transport.forkInquiry(member, 'question', { forkId: 'f-c1', deliveryId: 'd-c1', conversationDelivery: lease,
      admissionCheck: () => log.push(['admission']) })
    assert.deepEqual(result, { delivery: 'running', forkId: 'f-c1' })
    await Promise.all(tracked)
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(log.filter(([kind]) => kind !== 'admission').map(([kind, value]) => value === undefined ? kind : [kind, value]), [
      ['claim', { deliveryId: 'd-c1', target: member.id, kind: 'notify' }], ['status', 'running'], 'continuation', 'track',
      ['answer', 'the answer'], ['status', 'delivered'], 'tracked-done', 'finish'])
    assert.equal(log.filter(([kind]) => kind === 'admission').length, 2, 'checked at entry and just before agent_launch')
    assert.equal(calls.at(-1).name, 'pty_close')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('conversation delivery: a refusal before accept keeps its code and finishes the lease; raw callbacks are refused', async () => {
  const launch = () => { throw Object.assign(new Error('FORK_SOURCE_UNAVAILABLE'), { code: 'FORK_SOURCE_UNAVAILABLE', effect: 'not_started', status: 409 }) }
  const { root, transport, member } = await fixture({ launch })
  try {
    const log = []
    transport.conversationAdmission = admissionStub(log)
    await assert.rejects(transport.forkInquiry(member, 'question', { forkId: 'f-c2', deliveryId: 'd-c2', conversationDelivery: {} }),
      { code: 'FORK_SOURCE_UNAVAILABLE', status: 409 })
    assert.deepEqual(log.at(-1), ['finish'])
    assert.equal(transport.queueItems({}).length, 0)
    await assert.rejects(transport.forkInquiry(member, 'question', { forkId: 'f-c3', deliveryId: 'd-c3', conversationDelivery: {}, onStatus: () => {} }),
      { code: 'CONVERSATION_NOT_ACCEPTED' })
    const refused = []
    transport.conversationAdmission = admissionStub(refused)
    await assert.rejects(transport.forkInquiry(member, 'question', { forkId: 'f-c4', deliveryId: 'd-c4', conversationDelivery: {},
      admissionCheck: () => { throw Object.assign(new Error('AI_CONTROL_DISABLED'), { code: 'AI_CONTROL_DISABLED', status: 503 }) } }),
      { code: 'AI_CONTROL_DISABLED', status: 503 })
    assert.deepEqual(refused.at(-1), ['finish'])
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('fork start, fork end and the removal of a failed row each name their room', async () => {
  const { root, tracked, transport, member } = await fixture()
  try {
    const rooms = []
    transport.watchQueue(change => rooms.push(change.roomIds))
    await transport.forkInquiry(member, 'question', { forkId: 'f-1', deliveryId: 'd-1', queue: { context: 'room', contextId: 'room-1' } })
    assert.deepEqual(rooms.at(-1), ['room-1'])
    rooms.length = 0
    await Promise.all(tracked)
    assert.deepEqual(rooms.at(-1), ['room-1'])
    transport.activity.recordFailure({ id: 'd-2', bot: member, info: { context: 'room', contextId: 'room-2' } }, 'X')
    rooms.length = 0
    transport.activity.clearFailure(member.id)
    assert.deepEqual(rooms, [['room-2']])
  } finally { await rm(root, { recursive: true, force: true }) }
})
