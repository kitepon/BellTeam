import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { dirname, join, normalize, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

// Owner 2026-12-10: modules talk only through contracted ports. A src file may import another module's file only when
// that edge is already in the baseline; the baseline only shrinks (an edge that is gone must be deleted from it).
// Owner ruling 2026-12-10 (Trony, public rule): a module.json may list "public" entry files (as few as possible, ideally one
// factory/facade) that export exactly the ports in "provides". Importing a public file is always allowed; any other cross-module
// import must be in the baseline. module-kit (Molly): every src file in its source list is public, and it imports nothing outside itself.
const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const baselinePath = join(root, 'docs/architecture/module-imports-baseline.json')

function owners() {
  const map = new Map(), open = new Set()
  const dir = join(root, 'docs/architecture/modules')
  for (const id of readdirSync(dir)) {
    const file = join(dir, id, 'module.json')
    if (!existsSync(file)) continue
    const module = JSON.parse(readFileSync(file, 'utf8'))
    for (const source of module.source ?? []) map.set(normalize(source), id)
    // module-kit's whole src is public by definition, so a file added to its source list needs no second edit.
    for (const entry of id === 'module-kit' ? (module.source ?? []).filter(x => x.startsWith('src/')) : module.public ?? []) open.add(normalize(entry))
  }
  return { map, open }
}

function files(dir) {
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap(entry => entry.isDirectory()
    ? files(join(dir, entry.name)) : entry.name.endsWith('.mjs') ? [join(dir, entry.name)] : [])
}

export function crossModuleEdges() {
  const { map, open } = owners()
  const edges = []
  const pattern = /(?:\bfrom\s*|\bimport\s*\(?\s*)['"](\.{1,2}\/[^'"]+)['"]/g
  for (const file of files('src')) {
    const from = map.get(normalize(file))
    if (!from) continue
    for (const [, target] of readFileSync(join(root, file), 'utf8').matchAll(pattern)) {
      const to = normalize(relative(root, join(root, dirname(file), target)))
      const owner = map.get(to)
      if (owner && owner !== from && !open.has(to)) edges.push(`${file} -> ${to}`)
    }
  }
  return [...new Set(edges)].sort()
}

test('no new cross-module import outside the baseline, and the baseline holds no edge that is gone', () => {
  const baseline = JSON.parse(readFileSync(baselinePath, 'utf8')).edges
  const now = crossModuleEdges()
  const added = now.filter(edge => !baseline.includes(edge))
  const gone = baseline.filter(edge => !now.includes(edge))
  assert.deepEqual(added, [], 'new import across modules: import only a file in the owning module\'s public list (docs/architecture/modules/<id>/module.json), or reach its port by injection')
  assert.deepEqual(gone, [], 'these edges no longer exist: delete them from docs/architecture/module-imports-baseline.json')
})
