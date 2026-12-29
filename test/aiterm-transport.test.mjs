import assert from 'node:assert/strict'
import { access, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { captureMcpRequest, sendOutcomeUnknown } from '../src/mcp-request-context.mjs'
import { AitermClient, AitermTransport, completedThroughlineTurns, latestThroughlineHandoffContext, cleanScreen } from '../src/aiterm-transport.mjs'
import { sendRefusal } from './helpers/aiterm-send-refusal.mjs'

const noMemory = async () => ''

test('動いていない席を閉じている途中の送信は、閉じ終えてから一度だけ起き直す', async () => {
  let finishClose, signalClose
  const closeDone = new Promise(resolve => { finishClose = resolve })
  const closing = new Promise(resolve => { signalClose = resolve })
  const sends = []
  let closed = false, launches = 0
  const client = { async call(name, args) {
    if (name === 'pty_close') { signalClose(); await closeDone; closed = true; return {} }
    if (name === 'pty_list') return { content: [{ type: 'text', text: '(セッション無し)' }] }
    if (name === 'agent_launch') { launches++; return { structuredContent: { session_id: 'new-session' } } }
    if (name === 'pty_send') {
      sends.push(args.session_id)
      if (closed && args.session_id === 'old-session') throw new Error('SESSION_NOT_FOUND')
      return { structuredContent: { mode: 'agent_dispatch', event_cursor: 1, wait_process: { executable: '/node', args: [] } } }
    }
    if (name === 'pty_read') return { structuredContent: { schema: 'aiterm.pty-read-result.v1', mode: 'agent_transcript', text: '続けるよ' } }
    throw new Error(`unexpected ${name}`)
  } }
  const transport = new AitermTransport({ client, handoffContext: noMemory, waitProcess: async () => ({ outcome: 'done' }) })
  const bot = { id: 'bot-a', session: 'old-session', harness: 'claude', project: await mkdtemp(join(tmpdir(), 'bellteam-idle-close-')) }
  const stopped = transport.closeIdle(bot)
  await closing
  assert.equal(await transport.closeIdle(bot), false)
  const next = transport.turn(bot, '続ける')
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(sends, [])
  finishClose()
  assert.equal(await stopped, true)
  assert.equal(await next, '続けるよ')
  assert.deepEqual(sends, ['old-session', 'new-session'])
  assert.equal(launches, 1)
})

test('配送中の席は閉じず、閉じる処理の失敗は次の配送を永久に止めない', async () => {
  let calls = 0
  const transport = new AitermTransport({ client: { async call() { calls++; throw new Error('CLOSE_FAILED') } } })
  const bot = { id: 'bot-a', session: 'old-session' }
  transport.active.set('job', { bot })
  assert.equal(await transport.closeIdle(bot), false)
  assert.equal(calls, 0)
  transport.active.clear()
  await assert.rejects(transport.closeIdle(bot), /CLOSE_FAILED/u)
  assert.equal(transport.configurationChanges.has(bot.id), false)
})

test('設定反映のclose中に届いた次の送信は、閉じ終えてから新しいsessionへ渡す', async () => {
  let finishFirst, finishClose, signalClose
  const firstDone = new Promise(resolve => { finishFirst = resolve })
  const closeDone = new Promise(resolve => { finishClose = resolve })
  const closing = new Promise(resolve => { signalClose = resolve })
  const sent = []
  let closed = false
  const client = { async call(name, args) {
    if (name === 'pty_close') { signalClose(); await closeDone; closed = true; return {} }
    if (name === 'pty_list') return { content: [{ type: 'text', text: '(セッション無し)' }] }
    if (name === 'agent_launch') return { structuredContent: { session_id: 'new-session' } }
    if (name === 'pty_send') {
      if (closed && args.session_id === 'old-session') throw new Error('SESSION_NOT_FOUND')
      sent.push(args.session_id)
      return { structuredContent: { mode: 'agent_dispatch', event_cursor: sent.length, wait_process: { executable: '/node', args: [] } } }
    }
    if (name === 'pty_read') return { structuredContent: { schema: 'aiterm.pty-read-result.v1', mode: 'agent_transcript', text: '返答' } }
    throw new Error(`unexpected ${name}`)
  } }
  let waits = 0
  const transport = new AitermTransport({ client, handoffContext: noMemory, waitProcess: async () => {
    if (++waits === 1) await firstDone
    return { outcome: 'done' }
  } })
  const bot = { id: 'bot-a', session: 'old-session', harness: 'codex', project: await mkdtemp(join(tmpdir(), 'bellteam-config-stop-')) }
  const first = transport.turn(bot, '設定する')
  await first.accepted
  const reload = transport.stopForConfiguration(bot)
  finishFirst()
  await first
  await closing
  const next = transport.turn(bot, '続ける')
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(sent, ['old-session'])
  finishClose()
  await reload
  assert.equal(await next, '返答')
  assert.deepEqual(sent, ['old-session', 'new-session'])
})

// configuration-delivery.md (Owner decision 2026-11-07): no unknown command outcome blocks a subsequent dispatch.
test('設定反映のcloseが失敗しても、次の送信は旧closeの結果で止めず、通常どおり席へ渡す', async () => {
  const calls = []
  const transport = new AitermTransport({ client: { async call(name, args) {
    calls.push([name, args])
    if (name === 'pty_close') throw new Error('CLOSE_FAILED')
    if (name === 'pty_send') return { structuredContent: { mode: 'agent_dispatch', event_cursor: 2, wait_process: { executable: '/node', args: ['wait'] } } }
    if (name === 'pty_read') return { structuredContent: { schema: 'aiterm.pty-read-result.v1', mode: 'agent_transcript', text: '了解' } }
    throw new Error(`unexpected ${name}`)
  } }, handoffContext: noMemory, waitProcess: async () => ({ outcome: 'done' }) })
  const bot = { id: 'bot-a', session: 'old-session', harness: 'codex', project: await mkdtemp(join(tmpdir(), 'bellteam-close-failed-')) }
  await assert.rejects(transport.stopForConfiguration(bot), /CLOSE_FAILED/u)
  await transport.turn(bot, '続ける')
  assert.deepEqual(calls.map(([name]) => name).slice(0, 2), ['pty_close', 'pty_send'])
  assert.equal(calls[1][1].session_id, 'old-session')
  assert.equal(calls[1][1].text, '続ける')
})

test('記録中のセッションへ不達なら新規起動し、返されたIDを保存して一度だけ再送する', async () => {
  const calls = []
  let sends = 0
  const updates = []
  const startups = []
  const client = {
    async call(name, args) {
      calls.push([name, args])
      if (name === 'pty_list') return { content: [{ type: 'text', text: '(セッション無し)' }] }
      if (name === 'agent_launch') {
        return { structuredContent: { session_id: 'grok-new', event_cursor: 1, wait_process: { executable: '/node', args: ['wait'] } } }
      }
      if (name === 'pty_send' && ++sends === 1) throw new Error('SESSION_NOT_FOUND')
      if (name === 'pty_send') return { structuredContent: {
        mode: 'agent_dispatch', event_cursor: 2, wait_process: { executable: '/node', args: ['wait'] },
      } }
      if (name === 'pty_read') return { structuredContent: { schema: 'aiterm.pty-read-result.v1', mode: 'agent_transcript', text: '了解' } }
      throw new Error(`unexpected ${name}`)
    },
  }
  const transport = new AitermTransport({
    client, handoffContext: noMemory, waitProcess: async () => ({ outcome: 'done' }),
    prepareStartup: async (bot, shortTermMemory) => startups.push([bot.id, shortTermMemory]),
    updateSession: async (botId, session) => updates.push([botId, session]),
  })
  const bot = { id: 'bot-a', session: 'grok-old', harness: 'grok', project: await mkdtemp(join(tmpdir(), 'bellteam-owner-transport-')) }

  await transport.turn(bot, 'こんにちは')

  assert.deepEqual(updates, [['bot-a', 'grok-new']])
  assert.deepEqual(startups, [['bot-a', '']])
  assert.deepEqual(calls.filter(call => call[0] === 'pty_send').map(call => call[1].session_id), ['grok-old', 'grok-new'])
  assert.equal(calls.find(call => call[0] === 'agent_launch')[1].session_name, 'bot-a')
  assert.equal(calls.find(call => call[0] === 'agent_launch')[1].trust_project, true)
  assert.equal(calls.find(call => call[0] === 'agent_launch')[1].prompt, undefined)
  assert.equal(calls.filter(call => call[0] === 'pty_send').at(-1)[1].text, 'こんにちは')
  assert.deepEqual(calls.at(-1), ['pty_read', { session_id: 'grok-new', agent_transcript: true }])
})

test('新規起動後の再送も不達なら二度目をそのまま失敗にする', async () => {
  const calls = []
  const client = {
    async call(name, args) {
      calls.push([name, args])
      if (name === 'pty_list') return { content: [{ type: 'text', text: '(セッション無し)' }] }
      if (name === 'pty_send') throw new Error('SESSION_NOT_FOUND')
      if (name === 'agent_launch') return { structuredContent: { session_id: 'grok-new' } }
      throw new Error(`unexpected ${name}`)
    },
  }
  const transport = new AitermTransport({ client, handoffContext: noMemory })
  const bot = { id: 'bot-a', session: 'grok-old', harness: 'grok', project: await mkdtemp(join(tmpdir(), 'bellteam-redelivery-')) }

  await assert.rejects(transport.turn(bot, 'こんにちは'), /SESSION_NOT_FOUND/u)

  assert.deepEqual(calls.filter(call => call[0] === 'pty_send').map(call => call[1].session_id), ['grok-old', 'grok-new'])
  assert.equal(calls.filter(call => call[0] === 'agent_launch').length, 1)
})

test('起動の準備が終わらなかった席は残った端末を閉じ、起こし直さずに失敗を返し、次の送信でもう一度起こす', async () => {
  const calls = []
  let launches = 0
  const client = {
    async call(name, args) {
      calls.push([name, args])
      // An unreadable observation launches and closes nothing first (delivery-details.md).
      if (name === 'pty_observe') throw new Error('OBSERVE_UNAVAILABLE')
      if (name === 'pty_send' && launches < 2) throw new Error('SESSION_NOT_FOUND')
      if (name === 'agent_launch' && ++launches === 1) {
        // 認証が切れたCLIがサインインの画面で止まった時のAitermの返事（0.52.2）。端末は作られて残る。
        throw Object.assign(new Error('aiterm: session_id: bot-a\n起動準備を完了できませんでした。reason=startup_dialog'), {
          launch: { schema: 'aiterm.agent-launch-result.v1', session_id: 'bot-a', startup: { status: 'blocked', reason: 'startup_dialog' } },
        })
      }
      if (name === 'agent_launch') return { structuredContent: { session_id: 'bot-a' } }
      if (name === 'pty_close') return { structuredContent: { outcome: 'closed' } }
      if (name === 'pty_send') return { structuredContent: { mode: 'agent_dispatch', event_cursor: 2, wait_process: { executable: '/node', args: ['wait'] } } }
      if (name === 'pty_read') return { structuredContent: { schema: 'aiterm.pty-read-result.v1', mode: 'agent_transcript', text: '了解' } }
      throw new Error(`unexpected ${name}`)
    },
  }
  const transport = new AitermTransport({ client, handoffContext: noMemory, waitProcess: async () => ({ outcome: 'done' }) })
  const bot = { id: 'bot-a', session: 'bot-a', harness: 'codex', project: await mkdtemp(join(tmpdir(), 'bellteam-launch-not-ready-')) }

  await assert.rejects(transport.turn(bot, 'こんにちは'), error => {
    assert.match(error.message, /起動準備を完了できませんでした/u)
    assert.match(error.publicMessage, /メッセージは送信されませんでした。.*AIの認証が切れている可能性があります。/u)
    return true
  })
  // delivery-details.md: a refused send observes the seat (pty_observe), and an absent seat is launched.
  assert.deepEqual(calls.map(call => call[0]), ['pty_send', 'pty_observe', 'agent_launch', 'pty_close'])
  assert.deepEqual(calls.at(-1), ['pty_close', { session_id: 'bot-a' }])

  // 認証し直した後の次の送信は、残った端末に邪魔されず、普通に起きる。
  await transport.turn(bot, 'もう一度')
  assert.equal(calls.filter(call => call[0] === 'agent_launch').length, 2)
  assert.equal(calls.filter(call => call[0] === 'pty_close').length, 1)
  assert.equal(calls.filter(call => call[0] === 'pty_send').at(-1)[1].text, 'もう一度')
})

test('端末を作る前に失敗した起動は、端末を閉じず、理由の文も付けない', async () => {
  const calls = []
  const client = {
    async call(name, args) {
      calls.push([name, args])
      // An unreadable observation launches and closes nothing first (delivery-details.md).
      if (name === 'pty_observe') throw new Error('OBSERVE_UNAVAILABLE')
      if (name === 'pty_send') throw new Error('SESSION_NOT_FOUND')
      if (name === 'agent_launch') throw new Error('aiterm: PTY_BACKEND_FAILED')
      throw new Error(`unexpected ${name}`)
    },
  }
  const transport = new AitermTransport({ client, handoffContext: noMemory })
  const bot = { id: 'bot-a', session: 'bot-a', harness: 'codex', project: await mkdtemp(join(tmpdir(), 'bellteam-launch-failed-')) }

  await assert.rejects(transport.turn(bot, 'こんにちは'), error => {
    assert.equal(error.message, 'aiterm: PTY_BACKEND_FAILED')
    assert.equal(error.publicMessage, undefined)
    return true
  })
  assert.deepEqual(calls.map(call => call[0]), ['pty_send', 'pty_observe', 'agent_launch'])
})

test('BotのCLI名を対応するAiterm harnessへ変換する', async () => {
  const launches = []
  const client = {
    async call(name, args) {
      if (name === 'pty_list') return { content: [{ type: 'text', text: '(セッション無し)' }] }
      if (name === 'agent_launch') {
        launches.push(args)
        return { structuredContent: { schema: 'aiterm.agent-launch-result.v1', session_id: args.session_name,
          harness: args.harness, launch_id: 'a'.repeat(32), startup: { status: 'ready' }, initial_prompt: { status: 'not_requested' } } }
      }
      throw new Error(`unexpected ${name}`)
    },
  }
  const transport = new AitermTransport({ client, handoffContext: noMemory })
  const root = await mkdtemp(join(tmpdir(), 'bellteam-harnesses-'))
  for (const [harness, expected] of [
    ['claude', 'claude-machine'], ['codex', 'codex-cli'], ['grok', 'grok-cli'], ['cursor', 'cursor-cli'], ['antigravity', 'antigravity-machine'],
  ]) {
    await transport.ensure({ id: harness, session: harness, harness, project: join(root, harness) })
    assert.equal(launches.at(-1).harness, expected)
  }
})

test('起動時にBot固有のモデルとエフォートをAitermへ渡す', async () => {
  const launches = []
  const client = {
    async call(name, args) {
      if (name === 'pty_list') return { content: [{ type: 'text', text: '(セッション無し)' }] }
      if (name === 'agent_launch') { launches.push(args); return { structuredContent: { session_id: 'codex-new' } } }
      throw new Error(`unexpected ${name}`)
    },
  }
  const transport = new AitermTransport({ client, handoffContext: noMemory })
  const project = await mkdtemp(join(tmpdir(), 'bellteam-model-effort-'))

  await transport.ensure({
    id: 'bot-a', session: 'bot-a', harness: 'codex', project,
    model: 'gpt-5.6-sol', reasoningEffort: 'high',
  })

  assert.equal(launches[0].model, 'gpt-5.6-sol')
  assert.equal(launches[0].reasoning_effort, 'high')
  assert.equal(launches[0].fast, false)
})

test('起動時のファストモードは、保存が有効のBotだけ有効で渡し、ほかは必ず無効で渡す', async () => {
  const launches = []
  const client = {
    async call(name, args) {
      if (name === 'pty_list') return { content: [{ type: 'text', text: '(セッション無し)' }] }
      if (name === 'agent_launch') { launches.push(args); return { structuredContent: { session_id: args.session_name } } }
      throw new Error(`unexpected ${name}`)
    },
  }
  const transport = new AitermTransport({ client, handoffContext: noMemory })
  const project = await mkdtemp(join(tmpdir(), 'bellteam-fast-launch-'))

  await transport.ensure({ id: 'bot-a', session: 'bot-a', harness: 'claude', project, model: 'opus', reasoningEffort: 'high', fastMode: true })
  await transport.ensure({ id: 'bot-b', session: 'bot-b', harness: 'claude', project, model: 'opus', reasoningEffort: 'high', fastMode: false })
  await transport.ensure({ id: 'bot-c', session: 'bot-c', harness: 'codex', project })

  assert.deepEqual(launches.map(launch => launch.fast), [true, false, false])
})

test('ファストモードで起こせず通常の速度で起きた席は、保存を無効へ合わせる', async () => {
  const updates = []
  const results = [{ session_id: 'bot-a', fast: false }, { session_id: 'bot-b', fast: true }, { session_id: 'bot-c', fast: false }, { session_id: 'bot-d' }]
  const client = {
    async call(name) {
      if (name === 'pty_list') return { content: [{ type: 'text', text: '(セッション無し)' }] }
      if (name === 'agent_launch') return { structuredContent: results.shift() }
      throw new Error(`unexpected ${name}`)
    },
  }
  const transport = new AitermTransport({ client, handoffContext: noMemory, updateFastMode: async (id, value) => updates.push([id, value]) })
  const project = await mkdtemp(join(tmpdir(), 'bellteam-fast-receipt-'))

  await transport.ensure({ id: 'bot-a', session: 'bot-a', harness: 'claude', project, fastMode: true })
  await transport.ensure({ id: 'bot-b', session: 'bot-b', harness: 'claude', project, fastMode: true })
  await transport.ensure({ id: 'bot-c', session: 'bot-c', harness: 'claude', project, fastMode: false })
  // 返りに状態が無い時（古いAiterm）は、保存を変えない。
  await transport.ensure({ id: 'bot-d', session: 'bot-d', harness: 'claude', project, fastMode: true })

  assert.deepEqual(updates, [['bot-a', false]])
})

test('番が動いている席を再開してfastを戻せなかった時は、保存を保ち、番が終わってからfastを渡し直す（a469g）', async () => {
  const updates = [], configures = []
  let refused = 2
  const client = {
    async call(name, args) {
      if (name === 'pty_list') return { content: [{ type: 'text', text: '(セッション無し)' }] }
      if (name === 'agent_launch') return { structuredContent: { session_id: args.session_name, fast: false, startup: { status: 'ready', reason: 'turn_running' },
        fast_error: { code: 'FAST_MODE_UNCONFIRMED' } } }
      if (name === 'agent_configure') {
        configures.push(args)
        if (refused-- > 0) throw Object.assign(new Error('turn running'), { code: 'CONFIGURATION_NOT_APPLIED', effect: 'not_started' })
        return {}
      }
      throw new Error(`unexpected ${name}`)
    },
  }
  const transport = new AitermTransport({ client, handoffContext: noMemory, refastRetry: 1, updateFastMode: async (id, value) => updates.push([id, value]) })
  const project = await mkdtemp(join(tmpdir(), 'bellteam-refast-'))
  await transport.ensure({ id: 'bot-a', session: 'bot-a', harness: 'claude', project, model: 'opus', reasoningEffort: 'high', fastMode: true })
  for (let i = 0; i < 200 && configures.length < 3; i++) await new Promise(resolve => setTimeout(resolve, 5))

  assert.deepEqual(updates, [])
  assert.deepEqual(configures, Array(3).fill({ session_id: 'bot-a', fast: true }))
})

test('ファストモードだけの切り替えは、会話セッションを保ってAitermへ渡す', async () => {
  const calls = []
  const transport = new AitermTransport({
    client: { async call(name, args) { calls.push([name, args]); return {} } },
    handoffContext: noMemory,
  })
  const current = { id: 'bot-a', session: 'bot-a', harness: 'claude', project: '/bots/bot-a', model: 'opus', reasoningEffort: 'high', fastMode: false }

  assert.deepEqual(await transport.reconfigure(current, { ...current, fastMode: true }), { botId: 'bot-a', session: 'bot-a', mode: 'configure' })
  assert.deepEqual(await transport.reconfigure({ ...current, fastMode: true }, current), { botId: 'bot-a', session: 'bot-a', mode: 'configure' })
  assert.deepEqual(calls, [
    ['agent_configure', { session_id: 'bot-a', fast: true }],
    ['agent_configure', { session_id: 'bot-a', fast: false }],
  ])
})

test('同じCLIのモデルとエフォートは会話セッションを保って変更する', async () => {
  const calls = []
  const transport = new AitermTransport({
    client: { async call(name, args) { calls.push([name, args]); return {} } },
    handoffContext: noMemory,
  })
  const current = { id: 'bot-a', session: 'bot-a', harness: 'codex', project: '/bots/bot-a', model: '', reasoningEffort: '' }
  const next = { ...current, model: 'gpt-5.6-sol', reasoningEffort: 'high' }

  assert.deepEqual(await transport.reconfigure(current, next), { botId: 'bot-a', session: 'bot-a', mode: 'configure' })
  assert.deepEqual(calls, [[
    'agent_configure',
    { session_id: 'bot-a', model: 'gpt-5.6-sol', reasoning_effort: 'high' },
  ]])
})

test('b5159a79: saved harness matches but the live seat runs another CLI, so the change restarts instead of configuring', async () => {
  const calls = []
  const project = await mkdtemp(join(tmpdir(), 'bellteam-live-harness-'))
  const client = {
    async call(name, args) {
      calls.push([name, args])
      if (name === 'pty_close') return {}
      if (name === 'agent_launch') return { structuredContent: { session_id: 'claude-new' } }
      throw new Error(`unexpected ${name}`)
    },
  }
  const transport = new AitermTransport({ client, handoffContext: noMemory })
  // Cecil 2026-11-15 14:06 JST: saved claude/sonnet, live seat still codex, request claude/opus.
  const current = { id: 'bot-a', session: 'bot-a', harness: 'claude', project, model: 'sonnet', reasoningEffort: 'high' }
  transport.seatHarnesses.set('bot-a', { session: 'bot-a', harness: 'codex-cli' })
  const next = { ...current, model: 'opus' }
  assert.equal((await transport.reconfigure(current, next)).mode, 'restart')
  assert.deepEqual(calls.map(([name]) => name), ['pty_close', 'agent_launch'])
  assert.equal(calls[1][1].harness, 'claude-machine')
})

test('モデルとエフォートをCLI既定へ戻す時は記憶引き継ぎ付きで再起動する', async () => {
  const calls = []
  const project = await mkdtemp(join(tmpdir(), 'bellteam-model-default-'))
  const client = {
    async call(name, args) {
      calls.push([name, args])
      if (name === 'pty_close') return {}
      if (name === 'agent_launch') return { structuredContent: { session_id: 'codex-new' } }
      throw new Error(`unexpected ${name}`)
    },
  }
  const transport = new AitermTransport({ client, handoffContext: noMemory })
  const current = { id: 'bot-a', session: 'bot-a', harness: 'codex', project, model: 'gpt-5.6-sol', reasoningEffort: 'high' }
  const next = { ...current, model: '', reasoningEffort: '' }

  assert.deepEqual(await transport.reconfigure(current, next), { botId: 'bot-a', session: 'codex-new', mode: 'restart' })
  assert.deepEqual(calls, [
    ['pty_close', { session_id: 'bot-a' }],
    ['agent_launch', { harness: 'codex-cli', cwd: project, session_name: 'bot-a', trust_project: true, fast: false }],
  ])
})

test('Throughlineからproject限定かつ案内なしで、直近の複数セッションの短期記憶を一回で受け取る', async () => {
  const calls = []
  const context = await latestThroughlineHandoffContext('/srv/bellteam/bots/bot-a/project', {
    run: async args => {
      calls.push(args)
      // 0.15.0 の `--sessions recent` は、今までのキーに `sessions` を足して返す。
      return { stdout: JSON.stringify({
        schema: 'throughline.handoff_context.v1', status: 'ready',
        sessionId: 'codex:abc', context: '直近の会話文脈',
        sessions: [
          { sessionId: 'codex:abc', role: 'current', firstTurnAt: 2000, lastTurnAt: 3000, turns: 4, includedTurns: 4 },
          { sessionId: 'codex:old', role: 'past', firstTurnAt: 1000, lastTurnAt: 1500, turns: 9, includedTurns: 3 },
        ],
      }) }
    },
  })
  assert.equal(context, '直近の会話文脈')
  assert.deepEqual(calls, [[
    'handoff-context', '--project', '/srv/bellteam/bots/bot-a/project', '--json',
    '--disclosure', 'silent', '--sessions', 'recent',
  ]])
})

test('Throughlineが引数を受け付けずに止まった時は、呼び直さずに失敗を返す', async () => {
  // 0.14.3 以前は `--sessions` を知らず、終了コード2で止まる。版の前後は反映の順番で防ぎ、ここでは呼び直さない。
  let calls = 0
  await assert.rejects(latestThroughlineHandoffContext('/srv/bellteam/bots/bot-a/project', {
    run: async () => { calls += 1; throw Object.assign(new Error('Command failed: throughline handoff-context'), { code: 2 }) },
  }), /Command failed/u)
  assert.equal(calls, 1)
})

test('Throughlineに前回会話がなければ空の短期記憶を受け取る', async () => {
  const context = await latestThroughlineHandoffContext('/srv/bellteam/bots/bot-a/project', {
    run: async () => ({ stdout: JSON.stringify({
      schema: 'throughline.handoff_context.v1', status: 'empty', sessionId: null, context: '',
    }) }),
  })
  assert.equal(context, '')
})

test('Throughline Observerから現在セッションの完了ターン数だけを受け取る', async () => {
  const calls = []
  const count = await completedThroughlineTurns('/srv/bellteam/bots/bot-a/project', {
    run: async args => {
      calls.push(args)
      return { stdout: JSON.stringify({ schema: 'throughline.observer_read.v1', turns: Array(20).fill({}) }) }
    },
  })
  assert.equal(count, 20)
  assert.deepEqual(calls, [['observer-read', '--project', '/srv/bellteam/bots/bot-a/project', '--limit', '20', '--json']])
})

test('停止後は短期記憶を起動指示へ準備してからプロンプトなしで起動する', async () => {
  const launches = []
  const startups = []
  const project = await mkdtemp(join(tmpdir(), 'bellteam-throughline-restore-'))
  const client = {
    async call(name, args) {
      if (name === 'pty_list') return { content: [{ type: 'text', text: '(セッション無し)' }] }
      if (name === 'agent_launch') {
        launches.push(args)
        return { structuredContent: { session_id: 'cursor-new', event_cursor: null } }
      }
      throw new Error(`unexpected ${name}`)
    },
  }
  const transport = new AitermTransport({
    client,
    handoffContext: async projectPath => `短期記憶:${projectPath}`,
    prepareStartup: async (bot, memory) => startups.push([bot.id, memory]),
  })
  await transport.ensure({ id: 'bot-a', session: 'bot-a', harness: 'cursor', project })

  assert.deepEqual(launches, [{
    harness: 'cursor-cli',
    cwd: project,
    session_name: 'bot-a',
    trust_project: true,
    fast: false,
  }])
  assert.deepEqual(startups, [['bot-a', `短期記憶:${project}`]])
})

test('長期記憶とRAGは起動引数へ渡さない', async () => {
  const launches = []
  const startups = []
  const project = await mkdtemp(join(tmpdir(), 'bellteam-no-long-term-startup-'))
  const client = {
    async call(name, args) {
      if (name === 'pty_list') return { content: [{ type: 'text', text: '(セッション無し)' }] }
      if (name === 'agent_launch') {
        launches.push(args)
        return { structuredContent: { session_id: 'claude-new', event_cursor: null } }
      }
      throw new Error(`unexpected ${name}`)
    },
  }
  const transport = new AitermTransport({
    client,
    handoffContext: async () => '前セッションの短期記憶だけ',
    prepareStartup: async (_bot, memory) => startups.push(memory),
  })
  await transport.ensure({ id: 'bot-a', session: 'bot-a', harness: 'claude', project })

  assert.deepEqual(startups, ['前セッションの短期記憶だけ'])
  assert.deepEqual(launches, [{ harness: 'claude-machine', cwd: project, session_name: 'bot-a', trust_project: true, fast: false, settings_env: { CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: '1' } }])
})

test('ユーザーターンはAitermの完了後に確定回答を回収し、複数の画像一時ファイルを削除する', async () => {
  const calls = []
  let imagePaths
  const client = {
    async call(name, args) {
      calls.push([name, args])
      if (name === 'pty_list') return { content: [{ type: 'text', text: '(セッション無し)' }] }
      if (name === 'agent_launch') return { structuredContent: { session_id: 'bot-a', event_cursor: null } }
      if (name === 'pty_send') {
        imagePaths = args.image
        await Promise.all(imagePaths.map(path => access(path)))
      }
      if (name === 'pty_send') return {
        structuredContent: {
          mode: 'agent_dispatch', session_id: 'bot-a', event_cursor: 17,
          wait_process: { executable: '/node', args: ['aiterm-wait', '--session', 'bot-a', '--cursor', '17'] },
        },
      }
      if (name === 'pty_read') return {
        content: [{ type: 'text', text: '内部表示\n[agent_transcript vendor=grok]' }],
        structuredContent: {
          schema: 'aiterm.pty-read-result.v1', mode: 'agent_transcript', text: '画像には青い鳥がいます。',
          session_id: 'bot-a', vendor: 'grok', turn_id: 'turn-1', harness: 'grok-cli', raw_chars: 13,
        },
      }
      throw new Error(`unexpected ${name}`)
    },
  }
  const transport = new AitermTransport({
    client,
    handoffContext: noMemory,
    tempRoot: await mkdtemp(join(tmpdir(), 'bellteam-aiterm-')),
    waitProcess: async process => {
      calls.push(['wait', process])
      return { outcome: 'done' }
    },
  })
  const project = await mkdtemp(join(tmpdir(), 'bellteam-bot-'))
  const bot = { id: 'bot-a', session: 'bot-a', harness: 'grok', project }

  const answer = await transport.turn(bot, 'この画像を見て', {
    images: [{ mime: 'image/png', data: 'iVBORw0KGgo=' }, { mime: 'image/jpeg', data: '/9j/4A==' }],
  })

  assert.equal(answer, '画像には青い鳥がいます。')
  assert.equal(calls[0][0], 'pty_send')
  assert.equal(calls[0][1].session_id, 'bot-a')
  assert.equal(calls[0][1].text, 'この画像を見て')
  assert.equal(calls[0][1].force, undefined)
  assert.equal(imagePaths.length, 2)
  assert.match(imagePaths[0], /\.png$/u)
  assert.match(imagePaths[1], /\.jpg$/u)
  assert.deepEqual(calls.at(-1), ['pty_read', { session_id: 'bot-a', agent_transcript: true }])
  for (const path of imagePaths) await assert.rejects(access(path), /ENOENT/u)
})

test('処理中のBotへの連絡はBellTeamで待たずAitermの送信口へ渡す', async () => {
  const calls = []
  let finish
  const waiting = new Promise(resolve => { finish = resolve })
  const client = {
    async call(name, args) {
      calls.push([name, args])
      if (name === 'pty_send') return { structuredContent: calls.filter(([tool]) => tool === 'pty_send').length === 1
        ? { mode: 'agent_dispatch', event_cursor: 1, wait_process: { executable: '/node', args: ['wait'] } }
        : { mode: 'agent_steer', event_cursor: null, wait_process: null } }
      if (name === 'pty_read') return { structuredContent: { schema: 'aiterm.pty-read-result.v1', mode: 'agent_transcript', text: '了解' } }
      throw new Error(`unexpected ${name}`)
    },
  }
  const transport = new AitermTransport({ client, handoffContext: noMemory, waitProcess: async () => waiting })
  const bot = { id: 'bot-b', session: 'bot-b', harness: 'claude', project: '/bots/bot-b' }
  const first = transport.turn(bot, '最初の依頼', { queue: { context: 'direct' } })
  assert.deepEqual(await first.accepted, { delivery: 'running' })
  const statuses = []
  const turnEnds = []
  const second = await transport.notify(bot, '追加の依頼', {
    queue: { context: 'direct', message: '追加の依頼' },
    onStatus: status => statuses.push(status),
    onTurnEnd: window => turnEnds.push(window),
  })
  assert.deepEqual(second, { delivery: 'steered' })
  assert.deepEqual(calls.filter(([name]) => name === 'pty_send').map(([, args]) => args.text), ['最初の依頼', '追加の依頼'].map(text => text))
  assert.deepEqual(transport.queueItems({ botId: bot.id }).map(item => item.status), ['running', 'running'])
  finish({ outcome: 'done' })
  assert.equal(await first, '了解')
  await transport.idle(bot.id)
  assert.deepEqual(statuses, ['running', 'delivered'])
  // 差し込みは元のターンの一部なので、ターンの終わりとして扱わない。
  assert.deepEqual(turnEnds, [])
  assert.deepEqual(transport.queueItems({ botId: bot.id }), [])
})

test('新しく始まった通知のターンが終わると、その時間の幅をonTurnEndへ渡す', async () => {
  let clock = 0
  const transport = new AitermTransport({
    client: { async call(name) {
      if (name === 'pty_send') return { structuredContent: { mode: 'agent_dispatch', event_cursor: 1, wait_process: { executable: '/node', args: ['wait'] } } }
      if (name === 'pty_read') return { structuredContent: { schema: 'aiterm.pty-read-result.v1', mode: 'agent_transcript', text: '返したよ' } }
      throw new Error(`unexpected ${name}`)
    } },
    handoffContext: noMemory, waitProcess: async () => ({ outcome: 'done' }),
    now: () => `2026-10-01T00:00:0${clock++}.000Z`,
  })
  const bot = { id: 'bot-b', session: 'bot-b', harness: 'claude', project: '/bots/bot-b' }
  const order = []
  await transport.notify(bot, '依頼', {
    onAnswer: text => order.push(['answer', text]),
    onStatus: status => order.push(['status', status]),
    onTurnEnd: window => order.push(['end', window]),
  })
  await transport.idle(bot.id)
  assert.deepEqual(order, [
    ['status', 'running'], ['answer', '返したよ'], ['status', 'delivered'],
    // この時計は読むたびに1秒進む。job作成と受付（admittedAt）で2回読んだ後が終わりの時刻。
    ['end', { startedAt: '2026-10-01T00:00:00.000Z', endedAt: '2026-10-01T00:00:02.000Z' }],
  ])
})

test('ユーザー追加指示もpty_send一回でAitermへ渡し、差し込みなら別回答を作らない', async () => {
  const calls = []
  let finish
  const waiting = new Promise(resolve => { finish = resolve })
  const transport = new AitermTransport({
    client: { async call(name, args) {
      calls.push([name, args])
      if (name === 'pty_send') return { structuredContent: calls.filter(([tool]) => tool === 'pty_send').length === 1
        ? { mode: 'agent_dispatch', event_cursor: 1, wait_process: { executable: '/node', args: ['wait'] } }
        : { mode: 'agent_steer', event_cursor: null, wait_process: null } }
      if (name === 'pty_read') return { structuredContent: { schema: 'aiterm.pty-read-result.v1', mode: 'agent_transcript', text: 'まとめて回答' } }
      throw new Error(`unexpected ${name}`)
    } },
    handoffContext: noMemory, waitProcess: async () => waiting,
  })
  const bot = { id: 'bot-b', session: 'bot-b', harness: 'claude', project: '/bots/bot-b' }
  const first = transport.turn(bot, '最初', { queue: { context: 'direct' } })
  await first.accepted
  const followup = transport.turn(bot, '追加', { queue: { context: 'direct' } })
  assert.deepEqual(await followup.accepted, { delivery: 'steered' })
  assert.deepEqual(calls.filter(([name]) => name === 'pty_send').map(([, args]) => args.text), ['最初', '追加'].map(text => text))
  finish({ outcome: 'done' })
  assert.equal(await first, 'まとめて回答')
  assert.deepEqual(await followup, { delivery: 'steered' })
})

test('何人ものBotの席が動いているかは、pty_listを1回だけ呼んで調べる', async () => {
  const calls = []
  const transport = new AitermTransport({
    client: { async call(name) {
      calls.push(name)
      return { content: [{ type: 'text', text: 'bot-a\tclaude\nbot-c\tnode' }] }
    } },
    handoffContext: noMemory,
  })
  const bots = ['bot-a', 'bot-b', 'bot-c'].map(id => ({ id, session: id, harness: 'claude', project: `/bots/${id}` }))
  assert.deepEqual([...await transport.runningBots(bots)], ['bot-a', 'bot-c'])
  assert.deepEqual(calls, ['pty_list'])
  assert.equal(await transport.isRunning(bots[1]), false)
  assert.equal(await transport.isRunning(bots[2]), true)
})

test('Aitermの送信失敗は待機に戻さずfailedとして返す', async () => {
  const calls = []
  const transport = new AitermTransport({
    client: { async call(name) {
      calls.push(name)
      // delivery-details.md: a live seat with a running turn keeps the refusal; nothing is closed or relaunched.
      if (name === 'pty_observe') return { structuredContent: { schema: 'aiterm.pty-observe-result.v1', session_id: 'bot-b', exists: true, state: 'busy', launch_id: 'a'.repeat(32) } }
      throw new Error('STEER_NOT_QUEUED')
    } },
    handoffContext: noMemory,
  })
  const bot = { id: 'bot-b', session: 'bot-b', harness: 'claude', project: '/bots/bot-b' }
  const statuses = []
  const completion = transport.turn(bot, '追加指示', { onStatus: status => statuses.push(status) })
  await assert.rejects(completion.accepted, /STEER_NOT_QUEUED/u)
  await assert.rejects(completion, /STEER_NOT_QUEUED/u)
  assert.deepEqual(statuses, ['failed'])
  assert.deepEqual(calls, ['pty_send', 'pty_observe'])
  // configuration-delivery.md: only the bounded failed row stays (never shown as processing).
  assert.deepEqual(transport.queueItems({ botId: bot.id }).map(row => [row.status, row.message]), [['failed', '追加指示']])
})

test('Aitermが新規ターンを返したらBellTeamは前の完了を待たず受け付ける', async () => {
  const calls = []
  const finishes = []
  const transport = new AitermTransport({
    client: { async call(name, args) {
      calls.push([name, args])
      if (name === 'pty_send') return { structuredContent: {
        mode: 'agent_dispatch', event_cursor: calls.filter(([tool]) => tool === 'pty_send').length,
        wait_process: { executable: '/node', args: [String(calls.filter(([tool]) => tool === 'pty_send').length)] },
      } }
      throw new Error(`unexpected ${name}`)
    } },
    handoffContext: noMemory,
    waitProcess: ({ args }) => new Promise(resolve => { finishes[Number(args[0])] = resolve }),
  })
  const bot = { id: 'bot-b', session: 'bot-b', harness: 'grok', project: '/bots/bot-b' }
  const first = await transport.notify(bot, '一件目')
  const second = await transport.notify(bot, '二件目')
  assert.deepEqual(first, { delivery: 'running' })
  assert.deepEqual(second, { delivery: 'running' })
  assert.equal(calls.filter(([name]) => name === 'pty_send').length, 2)
  assert.deepEqual(transport.queueItems({ botId: bot.id }).map(item => item.status), ['running', 'running'])
  assert.equal(finishes.length, 2, 'the second delivery starts its wait only after the first wait ends (one wait per seat)')
  finishes[1]({ outcome: 'done' })
  await new Promise(resolve => setImmediate(resolve))
  finishes[2]({ outcome: 'done' })
  await transport.idle(bot.id)
})

test('完了したターンと別の回答を会話へ混ぜない', async () => {
  const transport = new AitermTransport({
    client: { async call(name) {
      if (name === 'pty_send') return { structuredContent: {
        mode: 'agent_dispatch', event_cursor: 1, wait_process: { executable: '/node', args: ['wait'] },
      } }
      if (name === 'pty_read') return { structuredContent: {
        schema: 'aiterm.pty-read-result.v1', mode: 'agent_transcript', turn_id: '別のターン', text: '別の回答',
      } }
      throw new Error(`unexpected ${name}`)
    } },
    handoffContext: noMemory,
    waitProcess: async () => ({ outcome: 'done', turn_id: '対象のターン' }),
  })
  const bot = { id: 'bot-a', session: 'bot-a', harness: 'grok', project: '/bots/bot-a' }
  await assert.rejects(transport.turn(bot, '確認'), /AITERM_TRANSCRIPT_TURN_MISMATCH/u)
})

test('BellTeam外で実行中のターンへ差し込んだ画像は次のターンまで保持する', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-image-steer-'))
  let imagePath
  let sends = 0
  const transport = new AitermTransport({
    tempRoot: root,
    client: { async call(name, args) {
      if (name === 'pty_send') {
        sends++
        if (sends === 1) {
          imagePath = args.image[0]
          return { structuredContent: { mode: 'agent_steer' } }
        }
        return { structuredContent: {
          mode: 'agent_dispatch', event_cursor: 2, wait_process: { executable: '/node', args: ['wait'] },
        } }
      }
      throw new Error(`unexpected ${name}`)
    } },
    handoffContext: noMemory,
    waitProcess: async () => ({ outcome: 'done' }),
  })
  const bot = { id: 'bot-a', session: 'bot-a', harness: 'grok', project: '/bots/bot-a' }
  assert.deepEqual(await transport.notify(bot, '画像を見て', { images: [{ mime: 'image/png', data: 'iVBORw0KGgo=' }] }), { delivery: 'steered' })
  await transport.idle(bot.id)
  await access(imagePath)
  assert.deepEqual(await transport.notify(bot, '次の依頼'), { delivery: 'running' })
  await transport.idle(bot.id)
  await assert.rejects(access(imagePath), /ENOENT/u)
})

