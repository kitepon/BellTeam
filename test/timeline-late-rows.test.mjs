import test from 'node:test'
import assert from 'node:assert/strict'
import { TimelineIndex } from '../src/timeline-index.mjs'

const at = second => new Date(Date.UTC(2026, 11, 30, 0, 0, second)).toISOString()

// The conversation child stopped answering: each late row rebuilt the id map of a 600k-row room.
test('a late row renumbers only the rows from where it lands', () => {
  const index = new TimelineIndex()
  index.setMany(Array.from({ length: 100_000 }, (_, i) => [`k${i}`, { id: `r${i}`, at: at(i) }]))
  let writes = 0
  for (const map of [index.ids, index.positions]) {
    const set = map.set.bind(map)
    map.set = (...args) => { writes++; return set(...args) }
    map.clear = () => assert.fail('the whole map was rebuilt')
  }
  index.set('late', { id: 'late', at: at(99_957) })
  index.set('k99990', { id: 'moved', at: at(99_950) })
  index.setMany([['late2', { id: 'late2', at: at(99_980) }], ['end', { id: 'end', at: at(100_001) }]])
  assert.ok(writes < 500, `${writes} map writes`)
  assert.equal(index.indexOfId('r99990'), -1)
  assert.equal(index.indexOfId('moved'), 99_951)
})

// Same order and id positions as sorting everything, with late rows, moved rows, renamed and shared ids, in batches of any size.
test('random batches keep the order and first-id positions of a full sort', () => {
  let seed = 11
  const random = n => (seed = (seed * 1103515245 + 12345) % 2147483648) % n
  const index = new TimelineIndex(), model = new Map()
  let order = 0
  for (let batch = 0; batch < 300; batch++) {
    const entries = Array.from({ length: 1 + (batch % 7 ? random(4) : random(60)) }, () => {
      const key = model.size && !random(3) ? [...model.keys()][random(model.size)] : `k${order}-${random(1e6)}`
      const item = { id: `id${random(400)}`, at: at(batch * 2 + random(20)) }
      if (!model.has(key)) model.set(key, { item, order: order++ })
      else model.get(key).item = item
      return [key, item]
    })
    if (batch % 2) index.setMany(entries)
    else for (const [key, item] of entries) index.set(key, item)
    const sorted = [...model.values()].sort((a, b) => a.item.at.localeCompare(b.item.at) || a.order - b.order).map(row => row.item)
    assert.deepEqual(index.snapshot(), sorted)
    for (let i = 0; i < 400; i++) assert.equal(index.indexOfId(`id${i}`), sorted.findIndex(row => row.id === `id${i}`))
    for (const [key, row] of model) assert.equal(index.get(key), row.item)
  }
})
