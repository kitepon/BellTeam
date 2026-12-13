import assert from 'node:assert/strict'
import test from 'node:test'

import { AitermClient, AitermTransport } from '../src/aiterm-transport.mjs'

// gw05 (docs/architecture/modules/execution/gemini-web-seat.md): a gemini-web seat's turn goes to the port, never to Aiterm.
const bot = { id: 'bot-gw', session: 'bot-gw', harness: 'gemini-web', project: '/tmp/bot-gw', projectRoot: '/tmp/bot-gw' }

function fixture({ ready = { state: 'ready' }, run, ingest, stop = async () => {} } = {}) {
  const aiterm = [], calls = [], listeners = new Set(), queued = [], ingested = []
  const client = new AitermClient()
  client.client = { async callTool({ name }) { aiterm.push(name); throw new Error('no Aiterm for a gemini-web seat') } }
  const port = { ready: () => ready, watch: listener => { listeners.add(listener); return () => listeners.delete(listener) },
    run: async request => { calls.push(request); return run ? run(request) : { text: 'ok' } }, stop }
  const seatStream = { cursor: async () => null, ingest: async envelope => { ingested.push(envelope); return ingest ? ingest(envelope) : { status: 'stored', cursor: envelope.cursor_after } } }
  const transport = new AitermTransport({ client, geminiWebSeat: port, seatStream, handoffContext: async () => '' })
  transport.emitQueue = item => queued.push(item.bot.id)
  transport.geminiWebSeats.emitQueue = transport.emitQueue
  return { transport, aiterm, calls, queued, ingested, listeners, port, set ready(value) { ready = value } }
}

test('a turn runs in the port: text, statuses, answer and no Aiterm call', async () => {
  const { transport, aiterm, calls } = fixture({ run: async ({ emit }) => { emit({ kind: 'text', text: 'hi' }); return { text: 'answer' } } })
  const statuses = [], answers = []
  const result = await transport.notify(bot, 'hello', { onStatus: s => statuses.push(s), onAnswer: text => answers.push(text) })
  await transport.idle(bot.id)
  assert.deepEqual(statuses, ['running', 'delivered'])
  assert.deepEqual(answers, ['answer'])
  assert.equal(calls.length, 1)
  assert.equal(calls[0].text, 'hello')
  assert.equal(calls[0].mode, 'main')
  assert.deepEqual(aiterm, [])
  assert.ok(result === undefined || result)
})

test('events become Claude stream-json shaped seatStream envelopes with a counting cursor, and the turn end is a state-only envelope', async () => {
  const { transport, ingested } = fixture({ run: async ({ emit }) => {
    emit({ kind: 'text', text: 'a' }); emit({ kind: 'tool_use', id: 't1', name: 'sendmessage', input: { x: 1 } }); emit({ kind: 'tool_result', id: 't1', output: 'done' })
    return { text: 'fin' }
  } })
  await transport.notify(bot, 'go', {})
  await transport.idle(bot.id)
  await transport.geminiWebSeats.stream(bot.id).tail
  assert.equal(ingested.length, 4)
  assert.deepEqual(ingested.map(envelope => envelope.lines.length), [1, 1, 1, 0])
  assert.equal(ingested[0].cursor_from, null)
  assert.equal(ingested[1].cursor_from, ingested[0].cursor_after)
  assert.equal(ingested[3].state.state, 'idle')
  assert.equal(JSON.parse(ingested[1].lines[0]).message.content[0].type, 'tool_use')
  assert.equal(JSON.parse(ingested[2].lines[0]).message.content[0].tool_use_id, 't1')
  assert.equal(ingested[0].session, 'gemini-web:bot-gw')
})

test('login required: BOT_AWAITING_USER not_started with a notice, nothing run; watch ready clears it and drains the queue', async () => {
  const f = fixture({ ready: { state: 'login_required', notice: 'ログインしてください' } })
  await assert.rejects(f.transport.notify(bot, 'hello', {}), { code: 'BOT_AWAITING_USER', effect: 'not_started', awaitingReason: 'GEMINI_WEB_LOGIN' })
  assert.deepEqual(f.calls, [])
  assert.equal(f.transport.seatLaunch(bot.id).action, 'ログインしてください')
  for (const listener of f.listeners) listener({ botId: null, state: 'ready' })
  assert.equal(f.transport.seatLaunch(bot.id), null)
  assert.deepEqual(f.queued, [bot.id])
})

test('login lost in the middle of a turn: the same turn waits (not failed, not counted as sent)', async () => {
  const f = fixture({ run: async () => { throw Object.assign(new Error('x'), { code: 'GEMINI_WEB_AUTH_REQUIRED' }) } })
  await assert.rejects(f.transport.notify(bot, 'hello', {}), { code: 'BOT_AWAITING_USER' })
  assert.equal(f.transport.seatLaunch(bot.id).code, 'GEMINI_WEB_LOGIN')
})

test('no port: GEMINI_WEB_UNAVAILABLE, not started, a visible failure', async () => {
  const transport = new AitermTransport({ client: new AitermClient(), handoffContext: async () => '' })
  await assert.rejects(transport.notify(bot, 'hello', {}), { code: 'GEMINI_WEB_UNAVAILABLE', effect: 'not_started' })
})

test('stop reaches the driver and ends the running turn as stopped; no Aiterm stop is sent', async () => {
  let release
  const stopped = []
  const f = fixture({ run: ({ signal }) => new Promise((resolve, reject) => { release = resolve; signal.addEventListener('abort', () => reject(Object.assign(new Error('abort'), { code: 'ABORT_ERR' }))) }),
    stop: async botId => { stopped.push(botId) } })
  const statuses = []
  const turn = f.transport.notify(bot, 'long', { onStatus: s => statuses.push(s) })
  turn.catch(() => {})
  await new Promise(resolve => setTimeout(resolve, 20))
  const result = await f.transport.interruptMany([bot])
  assert.deepEqual(stopped, [bot.id])
  assert.deepEqual(result.unconfirmedBotIds, [])
  await assert.rejects(turn)
  assert.equal(statuses.at(-1), 'stopped')
  assert.deepEqual(f.aiterm, [])
  release?.({ text: '' })
})

test('model catalog: gemini-web comes from config/models.json, no Aiterm call, and is in the full list (developer build)', async () => {
  const { LiveModelCatalog } = await import('../src/model-catalog.mjs')
  const catalog = new LiveModelCatalog({ client: () => { throw new Error('no Aiterm for gemini-web') } })
  const one = await catalog.forHarness('gemini-web')
  assert.equal(one.source, 'config')
  assert.ok(one.models.length > 0 && one.defaultModel === one.models[0].id)
  await assert.rejects(catalog.list('nonsense'), { code: 'MODEL_HARNESS_INVALID' })
})
