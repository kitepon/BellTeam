import assert from 'node:assert/strict'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createAuthCore } from '../src/auth-mediation/core.mjs'
import { createItemCache, itemNotFound, itemUnreadable, opRunner } from '../src/auth-mediation/items.mjs'
import { emptyPolicy } from '../src/auth-mediation/policy.mjs'
import { BROWSER_CALLER } from '../src/auth-mediation/browser-login.mjs'
import { createAuthMediationService } from '../src/auth-mediation/service.mjs'
import { createPolicyStore } from '../src/auth-mediation/policy.mjs'
import { createVendorHostClient } from '../src/auth-mediation/vendor-client.mjs'
import { maskStderrLine } from '../src/module-child-restart.mjs'
import { validateAuthMediationResult } from '../src/auth-mediation-protocol.mjs'

const SECRET = 'sk-live-abcdef123456'

test('opRunner: only 1Password saying there is no such item is not-found; no error carries stderr or arguments', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'op-')); t.after(() => rm(dir, { recursive: true, force: true }))
  const exe = join(dir, 'op')
  await writeFile(exe, `#!/bin/sh
case "$1" in
  ok) echo '{}' ;;
  missing) echo "[ERROR] 2026/12/23 04:01:33 \\"missing\\" isn't an item in the \\"v\\" vault." >&2; exit 1 ;;
  quoted) echo '[ERROR] request for "x\\\\" isn'"'"'t an item" failed: ${SECRET}' >&2; exit 1 ;;
  vault) echo '[ERROR] "v" isn'"'"'t a vault in this account. ${SECRET}' >&2; exit 1 ;;
  slow) exec sleep 5 ;;
  big) exec head -c 2000000 /dev/zero ;;
esac
`)
  await chmod(exe, 0o700)
  const run = opRunner({ exe, withToken: use => use('token'), timeoutMs: 500 })
  const failure = async arg => run([arg]).then(() => assert.fail(arg), error => error)
  assert.equal(await run(['ok']), '{}\n')
  assert.equal((await failure('missing')).code, 'AUTH_ITEM_NOT_FOUND')
  for (const [arg, opClass] of [['quoted', 'op_failed'], ['vault', 'op_failed'], ['slow', 'op_timeout'], ['big', 'op_failed']]) {
    const error = await failure(arg)
    assert.equal(error.opClass, opClass, arg); assert.equal(error.message, 'AUTH_ITEM_UNREADABLE'); assert.equal(error.cause, undefined)
  }
  assert.equal((await opRunner({ exe: join(dir, 'none'), withToken: use => use('token') })(['x']).catch(e => e)).opClass, 'op_failed')
})

test('items.get: output that is not item JSON is op_failed without quoting it; a failure is not cached', async () => {
  for (const out of [SECRET, '5', 'null', '[]', '{"fields":5}']) {
    let reads = 0
    const items = createItemCache({ runOp: async () => { reads++; return out } })
    for (let i = 0; i < 2; i++) {
      const error = await items.get('x', 'v', 60).catch(e => e)
      assert.equal(error.opClass, 'op_failed', out); assert.ok(!error.message.includes(SECRET))
    }
    assert.equal(reads, 2)
  }
})

test('every request kind tells a failed read from a missing item', async () => {
  const caller = '/srv/x/caller.sock', unit = { unit: caller, cwd: caller, via: 'host-socket' }
  const commands = ['node app.mjs', 'wrapkey k wrap', 'http k', 'run k', 'mail k read', 'gmail k read']
  const policy = { ...emptyPolicy(), vault: 'v', units: { [caller]: { grants: commands.map(command => ({ command })) }, [BROWSER_CALLER]: { grants: [{ command: 'browser-login k' }] } } }
  let failure
  const lines = []
  const core = createAuthCore({ store: { read: async () => structuredClone(policy), write: async () => {} }, items: createItemCache({ runOp: async () => { throw failure() } }), audit: line => lines.push(line), roots: () => ({}) })
  const ask = () => [
    core.resolve({ command: ['node', 'app.mjs'], ...unit }),
    core.keyuse({ action: 'wrap', name: 'k', data: 'AAAA', ...unit }),
    core.http({ name: 'k', method: 'GET', path: '/', ...unit }),
    core.http({ name: 'k', method: 'GET', path: '/', stream: '/tmp/s', ...unit }),
    core.run({ name: 'k', stream: '/tmp/s', ...unit }),
    core.mail({ action: 'read', name: 'k', ...unit }),
    core.gmail({ action: 'list', name: 'k', ...unit }),
    core.browserLogin({ item: 'browser-login k', origin: 'https://accounts.google.com' }),
  ]
  for (const opClass of ['op_failed', 'op_timeout', 'no_token']) {
    failure = () => itemUnreadable(opClass); lines.length = 0
    const [resolve, keyuse, http, stream, run, mail, gmail, browser] = await Promise.all(ask())
    const plain = { outcome: 'error', error: `The secret could not be read (${opClass}).` }
    const { request_id, ...key } = keyuse
    assert.ok(request_id)
    for (const answer of [resolve, key, http, stream, run]) assert.deepEqual(answer, plain)
    assert.deepEqual(mail, { outcome: 'error', error: 'MAIL_NOT_SUBMITTED', detail: 'item' })
    assert.deepEqual(gmail, { outcome: 'error', error: 'GMAIL_FAILED', detail: 'item' })
    assert.deepEqual(browser, { ok: false, outcome: 'error' })
    await new Promise(r => setImmediate(r))
    assert.equal(lines.length, 8)
    for (const line of lines) assert.deepEqual([line.outcome, line.op_class], ['error', opClass])
  }
  failure = itemNotFound
  for (const answer of await Promise.all(ask())) assert.equal(answer.outcome, 'not-registered')
})

