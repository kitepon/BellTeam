import assert from 'node:assert/strict'
import test from 'node:test'
import { createUpdateCenter } from '../src/update-center.mjs'
import { createBrowserRuntimeUpdate } from '../src/browser-runtime-update.mjs'
import { createUpdateJobReader } from '../src/update-job-reader.mjs'

const state = { state: 'degraded', converged: true, actionRequired: true, installedDigest: 'sha256:' + 'a'.repeat(64), pin: 'sha256:' + 'a'.repeat(64), build: { version: '1.0.0', chromium: null },
  slots: [{ slot: 'gemini-web', state: 'wedged', clients: 1 }], lastWedge: null, probe: { at: '2026-12-19T00:00:00.000Z', ok: false } }

test('browser-runtime row appears only with a sidecar, offers restart only when needed, and plans without a container restart', async () => {
  const none = await createUpdateCenter({ browserRuntime: { snapshot: async () => null } }).snapshot()
  assert.ok(!none.components.some(row => row.id === 'browser-runtime'))
  const center = createUpdateCenter({ browserRuntime: { snapshot: async () => state, plan: async input => ({ ...input }), hasPlan: () => false, hasOperation: () => false } })
  const row = (await center.snapshot()).components.find(item => item.id === 'browser-runtime')
  assert.deepEqual([row.status.actionRequired, row.status.action, row.browserRuntime.state], [true, 'restart', 'degraded'])
  const ready = createUpdateCenter({ browserRuntime: { snapshot: async () => ({ ...state, state: 'ready', actionRequired: false }) } })
  assert.equal((await ready.snapshot()).components.find(item => item.id === 'browser-runtime').status.action, null)
  const plan = await center.plan({ scope: 'component', componentId: 'browser-runtime', action: 'restart' })
  assert.equal(plan.impact.containerRestart, false)
  const noDigest = await createBrowserRuntimeUpdate({ monitor: { snapshot: async () => ({ ...state, installedDigest: null }) }, client: {} }).plan({ action: 'restart' })
  assert.equal(noDigest.targets[0].current.version, '1.0.0')
})

test('restart job holds the browser, runs the host operation once, and releases the hold when the job ends', async () => {
  const events = []
  let phase = 'applying'
  const client = { restartCompanion: async params => (events.push('host'), { admission: 'accepted', phase: 'preparing', execution: 'pending', verification: 'pending', error: null, jobId: params.requestId }),
    operation: async () => ({ admission: 'accepted', phase, execution: 'succeeded', verification: 'succeeded', error: null, jobId: 'j' }) }
  const provider = createBrowserRuntimeUpdate({ monitor: { snapshot: async () => state }, client, hold: { acquire: async () => events.push('hold'), release: async () => events.push('release') } })
  await assert.rejects(provider.plan({ action: 'update' }), { code: 'UPDATE_ACTION_UNSUPPORTED' })
  const plan = await provider.plan({ action: 'restart' })
  const requestId = '33333333-3333-4333-8333-333333333333'
  assert.equal((await provider.start({ planId: plan.planId, requestId })).phase, 'preparing')
  assert.deepEqual(events, ['hold', 'host'])
  assert.equal((await provider.operation(requestId)).phase, 'applying'); assert.deepEqual(events, ['hold', 'host'])
  phase = 'completed'; await provider.operation(requestId); await provider.operation(requestId)
  assert.deepEqual(events, ['hold', 'host', 'release'])
  // restart is the operator path even when nothing requires it; only an absent sidecar refuses
  await createBrowserRuntimeUpdate({ monitor: { snapshot: async () => ({ ...state, state: 'ready', actionRequired: false }) }, client }).plan({ action: 'restart' })
  await assert.rejects(createBrowserRuntimeUpdate({ monitor: { snapshot: async () => null }, client }).plan({ action: 'restart' }), { code: 'UPDATE_COMPONENT_NOT_INSTALLED' })
})

test('a companion job is read through the container client by kind companion', async () => {
  const jobId = '55555555-5555-4555-8555-555555555555', at = String(1_796_800_000_000_000_000n)
  const job = { schema: 'bellteam.update-job.v1', jobId, idempotencyKey: jobId, kind: 'companion', target: { catalogSha256: '0'.repeat(64), moduleId: 'browser-runtime', versionId: 'sha256:' + 'b'.repeat(64) },
    state: 'queued', reason: null, transitions: [{ state: 'queued', atNs: at }], updatedAtNs: at }
  const reader = createUpdateJobReader({ container: { job: async () => job }, module: { job: async () => { throw new Error('wrong client') } } })
  assert.equal((await reader.job('companion', jobId)).job.kind, 'companion')
})

test('ready but not converged says the restart brings it to the release version, not "normal"', async () => {
  const center = createUpdateCenter({ browserRuntime: { snapshot: async () => ({ ...state, state: 'ready', converged: false, actionRequired: true }) } })
  const row = (await center.snapshot()).components.find(item => item.id === 'browser-runtime')
  assert.ok(!row.status.line.includes('正常'), row.status.line)
  assert.deepEqual([row.status.tone, row.status.action], ['attention', 'restart'])
})

test('the hold is released by the server when nobody polls, and the operation carries a non-empty impact and the job', async () => {
  const events = []
  let phase = 'applying'
  const job = { schema: 'bellteam.update-job.v1', jobId: '66666666-6666-4666-8666-666666666666', idempotencyKey: '66666666-6666-4666-8666-666666666666', kind: 'companion',
    target: { catalogSha256: '0'.repeat(64), moduleId: 'browser-runtime', versionId: 'sha256:' + 'b'.repeat(64) }, state: 'queued', reason: null,
    transitions: [{ state: 'queued', atNs: '1796800000000000000' }], updatedAtNs: '1796800000000000000' }
  const client = { restartCompanion: async params => ({ admission: 'accepted', phase: 'preparing', execution: 'pending', verification: 'pending', error: null, jobId: params.requestId, job }),
    operation: async () => ({ admission: 'accepted', phase, execution: 'succeeded', verification: 'succeeded', error: null, jobId: 'j' }) }
  const provider = createBrowserRuntimeUpdate({ monitor: { snapshot: async () => state }, client, pollMs: 5, hold: { acquire: async () => events.push('hold'), release: async () => events.push('release') } })
  const plan = await provider.plan({ action: 'restart' })
  const started = await provider.start({ planId: plan.planId, requestId: '77777777-7777-4777-8777-777777777777' })
  assert.ok(started.plan.impact.description.length > 0); assert.equal(started.jobs[0].kind, 'companion')
  phase = 'completed'
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.deepEqual(events, ['hold', 'release'])
})
