import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { AitermClient, AitermTransport } from '../src/aiterm-transport.mjs'
import { createBellTeamServer } from '../src/http-server.mjs'
import { BellTeamMessenger } from '../src/messenger.mjs'
import { sendRefusal } from './helpers/aiterm-send-refusal.mjs'

const refusal = "aiterm: agent session 'bot-a' の Codex TUI が入力受付状態になりません。文字列は送信していません。少し後で pty_read(screen:true) を確認し、TUI が起動済みなら再度 pty_send してください。"

// 同じ席への先の送信を待ち切れなかった時の断り（Aiterm 0.52.1）。持ち主が別プロセスの時と、同じプロセスの時で文面が違う。
const busy = "aiterm: AGENT_SEND_BUSY: agent session 'bot-a' は別プロセス（pid 4242）の処理中です。60000ms待っても順番が来ませんでした。文字列は送信していません。少し後で再度 pty_send してください。"
const busyInProcess = "aiterm: AGENT_SEND_BUSY: agent session 'bot-a' は先に受け付けた送信の処理中です。60000ms待っても順番が来ませんでした。文字列は送信していません。少し後で再度 pty_send してください。"

// Since wake-first (delivery-details.md, 2026-11-07/08) a refused live seat is not left as it is: it is observed, a not-ready/busy refusal
// is sent again, then the seat is hibernated and woken and the words are sent again; the original refusal is returned if the woken seat
// still refuses. Not-ready is repeated up to 3 times per round (1+3+3 = 7 sends), busy once per round (1+1+1 = 3), another failure is not repeated
// (1+1 = 2). `sends` counts the pty_send calls, `relaunch` whether the seat was woken (agent_launch).
for (const [label, failure, status, code, { sends, relaunch }] of [
  ['0.48の入力受付拒否', refusal, 409, 'BOT_INPUT_NOT_READY', { sends: 7, relaunch: true }],
  ['0.49の確認画面による拒否', `${refusal}\nstate=blocked reason=hooks_review`, 409, 'BOT_INPUT_NOT_READY', { sends: 7, relaunch: true }],
  ['0.52.1の順番待ちの断り（別プロセス）', busy, 409, 'BOT_SEND_BUSY', { sends: 3, relaunch: true }],
  ['0.52.1の順番待ちの断り（同じプロセス）', busyInProcess, 409, 'BOT_SEND_BUSY', { sends: 3, relaunch: true }],
  // a413 (Aiterm 0.70.72): a question dialog is open; nothing was typed. The seat waits on its user, so no observe, close or launch follows.
  ['0.70.72の質問の画面による拒否', "aiterm: CLAUDE_SELECT_MENU_OPEN vendor=claude session=bot-a\nClaude Codeの選ぶ画面が開いています（見出し: 質問）。打った文字は選択の操作として読まれるため、文字列は送信していません。pty_read(screen:true) で画面を確かめてください。", 409, 'BOT_AWAITING_USER', { sends: 1, relaunch: false }],
  // a463: an image for a remote seat is refused before anything is typed; the seat is fine, so no observe, close or launch follows and no resend.
  ['別端末の席への画像の拒否', "aiterm: REMOTE_IMAGE_UNSUPPORTED: 別端末への画像添付には未対応です", 409, 'BOT_IMAGE_UNSUPPORTED', { sends: 1, relaunch: false }],
  // An unexpected failure is send_effect possible (fail-closed): unknown outcome, so no resend and no relaunch.
  ['それ以外のAiterm障害', 'aiterm: PTY_BACKEND_FAILED', 500, 'INTERNAL_ERROR', { sends: 1, relaunch: false }],
]) {
  test(`${label}は未配送を保持し、APIで入力受付拒否とサーバー障害を区別する`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'bellteam-send-rejection-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const calls = []
    // The classification goes through the real AitermClient; a plain-object client keeps wake from starting a real Aiterm (registrationLostClient).
    const classifier = new AitermClient()
    const client = { call: (name, args) => classifier.call(name, args) }
    classifier.client = { async callTool({ name }) {
      calls.push(name)
      if (name === 'pty_send') return sendRefusal(failure, 'bot-a')
      if (name === 'pty_list') return { content: [{ type: 'text', text: 'bot-a\tcodex' }] }
      if (name === 'pty_observe') return { structuredContent: { schema: 'aiterm.pty-observe-result.v1', session_id: 'bot-a', exists: true, launch_id: 'a'.repeat(32), state: 'idle', pane_alive: true } }
      if (name === 'pty_close') return { content: [{ type: 'text', text: 'closed' }] }
      if (name === 'agent_launch') return { structuredContent: { session_id: 'bot-a' } }
      throw new Error(`unexpected tool: ${name}`)
    } }
    const bot = { id: 'bot-a', session: 'bot-a', harness: 'codex', project: root }
    const bots = new Map([[bot.id, bot]])
    const transport = new AitermTransport({ client, handoffContext: async () => '' })
    const messenger = new BellTeamMessenger({ bots, transport, logPath: join(root, 'messages.jsonl') })
    const diagnostics = []
    const server = createBellTeamServer({
      bots, transport, messenger, store: messenger.store, authorize: async () => true,
      diagnostics: { async record(value) { diagnostics.push(value) } },
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => new Promise(resolve => server.close(resolve)))
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/bots/bot-a/messages`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: '再現用の本文' }),
    })
    assert.equal(response.status, status)
    const body = await response.json()
    assert.equal(body.error, code)
    if (status === 409) {
      assert.match(body.message, /送信されませんでした/u)
      assert.equal(body.message.includes('pty_'), false)
    }
    assert.equal(calls.filter(name => name === 'pty_send').length, sends)
    assert.equal(calls.includes('agent_launch'), relaunch)
    // a413: a seat waiting on its user is never observed, closed or launched.
    if (['BOT_AWAITING_USER', 'BOT_IMAGE_UNSUPPORTED'].includes(code)) assert.equal(calls.includes('pty_observe') || calls.includes('pty_close'), false)
    await transport.idle(bot.id)
    const records = await messenger.store.records()
    assert.equal(records.length, 1)
    assert.equal(records[0].message, '再現用の本文')
    assert.equal(records[0].delivery, 'failed')
    assert.equal(transport.active.size, 0)
    assert.deepEqual(diagnostics.map(value => value.code), status === 409 ? [] : ['SERVER_HTTP_500'])
  })
}

// A turn is running (or asks for approval): the words stay queued and the seat is neither closed nor relaunched, on every harness.
for (const state of ['busy', 'blocked']) {
  test(`${state}の席の順番待ちの断りは、席を閉じずに本文を順番待ちに残す`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'bellteam-send-running-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const calls = []
    const classifier = new AitermClient()
    classifier.client = { async callTool({ name }) {
      calls.push(name)
      if (name === 'pty_send') return sendRefusal(busy, 'bot-a')
      if (name === 'pty_observe') return { structuredContent: { schema: 'aiterm.pty-observe-result.v1', session_id: 'bot-a', exists: true, launch_id: 'a'.repeat(32), state, pane_alive: true } }
      return { content: [{ type: 'text', text: '' }] }
    } }
    const transport = new AitermTransport({ client: { call: (name, args) => classifier.call(name, args) }, handoffContext: async () => '' })
    await assert.rejects(transport.turn({ id: 'bot-a', session: 'bot-a', harness: 'codex', project: root }, '本文'),
      { code: 'BOT_AWAITING_USER', effect: 'not_started' })
    assert.equal(calls.some(name => name === 'pty_close' || name === 'agent_launch'), false)
    await transport.idle('bot-a')
  })
}

test('起動の準備が終わらなかった時のAitermの返事から、残った端末の名前と理由を受け取る', async () => {
  const launch = { schema: 'aiterm.agent-launch-result.v1', session_id: 'bot-a', startup: { status: 'blocked', reason: 'startup_dialog' } }
  const client = new AitermClient()
  client.client = { async callTool() {
    return { isError: true, content: [{ type: 'text', text: 'aiterm: session_id: bot-a\n起動準備を完了できませんでした。reason=startup_dialog' }], structuredContent: launch }
  } }
  await assert.rejects(client.call('agent_launch', { harness: 'codex-cli' }), error => {
    assert.match(error.message, /reason=startup_dialog/u)
    assert.deepEqual(error.launch, launch)
    return true
  })
  // ほかの道具の失敗には付けない。
  await assert.rejects(client.call('pty_close', { session_id: 'bot-a' }), error => error.launch === undefined)
})

test('Botを起動できなかった時は、サーバー障害として記録し、利用者へ理由の文を返す', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-launch-not-ready-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const calls = []
  const client = { async call(name, args) {
    calls.push([name, args])
    if (name === 'pty_send') throw new Error('SESSION_NOT_FOUND')
    if (name === 'pty_list') return { content: [{ type: 'text', text: '(セッション無し)' }] }
    if (name === 'pty_close') return { structuredContent: { outcome: 'closed' } }
    if (name === 'agent_launch') throw Object.assign(new Error('aiterm: session_id: bot-a\n起動準備を完了できませんでした。reason=startup_dialog'), {
      launch: { schema: 'aiterm.agent-launch-result.v1', session_id: 'bot-a', startup: { status: 'blocked', reason: 'startup_dialog' } },
    })
    throw new Error(`unexpected tool: ${name}`)
  } }
  const bot = { id: 'bot-a', session: 'bot-a', harness: 'codex', project: root }
  const bots = new Map([[bot.id, bot]])
  const transport = new AitermTransport({ client, handoffContext: async () => '' })
  const messenger = new BellTeamMessenger({ bots, transport, logPath: join(root, 'messages.jsonl') })
  const diagnostics = []
  const server = createBellTeamServer({
    bots, transport, messenger, store: messenger.store, authorize: async () => true,
    diagnostics: { async record(value) { diagnostics.push(value) } },
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/bots/bot-a/messages`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message: '再現用の本文' }),
  })
  assert.equal(response.status, 500)
  const body = await response.json()
  assert.equal(body.error, 'INTERNAL_ERROR')
  assert.match(body.message, /メッセージは送信されませんでした。.*AIの認証が切れている可能性があります。/u)
  assert.equal(body.message.includes('pty_'), false)
  assert.deepEqual(calls.map(call => call[0]), ['pty_send', 'pty_observe', 'agent_launch', 'pty_close'])
  assert.deepEqual(calls.at(-1), ['pty_close', { session_id: 'bot-a' }])
  await transport.idle(bot.id)
  assert.deepEqual(diagnostics.map(value => value.code), ['SERVER_HTTP_500'])
})

