import test from 'node:test'
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { createDiagramViewParentChannel } from '../src/diagram-view-ipc.mjs'
import { validateDiagramViewControl, validateDiagramViewEffect, validateDiagramViewRequest } from '../src/diagram-view-protocol.mjs'
import { waitNotificationsChildClose } from '../src/notifications-ipc.mjs'

const generation = 'builtin:fixture'
const views = [{ diagram: null, task: null }]

test('protocol: requests and effects reject bad shapes', () => {
  validateDiagramViewRequest('snapshot', { projectId: 'alpha', views, build: null }, { generation })
  validateDiagramViewRequest('refresh', { projectId: 'alpha', views: [...views, ...views], build: 'pending' }, { generation })
  for (const [method, params] of [['snapshot', { projectId: 'alpha', views: [...views, ...views], build: null }], ['refresh', { projectId: '../x', views, build: null }],
    ['refresh', { projectId: 'alpha', views: [{ diagram: 'a/b', task: null }], build: null }], ['other', {}]])
    assert.throws(() => validateDiagramViewRequest(method, params, { generation }), { code: 'DIAGRAM_VIEW_INVALID' })
  assert.throws(() => validateDiagramViewEffect('run', { projectId: 'alpha' }), { code: 'DIAGRAM_VIEW_INVALID' })
  assert.throws(() => validateDiagramViewControl('stop', {}), { code: 'DIAGRAM_VIEW_CONTROL_INVALID' })
})

test('a real child renders through its one effect, then quiesces and exits', async t => {
  const child = fork(new URL('./fixtures/diagram-view-child.mjs', import.meta.url), ['builtin'], { serialization: 'advanced' })
  t.after(() => child.kill())
  const ended = waitNotificationsChildClose(child)
  const asked = []
  const channel = createDiagramViewParentChannel(child, { generation, onEffect: async (method, params) => {
    asked.push([method, params])
    return { schema: 'bellteam.lattice-diagram-feed.v1', projectId: params.projectId, repository: 'o/r', snapshot: null, tasks: [], degraded: [] }
  } })
  await channel.control('initialize', { generation, mode: 'restore' }, 45000)
  assert.equal((await channel.ready).protocolVersion, 1)
  await channel.control('resume')
  const result = await channel.request('snapshot', { projectId: 'alpha', views, build: 'pending' })
  assert.equal(result.views[0].status, 'building')
  assert.deepEqual(asked, [['diagrams.feed', { projectId: 'alpha' }]])
  await channel.control('quiesce', {}, 60000)
  await channel.control('exit')
  assert.deepEqual(await ended, { code: 0, signal: null })
  channel.reaped()
})
