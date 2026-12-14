import assert from 'node:assert/strict'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import { respondHttpError, httpRouteType } from '../src/http-errors.mjs'
import { recordSlowOrAborted } from '../src/http-request-log.mjs'
import { createConversationStreams } from '../src/module-streams.mjs'

const run = async (error, url = '/api/updates/jobs') => {
  const recorded = [], out = { destroyed: 0 }
  const response = { destroyed: false, destroy() { out.destroyed++; this.destroyed = true }, writeHead(status) { out.status = status }, end(body) { out.body = JSON.parse(body) } }
  await respondHttpError({ url, method: 'GET', socket: { destroyed: false } }, response, error, { record: async report => { recorded.push(report) } })
  return { out, recorded }
}
const unreadable = (path, reason) => Object.assign(new Error('UNREADABLE'), { code: 'UNREADABLE', status: 503, path, reason })

test('ef83d4ee: the updater socket missing right after a swap answers 503 but is not filed; other reasons still are', async () => {
  const gone = await run(unreadable('/run/bellteam-updater/update.sock', 'ENOENT'))
  assert.equal(gone.out.status, 503); assert.equal(gone.out.body.reason, 'ENOENT'); assert.deepEqual(gone.recorded, [])
  const refused = await run(unreadable('/run/bellteam-updater/update.sock', 'ECONNREFUSED'))
  assert.equal(refused.recorded.length, 1)
  assert.equal(JSON.parse(refused.recorded[0].diagnostic_log).request_route, '/api/updates/*')
  // The container-updater restarts itself in a swap and closes the open connection: planned, not filed; the host socket and other paths still are.
  const restart = await run(unreadable('/run/bellteam-container-updater/update.sock', 'CONNECTION_CLOSED'), '/api/updates/plans')
  assert.equal(restart.out.status, 503); assert.deepEqual(restart.recorded, [])
  assert.equal((await run(unreadable('/run/bellteam-updater/update.sock', 'CONNECTION_CLOSED'))).recorded.length, 1)
  const state = await run(unreadable('/srv/state/jobs.json', 'ENOENT'))
  assert.equal(state.recorded.length, 1)
})

test('401cb849: a client that closed mid-body is not a 500 and is not filed', async () => {
  const { out, recorded } = await run(Object.assign(new Error('aborted'), { code: 'ECONNRESET' }), '/api/other')
  assert.equal(out.status, undefined); assert.equal(out.destroyed, 1); assert.deepEqual(recorded, [])
  const other = await run(Object.assign(new Error('read'), { code: 'ECONNRESET' }), '/api/other')
  assert.equal(other.out.status, 500)
})

test('8c6fded6: route type names the route family, never an id', () => {
  assert.equal(httpRouteType('/api/message-images/abc123/x.png?download=1'), '/api/message-images/*')
  assert.equal(httpRouteType('/api/updates/jobs'), '/api/updates/*')
  assert.equal(httpRouteType('/api/bots'), '/api/bots')
  assert.equal(httpRouteType('/api/bots/bot-a/screen'), '/api/bots/:id/screen')
  assert.equal(httpRouteType('/api/other'), '/api/other')
  assert.equal(httpRouteType('/index.html'), '/api/other')
  assert.equal(httpRouteType('/api/9a8b/x'), '/api/other')
})

test('8c6fded6: the slow record carries the media type, also when only writeHead({headers}) set it', async () => {
  const rows = [], response = Object.assign(new EventEmitter(), { headersSent: true, statusCode: 200, getHeader: () => undefined, writeHead() {} })
  let clock = 0
  recordSlowOrAborted({ method: 'GET', url: '/api/message-files/a/b.dat' }, response, { record: async row => rows.push(row) }, () => clock)
  response.writeHead(200, { 'Content-Type': 'application/octet-stream' })
  clock = 61_000; response.emit('close'); await new Promise(setImmediate)
  const log = JSON.parse(rows[0].diagnostic_log)
  assert.equal(log.request_route, '/api/message-files/*'); assert.equal(log.response_content_type, 'application/octet-stream')
})

test('1fc891ba: an invalid conversation stream frame leaves its check and shape (no values) on stderr', () => {
  const endpoint = Object.assign(new EventEmitter(), { connected: true, send: (_f, cb) => cb?.() })
  const failures = []
  createConversationStreams(endpoint, { onStream() {}, onControl() {}, onFailure: error => failures.push(error) })
  const lines = [], write = process.stderr.write
  process.stderr.write = chunk => { lines.push(String(chunk)); return true }
  try { endpoint.emit('message', { type: 'ping', secret: 'x' }) } finally { process.stderr.write = write }
  assert.equal(failures[0].code, 'CONVERSATION_STREAM_INVALID')
  assert.equal(lines.join(''), 'BellTeam conversation stream invalid: check=stream_id type=ping keys=type,secret\n')
})
