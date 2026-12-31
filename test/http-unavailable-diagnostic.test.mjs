import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { Diagnostics } from '../src/diagnostics.mjs'
import { createDeliveryApi } from '../src/http-delivery-api.mjs'
import { respondHttpError } from '../src/http-errors.mjs'
import { createBellTeamServer } from '../src/http-server.mjs'
import { watchLoopStalls } from '../src/loop-stall-log.mjs'

async function serve(t, options) {
  const server = createBellTeamServer({ authorize: async () => true, writeLog() {}, ...options })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  return `http://127.0.0.1:${server.address().port}`
}

test('型付き503は共通refresh段階と固定code/型routeだけを保存し再読込できる', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-http503-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'diagnostics.json')
  const diagnostics = new Diagnostics(file)
  await diagnostics.initialize()
  let error = Object.assign(new Error('private-error-message'), {
    code: 'MEMBERS_NOT_ACCEPTED', status: 503, publicMessage: '既存の応答文',
    cause: new Error('private-cause'),
  })
  error.stack = 'private-stack'
  const base = await serve(t, { diagnostics, bots: { refresh() { throw error } }, transport: { queueItems() { throw error } }, ownerProfile: { get() { throw error } } })
  const routes = new Map([
    ['/api/bots/private-bot/messages', '/api/bots/:id/messages'],
    ['/api/bots/private-bot/queue', '/api/bots/:id/queue'],
    ['/api/rooms/private-room/avatar', '/api/rooms/:id/avatar'], ['/api/queue', '/api/queue'],
    ['/api/bots', '/api/bots'], ['/api/owner', '/api/owner'], ['/api/rooms', '/api/rooms'],
    ['/api/schedules', '/api/schedules'],
  ])
  for (const [route, expected] of routes) {
    const before = Date.now()
    const response = await fetch(`${base}${route}?private-query`, { headers: { 'x-private': 'private-header' } })
    assert.equal(response.status, 503)
    assert.deepEqual(await response.json(), { error: 'MEMBERS_NOT_ACCEPTED', message: '既存の応答文' })
    await diagnostics.pending // the 503 is answered before the record is saved
    const row = diagnostics.list()[0]
    const log = JSON.parse(row.diagnostic_log)
    assert.equal(row.category, 'SERVER_HTTP_503')
    assert.equal(log.error_code, 'MEMBERS_NOT_ACCEPTED')
    assert.equal(log.http_method, 'GET')
    assert.equal(log.http_stage, ['/api/owner', '/api/queue'].includes(route) ? 'feature' : 'members_refresh')
    assert.equal(log.request_route, expected)
    assert(log.request_started_at_ms >= before)
    assert(Date.parse(log.response_selected_at) >= log.request_started_at_ms)
    assert.equal(log.members_denial_reason, 'unknown')
    assert.equal(log.members_live_roots, null)
    assert.equal(log.members_failure_phase, 'unknown')
    assert.equal(Object.hasOwn(log, 'request_id'), false)
  }
  error = Object.assign(new Error('private-error-message'), { code: 'private-unknown-code', status: 503 })
  const response = await fetch(`${base}/api/private-path?private-query`)
  assert.equal(response.status, 503)
  assert.deepEqual(await response.json(), { error: error.code, message: error.message })
  await diagnostics.pending
  const log = JSON.parse(diagnostics.list()[0].diagnostic_log)
  assert.equal(log.error_code, 'unknown')
  assert.equal(log.request_route, '/api/other')
  const saved = await readFile(file, 'utf8')
  assert.doesNotMatch(saved, /private-|既存の応答文/u)
  const reloaded = new Diagnostics(file)
  await reloaded.initialize()
  assert.deepEqual(reloaded.list(), diagnostics.list())
  assert.equal(reloaded.list().length, 1)
  assert.equal(reloaded.list()[0].occurrence_count, 9)
})

