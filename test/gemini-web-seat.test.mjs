import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { AitermClient, AitermTransport } from '../src/aiterm-transport.mjs'
import { HarnessAccounts } from '../src/harness-accounts.mjs'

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

test('attached files reach the port as files and the text names them without any container path', async () => {
  const { transport, calls } = fixture()
  transport.imageFiles = async () => [{ path: '/tmp/aiterm-x/message.txt', temporary: true, attachment: { name: 'message.txt', mime: 'text/plain', size: 12 } }, { path: '/tmp/aiterm-x/pic.png', temporary: true }]
  transport.removeTemporaryImages = async () => {}
  await transport.notify(bot, 'hello', { files: [{}] })
  await transport.idle(bot.id)
  assert.match(calls[0].text, /message\.txt（text\/plain、12バイト）/)
  assert.doesNotMatch(calls[0].text, /\/tmp\//)
  assert.deepEqual(calls[0].files.map(file => file.path), ['/tmp/aiterm-x/message.txt'])
  assert.deepEqual(calls[0].images, ['/tmp/aiterm-x/pic.png'])
})

test('images carrying bytes reach the port as {data, mime} and are never written to a temporary file', async () => {
  const { transport, calls } = fixture()
  transport.writeTemporaryImage = async () => { throw new Error('image bytes must not be written to /tmp') }
  await transport.notify(bot, 'hello', { images: [{ data: 'aGk=', mime: 'image/jpeg' }, { data: 'aGk=' }] })
  await transport.idle(bot.id)
  assert.deepEqual(calls[0].images, [{ data: 'aGk=', mime: 'image/jpeg' }, { data: 'aGk=', mime: 'image/png' }])
})

test('an accepted delivery that fails tells its sending Bot once, and never a user, itself or a stopped turn', async () => {
  const { transport } = fixture({ run: async () => { throw Object.assign(new Error('x'), { code: 'GEMINI_WEB_SELECTOR_BROKEN' }) } })
  const sent = []
  transport.failureNotice = async notice => { sent.push(notice) }
  transport.resolveBot = id => (id === 'bot-sender' ? { id } : null)
  for (const from of ['bot-sender', 'bot-sender', 'user', 'bot-gw']) {
    await transport.notify(bot, 'hello', { queue: { from, groupId: from === 'bot-sender' ? 'd1' : 'd2' }, onStatus: () => {} }).catch(() => {})
  }
  await transport.idle(bot.id)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].from, 'bot-sender')
  assert.match(sent[0].message, /d1.*BOT_LAUNCH_FAILED.*Resend/s)
})

test('a sent turn that times out or hits the limit is a turn-end failure; before sent or for other codes it is not', async () => {
  for (const [code, sent, outcome] of [['GEMINI_WEB_REPLY_TIMEOUT', true, 'error'], ['GEMINI_WEB_RATE_LIMITED', true, 'rate_limited'],
    ['GEMINI_WEB_REPLY_TIMEOUT', false, undefined], ['GEMINI_WEB_SELECTOR_BROKEN', true, undefined]]) {
    const f = fixture({ run: async ({ emit }) => { if (sent) emit({ kind: 'sent' }); throw Object.assign(new Error('x'), { code }) } })
    const statuses = []
    const completion = f.transport.submit(bot, 'hello', { onStatus: (...values) => statuses.push(values) })
    completion.accepted.catch(() => {})
    const error = await completion.then(() => assert.fail('must reject'), e => e)
    await f.transport.idle(bot.id).catch(() => {})
    assert.equal(error.code, code)
    assert.equal(error.waitOutcome, outcome)
    assert.equal(error.turnCompleted, outcome ? true : undefined)
    assert.equal(statuses.at(-1)[0], 'failed')
    assert.equal(statuses.at(-1)[1].turnCompleted, outcome ? true : undefined)
  }
})

test('displayFromStream true: no onAnswer item, stream flag true, the final ingest finishes before delivered; false: onAnswer and stream false', async () => {
  for (const display of [true, false]) {
    const order = []
    const f = fixture({ run: async ({ emit }) => { emit({ kind: 'text', text: 'a' }); return { text: 'answer' } },
      ingest: async envelope => { await new Promise(resolve => setTimeout(resolve, 20)); order.push(envelope.lines.length ? 'line' : 'end'); return { status: 'stored', cursor: envelope.cursor_after } } })
    if (display) f.transport.geminiWebSeats.seatStream.displayFromStream = true
    const answers = []
    await f.transport.notify(bot, 'hi', { onAnswer: text => answers.push(text), onStatus: s => { if (s === 'delivered') order.push('delivered') } })
    await f.transport.idle(bot.id)
    assert.deepEqual(answers, display ? [] : ['answer'])
    assert.equal(f.transport.streamDisplays(bot), display)
    assert.deepEqual(order, ['line', 'end', 'delivered'])
  }
})

