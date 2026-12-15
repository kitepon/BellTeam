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