const heldItem = (value, cache) => JSON.stringify({ fields: [{ label: 'TOKEN', value }, ...(cache === undefined ? [] : [{ label: 'cache_seconds', value: String(cache) }])] })

// A cache with a clock and an op whose next answer the test chooses.
function heldLab() {
  const s = { time: 0, reads: 0, next: async () => heldItem('old') }
  s.items = createItemCache({ runOp: () => { s.reads++; return s.next() }, now: () => s.time, heldWaitMs: 20 })
  s.get = () => s.items.get('k', 'v', 60)
  s.fail = opClass => { s.next = async () => { throw itemUnreadable(opClass) } }
  s.hang = () => { let done; s.next = () => new Promise((resolve, reject) => { done = { resolve, reject } }); return () => done }
  return s
}
const tick = () => new Promise(resolve => setImmediate(resolve))

test('held: each failure class answers the held copy for one more period, and the next good read replaces it', async () => {
  for (const opClass of ['no_token', 'token_unreachable', 'op_timeout', 'op_failed']) {
    const s = heldLab(); await s.get(); s.time = 61000; s.fail(opClass)
    assert.deepEqual(await s.get(), { fields: { TOKEN: 'old' }, hit: true, stale: opClass })
    s.time = 119999; assert.equal((await s.get()).stale, opClass)
    s.time = 120000; assert.equal((await s.get().catch(e => e)).opClass, opClass)
  }
  const s = heldLab(); await s.get(); s.time = 61000; s.fail('op_failed'); await s.get()
  s.next = async () => heldItem('new'); await s.get(); await tick()
  assert.deepEqual(await s.get(), { fields: { TOKEN: 'new' }, hit: true })
})

test('held: a hanging read is answered after the short wait, shared, and later requests do not wait', async () => {
  const s = heldLab(); await s.get(); s.time = 61000; const read = s.hang()
  const both = await Promise.all([s.get(), s.get()])
  assert.deepEqual(both.map(x => x.stale), ['read_running', 'read_running'])
  assert.equal((await s.get()).stale, 'read_running'); assert.equal(s.reads, 2)
  read().resolve(heldItem('new')); await tick()
  assert.equal((await s.get()).fields.TOKEN, 'new')
})

test('held: a flush ends it, also during the running read and for another flushed name', async () => {
  for (const name of ['k', undefined, 'k sign']) {
    const s = heldLab(); await s.get(); s.time = 61000; const read = s.hang()
    const waiting = s.get().catch(e => e)
    s.items.flush(name); read().reject(itemUnreadable('no_token'))
    assert.equal((await waiting).opClass, 'no_token', String(name))
  }
  const s = heldLab(); await s.get(); s.time = 61000; s.fail('no_token'); await s.get(); s.items.flush('k')
  assert.equal((await s.get().catch(e => e)).opClass, 'no_token')
})

test('held: never for cache_seconds 0, a missing item, or a re-read that says 0', async () => {
  const zero = heldLab(); zero.next = async () => heldItem('old', 0); await zero.get(); zero.fail('no_token')
  assert.equal((await zero.get().catch(e => e)).opClass, 'no_token')
  const gone = heldLab(); await gone.get(); gone.time = 61000; gone.next = async () => { throw itemNotFound() }
  assert.equal(await gone.get(), null); gone.fail('no_token'); assert.equal((await gone.get().catch(e => e)).opClass, 'no_token')
  const now0 = heldLab(); await now0.get(); now0.time = 61000; now0.next = async () => heldItem('new', 0); await now0.get(); now0.fail('no_token')
  assert.equal((await now0.get().catch(e => e)).opClass, 'no_token')
})

