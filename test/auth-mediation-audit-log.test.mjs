import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'
import { gzipSync } from 'node:zlib'
import { auditClass, createAuditLog } from '../src/auth-mediation/audit-log.mjs'

const NOW = new Date('2026-12-30T12:00:00.000Z')
const at = daysAgo => new Date(NOW.getTime() - daysAgo * 86400000).toISOString()
const poll = (time, extra = {}) => ({ time, request_id: 'p', caller: 'unit:/home/kite/.grokbot-bridge/forwarder-mac', item: 'http call-bridge-mcp-mac', method: 'GET', path: '/v0/sessions/abc/poll', outcome: 'granted', status: 200, ...extra })
const req = (time, request_id, extra = {}) => ({ time, request_id, caller: 'bot:bot-a', item: 'x', outcome: 'granted', ...extra })
const dirs = []
after(() => Promise.all(dirs.map(dir => rm(dir, { recursive: true, force: true }))))
const setup = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'audit-log-')), legacyPath = join(dir, 'audit.jsonl'), reports = []
  dirs.push(dir)
  return { dir, legacyPath, reports, store: join(dir, 'audit'), log: createAuditLog({ legacyPath, now: () => NOW, report: line => reports.push(line) }) }
}
const ids = out => out.lines.map(l => JSON.parse(l).request_id)

test('classes follow the retention ruling', () => {
  assert.equal(auditClass(req(at(0), 'a', { via: 'admin', outcome: 'grant' })), 'permanent')
  assert.equal(auditClass(req(at(0), 'a', { via: 'direct-entry' })), 'permanent')
  assert.equal(auditClass(req(at(0), 'a', { outcome: 'rotation-failed' })), 'permanent')
  assert.equal(auditClass(poll(at(0))), 'poll')
  assert.equal(auditClass(poll(at(0), { outcome: 'stream-ended', status: undefined })), 'poll')
  for (const other of [{ status: 500 }, { outcome: 'denied' }, { method: 'POST' }, { path: '/v0/sessions/abc/send' }, { caller: 'bot:bot-a' }, { item: 'http asc' }])
    assert.equal(auditClass(poll(at(0), other)), 'request')
  assert.equal(auditClass(null), 'request')
})

test('an old audit.jsonl is split by class, expired lines are dropped, the rest stays readable in time order', async () => {
  const { legacyPath, store, log, reports } = await setup()
  const rows = [req(at(200), 'old-admin', { via: 'admin', outcome: 'grant' }), req(at(91), 'too-old'), req(at(89), 'kept'), req(at(20), 'gz', { path: 'a\u2028b' }), poll(at(8), { request_id: 'poll-old' }), poll(at(1), { request_id: 'poll-new' }), req(at(0), 'today')]
  await writeFile(legacyPath, rows.map(r => JSON.stringify(r)).join('\n') + '\nnot json\n\n')
  await log.maintain()
  assert.match(reports[0], /SPLIT_DONE .*source=8 kept=6 expired=2$/u)
  await assert.rejects(stat(legacyPath))
  const names = await readdir(store)
  assert.ok(!names.some(n => n.endsWith('.source') || n.endsWith('.tmp')))
  assert.equal(names.filter(n => n.endsWith('.jsonl.gz')).length, 2) // the 89 and 20 day old request files
  assert.equal((await stat(join(store, names.find(n => n.startsWith('permanent'))))).mode & 0o777, 0o600)
  const all = await log.read({ last: 500 })
  assert.deepEqual(all.unreadable, [])
  assert.deepEqual(all.lines.filter(l => l !== 'not json').map(l => JSON.parse(l).request_id), ['old-admin', 'kept', 'gz', 'poll-new', 'today'])
  assert.deepEqual(ids(await log.read({ last: 2, match: 'bot:bot-a', since: at(30) })), ['gz', 'today'])
  assert.deepEqual(ids(await log.read({ last: 1, match: 'old-admin' })), ['old-admin'])
})

test('append writes the class file of the written day; a source not yet split is read and its partial imports are ignored and redone', async () => {
  const { store, log } = await setup()
  await log.append(req(at(0), 'live'))
  await log.append(poll(at(3), { outcome: 'stream-ended', request_id: 'late-end' })) // started days ago, written today
  assert.deepEqual((await readdir(store)).sort(), ['poll-2026-12-30.jsonl', 'request-2026-12-30.jsonl'])
  await writeFile(join(store, 'import-5.source'), JSON.stringify(req(at(10), 'from-source')) + '\n')
  await writeFile(join(store, 'request-2026-12-20.import-5.jsonl.gz'), gzipSync(JSON.stringify(req(at(10), 'stale')) + '\n'))
  assert.deepEqual(ids(await log.read({ last: 10 })), ['from-source', 'late-end', 'live'])
  await log.maintain()
  assert.deepEqual(ids(await log.read({ last: 10 })), ['from-source', 'late-end', 'live'])
})

test('a split that fails keeps the source, leaves no outputs and is retried', async () => {
  const { store, log, reports } = await setup()
  await mkdir(join(store, 'request-2026-12-30.import-7.jsonl'), { recursive: true }) // the rename onto a folder fails
  await writeFile(join(store, 'import-7.source'), [req(at(0), 'a'), req(at(0), 'v', { via: 'admin' })].map(r => JSON.stringify(r)).join('\n'))
  await log.maintain()
  assert.ok(reports.some(r => /SPLIT_KEPT stamp=7 /u.test(r)))
  assert.ok((await readdir(store)).includes('import-7.source'))
})

test('expiry, and one unreadable file is named while the rest is still answered', async () => {
  const { store, log } = await setup()
  await mkdir(store)
  const put = (name, row) => writeFile(join(store, name), JSON.stringify(row) + '\n')
  await put('poll-2026-12-22.jsonl', req(at(8), 'gone')); await put('poll-2026-12-23.jsonl', req(at(7), 'poll'))
  await put('request-2026-09-30.jsonl', req(at(91), 'gone2')); await put('permanent.jsonl', req(at(400), 'forever'))
  await writeFile(join(store, 'request-2026-12-01.jsonl.gz'), 'damaged')
  await log.maintain()
  assert.ok(!(await readdir(store)).some(n => n === 'poll-2026-12-22.jsonl' || n === 'request-2026-09-30.jsonl'))
  const out = await log.read({ last: 10 })
  assert.deepEqual(ids(out), ['forever', 'poll'])
  assert.deepEqual(out.unreadable, ['audit/request-2026-12-01.jsonl.gz'])
  assert.equal((await readFile(join(store, 'permanent.jsonl'), 'utf8')).split('\n').length, 2)
})

test('the NUL a power loss leaves does not hide the record written after it', async () => {
  const { store, log } = await setup()
  await mkdir(store)
  const line = id => JSON.stringify(req(at(0), id)) + '\n'
  await writeFile(join(store, 'request-2026-12-30.jsonl'), line('before') + '\0'.repeat(3000) + line('after') + '\0\0')
  assert.deepEqual(ids(await log.read({ last: 10, since: at(0) })), ['before', 'after'])
})
