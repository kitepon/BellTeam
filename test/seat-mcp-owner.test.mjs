import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

import { createBellTeamServer } from '../src/http-server.mjs'
import { SEAT_HEADER, createMcpBridgeServer, createSeatMcp } from '../src/seat-mcp.mjs'

const token = 'bridge-secret', sha = createHash('sha256').update(token).digest('hex')
const registry = () => Object.assign(new Map([['bot-a', { id: 'bot-a', name: 'A' }], ['owner', { id: 'owner', name: 'trap' }]]), { async refresh() {} })

async function listen(t, server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.close(); server.closeAllConnections?.() })
  return `http://127.0.0.1:${server.address().port}`
}
async function connect(t, url, headers) {
  const client = new Client({ name: 'test', version: '0' }, { capabilities: {} })
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }))
  t.after(() => client.close())
  return client
}

test('Owner seat: only the Bearer bridge grants it; sendmessage goes out as the Owner, Bot-personal tools are refused', async t => {
  const bots = registry(), sent = [], ran = []
  const messenger = { sendmessage: async input => (sent.push(input), { delivery: 'queued' }) }
  const seatMcp = createSeatMcp({ bots, tools: { registry: bots, messenger, store: {} }, runOwner: operation => (ran.push('owner'), operation()) })
  const base = await listen(t, createMcpBridgeServer({ tokenSha256: sha, seatMcp: () => seatMcp }))
  const owner = await connect(t, `${base}/mcp`, { authorization: `Bearer ${token}`, [SEAT_HEADER]: 'owner' })
  assert.deepEqual((await owner.listTools()).tools.map(tool => tool.name), ['sendmessage', 'list_bots', 'list_messages'])
  assert.deepEqual(JSON.parse((await owner.callTool({ name: 'sendmessage', arguments: { target: 'bot-a', message: 'hi' } })).content[0].text), { delivery: 'queued' })
  assert.deepEqual(sent, [{ from: 'user', target: 'bot-a', message: 'hi' }]); assert.deepEqual(ran, ['owner'])
  assert.ok(JSON.parse((await owner.callTool({ name: 'list_bots', arguments: {} })).content[0].text).bots.some(bot => bot.id === 'bot-a'))
  await assert.rejects(owner.callTool({ name: 'sendmessage', arguments: { target: 'user', message: 'x' } }), /USER_TO_USER_NOT_ALLOWED/u)
  for (const name of ['remember', 'recall_memory', 'revise_memory', 'record_knowledge', 'search_knowledge', 'write_member_doc', 'list_member_docs', 'read_member_doc', 'lattice', 'get_self'])
    await assert.rejects(owner.callTool({ name, arguments: {} }), /OWNER_SEAT_TOOL_REFUSED/u, name)
  assert.equal(sent.length, 1)
  // A Bot seat on the same bridge is still that Bot, not the Owner.
  const bot = await connect(t, `${base}/mcp`, { authorization: `Bearer ${token}`, [SEAT_HEADER]: 'bot-a' })
  assert.ok((await bot.listTools()).tools.some(tool => tool.name === 'get_self'))
  // A wrong token never reaches the seat MCP, owner header or not.
  assert.equal((await fetch(`${base}/mcp`, { method: 'POST', headers: { authorization: 'Bearer wrong', [SEAT_HEADER]: 'owner' }, body: '{}' })).status, 401)
})

test('Owner seat: :4181 loopback refuses the owner header even if a Bot named owner exists', async t => {
  const bots = registry(), sent = []
  const seatMcp = createSeatMcp({ bots, tools: { registry: bots, messenger: { sendmessage: async input => sent.push(input) }, store: {} } })
  const base = await listen(t, createBellTeamServer({ bots, authorize: async () => true, messenger: {}, transport: {}, store: {}, internal: true, seatMcp }))
  const response = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', [SEAT_HEADER]: 'owner' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })
  assert.equal(response.status, 400)
  assert.deepEqual(await response.json(), { error: 'BELLTEAM_SEAT_UNRESOLVED' })
  assert.deepEqual(sent, [])
})
