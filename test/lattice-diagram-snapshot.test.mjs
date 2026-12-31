import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { createDiagramSnapshots, readSnapshot } from '../src/lattice/diagram-snapshot.mjs'

const chart = { url: 'https://github.com/o/r.git', branch: 'main' }
const snapshot = (commit, news = [0]) => JSON.stringify({ schema: 'diagrams.snapshot.v1', repository: 'o/r', commit: commit.repeat(40),
  modules: [{ id: 'a', botId: 'bot-aaaaaaaa' }, { id: 'b', botId: 'bot-bbbbbbbb' }, { id: 'apple', botId: '' }],
  findings: [{ code: 'connection_not_drawn', modules: ['a', 'b', 'apple'], path: 'src/a.mjs', line: 3, write: 'a -[calls]-> b.p_x' }], new_findings: news })

async function fixture(t, { fetchExit = () => 0 } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'diagram-snapshot-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const tool = join(root, 'shared/tools/diagrams/bin/diagrams.mjs'), built = join(root, 'shared/tools/diagrams-snapshot/snapshot.json')
  await mkdir(dirname(tool), { recursive: true }); await mkdir(dirname(built), { recursive: true }); await writeFile(tool, '')
  const world = { runs: 0, fetched: [], next: snapshot('1'), clock: 0 }
  const make = () => createDiagramSnapshots({ root, chart, now: () => world.clock,
    cli: { fetchDiagrams: async repo => { world.fetched.push(repo); return { exitCode: fetchExit() } } },
    diagramGate: { config: () => ({ state: 'on', repos: ['o/r'] }) },
    run: async () => { world.runs++; await writeFile(built, world.next); return { code: 0, stderr: '' } } })
  return { root, built, world, make, placed: join(root, 'state/lattice-module/diagram-snapshot.json') }
}
const sender = (sent, answer = () => 'delivered') => async (method, params) => { sent.push(params.target); return { delivery: answer(params.target) } }

test('builds, fetches the store before placing, tells each owner once, then takes the next commit', async t => {
  const { world, make, placed } = await fixture(t), snapshots = make(), sent = []
  assert.deepEqual(snapshots.env(), {})
  await snapshots.refresh()
  assert.deepEqual(world.fetched, ['o/r'])
  assert.deepEqual(snapshots.env(), { LATTICE_DIAGRAM_SNAPSHOT: placed })
  world.clock += 120000; world.next = snapshot('2', [])
  await snapshots.refresh()
  assert.equal(world.runs, 1, 'not rebuilt before it is told')
  await snapshots.deliver(sender(sent, id => id === 'bot-bbbbbbbb' ? 'failed' : 'delivered'))
  await make().deliver(sender(sent)) // a restarted child sends only what is left
  await snapshots.deliver(sender(sent))
  assert.deepEqual(sent, ['bot-aaaaaaaa', 'bot-bbbbbbbb', 'bot-bbbbbbbb'])
  world.clock += 120000
  await snapshots.refresh()
  assert.equal(JSON.parse(await readFile(placed, 'utf8')).commit, '2'.repeat(40))
})

test('a failed store fetch keeps the old file and places the built one later without rebuilding', async t => {
  let exit = 1
  const { world, make } = await fixture(t, { fetchExit: () => exit }), snapshots = make()
  await snapshots.refresh()
  assert.deepEqual(snapshots.env(), {})
  exit = 0; world.clock += 120000
  await snapshots.refresh()
  assert.equal(world.runs, 1)
  assert.ok(snapshots.env().LATTICE_DIAGRAM_SNAPSHOT)
})

test('a link, another repository or a broken shape is not read', async t => {
  const { root, built } = await fixture(t)
  await writeFile(built, snapshot('1'))
  assert.ok(await readSnapshot(built, 'O/R'))
  assert.equal(await readSnapshot(built, 'o/other'), null)
  await symlink(built, join(root, 'link.json'))
  assert.equal(await readSnapshot(join(root, 'link.json'), 'o/r'), null)
  await writeFile(built, snapshot('1', [5]))
  assert.equal(await readSnapshot(built, 'o/r'), null)
})
