import assert from 'node:assert/strict'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import { recordSlowOrAborted } from '../src/http-request-log.mjs'
import { httpRouteType } from '../src/http-errors.mjs'

const fakeResponse = (contentType = 'application/json') => Object.assign(new EventEmitter(), { headersSent: false, statusCode: 200, getHeader: () => contentType })

test('t20: a public API request taking 60 s or more (finished slow, or closed by the client first) is recorded by route type only', async () => {
  const rows = [], diagnostics = { record: async row => rows.push(row) }
  let clock = 1_000
  const now = () => clock
  // Client closed first (an app 60 s timeout): no finish before close.
  let response = fakeResponse()
  recordSlowOrAborted({ method: 'GET', url: '/api/bots/bot-a/screen?x=1' }, response, diagnostics, now)
  clock += 60_500; response.emit('close'); await new Promise(setImmediate)
  // a419 (8c6fded6): closed by the client first but under 60 s: not recorded (the read/write log lines keep it).
  response = fakeResponse()
  recordSlowOrAborted({ method: 'GET', url: '/api/rooms' }, response, diagnostics, now)
  clock += 324; response.emit('close'); await new Promise(setImmediate)
  response = fakeResponse()
  recordSlowOrAborted({ method: 'GET', url: '/api/other' }, response, diagnostics, now)
  clock += 59_999; response.emit('close'); await new Promise(setImmediate)
  // Finished in time: not recorded.
  response = fakeResponse()
  recordSlowOrAborted({ method: 'GET', url: '/api/queue' }, response, diagnostics, now)
  clock += 1_000; response.emit('finish'); response.emit('close'); await new Promise(setImmediate)
  // Finished but slow: recorded with its status.
  response = Object.assign(fakeResponse(), { headersSent: true })
  recordSlowOrAborted({ method: 'POST', url: '/api/bots/bot-a/messages' }, response, diagnostics, now)
  clock += 61_000; response.emit('finish'); response.emit('close'); await new Promise(setImmediate)
  // Event streams and non-API paths are never recorded.
  response = fakeResponse('text/event-stream')
  recordSlowOrAborted({ method: 'GET', url: '/api/bots/bot-a/messages' }, response, diagnostics, now); response.emit('close')
  recordSlowOrAborted({ method: 'GET', url: '/api/events' }, fakeResponse(), diagnostics, now)
  recordSlowOrAborted({ method: 'GET', url: '/index.html' }, fakeResponse(), diagnostics, now)
  await new Promise(setImmediate)
  assert.equal(rows.length, 2)
  const [closed, slow] = rows.map(row => ({ code: row.code, ...JSON.parse(row.diagnostic_log) }))
  assert.deepEqual(closed, { code: 'SERVER_HTTP_SLOW_OR_ABORTED', schema: 'bellteam.http-slow.v1', http_method: 'GET', request_route: '/api/bots/:id/screen', response_content_type: 'application/json',
    request_started_at_ms: 1_000, duration_ms: 60_500, response_headers_sent: false, response_finished: false, http_status: null, ending: 'client_closed_first' })
  assert.equal(slow.ending, 'slow'); assert.equal(slow.http_status, 200); assert.equal(slow.request_route, '/api/bots/:id/messages'); assert.equal(slow.duration_ms, 61_000)
  assert.equal(httpRouteType('/api/bots/bot-a/secret-value?token=x'), '/api/bots/*') // a fixed family, never an id or query
})

test('a roster disconnect preserves the timing of each branch at close', async () => {
  const rows = []
  const diagnostics = { record: row => rows.push(JSON.parse(row.diagnostic_log)) }
  let clock = 1_000
  const now = () => clock
  const request = { method: 'GET', url: '/api/bots?private=opaque' }
  const response = fakeResponse()
  const trace = recordSlowOrAborted(request, response, diagnostics, now)
  const endAuthorization = trace.begin('authorize')
  clock += 10
  endAuthorization()
  await trace.measure('profiles.read', () => { clock += 15 })
  const running = Promise.withResolvers()
  const runningStage = trace.measure('runningBots', () => running.promise)
  await trace.measure('recentViews', () => { clock += 50 })

  clock = 61_013
  response.emit('close')
  running.resolve()
  await runningStage
  await new Promise(setImmediate)
  assert.match(trace.requestId, /^[a-f0-9-]{36}$/u)
  assert.equal(rows[0].request_id, trace.requestId)
  assert.equal(rows[0].request_route, '/api/bots')
  assert.equal(rows[0].response_headers_sent, false)
  assert.equal(rows[0].ending, 'client_closed_first')
  assert.deepEqual(rows[0].roster_stages, {
    authorize: { started_after_ms: 0, elapsed_ms: 10, completed: true },
    'profiles.read': { started_after_ms: 10, elapsed_ms: 15, completed: true },
    runningBots: { started_after_ms: 25, elapsed_ms: 59_988, completed: false },
    recentViews: { started_after_ms: 25, elapsed_ms: 50, completed: true },
  })

  const sent = Object.assign(fakeResponse(), { writeHead() { this.headersSent = true; clock += 3 } })
  const completed = recordSlowOrAborted(request, sent, diagnostics, now)
  await completed.measure('timeline', () => { clock += 60_002 })
  sent.writeHead(200)
  sent.emit('finish')
  sent.emit('close')
  await new Promise(setImmediate)
  assert.notEqual(rows[1].request_id, trace.requestId)
  assert.equal(rows[1].response_headers_sent, true)
  assert.deepEqual(rows[1].roster_stages, {
    timeline: { started_after_ms: 0, elapsed_ms: 60_002, completed: true },
    header_send: { started_after_ms: 60_002, elapsed_ms: 3, completed: true },
  })
})

// 8c6f: the real Node server. An event stream opened with writeHead(status, {headers}) is invisible to getHeader(), so the
// stream a client closes must still not be recorded, while a plain request closed before its answer still is.
test('t20: an SSE response set by writeHead is not recorded when the client closes it; a hung plain request is', async () => {
  const { createServer, get } = await import('node:http')
  const rows = [], diagnostics = { record: async row => rows.push(row) }
  // a419: every request here is counted as 61 s long, so only the content-type decides what is filed.
  let clock = 0
  const now = () => (clock += 61_000)
  const server = createServer((request, response) => {
    recordSlowOrAborted(request, response, diagnostics, now)
    if (request.url === '/api/sse') { response.writeHead(200, { 'Content-Type': 'text/event-stream' }); response.write(': open\n\n') }
    else response.writeHead(200, { 'content-type': 'application/json' }), response.write('{')
  })
  await new Promise(resolve => server.listen(0, resolve))
  try {
    for (const path of ['/api/sse', '/api/hung']) {
      const client = get({ port: server.address().port, path })
      await new Promise(resolve => client.once('response', response => response.once('data', () => { client.destroy(); resolve() })))
      client.on('error', () => {})
      await new Promise(resolve => setTimeout(resolve, 50))
    }
  } finally { await new Promise(resolve => server.close(resolve)) }
  assert.deepEqual(rows.map(row => JSON.parse(row.diagnostic_log).request_route), ['/api/other'])
  assert.equal(JSON.parse(rows[0].diagnostic_log).ending, 'client_closed_first')
})