test('Botセッションを閉じて新しいセッションIDで起動し直す', async () => {
  const calls = []
  const project = await mkdtemp(join(tmpdir(), 'bellteam-restart-'))
  const client = {
    async call(name, args) {
      calls.push([name, args])
      if (name === 'pty_close') return {}
      if (name === 'agent_launch') return { structuredContent: { session_id: 'grok-new' } }
      throw new Error(`unexpected ${name}`)
    },
  }
  const transport = new AitermTransport({ client, handoffContext: noMemory })
  const bot = { id: 'bot-a', session: 'bot-a', harness: 'grok', project }

  assert.deepEqual(await transport.restart(bot), { botId: 'bot-a', session: 'grok-new' })
  assert.deepEqual(calls, [
    ['pty_close', { session_id: 'bot-a' }],
    ['agent_launch', { harness: 'grok-cli', cwd: project, session_name: 'bot-a', trust_project: true, fast: false }],
  ])
})

test('処理中のBotは日次再起動を受け付けない', async () => {
  const calls = []
  let finish
  const transport = new AitermTransport({
    client: { async call(name, args) {
      calls.push([name, args])
      if (name === 'pty_send') return { structuredContent: {
        mode: 'agent_dispatch', event_cursor: 1,
        wait_process: { executable: '/node', args: ['wait'] },
      } }
      if (name === 'pty_read') return { structuredContent: {
        schema: 'aiterm.pty-read-result.v1', mode: 'agent_transcript', text: '了解',
      } }
      throw new Error(`unexpected ${name}`)
    } },
    handoffContext: noMemory,
    waitProcess: () => new Promise(resolve => { finish = resolve }),
  })
  const bot = { id: 'bot-a', session: 'bot-a', harness: 'grok', project: '/bots/bot-a' }
  const turn = transport.turn(bot, '処理中')
  await turn.accepted

  assert.deepEqual(await transport.restartIfIdle(bot), { restarted: false, reason: 'busy' })
  assert.deepEqual(calls.map(([name]) => name), ['pty_send'])

  finish({ outcome: 'done' })
  await transport.idle(bot.id)
})

