import './helpers/no-live-root.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, existsSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { recordBugLock, nextLocks } from '../src/lattice/bug-lock.mjs'
import { latticeToolHandlers } from '../src/lattice/mcp.mjs'
import { doneRootCauseRefusal } from '../src/lattice/add-gate.mjs'

const seat = 'bot-0a1b2c3d'
const setup = () => { const root = mkdtempSync(join(tmpdir(), 'bug-lock-')); mkdirSync(join(root, 'bots', seat), { recursive: true }); return root }
const ledger = root => JSON.parse(readFileSync(join(root, 'state/bug-cause-locks', `${seat}.json`), 'utf8'))
const call = (root, args, cli, exitCode = 0) => recordBugLock({ from: seat, project: 'bellteam', args, result: { exitCode, result: cli }, root, log: () => {} })

test('start adds a lock for a bug without cause, cause/done/retract remove it', () => {
  const root = setup()
  call(root, ['todo', 'start', '--plan', 'p', '--task', 't'], { task_kind: 'bug', has_cause: false })
  assert.deepEqual(ledger(root), { schema: 'bellteam.bug-cause-lock.v1', botId: seat, locks: [{ project: 'bellteam', plan: 'p', task: 't' }] })
  call(root, ['todo', 'cause', '--plan', 'p', '--task', 't'], { has_cause: true })
  assert.deepEqual(ledger(root).locks, [])
  assert.equal(statSync(join(root, 'state/bug-cause-locks')).mode & 0o777, 0o711)
  assert.equal(statSync(join(root, 'state/bug-cause-locks', `${seat}.json`)).mode & 0o777, 0o644)
  call(root, ['todo', 'start', '--plan', 'p', '--task', 'u'], { task_kind: 'task', has_cause: false })
  assert.deepEqual(ledger(root).locks, [])
  call(root, ['todo', 'start', '--plan', 'p', '--task', 'v'], { task_kind: 'bug', has_cause: false })
  call(root, ['todo', 'retract', '--plan', 'p', '--task', 'v', '--reason', 'x'], {})
  assert.deepEqual(ledger(root).locks, [])
})

test('session-context replaces only that chart entries; failures and foreign seats write nothing', () => {
  const root = setup()
  call(root, ['todo', 'start', '--plan', 'p', '--task', 't'], { task_kind: 'bug', has_cause: false })
  const own = [{ plan_key: 'q', task_id: 'a', status: 'in-progress', task_kind: 'bug', has_cause: false }, { plan_key: 'q', task_id: 'b', status: 'in-progress', task_kind: 'bug', has_cause: true }]
  call(root, ['session-context'], { turn: { own } })
  assert.deepEqual(ledger(root).locks, [{ project: 'bellteam', plan: 'q', task: 'a' }])
  assert.equal(nextLocks([], { project: 'x', args: ['status'], cli: {} }), null)
  assert.equal(call(root, ['todo', 'done', '--plan', 'q', '--task', 'a'], {}, 1), false)
  assert.equal(ledger(root).locks.length, 1)
  assert.equal(recordBugLock({ from: 'owner', project: 'x', args: ['todo', 'done'], result: { exitCode: 0, result: {} }, root }), false)
  assert.equal(recordBugLock({ from: 'bot-ffffffff', project: 'x', args: ['todo', 'done', '--plan', 'p', '--task', 't'], result: { exitCode: 0, result: {} }, root }), false)
  assert.equal(existsSync(join(root, 'bots', 'bot-ffffffff')), false)
})

test('done gate passes a bug task whose has_cause is true without 原因:', async () => {
  const card = { id: 'bellteam/p/t', projectId: 'bellteam', plan: 'p', task: 't', kind: 'bug' }
  const addGate = { admitDone: async target => { throw doneRootCauseRefusal(target) } }
  const runs = []
  const mk = hasCause => ({ run: async params => { runs.push(params.args.join(' ')); return params.args[1] === 'show' ? { exitCode: 0, result: { has_cause: hasCause } } : { exitCode: 0, result: {} } }, chart: async () => ({ projectId: 'bellteam', state: 'verified', cards: [card] }) })
  const args = { project: 'bellteam', args: ['todo', 'done', '--plan', 'p', '--task', 't'] }
  await latticeToolHandlers.lattice({ lattice: mk(true), from: 'owner', args, addGate })
  assert.ok(runs.includes('todo done --plan p --task t'))
  await assert.rejects(latticeToolHandlers.lattice({ lattice: mk(false), from: 'owner', args, addGate }), { code: 'TODO_DONE_ROOT_CAUSE_REQUIRED' })
})

test('a PENDING todo cause writes nothing at accept time; onLate records it when it lands', async () => {
  const src = await (await import('node:fs/promises')).readFile(new URL('../src/application-services.mjs', import.meta.url), 'utf8')
  assert.match(src, /recordBugLock\(\{ from: late\.from, project: late\.projectId, args: late\.args, result: late\.value \}\)/u)
  // A late success is silent: the ledger is written first, then only a refusal or an error is sent.
  assert.match(src, /late\.value \}\)\n[^\n]*\n\s*if \(!late\.error && late\.value\.exitCode === 0\) return\n\s*return latticeEffects/u)
  const root = setup()
  call(root, ['todo', 'start', '--plan', 'p', '--task', 't'], { task_kind: 'bug', has_cause: false })
  assert.equal(call(root, ['todo', 'cause', '--plan', 'p', '--task', 't'], { code: 'LATTICE_WRITE_PENDING' }, null), false)
  assert.equal(ledger(root).locks.length, 1)
  assert.equal(call(root, ['todo', 'cause', '--plan', 'p', '--task', 't'], { has_cause: true }), true)
  assert.deepEqual(ledger(root).locks, [])
})
