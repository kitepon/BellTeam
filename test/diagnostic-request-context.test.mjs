import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js'
import { Diagnostics, createDiagnosticsAdminServer } from '../src/diagnostics.mjs'
import { createBellTeamServer } from '../src/http-server.mjs'
import { diagnosticRequestContext } from '../src/diagnostic-request-context.mjs'
import { AitermClient } from '../src/aiterm-client.mjs'

test('member-list 500 joins the response to a bounded request and running identities', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-roster-context-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'diagnostics.json')
  const diagnostics = new Diagnostics(file)
  await diagnostics.initialize()
  const body = 'a'.repeat(40)
  const execution = 'b'.repeat(64)
  const members = 'd'.repeat(40)
  let membersAvailable = false
  const server = createBellTeamServer({
    authorize: () => true,
    bots: new Map(),
    store: {},
    diagnostics,
    rosterRuntime: () => ({
      bodySourceCommit: body,
      execution: { available: true, currentVersionId: execution },
      members: { available: membersAvailable, currentVersionId: null, builtinSourceCommit: members },
    }),
    transport: { async runningBots() { throw new McpError(ErrorCode.ConnectionClosed, 'fixture') } },
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const ids = []
    for (let attempt = 0; attempt < 2; attempt++) {
      membersAvailable = attempt === 1
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api/bots?private=query-value`, {
        headers: { 'x-bellteam-request-id': 'untrusted-request-id' },
      })
      assert.equal(response.status, 500)
      assert.deepEqual(await response.json(), { error: 'INTERNAL_ERROR' })
      const requestId = response.headers.get('x-bellteam-request-id')
      assert.match(requestId, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u)
      ids.push(requestId)
      assert.equal(response.headers.get('x-bellteam-diagnostic-occurrence-count'), String(attempt + 1))
      const raw = await readFile(file, 'utf8')
      for (const field of [
        `request_id=${requestId}`, 'http_stage=feature', `body_source_commit=${body}`,
        `execution_identity=release:${execution}`,
        `members_identity=${membersAvailable ? `builtin:${members}` : 'unknown'}`,
        'mcp_connection_error=MCP_CONNECTION_CLOSED',
      ]) assert.ok(raw.includes(field), field)
      assert.match(raw, /request_started_at_ms=[0-9]{13}/u)
      assert.doesNotMatch(raw, /untrusted-request-id|query-value/u)
    }
    assert.notEqual(...ids)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})

test('messages POST失敗をHTTPから管理診断へ渡し、診断原本に本文・query・認証・対象名を含めない', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-http-context-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'diagnostics.json')
  const diagnostics = new Diagnostics(file)
  await diagnostics.initialize()
  const botId = 'private-bot-name'
  const bots = new Map([[botId, { id: botId }]])
  bots.refresh = async () => {}
  let dispatched = 0
  const server = createBellTeamServer({
    authorize: request => request.headers.authorization === 'Bearer synthetic-client-secret',
    bots, diagnostics,
    messenger: { async enqueueUserTurn({ message }) {
      assert.equal(message, 'synthetic-private-body')
      dispatched++
      const error = new Error('synthetic-error-secret')
      error.stack = `${error.stack.split('\n')[0]}\n    at async AitermTransport.dispatch (file://${process.cwd()}/src/aiterm-transport.mjs:607:18)`
      throw error
    } },
  })
  const admin = createDiagnosticsAdminServer({ diagnostics, key: 'synthetic-admin-secret' })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  await new Promise(resolve => admin.listen(0, '127.0.0.1', resolve))
  try {
    const url = `http://127.0.0.1:${server.address().port}/api/bots/${botId}/messages?token=synthetic-query-secret`
    assert.equal((await fetch(url, { method: 'POST', body: '{}' })).status, 401)
    assert.equal(diagnostics.list().length, 0)
    const response = await fetch(url, { method: 'POST', headers: { authorization: 'Bearer synthetic-client-secret' }, body: JSON.stringify({ message: 'synthetic-private-body' }) })
    assert.equal(response.status, 500)
    assert.deepEqual(await response.json(), { error: 'INTERNAL_ERROR' })
    assert.equal(dispatched, 1)
    const [row] = await (await fetch(`http://127.0.0.1:${admin.address().port}/api/admin/logs`, { headers: { authorization: 'Bearer synthetic-admin-secret' } })).json()
    assert.notEqual(row.fingerprint, createHash('sha256').update('SERVER_HTTP_500:server').digest('hex'))
    assert.equal(row.report_context.operation, 'message_send')
    assert.deepEqual([row.status, row.severity, row.occurrence_count], ['open', 'high', 1])
    for (const line of ['operation=message_send', 'trigger=unknown', 'request_method=POST', 'request_route=/api/bots/:id/messages', 'expected_result=message_acceptance_response', 'expectation_basis=code_contract', 'actual_result=http_500_response_selected', 'result_basis=server_observation', 'failure_stage=dispatch', 'handling_basis=code_classification', 'screen_observation=not_observed', 'response_delivery=unknown', 'delivery_outcome=unknown']) assert.ok(row.diagnostic_log.split('\n').includes(line), line)
    const persisted = await readFile(file, 'utf8')
    assert.doesNotMatch(persisted, /synthetic-(?:private-body|query-secret|client-secret|admin-secret|error-secret)|private-bot-name/u)
    assert.equal(row.diagnostic_log.includes(process.cwd()), false)
    assert.equal(JSON.parse(persisted)[0].diagnostic_log, row.diagnostic_log)
  } finally {
    await Promise.all([new Promise(resolve => server.close(resolve)), new Promise(resolve => admin.close(resolve))])
  }
})

