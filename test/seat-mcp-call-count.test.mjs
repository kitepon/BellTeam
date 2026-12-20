import assert from 'node:assert/strict'
import { once } from 'node:events'
import test from 'node:test'
import { createBellTeamServer } from '../src/http-server.mjs'
import { createSeatMcp, SEAT_HEADER } from '../src/seat-mcp.mjs'

// t1m port: seatMcp.callCount(botId) for the gemini-web driver (Gemini Web caps a turn's tool calls).
async function fixture(t) {
  const bots = new Map([['bot-one', { id: 'bot-one' }], ['bot-two', { id: 'bot-two' }]])
  const tools = { registry: { async refresh() {}, get: id => bots.get(id) } }
  const seatMcp = createSeatMcp({ bots, tools, forkSeat: name => /-fork-[0-9a-f]{12}$/u.test(name) ? { botId: 'bot-one', forkId: name } : null })
  const server = createBellTeamServer({ bots, authorize: async () => true, messenger: {}, transport: {}, store: {}, internal: true, seatMcp })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const call = (seat, name, args = {}) => fetch(`http://127.0.0.1:${server.address().port}/mcp`, {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', [SEAT_HEADER]: seat },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) })
  return { seatMcp, call }
}

test('callCount counts every tools/call per resolved Bot seat, failures included, 0 for an unknown seat', async t => {
  const f = await fixture(t)
  assert.equal(f.seatMcp.callCount('bot-one'), 0)
  await f.call('bot-one', 'get_self')
  await f.call('bot-one', 'no_such_tool')
  await f.call('bot-two', 'get_self')
  assert.equal(f.seatMcp.callCount('bot-one'), 2)
  assert.equal(f.seatMcp.callCount('bot-two'), 1)
  assert.equal(f.seatMcp.callCount('bot-unknown'), 0)
  const refused = await f.call('not-a-seat', 'get_self')
  assert.equal(refused.status >= 400, true)
  assert.equal(f.seatMcp.callCount('bot-one'), 2)
})

test('GF-02: a fork counts under its own session name and never moves the main seat count', async t => {
  const f = await fixture(t)
  const forkA = 'bot-one-fork-0123456789ab', forkB = 'bot-one-fork-fedcba987654'
  await f.call('bot-one', 'get_self')
  await f.call(forkA, 'get_self')
  await f.call(forkA, 'no_such_tool')
  await f.call(forkB, 'get_self')
  assert.equal(f.seatMcp.callCount('bot-one'), 1)
  assert.equal(f.seatMcp.callCount(forkA), 2)
  assert.equal(f.seatMcp.callCount(forkB), 1)
  assert.equal(f.seatMcp.callCount('bot-one-fork-000000000000'), 0)
})