test('feature内の503はHTTP段階だけを示しmembers失敗phaseを推測しない', async t => {
  const records = []
  const base = await serve(t, {
    diagnostics: { record: async report => records.push(report) }, bots: { refresh: async () => {} },
    ownerProfile: { get() { throw Object.assign(new Error('safe-public'), { code: 'MEMBERS_NOT_ACCEPTED', status: 503 }) } },
  })
  const response = await fetch(`${base}/api/owner`)
  assert.equal(response.status, 503)
  assert.deepEqual(await response.json(), { error: 'MEMBERS_NOT_ACCEPTED', message: 'safe-public' })
  assert.equal(JSON.parse(records[0].diagnostic_log).http_stage, 'feature')
  assert.equal(JSON.parse(records[0].diagnostic_log).members_failure_phase, 'unknown')
})

test('診断保存の失敗と非503は元のHTTP応答と認可を変えない', async t => {
  let writes = 0
  const diagnostics = { record() { writes++; throw new Error('private-writer-error') } }
  const error = Object.assign(new Error('safe-public'), { code: 'MEMBERS_NOT_ACCEPTED', status: 503 })
  const base = await serve(t, { diagnostics, bots: { refresh() { throw error } } })
  const unavailable = await fetch(`${base}/api/bots`)
  assert.equal(unavailable.status, 503)
  assert.deepEqual(await unavailable.json(), { error: error.code, message: error.message })
  assert.equal(writes, 1)
  error.status = 400
  const bad = await fetch(`${base}/api/bots`)
  assert.equal(bad.status, 400)
  assert.deepEqual(await bad.json(), { error: error.code, message: error.message })
  assert.equal(writes, 1)
  const denied = await serve(t, { diagnostics, authorize: async () => false,
    bots: { refresh() { assert.fail('unauthenticated request reached members') } } })
  const unauthorized = await fetch(`${denied}/api/bots`)
  assert.equal(unauthorized.status, 401)
  assert.deepEqual(await unauthorized.json(), { error: 'UNAUTHORIZED' })
  assert.equal(writes, 1)
})

test('fork 503 joins the stderr record without copying the target into shared diagnostics', async () => {
  const rows = [], lines = [], sent = {}
  const url = new URL('http://bellteam.local/api/deliveries/fork?private-query')
  const request = Object.assign(Readable.from([Buffer.from(JSON.stringify({
    target: 'bot-1234abcd', message: 'private-prompt',
  }))]), { method: 'POST', url: url.pathname + url.search, headers: { 'x-bellteam-request-id': 'client-id' } })
  const error = Object.assign(new Error('Fork unavailable'), {
    code: 'CONVERSATION_OPERATION_FAILED', status: 503, cause: { code: 'READONLY_UNENFORCEABLE' },
  })
  const handle = createDeliveryApi({
    internal: true, messenger: { askReadonly() { throw error } }, writeDiagnostic: line => lines.push(JSON.parse(line)),
  })
  const response = { writeHead(status) { sent.status = status }, end(body) { sent.body = JSON.parse(body) } }
  const diagnostics = { record: row => rows.push(row) }
  await assert.rejects(handle(request, response, url), err => err === error)
  await respondHttpError(request, response, error, diagnostics, { stage: 'feature' })
  assert.deepEqual(sent, { status: 503, body: { error: error.code, message: 'Fork unavailable' } })
  const [row] = rows
  assert.equal(row.code, 'SERVER_HTTP_503')
  assert.equal(row.module, 'server')
  const log = JSON.parse(row.diagnostic_log)
  assert.equal(log.request_route, '/api/deliveries/*')
  assert.equal(log.request_id, lines[0].request_id)
  assert.match(log.request_id, /^[a-f0-9-]{36}$/u)
  assert.equal(log.fork_target_kind, 'bot')
  assert.equal(log.fork_failure_stage, 'fork.ask')
  assert.equal(log.fork_cause_code, 'READONLY_UNENFORCEABLE')
  assert.doesNotMatch(row.diagnostic_log, /bot-1234abcd|private-|client-id|fork_target_bot_id/u)
  response.destroyed = true
  await respondHttpError(request, response, error, diagnostics, { stage: 'feature' })
  assert.equal(rows.length, 1)
})

