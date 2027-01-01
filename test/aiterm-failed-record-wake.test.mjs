import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { AitermClient, AitermTransport } from '../src/aiterm-transport.mjs'
import { aitermFailureCause } from '../src/agent-launch-error.mjs'
import { sendRefusal } from './helpers/aiterm-send-refusal.mjs'

// Aiterm 0.63.xは復帰に失敗した席を一覧と観測に残す（exists=true, state=unknown, reason=agent_failed）。
const observation = (reason, state = reason === 'agent_failed' ? 'unknown' : 'idle') => ({ schema: 'aiterm.pty-observe-result.v1',
  session_id: 'bot-a', exists: true, harness: 'codex-cli', launch_id: 'a'.repeat(32), state, reason })

// 起こした直後の席がAitermの入力受付確認（30秒）に通らなかった時の断り。本文は送られていない。
const notReady = "aiterm: AGENT_INPUT_NOT_READY: agent session 'bot-a' の Codex TUI が入力受付状態になりません。文字列は送信していません。少し後で pty_read(screen:true) を確認し、TUI が起動済みなら再度 pty_send してください。\nstate=idle reason=composer_ready"

function seatClient(reason, state, { notReadySends = 0, firstError = null, observed = null } = {}) {
  const calls = []
  const classifier = new AitermClient()
  const client = { call: (name, args) => classifier.call(name, args) }
  classifier.client = { async callTool({ name, arguments: args }) {
    calls.push([name, args])
    if (name === 'pty_send' && firstError && calls.filter(([tool]) => tool === 'pty_send').length === 1)
      return sendRefusal(firstError, args.session_id)
    if (name === 'pty_observe' && observed) return { structuredContent: observed }
    if (name === 'pty_send' && reason === 'agent_failed' && state !== 'busy' && !calls.some(([tool]) => tool === 'agent_launch'))
      return sendRefusal(notReady, args.session_id)
    if (name === 'pty_send' && calls.slice(calls.findIndex(([tool]) => tool === 'agent_launch') + 1).filter(([tool]) => tool === 'pty_send').length <= notReadySends)
      return sendRefusal(notReady, args.session_id)
    if (name === 'pty_observe') return { structuredContent: observation(reason, state) }
    if (name === 'pty_list') return { content: [{ type: 'text', text: 'bot-a\tcodex' }] }
    if (name === 'agent_configure') return { structuredContent: { schema: 'aiterm.agent-configure-result.v1', session_id: 'bot-a' } }
    if (name === 'pty_close') return { content: [{ type: 'text', text: 'closed' }] }
    if (name === 'agent_launch') return { structuredContent: { session_id: 'bot-a' } }
    if (name === 'pty_send') return { structuredContent: {
      mode: 'agent_dispatch', event_cursor: 1, wait_process: { executable: '/node', args: ['wait'] },
    } }
    if (name === 'pty_read') return { structuredContent: { schema: 'aiterm.pty-read-result.v1', mode: 'agent_transcript', text: '了解' } }
    throw new Error(`unexpected tool: ${name}`)
  } }
  return { client, calls }
}

test('復帰に失敗した記録の席は、設定を当てずに記録ごと閉じて起こし直し、同じ文を1回だけ送る', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-failed-record-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const { client, calls } = seatClient('agent_failed')
  const transport = new AitermTransport({ client, handoffContext: async () => '', waitProcess: async () => ({ outcome: 'done' }) })
  const bot = { id: 'bot-a', session: 'bot-a', harness: 'codex', project: root }
  const written = []
  t.mock.method(process.stderr, 'write', text => { written.push(String(text)); return true })

  await transport.turn(bot, '再現用の本文')

  assert.deepEqual(calls.map(([name]) => name), ['pty_send', 'pty_observe', 'pty_close', 'pty_observe', 'agent_launch', 'pty_send', 'pty_read'])
  assert.deepEqual(calls[2][1], { session_id: 'bot-a' })
  assert.deepEqual(calls.filter(([name]) => name === 'pty_send').map(([, args]) => args),
    Array(2).fill({ session_id: 'bot-a', text: '再現用の本文', require_agent: true }))
  assert.equal(written.filter(text => text.includes('agent registration unavailable')).length, 1)
})