test('Bot削除前にAitermセッションを閉じる', async () => {
  const calls = []
  const transport = new AitermTransport({ client: { async call(name, args) { calls.push([name, args]); return {} } }, handoffContext: noMemory })
  const bot = { id: 'bot-a', session: 'bot-a' }

  await transport.stop(bot)

  assert.deepEqual(calls, [['pty_close', { session_id: 'bot-a' }]])
})

test('member DELETE closes every seat of the member on every terminal; a failed close does not stop it (Trony 2026-11-11)', async t => {
  const { writeFile, rm } = await import('node:fs/promises')
  const dir = await mkdtemp(join(tmpdir(), 'bellteam-delete-seats-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const runtimeLaunchesPath = join(dir, 'launches.json')
  // The 1st seat an account move left on a terminal, the current 2nd seat, and another member's seat.
  await writeFile(runtimeLaunchesPath, JSON.stringify({ launches: {
    'bot-a': { botId: 'bot-a', target: 't\n/p' }, 'bot-a-2nd-x1': { botId: 'bot-a', target: 't\n/p' }, 'bot-b': { botId: 'bot-b' } } }))
  const calls = []
  const transport = new AitermTransport({ runtimeLaunchesPath, handoffContext: noMemory, client: { async call(name, args) {
    calls.push([name, args])
    if (name === 'pty_list') return { structuredContent: { sessions: [{ session_id: 'bot-a-1st-old' }, { session_id: 'bot-ab' }, { session_id: 'bot-b' }] } }
    if (name === 'pty_close' && args.session_id === 'bot-a') throw Object.assign(new Error('gone'), { code: 'AGENT_SESSION_REQUIRED' })
    return {}
  } } })
  const bot = { id: 'bot-a', session: 'bot-a-2nd-x1' }
  await transport.stop(bot, undefined, { allSessions: true })
  assert.deepEqual(calls.filter(([name]) => name === 'pty_close').map(([, args]) => args.session_id), ['bot-a-2nd-x1', 'bot-a', 'bot-a-1st-old'])
  // Without the option (restart, configuration stop) only the current session closes.
  calls.length = 0
  await transport.stop(bot)
  assert.deepEqual(calls, [['pty_close', { session_id: 'bot-a-2nd-x1' }]])
})

test('seatRulesChanged (rules-relaunch.md): only a recorded revision that differs counts; no record, no rules or a failed read is unchanged', async t => {
  const { writeFile, rm } = await import('node:fs/promises')
  const dir = await mkdtemp(join(tmpdir(), 'bellteam-rules-changed-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const runtimeLaunchesPath = join(dir, 'launches.json')
  await writeFile(runtimeLaunchesPath, JSON.stringify({ launches: { 'bot-a': { rules: 'a'.repeat(16) }, 'bot-b': {}, 'bot-c': { rules: 'a'.repeat(16) } } }))
  let current = 'b'.repeat(16)
  const make = rulesRevision => new AitermTransport({ runtimeLaunchesPath, handoffContext: noMemory, rulesRevision, client: { async call() { return {} } } })
  const transport = make(async () => current)
  assert.equal(await transport.seatRulesChanged({ id: 'bot-a', session: 'bot-a' }), true)
  current = 'a'.repeat(16)
  assert.equal(await transport.seatRulesChanged({ id: 'bot-a', session: 'bot-a' }), false)
  assert.equal(await transport.seatRulesChanged({ id: 'bot-b', session: 'bot-b' }), false)
  assert.equal(await transport.seatRulesChanged({ id: 'bot-none', session: 'bot-none' }), false)
  assert.equal(await make(async () => { throw new Error('members down') }).seatRulesChanged({ id: 'bot-c', session: 'bot-c' }), false)
  assert.equal(await make(async () => undefined).seatRulesChanged({ id: 'bot-c', session: 'bot-c' }), false)
  assert.equal(await make(null).seatRulesChanged({ id: 'bot-c', session: 'bot-c' }), false)
})

test('画面整形は起動コマンドの塊を落とし、空行をまとめ、末尾だけ返す', () => {
  const raw = [
    "bell@abc:/app$ cd '/srv/bellteam/bots/bot-a' && GROK_AUTH_PATH='x' '/usr/local/bin/grok' --rules '<aiterm_subagent_context>",
    '> role=subagent',
    "> </aiterm_subagent_context>'",
    '   ',
    '',
    '',
    '  ❯ 「オーナー」からあなたへ次のメッセージが届いています。   ',
    '',
    '',
    '  ⠦ Waiting for response… 4.1s',
    '',
    '',
  ].join('\n')
  assert.equal(cleanScreen(raw), '  ❯ 「オーナー」からあなたへ次のメッセージが届いています。\n\n  ⠦ Waiting for response… 4.1s')
  assert.equal(cleanScreen('a\nb\nc\nd', 2), 'c\nd')
})

test('ターンがAPIエラーで打ち切られた時は本文付きのAITERM_TURN_ERRORで失敗にする', async () => {
  const client = {
    async call(name) {
      if (name === 'pty_send') return {
        structuredContent: {
          mode: 'agent_dispatch', session_id: 'bot-a', event_cursor: 3,
          wait_process: { executable: '/node', args: ['aiterm-wait', '--session', 'bot-a', '--cursor', '3'] },
        },
      }
      throw new Error(`unexpected ${name}`)
    },
  }
  const transport = new AitermTransport({
    client,
    handoffContext: noMemory,
    tempRoot: await mkdtemp(join(tmpdir(), 'bellteam-aiterm-')),
    waitProcess: async () => ({ outcome: 'error', error: 'API Error: 529 Overloaded. This is a server-side issue' }),
  })
  const bot = { id: 'bot-a', session: 'bot-a', harness: 'claude', project: await mkdtemp(join(tmpdir(), 'bellteam-bot-')) }

  await assert.rejects(transport.turn(bot, '確認して'), /^Error: AITERM_TURN_ERROR: API Error: 529 Overloaded/u)
})

function interimClient({ observe, calls = [] }) {
  return {
    async call(name, args, options) {
      calls.push([name, args, options])
      if (name === 'pty_send') return {
        structuredContent: {
          mode: 'agent_dispatch', session_id: 'bot-a', event_cursor: 40,
          wait_process: { executable: '/node', args: ['aiterm-wait', '--session', 'bot-a', '--cursor', '40'] },
        },
      }
      if (name === 'pty_observe') return { structuredContent: { state: 'busy' }, ...observe(options.meta['aiterm/interim_after']) }
      if (name === 'pty_read') return {
        structuredContent: { schema: 'aiterm.pty-read-result.v1', mode: 'agent_transcript', text: '直したよ', session_id: 'bot-a' },
      }
      throw new Error(`unexpected ${name}`)
    },
  }
}

function interimWords(eventCursor, words) {
  return { _meta: { 'aiterm/interim_words': {
    schema: 'aiterm.interim-words.v1', session_id: 'bot-a', event_cursor: eventCursor, last_seq: words.at(-1)?.seq ?? 0, words,
  } } }
}

test('実行中のターンの合間の言葉をBellTeam指定のpty_observeで順番に受け取り、完了後にもう一度読む', async () => {
  const calls = []
  const written = [
    { seq: 1, text: 'ちょっと見てくるね', kind: 'interim', at: '2026-09-28T01:00:01.000Z', turn_id: null },
    { seq: 2, text: 'あ、ここ壊れてた', kind: 'interim', at: null, turn_id: null },
  ]
  let visible = 0
  const client = interimClient({ calls, observe: after => interimWords(40, written.slice(0, visible).filter(word => word.seq > after)) })
  const transport = new AitermTransport({
    client, handoffContext: noMemory, interimInterval: 5,
    tempRoot: await mkdtemp(join(tmpdir(), 'bellteam-aiterm-')),
    waitProcess: async () => {
      visible = 1
      await new Promise(resolve => setTimeout(resolve, 40))
      visible = 2
      return { outcome: 'done' }
    },
  })
  const bot = { id: 'bot-a', session: 'bot-a', harness: 'claude', project: await mkdtemp(join(tmpdir(), 'bellteam-bot-')) }
  const received = []

  const answer = await transport.turn(bot, '見てくれる？', { onInterim: async words => received.push(...words) })

  assert.equal(answer, '直したよ')
  assert.deepEqual(received, [
    { text: 'ちょっと見てくるね', kind: 'interim', at: '2026-09-28T01:00:01.000Z' },
    { text: 'あ、ここ壊れてた', kind: 'interim' },
  ])
  const observes = calls.filter(([name]) => name === 'pty_observe')
  assert.deepEqual(observes[0].slice(1), [{ session_id: 'bot-a' }, { meta: { 'aiterm/caller': 'BellTeam', 'aiterm/interim_after': 0 } }])
  assert.equal(observes.at(-1)[2].meta['aiterm/interim_after'], 1)
  assert.equal(calls.at(-1)[0], 'pty_read')
})

test('別のターンの言葉と、合間の言葉を返さない版のAitermは受け取らずにターンを終える', async () => {
  for (const observe of [() => interimWords(39, [{ seq: 1, text: '前のターン', kind: 'interim', at: null }]), () => ({})]) {
    const transport = new AitermTransport({
      client: interimClient({ observe }), handoffContext: noMemory, interimInterval: 5,
      tempRoot: await mkdtemp(join(tmpdir(), 'bellteam-aiterm-')),
      waitProcess: async () => { await new Promise(resolve => setTimeout(resolve, 20)); return { outcome: 'done' } },
    })
    const bot = { id: 'bot-a', session: 'bot-a', harness: 'grok', project: await mkdtemp(join(tmpdir(), 'bellteam-bot-')) }
    const received = []
    assert.equal(await transport.turn(bot, '確認して', { onInterim: async words => received.push(...words) }), '直したよ')
    assert.deepEqual(received, [])
  }
})

test('利用上限で止まったターンは、Aitermの上限の知らせを理由に残して合間の言葉として出す', async () => {
  const cases = [
    [{ outcome: 'rate_limited', rate_limit: "You've hit your limit · resets 3pm (UTC)" }, "AITERM_TURN_RATE_LIMITED: You've hit your limit · resets 3pm (UTC)", "You've hit your limit · resets 3pm (UTC)"],
    [{ outcome: 'rate_limited', rate_limit: null }, 'AITERM_TURN_RATE_LIMITED', '利用上限に達したため、このターンはここで止まりました。'],
  ]
  for (const [result, reason, words] of cases) {
    const transport = new AitermTransport({
      client: interimClient({ observe: () => interimWords(40, []) }), handoffContext: noMemory, interimInterval: 5,
      tempRoot: await mkdtemp(join(tmpdir(), 'bellteam-aiterm-')),
      waitProcess: async () => result,
    })
    const bot = { id: 'bot-a', session: 'bot-a', harness: 'claude', project: await mkdtemp(join(tmpdir(), 'bellteam-bot-')) }
    const received = []
    await assert.rejects(transport.turn(bot, '確認して', { onInterim: async words => received.push(...words) }), error => error.message === reason)
    assert.deepEqual(received, [{ text: words, kind: 'error' }])
  }
})

test('通知で始まったターンは最後の回答をonAnswerへ渡し、読めない時も配送は完了にする', async () => {
  for (const [read, expected] of [[async () => ({
    structuredContent: { schema: 'aiterm.pty-read-result.v1', mode: 'agent_transcript', text: '3か所を返したよ', session_id: 'bot-a' },
  }), ['3か所を返したよ']], [async () => { throw new Error('read failed') }, []], [async () => ({
    structuredContent: { schema: 'aiterm.pty-read-result.v1', mode: 'agent_transcript', text: '  ', session_id: 'bot-a' },
  }), []]]) {
    const base = interimClient({ observe: () => interimWords(40, []) })
    const client = { async call(name, args, options) { return name === 'pty_read' ? read() : base.call(name, args, options) } }
    const transport = new AitermTransport({
      client, handoffContext: noMemory, interimInterval: 5,
      tempRoot: await mkdtemp(join(tmpdir(), 'bellteam-aiterm-')),
      waitProcess: async () => ({ outcome: 'done' }),
    })
    const bot = { id: 'bot-a', session: 'bot-a', harness: 'claude', project: await mkdtemp(join(tmpdir(), 'bellteam-bot-')) }
    const answers = []
    const statuses = []
    let finished
    const done = new Promise(resolve => { finished = resolve })
    await transport.notify(bot, '見てくれる？', {
      onAnswer: async text => answers.push(text),
      onStatus: async status => { statuses.push(status); if (status !== 'running') finished() },
    })
    await done
    assert.deepEqual(answers, expected)
    assert.deepEqual(statuses, ['running', 'delivered'])
  }
})

test('合間の言葉を求めない配送ではpty_observeを呼ばない', async () => {
  const calls = []
  const transport = new AitermTransport({
    client: interimClient({ calls, observe: () => ({}) }), handoffContext: noMemory, interimInterval: 5,
    tempRoot: await mkdtemp(join(tmpdir(), 'bellteam-aiterm-')),
    waitProcess: async () => { await new Promise(resolve => setTimeout(resolve, 20)); return { outcome: 'done' } },
  })
  const bot = { id: 'bot-a', session: 'bot-a', harness: 'grok', project: await mkdtemp(join(tmpdir(), 'bellteam-bot-')) }
  await transport.turn(bot, '確認して')
  assert.equal(calls.some(([name]) => name === 'pty_observe'), false)
})

test('エラーで終わったターンは、Claudeのエラーの知らせを合間の言葉として出し、無いハーネスではAitermの理由を出す', async () => {
  const cases = [
    [[{ seq: 1, text: 'API Error: 529 Overloaded', kind: 'error', at: null }], [{ text: 'API Error: 529 Overloaded', kind: 'error' }]],
    [[], [{ text: 'turn_ended outcome=error', kind: 'error' }]],
  ]
  for (const [written, expected] of cases) {
    const transport = new AitermTransport({
      client: interimClient({ observe: after => interimWords(40, written.filter(word => word.seq > after)) }),
      handoffContext: noMemory, interimInterval: 5,
      tempRoot: await mkdtemp(join(tmpdir(), 'bellteam-aiterm-')),
      waitProcess: async () => ({ outcome: 'error', error: 'turn_ended outcome=error' }),
    })
    const bot = { id: 'bot-a', session: 'bot-a', harness: 'claude', project: await mkdtemp(join(tmpdir(), 'bellteam-bot-')) }
    const received = []
    await assert.rejects(transport.turn(bot, '確認して', { onInterim: async words => received.push(...words) }), /AITERM_TURN_ERROR/u)
    assert.deepEqual(received, expected)
  }
})

// Aiterm 0.60.0（ADR 0122）がBellTeamの印の付いた差し込みへ返す形。
function steerReceipt({ cursor = 40, steerId = '0123456789abcdef' } = {}) {
  return {
    structuredContent: {
      schema: 'aiterm.pty-send-result.v1', mode: 'agent_steer', session_id: 'bot-a', event_cursor: cursor,
      wait_process: { executable: '/node', args: ['aiterm-wait', '--session', 'bot-a', '--cursor', String(cursor), '--input-ref', steerId] },
    },
    _meta: { 'aiterm/steer': { schema: 'aiterm.steer-ref.v1', input_ref: steerId, interim_from: `v1:${cursor}:b:900` } },
  }
}

test('BellTeamが始めていないターンへの差し込みは、その文を取ったターンの終わりまで処理中に出し、合間の言葉を出す', async () => {
  const calls = []
  const waits = []
  let finish
  const waiting = new Promise(resolve => { finish = resolve })
  const written = [{ seq: 1, text: '見てくるね', kind: 'interim', at: null, turn_id: null }]
  const transport = new AitermTransport({
    client: { async call(name, args, options) {
      calls.push([name, args, options])
      if (name === 'pty_send') return steerReceipt()
      if (name === 'pty_observe')
        return { structuredContent: { state: 'busy' }, ...interimWords(40, written.filter(word => word.seq > options.meta['aiterm/interim_after'])) }
      throw new Error(`unexpected ${name}`)
    } },
    handoffContext: noMemory, interimInterval: 5,
    waitProcess: async process => { waits.push(process); return waiting },
  })
  const bot = { id: 'bot-a', session: 'bot-a', harness: 'codex', project: '/bots/bot-a' }
  const statuses = [], words = [], answers = [], turnEnds = []
  const accepted = await transport.notify(bot, '追加の依頼', {
    onStatus: status => statuses.push(status), onInterim: batch => words.push(...batch),
    onAnswer: text => answers.push(text), onTurnEnd: window => turnEnds.push(window),
  })
  assert.deepEqual(accepted, { delivery: 'steered' })
  assert.deepEqual(statuses, ['running'])
  assert.deepEqual(transport.queueItems({ botId: bot.id }).map(item => item.status), ['running'])
  finish({ outcome: 'done', turn_id: 'turn-x', steer: { placement: 'same_turn', taken_at: null } })
  await transport.idle(bot.id)
  assert.deepEqual(statuses, ['running', 'delivered'])
  assert.deepEqual(words, [{ text: '見てくるね', kind: 'interim' }])
  // そのターンの回答は、ターンを始めた側が出す。差し込みの側では読まない。
  assert.deepEqual(answers, [])
  assert.deepEqual(turnEnds, [])
  assert.equal(calls.some(([name]) => name === 'pty_read'), false)
  const { admissionCheck: finalCheck, ...sendOptions } = calls.find(([name]) => name === 'pty_send')[2]
  assert.equal(typeof finalCheck, 'function')
  assert.deepEqual(sendOptions, { meta: { 'aiterm/caller': 'BellTeam' } })
  assert.deepEqual(calls.find(([name]) => name === 'pty_observe')[2],
    { meta: { 'aiterm/caller': 'BellTeam', 'aiterm/interim_after': 0, 'aiterm/interim_from': 'v1:40:b:900' } })
  assert.deepEqual(waits[0].args.slice(-2), ['--input-ref', '0123456789abcdef'])
  assert.deepEqual(transport.queueItems({ botId: bot.id }), [])
})

test('前のターンが終わった後で新しいターンになった差し込みは、そのターンの回答を読む', async () => {
  const reads = []
  const transport = new AitermTransport({
    client: { async call(name, args) {
      if (name === 'pty_send') return steerReceipt()
      if (name === 'pty_read') {
        reads.push(args)
        return { structuredContent: { schema: 'aiterm.pty-read-result.v1', mode: 'agent_transcript', text: '答えたよ', turn_id: 'turn-y' } }
      }
      throw new Error(`unexpected ${name}`)
    } },
    handoffContext: noMemory, now: () => '2026-10-13T12:00:00.000Z',
    waitProcess: async () => ({ outcome: 'done', turn_id: 'turn-y', steer: { placement: 'next_turn', taken_at: '2026-10-13T12:00:01.000Z' } }),
  })
  const bot = { id: 'bot-a', session: 'bot-a', harness: 'codex', project: '/bots/bot-a' }
  const user = transport.turn(bot, '頼む')
  assert.deepEqual(await user.accepted, { delivery: 'steered' })
  assert.equal(await user, '答えたよ')
  const order = []
  await transport.notify(bot, '連絡', {
    onStatus: status => order.push(['status', status]), onAnswer: text => order.push(['answer', text]),
    onTurnEnd: window => order.push(['end', window]),
  })
  await transport.idle(bot.id)
  assert.deepEqual(order, [
    ['status', 'running'], ['answer', '答えたよ'], ['status', 'delivered'],
    ['end', { startedAt: '2026-10-13T12:00:00.000Z', endedAt: '2026-10-13T12:00:00.000Z' }],
  ])
  assert.deepEqual(reads, [{ session_id: 'bot-a', agent_transcript: true }, { session_id: 'bot-a', agent_transcript: true }])
})

test('追っているターンへの差し込みは、合間の言葉も回答も重ねず、元の配送の終わりを待って配達済みにする', async () => {
  const calls = []
  let finishTurn, finishSteer
  const turnDone = new Promise(resolve => { finishTurn = resolve })
  const steerDone = new Promise(resolve => { finishSteer = resolve })
  const transport = new AitermTransport({
    client: { async call(name, args, options) {
      calls.push([name, args, options])
      if (name === 'pty_send') return calls.filter(([tool]) => tool === 'pty_send').length === 1
        ? { structuredContent: { mode: 'agent_dispatch', event_cursor: 1, wait_process: { executable: '/node', args: ['wait'] } } }
        : steerReceipt()
      if (name === 'pty_read') return { structuredContent: { schema: 'aiterm.pty-read-result.v1', mode: 'agent_transcript', text: 'まとめて回答' } }
      throw new Error(`unexpected ${name}`)
    } },
    handoffContext: noMemory, interimInterval: 5,
    waitProcess: async process => process.args.includes('--input-ref') ? steerDone : turnDone,
  })
  const bot = { id: 'bot-a', session: 'bot-a', harness: 'codex', project: '/bots/bot-a' }
  const first = transport.turn(bot, '最初')
  await first.accepted
  const statuses = []
  const second = transport.turn(bot, '追加', { onStatus: status => statuses.push(status), onInterim: () => { throw new Error('合間の言葉は元の配送が出す') } })
  assert.deepEqual(await second.accepted, { delivery: 'steered' })
  finishSteer({ outcome: 'done', turn_id: 'turn-x', steer: { placement: 'same_turn', taken_at: null } })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(statuses, ['running'])
  finishTurn({ outcome: 'done' })
  assert.equal(await first, 'まとめて回答')
  assert.deepEqual(await second, { delivery: 'steered' })
  assert.deepEqual(statuses, ['running', 'delivered'])
  assert.equal(calls.some(([name]) => name === 'pty_observe'), false)
  assert.equal(calls.filter(([name]) => name === 'pty_read').length, 1)
})

test('会話の記録に入らなかった差し込みは、failedにする', async () => {
  const transport = new AitermTransport({
    client: { async call(name) {
      if (name === 'pty_send') return steerReceipt()
      throw new Error(`unexpected ${name}`)
    } },
    handoffContext: noMemory, waitProcess: async () => ({ outcome: 'not_taken' }),
  })
  const bot = { id: 'bot-a', session: 'bot-a', harness: 'claude', project: '/bots/bot-a' }
  const statuses = []
  const completion = transport.turn(bot, '届いて', { onStatus: status => statuses.push(status) })
  assert.deepEqual(await completion.accepted, { delivery: 'steered' })
  await assert.rejects(completion, /AITERM_TURN_NOT_TAKEN/u)
  assert.deepEqual(statuses, ['running', 'failed'])
})

test('終わりまで追った差し込みの画像は、そのターンが終わったら消す', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-image-follow-'))
  let imagePath
  const transport = new AitermTransport({
    tempRoot: root,
    client: { async call(name, args) {
      if (name === 'pty_send') { imagePath = args.image[0]; return steerReceipt() }
      throw new Error(`unexpected ${name}`)
    } },
    handoffContext: noMemory,
    waitProcess: async () => ({ outcome: 'done', steer: { placement: 'same_turn', taken_at: null } }),
  })
  const bot = { id: 'bot-a', session: 'bot-a', harness: 'grok', project: '/bots/bot-a' }
  assert.deepEqual(await transport.notify(bot, '画像を見て', { images: [{ mime: 'image/png', data: 'iVBORw0KGgo=' }] }), { delivery: 'steered' })
  await transport.idle(bot.id)
  await assert.rejects(access(imagePath), /ENOENT/u)
})

// Aiterm 0.60.0（ADR 0122）がBellTeamの印の付いたpty_listへ返す形。
function seatTurns(turn) {
  return {
    content: [{ type: 'text', text: 'bot-a\t(agent)' }],
    _meta: { 'aiterm/seat_turns': { schema: 'aiterm.seat-turns.v1', seats: turn === undefined ? [] : [{ session_id: 'bot-a', launch_id: 'launch-a', harness: 'codex-cli', turn }] } },
  }
}

function runningTurn(turnId, cursor = 900) {
  return {
    state: 'running', turn_id: turnId, started_at: '2026-10-13T12:45:27.000Z', event_cursor: cursor, interim_from: `v1:${cursor}:b:${cursor}`,
    wait_process: { executable: '/node', args: ['aiterm-wait', '--session', 'bot-a', '--cursor', String(cursor)] },
  }
}

test('BellTeamが始めていないターンを見つけたら、終わるまで処理中に出し、そのターンの合間の言葉だけを出す', async t => {
  const calls = []
  let finish
  const waiting = new Promise(resolve => { finish = resolve })
  // A failed assertion must not leave the watched turn polling forever (the whole file then never exits).
  t.after(() => finish({ outcome: 'done', turn_id: 'turn-x' }))
  const written = [
    { seq: 1, text: '子の結果を見るね', kind: 'interim', at: '2026-10-13T12:45:30.000Z', turn_id: 'turn-x' },
    { seq: 2, text: '次のターンの言葉', kind: 'interim', at: null, turn_id: 'turn-y' },
    { seq: 3, text: 'まとめるよ', kind: 'interim', at: null, turn_id: null },
  ]
  const transport = new AitermTransport({
    client: { async call(name, args, options) {
      calls.push([name, args, options])
      if (name === 'pty_list') return seatTurns(runningTurn('turn-x'))
      if (name === 'pty_observe')
        return { structuredContent: { state: 'busy' }, ...interimWords(900, written.filter(word => word.seq > options.meta['aiterm/interim_after'])) }
      throw new Error(`unexpected ${name}`)
    } },
    handoffContext: noMemory, interimInterval: 5, activeId: () => 'job-1', waitProcess: async () => waiting,
  })
  const bot = { id: 'bot-a', session: 'bot-a', name: 'リリーバイス', harness: 'codex', project: '/bots/bot-a' }
  const said = []
  const options = { onInterim: (botId, groupId, words) => said.push([botId, groupId, words]), groupId: () => 'g-1' }
  assert.equal(await transport.watchSeatTurns([bot], options), true)
  // a41 (current-work.md): the exclusion list rides every seat read; none configured = an empty list with its digest. a532b2 stage 3: the same call asks for the generic turn / own_work (shadow).
  assert.deepEqual([calls[0][0], calls[0][1], calls[0][2].meta['aiterm/caller'], calls[0][2].meta['aiterm/own_work_exclusions'].entries], ['pty_list', { include: ['turn', 'own_work'] }, 'BellTeam', []])
  const item = {
    id: 'job-1', botId: 'bot-a', botName: 'リリーバイス', status: 'running', startedAt: '2026-10-13T12:45:27.000Z',
    context: 'self', contextId: 'bot-a', groupId: 'g-1', target: 'bot-a', steered: false,
  }
  assert.deepEqual(transport.queueItems({ botId: bot.id }), [item])
  // 追っている間にもう一度聞いても、同じターンを2つ追わない。
  assert.equal(await transport.watchSeatTurns([bot], options), true)
  assert.deepEqual(transport.queueItems(), [item])
  finish({ outcome: 'done', turn_id: 'turn-x' })
  await transport.idle(bot.id)
  assert.deepEqual(transport.queueItems(), [])
  assert.deepEqual(said.flatMap(([botId, groupId, words]) => words.map(word => [botId, groupId, word])), [
    ['bot-a', 'g-1', { text: '子の結果を見るね', kind: 'interim', at: '2026-10-13T12:45:30.000Z' }],
    ['bot-a', 'g-1', { text: 'まとめるよ', kind: 'interim' }],
  ])
  assert.equal(calls.find(([name]) => name === 'pty_observe')[2].meta['aiterm/interim_from'], 'v1:900:b:900')
  // 回答はThroughlineの側が出す。ここでは読まない。
  assert.equal(calls.some(([name]) => name === 'pty_read'), false)
  // 出した文と追い終えた時刻を覚える。Throughlineの側が、回答の頭に重なる分を外すのに使う。
  const shown = transport.shownInSelfTurn(bot.id)
  assert.deepEqual(shown.words, ['子の結果を見るね', 'まとめるよ'])
  assert.ok(Number.isFinite(shown.endedAt))
  assert.equal(transport.shownInSelfTurn('bot-z'), null)
  // Aitermへ聞いた後に終わったターンを、もう一度追い始めない。
  assert.equal(await transport.watchSeatTurns([bot], options), true)
  assert.deepEqual(transport.queueItems(), [])
})

test('止められたターンは、席の今のターンが替わった時に追うのをやめる', async () => {
  let turn = runningTurn('turn-x')
  let stopped = false
  const transport = new AitermTransport({
    client: { async call(name) {
      if (name === 'pty_list') return seatTurns(turn)
      throw new Error(`unexpected ${name}`)
    } },
    handoffContext: noMemory,
    // 止められたターンでは、Aitermの待ちは返らない。
    waitProcess: (process, signal) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => { stopped = true; reject(new Error('aborted')) })
    }),
  })
  const bot = { id: 'bot-a', session: 'bot-a', harness: 'codex', project: '/bots/bot-a' }
  await transport.watchSeatTurns([bot])
  assert.equal(transport.isIdle(bot.id), false)
  // 分からない（記録の末尾を書いている途中）間は、追い続ける。
  turn = null
  await transport.watchSeatTurns([bot])
  assert.equal(transport.isIdle(bot.id), false)
  turn = { state: 'idle' }
  await transport.watchSeatTurns([bot])
  await transport.idle(bot.id)
  assert.equal(stopped, true)
  assert.equal(transport.watches.size, 0)
  // 席が閉じた時も同じ。
  turn = runningTurn('turn-z')
  await transport.watchSeatTurns([bot])
  assert.equal(transport.isIdle(bot.id), false)
  turn = undefined
  await transport.watchSeatTurns([bot])
  await transport.idle(bot.id)
  assert.equal(transport.watches.size, 0)
})

