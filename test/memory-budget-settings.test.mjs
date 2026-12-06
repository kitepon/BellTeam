import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { MEMORY_BUDGET_DEFAULTS, MemoryBudgetSettings, memoryBudgetRecordValid } from '../src/usage/memory-budget-settings.mjs'

async function rootFor(t) {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-memory-budget-settings-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

test('memory budget settings start with existing defaults and persist updates with optimistic revision', async t => {
  const root = await rootFor(t), changes = []
  const service = new MemoryBudgetSettings({ root, onChange: value => changes.push(value) })
  await service.initialize()
  assert.deepEqual(service.configuration(), { revision: null, settings: { ...MEMORY_BUDGET_DEFAULTS } })
  await assert.rejects(readFile(service.path), { code: 'ENOENT' })

  const saved = await service.update({ expectedRevision: null, limitGb: 48, softPercent: 60, holdPercent: 80, idleMinutes: 20 })
  assert.ok(memoryBudgetRecordValid(saved))
  assert.equal(changes.length, 1)
  assert.equal((await stat(service.path)).mode & 0o777, 0o600)

  const unchanged = await service.update({ expectedRevision: saved.revision, limitGb: 48, softPercent: 60, holdPercent: 80, idleMinutes: 20 })
  assert.deepEqual(unchanged, saved)
  assert.equal(changes.length, 1)

  const restored = new MemoryBudgetSettings({ root, onChange: () => assert.fail('restore must not trigger onChange') })
  await restored.initialize()
  assert.deepEqual(restored.configuration(), saved)
})

test('invalid ranges, soft >= hold, stale revision, and corrupt state are rejected safely', async t => {
  const root = await rootFor(t)
  const service = new MemoryBudgetSettings({ root })
  await service.initialize()

  await assert.rejects(service.update({ expectedRevision: null, limitGb: 0, softPercent: 55, holdPercent: 70, idleMinutes: 10 }), { code: 'MEMORY_BUDGET_INPUT_INVALID', status: 400 })
  await assert.rejects(service.update({ expectedRevision: null, limitGb: 32, softPercent: 70, holdPercent: 70, idleMinutes: 10 }), { code: 'MEMORY_BUDGET_THRESHOLD_ORDER_INVALID', status: 400 })
  await assert.rejects(service.update({ expectedRevision: null, limitGb: 32, softPercent: 55, holdPercent: 70, idleMinutes: 0 }), { code: 'MEMORY_BUDGET_INPUT_INVALID', status: 400 })

  const saved = await service.update({ expectedRevision: null, limitGb: 40, softPercent: 60, holdPercent: 75, idleMinutes: 15 })
  await assert.rejects(service.update({ expectedRevision: null, limitGb: 32, softPercent: 55, holdPercent: 70, idleMinutes: 10 }), { code: 'MEMORY_BUDGET_REVISION_CONFLICT', status: 409 })

  await writeFile(service.path, '{corrupt')
  const broken = new MemoryBudgetSettings({ root })
  await broken.initialize()
  assert.throws(() => broken.configuration(), { code: 'MEMORY_BUDGET_STATE_INVALID' })
})