test('未知のHTTP操作の失敗はoperationを作らずunknownで記録する', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-unknown-context-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const diagnostics = new Diagnostics(join(root, 'diagnostics.json'))
  await diagnostics.initialize()
  const server = createBellTeamServer({
    authorize: () => true, diagnostics,
    bots: { async refresh() { throw new Error('synthetic-private-reason') } },
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    for (const path of ['/api/unknown/private-value', '/api/bots/%2F/messages']) {
      assert.equal((await fetch(`http://127.0.0.1:${server.address().port}${path}?key=synthetic-secret`)).status, 500)
      const [row] = diagnostics.list()
      assert.match(row.diagnostic_log, /^operation=unknown$/mu)
      assert.match(row.diagnostic_log, /^expected_result=unknown$/mu)
      assert.match(row.diagnostic_log, /^failure_stage=unknown$/mu)
      assert.match(row.diagnostic_log, /^request_route=\/api\/other$/mu)
      assert.doesNotMatch(row.diagnostic_log, /private-value|synthetic-secret|synthetic-private-reason/u)
    }
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})

test('Bot間とroom配送のHTTP失敗を具体化し、旧unknown集約と秘密値を保持境界に置く', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-delivery-context-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'diagnostics.json'), diagnostics = new Diagnostics(file)
  await diagnostics.initialize()
  const legacy = await diagnostics.record({ code: 'SERVER_HTTP_500', module: 'server', severity: 'high', diagnostic_log: 'operation=unknown' })
  await diagnostics.setStatus(legacy.fingerprint, 'resolved')
  const prior = structuredClone(diagnostics.list()[0])
  let invoked = 0
  const fail = async body => {
    assert.equal(body.message, 'synthetic-private-body')
    invoked++
    throw new Error('synthetic-private-error')
  }
  const bots = new Map(); bots.refresh = async () => {}
  const server = createBellTeamServer({ internal: true, authorize: () => true, bots, diagnostics,
    messenger: { sendmessage: fail }, roomMessenger: { sendroommessage: fail } })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  for (const path of ['/api/deliveries/direct', '/api/deliveries/room']) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}?token=synthetic-private-token`, {
      method: 'POST', body: JSON.stringify({ target: 'synthetic-private-target', message: 'synthetic-private-body' }),
    })
    assert.equal(response.status, 500)
    const row = diagnostics.list().find(value => value.fingerprint !== legacy.fingerprint)
    assert.equal(row.report_context.operation, 'message_send')
    assert.match(row.diagnostic_log, /^expected_result=message_acceptance_response$/mu)
    assert.ok(row.diagnostic_log.split('\n').includes(`request_route=${path}`))
    assert.match(row.diagnostic_log, /^delivery_outcome=unknown$/mu)
    assert.doesNotMatch(row.diagnostic_log, /synthetic-private/u)
  }
  assert.equal(invoked, 2)
  assert.deepEqual(diagnostics.list().find(row => row.fingerprint === legacy.fingerprint), prior)
  assert.equal(diagnostics.list().find(row => row.fingerprint !== legacy.fingerprint).occurrence_count, 2)
  assert.doesNotMatch(await readFile(file, 'utf8'), /synthetic-private/u)
})

test('会話と個別予定のGET失敗はアプリと同じoperationで記録する', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-read-context-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const diagnostics = new Diagnostics(join(root, 'diagnostics.json'))
  await diagnostics.initialize()
  const server = createBellTeamServer({
    authorize: () => true, diagnostics,
    bots: { async refresh() { throw new Error('synthetic-private-reason') } },
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    for (const [path, operation, route, expected] of [
      ['/api/bots/private-bot/messages', 'conversation_read', '/api/bots/:id/messages', 'conversation_data_response'],
      ['/api/bots/private-bot/schedules', 'schedule_read', '/api/bots/:id/schedules', 'schedule_data_response'],
      ['/api/rooms/private-room/schedules', 'schedule_read', '/api/rooms/:id/schedules', 'schedule_data_response'],
    ]) {
      assert.equal((await fetch(`http://127.0.0.1:${server.address().port}${path}?key=synthetic-secret`)).status, 500)
      const [row] = diagnostics.list()
      for (const field of ['scope=server_request', `operation=${operation}`, `request_route=${route}`, `expected_result=${expected}`, 'trigger=unknown', 'result_basis=server_observation']) assert.ok(row.diagnostic_log.split('\n').includes(field), field)
      assert.doesNotMatch(row.diagnostic_log, /private-bot|private-room|synthetic-secret/u)
    }
    assert.equal(diagnostics.list().length, 2)
    assert.equal(diagnostics.list().find(row => row.report_context.operation === 'schedule_read').occurrence_count, 2)
    assert.equal(diagnostics.list().find(row => row.report_context.operation === 'conversation_read').occurrence_count, 1)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})