for (const [label, reason, state] of [['休止して再開待ちの席', 'idle_timeout'], ['失敗記録でも動くターンが観測される席', 'agent_failed', 'busy']]) test(`${label}は閉じず、従来どおりそのまま送る`, async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-failed-record-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const { client, calls } = seatClient(reason, state)
  const transport = new AitermTransport({ client, handoffContext: async () => '', waitProcess: async () => ({ outcome: 'done' }) })
  const bot = { id: 'bot-a', session: 'bot-a', harness: 'codex', project: root }

  await transport.turn(bot, '再現用の本文')

  assert.equal(calls.some(([name]) => ['pty_close', 'agent_launch'].includes(name)), false)
  assert.deepEqual(calls.filter(([name]) => name === 'pty_send').length, 1)
})

test('起こした直後の席が入力受付の確認に通らなかった時は、同じ文を送り直す', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-failed-record-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const { client, calls } = seatClient('agent_failed', undefined, { notReadySends: 2 })
  const transport = new AitermTransport({ client, handoffContext: async () => '', waitProcess: async () => ({ outcome: 'done' }) })
  const bot = { id: 'bot-a', session: 'bot-a', harness: 'codex', project: root }
  const written = []
  t.mock.method(process.stderr, 'write', text => { written.push(String(text)); return true })

  await transport.turn(bot, '再現用の本文')

  assert.deepEqual(calls.map(([name]) => name), ['pty_send', 'pty_observe', 'pty_close', 'pty_observe', 'agent_launch', 'pty_send', 'pty_send', 'pty_send', 'pty_read'])
  assert.equal(new Set(calls.filter(([name]) => name === 'pty_send').map(([, args]) => JSON.stringify(args))).size, 1)
  assert.equal(written.filter(text => text.includes('woken seat not ready')).length, 2)
})

test('起こした席でも上限まで断られたら、起こし直さずその失敗を返す', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-failed-record-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const { client, calls } = seatClient('agent_failed', undefined, { notReadySends: 9 })
  const transport = new AitermTransport({ client, handoffContext: async () => '', waitProcess: async () => ({ outcome: 'done' }) })
  const bot = { id: 'bot-a', session: 'bot-a', harness: 'codex', project: root }
  t.mock.method(process.stderr, 'write', () => true)

  await assert.rejects(transport.turn(bot, '再現用の本文'), error => error.code === 'BOT_INPUT_NOT_READY')

  assert.equal(calls.filter(([name]) => name === 'pty_send').length, 4)
  assert.equal(calls.filter(([name]) => name === 'agent_launch').length, 1)
})

// pty_sendの返りを順に指定する偽Aiterm。文字列は断りの本文、nullは受理、'untracked'は追う手がかりの無い受理。
// launchesはagent_launchの返りを順に指定する（文字列は断り、Errorは答えが届かない、無ければ起動できた）。
function scripted({ sends, observed = observation('idle_timeout'), launches = [], hibernate = null }) {
  const calls = [], launchOptions = []
  const classifier = new AitermClient()
  // Like AitermClient, run the admission check right before issuing pty_send.
  const client = { call: async (name, args, options) => { if (name === 'pty_send') options?.admissionCheck?.(); if (name === 'agent_launch') launchOptions.push(options); return classifier.call(name, args) } }
  classifier.client = {
  // hibernate: null = an Aiterm without pty_close.hibernate; 'ok' = hibernates; other string = its refusal text.
  async request() { return { tools: hibernate ? [{ name: 'pty_close', inputSchema: { type: 'object', properties: { hibernate: { type: 'boolean' } } } }] : [] } },
  async callTool({ name, arguments: args }) {
    calls.push([name, args])
    if (name === 'pty_close' && args.hibernate === true && hibernate !== 'ok') return { isError: true, content: [{ type: 'text', text: hibernate }] }
    if (name === 'pty_send') {
      const next = sends.length ? sends.shift() : null
      if (next instanceof Error) throw next
      if (typeof next === 'string' && next !== 'untracked') return sendRefusal(next, args.session_id)
      if (next?.meta) return sendRefusal(next.text, args.session_id, next.meta)
      return { structuredContent: next === 'untracked' ? { mode: 'agent_dispatch' }
        : { mode: 'agent_dispatch', event_cursor: 1, wait_process: { executable: '/node', args: ['wait'] } } }
    }
    if (name === 'pty_observe') return { structuredContent: observed }
    if (name === 'pty_close') return { content: [{ type: 'text', text: 'closed' }] }
    if (name === 'agent_launch') {
      const next = launches.shift()
      if (next instanceof Error) throw next
      if (next) return { isError: true, content: [{ type: 'text', text: next }] }
      return { structuredContent: { session_id: 'bot-a' } }
    }
    if (name === 'pty_read') return { structuredContent: { schema: 'aiterm.pty-read-result.v1', mode: 'agent_transcript', text: '了解' } }
    throw new Error(`unexpected tool: ${name}`)
  } }
  return { client, calls, launchOptions }
}