test('held: exec answers hit through the protocol check and the audit says stale', async () => {
  const unit = '/srv/x/a.sock', via = { unit, cwd: unit, via: 'host-socket' }, lines = []
  const policy = { ...emptyPolicy(), vault: 'v', cache_seconds: 60, units: { [unit]: { grants: [{ command: 'node app.mjs' }] } } }
  let time = 0, next = async () => heldItem('value-123456')
  const items = createItemCache({ runOp: () => next(), now: () => time, heldWaitMs: 20 })
  const core = createAuthCore({ store: { read: async () => structuredClone(policy), write: async () => {} }, items, audit: line => lines.push(line), roots: () => ({}), now: () => new Date(time) })
  await core.resolve({ command: ['node', 'app.mjs'], ...via })
  time = 61000; next = async () => { throw itemUnreadable('token_unreachable') }
  const answer = await core.resolve({ command: ['node', 'app.mjs'], ...via })
  assert.equal(answer.cache, 'hit'); validateAuthMediationResult('resolve', answer)
  await tick()
  assert.deepEqual([lines.at(-1).outcome, lines.at(-1).cache, lines.at(-1).op_class], ['granted', 'stale', 'token_unreachable'])
})

test('held: token.clear with a failing erase drops the items; status answers no-token when secret.get fails', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'held-')); t.after(() => rm(dir, { recursive: true, force: true }))
  const policyPath = join(dir, 'policy.json'), ownerPath = join(dir, 'none'), bot = 'bot-admin', unit = '/srv/x/a.sock'
  let tokenDown = false, reads = 0
  const service = createAuthMediationService({ policyPath, auditPath: join(dir, 'audit.jsonl'), ownerPath, runOp: async () => { reads++; return heldItem('value-123456') } })
  const effect = async method => {
    if (method === 'secret.get' && tokenDown) throw new Error('down')
    if (method === 'secret.erase') throw new Error('erase failed')
    return method === 'members.roots' ? { roots: {} } : { value: 'tok' }
  }
  await writeFile(policyPath, JSON.stringify({ ...emptyPolicy(), vault: 'v', admins: [bot], units: { [unit]: { grants: [{ command: 'node app.mjs' }] } } }))
  const exec = () => service.resolve({ command: ['node', 'app.mjs'], unit, cwd: unit, via: 'host-socket' }, effect)
  await exec(); await exec(); assert.equal(reads, 1)
  await assert.rejects(service.admin({ botId: bot, verb: 'token.clear' }, effect), /erase failed/u)
  await exec(); assert.equal(reads, 2)
  tokenDown = true
  assert.deepEqual(await service.status({}, effect), { state: 'no-token' })
})

test('the child error lines stay readable through the module stderr mask', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'stderr-line-')); t.after(() => rm(dir, { recursive: true, force: true }))
  const policyPath = join(dir, 'policy.json'), ownerPath = join(dir, 'owner.json'), unit = '/srv/x/a.sock'
  await writeFile(policyPath, JSON.stringify({ ...emptyPolicy(), vault: 'v', units: { [unit]: { grants: [{ command: 'node app.mjs' }] } } }))
  await writeFile(ownerPath, '{broken', { mode: 0o600 })
  const service = createAuthMediationService({ policyPath, auditPath: join(dir, 'audit.jsonl'), ownerPath: join(dir, 'none') })
  const written = [], write = process.stderr.write
  process.stderr.write = chunk => { written.push(String(chunk)); return true }
  try {
    await service.resolve({ command: ['node', 'app.mjs'], unit, cwd: unit, via: 'host-socket' }, async method => { if (method === 'secret.get') throw Object.assign(new Error('x'), { code: 'MODULE_IPC_TIMEOUT' }); return { roots: {} } })
    await createPolicyStore(policyPath, { ownerPath, ownerUid: process.getuid() }).read()
    await createVendorHostClient({ path: join(dir, 'none.sock') })({}, 1000).catch(() => {})
  } finally { process.stderr.write = write }
  const lines = written.join('').split('\n').map(maskStderrLine)
  for (const line of ['auth-mediation TOKEN_READ_FAILED code MODULE_IPC_TIMEOUT', 'auth-mediation AUTH_OWNER_FILE_INVALID reason json', 'auth-mediation VENDOR_HOST_UNAVAILABLE reason ENOENT']) assert.ok(lines.includes(line), line)
})

// held-item.machine.json: kept -> held by a failed re-read, held -> kept by a good one, empty by a flush.
test('a held copy answers at once until a read succeeds, and a flush empties it', async () => {
  let at = 0, fail = false, reads = 0
  const cache = createItemCache({ now: () => at, runOp: async () => { reads++; if (fail) throw itemUnreadable('op_failed'); return JSON.stringify({ fields: [{ label: 'password', value: 'v' + reads }] }) } })
  await cache.get('a', 'vault', 10)
  at = 11000; fail = true
  assert.equal((await cache.get('a', 'vault', 10)).stale, 'op_failed')
  assert.equal((await cache.get('a', 'vault', 10)).stale, 'op_failed')
  await new Promise(setImmediate) // the second call's own re-read has failed too
  fail = false
  await cache.get('a', 'vault', 10) // answers from the held copy while its re-read succeeds
  await new Promise(setImmediate)
  assert.deepEqual(await cache.get('a', 'vault', 10), { fields: { password: 'v4' }, hit: true })
  cache.flush()
  assert.equal((await cache.get('a', 'vault', 10)).fields.password, 'v5')
})
