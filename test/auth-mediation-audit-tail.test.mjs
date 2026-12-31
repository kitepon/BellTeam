import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createAuthMediationService } from '../src/auth-mediation/service.mjs'

test('admin audit: last N, since and match come from a streamed read; a missing file is empty; a large file does not matter', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'audit-tail-')), auditPath = join(dir, 'audit.jsonl')
  t.after(() => rm(dir, { recursive: true, force: true }))
  const service = createAuthMediationService({ policyPath: join(dir, 'policy'), auditPath, lab: { botId: 'bot-aaaaaaaa' } })
  const effect = async method => method === 'members.roots' ? { roots: { 'bot-aaaaaaaa': '/seat' } } : assert.fail(method)
  const audit = args => service.admin({ cwd: '/seat', verb: 'audit', args }, effect)
  assert.deepEqual(await audit({ last: 5 }), { outcome: 'ok', lines: [] }) // no file yet
  const rows = Array.from({ length: 2000 }, (_, i) => JSON.stringify({ time: new Date(Date.UTC(2026, 11, 1, 0, 0, i)).toISOString(), request_id: 'r' + i, item: i % 100 === 0 ? 'sshkey a sign' : 'x', outcome: 'granted' }))
  await writeFile(auditPath, rows.join('\n') + '\n')
  const last3 = await audit({ last: 3 }); assert.deepEqual(last3.lines.map(l => JSON.parse(l).request_id), ['r1997', 'r1998', 'r1999'])
  const since = await audit({ last: 500, since: new Date(Date.UTC(2026, 11, 1, 0, 33, 0)).toISOString() }); assert.equal(since.lines.length, 2000 - 1980 > 500 ? 500 : 20); assert.equal(JSON.parse(since.lines[0]).request_id, 'r1980')
  const matched = await audit({ last: 500, match: 'sshkey a sign' }); assert.equal(matched.lines.length, 20); assert.equal(JSON.parse(matched.lines.at(-1)).request_id, 'r1900')
  assert.equal((await audit({ last: 5, older_than: '2026-02-31' })).outcome, 'error') // not a real date
  assert.deepEqual((await audit({ last: 5, older_than: '2026-12-01' })).lines, []) // a continuation does not reread the unsplit source
  assert.equal((await service.admin({ cwd: '/elsewhere', verb: 'audit', args: {} }, effect)).outcome, 'denied')
  await writeFile(auditPath, 'x'.repeat(40 << 20) + '\n' + rows.slice(-2).join('\n') + '\n') // one 40 MiB line and two rows: still answered, the long line is just a line
  assert.equal((await audit({ last: 2, match: 'r19' })).lines.length, 2)
})
