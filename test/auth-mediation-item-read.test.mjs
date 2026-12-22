import assert from 'node:assert/strict'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createAuthCore } from '../src/auth-mediation/core.mjs'
import { createItemCache, itemNotFound, itemUnreadable, opRunner } from '../src/auth-mediation/items.mjs'
import { emptyPolicy } from '../src/auth-mediation/policy.mjs'
import { BROWSER_CALLER } from '../src/auth-mediation/browser-login.mjs'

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
