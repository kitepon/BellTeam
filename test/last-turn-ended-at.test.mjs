import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AitermTransport } from '../src/aiterm-transport.mjs'
import { CurrentWork } from '../src/current-work.mjs'
import { createExecutionFacade } from '../src/execution-facade.mjs'

// current-work.md "Last turn end": lastTurnEndedAt(botId) = epoch ms of the last transition out of working, null = unknown.
const bot = { id: 'bot-test', session: 'bot-test', harness: 'codex' }, launchId = 'a'.repeat(32), T = 1_800_000_000_000
const seat = (turn = { state: 'running', turn_id: 'turn-a', event_cursor: 10, wait_process: { executable: 'fake', args: [] } }) => ({ session_id: bot.id, launch_id: launchId, harness: 'codex-cli', turn })
const response = (...seats) => ({ _meta: { 'aiterm/seat_turns': { schema: 'aiterm.seat-turns.v1', seats } } })
function fixture(t, options = {}) {
  let rows = [seat()]
  const transport = new AitermTransport({ client: { async call() { return response(...rows) } }, waitProcess: () => new Promise(() => {}), now: () => new Date(T).toISOString(), ...options })
  t.after(() => transport.close())
  return { transport, rows: value => { rows = value } }
}

test('native read: working then idle stamps once at the transition; a steady idle read and a never-working seat stay null', async t => {
  const f = fixture(t), { transport } = f
  assert.equal(transport.lastTurnEndedAt(bot.id), null)
  await transport.seatTurns([bot]); assert.equal(transport.runningState(bot.id), 'working'); assert.equal(transport.lastTurnEndedAt(bot.id), null)
  f.rows([seat({ state: 'idle' })]); await transport.seatTurns([bot])
  assert.equal(transport.lastTurnEndedAt(bot.id), T)
  const other = fixture(t); other.rows([seat({ state: 'idle' })]); await other.transport.seatTurns([bot])
  assert.equal(other.transport.lastTurnEndedAt(bot.id), null)
})

test('Aiterm done for the working turn stamps (completedTurn); an invalidated working seat (stop) stamps when it reads unknown', async t => {
  const done = fixture(t, { waitProcess: async () => ({ schema: 'aiterm.agent-wait-result.v1', outcome: 'done', session_id: bot.id, launch_id: launchId, turn_id: 'turn-a' }) })
  await done.transport.seatTurns([bot]); assert.equal(done.transport.lastTurnEndedAt(bot.id), null)
  await done.transport.waitUntilDone({ wait_process: {} }); assert.equal(done.transport.lastTurnEndedAt(bot.id), T)
  const stopped = fixture(t); await stopped.transport.seatTurns([bot])
  stopped.transport.sessionState.invalidate(bot.id); assert.equal(stopped.transport.lastTurnEndedAt(bot.id), T)
})

test('CurrentWork ended hook: working to idle, own work cleared; not on idle to idle or first read', t => {
  const ended = [], work = new CurrentWork({ ended: id => ended.push(id), monotonic: () => 0 })
  t.after(() => work.close())
  const targets = [{ botId: bot.id, sessionId: bot.id, current: () => true }], read = rows => work.endRead(work.beginRead(targets), { schema: 'aiterm.seat-turns.v1', seats: rows })
  read([seat({ state: 'idle' })]); read([seat({ state: 'idle' })]); assert.deepEqual(ended, [])
  read([seat()]); assert.deepEqual(ended, [])
  read([seat({ state: 'idle' })]); assert.deepEqual(ended, [bot.id])
})

test('a job that sent nothing never stamps; a delivered main turn does; a read-only fork never does; member deletion clears it', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bellteam-last-ended-')), b = { id: 'bot-a', session: 'grok-old', harness: 'grok', project: dir }
  const ok = { async call(name) {
    if (name === 'pty_list') return { content: [{ type: 'text', text: '(セッション無し)' }] }
    if (name === 'pty_send') return { structuredContent: { mode: 'agent_dispatch', event_cursor: 2, wait_process: { executable: '/node', args: ['wait'] } } }
    if (name === 'pty_read') return { structuredContent: { schema: 'aiterm.pty-read-result.v1', mode: 'agent_transcript', text: 'ok' } }
    throw new Error('unexpected ' + name) } }
  const refused = new AitermTransport({ client: { async call(name) { if (name === 'pty_list') return { content: [{ type: 'text', text: '(セッション無し)' }] }; throw new Error('SESSION_NOT_FOUND') } }, handoffContext: async () => '', now: () => new Date(T).toISOString() })
  t.after(() => refused.close())
  await assert.rejects(refused.turn(b, 'hi')); assert.equal(refused.lastTurnEndedAt(b.id), null)
  const sent = new AitermTransport({ client: ok, handoffContext: async () => '', waitProcess: async () => ({ outcome: 'done' }), now: () => new Date(T).toISOString() })
  t.after(() => sent.close())
  await sent.turn(b, 'hi'); assert.equal(sent.lastTurnEndedAt(b.id), T)
  assert.equal(sent.lastTurnEndedAt('bot-fork'), null)
  sent.lastEndedAt.set('bot-x', 1); await sent.stop({ id: 'bot-x', harness: 'gemini-web' }, undefined, { allSessions: true }); assert.equal(sent.lastTurnEndedAt('bot-x'), null)
})

test('a delivered job counts from its admission (not its creation) and clears when released', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bellteam-working-since-')), b = { id: 'bot-a', session: 'grok-old', harness: 'grok', project: dir }
  let ms = T, finish, issued
  const waiting = new Promise(resolve => { issued = resolve })
  const transport = new AitermTransport({ handoffContext: async () => '', now: () => new Date(ms).toISOString(),
    waitProcess: () => new Promise(resolve => { finish = resolve; issued() }),
    client: { async call(name) {
      if (name === 'pty_list') return { content: [{ type: 'text', text: '(セッション無し)' }] }
      if (name === 'pty_send') return { structuredContent: { mode: 'agent_dispatch', event_cursor: 2, wait_process: { executable: '/node', args: ['wait'] } } }
      return { structuredContent: { schema: 'aiterm.pty-read-result.v1', mode: 'agent_transcript', text: 'ok' } } } } })
  t.after(() => transport.close())
  const turn = transport.turn(b, 'hi'); await waiting
  ms += 5_000; await transport.seatTurns([b])
  assert.equal(transport.workingSince(b.id), T)
  finish({ outcome: 'done' }); await turn
  assert.equal(transport.workingStartedAt.has(b.id), false)
})

test('a gemini-web turn unwinding stamps through onWork only once running is cleared', t => {
  const { transport } = fixture(t, { client: { async call() { return response() } } }), seats = transport.geminiWebSeats
  seats.running.add('gw'); seats.onWork('gw'); assert.equal(transport.lastTurnEndedAt('gw'), null)
  seats.running.delete('gw'); seats.onWork('gw'); assert.equal(transport.lastTurnEndedAt('gw'), T)
})

test('facade: an older engine, a throwing engine or a mid-exchange controller answers null; a number passes through', () => {
  const wire = getController => createExecutionFacade({ getController, client: {}, membersAdmission: {}, requestStop() {}, watchQueue: () => () => {} }).transport.lastTurnEndedAt
  assert.equal(wire(() => ({ dispatch() {}, close() {}, project: () => 42 }))('b'), 42)
  assert.equal(wire(() => ({ dispatch() {}, close() {}, project: () => undefined }))('b'), null)
  assert.equal(wire(() => ({ dispatch() {}, close() {}, project: () => { throw new Error('unsupported') } }))('b'), null)
  assert.equal(wire(() => null)('b'), null)
})
