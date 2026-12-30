import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { createRetentionApi } from '../src/http-retention-api.mjs'
import { readPolicy, savePolicy, DEFAULT_POLICY } from '../src/retention/policy.mjs'
import { createRetention } from '../src/retention/run.mjs'

const NOW = Date.parse('2027-03-01T00:00:00Z')
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'retention-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const items = new Map([['a', 'alpha'], ['b', 'beta']]), calls = [], files = new Map(), told = []
  const owner = { kind: 'chat',
    list: async ({ before }) => { calls.push(['list', before.toISOString()]); return [...items.keys()].map(item_id => ({ item_id })) },
    export: async id => ({ name: 'day.jsonl', stream: Readable.from([items.get(id)]), proof: items.get(id) }),
    remove: async (id, options) => { calls.push(['remove', id, options.stored ?? null]); items.delete(id); return 'removed' } }
  const nas = { ready: true, corrupt: false,
    state: async () => nas.ready ? { ready: true } : { ready: false, reason: 'unreachable' },
    put: async (path, stream) => { const chunks = []; for await (const chunk of stream) chunks.push(Buffer.from(chunk)); files.set(path, Buffer.concat(chunks)) },
    read: async path => Readable.from([nas.corrupt ? Buffer.from('x') : files.get(path)]),
    rename: async (from, to) => { files.set(to, files.get(from)); files.delete(from) } }
  const retention = createRetention({ root, owners: [owner], destinations: { nas }, now: () => NOW, notify: async reason => { told.push(reason) } })
  return { root, items, calls, files, told, owner, nas, retention }
}
const move = { version: 1, mode: 'move', destination: 'nas', days: {} }

test('with no policy file the default deletes past the default period', async t => {
  const { retention, calls, items } = await fixture(t)
  assert.equal((await retention.run()).removed, 2)
  assert.equal(items.size, 0)
  assert.equal(calls[0][1], new Date(NOW - 90 * 86_400_000).toISOString())
})

test('move copies, checks and only then removes; the stored name carries the digest', async t => {
  const { root, retention, calls, files } = await fixture(t)
  await savePolicy(root, move)
  assert.equal((await retention.run()).moved, 2)
  const stored = calls.filter(call => call[0] === 'remove').map(call => call[2])
  assert.deepEqual([...stored].sort(), [...files.keys()].sort())
  assert.match(stored[0], /^chat\/a\/[0-9a-f]{16}-day\.jsonl$/u)
  assert.equal(files.get(stored[0]).toString(), 'alpha')
})

test('a destination that is away or returns other bytes removes nothing and is told once', async t => {
  const { root, retention, items, told, nas } = await fixture(t)
  await savePolicy(root, move)
  nas.ready = false
  await retention.run()
  await retention.run()
  nas.ready = true; nas.corrupt = true
  assert.equal((await retention.run()).blocked, 'copy_mismatch')
  assert.equal(items.size, 2)
  assert.deepEqual(told, ['unreachable', 'copy_mismatch'])
})

test('move without a destination and an unreadable policy remove nothing', async t => {
  const { root, retention, items } = await fixture(t)
  await savePolicy(root, { ...move, destination: null })
  assert.equal((await retention.run()).blocked, 'not_configured')
  await writeFile(join(root, 'state/retention/policy.json'), '{')
  assert.equal((await retention.run()).blocked, 'policy_unreadable')
  assert.equal(items.size, 2)
})

test('one item that fails is kept and the others go on; never and move-only kinds are left alone', async t => {
  const { root, retention, items, owner } = await fixture(t)
  await savePolicy(root, move)
  const read = owner.export
  owner.export = async id => id === 'a' ? { name: 'day.jsonl', stream: new Readable({ read() { this.destroy(Object.assign(new Error('x'), { code: 'EACCES' })) } }) } : read(id)
  const result = await retention.run()
  assert.deepEqual([...items.keys()], ['a'])
  assert.deepEqual(result.failed, [{ kind: 'chat', item: 'a', error: 'EACCES' }])
  owner.moveOnly = true
  await savePolicy(root, DEFAULT_POLICY)
  assert.equal((await retention.run()).removed, 0)
  owner.moveOnly = false
  await savePolicy(root, { ...DEFAULT_POLICY, days: { chat: 'never' } })
  assert.equal((await retention.run()).removed, 0)
})

test('the daily run is due only a day after the last one', async t => {
  const { root, retention, calls } = await fixture(t)
  await savePolicy(root, DEFAULT_POLICY)
  await retention.runIfDue()
  await retention.runIfDue()
  assert.equal(calls.filter(call => call[0] === 'list').length, 1)
})

test('HTTP: Owner reads and saves; seats are refused', async t => {
  const { root, retention, nas } = await fixture(t)
  const serve = async internal => {
    const handle = createRetentionApi({ root, retention, destinations: { nas }, internal })
    const server = createServer((request, response) => handle(request, response, new URL(request.url, 'http://local')))
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    t.after(() => server.close())
    return `http://127.0.0.1:${server.address().port}/api/retention`
  }
  const owner = await serve(false)
  assert.deepEqual(await (await fetch(owner)).json(), { policy: { ...DEFAULT_POLICY, days: { chat: 90 } }, destinations: { nas: { ready: true } }, lastRun: null, waiting: null })
  const put = body => fetch(`${owner}/policy`, { method: 'PUT', body: JSON.stringify(body) })
  assert.equal((await put(move)).status, 200)
  assert.equal((await readPolicy(root)).mode, 'move')
  await put({ ...move, days: { lattice: 'never' } })
  await put({ ...move, days: { chat: 30 } })
  assert.equal((await readPolicy(root)).days.lattice, 'never')
  assert.equal((await put({ ...move, days: { chat: 3 } })).status, 400)
  assert.equal((await fetch(await serve(true))).status, 403)
})

test('close waits for the run in hand; afterwards nothing is removed or written', async t => {
  const { items, owner, retention } = await fixture(t)
  const listed = Promise.withResolvers(), release = Promise.withResolvers()
  owner.list = async () => { listed.resolve(); await release.promise; return [...items.keys()].map(item_id => ({ item_id })) }
  retention.start()
  await listed.promise
  let closed = false
  const closing = retention.close().then(() => { closed = true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(closed, false)
  release.resolve()
  await closing
  assert.equal(items.size, 2)
  assert.equal(await retention.status(), null)
  assert.equal(await retention.run(), null)
})