async function deliver(t, script, harness = 'codex', reportError = undefined, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-failed-record-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const { client, calls, launchOptions } = scripted(script)
  const transport = new AitermTransport({ client, handoffContext: async () => '', waitProcess: async () => ({ outcome: 'done' }), ...(reportError ? { reportError } : {}), ...options })
  const stderr = []
  t.mock.method(process.stderr, 'write', text => { stderr.push(String(text)); return true })
  const delivered = transport.turn({ id: 'bot-a', session: 'bot-a', harness, project: root }, '再現用の本文')
  return { delivered, calls, launchOptions, stderr, names: () => calls.map(([name]) => name) }
}

// 2026-11-08 本体入れ替え：端末は消えたがAitermが前の起動記録を残し、Claude席への送信が型の無い文で断られ続けた。
// Aiterm 0.70.169 typed refusal: the untyped form is an unknown outcome and is never replayed or closed on (#4091, native-identity-refusal.test.mjs).
const replacedNative = { text: 'aiterm: AGENT_RESUME_UNCONFIRMED: 作成したnative端末が置き換わっています。', meta: { schema: 'aiterm.agent-resume-error.v1', code: 'AGENT_RESUME_UNCONFIRMED', session_id: 'bot-a', launch_id: 'a'.repeat(32), input: 'not_sent', recovery: 'inspect_session', phase: null, readiness: null, vendor_reason: null, reason: 'native_replaced' } }
const absent = { schema: 'aiterm.pty-observe-result.v1', session_id: 'bot-a', exists: false, harness: null, launch_id: null, state: 'missing', reason: 'session_missing' }

test('元から居る席が入力受付の確認に通らない時は、まず同じ端末へ送り直す', async t => {
  const run = await deliver(t, { sends: [notReady, null] })
  await run.delivered
  assert.deepEqual(run.names(), ['pty_send', 'pty_observe', 'pty_send', 'pty_read'])
})

test('送り直しても入力を受けない動いていない席は、閉じて起こしてから届ける', async t => {
  const run = await deliver(t, { sends: [notReady, notReady, notReady, notReady, null] })
  await run.delivered
  assert.deepEqual(run.names(), ['pty_send', 'pty_observe', 'pty_send', 'pty_send', 'pty_send', 'pty_close', 'pty_observe', 'agent_launch', 'pty_send', 'pty_read'])
})

test('端末が無い席は、断りの型や文言によらず、残った記録を閉じて起こしてから届ける', async t => {
  const run = await deliver(t, { sends: [replacedNative, null], observed: absent }, 'claude')
  await run.delivered
  assert.deepEqual(run.names(), ['pty_send', 'pty_observe', 'pty_close', 'agent_launch', 'pty_send', 'pty_read'])
})

test('端末があり型の無い断りでも、動いているターンが無ければ閉じて起こしてから届ける', async t => {
  const run = await deliver(t, { sends: [replacedNative, null] })
  await run.delivered
  assert.deepEqual(run.names(), ['pty_send', 'pty_observe', 'pty_close', 'pty_observe', 'agent_launch', 'pty_send', 'pty_read'])
})

// kiro-launch-fail-rapi (2026-11-14 19:47): the close discarded Rapi's conversation, then the fresh launch failed.
const unconfirmed = 'aiterm: AGENT_LAUNCH_UNCONFIRMED: 新規起動の結果を確認できません。native端末の本人性を確認できません。native_reason=native_condition_refused'

test('生きている席の回復は休止で閉じ、同じ席名で起こし直して届ける（会話を捨てない）', async t => {
  // A live seat that never takes input (not a typed native refusal, which closes directly): hibernate, relaunch under the same name.
  const run = await deliver(t, { sends: [notReady, notReady, notReady, notReady, null], hibernate: 'ok' })
  await run.delivered
  assert.deepEqual(run.names(), ['pty_send', 'pty_observe', 'pty_send', 'pty_send', 'pty_send', 'pty_close', 'pty_observe', 'agent_launch', 'pty_send', 'pty_read'])
  assert.deepEqual(run.calls[5][1], { session_id: 'bot-a', hibernate: true })
})

