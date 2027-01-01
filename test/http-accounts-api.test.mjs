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

test('legacy accounts show only account-wide Antigravity limits and hide new harnesses', async () => {
  const accountWide = { scope: 'all', limitId: 'account-wide' }
  const thirdParty = { scope: 'third_party', limitId: 'third-party' }
  const claude = { harness: 'claude', slots: [{ slot: '2nd', limits: [{ scope: 'sonnet' }] }], allLimited: [{ scope: 'sonnet' }] }
  const antigravity = {
    harness: 'antigravity',
    slots: [{ slot: '1st', limits: [thirdParty, accountWide] }],
    allLimited: [{ scope: 'third_party' }, { scope: 'all' }],
  }
  const engineList = {
    harnesses: [claude, antigravity, ...['codex', 'grok', 'cursor'].map(harness => ({ harness, slots: [], allLimited: [] }))],
    rules: [],
  }
  const owner = createAccountsApi({ accounts: { list: () => engineList } })
  const legacy = await call(owner, 'GET', '/api/accounts')
  assert.deepEqual(legacy.body, {
    harnesses: [claude, { harness: 'antigravity', slots: [{ slot: '1st', limits: [accountWide] }], allLimited: [{ scope: 'all' }] }],
    rules: [],
  })
  assert.deepEqual((await call(owner, 'GET', '/api/accounts?limitScopes=exact')).body, engineList)

  antigravity.slots[0].limits = [thirdParty]
  antigravity.allLimited = [{ scope: 'third_party' }]
  const partial = await call(owner, 'GET', '/api/accounts')
  assert.deepEqual(partial.body.harnesses[1], { harness: 'antigravity', slots: [{ slot: '1st', limits: [] }], allLimited: [] })
})

test('only exact accounts GET returns the authoritative Claude limit projection', async () => {
  const claude = {
    harness: 'claude',
    slots: [{ slot: '1st', limits: [{ scope: 'opus', limitId: 'current-observation' }] }],
    allLimited: [{ scope: 'opus' }],
  }
  let engineRow = claude
  const owner = createAccountsApi({ accounts: { list: () => ({ harnesses: [engineRow] }) } })
  const exact = '/api/accounts?limitScopes=exact'
  assert.deepEqual((await call(owner, 'GET', exact)).body.harnesses, [claude])

  engineRow = { ...claude, knownLimited: [] }
  assert.deepEqual((await call(owner, 'GET', exact)).body.harnesses, [engineRow])

  engineRow = { ...claude, knownLimited: [
    { scope: 'all', resetAt: '2026-12-09T10:00:00.000Z' },
    { scope: 'sonnet', resetAt: null },
  ] }
  assert.deepEqual((await call(owner, 'GET', '/api/accounts')).body.harnesses, [claude])
  assert.deepEqual((await call(owner, 'GET', exact)).body.harnesses, [engineRow])
  assert.equal(engineRow.knownLimited.length, 2)
})

