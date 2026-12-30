import assert from 'node:assert/strict'
import { once } from 'node:events'
import test from 'node:test'
import { createBellTeamServer } from '../src/http-server.mjs'
import { createSeatMcp, internalApi, SEAT_HEADER } from '../src/seat-mcp.mjs'
import { callBellTeamTool } from '../src/mcp-tools.mjs'
import { createLatticeFacade } from '../src/lattice-facade.mjs'

const serve = async (t, options) => {
  const server = createBellTeamServer({ authorize: async () => true, messenger: {}, transport: {}, store: {}, ...options })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }))
  return `http://127.0.0.1:${server.address().port}`
}

test('F7: only Owner reads outside /api/rooms use the cached roster', async t => {
  let used
  const bots = Object.assign(new Map(), { refresh: async () => { used = 'refresh' }, readCached: async () => { used = 'cached' } })
  const owner = await serve(t, { bots }), seat = await serve(t, { bots, internal: true })
  for (const [base, method, path, expected] of [
    [owner, 'GET', '/api/bots/bot-a/screen', 'cached'], [owner, 'POST', '/api/bots/bot-a/screen', 'refresh'],
    [owner, 'GET', '/api/rooms', 'refresh'], [owner, 'GET', '/api/rooms/room-a', 'refresh'], [seat, 'GET', '/api/bots/bot-a/screen', 'refresh'],
  ]) {
    used = null
    await (await fetch(base + path, { method })).text()
    assert.equal(used, expected, `${method} ${path}`)
  }
})

test('F46: a cancelled tool call aborts its internal reads and never a write', async t => {
  const sent = []
  const api = internalApi(1, async (url, init) => { sent.push(init); return { ok: true, json: async () => ({ items: [] }) } }, { signal: AbortSignal.abort() })
  await api.listQueued()
  await api.restart('bot-a')
  assert.deepEqual(sent.map(init => 'signal' in init), [true, false])

  // The signal the seat MCP hands to a call is the one the CLI's notifications/cancelled aborts.
  let signal, started
  const running = new Promise(resolve => { started = resolve })
  const bots = new Map([['bot-one', { id: 'bot-one' }]])
  const tools = { registry: { refresh: async () => { started(); await new Promise(resolve => signal.addEventListener('abort', resolve)) }, get: id => bots.get(id), values: () => bots.values() } }
  const base = await serve(t, { bots, internal: true, seatMcp: createSeatMcp({ bots, tools, toolsForSource: (_source, call) => { signal = call.signal; return {} } }) })
  const post = async (body, extra = {}) => fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', [SEAT_HEADER]: 'bot-one', ...extra }, body: JSON.stringify(body) })
  const init = await post({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } })
  await init.text()
  const session = { 'mcp-session-id': init.headers.get('mcp-session-id') }
  void post({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'list_bots', arguments: {} } }, session).then(response => response.text()).catch(() => {})
  await running
  assert.equal(signal.aborted, false)
  await (await post({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 7 } }, session)).text()
  assert.equal(signal.aborted, true)
})

test('F46: memory reads and lattice reads get the cancel signal; a cancelled lattice read files no outage', async () => {
  const seen = []
  const memory = { searchKnowledge: async args => { seen.push(['search', args.signal]) }, recallMemory: async args => { seen.push(['recall', args.signal]) }, recordKnowledge: async args => { seen.push(['record', args.signal]) } }
  const signal = new AbortController().signal
  for (const name of ['search_knowledge', 'recall_memory', 'record_knowledge']) await callBellTeamTool({ name, arguments: name === 'record_knowledge' ? { title: 't', content: 'c' } : { query: 'q' }, from: 'bot-one', registry: Object.assign(new Map([['bot-one', { id: 'bot-one' }]]), { readCached: async () => {} }), memory, signal })
  assert.deepEqual(seen, [['search', signal], ['recall', signal], ['record', undefined]])

  const sent = [], filed = [], abort = new AbortController()
  const lattice = createLatticeFacade({ onUnavailable: value => filed.push(value), controller: { request: (method, params, options) => {
    sent.push(options)
    return new Promise((_, reject) => {
      if (options) options.signal.addEventListener('abort', () => reject(options.signal.reason))
      else reject(new Error('down'))
    })
  } } })
  const read = lattice.run({ from: 'bot-one', projectId: 'p', args: ['status'] }, { signal: abort.signal })
  await new Promise(resolve => setImmediate(resolve)); abort.abort()
  await assert.rejects(read, { name: 'AbortError' })
  await assert.rejects(lattice.run({ from: 'bot-one', projectId: 'p', args: ['todo', 'start'] }, { signal: abort.signal }), { code: 'LATTICE_UNAVAILABLE' })
  assert.equal(sent[0].signal, abort.signal)
  assert.equal(sent[1], undefined)
  assert.equal(filed.length, 1)
})
