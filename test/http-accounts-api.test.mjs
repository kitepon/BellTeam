import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { createAccountsApi, readSeatAccount, readSeatFallback, readSeatLaunch } from '../src/http-accounts-api.mjs'

function call(handler, method, path, body) {
  const request = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(body)]), { method, headers: { 'content-type': 'application/json' } })
  const response = { status: null, body: null, setHeader() {}, writeHead(status) { this.status = status }, end(chunk) { this.body = chunk ? JSON.parse(chunk) : null } }
  return Promise.resolve(handler(request, response, new URL(path, 'http://x'))).then(result => result === false ? false : response)
}

test('accounts route returns the engine list and maps unsupported engines to 404; rules route is gone', async () => {
  const owner = createAccountsApi({ accounts: { list: async () => ({ harnesses: [], rules: [] }) } })
  assert.equal(await call(owner, 'GET', '/api/other'), false)
  assert.equal(await call(owner, 'POST', '/api/accounts/rules', '{}'), false)
  assert.deepEqual((await call(owner, 'GET', '/api/accounts')).body, { harnesses: [], rules: [] })
  assert.equal((await call(owner, 'PUT', '/api/accounts')).status, 405)
  assert.equal((await call(createAccountsApi({ accounts: null }), 'GET', '/api/accounts')).status, 404)
  const old = { list: async () => { throw Object.assign(new Error('x'), { code: 'EXECUTION_REQUEST_INVALID' }) } }
  assert.equal((await call(createAccountsApi({ accounts: old }), 'GET', '/api/accounts')).status, 404)
  await assert.rejects(call(createAccountsApi({ accounts: { list: async () => { throw Object.assign(new Error('x'), { code: 'EXECUTION_REQUEST_FAILED', status: 500 }) } } }), 'GET', '/api/accounts'), { code: 'EXECUTION_REQUEST_FAILED' })
})

test('Claude reset forwards only the observed limits and preserves a stale replay', async () => {
  const calls = []
  const observedLimits = [{ scope: 'sonnet', limitId: 'previous-observation' }]
  const remaining = [{ scope: 'sonnet', limitId: 'new-observation' }]
  const owner = createAccountsApi({ accounts: {
    list: () => assert.fail('reset must not reread account limits'),
    resetLimits(slot, observations) {
      calls.push([slot, observations])
      return { slot, clearedScopes: [], limits: remaining }
    },
  } })
  const path = '/api/accounts/claude/2nd/limits/reset'
  const body = JSON.stringify({ observedLimits })
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await call(owner, 'POST', path, body)
    assert.equal(response.status, 200)
    assert.deepEqual(response.body, { slot: '2nd', clearedScopes: [], limits: remaining })
  }
  assert.deepEqual(calls, [['2nd', observedLimits], ['2nd', observedLimits]])
})

test('Claude reset maps invalid observations and an unsupported engine to their HTTP contract', async () => {
  const path = '/api/accounts/claude/1st/limits/reset'
  const body = JSON.stringify({ observedLimits: [] })
  const missing = createAccountsApi({ accounts: {} })
  assert.equal((await call(missing, 'POST', path, body)).status, 404)
  for (const [code, status] of [['EXECUTION_REQUEST_INVALID', 404], ['ACCOUNT_SLOT_INVALID', 400], ['ACCOUNT_LIMIT_RESET_INVALID', 400]]) {
    const owner = createAccountsApi({ accounts: { resetLimits() { throw Object.assign(new Error(code), { code }) } } })
    const response = await call(owner, 'POST', path, body)
    assert.equal(response.status, status)
    assert.deepEqual(response.body, { error: status === 404 ? 'NOT_FOUND' : code })
  }
  const owner = createAccountsApi({ accounts: { resetLimits: assert.fail } })
  for (const invalid of ['{', '{}', JSON.stringify({ observedLimits: [], unrequested: true })]) {
    const response = await call(owner, 'POST', path, invalid)
    assert.equal(response.status, 400)
    assert.deepEqual(response.body, { error: 'ACCOUNT_LIMIT_RESET_INVALID' })
  }
  assert.equal((await call(owner, 'GET', path)).status, 405)
})

test('seat account is the slot, null without one, undefined when unsupported', () => {
  assert.deepEqual(readSeatAccount({ seatAccount: () => ({ harness: 'claude', slot: '2nd', preferredSlot: '1st' }) }, 'a'), { harness: 'claude', slot: '2nd', preferredSlot: '1st' })
  assert.equal(readSeatAccount({ seatAccount: () => null }, 'a'), null)
  assert.equal(readSeatAccount({}, 'a'), undefined)
  assert.equal(readSeatAccount({ seatAccount: () => { throw Object.assign(new Error('x'), { code: 'EXECUTION_REQUEST_INVALID' }) } }, 'a'), undefined)
})

test('seat launch notice follows the same rule and is a copy', () => {
  const notice = { code: 'TARGET_MISMATCH', action: 'confirm the host key of 192.168.1.12', terminalId: 'macbook', at: '2026-11-10T01:00:00Z' }
  const read = readSeatLaunch({ seatLaunch: id => id === 'bot-mac' ? notice : null }, 'bot-mac')
  assert.deepEqual(read, notice); assert.notEqual(read, notice)
  assert.equal(readSeatLaunch({ seatLaunch: () => null }, 'a'), null)
  assert.equal(readSeatLaunch({ seatAccount: () => null }, 'a'), undefined)
  assert.equal(readSeatLaunch({ seatLaunch: () => { throw Object.assign(new Error('x'), { code: 'EXECUTION_REQUEST_INVALID' }) } }, 'a'), undefined)
  assert.equal(readSeatLaunch({ seatLaunch: () => { throw new Error('other') } }, 'a'), null)
})

test('seat fallback follows the same rule: a copy, null when none, absent on a body without the method', () => {
  const fallback = { harness: 'codex', model: 'gpt-x', reasoningEffort: 'high' }
  const read = readSeatFallback({ seatFallback: id => id === 'bot-a' ? fallback : null }, 'bot-a')
  assert.deepEqual(read, fallback); assert.notEqual(read, fallback)
  assert.equal(readSeatFallback({ seatFallback: () => null }, 'a'), null)
  assert.equal(readSeatFallback({ seatLaunch: () => null }, 'a'), undefined)
  assert.equal(readSeatFallback({ seatFallback: () => { throw Object.assign(new Error('x'), { code: 'EXECUTION_REQUEST_INVALID' }) } }, 'a'), undefined)
  assert.equal(readSeatFallback({ seatFallback: () => { throw new Error('other') } }, 'a'), null)
})