test('内部MCPの503はMCP段階を記録しURL内容を保持しない', async t => {
  const records = []
  const error = Object.assign(new Error('public'), { code: 'MEMBERS_IPC_DISCONNECTED', status: 503 })
  const seatMcp = () => { throw error }
  seatMcp.close = () => {}
  const base = await serve(t, { internal: true, seatMcp,
    diagnostics: { record: async report => records.push(report) } })
  const response = await fetch(`${base}/mcp/private-name?private-query`)
  assert.equal(response.status, 503)
  const log = JSON.parse(records[0].diagnostic_log)
  assert.equal(log.http_stage, 'seat_mcp')
  assert.equal(log.request_route, '/api/other')
  assert.doesNotMatch(records[0].diagnostic_log, /private/u)
})

test('control段階の型付き503は他moduleの定数codeも保存しroute型を変えない', async t => {
  const records = []
  const base = await serve(t, {
    diagnostics: { record: async report => records.push(report) }, bots: { refresh: async () => {} },
    updateCenter: { jobs() { throw Object.assign(new Error('private-message'), { code: 'UPDATE_EXECUTOR_UNAVAILABLE', status: 503 }) } },
  })
  const response = await fetch(`${base}/api/updates/jobs?private-query`)
  assert.equal(response.status, 503)
  const log = JSON.parse(records[0].diagnostic_log)
  assert.equal(log.error_code, 'UPDATE_EXECUTOR_UNAVAILABLE')
  assert.equal(log.http_stage, 'control')
  assert.equal(log.request_route, '/api/updates/*')
  assert.doesNotMatch(records[0].diagnostic_log, /private-/u)
})

test('UNREADABLE 503 keeps its body and also records which state path could not be read and why (t20 f6c057c6)', async () => {
  const rows = [], sent = {}
  const response = { writeHead(status, headers) { sent.status = status }, end(body) { sent.body = JSON.parse(body) } }
  const error = Object.assign(new Error('UNREADABLE'), { code: 'UNREADABLE', status: 503, path: '/run/bellteam-updater/update.sock', reason: 'ECONNREFUSED' })
  await respondHttpError({ method: 'GET', url: '/api/updates?x' }, response, error, { record: async row => rows.push(row) }, { stage: 'feature' })
  assert.equal(sent.status, 503)
  assert.deepEqual(sent.body, { error: 'UNREADABLE', message: 'ECONNREFUSED', path: '/run/bellteam-updater/update.sock', reason: 'ECONNREFUSED' })
  const log = JSON.parse(rows[0].diagnostic_log)
  assert.equal(rows[0].code, 'SERVER_HTTP_503'); assert.equal(log.error_code, 'UNREADABLE'); assert.equal(log.request_route, '/api/updates')
  assert.equal(log.unreadable_path, '/run/bellteam-updater/update.sock'); assert.equal(log.unreadable_reason, 'ECONNREFUSED')
  rows.length = 0
  await respondHttpError({ method: 'GET', url: '/api/updates' }, response, { ...error, path: '/x y', reason: 'bad reason!' }, { record: async row => rows.push(row) })
  const unsafe = JSON.parse(rows[0].diagnostic_log)
  assert.equal(unsafe.unreadable_path, 'unknown'); assert.equal(unsafe.unreadable_reason, 'unknown')
})

test('503 is answered before the record is saved, and a stall line names the request by method and route type', async t => {
  const lines = []
  t.after(watchLoopStalls({ processName: 'body', thresholdMs: 200, intervalMs: 20, write: line => lines.push(line) }))
  const block = () => {
    for (const until = Date.now() + 300; Date.now() < until;);
    throw Object.assign(new Error('public'), { code: 'MEMBERS_NOT_ACCEPTED', status: 503 })
  }
  let recorded = 0
  const base = await serve(t, { diagnostics: { record: () => { recorded++; return new Promise(() => {}) } }, bots: { refresh: block } })
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal((await fetch(`${base}/api/bots/private-bot/messages?private-query`)).status, 503)
  assert.equal(recorded, 1)
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.match(lines.join(''), / ops=GET:\/api\/bots\/:id\/messages(?:,|\n)/u)
  assert.doesNotMatch(lines.join(''), /private/u)
})
