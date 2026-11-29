import assert from 'node:assert/strict'
import test from 'node:test'
import { AitermTransport } from '../src/aiterm-transport.mjs'
import { MachineStreamReaders } from '../src/machine-stream-reader.mjs'

const bot = { id: 'bot-agy-fixture', session: 'bot-agy-fixture', harness: 'antigravity' }
const previous = '448e5839a1b2c3d4e5f60718293a4b5c'
const current = '1ea1f1e4f6e5d4c3b2a1908172635445'
const harness = 'antigravity-machine'
const request = { request_id: '7', method: 'session/request_permission', stream_offset: 0, stream_end: 147 }
const completed = JSON.stringify({ aiterm: 'prompt_completed', prompt_id: 'prompt-001', stop_reason: 'end_turn' })

test('Antigravity relays retained completion and repeats only current pending evidence', async () => {
  const replay = { session_id: bot.session, harness, vendor: 'antigravity', launch_id: previous,
    current_launch_id: current, cursor: 'previous:1', at_end: true, lines: [completed], state: { state: 'exited', pending: [] } }
  const pending = { ...replay, launch_id: current, cursor: 'current:1', lines: [], state: { state: 'blocked', pending: [request] } }
  const steps = [replay, pending, pending, { ...pending, state: { state: 'exited', pending: [] } }]
  const calls = [], ingested = []
  let resolveDone
  const done = new Promise(resolve => { resolveDone = resolve })
  const readers = new MachineStreamReaders({
    client: { async call(tool, args) {
      assert.equal(tool, 'stream_read')
      calls.push(args)
      return { structuredContent: steps.shift() }
    } },
    port: { harnessIdentity: true, cursor: async () => ({ session: bot.session, cursor: 'previous:0' }),
      async ingest(envelope) { ingested.push(envelope); if (ingested.length === 4) resolveDone(); return { status: 'stored' } } },
    gone: async () => { resolveDone(); return true },
  })
  readers.start(bot, bot.session, { harness, launchId: current })
  await done
  readers.stopAll()
  assert.deepEqual(calls.map(args => args.cursor ?? null), ['previous:0', null, 'current:1', 'current:1'])
  assert.deepEqual(ingested.map(row => [row.harness, row.launch_id, row.current_launch_id, row.state.pending.length]), [
    [harness, previous, current, 0], [harness, current, current, 1], [harness, current, current, 1], [harness, current, current, 0],
  ])
  assert.deepEqual(ingested[0].lines, [completed])
  assert.deepEqual(ingested[2].state.pending, [request])
  assert.equal(ingested[2].cursor_from, ingested[2].cursor_after)
})

test('Antigravity permission reply sends a structured native response on its exact launch', async t => {
  const writes = []
  const transport = new AitermTransport({ client: { async call(name, args) {
    assert.equal(name, 'stream_send')
    writes.push(args)
    return { structuredContent: { schema: 'aiterm.stream-send.v1', session_id: bot.session, launch_id: current,
      accepted: 1, consumed: true, items: [{ type: 'response', request_id: request.request_id, input_cursor: 81 }] } }
  } } })
  t.after(() => transport.close())
  const lines = [{ type: 'response', request_id: request.request_id, result: { outcome: { outcome: 'selected', optionId: 'allow_once' } } }]
  const receipt = await transport.streamSendBound(bot, { lines, expected_launch_id: current })
  assert.deepEqual(writes, [{ session_id: bot.session, lines, expected_launch_id: current }])
  assert.equal(receipt.items[0].request_id, request.request_id)
})
