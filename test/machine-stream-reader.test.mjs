import assert from 'node:assert/strict'
import test from 'node:test'
import { MachineStreamReaders } from '../src/machine-stream-reader.mjs'

const idle = { state: 'idle', reason: null, pending: [] }
// A scripted stream_read: each step is a result or an Error; after the script the reader is stopped.
function rig(steps, { ingest = async () => ({ status: 'stored' }), saved = null, identity = null, harnessIdentity = false } = {}) {
  const calls = [], sent = []
  let readers
  const client = { async call(name, args) {
    assert.equal(name, 'stream_read')
    calls.push(args)
    const step = steps.shift()
    if (!step) { readers.stop('s1'); return { structuredContent: { launch_id: 'L', lines: [], cursor: 'L:0', state: idle } } }
    if (step instanceof Error) throw step
    return { structuredContent: step }
  } }
  const port = { harnessIdentity, cursor: async () => saved, ingest: async envelope => { sent.push(envelope); return ingest(envelope) } }
  readers = new MachineStreamReaders({ client, port, sleep: async () => {} })
  const done = new Promise(resolve => { const finish = readers.readers.delete.bind(readers.readers); readers.readers.delete = key => { finish(key); resolve() } })
  return { readers, calls, sent, done, start: () => readers.start({ id: 'bot-a' }, 's1', identity) }
}
const read = (lines, cursor, state = idle, launch_id = 'L') => ({ launch_id, lines, cursor, state })

test('a471 stream: lines go to conversation unchanged and the cursor moves only on stored', async () => {
  const r = rig([read(['{"a":1}', '{"b":2}'], 'L:10'), read(['{"c":3}'], 'L:20')])
  r.start(); await r.done
  assert.deepEqual(r.sent.map(e => [e.cursor_from, e.cursor_after, e.lines]), [[null, 'L:10', ['{"a":1}', '{"b":2}']], ['L:10', 'L:20', ['{"c":3}']]])
  assert.deepEqual(r.calls.map(c => c.cursor ?? null), [null, 'L:10', 'L:20'])
  assert.equal(r.sent[0].botId, 'bot-a'); assert.equal(r.sent[0].session, 's1'); assert.equal(r.sent[0].launch_id, 'L')
})

test('a471 stream: resync reads again from the cursor conversation names; an Aiterm stale cursor restarts at the launch start', async () => {
  let first = true
  const r = rig([read(['x'], 'L:5'), read(['y'], 'M:9', idle, 'M'), read(['z'], 'M:12', idle, 'M')], { ingest: async () => first ? (first = false, { status: 'resync', cursor: 'L:1' }) : { status: 'stored' } })
  r.start(); await r.done
  assert.deepEqual(r.calls.map(c => c.cursor ?? null).slice(0, 3), [null, 'L:1', 'M:9'])
  const stale = Object.assign(new Error('aiterm: STREAM_CURSOR_STALE: x'), { aitermResponseReturned: true })
  const s = rig([read(['a'], 'L:5'), stale, read(['b'], 'N:3', idle, 'N')])
  s.start(); await s.done
  assert.deepEqual(s.calls.map(c => c.cursor ?? null).slice(0, 3), [null, 'L:5', null], 'after the stale answer the read starts over')
  assert.equal(s.sent.at(-1).cursor_from, null)
})

test('a471 stream: a state change alone is sent (closes cards), an unchanged state is not, exited ends the reader, a saved cursor is used', async () => {
  const pending = { state: 'blocked', reason: 'unknown_dialog', pending: [{ request_id: 'r1', subtype: 'can_use_tool', tool_name: 'AskUserQuestion' }] }
  const r = rig([read([], 'L:0', pending), read([], 'L:0', pending), read([], 'L:0', idle), read(['bye'], 'L:3', { state: 'exited', reason: null, pending: [] }), read([], 'L:3', idle)],
    { saved: { session: 's1', launch_id: 'L', cursor: 'L:0' } })
  r.start(); await r.done
  assert.deepEqual(r.sent.map(e => [e.lines.length, e.state.state]), [[0, 'blocked'], [0, 'idle'], [1, 'exited']])
  assert.equal(r.calls[0].cursor, 'L:0', 'the stored cursor of the same session')
  assert.equal(r.calls.length, 4, 'nothing is read after exited')
})

test('a471 stream: a drained previous launch hands over to the current launch; a seat without stream tools ends the reader', async () => {
  const exited = { state: 'exited', reason: null, pending: [] }
  const old = (lines, cursor, at_end) => ({ ...read(lines, cursor, exited, 'L'), current_launch_id: 'M', at_end })
  const r = rig([old(['a'], 'L:5', false), old(['b'], 'L:9', true), read(['c'], 'M:3', idle, 'M')])
  r.start(); await r.done
  assert.deepEqual(r.calls.map(c => c.cursor ?? null).slice(0, 3), [null, 'L:5', null], 'once the old launch is drained (at_end) the next read starts at the current launch')
  assert.equal(r.sent.at(-1).launch_id, 'M'); assert.equal(r.sent.at(-1).cursor_from, null)
  const unsupported = Object.assign(new Error('aiterm: STREAM_UNSUPPORTED: not a stream seat'), { aitermResponseReturned: true })
  const u = rig([unsupported]); u.start(); await u.done
  assert.equal(u.calls.length, 1, 'no retry for a seat that has no stream')
})

