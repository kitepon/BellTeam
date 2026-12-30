import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { createAuditLog } from '../src/auth-mediation/audit-log.mjs'
import { createAuthMediationRetention } from '../src/auth-mediation-facade.mjs'
import { validateAuthMediationRequest, validateAuthMediationResult } from '../src/auth-mediation-protocol.mjs'
import { createAuditRetention } from '../src/retention/audit.mjs'
import { savePolicy } from '../src/retention/policy.mjs'
import { createRetention } from '../src/retention/run.mjs'

test('move mode copies a closed audit day once and leaves it; delete mode never reaches the port', async t => {
  const root = await mkdtemp(join(tmpdir(), 'retention-audit-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const big = 'x'.repeat(600 << 10)
  await mkdir(join(root, 'audit'))
  await writeFile(join(root, 'audit/request-2026-12-01.jsonl'), big)
  const log = createAuditLog({ legacyPath: join(root, 'audit.jsonl'), now: () => new Date('2026-12-30T12:00:00Z') })
  const methods = { 'retention.list': 'retentionList', 'retention.read': 'retentionRead', 'retention.archived': 'retentionArchived' }
  const calls = []
  const port = createAuthMediationRetention({ controller: { request: async (method, params) => {
    calls.push(method)
    validateAuthMediationRequest(method, params, { generation: 'g' })
    const value = await log[methods[method]](params)
    validateAuthMediationResult(method, value)
    return value
  } } })
  const files = new Map()
  const nas = {
    state: async () => ({ ready: true }),
    put: async (path, stream) => { const chunks = []; for await (const chunk of stream) chunks.push(chunk); files.set(path, Buffer.concat(chunks)) },
    read: async path => Readable.from([files.get(path)]),
    rename: async (from, to) => { files.set(to, files.get(from)); files.delete(from) },
  }
  const retention = createRetention({ root, destinations: { nas }, owners: [createAuditRetention({ port })] })
  await savePolicy(root, { version: 1, mode: 'delete', destination: null, days: {} })
  await retention.run()
  assert.deepEqual(calls, [])
  await savePolicy(root, { version: 1, mode: 'move', destination: 'nas', days: {} })
  const result = await retention.run()
  assert.deepEqual([result.failed, result.moved, result.removed], [[], 0, 0])
  const [[name, copy]] = files
  assert.match(name, /^audit\/request-2026-12-01\/[0-9a-f]{16}-request-2026-12-01\.jsonl$/u)
  assert.equal(copy.toString(), big)
  assert.deepEqual((await port.list()).items, [])
})
