import assert from 'node:assert/strict'
import test from 'node:test'
import { createWorkGraphCore } from '../src/work-graph/core.mjs'
import { diffGraph, projectGraph } from '../src/work-graph/projection.mjs'
import { validateWorkGraphEffect, validateWorkGraphEffectResult, validateWorkGraphResult } from '../src/work-graph-protocol.mjs'

const members = ['a', 'b'].map(id => ({ id, name: id, color: 'sky', avatarVersion: '' }))
const working = { a: { state: 'working', turnId: 't' } }
const project = input => projectGraph({ members, turns: working, queue: [], now: 1000, ...input })

test('active clones decorate a node, never make one; leave grace takes the current count', () => {
  const on = project({ clones: { a: 2, b: 1 } })
  assert.deepEqual(on.nodes.map(node => [node.botId, node.activeCloneCount]), [['a', 2]])
  const grace = project({ turns: {}, previous: on, clones: { a: 1 }, now: 2000 })
  assert.equal(grace.nodes[0].activeCloneCount, 1)
  assert.deepEqual(diffGraph(on, grace).map(change => change.type), ['member-update'])
  const none = project({ turns: {}, previous: grace, now: 3000 })
  assert.equal(Object.hasOwn(none.nodes[0], 'activeCloneCount'), false)
  const deleting = project({ members: [{ ...members[0], deleting: true }], turns: {}, previous: on, clones: { a: 2 }, now: 2000 })
  assert.equal(Object.hasOwn(deleting.nodes[0], 'activeCloneCount'), false)
})

test('core reads clones.read; a body without it gives no count and no degraded entry', async () => {
  const effect = clones => async method => {
    if (method === 'members.list') return { members }
    if (method === 'queue.read') return { items: [] }
    if (method === 'turns.read') return { turns: working }
    if (method === 'clones.read') return clones()
    throw new Error(method)
  }
  const snap = await createWorkGraphCore().snapshot(effect(() => ({ counts: { a: 1 } })))
  validateWorkGraphResult('snapshot', snap)
  assert.equal(snap.nodes[0].activeCloneCount, 1)
  const old = await createWorkGraphCore().snapshot(effect(() => { throw new Error('WORK_GRAPH_INVALID') }))
  assert.deepEqual([old.degraded, Object.hasOwn(old.nodes[0], 'activeCloneCount')], [[], false])
})

test('protocol: counts are integers >= 1', () => {
  validateWorkGraphEffect('clones.read', {})
  validateWorkGraphEffectResult('clones.read', { counts: {} })
  validateWorkGraphEffectResult('clones.read', { counts: { a: 3 } })
  for (const bad of [{ counts: { a: 0 } }, { counts: { a: '1' } }, { counts: [] }, {}])
    assert.throws(() => validateWorkGraphEffectResult('clones.read', bad), { code: 'WORK_GRAPH_IPC_INVALID' })
})
