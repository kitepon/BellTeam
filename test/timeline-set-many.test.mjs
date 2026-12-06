import test from 'node:test'
import assert from 'node:assert/strict'
import { TimelineIndex } from '../src/timeline-index.mjs'

// setMany must give exactly what set() in order gives: same order, same id positions, replacements by key.
test('setMany equals set in order, with out-of-order rows and replacements', () => {
  let seed = 7
  const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648
  const keys = new Map(), entries = []
  for (let i = 0; i < 400; i++) {
    const replace = i > 10 && random() < 0.3, id = replace ? 'r' + Math.floor(random() * i) : 'r' + i
    const key = keys.get(id) ?? Symbol(id); keys.set(id, key)
    entries.push([key, { id, kind: 'message', message: 'm' + i, at: new Date(Date.UTC(2026, 11, 5, 0, 0, Math.floor(i * 3 - random() * 40))).toISOString() }])
  }
  const one = new TimelineIndex(), many = new TimelineIndex()
  for (const [key, item] of entries) one.set(key, item)
  many.setMany(entries)
  assert.deepEqual(many.snapshot(), one.snapshot())
  for (const [, item] of entries) assert.equal(many.indexOfId(item.id), one.indexOfId(item.id))
  for (const [key] of entries) assert.equal(many.get(key), one.get(key))
})