test('MCP request evidence reaches persisted diagnostics without changing grouping or the original error', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-mcp-context-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'diagnostics.json'), diagnostics = new Diagnostics(file)
  await diagnostics.initialize()
  const request = { method: 'POST', url: '/api/deliveries/direct?secret=PRIVATE_QUERY' }
  const error = Object.freeze(Object.assign(new Error('PRIVATE_MESSAGE'), { code: 'MCP_REQUEST_TIMEOUT' }))
  const originalStack = error.stack
  const before = diagnosticRequestContext(request, [], error)
  const old = await diagnostics.record({ code: 'SERVER_HTTP_500', module: 'server', diagnostic_log: before })
  for (const context of [{ phase: 'connect', tool: 'pty_send' }, { phase: 'call', tool: 'pty_send', outcome: 'unknown' }]) {
    const client = new AitermClient()
    client.connect = async () => { if (context.phase === 'connect') throw error }
    client.client = { async callTool() { throw error } }
    let captured
    await assert.rejects(client.call('pty_send', { session_id: 'PRIVATE_SESSION', text: 'PRIVATE_BODY' }), value => {
      captured = value
      return context.phase === 'connect' ? value === error : Object.getPrototypeOf(value) === error
    })
    const log = diagnosticRequestContext(request, [], captured)
    assert.deepEqual(log.split('\n').filter(line => !line.startsWith('mcp_request=')), before.split('\n'))
    assert.deepEqual(JSON.parse(log.split('\n').find(line => line.startsWith('mcp_request=')).slice(12)), context)
    const row = await diagnostics.record({ code: 'SERVER_HTTP_500', module: 'server', diagnostic_log: log })
    assert.equal(row.fingerprint, old.fingerprint)
    assert.equal(error.code, 'MCP_REQUEST_TIMEOUT')
    assert.equal(error.stack, originalStack)
  }
  const saved = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(saved.length, 1)
  assert.equal(saved[0].occurrence_count, 3)
  assert.match(saved[0].diagnostic_log, /^mcp_request=/m)
  assert.doesNotMatch(JSON.stringify(saved), /PRIVATE_|args|meta/)
})

test('unknown or malformed MCP request evidence does not enter the HTTP diagnostic', () => {
  for (const mcp_request of [null, 'PRIVATE_CONTEXT', [], { phase: 'future', tool: 'pty_send' },
    { phase: 'call', tool: 'PRIVATE_TOOL', outcome: 'unknown' },
    { phase: 'call', tool: 'pty_send', outcome: 'delivered' },
    { phase: 'connect', tool: 'pty_send', outcome: 'unknown' }]) {
    const error = Object.assign(new Error('PRIVATE_ERROR'), { mcp_request })
    const log = diagnosticRequestContext({ method: 'POST', url: '/api/deliveries/direct' }, [], error)
    assert.doesNotMatch(log, /mcp_request=|PRIVATE_/)
  }
})
