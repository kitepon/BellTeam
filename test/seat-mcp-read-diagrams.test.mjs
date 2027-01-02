import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'

import { SEAT_HEADER, createSeatMcp } from '../src/seat-mcp.mjs'
import { createLatticeFacade } from '../src/lattice-facade.mjs'
import { latticeTools } from '../src/lattice/mcp.mjs'

async function listen(t, handler) {
  const server = createServer((req, res) => { handler(req, res, new URL(req.url, 'http://127.0.0.1')) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }))
  return `http://127.0.0.1:${server.address().port}`
}

function parseSseFrames(raw) {
  return raw.split('\n\n')
    .filter(block => block.includes('event: message'))
    .map(block => JSON.parse(block.split('\n').find(line => line.startsWith('data: ')).slice(6)))
}

test('C1: read_diagrams schema is flat and readOnlyHint, DIAGRAM_* refusals skip onUnavailable', async () => {
  const tool = latticeTools.find(item => item.name === 'read_diagrams')
  assert.ok(tool)
  assert.deepEqual(tool.annotations, { readOnlyHint: true })
  assert.deepEqual(tool.inputSchema.required, ['action'])
  assert.equal(Object.hasOwn(tool.inputSchema, 'oneOf'), false)
  assert.equal(Object.hasOwn(tool.inputSchema, 'anyOf'), false)

  let unavailableCalls = 0
  let seenSignal = null
  const facade = createLatticeFacade({
    controller: {
      request: async (method, _params, opts) => {
        assert.equal(method, 'diagrams.read')
        seenSignal = opts?.signal ?? null
        throw Object.assign(new Error('DIAGRAM_REPO_NOT_ALLOWED'), { code: 'DIAGRAM_REPO_NOT_ALLOWED', status: 403 })
      },
    },
    onUnavailable: () => { unavailableCalls++ },
  })
  const controller = new AbortController()
  await assert.rejects(facade.readDiagrams({ action: 'summary', repo: 'other/repo' }, { signal: controller.signal }), { code: 'DIAGRAM_REPO_NOT_ALLOWED' })
  assert.equal(seenSignal, controller.signal)
  assert.equal(unavailableCalls, 0)
})

test('C5: stateless & stateful read_diagrams flush early SSE, keepalive, echo session, count calls, refuse owner, allow fork', async t => {
  const bots = new Map([['bot-a', { id: 'bot-a', harness: 'claude' }]])
  const seen = []
  const seatMcp = createSeatMcp({
    bots,
    forkSeat: name => name === 'bot-a-fork-0123456789ab' ? { botId: 'bot-a', forkId: 'f1' } : null,
    readDiagramsKeepaliveMs: 25,
    readDiagramsTimeoutMs: 500,
    tools: {
      registry: { get: id => bots.get(id), has: id => bots.has(id), readCached: async () => {} },
      lattice: {
        readDiagrams: async (params, opts) => {
          seen.push({ params, hasSignal: Boolean(opts?.signal) })
          await new Promise(resolve => setTimeout(resolve, 45))
          if (params.action === 'check') throw Object.assign(new Error('DIAGRAM_REPO_NOT_ALLOWED'), { code: 'DIAGRAM_REPO_NOT_ALLOWED' })
          return { schema: 'bellteam.read-diagrams.v1', source: 'snapshot' }
        },
      },
    },
  })
  t.after(() => seatMcp.close())
  const base = await listen(t, seatMcp)
  const post = (body, headers = {}) => fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', [SEAT_HEADER]: 'bot-a', ...headers },
    body: JSON.stringify(body),
  })

  // Stateless early SSE (BellTeamMCP)
  const stateless = await post({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_diagrams', arguments: { action: 'summary', project: 'p1' } } })
  assert.equal(stateless.status, 200)
  assert.match(stateless.headers.get('content-type') ?? '', /^text\/event-stream/u)
  const statelessRaw = await stateless.text()
  assert.match(statelessRaw, /: keepalive/u)
  const statelessFrames = parseSseFrames(statelessRaw)
  assert.equal(statelessFrames.length, 1)
  assert.equal(statelessFrames[0].id, 1)
  assert.deepEqual(JSON.parse(statelessFrames[0].result.content[0].text), { schema: 'bellteam.read-diagrams.v1', source: 'snapshot' })
  assert.equal(seatMcp.callCount('bot-a'), 1)

  // Stateful early SSE with mcp-session-id echo
  const init = await post({ jsonrpc: '2.0', id: 10, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } })
  const sessionId = init.headers.get('mcp-session-id')
  assert.ok(sessionId)
  const stateful = await post({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'read_diagrams', arguments: { action: 'check', project: 'p1' } } }, { 'mcp-session-id': sessionId })
  assert.equal(stateful.status, 200)
  assert.equal(stateful.headers.get('mcp-session-id'), sessionId)
  const statefulFrames = parseSseFrames(await stateful.text())
  assert.equal(statefulFrames.length, 1)
  assert.equal(statefulFrames[0].result.isError, true)
  assert.match(statefulFrames[0].result.content[0].text, /DIAGRAM_REPO_NOT_ALLOWED/u)
  assert.equal(seatMcp.callCount('bot-a'), 2)

  // Fork seat allowed and counted under fork session name
  const fork = await post({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'read_diagrams', arguments: { action: 'summary', project: 'p1' } } }, { [SEAT_HEADER]: 'bot-a-fork-0123456789ab' })
  assert.equal(fork.status, 200)
  assert.equal(parseSseFrames(await fork.text())[0].result.isError, undefined)
  assert.equal(seatMcp.callCount('bot-a-fork-0123456789ab'), 1)

  // Owner seat refused
  const ownerRes = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', [SEAT_HEADER]: 'owner' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'read_diagrams', arguments: { action: 'summary' } } }),
  })
  assert.equal(ownerRes.status, 400)
  assert.deepEqual(await ownerRes.json(), { error: 'BELLTEAM_SEAT_UNRESOLVED' })

  assert.equal(seen.every(entry => entry.hasSignal), true)
})

test('C5: timeout race emits single frame and aborts signal', async t => {
  const bots = new Map([['bot-a', { id: 'bot-a', harness: 'claude' }]])
  const seatMcp = createSeatMcp({
    bots,
    readDiagramsKeepaliveMs: 10,
    readDiagramsTimeoutMs: 40,
    tools: {
      registry: { get: id => bots.get(id), has: id => bots.has(id), readCached: async () => {} },
      lattice: {
        readDiagrams: async (_params, { signal }) => {
          await new Promise(resolve => setTimeout(resolve, 100))
          assert.equal(signal.aborted, true)
          return { late: true }
        },
      },
    },
  })
  t.after(() => seatMcp.close())
  const base = await listen(t, seatMcp)
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', [SEAT_HEADER]: 'bot-a' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'read_diagrams', arguments: { action: 'summary' } } }),
  })
  assert.equal(res.status, 200)
  const frames = parseSseFrames(await res.text())
  assert.equal(frames.length, 1)
  assert.equal(frames[0].error.message, 'DIAGRAM_TIMEOUT')
})
