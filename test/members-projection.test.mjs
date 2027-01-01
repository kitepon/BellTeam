import assert from 'node:assert/strict'
import test from 'node:test'
import { createMembersProjection } from '../src/members-projection.mjs'
const context = generation => ({ generation, leaseId: null, rootId: 'initialize', ownerWrite: false, continuation: false })
const bot = id => ({ id, name: id, harness: 'codex', session: '' })
function publish(view, generation, revision, ids) {
  view.accept({ type: 'snapshot-start', revision }, context(generation))
  for (const id of ids) view.accept({ type: 'profile', revision, bot: bot(id) }, context(generation))
  view.accept({ type: 'snapshot-end', revision }, context(generation))
}
test('full snapshot is adopted atomically; an incomplete replacement remains stale', () => {
  let changes = 0
  const view = createMembersProjection({ onChange() { changes++ } })
  view.begin('a'); publish(view, 'a', 1, ['first', 'second'])
  view.begin('b')
  view.accept({ type: 'snapshot-start', revision: 1 }, context('b'))
  view.accept({ type: 'profile', revision: 1, bot: bot('new') }, context('b'))
  assert.deepEqual([...view.keys()], ['first', 'second']); assert.equal(view.snapshot().stale, true)
  assert.equal(view.snapshot().generation, 'a'); assert.equal(view.snapshot().revision, 1)
  view.unavailable(); assert.equal(changes, 1)
  assert.deepEqual([...view.keys()], ['first', 'second'])
  publish(view, 'b', 1, ['new']); assert.deepEqual([...view.keys()], ['new'])
  assert.equal(changes, 2); assert.equal(view.snapshot().available, true)
})
test('old generation, partial revisions, duplicates, images and replay cannot adopt a roster', () => {
  const cases = [
    (v) => v.accept({ type: 'snapshot-end', revision: 2 }, context('b')),
    (v) => v.accept({ type: 'snapshot-end', revision: 1 }, context('a')),
    (v) => { v.accept({ type: 'profile', revision: 1, bot: bot('new') }, context('b')); v.accept({ type: 'profile', revision: 1, bot: bot('new') }, context('b')) },
    (v) => v.accept({ type: 'profile', revision: 1, bot: { ...bot('new'), avatar: null } }, context('b')),
  ]
  for (const corrupt of cases) {
    const v = createMembersProjection(); v.begin('a'); publish(v, 'a', 1, ['old']); v.begin('b')
    v.accept({ type: 'snapshot-start', revision: 1 }, context('b'))
    assert.throws(() => corrupt(v)); assert.deepEqual([...v.keys()], ['old']); assert.equal(v.snapshot().stale, true)
    assert.throws(() => v.accept({ type: 'snapshot-end', revision: 1 }, context('b')))
  }
  const v = createMembersProjection(); v.begin('a'); publish(v, 'a', 4, ['old'])
  assert.throws(() => publish(v, 'a', 4, ['new'])); assert.equal(v.has('old'), true)
})
test('projection reads cannot mutate the committed roster and impose no member-count limit', () => {
  const v = createMembersProjection(); v.begin('a'); publish(v, 'a', 0, Array.from({ length: 1001 }, (_, i) => 'bot-' + i))
  for (const row of [v.get('bot-0'), [...v.values()][0], v.snapshot().profiles[0]]) assert.throws(() => { row.name = 'changed' }, TypeError)
  assert.equal(v.get('bot-0'), v.snapshot().profiles[0]) // a read copies no row
  v.snapshot().profiles.length = 0 // the list itself belongs to its reader
  assert.equal(v.get('bot-0').name, 'bot-0'); assert.equal(v.snapshot().profiles.length, 1001)
})

test('nested fields of a row are frozen too, and the sent record stays the sender\'s', () => {
  const v = createMembersProjection(); v.begin('a')
  const sent = { ...bot('n'), jobTitle: { id: 'general', name: 'general' } }
  for (const record of [{ type: 'snapshot-start', revision: 1 }, { type: 'profile', revision: 1, bot: sent }, { type: 'snapshot-end', revision: 1 }]) v.accept(record, context('a'))
  assert.throws(() => { v.get('n').jobTitle.name = 'changed' }, TypeError)
  assert.equal(Object.isFrozen(sent), false)
})

test('five-field context is required, initialization cannot claim continuation', () => {
  for (const modify of [value => { delete value.continuation }, value => { value.continuation = 'true' }, value => { value.continuation = true }]) {
    const view = createMembersProjection(); view.begin('a')
    const captured = context('a'); modify(captured)
    assert.throws(() => view.accept({ type: 'snapshot-start', revision: 1 }, captured))
    assert.equal(view.snapshot().available, false)
  }
  const view = createMembersProjection(); view.begin('a')
  const trustedLive = { ...context('a'), leaseId: 'old-live-lease', rootId: 'root', continuation: true }
  for (const record of [{ type: 'snapshot-start', revision: 1 }, { type: 'profile', revision: 1, bot: bot('continued') }, { type: 'snapshot-end', revision: 1 }]) view.accept(record, trustedLive)
  assert.equal(view.get('continued').id, 'continued')
})

test('fresh snapshot revision alone never generates a read-to-SSE feedback loop', () => {
  let events = 0
  const view = createMembersProjection({ onChange() { events++ } })
  view.begin('a'); publish(view, 'a', 1, ['same'])
  publish(view, 'a', 2, ['same']); publish(view, 'a', 3, ['same'])
  assert.equal(events, 1); assert.equal(view.snapshot().revision, 3)
  view.unavailable(); publish(view, 'a', 4, ['same']); assert.equal(events, 2)
  publish(view, 'a', 5, ['changed']); assert.equal(events, 3)
})

test('a newer snapshot-start supersedes one the child abandoned; an equal or older one is still refused', () => {
  const view = createMembersProjection(); view.begin('a'); publish(view, 'a', 1, ['old'])
  view.accept({ type: 'snapshot-start', revision: 2 }, context('a'))
  view.accept({ type: 'profile', revision: 2, bot: bot('abandoned') }, context('a'))
  publish(view, 'a', 3, ['new'])
  assert.deepEqual([...view.keys()], ['new']); assert.equal(view.snapshot().available, true)
  view.accept({ type: 'snapshot-start', revision: 4 }, context('a'))
  assert.throws(() => view.accept({ type: 'snapshot-start', revision: 4 }, context('a')))
})
test('held names the confirmed revision of the asked generation only', () => {
  const view = createMembersProjection()
  view.begin('a'); assert.equal(view.held('a'), null)
  publish(view, 'a', 3, ['first']); assert.equal(view.held('a'), 3); assert.equal(view.held('b'), null)
  view.invalidate(); assert.equal(view.held('a'), null)
  publish(view, 'a', 4, ['first']); view.unavailable(); assert.equal(view.held('a'), null)
})