test('working state: idle -> working while port.run is in flight -> idle after done and failure; each change notifies', async () => {
  for (const mode of ['done', 'fail']) {
    let release
    const f = fixture({ run: () => new Promise((resolve, reject) => { release = () => mode === 'done' ? resolve({ text: 'x' }) : reject(new Error('boom')) }) })
    const notes = []
    f.transport.activity.emit = change => notes.push(change.bot?.id)
    assert.notEqual(f.transport.currentWork(bot).state, 'working')
    const turn = f.transport.notify(bot, 'go', {}).catch(() => {})
    for (let i = 0; i < 50 && !release; i++) await new Promise(resolve => setTimeout(resolve, 5))
    assert.equal(f.transport.currentWork(bot).state, 'working')
    assert.ok(notes.includes(bot.id))
    release(); await turn; await f.transport.idle(bot.id).catch(() => {})
    assert.notEqual(f.transport.currentWork(bot).state, 'working')
    assert.equal(f.transport.geminiWebSeats.running.size, 0)
  }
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

// bellteam/bug-gemini-web-stream-resync-drop-20261224: another harness moved the chat's cursor while the seat was away.
test('gemini-web -> other harness -> gemini-web: the reply still reaches the stream; a resync starts a new launch and resends the line once', async () => {
  let stored = null
  const rows = []
  const { transport, ingested } = fixture({
    run: async ({ emit }) => { emit({ kind: 'text', text: 'reply' }); return { text: 'reply' } },
    // conversation's acceptance rule (machine-stream.mjs ingestOne)
    ingest: async ({ launch_id, cursor_from, cursor_after, lines }) => {
      const next = stored === null ? cursor_from === null
        : cursor_from === null ? stored.launch_id !== launch_id : cursor_from === stored.cursor && launch_id === stored.launch_id
      if (!next) return { status: 'resync', cursor: stored?.cursor ?? null }
      stored = { launch_id, cursor: cursor_after }
      rows.push(...lines)
      return { status: 'stored', cursor: cursor_after }
    },
  })
  const turn = async () => {
    await transport.notify(bot, 'go', {})
    await transport.idle(bot.id)
  }
  await turn()
  const first = ingested[0].launch_id
  stored = { launch_id: 'claude-launch', cursor: 'claude:9' }
  ingested.length = 0
  await turn()
  await turn()
  assert.equal(rows.length, 3)
  assert.equal(ingested[0].launch_id, first)
  assert.notEqual(ingested[1].launch_id, first)
  assert.equal(ingested[1].cursor_from, null)
  assert.deepEqual(ingested[1].lines, ingested[0].lines)
  assert.equal(ingested.length, 5) // one refused, then text + turn end for each of the two turns
})

test('a second resync leaves one stderr line, keeps the turn delivered, and the next envelope recovers', async t => {
  let refusals = 2
  const { transport, ingested } = fixture({ run: async ({ emit }) => { emit({ kind: 'text', text: 'a' }); return { text: 'a' } },
    ingest: async envelope => refusals-- > 0 ? { status: 'resync', cursor: 'other:1' } : { status: 'stored', cursor: envelope.cursor_after } })
  const errors = [], write = process.stderr.write
  t.mock.method(process.stderr, 'write', function (text, ...rest) { errors.push(String(text)); return write.call(this, text, ...rest) })
  const statuses = []
  await transport.notify(bot, 'go', { onStatus: s => statuses.push(s) })
  await transport.idle(bot.id)
  assert.deepEqual(statuses, ['running', 'delivered'])
  assert.equal(errors.filter(text => text.includes('resync twice')).length, 1)
  assert.equal(new Set(ingested.map(envelope => envelope.launch_id)).size, 3)
  assert.equal(ingested[2].cursor_from, null) // the turn end starts the third launch
  assert.equal(ingested[2].cursor_after, `${ingested[2].launch_id}:0`)
})

test('a busy seat refuses a second delivery at once (queued, not dispatching); 12 behind a running turn are delivered one by one, none lost', async () => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  const f = fixture({ run: async ({ text }) => { if (text === 'm0') await gate; return { text: 'ok' } } })
  const statuses = []
  const first = f.transport.notify(bot, 'm0', { onStatus: s => statuses.push(s) })
  while (!f.calls.length) await new Promise(resolve => setImmediate(resolve))
  const pending = Array.from({ length: 11 }, (_, n) => 'm' + (n + 1))
  for (const text of pending) {
    await assert.rejects(f.transport.notify(bot, text, { onStatus: s => statuses.push(s) }), { code: 'BOT_AWAITING_USER', status: 409, effect: 'not_started', awaitingReason: 'SEAT_TURN_RUNNING' })
  }
  assert.ok(!statuses.includes('delivered'), 'a refused delivery is not reported delivered (the receipt keeps it queued, as for the login wait)')
  assert.deepEqual(f.queued, [])
  // A caller holding a durable receipt (durableReceipt) gets the refusal with no failed status at all; one without keeps the transient failed.
  const held = [], plain = []
  await assert.rejects(f.transport.notify(bot, 'r', { durableReceipt: true, onStatus: s => held.push(s) }), { code: 'BOT_AWAITING_USER' })
  await assert.rejects(f.transport.notify(bot, 'p', { onStatus: s => plain.push(s) }), { code: 'BOT_AWAITING_USER' })
  assert.deepEqual(held, [])
  const changes = []
  const stop = f.transport.activity.watch(change => changes.push(change))
  await assert.rejects(f.transport.notify(bot, 'r2', { durableReceipt: true }), { code: 'BOT_AWAITING_USER' })
  await new Promise(resolve => setImmediate(resolve)) // the refused job's release runs one tick after the rejection
  stop()
  assert.equal(changes.at(-1)?.awaitRefused, true, 'the refused job\'s own release is flagged so a receipt does not re-drain on it')
  assert.deepEqual(plain, ['failed'])
  release(); await first; await f.transport.idle(bot.id)
  assert.deepEqual(f.queued, [bot.id], 'the turn end re-drains the queue')
  for (const text of pending) { await f.transport.notify(bot, text, {}); await f.transport.idle(bot.id) } // acceptance now follows the running status, so wait for the turn's unwind like the receipt's queue-change drain does
  assert.deepEqual(f.calls.map(c => c.text), ['m0', ...pending])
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

test('browser lost before sent: BOT_BROWSER_WAIT, no failed row or filing for a receipt; other pre-sent errors stay not_started; after sent unchanged', async () => {
  let code = 'BROWSER_CDP_CLOSED', send = false
  const { transport } = fixture({ run: async ({ emit }) => { if (send) emit({ kind: 'sent' }); throw Object.assign(new Error('x'), { code }) } })
  const filed = []
  transport.recordDeliveryFailure = async (...args) => { filed.push(args) }
  const attempt = async options => {
    const statuses = []
    const error = await transport.notify(bot, 'hello', { ...options, onStatus: s => statuses.push(s) }).then(() => null, e => e)
    await transport.idle(bot.id)
    return { statuses, error }
  }
  const lost = await attempt({ durableReceipt: true })
  assert.deepEqual([lost.error.code, lost.error.effect, lost.error.cause.code, lost.statuses, filed.length], ['BOT_BROWSER_WAIT', 'not_started', 'BROWSER_CDP_CLOSED', [], 0])
  code = 'GEMINI_WEB_SELECTOR_BROKEN'
  const broken = await attempt({ durableReceipt: true })
  assert.deepEqual([broken.error.executionError.effect, broken.statuses, filed.length], ['not_started', ['failed'], 0])
  code = 'BROWSER_CDP_CLOSED'; send = true
  const sent = await attempt({ durableReceipt: true })
  assert.deepEqual(sent.statuses, ['running', 'failed'])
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

test('model catalog: gemini-web lists the live picker only when members\' harness list contains it, never from a file or a distribution flag', async () => {
  const { LiveModelCatalog, ModelCatalogError } = await import('../src/model-catalog.mjs')
  const client = () => { throw new Error('no Aiterm for gemini-web') }
  const picker = { models: [{ id: '4-hydrogen', label: '4 Hydrogen', efforts: [] }, { id: '4-neon', label: '4 Neon', efforts: [] }] }
  let reads = 0
  const port = { listModels: async () => { reads++; return picker } }
  const allowed = new LiveModelCatalog({ client, harnesses: () => ['claude', 'gemini-web'], geminiWeb: () => port })
  const one = await allowed.forHarness('gemini-web')
  assert.equal(one.source, 'gemini-web picker')
  assert.deepEqual(one.models.map(model => [model.id, model.display_name, model.efforts, model.fast, model.hidden]), [['4-hydrogen', '4 Hydrogen', [], false, false], ['4-neon', '4 Neon', [], false, false]])
  assert.deepEqual([one.efforts, one.defaultModel, one.fastUnavailable], [[], '4-hydrogen', null])
  assert.equal(reads, 1)
  for (const harnesses of [null, ['claude', 'codex']]) {
    const denied = new LiveModelCatalog({ client, harnesses, geminiWeb: () => port })
    await assert.rejects(denied.forHarness('gemini-web'), { code: 'MODEL_HARNESS_INVALID' })
    await assert.rejects(denied.list('gemini-web'), { code: 'MODEL_HARNESS_INVALID' })
  }
  await assert.rejects(allowed.list('nonsense'), { code: 'MODEL_HARNESS_INVALID' })
  assert.equal(reads, 1)
  // attached later by the parent, as application-services does
  const late = new LiveModelCatalog({ client, harnesses: ['gemini-web'] })
  await assert.rejects(late.forHarness('gemini-web'), { code: 'MODEL_CATALOG_UNAVAILABLE' })
  late.attachGeminiWeb(() => port)
  assert.equal((await late.forHarness('gemini-web')).models.length, 2)
  assert.ok(ModelCatalogError)
})

test('model catalog: a signed-out picker is unavailable with a login message, and a malformed answer is invalid, never an empty list', async () => {
  const { LiveModelCatalog } = await import('../src/model-catalog.mjs')
  const make = listModels => new LiveModelCatalog({ client: () => { throw new Error('no Aiterm') }, harnesses: ['gemini-web'], geminiWeb: { listModels } })
  await assert.rejects(make(async () => { throw Object.assign(new Error('GEMINI_WEB_AUTH_REQUIRED'), { code: 'GEMINI_WEB_AUTH_REQUIRED' }) }).forHarness('gemini-web'),
    { code: 'MODEL_CATALOG_UNAVAILABLE', message: /Gemini Webにログインしてください/u })
  for (const bad of [{ models: [] }, { models: [{ id: 'a', efforts: [] }] }, { models: [{ id: 'a', label: 'A', efforts: 'x' }] }, null])
    await assert.rejects(make(async () => bad).forHarness('gemini-web'), { code: 'MODEL_CATALOG_INVALID' })
})

test('run receives the Bot\'s live model and runtimeMode (no reasoningEffort); a Bot with no model, or the retired placeholder id, leaves the picker alone', async () => {
  const f = fixture()
  await f.transport.notify({ ...bot, model: '4-neon', reasoningEffort: 'high', runtimeMode: 'supervised' }, 'hello', {})
  await f.transport.idle(bot.id)
  await f.transport.notify({ ...bot }, 'again', {})
  await f.transport.idle(bot.id)
  await f.transport.notify({ ...bot, model: 'gemini-web', runtimeMode: 'turbo' }, 'placeholder', {})
  await f.transport.idle(bot.id)
  const [first, second, third] = f.calls
  assert.deepEqual([first.model, first.runtimeMode, 'reasoningEffort' in first], ['4-neon', 'supervised', false])
  assert.deepEqual([second.model, second.runtimeMode, 'model' in second], [undefined, 'turbo', false])
  assert.deepEqual([third.runtimeMode, 'model' in third], ['turbo', false])
})

test('cold page: signed out only after more than 3 s with no event still waits (BOT_AWAITING_USER), never a delivery failure', async () => {
  const f = fixture({ run: async () => { await new Promise(resolve => setTimeout(resolve, 3200)); throw Object.assign(new Error('x'), { code: 'GEMINI_WEB_AUTH_REQUIRED' }) } })
  await assert.rejects(f.transport.notify(bot, 'hello', {}), { code: 'BOT_AWAITING_USER' })
  assert.equal(f.transport.seatLaunch(bot.id).code, 'GEMINI_WEB_LOGIN')
})
test('the port\'s sent event is the acceptance point: a login lost after it fails visibly, not queued', async () => {
  const f = fixture({ run: async ({ emit }) => { emit({ kind: 'sent' }); throw Object.assign(new Error('x'), { code: 'GEMINI_WEB_AUTH_REQUIRED' }) } })
  const statuses = []
  await f.transport.notify(bot, 'go', { onStatus: s => statuses.push(s) })
  await f.transport.idle(bot.id).catch(() => {})
  assert.equal(statuses.at(-1), 'failed')
  assert.equal(f.queued.length, 0)
  assert.equal(f.ingested.length, 1, 'sent is not a chat line; only the turn-end envelope is ingested')
})
test('login lost AFTER the first event: the turn fails visibly (never queued, never sent twice); the login notice is shown', async () => {
  const f = fixture({ run: async ({ emit }) => {
    emit({ kind: 'tool_use', id: 't1', name: 'sendmessage', input: {} }); emit({ kind: 'tool_result', id: 't1', output: 'sent' })
    throw Object.assign(new Error('logged out'), { code: 'GEMINI_WEB_AUTH_REQUIRED' })
  } })
  const statuses = []
  await f.transport.notify(bot, 'go', { onStatus: s => statuses.push(s) })
  await f.transport.idle(bot.id).catch(() => {})
  assert.equal(statuses.at(-1), 'failed')
  assert.equal(f.calls.length, 1)
  assert.equal(f.queued.length, 0, 'not requeued')
  assert.equal(f.transport.seatLaunch(bot.id).code, 'GEMINI_WEB_LOGIN')
})

test('model / effort / fast change of a gemini-web seat configures nothing in Aiterm; a wake launches nothing', async () => {
  const f = fixture()
  const result = await f.transport.reconfigureNow(bot, { ...bot, model: 'gemini-web', reasoningEffort: null, fastMode: true }, { reapply: true }, false)
  assert.equal(result.mode, 'configure')
  assert.equal(await f.transport.wakeNow(bot, {}), f.transport.session(bot))
  assert.deepEqual(f.aiterm, [])
})

test('member deletion: the driver is stopped, the login notice is dropped, and no Aiterm session is closed', async () => {
  const stopped = []
  const f = fixture({ ready: { state: 'login_required', notice: 'x' }, stop: async botId => { stopped.push(botId) } })
  await assert.rejects(f.transport.notify(bot, 'hi', {}), { code: 'BOT_AWAITING_USER' })
  assert.ok(f.transport.seatLaunch(bot.id))
  await f.transport.stop(bot, undefined, { allSessions: true })
  assert.deepEqual(stopped, [bot.id])
  assert.equal(f.transport.seatLaunch(bot.id), null)
  assert.deepEqual(f.aiterm, [])
})

test('browser-runtime restart hold: a gemini-web delivery is refused as BOT_UPDATE_HOLD not_started before anything is typed, then runs once released', async () => {
  const { transport, calls } = fixture()
  let held = true
  transport.geminiWebSeats.assertBrowserInput = () => { if (held) throw Object.assign(new Error('BOT_UPDATE_HOLD'), { code: 'BOT_UPDATE_HOLD', status: 503, effect: 'not_started' }) }
  await assert.rejects(transport.notify(bot, 'hello', {}), { code: 'BOT_UPDATE_HOLD', effect: 'not_started' })
  assert.equal(calls.length, 0)
  held = false
  await transport.notify(bot, 'hello', {}); await transport.idle(bot.id)
  assert.equal(calls.length, 1)
})

test('BR-N2: interruptMany on a gemini-web seat resolves only after the stopped turn has cleared tails and running, so a drain cannot meet SEAT_TURN_RUNNING', async () => {
  let release
  const { transport, calls } = fixture({ run: ({ signal }) => new Promise((resolve, reject) => { release = () => reject(Object.assign(new Error('abort'), { code: 'ABORT_ERR' })); signal.addEventListener('abort', release) }), stop: async () => {} })
  const first = transport.notify(bot, 'long', {}).catch(error => error)
  while (!calls.length) await new Promise(resolve => setTimeout(resolve, 5))
  assert.ok(transport.geminiWebSeats.tails.has(bot.id))
  await transport.interruptMany([bot])
  assert.equal(transport.geminiWebSeats.tails.has(bot.id), false)
  assert.equal(transport.geminiWebSeats.running.has(bot.id), false)
  await first
})

// update-hold.md H11 (img03, 2026-12-19): a Body update stops a running turn; it ends stopped with the update notice (no delivery_error survives on a stopped row), never BOT_DELIVERY_FAILED, and the stop returns only after the stopped status is saved.
test('H11: interruptMany with reason update ends the turn stopped, says a BellTeam update interrupted it, files no failure, and returns after the stopped status', async () => {
  let release
  const { transport, calls } = fixture({ run: ({ signal }) => new Promise((resolve, reject) => { release = () => reject(Object.assign(new Error('abort'), { code: 'ABORT_ERR' })); signal.addEventListener('abort', release) }), stop: async () => {} })
  const statuses = [], words = [], reports = []
  transport.reportError = error => reports.push(error)
  const first = transport.notify(bot, 'long', { onStatus: s => statuses.push(s), onInterim: w => { words.push(...w.map(item => item.text)) } }).catch(error => error)
  while (!calls.length) await new Promise(resolve => setTimeout(resolve, 5))
  await transport.interruptMany([bot], { reason: 'update' })
  assert.equal(statuses.at(-1), 'stopped', 'the stopped status is saved before the stop returns')
  assert.ok(!statuses.includes('failed'))
  assert.equal(words.length, 1)
  assert.match(words[0], /BellTeamの更新/)
  assert.deepEqual(reports, [])
  await first
})

// stuck-running (2026-12-20): 'running' is reported at the port's first event, never before port.run, so a pre-send login refusal leaves no 'running' for the receipt to count as started (it stays queued).
test('a login refusal before the port sent anything reports no running status and names the seat; a turn that sent reports running before delivered', async () => {
  const refused = fixture({ run: async () => { throw Object.assign(new Error('auth'), { code: 'GEMINI_WEB_AUTH_REQUIRED' }) } })
  const statuses = []
  await assert.rejects(refused.transport.notify(bot, 'hi', { durableReceipt: true, onStatus: s => statuses.push(s) }), { code: 'BOT_AWAITING_USER', effect: 'not_started', message: new RegExp(bot.id) })
  assert.deepEqual(statuses, [], 'no running before the first event: the receipt keeps the row queued')
  const sent = fixture({ run: async ({ emit }) => { emit({ kind: 'sent' }); return { text: 'ok' } } })
  const seen = []
  await sent.transport.notify(bot, 'hi', { onStatus: s => seen.push(s) })
  await sent.transport.idle(bot.id)
  assert.deepEqual(seen, ['running', 'delivered'])
})

// BugHub 7681ba25 r33: the driver's stop aborts port.run before port.stop resolves, so the turn threw BOT_STOPPED while the job was not yet marked stopped and a tracking failure was filed.
test('a deliberate stop that aborts the run before port.stop resolves ends stopped and files no tracking failure; a real failure after acceptance still files', async () => {
  let abort, entered
  const f = fixture({ run: ({ signal, emit }) => new Promise((resolve, reject) => { emit({ kind: 'sent' }); entered = true; signal.addEventListener('abort', () => reject(Object.assign(new Error('abort'), { code: 'ABORT_ERR' }))); abort = () => reject(Object.assign(new Error('abort'), { code: 'ABORT_ERR' })) }),
    stop: async () => { abort(); await new Promise(resolve => setTimeout(resolve, 20)) } })
  const reports = [], statuses = []
  f.transport.reportError = report => reports.push(report)
  const turn = f.transport.notify(bot, 'long', { onStatus: s => statuses.push(s) }).catch(error => error)
  while (!entered) await new Promise(resolve => setTimeout(resolve, 5))
  await f.transport.interruptMany([bot])
  await turn
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(statuses.at(-1), 'stopped')
  assert.deepEqual(reports, [])
  // A genuine post-acceptance failure (the run raised something other than a stop) still files.
  const g = fixture({ run: async ({ emit }) => { emit({ kind: 'sent' }); throw Object.assign(new Error('cdp'), { code: 'BROWSER_CDP_CLOSED' }) } })
  const filed = []
  g.transport.reportError = report => filed.push(report)
  await g.transport.notify(bot, 'x', {}).catch(() => {})
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(filed.length, 1)
  assert.match(filed[0].diagnostic_log, /BROWSER_CDP_CLOSED/)
})


// execution/fork.md "gemini-web" (GF-03): a fork runs in the port with mode 'fork', never touching the main's turn state.
const forkBot = { id: 'bot-gw', session: 'bot-gw', harness: 'gemini-web', project: '/tmp/bot-gw', projectRoot: '/tmp/bot-gw' }

function forkFixture({ ready = { state: 'ready' }, run } = {}) {
  const calls = [], stops = []
  const client = new AitermClient()
  client.client = { async callTool() { throw new Error('no Aiterm for a gemini-web seat') } }
  const port = { ready: () => ready, watch: () => () => {}, run: async request => { calls.push(request); return run ? run(request) : { text: 'ok' } }, stop: async id => { stops.push(id) } }
  const ingested = []
  const transport = new AitermTransport({ client, geminiWebSeat: port, seatStream: { cursor: async () => null, ingest: async e => { ingested.push(e); return { status: 'stored' } } }, handoffContext: async () => '' })
  return { transport, calls, stops, ingested }
}
const forkIdle = transport => new Promise(resolve => setImmediate(resolve)).then(() => transport.geminiWebSeats.forkRuns.size && Promise.all([...transport.geminiWebSeats.forkRuns.values()].map(run => run.ended)))

test('a fork runs mode fork with its session name, resolves at sent and relays answer then delivered', async () => {
  let release
  const { transport, calls, ingested } = forkFixture({ run: async ({ emit }) => { emit({ kind: 'sent' }); await new Promise(resolve => { release = resolve }); return { text: 'forked answer' } } })
  const statuses = [], answers = []
  const result = await transport.forkInquiry(forkBot, 'ask', { forkId: 'f1', onStatus: s => statuses.push(s), onAnswer: t => answers.push(t) })
  assert.equal(result.delivery, 'running'); assert.equal(result.forkId, 'f1')
  assert.equal(calls[0].mode, 'fork'); assert.match(calls[0].sessionName, /-fork-[0-9a-f]{12}$/u)
  assert.deepEqual(transport.forkSeat(calls[0].sessionName), { botId: forkBot.id, forkId: 'f1' })
  assert.equal(transport.geminiWebSeats.tails.size + transport.geminiWebSeats.running.size + transport.geminiWebSeats.streams.size, 0)
  release(); await forkIdle(transport)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(statuses, ['running', 'delivered']); assert.deepEqual(answers, ['forked answer'])
  assert.equal(transport.forkSeat(calls[0].sessionName), null); assert.deepEqual(ingested, [])
})

test('a login wait before sent is a 409 not_started refusal and registers nothing', async () => {
  const { transport } = forkFixture({ ready: { state: 'login_required' } })
  await assert.rejects(transport.forkInquiry(forkBot, 'ask', { forkId: 'f2' }), error => error.code === 'BOT_AWAITING_USER' && error.status === 409 && error.effect === 'not_started')
  const lost = forkFixture({ run: async () => { throw Object.assign(new Error('x'), { code: 'GEMINI_WEB_AUTH_REQUIRED' }) } })
  await assert.rejects(lost.transport.forkInquiry(forkBot, 'ask', { forkId: 'f3' }), error => error.status === 409 && error.effect === 'not_started')
  assert.equal(lost.transport.activity.forks.size, 0)
})

test('a failure after sent reports FORK_FAILED and clears the registry', async () => {
  const { transport } = forkFixture({ run: async ({ emit }) => { emit({ kind: 'sent' }); throw Object.assign(new Error('x'), { code: 'GEMINI_WEB_SELECTOR_BROKEN' }) } })
  const failed = []
  await transport.forkInquiry(forkBot, 'ask', { forkId: 'f4', onStatus: (s, detail) => { if (s === 'failed') failed.push(detail) } })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(failed[0].code, 'FORK_FAILED'); assert.equal(failed[0].reason, 'GEMINI_WEB_SELECTOR_BROKEN')
  assert.equal(transport.activity.forks.size, 0)
})

test('an Owner stop leaves a fork running; an update stop aborts it and waits for its cleanup', async () => {
  const { transport } = forkFixture({ run: ({ emit, signal }) => { emit({ kind: 'sent' }); return new Promise((_, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('a'), { code: 'ABORT_ERR' })))) } })
  await transport.forkInquiry(forkBot, 'ask', { forkId: 'f5', onStatus: () => {} })
  await transport.interruptMany([forkBot])
  assert.equal(transport.activity.forks.size, 1)
  await transport.interruptMany([forkBot], { reason: 'update' })
  assert.equal(transport.activity.forks.size, 0)
})


test('IT-01: the image tray opens at a main turn, flushes after delivered with the seat free, discards on failure, and a fork never opens it', async () => {
  const log = []
  const f = fixture({ run: async ({ mode }) => { if (mode === 'main' && f.fail) throw Object.assign(new Error('x'), { code: 'GEMINI_WEB_SELECTOR_BROKEN' }); return { text: 'ok' } } })
  f.transport.geminiWebSeats.imageTray = { beginTurn: id => { log.push('begin'); return 7 },
    flushTurn: async (id, token) => { log.push(['flush', token, f.transport.geminiWebSeats.tails.has(id), f.transport.geminiWebSeats.ends.has(id)]); throw new Error('send failed') },
    discardTurn: async (id, token) => { log.push(['discard', token]) }, forget: async id => { log.push('forget') } }
  const statuses = []
  await f.transport.notify(bot, 'hello', { onStatus: s => statuses.push(s) }) // a flush failure must not reject the delivered turn
  await f.transport.idle(bot.id)
  assert.deepEqual(statuses, ['running', 'delivered'])
  assert.deepEqual(log, ['begin', ['flush', 7, false, false]])
  f.fail = true; log.length = 0
  await f.transport.notify(bot, 'again', { onStatus: () => {} }).catch(() => {})
  await f.transport.idle(bot.id)
  assert.deepEqual(log, ['begin', ['discard', 7]])
  log.length = 0
  f.transport.geminiWebSeats.forget(bot.id)
  assert.deepEqual(log, ['forget'])
})


test('r50: the turn report waits for the image follow-up and uses the current turn\'s own onTurnEnd', async () => {
  for (const followUp of ['delivered', 'failed before sent']) {
    let turns = 0
    const f = fixture({ run: async () => { if (++turns === 2 && followUp !== 'delivered') throw Object.assign(new Error('x'), { code: 'GEMINI_WEB_SELECTOR_BROKEN' }); return { text: 'ok' } } })
    f.transport.geminiWebSeats.imageTray = { beginTurn: () => turns, discardTurn: async () => {}, forget: async () => {},
      flushTurn: async () => ({ delivered: turns === 1 ? 4 : 0 }) }
    const first = [], second = []
    await f.transport.notify(bot, 'makes images', { onStatus: () => {}, onTurnEnd: window => first.push(window) })
    await f.transport.idle(bot.id)
    assert.deepEqual(first, [])
    const before = f.transport.geminiWebSeats.reports.get(bot.id)
    await f.transport.notify(bot, 'image follow-up', { onStatus: () => {}, onTurnEnd: window => second.push(window) }).catch(() => {})
    await f.transport.idle(bot.id)
    assert.deepEqual(first, [], 'an earlier delivery\'s callback is never called later')
    assert.equal(second.length, 1, followUp)
    assert.equal(second[0].startedAt, before)
    assert.equal(f.transport.geminiWebSeats.reports.size, 0)
  }
})

test('r50 B4: an Owner turn reports after its tray step, waits for an image follow-up, and a failed one keeps the pending report', async () => {
  let delivered = 0, fail = false
  const f = fixture({ run: async () => { if (fail) throw Object.assign(new Error('x'), { code: 'GEMINI_WEB_SELECTOR_BROKEN' }); return { text: '' } } })
  f.transport.geminiWebSeats.imageTray = { beginTurn: () => 1, discardTurn: async () => {}, forget: async () => {}, flushTurn: async () => ({ delivered }) }
  const settle = async () => { await f.transport.idle(bot.id); await new Promise(resolve => setImmediate(resolve)) }
  const windows = []
  const owner = async () => { await f.transport.turn(bot, 'owner', { onTurnEnd: window => windows.push(window) }).catch(() => {}); await settle() }
  await owner()
  assert.equal(windows.length, 1)
  delivered = 4; windows.length = 0
  await owner()
  assert.deepEqual(windows, [])
  const since = f.transport.geminiWebSeats.reports.get(bot.id)
  delivered = 0; fail = true
  await owner()
  assert.deepEqual(windows, [])
  assert.equal(f.transport.geminiWebSeats.reports.get(bot.id), since)
  fail = false
  await f.transport.notify(bot, 'image follow-up', { onStatus: () => {}, onTurnEnd: window => windows.push(window) })
  await settle()
  assert.equal(windows.length, 1)
  assert.equal(windows[0].startedAt, since)
})

// gemini-web-seat.md "Rate limit and configured fallback".
const NOW = Date.parse('2026-12-24T00:00:00Z')
const limited = resetAt => Object.assign(new Error('limited'), { code: 'GEMINI_WEB_RATE_LIMITED', model: 'carbon', resetAt, notice: 'limit' })

async function limitFixture(t, { run, steps = true }) {
  const home = await mkdtemp(join(tmpdir(), 'bellteam-gw-limit-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  let clock = NOW
  const accounts = new HarnessAccounts({ home, statePath: join(home, 'state.json'), now: () => clock, log: () => {}, timers: { set: () => 1, clear: () => {} } })
  const member = { ...bot, session: bot.id, model: '4-carbon', project: home, projectRoot: home }
  const aiterm = [], runs = [], statuses = [], tray = []
  const client = new AitermClient()
  client.client = { async callTool({ name }) { aiterm.push(name); throw new Error('aiterm stops here') } }
  const transport = new AitermTransport({ client, accounts, resolveBot: () => member, handoffContext: async () => '',
    updateSession: async (id, session) => { member.session = session },
    rateLimitFallback: async () => ({ patterns: steps ? [{ steps: [{ harness: 'gemini-web', model: 'carbon' }, { harness: 'claude', model: 'sonnet' }] }] : [] }),
    geminiWebSeat: { ready: () => ({ state: 'ready' }), watch: () => () => {}, stop: async () => {}, run: async request => { runs.push(request); return run(request, runs.length) } },
    geminiWebImageTray: { beginTurn: () => { tray.push('begin'); return 1 }, flushTurn: async () => {}, discardTurn: async () => { tray.push('discard') }, forget: async () => { tray.push('forget') } } })
  transport.observeForDispatch = async () => ({ exists: false })
  const deliver = () => transport.notify(member, 'go', { durableReceipt: true, onStatus: status => statuses.push(status) })
  return { transport, accounts, member, aiterm, runs, statuses, tray, deliver, advance: ms => { clock += ms } }
}

test('a rate limit before sent queues the delivery, the next one takes the fallback seat, and Gemini returns after resetAt', async t => {
  const resetAt = new Date(NOW + 600_000).toISOString()
  const f = await limitFixture(t, { run: async (request, n) => { if (n === 1) throw limited(resetAt); return { text: 'ok' } } })
  await assert.rejects(f.deliver(), error => error.code === 'BOT_RATE_LIMIT_WAIT' && error.effect === 'not_started' && error.resetAt === new Date(NOW + 2000).toISOString())
  assert.deepEqual(f.statuses, [])
  assert.deepEqual(f.tray, ['begin', 'forget'])
  assert.equal(f.accounts.limitFor('gemini-web', '1st', 'carbon')[0].resetAt, resetAt)
  const row = (await f.accounts.list()).harnesses.find(row => row.harness === 'gemini-web')
  assert.deepEqual(row.slots[0].limits.map(limit => [limit.scope, limit.resetAt]), [['model:carbon', resetAt]])
  assert.deepEqual(row.allLimited, [{ scope: 'model:carbon', earliestResetAt: resetAt }])

  await f.deliver().catch(() => {})
  assert.match(f.member.session, /^bot-gw-1st-fallback/u)
  assert.equal(f.runs.length, 1)
  assert.ok(f.aiterm.length > 0)

  f.advance(600_001)
  await f.deliver()
  assert.equal(f.member.session, 'bot-gw')
  assert.equal(f.runs.length, 2)
})

test('on a fallback session: a wake without a live plan returns to the home name, and the registry review brings an idle seat home after expiry', async t => {
  const resetAt = new Date(NOW + 600_000).toISOString()
  const f = await limitFixture(t, { run: async () => { throw limited(resetAt) } })
  await assert.rejects(f.deliver(), { code: 'BOT_RATE_LIMIT_WAIT' })
  await f.transport.switchAccount(f.member)
  assert.match(f.member.session, /^bot-gw-1st-fallback/u)
  f.advance(600_001)
  await f.transport.reviewAccounts()
  for (let i = 0; i < 50 && f.member.session !== 'bot-gw'; i++) await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(f.member.session, 'bot-gw')

  f.member.session = `bot-gw-1st-fallback${'0'.repeat(32)}`
  f.transport.sessions.set(f.member.id, f.member.session)
  assert.equal(await f.transport.wakeNow(f.member), 'bot-gw')
  assert.equal(f.member.session, 'bot-gw')
})

test('without a fallback step a limited Gemini delivery waits until resetAt and Gemini is not called again', async t => {
  const resetAt = new Date(NOW + 600_000).toISOString()
  const f = await limitFixture(t, { steps: false, run: async () => { throw limited(resetAt) } })
  for (let i = 0; i < 2; i++) await assert.rejects(f.deliver(), error => error.code === 'BOT_RATE_LIMIT_WAIT' && error.resetAt === resetAt)
  assert.equal(f.runs.length, 1)
  assert.equal(f.aiterm.some(name => name === 'agent_launch' || name === 'pty_send'), false)
})

test('a rate limit after sent records one hour and fails the delivery without a resend', async t => {
  const f = await limitFixture(t, { run: async ({ emit }) => { emit({ kind: 'sent' }); throw limited(null) } })
  await f.deliver().catch(() => {})
  await f.transport.idle(f.member.id).catch(() => {})
  assert.equal(f.runs.length, 1)
  assert.equal(f.accounts.limitFor('gemini-web', '1st', 'carbon')[0].resetAt, new Date(NOW + 3_600_000).toISOString())
  assert.equal(f.statuses.at(-1), 'failed')
})

// gemini-web-seat.md "Steer into a running turn": the fake driver holds the main turn open and takes steers like port.steer.
async function steering() {
  const steers = []
  let finish
  const f = fixture({ run: ({ emit }) => { emit({ kind: 'sent' }); return new Promise(resolve => { finish = () => resolve({ text: 'answer' }) }) },
    stop: async () => { for (const steer of steers) steer.reject(Object.assign(new Error('x'), { code: 'GEMINI_WEB_NOT_STEERABLE' })); finish() } })
  f.port.steer = request => new Promise((resolve, reject) => steers.push({ ...request, resolve, reject }))
  const statuses = []
  const main = f.transport.submit(bot, 'first', { onStatus: () => {} })
  await main.accepted
  const send = (extra = {}) => f.transport.submit(bot, 'second', { onStatus: (status, error, tracking, mark) => statuses.push([status, mark?.steered]), durableReceipt: true, ...extra })
  const reached = async () => { while (!steers.length) await new Promise(resolve => setImmediate(resolve)) }
  return { ...f, steers, statuses, main, send, reached, finish: () => finish() }
}

test('steer: a second delivery goes into the running turn and ends delivered as steered, with no second port.run', async () => {
  const f = await steering()
  const second = f.send()
  await f.reached()
  assert.equal(f.steers[0].text, 'second')
  assert.equal(f.transport.queueItems({}).filter(item => item.steered).length, 1)
  f.steers[0].onReady()
  assert.deepEqual(await second.accepted, { delivery: 'steered' })
  f.steers[0].resolve({ delivery: 'steered' })
  await second
  assert.deepEqual(f.statuses, [['running', undefined], ['delivered', true]])
  f.finish(); await f.main
  assert.equal(f.calls.length, 1)
})

test('steer: a stop before the paste leaves the delivery queued, not stopped', async () => {
  const f = await steering()
  const second = f.send()
  second.accepted.catch(() => {})
  await f.reached()
  await f.transport.geminiWebSeats.stop(bot)
  await assert.rejects(second, { code: 'BOT_AWAITING_USER', effect: 'not_started' })
  assert.deepEqual(f.statuses, [])
  assert.equal(f.calls.length, 1)
})

test('steer: a turn that ended before the paste runs the same job as a normal turn', async () => {
  const f = await steering()
  const second = f.send()
  await f.reached()
  f.finish()
  f.steers[0].reject(Object.assign(new Error('x'), { code: 'GEMINI_WEB_NOT_STEERABLE' }))
  while (f.calls.length < 2) await new Promise(resolve => setImmediate(resolve))
  f.finish()
  await second
  assert.equal(f.calls[1].text, 'second')
  assert.deepEqual(f.statuses.map(([status]) => status), ['running', 'delivered'])
})

test('steer: a message with a file attachment keeps the busy refusal', async () => {
  const f = await steering()
  f.transport.imageFiles = async () => []
  const second = f.send({ files: [{ name: 'a.txt' }] })
  second.accepted.catch(() => {})
  await assert.rejects(second, { code: 'BOT_AWAITING_USER' })
  assert.equal(f.steers.length, 0)
  f.finish(); await f.main
})