test('Claude reset forwards only the observed limits and preserves a stale replay', async () => {
  const calls = []
  const observedLimits = [{ scope: 'sonnet', limitId: 'previous-observation' }]
  const remaining = [{ scope: 'sonnet', limitId: 'new-observation' }]
  const owner = createAccountsApi({ accounts: {
    list: () => assert.fail('reset must not reread account limits'),
    resetLimits(slot, observations, harness) {
      calls.push([slot, observations, harness])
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
  assert.deepEqual(calls, [['2nd', observedLimits, 'claude'], ['2nd', observedLimits, 'claude']])
})

test('Claude reset maps invalid observations and an unsupported engine to their HTTP contract', async () => {
  const path = '/api/accounts/claude/1st/limits/reset'
  const body = JSON.stringify({ observedLimits: [] })
  const missing = createAccountsApi({ accounts: {} })
  assert.equal((await call(missing, 'POST', path, body)).status, 404)
  for (const [code, status] of [['EXECUTION_REQUEST_INVALID', 404], ['ACCOUNT_SLOT_INVALID', 400], ['ACCOUNT_LIMIT_RESET_INVALID', 400], ['ACCOUNT_HARNESS_INVALID', 400]]) {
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

test('Antigravity reset passes the harness, and an engine without an antigravity row never reaches resetLimits', async () => {
  const path = '/api/accounts/antigravity/1st/limits/reset'
  const body = JSON.stringify({ observedLimits: [{ scope: 'all', limitId: 'x' }] })
  const calls = []
  const resetLimits = (...args) => { calls.push(args); return { slot: args[0], clearedScopes: ['all'], limits: [] } }
  const modern = createAccountsApi({ accounts: { list: async () => ({ harnesses: [{ harness: 'claude' }, { harness: 'antigravity' }] }), resetLimits } })
  assert.equal((await call(modern, 'POST', path, body)).status, 200)
  assert.deepEqual(calls, [['1st', [{ scope: 'all', limitId: 'x' }], 'antigravity']])
  const older = createAccountsApi({ accounts: { list: async () => ({ harnesses: [{ harness: 'claude' }] }), resetLimits: assert.fail } })
  const refused = await call(older, 'POST', path, body)
  assert.equal(refused.status, 404)
  assert.deepEqual(refused.body, { error: 'NOT_FOUND' })
  assert.equal(await call(modern, 'POST', '/api/accounts/codex/1st/limits/reset', body), false)
  assert.equal((await call(createAccountsApi({ accounts: { list: async () => ({ harnesses: [] }), resetLimits }, internal: true }), 'POST', path, body)).status, 403)
})

test('scope-aware reset preserves exact observations and leaves stale limits in place', async () => {
  const observations = [
    ['antigravity', 'third_party'],
    ['codex', 'all'],
    ['grok', 'all'],
    ['cursor', 'other_models:composer-2'],
    ['gemini-web', 'model:carbon'],
    ['opencode', 'trial'],
    ['opencode', 'credit'],
  ]
  for (const [harness, scope] of observations) {
    const remaining = [{ scope, limitId: 'new-observation' }]
    const observedLimits = [{ scope, limitId: 'previous-observation' }]
    const calls = []
    const accounts = {
      list: () => ({ harnesses: [{ harness }] }),
      resetLimits(slot, limits, target) {
        calls.push([slot, limits, target])
        return { slot, clearedScopes: [], limits: remaining }
      },
    }
    const owner = createAccountsApi({ accounts })
    const path = `/api/accounts/${harness}/1st/limits/reset`
    const body = JSON.stringify({ observedLimits })
    const legacy = await call(owner, 'POST', path, body)
    if (harness === 'antigravity') assert.equal(legacy.status, 400)
    else assert.equal(legacy, false)
    const exact = await call(owner, 'POST', `${path}?limitScopes=exact`, body)
    assert.equal(exact.status, 200)
    assert.deepEqual(exact.body, { slot: '1st', clearedScopes: [], limits: remaining })
    assert.deepEqual(calls, [['1st', observedLimits, harness]])

    const internal = createAccountsApi({ accounts, internal: true })
    assert.equal((await call(internal, 'POST', `${path}?limitScopes=exact`, body)).status, 403)
    const older = createAccountsApi({ accounts: { list: () => ({ harnesses: [{ harness: 'claude' }] }), resetLimits: assert.fail } })
    assert.equal((await call(older, 'POST', `${path}?limitScopes=exact`, body)).status, 404)
  }
})

test('legacy Antigravity reset keeps partial limits out of its response', async () => {
  const owner = createAccountsApi({ accounts: {
    list: () => ({ harnesses: [{ harness: 'antigravity' }] }),
    resetLimits: slot => ({ slot, clearedScopes: ['all'], limits: [{ scope: 'third_party', limitId: 'remaining' }] }),
  } })
  const body = JSON.stringify({ observedLimits: [{ scope: 'all', limitId: 'confirmed' }] })
  const response = await call(owner, 'POST', '/api/accounts/antigravity/1st/limits/reset', body)
  assert.equal(response.status, 200)
  assert.deepEqual(response.body, { slot: '1st', clearedScopes: ['all'], limits: [] })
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

test('Owner login deletion maps DELETE .../login to accounts.removeLogin and its errors', async () => {
  const calls = []
  const removeLogin = async (harness, slot) => { calls.push([harness, slot]); return { harness, slot, loggedIn: false } }
  const owner = createAccountsApi({ accounts: { removeLogin } })
  const path = '/api/accounts/claude/2nd/login'
  const ok = await call(owner, 'DELETE', path)
  assert.equal(ok.status, 200); assert.deepEqual(ok.body, { harness: 'claude', slot: '2nd', loggedIn: false }); assert.deepEqual(calls, [['claude', '2nd']])
  assert.equal((await call(owner, 'POST', path)).status, 405)
  assert.equal((await call(createAccountsApi({ accounts: { removeLogin }, internal: true }), 'DELETE', path)).status, 403)
  assert.equal((await call(createAccountsApi({ accounts: { list: async () => ({}) } }), 'DELETE', path)).status, 404)
  assert.equal(await call(owner, 'DELETE', '/api/accounts/codex/1st/login'), false)
  for (const code of ['ACCOUNT_SLOT_INVALID', 'ACCOUNT_HARNESS_INVALID']) {
    const bad = createAccountsApi({ accounts: { removeLogin: async () => { throw Object.assign(new Error(code), { code }) } } })
    const response = await call(bad, 'DELETE', path)
    assert.equal(response.status, 400); assert.deepEqual(response.body, { error: code })
  }
  const old = createAccountsApi({ accounts: { removeLogin: async () => { throw Object.assign(new Error('x'), { code: 'EXECUTION_REQUEST_INVALID' }) } } })
  assert.equal((await call(old, 'DELETE', path)).status, 404)
})
