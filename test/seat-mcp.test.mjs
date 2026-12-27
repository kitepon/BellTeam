import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { join } from 'node:path'
import test from 'node:test'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

import { createBellTeamServer } from '../src/http-server.mjs'
import { authHttpStream } from '../src/auth-http-stream.mjs'
import { fakeAuthModule } from './helpers/fake-auth-module.mjs'
import { SEAT_HEADER, SEAT_SESSION_IDLE_MS, SEAT_TOOLS_DIGEST, createSeatMcp, internalApi } from '../src/seat-mcp.mjs'

const registry = () => Object.assign(new Map([['bot-a', { id: 'bot-a', name: 'A' }], ['bot-b', { id: 'bot-b', name: 'B' }]]), { async refresh() {} })

async function listen(t, server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  return `http://127.0.0.1:${server.address().port}`
}

async function internalServer(t, seatMcp, internal = true) {
  return listen(t, createBellTeamServer({ bots: registry(), authorize: async () => true, messenger: {}, transport: {}, store: {}, internal, seatMcp }))
}

async function connect(t, url, seat) {
  const client = new Client({ name: 'test', version: '0' }, { capabilities: {} })
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: seat ? { [SEAT_HEADER]: seat } : {} } }))
  t.after(() => client.close())
  return client
}

test('席の名札ごとに、1つの入口が別のBotとして道具を実行する', async t => {
  const bots = registry()
  const base = await internalServer(t, createSeatMcp({ bots, tools: { registry: bots } }))
  const [a, b] = await Promise.all([connect(t, `${base}/mcp`, 'bot-a'), connect(t, `${base}/mcp`, 'bot-b')])
  assert.ok((await a.listTools()).tools.some(tool => tool.name === 'get_self'))
  const [selfA, selfB] = await Promise.all([a.callTool({ name: 'get_self', arguments: {} }), b.callTool({ name: 'get_self', arguments: {} })])
  assert.equal(JSON.parse(selfA.content[0].text).bot.id, 'bot-a')
  assert.equal(JSON.parse(selfB.content[0].text).bot.id, 'bot-b')
  assert.match(a.getInstructions(), /SEC番号の所見.*bughub_.*BugHubへ記録/u)
})

