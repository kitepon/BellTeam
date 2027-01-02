import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'

import { createMcpBridgeServer, mcpBridgeConfig } from '../src/seat-mcp.mjs'

const token = 'bridge-secret', sha = createHash('sha256').update(token).digest('hex')

test('bridge config: off unless set, invalid settings stay off', () => {
  assert.equal(mcpBridgeConfig({}), null)
  assert.deepEqual(mcpBridgeConfig({ BELLTEAM_MCP_BRIDGE_PORT: '4190', BELLTEAM_MCP_BRIDGE_TOKEN_SHA256: sha }), { port: 4190, tokenSha256: sha })
  for (const env of [{ BELLTEAM_MCP_BRIDGE_PORT: '4190' }, { BELLTEAM_MCP_BRIDGE_TOKEN_SHA256: sha },
    { BELLTEAM_MCP_BRIDGE_PORT: '0', BELLTEAM_MCP_BRIDGE_TOKEN_SHA256: sha }, { BELLTEAM_MCP_BRIDGE_PORT: '4190', BELLTEAM_MCP_BRIDGE_TOKEN_SHA256: 'abc' }])
    assert.deepEqual(mcpBridgeConfig(env), { invalid: true })
})

test('bridge: Bearer sha256 gate, /mcp only, seat header forwarded, authorization stripped', async t => {
  const seen = []
  const server = createMcpBridgeServer({ tokenSha256: sha, seatMcp: () => (request, response, url) => {
    seen.push({ path: url.pathname, seat: request.headers['x-bellteam-seat'], authorization: request.headers.authorization })
    response.writeHead(200, { 'content-type': 'application/json' }); response.end('{"ok":true}')
  } })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }))
  const call = (path, headers) => fetch(`http://127.0.0.1:${server.address().port}${path}`, { method: 'POST', headers, body: '{}' })
  assert.equal((await call('/mcp', { 'x-bellteam-seat': 'bot-aa' })).status, 401)
  assert.equal((await call('/mcp', { authorization: 'Bearer wrong', 'x-bellteam-seat': 'bot-aa' })).status, 401)
  assert.equal((await call('/mcp', { authorization: `Basic ${token}` })).status, 401)
  assert.equal((await call('/api/seat-mcp', { authorization: `Bearer ${token}` })).status, 404)
  assert.equal((await call('/mcp/call-bridge', { authorization: `Bearer ${token}` })).status, 404)
  assert.deepEqual(seen, [])
  const ok = await call('/mcp', { authorization: `Bearer ${token}`, 'x-bellteam-seat': 'bot-aa' })
  assert.equal(ok.status, 200)
  assert.deepEqual(seen, [{ path: '/mcp', seat: 'bot-aa', authorization: undefined }])
})

test('bridge: /mcp/user/<name> resolves bot/clone to bridge:<botId>, refuses owner and *-fork-* deterministically', async t => {
  const relayed = []
  let forkQueries = 0
  const bots = new Set(['bot-aa', 'bot-lib'])
  const cloneSeat = async name => name === 'bot-lib-clone-0123456789ab'
    ? { botId: 'bot-lib', cloneId: 'c1', cloneNumber: 1, taskKeys: [], cloneDir: '/tmp/c1' }
    : null
  const forkSeat = async () => { forkQueries++; return { botId: 'bot-aa', forkId: 'f1' } }
  const userTools = {
    handle: (request, response, binding, name) => {
      relayed.push({ binding, name, session: request.headers['mcp-session-id'], auth: request.headers.authorization, method: request.method })
      response.writeHead(200, { 'content-type': 'application/json' }); response.end('{"ok":true}')
    },
  }
  const server = createMcpBridgeServer({ tokenSha256: sha, seatMcp: () => { throw new Error('must not hit seatMcp') }, userTools, bots, forkSeat, cloneSeat })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }))
  const call = (path, headers, method = 'POST') => fetch(`http://127.0.0.1:${server.address().port}${path}`, { method, headers, ...(method === 'POST' ? { body: '{}' } : {}) })
  const auth = { authorization: `Bearer ${token}` }

  assert.equal((await call('/mcp/user/tool_1', { 'x-bellteam-seat': 'bot-aa' })).status, 401)
  assert.equal((await call('/mcp/user/bad.name', { ...auth, 'x-bellteam-seat': 'bot-aa' })).status, 404)
  assert.equal((await call('/mcp/user/tool_1', { ...auth, 'x-bellteam-seat': 'bot-aa' }, 'GET')).status, 405)

  const owner = await call('/mcp/user/tool_1', { ...auth, 'x-bellteam-seat': 'owner' })
  assert.equal(owner.status, 400); assert.deepEqual(await owner.json(), { error: 'BELLTEAM_SEAT_UNRESOLVED' })

  const fork = await call('/mcp/user/tool_1', { ...auth, 'x-bellteam-seat': 'bot-aa-fork-0123456789ab' })
  assert.equal(fork.status, 403); assert.deepEqual(await fork.json(), { error: 'FORK_USER_TOOL_NOT_ALLOWED' })
  assert.equal(forkQueries, 0, 'fork refusal must not query forkSeat')

  const missing = await call('/mcp/user/tool_1', { ...auth, 'x-bellteam-seat': 'bot-unknown' })
  assert.equal(missing.status, 400); assert.deepEqual(await missing.json(), { error: 'BELLTEAM_SEAT_UNRESOLVED' })

  assert.equal((await call('/mcp/user/tool_1', { ...auth, 'x-bellteam-seat': 'bot-aa' })).status, 200)
  assert.equal((await call('/mcp/user/tool_1', { ...auth, 'x-bellteam-seat': 'bot-lib-clone-0123456789ab', 'mcp-session-id': 'bridge:custom' })).status, 200)
  assert.equal((await call('/mcp/user/tool_1', { ...auth, 'x-bellteam-seat': 'bot-lib' }, 'DELETE')).status, 200)
  assert.deepEqual(relayed, [
    { binding: { botId: 'bot-aa', sessionName: 'bridge:bot-aa' }, name: 'tool_1', session: 'bridge:bot-aa:tool_1', auth: undefined, method: 'POST' },
    { binding: { botId: 'bot-lib', sessionName: 'bridge:bot-lib' }, name: 'tool_1', session: 'bridge:bot-lib:tool_1', auth: undefined, method: 'POST' },
    { binding: { botId: 'bot-lib', sessionName: 'bridge:bot-lib' }, name: 'tool_1', session: 'bridge:bot-lib:tool_1', auth: undefined, method: 'DELETE' },
  ])
})