test('a471 stream: an unreachable read waits and retries from the same cursor, and a vanished seat ends the reader', async () => {
  const r = rig([read(['a'], 'L:1'), new Error('boom'), read(['b'], 'L:2')])
  r.start(); await r.done
  assert.deepEqual(r.calls.map(c => c.cursor ?? null).slice(0, 3), [null, 'L:1', 'L:1'])
  let reads = 0
  const client = { async call() { reads++; throw new Error('no seat') } }
  const readers = new MachineStreamReaders({ client, port: { cursor: async () => null, ingest: async () => ({ status: 'stored' }) }, sleep: async () => {}, gone: async () => true })
  readers.start({ id: 'bot-a' }, 's2')
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(reads, 1); assert.equal(readers.readers.size, 0)
  // no port = no reader
  const none = new MachineStreamReaders({ client, port: null }); none.start({ id: 'bot-a' }, 's3'); assert.equal(none.readers.size, 0)
})

test('a471 reader-resume: stopAll gives up a reader without ingesting the poll that was running, and start replaces a stopped reader', async () => {
  const sent = []
  let readers, calls = 0
  const client = { async call() {
    calls++
    if (calls === 1) { readers.stopAll(); return { structuredContent: { launch_id: 'L', lines: ['late'], cursor: 'L:1', state: idle } } }
    if (calls === 2) return { structuredContent: { launch_id: 'L', lines: ['again'], cursor: 'L:2', state: idle } }
    readers.stop('s1'); return { structuredContent: { launch_id: 'L', lines: [], cursor: 'L:2', state: idle } }
  } }
  readers = new MachineStreamReaders({ client, port: { cursor: async () => null, ingest: async e => (sent.push(e), { status: 'stored' }) }, sleep: async () => {} })
  const finished = () => new Promise(resolve => { const del = readers.readers.delete.bind(readers.readers); readers.readers.delete = key => { del(key); resolve() } })
  let done = finished(); readers.start({ id: 'bot-a' }, 's1'); await done
  assert.deepEqual(sent, [], 'a stopped reader hands nothing to conversation')
  readers.start({ id: 'bot-a' }, 's1') // the resumed engine: no stale entry blocks it
  done = finished(); readers.readers.get('s1') && await done
  assert.deepEqual(sent.map(e => e.lines), [['again']])
})

test('opt-in relay identifies only the exact bound launch and keeps legacy envelopes unchanged', async () => {
  const old = 'a'.repeat(32), current = 'b'.repeat(32)
  const previous = { ...read(['old'], `${old}:3`, idle, old), current_launch_id: current, at_end: true }
  const newRead = read(['current'], `${current}:7`, idle, current)
  const r = rig([previous, newRead], { harnessIdentity: true, identity: { harness: 'codex-machine', launchId: current } })
  r.start()
  await r.done
  assert.deepEqual(r.sent.map(({ launch_id, harness }) => [launch_id, harness]), [[old, null], [current, 'codex-machine']])
  const legacy = rig([newRead], { identity: { harness: 'claude-machine', launchId: current } })
  legacy.start()
  await legacy.done
  assert.equal(Object.hasOwn(legacy.sent[0], 'harness'), false)
  assert.equal(Object.hasOwn(legacy.sent[0], 'current_launch_id'), false)
})

test('released stream identity identifies replay instead of the current launch', async () => {
  const old = 'a'.repeat(32), current = 'b'.repeat(32)
  const previous = { ...read(['old'], `${old}:3`, idle, old), current_launch_id: current, at_end: true,
    vendor: 'claude', harness: 'claude-machine' }
  const next = { ...read(['new'], `${current}:3`, idle, current), vendor: 'codex', harness: 'codex-machine' }
  const r = rig([previous, next], { harnessIdentity: true, identity: { harness: 'codex-machine', launchId: current } })
  r.start()
  await r.done
  assert.deepEqual(r.sent.map(({ launch_id, harness }) => [launch_id, harness]), [[old, 'claude-machine'], [current, 'codex-machine']])
})