test('名札が無い・展開されていない・台帳に無い要求は、どちらの入口でも席を決めずに拒む', async t => {
  const bots = registry()
  let relayed = 0
  const upstream = await listen(t, createServer((request, response) => { relayed += 1; response.end('{}') }))
  const base = await internalServer(t, createSeatMcp({ bots, tools: { registry: bots }, callBridge: () => ({ url: `${upstream}/mcp`, open: async () => { relayed += 1; throw new Error('not reached') } }) }))
  for (const path of ['/mcp', '/mcp/call-bridge']) for (const seat of [undefined, '${AITERM_SESSION_ID}', '${env:AITERM_SESSION_ID}', 't1']) {
    const response = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(seat ? { [SEAT_HEADER]: seat } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
    // 403 だと Claude Code が全席共有の needs-auth の控えへ書き、本物の席の接続まで飛ばすので、400 で拒む。
    assert.equal(response.status, 400)
    assert.deepEqual(await response.json(), { error: 'BELLTEAM_SEAT_UNRESOLVED' })
  }
  assert.equal(relayed, 0)
  assert.equal((await fetch(`${base}/mcp`, { headers: { [SEAT_HEADER]: 'bot-a' } })).status, 405)
})

test('公開側の入口ではMCPを開かない', async t => {
  const bots = registry()
  const base = await internalServer(t, createSeatMcp({ bots, tools: { registry: bots } }), false)
  const response = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', [SEAT_HEADER]: 'bot-a' }, body: '{}' })
  assert.equal(response.status, 405)
})

test('通話ブリッジへの中継は認証仲介が合言葉を足し、本体は席の名札を付け直して、応答をそのまま返す', async t => {
  const seen = []
  const upstream = await listen(t, createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    seen.push({ method: request.method, headers: request.headers, body })
    if (request.method === 'DELETE') { response.writeHead(404, { 'content-type': 'application/json' }); return response.end('{"error":"session not found"}') }
    response.writeHead(request.method === 'GET' ? 200 : 201, { 'content-type': request.method === 'GET' ? 'text/event-stream' : 'application/json', 'mcp-session-id': 's1' })
    response.end(request.method === 'GET' ? 'data: hello\n\n' : '{"ok":true}')
  }))
  const module = await fakeAuthModule(t, { upstream })
  const open = authHttpStream({ socket: module.socket, name: 'call-bridge-mcp-bellteam' })
  const bots = registry()
  let target = { url: `${upstream}/mcp`, open }
  const base = await internalServer(t, createSeatMcp({ bots, tools: { registry: bots }, callBridge: () => target }))

  const posted = await fetch(`${base}/mcp/call-bridge`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-11-25', [SEAT_HEADER]: 'bot-a',
      // 席のCLIが付けてきた合言葉と名札は流さない。
      authorization: 'Bearer from-seat', 'x-call-bridge-caller-id': 'bot-b', 'x-other': 'no',
    },
    body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
  })
  assert.equal(posted.status, 201)
  assert.equal(posted.headers.get('mcp-session-id'), 's1')
  assert.deepEqual(await posted.json(), { ok: true })
  assert.equal(seen[0].body, '{"jsonrpc":"2.0","id":1,"method":"tools/list"}')
  assert.equal(seen[0].headers.authorization, 'Bearer secret-token') // added inside the module
  // the seat's own Authorization and caller id never reach the module: this side sends no Authorization and its own caller id
  assert.equal(module.state.requests[0].headers.authorization, undefined)
  assert.equal(module.state.requests[0].headers['X-Call-Bridge-Caller-Id'], 'bot-a')
  assert.equal(module.state.requests[0].path, '/mcp')
  assert.equal(seen[0].headers['x-call-bridge-caller-id'], 'bot-a')
  assert.equal(seen[0].headers['mcp-protocol-version'], '2025-11-25')
  assert.equal(seen[0].headers['x-other'], undefined)
  assert.equal(seen[0].headers['x-bellteam-seat'], undefined)

  // SM09: a GET stream is never relayed; the upstream is not contacted.
  const stream = await fetch(`${base}/mcp/call-bridge`, { headers: { accept: 'text/event-stream', 'mcp-session-id': 's1', [SEAT_HEADER]: 'bot-b' } })
  assert.equal(stream.status, 405)
  assert.equal(stream.headers.get('allow'), 'POST, DELETE')
  assert.equal(seen.length, 1)

  // 通話ブリッジが再起動した後の404は、CLIが初期化し直せるようそのまま返す。
  const gone = await fetch(`${base}/mcp/call-bridge`, { method: 'DELETE', headers: { 'mcp-session-id': 'old', [SEAT_HEADER]: 'bot-a' } })
  assert.equal(gone.status, 404)
  assert.deepEqual(await gone.json(), { error: 'session not found' })

  target = { url: 'http://127.0.0.1:1/mcp', open: authHttpStream({ socket: join(module.directory, 'missing.sock'), name: 'call-bridge-mcp-bellteam' }) }
  const unreachable = await fetch(`${base}/mcp/call-bridge`, { method: 'POST', headers: { 'content-type': 'application/json', [SEAT_HEADER]: 'bot-a' }, body: '{}' })
  assert.equal(unreachable.status, 502)
  assert.deepEqual(await unreachable.json(), { error: 'CALL_BRIDGE_UNREACHABLE' })

  target = null
  assert.equal((await fetch(`${base}/mcp/call-bridge`, { method: 'POST', headers: { [SEAT_HEADER]: 'bot-a' }, body: '{}' })).status, 404)
})

