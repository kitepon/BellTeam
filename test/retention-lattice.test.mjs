import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { promisify } from 'node:util'
import { createLatticeFacade } from '../src/lattice-facade.mjs'
import { createLatticeCli } from '../src/lattice/cli.mjs'
import { createLatticeCore } from '../src/lattice/core.mjs'
import { createLatticeRetention } from '../src/retention/lattice.mjs'
import { savePolicy } from '../src/retention/policy.mjs'
import { createRetention } from '../src/retention/run.mjs'

const hasZstd = await promisify(execFile)('zstd', ['--version']).then(() => true, () => false)
const bin = new URL('../distribution/lattice/node_modules/@quolu/lattice/bin/lattice.mjs', import.meta.url).pathname
const DAY_MS = 86_400_000

async function fixture(t, mode, port, { free, now } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'retention-lattice-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const files = new Map()
  const nas = {
    state: async () => ({ ready: true }),
    put: async (path, stream) => { const chunks = []; for await (const chunk of stream) chunks.push(chunk); files.set(path, Buffer.concat(chunks)) },
    read: async path => Readable.from([files.get(path)]),
    rename: async (from, to) => { files.set(to, files.get(from)); files.delete(from) },
  }
  const retention = createRetention({ root, destinations: { nas }, now, owners: [createLatticeRetention({ root, port: port(root), free })] })
  await savePolicy(root, { version: 1, mode, destination: mode === 'move' ? 'nas' : null, days: {} })
  return { root, files, retention }
}

// The export directory is removed after its stream closes, without the run waiting for it.
const emptied = async path => {
  for (let i = 0; i < 100 && (await readdir(path)).length; i++) await new Promise(done => setTimeout(done, 20))
  assert.deepEqual(await readdir(path), [])
}

const fake = (calls, remove = async () => ({ outcome: 'removed' })) => () => ({
  charts: async () => ({ project_ids: ['alpha', 'broken'] }),
  list: async ({ project_id }) => {
    if (project_id === 'broken') throw Object.assign(new Error('STORE_BROKEN'), { code: 'STORE_BROKEN' })
    return { items: [{ item_id: 'alpha#old', bytes: 10, in_git: true }] }
  },
  export: async ({ to }) => { await mkdir(to); await writeFile(join(to, 'export.json'), '{}'); return { digest: 'sha256:d' } },
  remove: async request => { calls.push(request); return remove() },
})

test('move copies the export and removes by its digest; a chart that cannot be listed is reported', { skip: !hasZstd && 'no zstd' }, async t => {
  const calls = []
  const { root, files, retention } = await fixture(t, 'move', fake(calls))
  const result = await retention.run()
  assert.equal(result.moved, 1)
  assert.deepEqual(result.failed, [{ kind: 'lattice', item: 'broken', error: 'STORE_BROKEN' }])
  assert.match([...files.keys()][0], /^lattice\/alpha#old\/[0-9a-f]{16}-old\.tar\.zst$/u)
  assert.deepEqual(calls, [{ item_id: 'alpha#old', in_git: true, digest: 'sha256:d' }])
  await emptied(join(root, 'state/retention/lattice-export'))
})

test('delete sends the period and exports nothing; a lost answer is asked once more', async t => {
  const calls = []
  const answers = [() => { throw new Error('TIMEOUT') }, () => ({ outcome: 'gone', state: 'deleted' })]
  const { files, retention } = await fixture(t, 'delete', fake(calls, async () => answers.shift()()))
  assert.equal((await retention.run()).removed, 1)
  assert.equal(files.size, 0)
  assert.equal(calls.length, 2)
  assert.equal(Math.round((Date.now() - Date.parse(calls[0].before)) / DAY_MS), 30)
})

test('too little free space exports and removes nothing', async t => {
  const calls = []
  const { retention } = await fixture(t, 'move', fake(calls), { free: async () => 1024 })
  const result = await retention.run()
  assert.equal(result.failed.at(-1).error, 'RETENTION_SCRATCH_FULL')
  assert.equal(calls.length, 0)
})

for (const mode of ['move', 'delete']) test(`real Lattice: ${mode} takes a finished archived plan out through the port`, { skip: (!existsSync(bin) || !hasZstd) && 'distribution/lattice or zstd not installed' }, async t => {
  let seat
  const port = root => {
    const cli = createLatticeCli({ bin, chartsRoot: join(root, 'charts'), home: join(root, 'home'), stateDir: join(root, 'state/lattice-module') })
    const core = createLatticeCore({ cli, log: () => {} })
    seat = async (args, input = null) => {
      const result = await cli.run({ id: 'alpha', args, input, env: { LATTICE_SEAT_ID: 'bot-a' } })
      assert.equal(result.exitCode, 0, args.join(' ') + result.stderr)
    }
    return createLatticeFacade({ nudgeMs: null, controller: { request: (method, params) => core[method](params) } }).retention
  }
  // The period counts from the plan's finish, so the run happens 100 days later.
  const { files, retention } = await fixture(t, mode, port, { now: () => Date.now() + 100 * DAY_MS })
  // Two finished plans: Lattice keeps the most recently finished group in the working store.
  for (const plan of ['old', 'new']) {
    await seat(['plan', 'create', '--json'], { schema: 'lattice.plan_create_input.v7', plan_key: plan, phases: [{ phase_id: 'p1', title: 'P' }],
      tasks: [{ task_id: 't1', title: plan, kind: 'task', phase_id: 'p1', purpose: 'the ' + plan + ' state is reached', design_memo: 'memo' }], hard_dependencies: [] })
    await seat(['todo', 'start', '--plan', plan, '--task', 't1', '--json'])
    await seat(['todo', 'done', '--plan', plan, '--task', 't1', '--message', 'ok', '--json'])
    await seat(['todo', 'phase', 'close-unaudited', '--plan', plan, '--phase', 'p1', '--reason', 'test', '--json'])
  }
  await seat(['todo', 'archive', '--json'])
  const result = await retention.run()
  assert.deepEqual(result.failed, [])
  assert.equal(result[mode === 'move' ? 'moved' : 'removed'], 1)
  assert.equal(files.size, mode === 'move' ? 1 : 0)
})
