import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'
import { createAuditLog } from '../src/auth-mediation/audit-log.mjs'
import { validateAuthMediationRequest, validateAuthMediationResult } from '../src/auth-mediation-protocol.mjs'

const dirs = []
after(() => Promise.all(dirs.map(dir => rm(dir, { recursive: true, force: true }))))

test('retention port offers due request files once, never mixes two files and removes nothing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'audit-retention-'))
  dirs.push(dir)
  const store = join(dir, 'audit')
  let today = '2026-12-30T12:00:00.000Z'
  const log = createAuditLog({ legacyPath: join(dir, 'audit.jsonl'), now: () => new Date(today) })
  await mkdir(store)
  const big = 'x'.repeat(300 << 10)
  for (const name of ['request-2026-12-30.jsonl', 'request-2026-12-23.jsonl', 'request-2026-12-22.jsonl', 'request-2026-12-01.jsonl.gz', 'request-2026-12-01.jsonl',
    'request-2026-09-01.jsonl.gz', 'poll-2026-12-01.jsonl', 'permanent.jsonl', 'request-2026-12-02.import-5.jsonl', 'import-5.source']) await writeFile(join(store, name), big)
  const call = async (method, params) => {
    validateAuthMediationRequest(method, params, { generation: 'g' })
    const value = await log[{ 'retention.list': 'retentionList', 'retention.read': 'retentionRead', 'retention.archived': 'retentionArchived' }[method]](params)
    validateAuthMediationResult(method, value)
    return value
  }
  const items = async () => (await call('retention.list', {})).items.map(item => item.item_id)
  assert.deepEqual(await items(), ['request-2026-12-01', 'request-2026-12-22'])

  const item_id = 'request-2026-12-22', first = await call('retention.read', { item_id, offset: 0 })
  const rest = await call('retention.read', { item_id, offset: 256 << 10, name: first.name })
  assert.equal(first.eof, false)
  assert.equal(rest.eof, true)
  assert.equal(Buffer.concat([first, rest].map(part => Buffer.from(part.data, 'base64'))).toString(), big)
  await writeFile(join(store, item_id + '.jsonl.gz'), 'gz')
  await assert.rejects(call('retention.read', { item_id, offset: 256 << 10, name: first.name }))
  assert.deepEqual(await call('retention.archived', { item_id, name: first.name, bytes: first.bytes }), { outcome: 'changed' })
  assert.deepEqual(await call('retention.archived', { item_id, name: item_id + '.jsonl.gz', bytes: 2 }), { outcome: 'archived' })
  assert.deepEqual(await items(), ['request-2026-12-01'])
  assert.deepEqual(await call('retention.archived', { item_id: 'request-2026-09-01', name: 'request-2026-09-01.jsonl.gz', bytes: big.length }), { outcome: 'gone' })
  assert.throws(() => validateAuthMediationRequest('retention.read', { item_id: '../policy', offset: 0 }, { generation: 'g' }))
  assert.ok((await readdir(store)).includes(item_id + '.jsonl.gz'))

  today = '2027-03-30T12:00:00.000Z' // past 90 days: the marker goes with its file
  await rm(join(store, 'import-5.source'))
  await log.maintain()
  assert.ok(!(await readdir(store)).some(name => name.startsWith('request-2026-12-22')))
})
