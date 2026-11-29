import assert from 'node:assert/strict'
import { once } from 'node:events'
import test from 'node:test'
import { createExecutionFacade } from '../src/execution-facade.mjs'
import { normalizeSeatCapabilities } from '../src/execution-seat-capabilities.mjs'
import { createBellTeamServer } from '../src/http-server.mjs'

const route = '/api/bots/bot-a/seat-capabilities'
const member = { id: 'bot-a', session: 'confirmed' }
const snapshot = normalizeSeatCapabilities()

async function fixture(t, { internal = false, dispatch } = {}) {
  const reads = []
  const bots = new Map([[member.id, { ...member, session: 'stale projection' }]])
  bots.readMember = async id => {
    reads.push(id)
    return id === member.id ? member : null
  }
  const { transport } = createExecutionFacade({
    getController: () => ({ dispatch, project() {}, close() {} }),
    client: {}, membersAdmission: {}, requestStop() {}, watchQueue() {},
  })
  const server = createBellTeamServer({
    bots, rooms: new Map(), store: {}, transport, internal, writeLog() {},
    authorize: request => request.headers.authorization === 'app-fixture',
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const request = (path, { authenticated = true, method = 'GET' } = {}) => fetch(
    `http://127.0.0.1:${server.address().port}${path}`,
    { method, headers: authenticated ? { authorization: 'app-fixture' } : {} },
  )
  return { request, reads }
}

test('Owner app receives exact execution capabilities for the freshly resolved member', async t => {
  const { request, reads } = await fixture(t, { dispatch: ({ method, args }) => {
    assert.equal(method, 'transport.seatCapabilities')
    assert.deepEqual(args, [member])
    return snapshot
  } })
  const response = await request(route)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await response.json(), snapshot)
  assert.deepEqual(reads, [member.id])
})

test('authorization and method checks run before reading the member or execution', async t => {
  const dispatch = () => assert.fail('execution read was invoked')
  const app = await fixture(t, { dispatch })
  const seat = await fixture(t, { internal: true, dispatch })
  for (const [response, status, error] of [
    [await app.request(route, { authenticated: false }), 401, 'UNAUTHORIZED'],
    [await seat.request(route), 403, 'SEAT_CAPABILITIES_OWNER_REQUIRED'],
    [await app.request(route, { method: 'POST' }), 405, 'METHOD_NOT_ALLOWED'],
  ]) {
    assert.equal(response.status, status)
    assert.deepEqual(await response.json(), { error })
  }
  assert.deepEqual(app.reads, [])
  assert.deepEqual(seat.reads, [])
})

test('missing members and older execution engines return distinct compatible errors', async t => {
  const { request, reads } = await fixture(t, { dispatch: ({ method }) => {
    assert.equal(method, 'transport.seatCapabilities')
    throw Object.assign(new Error('unsupported engine call'), { code: 'EXECUTION_REQUEST_INVALID', status: 503 })
  } })
  const missing = await request('/api/bots/missing/seat-capabilities')
  assert.equal(missing.status, 404)
  assert.deepEqual(await missing.json(), { error: 'BOT_NOT_FOUND' })
  const older = await request(route)
  assert.equal(older.status, 503)
  assert.deepEqual(await older.json(), { error: 'SEAT_CAPABILITIES_UNAVAILABLE' })
  assert.equal((await request('/api/session')).status, 200)
  assert.deepEqual(reads, ['missing', member.id])
})
