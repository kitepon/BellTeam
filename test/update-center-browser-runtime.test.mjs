import assert from 'node:assert/strict'
import test from 'node:test'
import { createUpdateCenter } from '../src/update-center.mjs'

const state = { state: 'degraded', converged: true, installedDigest: 'sha256:' + 'a'.repeat(64), pin: 'sha256:' + 'a'.repeat(64), build: { version: '1.0.0', chromium: null },
  slots: [{ slot: 'gemini-web', state: 'wedged', clients: 1 }], lastWedge: null, probe: { at: '2026-12-19T00:00:00.000Z', ok: false } }

test('browser-runtime row appears only with a sidecar, offers restart only when needed, and plans without a container restart', async () => {
  const none = await createUpdateCenter({ browserRuntime: { snapshot: async () => null } }).snapshot()
  assert.ok(!none.components.some(row => row.id === 'browser-runtime'))
  const center = createUpdateCenter({ browserRuntime: { snapshot: async () => state, plan: async input => ({ ...input }), hasPlan: () => false, hasOperation: () => false } })
  const row = (await center.snapshot()).components.find(item => item.id === 'browser-runtime')
  assert.deepEqual([row.status.actionRequired, row.status.action, row.browserRuntime.state], [true, 'restart', 'degraded'])
  const ready = createUpdateCenter({ browserRuntime: { snapshot: async () => ({ ...state, state: 'ready' }) } })
  assert.equal((await ready.snapshot()).components.find(item => item.id === 'browser-runtime').status.action, null)
  const plan = await center.plan({ scope: 'component', componentId: 'browser-runtime', action: 'restart' })
  assert.equal(plan.impact.containerRestart, false)
})