for (const prefix of ['', 'AGENT_INPUT_NOT_READY: ', 'AGENT_INPUT_TARGET_UNAVAILABLE: ']) {
  test(`input refusal ${prefix || 'legacy'} preserves the reason and matches only the requested pty_send`, async () => {
    const client = new AitermClient()
    const message = `${refusal.replace('aiterm: ', `aiterm: ${prefix}`)}\nstate=blocked reason=hooks_review`
    client.client = { async callTool() {
      return sendRefusal(message, 'bot-a')
    } }
    await assert.rejects(client.call('pty_send', { session_id: 'bot-a', text: '本文' }), error => {
      assert.equal(error.status, 409)
      assert.equal(error.code, 'BOT_INPUT_NOT_READY')
      assert.match(error.message, /state=blocked reason=hooks_review/u)
      return true
    })
    await assert.rejects(client.call('pty_send', { session_id: 'bot-b', text: '本文' }), error => error.status === undefined)
    await assert.rejects(client.call('pty_read', { session_id: 'bot-a' }), error => error.status === undefined)
    client.client = { async callTool() {
      return sendRefusal(message.replace('文字列は送信していません。', ''), 'bot-a')
    } }
    await assert.rejects(client.call('pty_send', { session_id: 'bot-a', text: '本文' }), error => error.status === undefined)
  })
}

