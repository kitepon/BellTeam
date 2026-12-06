import assert from 'node:assert/strict'
import test from 'node:test'
import { createContainerMemoryControl } from '../src/container-memory-control.mjs'

const GiB = 1024 ** 3

test('container memory info returns host/container limits and active operation when supported', async () => {
  const reqId = '11111111-1111-4111-8111-111111111111'
  const control = createContainerMemoryControl({
    client: {
      memoryInfo: async () => ({
        schema: 'bellteam.container-memory-info.v1',
        supported: true,
        hostTotalBytes: 64 * GiB,
        containerLimitBytes: 20 * GiB,
        configuredMemLimit: '20g',
        minGb: 4,
        maxGb: 60,
        currentRequestId: reqId,
      }),
      memoryLimitOperation: async id => ({
        requestId: id,
        phase: 'completed',
        execution: 'succeeded',
        verification: 'succeeded',
        rollback: 'not_needed',
        error: null,
        target: { componentId: 'container-memory', limitGb: 48, limitBytes: 48 * GiB },
        updatedAt: '2026-12-06T06:00:00Z',
      }),
    },
  })
  const info = await control.info()
  assert.equal(info.supported, true)
  assert.equal(info.hostTotalBytes, 64 * GiB)
  assert.equal(info.containerLimitBytes, 20 * GiB)
  assert.equal(info.maxGb, 60)
  assert.equal(info.operation.requestId, reqId)
  assert.equal(info.operation.limitGb, 48)
})

test('container memory info falls back to cgroup memory.max when updater is unavailable', async () => {
  const control = createContainerMemoryControl({
    client: { memoryInfo: async () => { throw Object.assign(new Error('UNREADABLE'), { code: 'UNREADABLE' }) } },
    read: async () => `${20 * GiB}\n`,
  })
  const info = await control.info()
  assert.equal(info.supported, false)
  assert.equal(info.reason, 'UNREADABLE')
  assert.equal(info.containerLimitBytes, 20 * GiB)
  assert.equal(info.hostTotalBytes, null)
})

test('apply validates confirmation and range, forwards to updater, and maps errors', async () => {
  const calls = []
  const control = createContainerMemoryControl({
    client: {
      applyMemoryLimit: async params => {
        calls.push(params)
        return {
          requestId: params.requestId,
          phase: 'preparing',
          execution: 'pending',
          verification: 'pending',
          rollback: 'not_needed',
          error: null,
          target: { componentId: 'container-memory', limitGb: params.limitGb, limitBytes: params.limitGb ? params.limitGb * GiB : null },
          updatedAt: '2026-12-06T06:00:00Z',
        }
      },
    },
  })

  await assert.rejects(control.apply({ limitGb: 48, confirmContainerRestart: false }), { code: 'CONTAINER_MEMORY_RESTART_CONFIRMATION_REQUIRED', status: 409 })
  await assert.rejects(control.apply({ limitGb: 2, confirmContainerRestart: true }), { code: 'CONTAINER_MEMORY_INPUT_INVALID', status: 400 })
  await assert.rejects(control.apply({ limitGb: 48, confirmContainerRestart: true, extra: 1 }), { code: 'CONTAINER_MEMORY_INPUT_INVALID', status: 400 })

  const op = await control.apply({ limitGb: 48, confirmContainerRestart: true })
  assert.equal(op.phase, 'preparing')
  assert.equal(op.limitGb, 48)
  assert.equal(calls.length, 1)

  const unlimited = await control.apply({ limitGb: null, confirmContainerRestart: true })
  assert.equal(unlimited.limitGb, null)
  assert.equal(calls.length, 2)
})
