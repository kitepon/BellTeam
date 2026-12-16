import assert from 'node:assert/strict'
import test from 'node:test'
import { bellTeamTools, callBellTeamTool } from '../src/mcp-tools.mjs'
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
  service = { readSchedules: () => [], taskEnded: async ids => ({ accepted: [...ids, 'pw-other'] }) }
  assert.deepEqual(await effects('processWaits.taskEnded', { ids: ['pw-1'] }), { accepted: ['pw-1'] })
})

test('process wait tools are registered for seats and reach the parent host; a fork and a missing host are refused', async () => {
  for (const name of ['start_process_wait', 'list_process_waits', 'extend_process_wait', 'cancel_process_wait']) {
    const tool = bellTeamTools.find(item => item.name === name)
    assert.ok(tool, name)
    assert.equal(Object.hasOwn(tool.inputSchema.properties, 'botId'), false, name)
  }
  const registry = { refresh: async () => {}, get: id => (id === 'bot-a' ? { id } : null) }
  const calls = []
  const processWaits = () => ({ list: input => (calls.push(input), { waits: [] }) })
  await callBellTeamTool({ name: 'list_process_waits', arguments: {}, from: 'bot-a', registry, processWaits })
  assert.deepEqual(calls, [{ ownerId: 'bot-a', fork: undefined }])
  await assert.rejects(callBellTeamTool({ name: 'list_process_waits', arguments: {}, from: 'bot-a', registry, processWaits: () => null }), { code: 'PROCESS_WAIT_UNAVAILABLE' })
})