test('エラーで終わった見つけたターンは、Aitermが返した理由を合間の言葉として出す', async () => {
  const transport = new AitermTransport({
    client: { async call(name) {
      if (name === 'pty_list') return seatTurns(runningTurn('turn-x'))
      if (name === 'pty_observe') return { structuredContent: { state: 'busy' }, ...interimWords(900, []) }
      throw new Error(`unexpected ${name}`)
    } },
    handoffContext: noMemory, interimInterval: 5,
    waitProcess: async () => ({ outcome: 'error', error: 'stream disconnected' }),
  })
  const bot = { id: 'bot-a', session: 'bot-a', harness: 'codex', project: '/bots/bot-a' }
  const said = []
  await transport.watchSeatTurns([bot], { onInterim: (botId, groupId, words) => said.push(...words) })
  await transport.idle(bot.id)
  assert.deepEqual(said, [{ text: 'AITERM_TURN_ERROR: stream disconnected', kind: 'error' }])
  // エラーの知らせは回答の文ではないので、出した文には数えない。
  assert.deepEqual(transport.shownInSelfTurn(bot.id).words, [])
})

test('配送中の席のターンは追わず、席の今のターンを返さないAitermでは何もしない', async () => {
  let listed = seatTurns(runningTurn('turn-x'))
  const transport = new AitermTransport({
    client: { async call(name) {
      if (name === 'pty_list') return listed
      throw new Error(`unexpected ${name}`)
    } },
    handoffContext: noMemory, waitProcess: async () => { throw new Error('追わない') },
  })
  const bot = { id: 'bot-a', session: 'bot-a', harness: 'codex', project: '/bots/bot-a' }
  transport.active.set('job', { bot, info: {} })
  assert.equal(await transport.watchSeatTurns([bot]), true)
  assert.equal(transport.watches.size, 0)
  transport.active.clear()
  // Aiterm 0.59.1までは、印を付けても結果に何も足さない。
  listed = { content: [{ type: 'text', text: 'bot-a\t(agent)' }] }
  assert.equal(await transport.watchSeatTurns([bot]), false)
  assert.equal(transport.watches.size, 0)
  listed = { _meta: { 'aiterm/seat_turns': { schema: 'aiterm.seat-turns.v1', error: 'ENOENT' } } }
  await assert.rejects(transport.watchSeatTurns([bot]), /AITERM_SEAT_TURNS_INVALID: ENOENT/u)
})