test('上流が応答の途中で切れたら席側の流れも切り、上流の401と認証仲介の断りは502で返す', async t => {
  let mode = 'cut'
  const upstream = await listen(t, createServer((request, response) => {
    if (mode === '401') { response.writeHead(401, { 'www-authenticate': 'Bearer' }); return response.end('{}') }
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.write('data: first\n\n')
    setTimeout(() => response.socket.destroy(), 20)
  }))
  const module = await fakeAuthModule(t, { upstream })
  const bots = registry()
  const base = await internalServer(t, createSeatMcp({ bots, tools: { registry: bots }, callBridge: () => ({ url: `${upstream}/mcp`, open: authHttpStream({ socket: module.socket, name: 'call-bridge-mcp-bellteam' }) }) }))
  const call = () => fetch(`${base}/mcp/call-bridge`, { method: 'POST', headers: { 'content-type': 'application/json', [SEAT_HEADER]: 'bot-a' }, body: '{}' })

  const cut = await call()
  const reader = cut.body.getReader()
  assert.equal(new TextDecoder().decode((await reader.read()).value), 'data: first\n\n')
  await assert.rejects(reader.read())

  mode = '401'
  const denied = await call()
  assert.equal(denied.status, 502)
  assert.equal(denied.headers.get('www-authenticate'), null)
  assert.deepEqual(await denied.json(), { error: 'CALL_BRIDGE_AUTH_FAILED' })

  // the module refuses this caller (no grant): 502, never 401, and its words stay out
  for (const outcome of ['denied', 'unknown-caller', 'not-registered']) {
    module.state.refuse = outcome
    const refused = await call()
    assert.equal(refused.status, 502)
    assert.deepEqual(await refused.json(), { error: 'CALL_BRIDGE_AUTH_FAILED' })
  }
  // the module is busy or failed: unreachable
  module.state.refuse = 'error'
  assert.deepEqual(await (await call()).json(), { error: 'CALL_BRIDGE_UNREACHABLE' })
})

test('中継の流れは届いた分からすぐ流し、本体を止める時に終える', async t => {
  const upstream = await listen(t, createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.write('data: first\n\n')
    // 上流は流れを開いたままにする。
  }))
  const module = await fakeAuthModule(t, { upstream })
  const bots = registry()
  const server = createBellTeamServer({ bots, authorize: async () => true, messenger: {}, transport: {}, store: {}, internal: true,
    seatMcp: createSeatMcp({ bots, tools: { registry: bots }, callBridge: () => ({ url: `${upstream}/mcp`, open: authHttpStream({ socket: module.socket, name: 'call-bridge-mcp-bellteam' }) }) }) })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const response = await fetch(`http://127.0.0.1:${server.address().port}/mcp/call-bridge`, { method: 'POST', body: '{}',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', [SEAT_HEADER]: 'bot-a' } })
  const reader = response.body.getReader()
  assert.equal(new TextDecoder().decode((await reader.read()).value), 'data: first\n\n')
  const closed = new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  assert.equal((await reader.read()).done, true)
  await closed
})

test('本体のAPIが断った時は、符号に続けて案内文を道具の失敗として返す', async () => {
  const refuse = (status, body) => internalApi(4181, async () => ({ ok: false, status, json: async () => body }))
  const busy = 'このBotは先に届いた送信を受け付けている途中で、メッセージは送信されませんでした。少し待ってから送り直してください。'
  await assert.rejects(refuse(409, { error: 'BOT_SEND_BUSY', message: busy }).deliverMessage({ from: 'bot-a' }), { message: `BOT_SEND_BUSY: ${busy}` })
  await assert.rejects(refuse(404, { error: 'BOT_NOT_FOUND' }).deliverMessage({ from: 'bot-a' }), { message: 'BOT_NOT_FOUND' })
  await assert.rejects(refuse(502, {}).deliverMessage({ from: 'bot-a' }), { message: 'HTTP_502' })
})