test('休止をAitermが断った席だけ、従来どおり閉じて新しく起こす', async t => {
  const run = await deliver(t, { sends: [notReady, notReady, notReady, notReady, null], hibernate: 'aiterm: AGENT_HIBERNATE_UNAVAILABLE: 再開情報がありません。' })
  await run.delivered
  assert.deepEqual(run.calls.filter(([name]) => name === 'pty_close').map(([, args]) => args),
    [{ session_id: 'bot-a', hibernate: true }, { session_id: 'bot-a' }])
})

test('休止の後の起動が失敗しても記録は休止のまま残り、失敗の符号と理由を診断に残す', async t => {
  const reports = []
  const run = await deliver(t, { sends: [notReady, notReady, notReady, notReady], hibernate: 'ok', launches: [unconfirmed] }, 'codex', async report => { reports.push(report) })
  await assert.rejects(run.delivered)
  assert.deepEqual(run.calls.filter(([name]) => name === 'pty_close').map(([, args]) => args), [{ session_id: 'bot-a', hibernate: true }])
  const logged = reports.filter(report => report.code === 'SERVER_DELIVERY_LAUNCH_FAILED').map(report => JSON.parse(report.diagnostic_log))
  assert.deepEqual(logged.map(({ code, cause, native_reason }) => ({ code, cause, native_reason })),
    [{ code: 'BOT_LAUNCH_FAILED', cause: 'AGENT_LAUNCH_UNCONFIRMED', native_reason: 'native_condition_refused' }])
})

test('観測できない時は何も閉じずに起こしてから届ける', async t => {
  const run = await deliver(t, { sends: [replacedNative, null], observed: { schema: 'broken' } })
  await run.delivered
  assert.deepEqual(run.names(), ['pty_send', 'pty_observe', 'agent_launch', 'pty_send', 'pty_read'])
})

test('動いているターンがある席は送り直し、受けなければ閉じずに、同じIDを待たせる未開始の待ちを返す', async t => {
  const run = await deliver(t, { sends: Array(9).fill(notReady), observed: observation('agent_busy', 'busy') })
  await assert.rejects(run.delivered, error => error.code === 'BOT_AWAITING_USER' && error.effect === 'not_started'
    && error.awaitingReason === 'SEAT_TURN_RUNNING' && error.cause?.code === 'BOT_INPUT_NOT_READY')
  assert.equal(run.names().filter(name => name === 'pty_send').length, 4)
  assert.equal(run.calls.some(([name]) => ['pty_close', 'agent_launch'].includes(name)), false)
})

test('Aitermが再送しないよう言う断りは、観測も起動もせずに返す', async t => {
  const run = await deliver(t, { sends: ["aiterm: agent session 'bot-a' の Codex への入力完了を確認できません。本文を再送しないでください。"] })
  await assert.rejects(run.delivered)
  assert.deepEqual(run.names(), ['pty_send'])
})

// 2026-11-13 a46：SDKが返りを例外に変え、Aitermの断りが失われた。席は休止として残り、端末は無い。
const lostAnswer = () => new Error("MCP error -32602: Structured content does not match the tool's output schema")
const hibernated = { ...observation('idle_timeout', 'hibernated'), harness: 'claude-code', pane_alive: false }

// 2c352d89: a lost answer may hide an accepted input, so it is neither observed nor resent.
test('答えが届かない時は、休止中の席でも観測も起動もせず、元の失敗を返す', async t => {
  const run = await deliver(t, { sends: [lostAnswer(), null], observed: hibernated }, 'claude')
  await assert.rejects(run.delivered, /-32602/u)
  assert.deepEqual(run.names(), ['pty_send'])
})

// 2026-11-13 a49：休止中の席を閉じてから起こしたので、新しい会話で戻った。閉じなければAitermが同じ会話を再開する。
const secretsRequired = 'aiterm: AGENT_RESUME_SECRETS_REQUIRED: 休止席の再開にはこの起動の値が要ります。文字列は送信していません。'