test('順番待ちの断りの分類は該当する席へのpty_sendだけに限定し、元の理由を保持する', async () => {
  const client = new AitermClient()
  client.client = { async callTool() { return sendRefusal(busy) } }
  await assert.rejects(client.call('pty_send', { session_id: 'bot-a', text: '本文' }), error => {
    assert.equal(error.status, 409)
    assert.equal(error.code, 'BOT_SEND_BUSY')
    assert.match(error.message, /pid 4242/u)
    assert.equal(error.publicMessage.includes('pty_'), false)
    return true
  })
  await assert.rejects(client.call('pty_send', { session_id: 'bot-b', text: '本文' }), error => error.status === undefined)
  await assert.rejects(client.call('agent_launch', { session_id: 'bot-a' }), error => error.status === undefined)
  // 「送信していません」が無い文は、打った後かもしれないので分類しない。
  client.client = { async callTool() {
    return sendRefusal("aiterm: AGENT_SEND_BUSY: agent session 'bot-a' は別プロセス（pid 4242）の処理中です。", 'bot-a')
  } }
  await assert.rejects(client.call('pty_send', { session_id: 'bot-a', text: '本文' }), error => error.status === undefined)
})

const unregistered = "aiterm: AGENT_SESSION_REQUIRED: session 'bot-a' のagent登録がありません。文字列は送信していません。"