test('見つけたターンを追っている席への差し込みは、その見張りに合間の言葉を任せる', async () => {
  let finishTurn
  const turnDone = new Promise(resolve => { finishTurn = resolve })
  const observes = []
  const transport = new AitermTransport({
    client: { async call(name, args, options) {
      if (name === 'pty_list') return seatTurns(runningTurn('turn-x'))
      if (name === 'pty_send') return steerReceipt({ cursor: 950 })
      if (name === 'pty_observe') { observes.push(options.meta['aiterm/interim_from']); return { structuredContent: { state: 'busy' }, ...interimWords(900, []) } }
      throw new Error(`unexpected ${name}`)
    } },
    handoffContext: noMemory, interimInterval: 5,
    waitProcess: async process => process.args.includes('--input-ref')
      ? { outcome: 'done', turn_id: 'turn-x', steer: { placement: 'same_turn', taken_at: null } } : turnDone,
  })
  const bot = { id: 'bot-a', session: 'bot-a', harness: 'codex', project: '/bots/bot-a' }
  await transport.watchSeatTurns([bot])
  const statuses = []
  const steer = transport.turn(bot, '頼む。完成させてくれ。', { onStatus: status => statuses.push(status), onInterim: () => {} })
  assert.deepEqual(await steer.accepted, { delivery: 'steered' })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(statuses, ['running'])
  finishTurn({ outcome: 'done', turn_id: 'turn-x' })
  assert.deepEqual(await steer, { delivery: 'steered' })
  await transport.idle(bot.id)
  assert.deepEqual(statuses, ['running', 'delivered'])
  // 差し込みの側は、合間の言葉を読みに行かない。
  assert.deepEqual(observes, [])
})