test('送信の断りからの回復は、出た出口を1行のログで名指す', async t => {
  const run = await deliver(t, { sends: [secretsRequired, null], observed: hibernated }, 'claude')
  await run.delivered
  assert.equal(run.stderr.filter(line => /^BellTeam Aiterm send recovery: bot-a exit=wake_hibernated refusal=\S+ seat=live\/hibernated\n$/u.test(line)).length, 1)
})

test('休止中の席は、断りの型によらず、閉じずに起こして同じ文を届ける', async t => {
  const run = await deliver(t, { sends: [secretsRequired, null], observed: hibernated }, 'claude')
  await run.delivered
  assert.deepEqual(run.names(), ['pty_send', 'pty_observe', 'agent_launch', 'pty_send', 'pty_read'])
})

test('a hibernated Claude seat is woken without a send that Aiterm would refuse', async t => {
  const run = await deliver(t, { sends: [null], observed: hibernated }, 'claude', undefined,
    { seatActivity: async () => ({ turns: 1, lastCompletedAt: Date.now() }) })
  await run.delivered
  // The verdict's observation, the recovery's, then the launch: wakeNow reuses the second one.
  assert.deepEqual(run.names().slice(0, 4), ['pty_observe', 'pty_observe', 'agent_launch', 'pty_send'])
})

// BugHub 3beb1932-r11: Aiterm refuses a resume whose env name set differs from the saved one; a hibernated record is resumed without env names.
test('休止中の席の再開はenv名を送らず、断られて閉じた後の新規起動は送る', async t => {
  const run = await deliver(t, { sends: [secretsRequired, null], observed: hibernated,
    launches: ['aiterm: AGENT_RESUME_CONFLICT: 同名の休止席は保存したharness・設定・project・明示envで再開します。'] }, 'claude')
  await run.delivered
  const sent = run.launchOptions.map(options => options.resumeSavedEnv === true) // the machine launch may retry once, so compare the ends
  assert.deepEqual([sent[0], sent.at(-1)], [true, false])
})

test('休止中の席の再開をAitermが断った時は、記録を閉じて新しく起こしてから届ける', async t => {
  const run = await deliver(t, { sends: [secretsRequired, null], observed: hibernated,
    launches: ['aiterm: AGENT_RESUME_CONFLICT: 同名の休止席は保存したharness・設定・project・明示envで再開します。'] }, 'claude')
  await run.delivered
  assert.deepEqual(run.names(), ['pty_send', 'pty_observe', 'agent_launch', 'pty_close', 'agent_launch', 'pty_send', 'pty_read'])
})

test('休止中の席の再開の答えが届かない時は、何も閉じずに失敗を返す', async t => {
  const run = await deliver(t, { sends: [secretsRequired], observed: hibernated, launches: [new Error('MCP error -32001: Request timed out')] }, 'claude')
  await assert.rejects(run.delivered, /-32001/u)
  assert.deepEqual(run.names(), ['pty_send', 'pty_observe', 'agent_launch'])
})

test('答えが届かず、端末が生きている席には触れずに元の失敗を返す', async t => {
  const run = await deliver(t, { sends: [lostAnswer()], observed: { ...observation('composer_ready'), pane_alive: true } })
  await assert.rejects(run.delivered, /-32602/u)
  assert.deepEqual(run.names(), ['pty_send'])
})

test('受理されたが追う手がかりの無い返りは、失敗にせず受理として終える', async t => {
  const run = await deliver(t, { sends: ['untracked'] })
  await run.delivered
  assert.deepEqual(run.names(), ['pty_send'])
})