test('道具が使う本体のAPIは、内部入口の同じ経路を呼ぶ', async () => {
  const calls = []
  const api = internalApi(4181, async (url, init) => {
    calls.push([url, init.method, init.body])
    return { ok: true, json: async () => ({ items: [{ botId: 'bot-a' }, { botId: 'bot-b' }] }) }
  })
  await api.deliverMessage({ from: 'bot-a' })
  assert.deepEqual(await api.listQueued('bot-b'), { items: [{ botId: 'bot-b' }] })
  await api.configure('bot-a', { model: 'm' })
  await api.remove('bot-a')
  assert.deepEqual(calls, [
    ['http://127.0.0.1:4181/api/deliveries/direct', 'POST', '{"from":"bot-a"}'],
    ['http://127.0.0.1:4181/api/queue', 'GET', undefined],
    ['http://127.0.0.1:4181/api/bots/bot-a', 'PATCH', '{"model":"m"}'],
    ['http://127.0.0.1:4181/api/bots/bot-a', 'DELETE', undefined],
  ])
})

// integration README C5 (SM01-SM04, SM06): sessions let a seat that outlives a body restart re-list tools.
test('初期化した席はセッションを持ち、本体の再起動後と別の席のidは404で初期化し直させる', async t => {
  const bots = registry()
  let current = createSeatMcp({ bots, tools: { registry: bots } })
  const base = await listen(t, createBellTeamServer({ bots, authorize: async () => true, messenger: {}, transport: {}, store: {}, internal: true, seatMcp: Object.assign((...args) => current(...args), { close: () => current.close() }) }))
  const client = await connect(t, `${base}/mcp`, 'bot-a')
  const sessionId = client.transport.sessionId
  assert.match(sessionId, /^[0-9a-f-]{36}$/u)
  assert.equal(client.getServerCapabilities().tools.listChanged, true)
  assert.equal(client.getServerCapabilities().experimental['ai.bellteam/tools.v1'].digest, SEAT_TOOLS_DIGEST)
  assert.equal(JSON.parse((await client.callTool({ name: 'get_self', arguments: {} })).content[0].text).bot.id, 'bot-a')
  const post = (seat, id) => fetch(`${base}/mcp`, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list' }),
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18', [SEAT_HEADER]: seat, ...(id ? { 'mcp-session-id': id } : {}) } })
  assert.equal((await post('bot-a', sessionId)).status, 200)
  // SM09: no standalone stream, with or without a session id; the session stays usable by POST.
  const stream = await fetch(`${base}/mcp`, { headers: { accept: 'text/event-stream', 'mcp-session-id': sessionId, [SEAT_HEADER]: 'bot-a' } })
  assert.equal(stream.status, 405)
  assert.equal(stream.headers.get('allow'), 'POST, DELETE')
  assert.equal((await post('bot-a', sessionId)).status, 200)
  // Another seat cannot use the id.
  const foreign = await post('bot-b', sessionId)
  assert.equal(foreign.status, 404)
  assert.equal((await foreign.json()).error.code, -32001)
  // SM04: no id and not initialize = the stateless path of seats connected before sessions.
  assert.equal((await post('bot-b')).status, 200)
  // A body restart: a new handle has no sessions.
  current.close()
  current = createSeatMcp({ bots, tools: { registry: bots } })
  assert.equal((await post('bot-a', sessionId)).status, 404)
  const again = await connect(t, `${base}/mcp`, 'bot-a')
  assert.notEqual(again.transport.sessionId, sessionId)
  assert.ok((await again.listTools()).tools.some(tool => tool.name === 'lattice'))
})

test('6時間要求の無いセッションは、次の初期化で閉じる', async t => {
  const bots = registry()
  let clock = 0
  const base = await internalServer(t, createSeatMcp({ bots, tools: { registry: bots }, now: () => clock }))
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18', [SEAT_HEADER]: 'bot-a' }
  const initialize = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } } }
  // A raw initialize opens no GET stream, so lastSeen stays at the clock of this request.
  const opened = await fetch(`${base}/mcp`, { method: 'POST', headers, body: JSON.stringify(initialize) })
  const sessionId = opened.headers.get('mcp-session-id')
  assert.ok(sessionId)
  clock = SEAT_SESSION_IDLE_MS + 1
  assert.equal((await fetch(`${base}/mcp`, { method: 'POST', headers: { ...headers, [SEAT_HEADER]: 'bot-b' }, body: JSON.stringify(initialize) })).status, 200)
  const response = await fetch(`${base}/mcp`, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }), headers: { ...headers, 'mcp-session-id': sessionId } })
  assert.equal(response.status, 404)
})

