import assert from 'node:assert/strict'
import test from 'node:test'
import { createControlApi } from '../src/http-application-api.mjs'

// Audit F47: an internal (seat) GET /api/models reads the cached list; the Owner's screen reads live.
test('internal GET /api/models uses listCached, a non-internal GET reads live', async () => {
  const calls = []
  const models = {
    list: async harness => { calls.push(['list', harness]); return { fixture: [] } },
    listCached: async harness => { calls.push(['listCached', harness]); return { fixture: [] } },
  }
  const get = async options => {
    let status, body
    const response = { writeHead(s) { status = s }, end(b) { body = JSON.parse(b) } }
    await createControlApi({ models, ...options })({ method: 'GET', headers: {} }, response, new URL('http://fixture/api/models?harness=grok'))
    assert.equal(status, 200)
    assert.deepEqual(body, { models: { fixture: [] } })
  }
  await get({ internal: true }); await get({ internal: true }); await get({})
  assert.deepEqual(calls, [['listCached', 'grok'], ['listCached', 'grok'], ['list', 'grok']])
})