test('Ownerの直送ターン: 流れで表示する席は、返事を返す前にonStreamReplyを一度呼ぶ。readerの無い席は呼ばない', async () => {
  for (const reader of [true, false]) {
    const client = { async call(name) {
      if (name === 'pty_send') return { structuredContent: { mode: 'agent_dispatch', event_cursor: 1, wait_process: { executable: '/node', args: [] } } }
      if (name === 'pty_read') return { structuredContent: { schema: 'aiterm.pty-read-result.v1', mode: 'agent_transcript', text: 'PONG' } }
      throw new Error(`unexpected ${name}`)
    } }
    const transport = new AitermTransport({ client, handoffContext: noMemory, waitProcess: async () => ({ outcome: 'done' }),
      seatStream: { cursor: async () => null, ingest: async () => ({ status: 'stored' }), displayFromStream: true } })
    if (reader) transport.machineStreams.readers.set('bot-a', { stopped: false })
    const bot = { id: 'bot-a', session: 'bot-a', harness: 'claude', project: await mkdtemp(join(tmpdir(), 'bellteam-stream-reply-')) }
    const order = []
    const reply = await transport.turn(bot, 'PONGとだけ返して', { onStreamReply: () => order.push('mark') }).then(value => { order.push('reply'); return value })
    assert.equal(reply, 'PONG')
    assert.deepEqual(order, reader ? ['mark', 'reply'] : ['reply'])
  }
})