// integration README SM10: execution reads whether a remote seat's CLI reached the seat MCP since its route came back.
test('席の名札が決まった要求だけを、その席が入口に来た時刻として覚える', async t => {
  const bots = registry()
  let clock = 1000
  const seatMcp = createSeatMcp({ bots, tools: { registry: bots }, now: () => clock })
  const base = await internalServer(t, seatMcp)
  const post = (path, seat, id) => fetch(`${base}${path}`, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list' }),
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18', ...(seat ? { [SEAT_HEADER]: seat } : {}), ...(id ? { 'mcp-session-id': id } : {}) } })
  assert.equal(seatMcp.seen('bot-a'), null)
  // Unresolved tags and GET (SM09) prove nothing.
  assert.equal((await post('/mcp', 't1')).status, 400)
  assert.equal((await post('/mcp', '${AITERM_SESSION_ID}')).status, 400)
  assert.equal((await fetch(`${base}/mcp`, { headers: { [SEAT_HEADER]: 'bot-a' } })).status, 405)
  assert.equal(seatMcp.seen('t1'), null)
  assert.equal(seatMcp.seen('bot-a'), null)
  // initialize, then a session POST.
  const client = await connect(t, `${base}/mcp`, 'bot-a')
  assert.equal(seatMcp.seen('bot-a'), 1000)
  clock = 2000
  await client.listTools()
  assert.equal(seatMcp.seen('bot-a'), 2000)
  // An SM03 404 counts: that CLI is alive and initializes again by itself. So does the call-bridge path.
  clock = 3000
  assert.equal((await post('/mcp', 'bot-b', 'not-a-session')).status, 404)
  assert.equal(seatMcp.seen('bot-b'), 3000)
  clock = 4000
  await post('/mcp/call-bridge', 'bot-b')
  assert.equal(seatMcp.seen('bot-b'), 4000)
  assert.equal(seatMcp.seen('bot-a'), 2000)
})

// fetch has a 300 s headers deadline, so the default fork POST must not go through it (fork-inquiry.md "Fork wait continuation").
test('the default fork POST avoids fetch and keeps the seat header, body and error text', async t => {
  const seen = []
  let answer = response => { response.writeHead(200, { 'content-type': 'application/json' }); response.end('{"delivery":"running"}') }
  const server = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    seen.push([request.method, request.url, request.headers[SEAT_HEADER.toLowerCase()], request.headers['content-type'], JSON.parse(body)])
    setTimeout(() => answer(response), 20)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('fetch must not carry the fork POST') })
  const api = internalApi(server.address().port, undefined, { executionSource: { sourceSession: 'bot-a' } })
  assert.deepEqual(await api.deliverForkInquiry({ target: 'bot-b' }), { delivery: 'running' })
  assert.deepEqual(seen, [['POST', '/api/deliveries/fork', 'bot-a', 'application/json', { target: 'bot-b', executionSource: { sourceSession: 'bot-a' } }]])
  answer = response => { response.writeHead(503); response.end('{"error":"FORK_UNAVAILABLE","message":"not now"}') }
  await assert.rejects(api.deliverForkInquiry({}), { message: 'FORK_UNAVAILABLE: not now' })
  answer = response => response.socket.destroy()
  await assert.rejects(api.deliverForkInquiry({}), { code: 'ECONNRESET' })
})
