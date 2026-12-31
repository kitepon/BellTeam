import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'
import { createAuditLog } from '../src/auth-mediation/audit-log.mjs'
import { validateAuthMediationResult } from '../src/auth-mediation-protocol.mjs'

const dirs = []
after(() => Promise.all(dirs.map(dir => rm(dir, { recursive: true, force: true }))))
const row = (day, request_id) => JSON.stringify({ time: day + 'T10:00:00.000Z', request_id, caller: 'bot:bot-a', item: 'x', outcome: 'granted' }) + '\n'

test('a search past its budget says where to go on, and the continued calls lose no line, permanent ones included', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'audit-bounded-')), store = join(dir, 'audit')
  dirs.push(dir); await mkdir(store)
  await writeFile(join(store, 'request-2026-12-30.jsonl'), row('2026-12-30', 'd30'))
  await writeFile(join(store, 'request-2026-12-29.jsonl'), row('2026-12-29', 'd29'))
  await writeFile(join(store, 'request-2026-12-28.jsonl'), row('2026-12-28', 'd28'))
  await writeFile(join(store, 'permanent.jsonl'), row('2026-12-01', 'p01') + row('2026-12-29', 'p29') + row('2026-12-30', 'p30'))
  const log = createAuditLog({ legacyPath: join(dir, 'audit.jsonl'), budgetMs: 0 }), seen = [], stops = []
  let older_than
  do {
    const out = await log.read({ last: 10, older_than })
    seen.push(...out.lines.map(l => JSON.parse(l).request_id))
    older_than = out.searched_back_to
    stops.push(older_than)
  } while (older_than)
  assert.deepEqual(stops, ['2026-12-30', '2026-12-29', undefined])
  assert.deepEqual(seen.sort(), ['d28', 'd29', 'd30', 'p01', 'p29', 'p30'])
  // a filled last answers without a continuation
  assert.equal((await log.read({ last: 1 })).searched_back_to, undefined)
  validateAuthMediationResult('admin', { outcome: 'ok', lines: [], searched_back_to: '2026-12-30' })
})
