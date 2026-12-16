import assert from 'node:assert/strict'
import test from 'node:test'
import { createLatticeEffects } from '../src/lattice-facade.mjs'
import { validateLatticeEffect, validateLatticeEffectResult } from '../src/lattice-protocol.mjs'
test('process waits (L30): schedules.read rows all-or-none, taskEnded validators, facade effect', async () => {
  const row = { id: 'pw-1', name: 'build', enabled: true, nextRunAt: '2026-12-16T12:00:00.000Z', source: 'process_wait', waitState: 'needs_decision', ownerId: 'bot-a', leaseCount: 1, startedAt: '2026-12-16T11:00:00.000Z', connect: { project: 'p', plan: 'pl', task: 't' } }
  validateLatticeEffectResult('schedules.read', { schedules: [{ id: 's', name: 'n', enabled: true, nextRunAt: null }, row] })
  for (const key of ['source', 'waitState', 'ownerId', 'leaseCount', 'startedAt', 'connect']) {
    const { [key]: _, ...half } = row
    assert.throws(() => validateLatticeEffectResult('schedules.read', { schedules: [half] }), { code: 'LATTICE_IPC_INVALID' }, key)
  }
  assert.throws(() => validateLatticeEffectResult('schedules.read', { schedules: [{ ...row, waitState: 'closed' }] }), { code: 'LATTICE_IPC_INVALID' })
  assert.throws(() => validateLatticeEffectResult('schedules.read', { schedules: [{ ...row, enabled: false }] }), { code: 'LATTICE_IPC_INVALID' })
  validateLatticeEffect('processWaits.taskEnded', { ids: ['pw-1', 'pw-2'] })
  for (const ids of [[], ['x'], ['pw-1', 'pw-1'], 'pw-1']) assert.throws(() => validateLatticeEffect('processWaits.taskEnded', { ids }), { code: 'LATTICE_INVALID' })
  validateLatticeEffectResult('processWaits.taskEnded', { accepted: ['pw-1'] })
  assert.throws(() => validateLatticeEffectResult('processWaits.taskEnded', { accepted: ['x'] }), { code: 'LATTICE_IPC_INVALID' })
  const bots = { listForClient: async () => [], listSchedules: async () => [] }
  let service = null
  const effects = createLatticeEffects({ bots, messenger: {}, transport: {}, processWaits: () => service })
  await assert.rejects(effects('processWaits.taskEnded', { ids: ['pw-1'] }), { code: 'LATTICE_EFFECT_FAILED' })
  assert.deepEqual(await effects('schedules.read', {}), { schedules: [] })
  service = { readModel: async () => [], taskEnded: async ids => [...ids, 'pw-other'] }
  assert.deepEqual(await effects('processWaits.taskEnded', { ids: ['pw-1'] }), { accepted: ['pw-1'] })
})