test('a478: 動いていない席はpty_closeのhibernateで休止し、読み手を止める。Aitermが断る時は、AGENT_BUSYは休止せず、再開の記録が無い席は従来どおり閉じる', async () => {
  const calls = []
  let refusal = null
  const client = { async call(name, args) {
    calls.push([name, args])
    if (name !== 'pty_close') throw new Error(`unexpected ${name}`)
    if (args.hibernate === true && refusal) throw Object.assign(new Error(`aiterm: ${refusal}: x`), { aitermErrorCode: refusal, aitermResponseReturned: true })
    return {}
  } }
  const transport = new AitermTransport({ client })
  const stopped = []
  transport.machineStreams.stop = session => stopped.push(session)
  const bot = { id: 'bot-a', session: 'old-session' }
  let forgotten = 0
  transport.workState.invalidate = () => { forgotten++ }
  assert.equal(await transport.closeIdle(bot), true)
  assert.deepEqual(calls, [['pty_close', { session_id: 'old-session', hibernate: true }]])
  assert.deepEqual(stopped, ['old-session'])
  assert.equal(forgotten, 1)
  calls.length = 0; stopped.length = 0
  refusal = 'AGENT_BUSY'
  assert.equal(await transport.closeIdle(bot), false)
  assert.equal(forgotten, 1, 'a refused hibernate close keeps the seat observation and restart activity')
  assert.deepEqual(calls, [['pty_close', { session_id: 'old-session', hibernate: true }]])
  assert.deepEqual(stopped, [])
  calls.length = 0
  refusal = 'AGENT_HIBERNATE_UNAVAILABLE'
  assert.equal(await transport.closeIdle(bot), true)
  assert.deepEqual(calls, [['pty_close', { session_id: 'old-session', hibernate: true }], ['pty_close', { session_id: 'old-session' }]])
  assert.deepEqual(stopped, ['old-session'])
  assert.equal(transport.configurationChanges.has(bot.id), false)
})

test('a478b: 休止を別の理由で断られた席も従来どおり閉じ、答えの無い失敗だけ次のtickへ残す', async () => {
  const calls = []
  let failure
  const client = { async call(name, args) {
    calls.push(args)
    if (args.hibernate === true && failure) throw failure
    return {}
  } }
  const transport = new AitermTransport({ client })
  transport.machineStreams.stop = () => {}
  const bot = { id: 'bot-a', session: 'old-session' }
  failure = Object.assign(new Error('aiterm: ACCOUNT_CAPABILITY_UNAVAILABLE: x'), { aitermErrorCode: 'ACCOUNT_CAPABILITY_UNAVAILABLE' })
  assert.equal(await transport.closeIdle(bot), true)
  failure = Object.assign(new Error('aiterm: SOMETHING_ELSE: x'), { aitermResponseReturned: true })
  calls.length = 0
  assert.equal(await transport.closeIdle(bot), true)
  assert.equal(calls.length, 2)
  failure = Object.assign(new Error('timeout'), { code: -32001 })
  await assert.rejects(transport.closeIdle(bot), /timeout/u)
})

test('a478b: エンジン再起動後の読み手は、休止した機械席には付けない', async () => {
  const started = []
  const transport = new AitermTransport({ client: { async call() {
    return { structuredContent: { sessions: [{ session_id: 's1', current_command: 'node' }, { session_id: 's2', current_command: 'hibernated' }] } }
  } } })
  transport.readRuntimeLaunches = async () => ({ s1: { machine: true, botId: 'a' }, s2: { machine: true, botId: 'b' } })
  transport.resolveBot = id => ({ id, session: id === 'a' ? 's1' : 's2' })
  transport.machineStreams.port = {}
  transport.machineStreams.start = (bot, session) => started.push(session)
  await transport.resumeMachineStreams()
  assert.deepEqual(started, ['s1'])
})

test('machine-stream: a seat-view read offers readers to the current session only, without needing a turn field or a remote body-start row', async () => {
  const started = [], rows = [{ session_id: 's1', launch_id: 'L', current_command: 'node' }]
  const extra = { rows: [], unread: ['r1'], listed: [{ session_id: 'r1', launch_id: 'R', current_command: 'node' }, { session_id: 'old', launch_id: 'O', current_command: 'node' }] }
  const transport = new AitermTransport({ client: { async call() { return { structuredContent: { sessions: rows }, _meta: { 'aiterm/seat_turns': { schema: 'aiterm.seat-turns.v1', seats: [] } } } } } })
  transport.remoteSeats = { routes: { views: async () => extra, keep: async () => {} } }
  transport.readRuntimeLaunches = async () => ({ s1: { machine: true, botId: 'a' }, r1: { machine: true, botId: 'b' }, old: { machine: true, botId: 'b' } })
  transport.resolveBot = id => ({ id, session: id === 'a' ? 's1' : 'r1' })
  transport.machineStreams.port = {}
  transport.machineStreams.start = (bot, session) => started.push(session)
  await transport.seatTurns([])
  assert.deepEqual(started, ['s1', 'r1'])
})

test('同じ席の待つ配送は、待ちのprocessを同時に1つだけ持つ（前の配送の待ちが終わってから次を始める）', async () => {
  const runs = []
  const waitProcess = (process, signal) => new Promise((resolve, reject) => {
    const run = { process, signal, finish: () => resolve({ outcome: 'done', turn_id: process.args.at(-1) }) }
    runs.push(run)
    signal?.addEventListener('abort', () => reject(Object.assign(new Error('ABORT_ERR'), { code: 'ABORT_ERR' })), { once: true })
  })
  const transport = new AitermTransport({ client: { call: async () => ({}) }, handoffContext: noMemory, waitProcess })
  const receipt = input => ({ session_id: 's1', wait_process: { executable: '/node', args: ['--cursor', '0', '--input', input] } })
  const tick = () => new Promise(resolve => setImmediate(resolve))
  const [a, b, c] = [new AbortController(), new AbortController(), new AbortController()]
  const first = transport.waitUntilDone(receipt('A'), a.signal), second = transport.waitUntilDone(receipt('B'), b.signal), third = transport.waitUntilDone(receipt('C'), c.signal)
  const other = transport.waitUntilDone({ ...receipt('X'), session_id: 's2' })
  const watched = transport.waitUntilDone({ wait_process: { executable: '/node', args: ['--cursor', '0', '--launch', 'W'] } }, null, 's1')
  await tick()
  assert.equal(runs.length, 2, 'one process for seat s1 (its own inputs differ, and a watched turn without session_id queues too), one for seat s2')
  b.abort()
  await assert.rejects(second, { code: 'ABORT_ERR' })
  assert.equal(runs.length, 2, 'a queued wait that stops never starts a process')
  runs[0].finish()
  assert.deepEqual(await first, { outcome: 'done', turn_id: 'A' })
  await tick()
  assert.equal(runs.length, 3, 'the next queued wait starts when the earlier one is done')
  assert.equal(runs[2].process.args.at(-1), 'C')
  runs[2].finish()
  assert.deepEqual(await third, { outcome: 'done', turn_id: 'C' })
  await tick()
  assert.equal(runs[3].process.args.at(-1), 'W', 'the watched turn waits after the deliveries of its seat')
  runs[3].finish()
  assert.deepEqual(await watched, { outcome: 'done', turn_id: 'W' })
  runs[1].finish()
  assert.deepEqual(await other, { outcome: 'done', turn_id: 'X' })
  const alone = new AbortController(), only = transport.waitUntilDone(receipt('D'), alone.signal)
  await tick()
  alone.abort()
  await assert.rejects(only, { code: 'ABORT_ERR' })
  assert.equal(runs.at(-1).signal.aborted, true, 'a running wait that stops stops its process')
})

test('行は動いているのに追う手が無い席は、ターンごとに1回、理由をstderrへ残す', async t => {
  const lines = []
  const write = process.stderr.write
  process.stderr.write = chunk => { lines.push(String(chunk)); return true }
  t.after(() => { process.stderr.write = write })
  const transport = new AitermTransport({ client: { async call(name) { if (name === 'pty_list') return seatTurns(runningTurn('turn-x')); throw new Error(`unexpected ${name}`) } }, handoffContext: noMemory })
  const bot = { id: 'bot-a', session: 'bot-a', harness: 'codex', project: '/bots/bot-a' }
  await transport.watchSeatTurns([bot], { allowNew: () => false })
  await transport.watchSeatTurns([bot], { allowNew: () => false })
  process.stderr.write = write
  assert.deepEqual(lines.filter(line => line.includes('seat turn not watched')).map(line => line.trim()),
    ['BellTeam seat turn not watched: bot-a bot-a turn=turn-x reason=not_accepting codex=undefined interim_from=v1:900:b:900'])
})