test('通常構成の回復値は親の照合を通り、通常のdispatchで同じ配送IDのまま届く', async t => {
  const { isDeepStrictEqual } = await import('node:util')
  const { BotSessionState } = await import('../src/bot-session-state.mjs')
  const state = new BotSessionState({ assertWorkAllowed() {}, call: async () => ({}), invalidateRunning() {},
    activity: { configuration: () => false, interruption: () => false, waking: () => false, hasJobs: () => false, idle: () => true } })
  const target = { session_id: 'bot-a', launch_id: 'a'.repeat(32) }
  const value = await state.reconcileLaunch({ id: 'bot-a' }, { kind: 'delivery', delivery_id: 'd-1', target_session_id: 'bot-a' }, target)
  // conversation-execution-effects (body) consumes the recovery handle with exactly this check.
  assert.equal(isDeepStrictEqual(structuredClone(target), value.binding?.target?.launch), true)
  const root = await mkdtemp(join(tmpdir(), 'bellteam-failed-record-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const { client, calls } = scripted({ sends: [null] })
  const transport = new AitermTransport({ client, handoffContext: async () => '', waitProcess: async () => ({ outcome: 'done' }) })
  await transport.notify({ id: 'bot-a', session: 'bot-a', harness: 'claude', project: root }, '保存済みの本文',
    { recoveredExecution: value, queue: { groupId: 'd-1' } })
  await transport.idle('bot-a')
  assert.deepEqual(calls.filter(([name]) => name === 'pty_send').map(([, args]) => args.text), ['保存済みの本文'])
})

// A module swap that closes the conversation lease before any words reach the CLI (2026-11-08, Molly/N102 contract).
async function swapDuring(t, { sends, closeAt, observed = absent, launches = [] }) {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-failed-record-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const { client, calls } = scripted({ sends, observed, launches })
  let closed = false
  const original = client.call
  client.call = async (name, args, options) => {
    try { return await original(name, args, options) } finally { if (name === closeAt && calls.some(([tool]) => tool === closeAt)) closed = true } // the machine probe fails before Aiterm sees a launch
  }
  const statuses = []
  const transport = new AitermTransport({ client, handoffContext: async () => '', waitProcess: async () => ({ outcome: 'done' }) })
  const delivered = transport.notify({ id: 'bot-a', session: 'bot-a', harness: 'claude', project: root }, '本文', {
    admissionCheck: () => { if (closed) throw Object.assign(new Error('CONVERSATION_NOT_ACCEPTED'), { code: 'CONVERSATION_NOT_ACCEPTED', effect: 'not_started' }) },
    onStatus: status => { statuses.push(status) } })
  return { delivered, calls, statuses }
}

test('会話の世代が起こしている途中で閉じたら、打つ前なので型付きの未開始を返し、失敗の状態はそのまま残す', async t => {
  const run = await swapDuring(t, { sends: ["aiterm: AGENT_SESSION_REQUIRED: session 'bot-a' のagent登録がありません。文字列は送信していません。", null], closeAt: 'agent_launch' })
  await assert.rejects(run.delivered, error => {
    assert.deepEqual(error.executionError, { schema: 'aiterm.execution-error.v1', code: 'EXECUTION_STALE_GENERATION', effect: 'not_started', follow_up: 'none' })
    return true
  })
  // Every caller keeps its failed status (legacy direct / room rows get an exit through explicit resume).
  assert.deepEqual(run.statuses, ['failed'])
  assert.equal(run.calls.filter(([name]) => name === 'pty_send').length, 1)
})

test('打った可能性がある後に会話の世代が閉じたら、未開始の印を付けない', async t => {
  // A refusal without a not-sent statement: the words may have reached the CLI before the lease closed.
  const run = await swapDuring(t, { sends: ['aiterm: PTY_BACKEND_FAILED'], closeAt: 'pty_send' })
  await assert.rejects(run.delivered, error => error.code === 'CONVERSATION_NOT_ACCEPTED' && error.executionError === undefined)
})

test('休止中の席の再開の途中で止まり、Aitermが再開を断っても、記録を閉じずに返す', async t => {
  const run = await swapDuring(t, { sends: [secretsRequired], closeAt: 'agent_launch', observed: hibernated,
    launches: ['aiterm: AGENT_RESUME_CONFLICT: 同名の休止席は保存したharness・設定・project・明示envで再開します。'] })
  await assert.rejects(run.delivered, error => error.code === 'CONVERSATION_NOT_ACCEPTED')
  assert.deepEqual(run.calls.map(([name]) => name), ['pty_send', 'pty_observe', 'agent_launch'])
})

// a67 (delivery-details.md): the final recovery wake carries the dispatch check, so an answered resume refusal seen
// after the admission closed during agent_launch closes nothing more (no second pty_close, no second launch).
test('a67: 回復の起こし直しで再開が断られても、起動の途中で会話の受付が閉じていたら記録を閉じない', async t => {
  const run = await swapDuring(t, { sends: ["aiterm: AGENT_SESSION_REQUIRED: session 'bot-a' のagent登録がありません。文字列は送信していません。"],
    closeAt: 'agent_launch', launches: ['aiterm: AGENT_RESUME_CONFLICT: 同名の休止席は保存したharness・設定・project・明示envで再開します。'] })
  await assert.rejects(run.delivered)
  const names = run.calls.map(([name]) => name)
  assert.equal(names.filter(name => name === 'agent_launch').length, 1)
  assert.equal(names.lastIndexOf('pty_close') < names.indexOf('agent_launch'), true, 'no close after the refused launch')
})

test('a67: 受付が開いたままなら、回復の起こし直しで断られた再開は記録を閉じて一度だけ新しく起こす', async t => {
  const run = await swapDuring(t, { sends: ["aiterm: AGENT_SESSION_REQUIRED: session 'bot-a' のagent登録がありません。文字列は送信していません。", null],
    closeAt: 'never', launches: ['aiterm: AGENT_RESUME_CONFLICT: 同名の休止席は保存したharness・設定・project・明示envで再開します。'] })
  await run.delivered.catch(() => {})
  const names = run.calls.map(([name]) => name)
  const first = names.indexOf('agent_launch')
  assert.equal(names.filter(name => name === 'agent_launch').length, 2)
  assert.ok(names.indexOf('pty_close', first) > first && names.indexOf('pty_close', first) < names.lastIndexOf('agent_launch'))
})

// BugHub 3beb1932-r11: Aiterm names no field of a resume refusal, so Execution logs the inputs it sent.
test('再開が断られたら、送った設定の名前だけを一行に残す', async t => {
  const lines = []
  const write = process.stderr.write
  process.stderr.write = chunk => { lines.push(String(chunk)); return true }
  try {
    const run = await swapDuring(t, { sends: ["aiterm: AGENT_SESSION_REQUIRED: session 'bot-a' のagent登録がありません。文字列は送信していません。", null],
      closeAt: 'never', launches: ['aiterm: AGENT_RESUME_CONFLICT: 同名の休止席は保存したharness・設定・project・明示envで再開します。'] })
    await run.delivered.catch(() => {})
  } finally { process.stderr.write = write }
  assert.equal(lines.filter(line => /resume refused AGENT_RESUME_CONFLICT: bot-a \{.*"session_name":"bot-a"/u.test(line)).length, 1)
})

test('診断へ残す理由は、Aitermが返した断りの既知の記号だけで、他の文からは読まない', () => {
  assert.deepEqual(aitermFailureCause(new Error('native_reason=privatevalue123')), { cause: null, native_reason: null })
  assert.deepEqual(aitermFailureCause(Object.assign(new Error('aiterm: AGENT_LAUNCH_UNCONFIRMED: x native_reason=privatevalue123'), { aitermResponseReturned: true })),
    { cause: 'AGENT_LAUNCH_UNCONFIRMED', native_reason: null })
  for (const reason of ['sessions_list_unreadable', 'display_message_incomplete', 'display_message_failed', 'process_start_unreadable',
    'creation_process_start_unreadable', 'resume_process_start_unreadable'])
    assert.equal(aitermFailureCause(Object.assign(new Error(`aiterm: X: native_reason=${reason}`), { aitermResponseReturned: true })).native_reason, reason)
})

// chart-reminder-first-wake (lab 2026-11-25 23:31 JST): a woken seat took the words, then its turn wait ended in an outcome Aiterm did not
// name; the delivery was recorded with the launch stage code although the launch and the send had succeeded.
test('起こした席が文を受けた後の待ちの失敗は、起動の失敗ではなく配送の失敗として残す', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-failed-record-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const { client, calls } = scripted({ sends: [notReady, null], observed: observation('agent_failed') })
  const statuses = []
  const transport = new AitermTransport({ client, handoffContext: async () => '', waitProcess: async () => ({ outcome: 'superseded' }) })
  t.mock.method(process.stderr, 'write', () => true)
  await transport.notify({ id: 'bot-a', session: 'bot-a', harness: 'codex', project: root }, '本文', { onStatus: (...args) => { statuses.push(args) } })
  await transport.idle('bot-a').catch(() => {})
  for (let i = 0; i < 40 && !statuses.some(([status]) => status === 'failed'); i++) await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(calls.some(([name]) => name === 'agent_launch'), true)
  const failed = statuses.find(([status]) => status === 'failed')
  assert.ok(failed, JSON.stringify(statuses))
  assert.equal(failed[1].code, 'BOT_DELIVERY_FAILED')
  assert.deepEqual(failed[2], { schema: 'bellteam.delivery-tracking.v1', admission: 'accepted', completion: 'unknown' })
})