// sessions はpty_listが返す画面。登録だけ消えた席は画面が残り、止まっている席は画面も無い。
function registrationLostClient({ refusals, sessions = 'bot-a\tclaude' }) {
  const calls = []
  let sends = 0
  // 断りの分類は本物のAitermClientを通す。起動用の環境は渡さず、実物のAitermを立てない。
  const classifier = new AitermClient()
  const client = { call: (name, args) => classifier.call(name, args) }
  classifier.client = { async callTool({ name, arguments: args }) {
    calls.push([name, args])
    if (name === 'pty_send' && ++sends <= refusals) return sendRefusal(unregistered, args.session_id)
    if (name === 'pty_send') return { structuredContent: {
      mode: 'agent_dispatch', event_cursor: 1, wait_process: { executable: '/node', args: ['wait'] },
    } }
    if (name === 'pty_observe') return { structuredContent: { schema: 'aiterm.pty-observe-result.v1',
      session_id: 'bot-a', exists: Boolean(sessions), launch_id: sessions ? 'a'.repeat(32) : null, state: 'idle' } }
    if (name === 'pty_list') return { content: [{ type: 'text', text: sessions }] }
    if (name === 'pty_close') return { content: [{ type: 'text', text: 'closed' }] }
    if (name === 'agent_launch') return { structuredContent: { session_id: 'bot-a' } }
    if (name === 'pty_read') return { structuredContent: { schema: 'aiterm.pty-read-result.v1', mode: 'agent_transcript', text: '了解' } }
    throw new Error(`unexpected tool: ${name}`)
  } }
  return { client, calls }
}

test('席の登録が消えて打つ前に断られた送信は、席を閉じて起こし直し、同じ文を1回だけ送る', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-registration-lost-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const { client, calls } = registrationLostClient({ refusals: 1 })
  const transport = new AitermTransport({ client, handoffContext: async () => '', waitProcess: async () => ({ outcome: 'done' }) })
  const bot = { id: 'bot-a', session: 'bot-a', harness: 'claude', project: root }

  await transport.turn(bot, '再現用の本文')

  assert.deepEqual(calls.map(([name]) => name), ['pty_send', 'pty_observe', 'pty_close', 'agent_launch', 'pty_send', 'pty_read'])
  assert.deepEqual(calls[2][1], { session_id: 'bot-a' })
  assert.deepEqual(calls.filter(([name]) => name === 'pty_send').map(([, args]) => args), [
    { session_id: 'bot-a', text: '再現用の本文', require_agent: true },
    { session_id: 'bot-a', text: '再現用の本文', require_agent: true },
  ])
})

test('起こし直した後も登録が無ければ、もう一度は起こし直さず失敗にする', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-registration-lost-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const { client, calls } = registrationLostClient({ refusals: 2 })
  const transport = new AitermTransport({ client, handoffContext: async () => '' })
  const bot = { id: 'bot-a', session: 'bot-a', harness: 'claude', project: root }

  await assert.rejects(transport.turn(bot, '再現用の本文'), /AGENT_SESSION_REQUIRED/u)

  assert.deepEqual(calls.map(([name]) => name), ['pty_send', 'pty_observe', 'pty_close', 'agent_launch', 'pty_send'])
  assert.equal(transport.active.size, 0)
})

