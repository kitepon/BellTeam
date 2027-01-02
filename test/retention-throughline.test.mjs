import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { savePolicy } from '../src/retention/policy.mjs'
import { createRetention } from '../src/retention/run.mjs'
import { createThroughlineRetention } from '../src/retention/throughline.mjs'

async function fixture(t, reply) {
  const root = await mkdtemp(join(tmpdir(), 'retention-throughline-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const calls = []
  const owner = createThroughlineRetention({ root, run: async (args, options) => { calls.push([args, options]); return reply(options) } })
  return { root, calls, retention: createRetention({ root, owners: [owner], destinations: { nas: { state: async () => ({ ready: true }), put: () => assert.fail('nothing is copied') } } }) }
}
const ok = { code: 0, stdout: '{"schema":"throughline.storage_prune.v1"}', stderr: '' }

test('Throughline is told the period, without a copy also in move mode, and only its own reply counts', async t => {
  const { root, calls, retention } = await fixture(t, () => ok)
  await savePolicy(root, { version: 1, mode: 'move', destination: 'nas', days: {} })
  assert.deepEqual([(await retention.run()).removed, calls[0][0]], [1, ['storage', 'prune', '--days', '7', '--json']])
  assert.equal(calls[0][1].acceptNonzero, true)
  await savePolicy(root, { version: 1, mode: 'delete', destination: null, days: { throughline: 'never' } })
  assert.equal((await retention.run()).removed, 0)
  assert.equal(calls.length, 1)
})

test('a refused or unreadable prune is a failed item and its reason is logged', async t => {
  const logged = []
  t.mock.method(console, 'error', line => logged.push(line))
  for (const reply of [{ code: 1, stdout: '{"schema":"throughline.storage_prune.v1","error_code":"THROUGHLINE_STORE_UNSAFE","message":"no"}', stderr: '' }, { code: 0, stdout: 'usage: throughline', stderr: 'unknown command' }]) {
    const { retention } = await fixture(t, () => reply)
    const result = await retention.run()
    assert.deepEqual([result.removed, result.failed], [0, [{ kind: 'throughline', item: 'shared', error: 'RETENTION_THROUGHLINE_PRUNE_FAILED' }]])
  }
  assert.equal(JSON.parse(logged[0]).reason, 'THROUGHLINE_STORE_UNSAFE')
})

test('a Body stop ends a prune still running', async t => {
  const started = Promise.withResolvers()
  t.mock.method(console, 'error', () => {})
  const { retention } = await fixture(t, ({ signal }) => new Promise((_resolve, reject) => { signal.addEventListener('abort', () => reject(signal.reason)); started.resolve() }))
  const running = retention.run()
  await started.promise
  await retention.close()
  await running
})