test('fresh-wake-after-cache: 休止記録は、200K超か、1時間超かつ20ターン以上の時だけ閉じ、分からない時は残す', async () => {
  const NOW = Date.parse('2026-11-28T12:00:00Z'), ago = minutes => NOW - minutes * 60_000, cases = [
    ['hibernated', { turns: 20, lastCompletedAt: ago(61) }, undefined, true],
    ['hibernated', { turns: 20, lastCompletedAt: ago(59) }, undefined, false],
    ['hibernated', { turns: 19, lastCompletedAt: ago(90) }, undefined, false],
    ['hibernated', { turns: 1, lastCompletedAt: ago(5) }, 200_001, true],
    ['hibernated', { turns: 1, lastCompletedAt: ago(90) }, 200_001, true],
    ['hibernated', { turns: 20, lastCompletedAt: ago(5) }, 200_000, false],
    ['hibernated', { turns: 20, lastCompletedAt: ago(90) }, 100_000, true],
    ['hibernated', { turns: 20, lastCompletedAt: null }, 300_000, false],
    ['hibernated', new Error('THROUGHLINE'), 300_000, false],
    ['idle', { turns: 20, lastCompletedAt: ago(90) }, 300_000, false],
    [['hibernated', 'idle'], { turns: 20, lastCompletedAt: ago(5) }, 300_000, false],
  ]
  for (const [state, activity, contextTokens, closes] of cases) {
    const closed = [], states = [state].flat()
    const client = { async call(name, args) {
      if (name === 'pty_observe') return { structuredContent: { schema: 'aiterm.pty-observe-result.v1', session_id: 's1', exists: true, launch_id: 'a'.repeat(32), state: states.length > 1 ? states.shift() : states[0] } }
      if (name === 'pty_close') { closed.push(args); return {} }
      throw new Error(`unexpected ${name}`)
    } }
    const seatActivity = async () => { if (activity instanceof Error) throw activity; return activity }
    const transport = new AitermTransport({ client, seatActivity, now: () => new Date(NOW).toISOString() })
    transport.runtimeLaunches = { s1: { harness: 'claude-code', contextTokens } }
    const bot = { id: 'bot-a', session: 's1', project: '/p', harness: 'claude' }
    await transport.discardStaleHibernated(bot, transport.captureStopVersion(bot))
    assert.equal(closed.length, closes ? 1 : 0, JSON.stringify([state, activity, contextTokens]))
    assert.equal(await transport.hibernatedPastResume(bot, 's1'), closes)
  }
})

test('fresh-wake-after-cache: 休止の直前に会話の大きさを記録し、答えが無ければ消す', async () => {
  for (const [answer, expected] of [[{ totalTokens: 250_000 }, 250_000], [null, undefined]]) {
    const client = { async call(name, args) {
      if (name === 'stream_send') return { structuredContent: { items: [{ request_id: 'r1' }] } }
      return { structuredContent: { cursor: 'c', lines: args.wait_ms ? [JSON.stringify({ type: 'control_response', response: { request_id: 'r1', subtype: answer ? 'success' : 'error', response: answer } })] : [] } }
    } }
    const transport = new AitermTransport({ client })
    transport.runtimeLaunches = { s1: { harness: 'claude-code', contextTokens: 1 } }
    await transport.recordContextSize({ id: 'bot-a', session: 's1' }, 's1')
    assert.equal(transport.runtimeLaunches.s1.contextTokens, expected)
  }
})

test('runningBots/isRunning: 既定はhibernatedを含み、liveOnlyではhibernated等の休止席を除外する', async () => {
  const client = {
    async call(name) {
      if (name !== 'pty_list') throw new Error(`unexpected ${name}`)
      return {
        content: [{ type: 'text', text: 'bot-live\tnode\nbot-sleep\thibernated\n' }],
        structuredContent: {
          sessions: [
            { session_id: 'bot-live', current_command: 'node' },
            { session_id: 'bot-sleep', current_command: 'hibernated' },
          ],
        },
      }
    },
  }
  const transport = new AitermTransport({ client })
  const live = { id: 'bot-live', session: 'bot-live' }
  const sleep = { id: 'bot-sleep', session: 'bot-sleep' }
  assert.deepEqual([...await transport.runningBots([live, sleep])].sort(), ['bot-live', 'bot-sleep'])
  assert.deepEqual([...await transport.runningBots([live, sleep], { liveOnly: true })], ['bot-live'])
  assert.equal(await transport.isRunning(sleep), true)
  assert.equal(await transport.isRunning(sleep, { liveOnly: true }), false)
  assert.equal(await transport.isRunning(live, { liveOnly: true }), true)
})

// BugHub b740c850 / 7681ba25 (2026-12-21 00:01Z, Aiterm 0.70.183): pty_send refused before any keystroke (nothing typed), so the seat is closed, relaunched and the same words sent once.
for (const [code, text, state] of [
  ['AGENT_TUI_BACKGROUNDED', 'aiterm: AGENT_TUI_BACKGROUNDED session=bot-a foreground=bash\npane tty 上に agent が実在するが前面プロセスグループでなく、fg でも前面へ戻りません。打鍵は shell に落ちるため送信していません。pty_read(screen:true) で画面を確認してください。'],
  ['AGENT_TTY_COOKED', 'aiterm: AGENT_TTY_COOKED session=bot-a\ntty が icanon/echo のままで raw へ戻せません: x。送信していません。'],
].flatMap(row => [[...row, 'idle'], [...row, 'busy']])) test(`${code} (seat observed ${state}): nothing was typed, so the seat is closed, relaunched and the same words sent once`, async () => {
  const calls = [], classifier = new AitermClient()
  let sends = 0
  classifier.client = { async callTool({ name, arguments: args }) {
    calls.push([name, args])
    if (name === 'pty_send' && ++sends === 1) return sendRefusal(text, args.session_id)
    if (name === 'pty_send') return { structuredContent: { mode: 'agent_dispatch', event_cursor: 1, wait_process: { executable: '/node', args: ['wait'] } } }
    if (name === 'pty_observe') return { structuredContent: { schema: 'aiterm.pty-observe-result.v1', session_id: 'bot-a', exists: true, launch_id: 'a'.repeat(32), state } }
    if (name === 'pty_list') return { content: [{ type: 'text', text: 'bot-a\tclaude' }] }
    if (name === 'pty_close') return { content: [{ type: 'text', text: 'closed' }] }
    if (name === 'agent_launch') return { structuredContent: { session_id: 'bot-a' } }
    if (name === 'pty_read') return { structuredContent: { schema: 'aiterm.pty-read-result.v1', mode: 'agent_transcript', text: '了解' } }
    throw new Error(`unexpected tool: ${name}`)
  } }
  const transport = new AitermTransport({ client: { call: (name, args) => classifier.call(name, args) }, handoffContext: async () => '', waitProcess: async () => ({ outcome: 'done' }) })
  const bot = { id: 'bot-a', session: 'bot-a', harness: 'claude', project: await mkdtemp(join(tmpdir(), 'bellteam-tui-backgrounded-')) }

  await transport.turn(bot, '再現用の本文')

  assert.deepEqual(calls.map(([name]) => name), ['pty_send', 'pty_observe', 'pty_close', 'agent_launch', 'pty_send', 'pty_read'])
  assert.deepEqual(calls.filter(([name]) => name === 'pty_send').map(([, args]) => args.text), ['再現用の本文', '再現用の本文'])
})

test('AGENT_TUI_BACKGROUNDED after the relaunch fails the delivery as unsent: one relaunch, no loop, input never counted as started', async () => {
  const calls = [], classifier = new AitermClient(), text = 'aiterm: AGENT_TUI_BACKGROUNDED session=bot-a foreground=bash\n打鍵は shell に落ちるため送信していません。'
  classifier.client = { async callTool({ name, arguments: args }) {
    calls.push(name)
    if (name === 'pty_send') return sendRefusal(text, args.session_id)
    if (name === 'pty_observe') return { structuredContent: { schema: 'aiterm.pty-observe-result.v1', session_id: 'bot-a', exists: true, launch_id: 'a'.repeat(32), state: 'busy' } }
    if (name === 'pty_list') return { content: [{ type: 'text', text: 'bot-a\tclaude' }] }
    if (name === 'pty_close') return { content: [{ type: 'text', text: 'closed' }] }
    if (name === 'agent_launch') return { structuredContent: { session_id: 'bot-a' } }
    throw new Error(`unexpected tool: ${name}`)
  } }
  const transport = new AitermTransport({ client: { call: (name, args) => classifier.call(name, args) }, handoffContext: async () => '', waitProcess: async () => ({ outcome: 'done' }) })
  const bot = { id: 'bot-a', session: 'bot-a', harness: 'claude', project: await mkdtemp(join(tmpdir(), 'bellteam-tui-backgrounded-')) }
  await assert.rejects(transport.turn(bot, '再現用の本文'), /AGENT_TUI_BACKGROUNDED/u)
  assert.deepEqual(calls.filter(name => name === 'agent_launch' || name === 'pty_send'), ['pty_send', 'agent_launch', 'pty_send'])
})

// BugHub 8c23f7cd r4: the hibernate close of close_and_wake ran into the 60 s MCP limit before anything was typed.
for (const [afterClose, delivered] of [['hibernated', true], ['busy', false]]) test(`an unanswered hibernate close (seat then ${afterClose}) ${delivered ? 'wakes and sends once' : 'fails as unsent, never unknown'}`, async () => {
  const calls = [], classifier = new AitermClient()
  classifier.client = { async callTool({ arguments: args }) { return sendRefusal('aiterm: AGENT_TUI_BACKGROUNDED session=bot-a foreground=bash\n送信していません。', args.session_id) } }
  let sends = 0, state = 'busy'
  const client = { async call(name, args) {
    calls.push(args.hibernate ? 'hibernate' : name)
    if (name === 'pty_send') return ++sends === 1 ? classifier.call(name, args) : { structuredContent: { mode: 'agent_dispatch', event_cursor: 1, wait_process: { executable: '/node', args: ['wait'] } } }
    if (name === 'pty_observe') return { structuredContent: { schema: 'aiterm.pty-observe-result.v1', session_id: 'bot-a', exists: true, launch_id: 'a'.repeat(32), state } }
    if (name === 'pty_close') { state = afterClose; throw captureMcpRequest(Object.freeze(Object.assign(new Error('MCP error -32001: Request timed out'), { code: -32001 })), 'call', name) }
    if (name === 'pty_list') return { content: [{ type: 'text', text: 'bot-a\tclaude' }] }
    if (name === 'agent_launch') return { structuredContent: { session_id: 'bot-a' } }
    if (name === 'pty_read') return { structuredContent: { schema: 'aiterm.pty-read-result.v1', mode: 'agent_transcript', text: '了解' } }
    throw new Error(`unexpected tool: ${name}`)
  } }
  const transport = new AitermTransport({ client, handoffContext: async () => '', waitProcess: async () => ({ outcome: 'done' }) })
  const bot = { id: 'bot-a', session: 'bot-a', harness: 'claude', project: await mkdtemp(join(tmpdir(), 'bellteam-close-timeout-')) }
  const turn = transport.turn(bot, '再現用の本文', { durableReceipt: true })
  if (delivered) await turn
  else await assert.rejects(turn, error => !sendOutcomeUnknown(error) && error.executionError?.effect === 'not_started' && error.seatOpen === true && error.code === -32001)
  assert.equal(calls.filter(name => name === 'pty_close').length, 0)
  assert.equal(calls.filter(name => name === 'pty_send').length, delivered ? 2 : 1)
  assert.equal(calls.includes('agent_launch'), delivered)
})

// bug-39f23a1d88ed-r46: a refused send on a seat with accepted work never ends in a plain close.
test('a busy hibernate refusal keeps a seat with accepted work and leaves the delivery waiting', async () => {
  const calls = [], classifier = new AitermClient()
  classifier.client = { async callTool({ arguments: args }) { return sendRefusal('aiterm: AGENT_TUI_BACKGROUNDED session=bot-a foreground=bash\n送信していません。', args.session_id) } }
  let sends = 0, finish
  const client = { async call(name, args) {
    calls.push(args.hibernate ? 'hibernate' : name)
    if (name === 'pty_send') return ++sends > 1 ? classifier.call(name, args) : { structuredContent: { mode: 'agent_dispatch', event_cursor: 1, wait_process: { executable: '/node', args: ['wait'] } } }
    if (name === 'pty_observe') return { structuredContent: { schema: 'aiterm.pty-observe-result.v1', session_id: 'bot-a', exists: true, launch_id: 'a'.repeat(32), state: 'busy' } }
    // A remote seat's refusal: the code is only in the message.
    if (name === 'pty_close') throw Object.assign(new Error('aiterm: AGENT_BUSY: background work'), { aitermResponseReturned: true })
    if (name === 'pty_list') return { content: [{ type: 'text', text: 'bot-a\tclaude' }] }
    if (name === 'pty_read') return { structuredContent: { schema: 'aiterm.pty-read-result.v1', mode: 'agent_transcript', text: '了解' } }
    throw new Error(`unexpected tool: ${name}`)
  } }
  const transport = new AitermTransport({ client, handoffContext: async () => '', waitProcess: () => new Promise(resolve => { finish = () => resolve({ outcome: 'done' }) }) })
  const bot = { id: 'bot-a', session: 'bot-a', harness: 'claude', project: await mkdtemp(join(tmpdir(), 'bellteam-busy-keep-')) }
  const first = transport.turn(bot, '先の仕事')
  while (!finish) await new Promise(resolve => setImmediate(resolve))
  await assert.rejects(transport.turn(bot, '後の配送'), { code: 'BOT_AWAITING_USER', awaitingReason: 'SEAT_TURN_RUNNING', effect: 'not_started' })
  assert.deepEqual(calls.filter(name => name === 'pty_close' || name === 'hibernate' || name === 'agent_launch'), ['hibernate'])
  finish(); await first
})