test('画面が無い席が同じ符号で断られた時は、登録の消失として扱わず、閉じずに起こして送る', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-registration-lost-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const { client, calls } = registrationLostClient({ refusals: 1, sessions: '' })
  const transport = new AitermTransport({ client, handoffContext: async () => '', waitProcess: async () => ({ outcome: 'done' }) })
  const bot = { id: 'bot-a', session: 'bot-a', harness: 'claude', project: root }
  const written = []
  t.mock.method(process.stderr, 'write', text => { written.push(String(text)); return true })

  await transport.turn(bot, '再現用の本文')

  assert.deepEqual(calls.map(([name]) => name), ['pty_send', 'pty_observe', 'agent_launch', 'pty_send', 'pty_read'])
  assert.deepEqual(written.filter(text => text.includes('registration lost')), [])
})

test('打った後に返るmode=sentは、送り直さず追う手がかりの無い受理として終える', async () => {
  const calls = []
  const transport = new AitermTransport({
    client: { async call(name) {
      calls.push(name)
      if (name === 'pty_send') return { structuredContent: { mode: 'sent', event_cursor: null, wait_process: null } }
      throw new Error(`unexpected ${name}`)
    } },
    handoffContext: async () => '',
  })
  const bot = { id: 'bot-a', session: 'bot-a', harness: 'claude', project: '/bots/bot-a' }

  await transport.turn(bot, '再現用の本文')

  assert.deepEqual(calls, ['pty_send'])
})

test('登録なしの分類は、打つ前に断ったpty_sendだけに限定する', async () => {
  const client = new AitermClient()
  let text = unregistered
  client.client = { async callTool() { return sendRefusal(text) } }
  await assert.rejects(client.call('pty_send', { session_id: 'bot-a', text: '本文' }), error => error.code === 'AGENT_SESSION_REQUIRED' && error.status === undefined)
  await assert.rejects(client.call('pty_read', { session_id: 'bot-a' }), error => error.code === undefined)
  text = 'aiterm: AGENT_SESSION_REQUIRED: 理由不明'
  await assert.rejects(client.call('pty_send', { session_id: 'bot-a', text: '本文' }), error => error.code === 'BOT_SEND_OUTCOME_UNKNOWN')
})

// Aiterm 0.52.0のClaude席の振り分けをなぞる。印が無ければ新しいターンとして入力受付を待ち、待った後で印を取る。
// 待っている間に別の送信が印を取ると、後から印を取りに来た方を断る。
function wakingClaudeClient() {
  const calls = []
  let launched = false
  let marker = false
  const tick = () => new Promise(resolve => setTimeout(resolve, 5))
  const classifier = new AitermClient()
  const client = { call: (name, args) => classifier.call(name, args) }
  classifier.client = { async callTool({ name, arguments: args }) {
    calls.push([name, args])
    if (name === 'pty_list') return { content: [{ type: 'text', text: launched ? 'bot-a\tclaude' : '' }] }
    if (name === 'agent_launch') { await tick(); launched = true; return { structuredContent: { session_id: 'bot-a' } } }
    if (name === 'pty_read') return { structuredContent: { schema: 'aiterm.pty-read-result.v1', mode: 'agent_transcript', text: '了解' } }
    if (name !== 'pty_send') throw new Error(`unexpected tool: ${name}`)
    if (!launched) return sendRefusal(unregistered, args.session_id)
    if (marker) return { structuredContent: { mode: 'agent_steer', event_cursor: null, wait_process: null } }
    await tick()
    if (marker) return sendRefusal('aiterm: operation_idなしのClaude turn が未解決です。Stop結果を回収するかsessionをcloseするまで次のturnを送れません。')
    marker = true
    return { structuredContent: { mode: 'agent_dispatch', event_cursor: 1, wait_process: { executable: '/node', args: ['wait'] } } }
  } }
  return { client, calls }
}