test('opt-in relay publishes current launch changes even when a replay has no new lines', async () => {
  const returned = 'a'.repeat(32), current = 'b'.repeat(32)
  const state = { state: 'blocked', pending: [{ request_id: 'same-request' }] }
  const snapshot = { ...read([], `${returned}:3`, state, returned), vendor: 'codex', harness: 'codex-machine' }
  const r = rig([snapshot, { ...snapshot, current_launch_id: returned }, { ...snapshot, current_launch_id: current },
    { ...snapshot, current_launch_id: current }], { harnessIdentity: true })
  r.start()
  await r.done
  assert.deepEqual(r.sent.map(({ launch_id, current_launch_id }) => [launch_id, current_launch_id]),
    [[returned, null], [returned, returned], [returned, current]])
  assert.ok(r.sent.every(envelope => envelope.lines.length === 0 && envelope.state === state))
})

test('ACP relay refreshes an unchanged pending request only for the confirmed current launch', async () => {
  const previous = 'a'.repeat(32), current = 'b'.repeat(32)
  const pending = { state: 'blocked', pending: [{ request_id: '7', method: 'session/request_permission' }] }
  const snapshot = (launch, vendor) => ({ ...read([], `${launch}:3`, pending, launch), vendor, harness: `${vendor}-machine`, current_launch_id: current })
  const replay = snapshot(previous, 'cursor'), active = snapshot(current, 'antigravity')
  const r = rig([replay, replay, active, active, { ...active, state: idle }],
    { harnessIdentity: true, identity: { harness: 'antigravity-machine', launchId: current } })
  r.start(); await r.done
  assert.deepEqual(r.sent.map(e => [e.harness, e.launch_id, e.current_launch_id, e.state.pending.length]), [
    ['cursor-machine', previous, current, 1], ['antigravity-machine', current, current, 1],
    ['antigravity-machine', current, current, 1], ['antigravity-machine', current, current, 0],
  ])
  assert.equal(r.sent[2].cursor_from, r.sent[2].cursor_after)
  const legacy = rig([], { identity: { harness: 'antigravity-machine', launchId: current } })
  legacy.start()
  assert.equal(legacy.readers.readers.size, 0)
})

test('machine-stream resume: repeated rows keep one reader; stop, self-end and stopAll decide what a row may bring back', async () => {
  let release, reads = []
  const client = { call: async (name, args) => { reads.push(args.session_id); return new Promise(resolve => { release = value => resolve({ structuredContent: value }) }) } }
  const port = { cursor: async () => null, ingest: async () => ({ status: 'stored' }) }
  const readers = new MachineStreamReaders({ client, port, sleep: async () => {} })
  const settle = () => new Promise(resolve => setTimeout(resolve, 5))
  const bot = { id: 'bot-a' }, id = launchId => ({ harness: 'claude-machine', launchId: launchId.repeat(32) })
  const offer = (launch, readAt = readers.beginRead()) => readers.resume(bot, 's1', id(launch), readAt)
  const exit = async launch => { release({ launch_id: launch.repeat(32), lines: [], cursor: 'c', state: { state: 'exited', pending: [] } }); await settle() }
  offer('a'); offer('a'); await settle()
  assert.equal(reads.length, 1, 'one reader')
  await exit('a'); readers.stop('s1')
  offer('a'); await settle(); assert.equal(reads.length, 1, 'the ended launch stays ended')
  offer('b'); await settle(); assert.equal(reads.length, 2, 'a new launch after exited-then-stop')
  const before = readers.beginRead()
  readers.stop('s1'); await exit('b')
  offer('c', before); await settle(); assert.equal(reads.length, 2, 'a row read before stop() is stale')
  offer('c'); await settle(); assert.equal(reads.length, 3)
  // start(L2) rebinds while L1's end is still on its way: L1 is marked, so the next L2 row reads L2.
  readers.start(bot, 's1', id('d')); await exit('c')
  offer('d'); await settle(); assert.equal(reads.length, 4)
  readers.stopAll(); offer('e'); await settle(); assert.equal(reads.length, 4, 'closed engine')
  readers.open(); offer('e'); await settle(); assert.equal(reads.length, 5)
  readers.stopAll(); release({ launch_id: 'e', lines: [], cursor: 'c', state: null })
})

test('a saved cursor of a previous launch is drained without waiting; only the current launch is long polled', async () => {
  const exited = { state: 'exited', reason: null, pending: [] }
  const old = (lines, cursor, at_end) => ({ ...read(lines, cursor, exited, 'L'), current_launch_id: 'M', at_end })
  const current = (lines, cursor) => ({ ...read(lines, cursor, idle, 'M'), current_launch_id: 'M', at_end: true })
  const r = rig([old(['tail'], 'L:5', false), old([], 'L:5', true), current(['answer'], 'M:3'), current([], 'M:3')], { saved: { session: 's1', launch_id: 'L', cursor: 'L:2' } })
  r.start(); await r.done
  assert.deepEqual(r.sent.filter(e => e.lines.length).map(e => [e.launch_id, e.lines]), [['L', ['tail']], ['M', ['answer']]])
  assert.deepEqual(r.calls.slice(0, 4).map(c => [c.cursor ?? null, c.wait_ms]), [['L:2', 0], ['L:5', 0], [null, 0], ['M:3', 30000]])
})
