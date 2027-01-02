import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { PassThrough } from 'node:stream'
import { createInterface } from 'node:readline'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { findUserTool, listUserTools, MANAGED_MCP_IDS, userToolHeaders } from '../src/user-tools.mjs'
import { createUserToolRelay } from '../src/remote-user-tools.mjs'
import { RemoteSeats } from '../src/remote-seats.mjs'

test('U1: each harness file gives names/kinds only; managed, disabled, sse and bad names are skipped', async t => {
  const home = await mkdtemp(join(tmpdir(), 'user-tools-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  await mkdir(join(home, '.codex'), { recursive: true }); await mkdir(join(home, '.grok'), { recursive: true })
  await mkdir(join(home, '.cursor'), { recursive: true })
  await writeFile(join(home, '.claude.json'), JSON.stringify({ mcpServers: {
    bellteam: { type: 'http', url: 'http://127.0.0.1:4181/mcp' }, aiterm: { command: 'aiterm' },
    meta: { command: 'meta-mcp', env: { META_TOKEN: 'private-canary' } }, xarticle: { type: 'http', url: 'http://lan/mcp', headers: { Authorization: 'Bearer private-canary' } },
    legacy: { type: 'sse', url: 'http://lan/sse' }, 'bad name': { command: 'x' } } }))
  await writeFile(join(home, '.codex/config.toml'), [
    '[mcp_servers.bellteam]', 'url = "http://127.0.0.1:4181/mcp"', '',
    '[mcp_servers.meta]', 'command = "meta-mcp"', 'args = ["--a", "b"]', '[mcp_servers.meta.env]', 'META_TOKEN = "private-canary"', '',
    '[mcp_servers.off]', 'command = "true"', 'enabled = false', '',
    '[mcp_servers.typesafe]', 'url = "https://docs.example/mcp"', 'bearer_token_env_var = "TS_TOKEN"', ''].join('\n'))
  await writeFile(join(home, '.grok/config.toml'), '[mcp_servers.meta]\ncommand = "meta-mcp"\nenabled = true\n')
  await writeFile(join(home, '.cursor/mcp.json'), JSON.stringify({ mcpServers: { meta: { command: 'meta-mcp' }, web: { url: 'https://x/mcp' } } }))
  assert.deepEqual(listUserTools('claude-code', home), [{ name: 'meta', kind: 'stdio' }, { name: 'xarticle', kind: 'http' }])
  assert.deepEqual(listUserTools('codex-cli', home), [{ name: 'meta', kind: 'stdio' }, { name: 'typesafe', kind: 'http' }])
  assert.deepEqual(listUserTools('grok', home), [{ name: 'meta', kind: 'stdio' }])
  assert.deepEqual(listUserTools('cursor', home), [{ name: 'meta', kind: 'stdio' }, { name: 'web', kind: 'http' }])
  await mkdir(join(home, '.gemini/config'), { recursive: true })
  await writeFile(join(home, '.gemini/config/mcp_config.json'), JSON.stringify({ mcpServers: { meta: { command: 'meta-mcp', env: { META_TOKEN: 'private-canary' } }, web: { url: 'https://x/mcp' } } }))
  assert.deepEqual(listUserTools('antigravity', home), [{ name: 'meta', kind: 'stdio' }, { name: 'web', kind: 'http' }])
  await mkdir(join(home, '.config/opencode'), { recursive: true })
  await writeFile(join(home, '.config/opencode/opencode.json'), JSON.stringify({ mcp: { servers: {
    meta: { type: 'local', command: ['/bin/meta', 'mcp'], environment: { K: 'private-canary' } }, web: { type: 'remote', url: 'https://w.invalid/mcp' }, bellteam: { type: 'remote', url: 'https://b.invalid/mcp' },
  } } }))
  assert.deepEqual(listUserTools('opencode', home), [{ name: 'meta', kind: 'stdio' }, { name: 'web', kind: 'http' }])
  assert.deepEqual(findUserTool('opencode', 'meta', home).spec, { type: 'local', command: '/bin/meta', args: ['mcp'], env: { K: 'private-canary' } })
  assert.throws(() => listUserTools('unknown-harness', home), { code: 'USER_TOOL_HARNESS_UNSUPPORTED' })
  for (const harness of ['claude', 'codex', 'grok', 'cursor', 'antigravity']) assert.doesNotMatch(JSON.stringify(listUserTools(harness, home)), /private-canary/)
  assert.deepEqual(findUserTool('codex', 'meta', home).spec, { command: 'meta-mcp', args: ['--a', 'b'], env: { META_TOKEN: 'private-canary' } })
  assert.deepEqual(userToolHeaders(findUserTool('codex', 'typesafe', home).spec, { TS_TOKEN: 't' }), { Authorization: 'Bearer t' })
  for (const name of [...MANAGED_MCP_IDS, 'off', 'missing']) assert.throws(() => findUserTool('codex', name, home), { code: 'USER_TOOL_NOT_CONFIGURED' })
  assert.deepEqual(listUserTools('claude', join(home, 'absent')), [])
})

// A fake U2 host: answers initialize and tools/call, records what it received.
function fakeHosts() {
  const started = []
  const spawnHost = (binding, name) => {
    const child = new EventEmitter()
    child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough()
    child.received = []
    child.kill = () => { if (!child.exited) { child.exited = true; child.emit('exit', 0) } }
    createInterface({ input: child.stdin }).on('line', line => {
      const message = JSON.parse(line); child.received.push(message)
      if (message.id === undefined) return
      const result = message.method === 'initialize' ? { protocolVersion: message.params.protocolVersion, capabilities: {}, serverInfo: { name } } : { echo: message.params }
      child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result })}\n`)
    })
    child.stdin.on('finish', () => child.kill())
    started.push({ binding, name, child })
    return child
  }
  return { started, spawnHost }
}
function exchange(relay, binding, name, { method = 'POST', body, headers = {} }) {
  const request = PassThrough.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
  request.method = method; request.headers = headers
  return new Promise(resolve => {
    const response = { writeHead(status, head) { this.status = status; this.head = head }, end(text) { resolve({ status: this.status, headers: this.head, body: text ? JSON.parse(text) : null }) } }
    relay.handle(request, response, binding, name)
  })
}

test('U3: initialize mints a session, calls are relayed, an unknown session is adopted with a self-initialize, DELETE and closeSeat end hosts', async () => {
  const { started, spawnHost } = fakeHosts()
  const relay = createUserToolRelay({ spawnHost, log: () => {} })
  const seat = { sessionName: 'bot-a-1st-x', botId: 'bot-a' }
  const init = await exchange(relay, seat, 'meta', { body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude' } } } })
  assert.equal(init.status, 200); assert.equal(init.body.result.serverInfo.name, 'meta')
  const session = init.headers['mcp-session-id']; assert.match(session, /^[0-9a-f-]{36}$/u)
  assert.equal((await exchange(relay, seat, 'meta', { body: { jsonrpc: '2.0', method: 'notifications/initialized' }, headers: { 'mcp-session-id': session } })).status, 202)
  const call = await exchange(relay, seat, 'meta', { body: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'x' } }, headers: { 'mcp-session-id': session } })
  assert.deepEqual(call.body.result, { echo: { name: 'x' } }); assert.equal(started.length, 1)

  // Body restart (relay state gone): the seat's old session is adopted, initialized by the relay, then the call runs.
  const fresh = createUserToolRelay({ spawnHost, log: () => {} })
  const after = await exchange(fresh, seat, 'meta', { body: { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'y' } }, headers: { 'mcp-session-id': session, 'mcp-protocol-version': '2025-03-26' } })
  assert.equal(after.status, 200); assert.deepEqual(after.body.result, { echo: { name: 'y' } }); assert.equal(after.headers['mcp-session-id'], session)
  const adopted = started.at(-1).child.received
  assert.deepEqual(adopted.map(message => message.method), ['initialize', 'notifications/initialized', 'tools/call'])
  assert.equal(adopted[0].params.protocolVersion, '2025-03-26')

  const freshHost = started.at(-1).child
  // Two parallel calls after a restart share one adopted host (Molly #1529 review).
  const parallel = createUserToolRelay({ spawnHost, log: () => {} })
  const before = started.length
  const [a, b] = await Promise.all([4, 5].map(id => exchange(parallel, seat, 'meta', { body: { jsonrpc: '2.0', id, method: 'tools/call', params: { id } }, headers: { 'mcp-session-id': session } })))
  assert.deepEqual([a.body.result, b.body.result], [{ echo: { id: 4 } }, { echo: { id: 5 } }])
  assert.equal(started.length - before, 1); assert.equal(started.at(-1).child.exited, undefined)
  assert.deepEqual(started.at(-1).child.received.map(message => message.method), ['initialize', 'notifications/initialized', 'tools/call', 'tools/call'])
  parallel.closeSeat(seat.sessionName)
  assert.equal((await exchange(fresh, seat, 'meta', { method: 'DELETE', headers: { 'mcp-session-id': session } })).status, 200)
  assert.equal(freshHost.exited, true); assert.equal(fresh.size(), 0)
  assert.equal((await exchange(fresh, seat, 'meta', { method: 'GET' })).status, 405)

  await exchange(relay, seat, 'xarticle', { body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {} } } })
  assert.equal(relay.size(), 2)
  relay.closeSeat(seat.sessionName)
  assert.equal(relay.size(), 0); assert.equal(started.filter(entry => entry.binding === seat).every(entry => entry.child.exited), true)
})

test('U3: a host that cannot start rejects that request only, with no unhandled rejection, and the next request adopts afresh', async () => {
  let calls = 0
  const unhandled = []
  const listener = reason => unhandled.push(reason)
  process.on('unhandledRejection', listener)
  try {
    const relay = createUserToolRelay({ spawnHost: () => { calls++; throw Object.assign(new Error('BOT_NOT_FOUND'), { code: 'BOT_NOT_FOUND' }) }, log: () => {} })
    const seat = { sessionName: 'bot-gone-1st-x', botId: 'bot-gone' }
    for (const id of [1, 2]) {
      const request = PassThrough.from([Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: {} }))])
      request.method = 'POST'; request.headers = { 'mcp-session-id': 'old-session' }
      await assert.rejects(relay.handle(request, { writeHead() {}, end() {} }, seat, 'meta'), { code: 'BOT_NOT_FOUND' })
    }
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(calls, 2, 'the failed adopt was cleared, so the second request started its own')
    assert.deepEqual(unhandled, [])
  } finally { process.off('unhandledRejection', listener) }
})

test('U3: every host exit destroys its pipes; closeAll stops the hosts and refuses a request still being read', async () => {
  const { started, spawnHost } = fakeHosts()
  const relay = createUserToolRelay({ spawnHost, log: () => {} })
  const seat = { sessionName: 'bot-a-1st-x', botId: 'bot-a' }
  const initialize = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {} } }
  const destroyed = child => [child.stdin, child.stdout, child.stderr].every(pipe => pipe.destroyed)
  await exchange(relay, seat, 'meta', { body: initialize })
  started[0].child.emit('exit', 1) // on its own, not stopped by the relay
  assert.equal(destroyed(started[0].child), true)
  assert.equal(relay.size(), 0)

  await exchange(relay, seat, 'meta', { body: initialize })
  const reading = new PassThrough()
  reading.method = 'POST'; reading.headers = {}
  const refused = new Promise(resolve => relay.handle(reading, { writeHead(status) { this.status = status }, end(text) { resolve({ status: this.status, body: JSON.parse(text) }) } }, seat, 'xarticle'))
  relay.closeAll()
  reading.end(JSON.stringify(initialize))
  assert.deepEqual(await refused, { status: 503, body: { jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'USER_TOOL_EXITED' } } })
  assert.equal(started.length, 2, 'nothing was spawned after closeAll')
  assert.equal(destroyed(started[1].child), true)
  assert.equal(relay.size(), 0)
})

test('U4: prepare adds one http entry per user tool with the seat headers; a list failure still prepares the launch', async () => {
  const make = (list, callerReplace = true) => new RemoteSeats({
    terminals: { connection: { async target(request) { return { terminal: { ref: 't', target: {} }, cwd: request.projectRoot, accountOwner: 'owner' } } }, watch: () => () => {} },
    ingress: { seatCredential: { async issue() { return { url: 'http://127.0.0.1:4183/api/seat-mcp', credentialRef: {} } }, async revoke() {}, async reveal() { return 'secret' } },
      userTools: { list, callerReplace } },
    launchContext: async () => ({ text: 'RULES' }) })
  const bot = { id: 'bot-a', terminalId: 'mac', projectRoot: '/Users/q/app' }
  const args = { harness: 'claude-code', session_name: 'bot-a-1st-x' }
  const ok = await make(async botId => { assert.equal(botId, 'bot-a'); return [{ name: 'meta', kind: 'stdio' }] }).prepare(bot, args, { harness: 'claude-code' })
  const servers = ok.args.mcp_config.mcpServers
  assert.deepEqual(Object.keys(servers), ['meta', 'bellteam', 'call-bridge'])
  assert.deepEqual(servers.meta, { type: 'http', url: 'http://127.0.0.1:4183/api/seat-mcp/user/meta', headers: servers.bellteam.headers })
  // a138: only BellTeam's managed servers knowingly replace a same-name terminal server; user tools never do.
  assert.equal(servers.bellteam.replace, true); assert.equal(servers['call-bridge'].replace, true); assert.equal(Object.hasOwn(servers.meta, 'replace'), false)
  // An older bundled Aiterm (< 0.70.62): exactly today's config, no user tools, no replace key.
  const old = await make(async () => { throw new Error('must not be listed') }, false).prepare(bot, args, { harness: 'claude-code' })
  assert.deepEqual(Object.keys(old.args.mcp_config.mcpServers), ['bellteam', 'call-bridge'])
  assert.equal(Object.hasOwn(old.args.mcp_config.mcpServers.bellteam, 'replace'), false)
  const failed = await make(async () => { throw Object.assign(new Error('USER_TOOL_LIST_FAILED'), { code: 'USER_TOOL_LIST_FAILED' }) }).prepare(bot, args, { harness: 'claude-code' })
  assert.deepEqual(Object.keys(failed.args.mcp_config.mcpServers), ['bellteam', 'call-bridge'])
})

test('U3: concurrent calls with identical caller JSON-RPC ids use distinct wire ids and restore caller id', async () => {
  const seen = []
  const pendingReplies = []
  const relay = createUserToolRelay({
    spawnHost: () => {
      const child = new EventEmitter()
      child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough()
      child.kill = () => { if (!child.exited) { child.exited = true; child.emit('exit', 0) } }
      createInterface({ input: child.stdin }).on('line', line => {
        const message = JSON.parse(line)
        seen.push(message)
        if (message.method === 'initialize') child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-06-18', capabilities: {} } })}\n`)
        else if (message.id !== undefined) pendingReplies.push(() => child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { tag: message.params.tag } })}\n`))
      })
      return child
    },
    log: () => {},
  })
  const binding = { botId: 'bot-a', sessionName: 'bridge:bot-a' }
  const headers = { 'mcp-session-id': 'bridge:bot-a:tool' }
  const p1 = exchange(relay, binding, 'tool', { body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { tag: 'first' } }, headers })
  const p2 = exchange(relay, binding, 'tool', { body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { tag: 'second' } }, headers })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(pendingReplies.length, 2)
  const wireIds = seen.filter(m => m.method === 'tools/call').map(m => m.id)
  assert.notEqual(wireIds[0], wireIds[1], 'wire ids must be distinct')
  pendingReplies.reverse().forEach(fn => fn())
  const [r1, r2] = await Promise.all([p1, p2])
  assert.equal(r1.body.id, 1); assert.equal(r2.body.id, 1)
  assert.deepEqual([r1.body.result, r2.body.result], [{ tag: 'first' }, { tag: 'second' }])
  relay.closeAll()
})

test('U3: readBody enforces maxBodyBytes with 413 and idle TTL stops only idle hosts', async () => {
  let clock = 1000
  const { started, spawnHost } = fakeHosts()
  const relay = createUserToolRelay({ spawnHost, log: () => {}, maxBodyBytes: 64, idleMs: 500, now: () => clock })
  const binding = { botId: 'bot-a', sessionName: 'bridge:bot-a' }
  const headers = { 'mcp-session-id': 'bridge:bot-a:tool' }

  const big = await exchange(relay, binding, 'tool', { body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { pad: 'x'.repeat(100) } }, headers })
  assert.equal(big.status, 413); assert.deepEqual(big.body, { error: 'REQUEST_TOO_LARGE' })

  assert.equal((await exchange(relay, binding, 'tool', { body: { jsonrpc: '2.0', id: 1, method: 'tools/call' }, headers })).status, 200)
  assert.equal(relay.size(), 1)
  clock += 600
  // Next request sweeps the expired host before adopting a fresh one.
  assert.equal((await exchange(relay, binding, 'tool', { body: { jsonrpc: '2.0', id: 2, method: 'tools/call' }, headers })).status, 200)
  assert.equal(started[0].child.exited, true)
  assert.equal(started.length, 2)
  assert.equal(relay.size(), 1)
  relay.closeAll()
})