test('起こしている途中の席へ次の文が重なっても、前の送信が受け付けられてから送り、差し込みにする', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-overlapping-send-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const { client, calls } = wakingClaudeClient()
  let finish
  const done = new Promise(resolve => { finish = resolve })
  const transport = new AitermTransport({ client, handoffContext: async () => '', waitProcess: async () => { await done; return { outcome: 'done' } } })
  const bot = { id: 'bot-a', session: 'bot-a', harness: 'claude', project: root }

  const first = transport.notify(bot, '1通目')
  const second = transport.notify(bot, '2通目')

  assert.deepEqual(await first, { delivery: 'running' })
  assert.deepEqual(await second, { delivery: 'steered' })
  finish()
  await transport.idle(bot.id)
  assert.deepEqual(calls.filter(([name]) => name === 'agent_launch').length, 1)
  assert.deepEqual(calls.filter(([name]) => name === 'pty_send').map(([, args]) => args.text), ['1通目', '1通目', '2通目'].map(text => text))
})

// Trony 2026-11-12: a steered input ends 'delivered' with steered:true; the input that started the turn ends plain 'delivered'.
test('差し込んだ文の最終statusはdeliveredのままsteered:trueを添え、ターンを始めた文には添えない', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-steered-status-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const { client } = wakingClaudeClient()
  let finish
  const done = new Promise(resolve => { finish = resolve })
  const transport = new AitermTransport({ client, handoffContext: async () => '', waitProcess: async () => { await done; return { outcome: 'done' } } })
  const bot = { id: 'bot-a', session: 'bot-a', harness: 'claude', project: root }
  const first = [], second = []
  assert.deepEqual(await transport.notify(bot, '1通目', { onStatus: (...args) => { first.push(args) } }), { delivery: 'running' })
  assert.deepEqual(await transport.notify(bot, '2通目', { onStatus: (...args) => { second.push(args) } }), { delivery: 'steered' })
  finish()
  await transport.idle(bot.id)
  assert.deepEqual(first.at(-1), ['delivered'])
  assert.deepEqual(second.at(-1), ['delivered', null, null, { steered: true }])
})

test('前の送信が失敗しても、同じ席への次の送信は止めない', async () => {
  let sends = 0
  const transport = new AitermTransport({
    client: { async call(name) {
      if (name === 'pty_list') return { content: [{ type: 'text', text: 'bot-a\tclaude' }] }
      if (name !== 'pty_send') throw new Error(`unexpected ${name}`)
      if (++sends === 1) throw new Error('aiterm: PTY_BACKEND_FAILED')
      return { structuredContent: { mode: 'agent_dispatch', event_cursor: 1, wait_process: { executable: '/node', args: ['wait'] } } }
    } },
    handoffContext: async () => '', waitProcess: async () => ({ outcome: 'done' }),
  })
  const bot = { id: 'bot-a', session: 'bot-a', harness: 'claude', project: '/bots/bot-a' }

  const first = transport.notify(bot, '1通目')
  const second = transport.notify(bot, '2通目')

  await assert.rejects(first)
  assert.deepEqual(await second, { delivery: 'running' })
  await transport.idle(bot.id)
  assert.equal(transport.dispatches.size, 0)
})

for (const code of ['STEER_NOT_QUEUED', 'STEER_STILL_QUEUED']) {
  test(`${code}の後に席が消えても本文を再送・新規起動しない`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'bellteam-uncertain-steer-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const calls = []
    const client = new AitermClient()
    client.client = { async callTool({ name }) {
      calls.push(name)
      if (name === 'pty_send') return sendRefusal(`aiterm: ${code} vendor=grok session=bot-a\n入力後の確認失敗`)
      if (name === 'pty_list') return { content: [{ type: 'text', text: '(セッション無し)' }] }
      throw new Error(`unexpected tool: ${name}`)
    } }
    const transport = new AitermTransport({ client, handoffContext: async () => '' })
    const bot = { id: 'bot-a', session: 'bot-a', harness: 'grok', project: root }
    await assert.rejects(transport.dispatch(bot, '本文を再送しない', []), error => {
      assert.equal(error.code, 'BOT_SEND_OUTCOME_UNKNOWN')
      assert.match(error.publicMessage, /受け付けたか確認できません/u)
      return true
    })
    assert.deepEqual(calls, ['pty_send'])
  })
}
