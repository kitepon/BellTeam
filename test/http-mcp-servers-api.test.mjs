import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { createMcpServersApi } from '../src/http-mcp-servers-api.mjs'

const calls = []
const inventory = {
  list: async () => ({ schema: 'x', items: [] }), resync: async () => ({ sync: 'resynced' }),
  add: async body => { calls.push(['add', body]); if (body.id === 'dup') throw Object.assign(new Error('MCP_ID_CONFLICT'), { code: 'MCP_ID_CONFLICT', status: 409 }); return { item: body } },
  remove: async id => { calls.push(['remove', id]); if (id === 'bellteam') throw Object.assign(new Error('MCP_NOT_EDITABLE'), { code: 'MCP_NOT_EDITABLE', status: 403 }); return { removed: id } },
}
async function call(method, path, body, { internal = false, withInventory = true } = {}) {
  const handler = createMcpServersApi({ inventory: withInventory ? inventory : null, internal })
  const request = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]), { method, headers: {} })
  const out = { status: null, body: '', writeHead(status) { this.status = status }, end(text) { this.body = text } }
  const handled = await handler(request, out, new URL('http://x' + path))
  return handled === false ? false : { status: out.status, body: out.body ? JSON.parse(out.body) : null }
}

test('other paths are not handled; the internal (Bot) port is 403 on every route; no inventory is 503', async () => {
  assert.equal(await call('GET', '/api/ratchet-rules'), false)
  for (const [method, path] of [['GET', '/api/mcp-servers'], ['POST', '/api/mcp-servers'], ['DELETE', '/api/mcp-servers/x'], ['POST', '/api/mcp-servers/sync']])
    assert.deepEqual(await call(method, path, undefined, { internal: true }), { status: 403, body: { error: 'MCP_INVENTORY_OWNER_REQUIRED' } })
  assert.equal((await call('GET', '/api/mcp-servers', undefined, { withInventory: false })).status, 503)
})

test('routes: GET 200, POST 201 with the body, 400 on bad JSON, 413 above 64 KiB, 409 and 403 from the inventory, DELETE 200, sync 200, wrong methods 405', async () => {
  assert.equal((await call('GET', '/api/mcp-servers')).status, 200)
  assert.deepEqual(await call('POST', '/api/mcp-servers', { id: 'a' }), { status: 201, body: { item: { id: 'a' } } })
  assert.equal((await call('POST', '/api/mcp-servers', '{bad')).status, 400)
  assert.equal((await call('POST', '/api/mcp-servers', 'x'.repeat(70 * 1024))).status, 413)
  assert.deepEqual(await call('POST', '/api/mcp-servers', { id: 'dup' }), { status: 409, body: { error: 'MCP_ID_CONFLICT' } })
  assert.deepEqual(await call('DELETE', '/api/mcp-servers/a'), { status: 200, body: { removed: 'a' } })
  assert.deepEqual(await call('DELETE', '/api/mcp-servers/bellteam'), { status: 403, body: { error: 'MCP_NOT_EDITABLE' } })
  assert.deepEqual(await call('POST', '/api/mcp-servers/sync'), { status: 200, body: { sync: 'resynced' } })
  assert.equal((await call('PUT', '/api/mcp-servers')).status, 405)
  assert.equal((await call('GET', '/api/mcp-servers/sync')).status, 405)
  assert.equal((await call('POST', '/api/mcp-servers/a')).status, 405)
})
