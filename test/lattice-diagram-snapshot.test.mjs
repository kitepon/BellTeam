import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { createCodeCharts } from '../src/lattice/code-chart.mjs'
import { createLatticeCore } from '../src/lattice/core.mjs'
import { latticeRunReads, validateLatticeResult } from '../src/lattice-protocol.mjs'
import { createDiagramSnapshots, gcDiagramStores, readSnapshot, sweepBundles } from '../src/lattice/diagram-snapshot.mjs'

const snapshot = (repo, commit, news = [0]) => JSON.stringify({ schema: 'diagrams.snapshot.v1', repository: repo, commit: commit.repeat(40),
  modules: [{ id: 'a', botId: 'bot-aaaaaaaa' }, { id: 'b', botId: 'bot-bbbbbbbb' }, { id: 'apple', botId: '' }],
  findings: [{ code: 'connection_not_drawn', modules: ['a', 'b', 'apple'], path: 'src/a.mjs', line: 3, write: 'a -[calls]-> b.p_x' }], new_findings: news })

async function fixture(t, { charts = { books: { url: 'https://github.com/o/r.git', branch: 'main' } }, fetchImpl, runImpl, bundleImpl, gateRepos = ['o/r'] } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'diagram-snapshot-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const tool = join(root, 'bin/diagrams')
  await mkdir(dirname(tool), { recursive: true }); await writeFile(tool, '')
  const world = { runs: [], fetched: [], bundles: [], next: { books: snapshot('o/r', '1') }, clock: 0 }
  const stateDir = join(root, 'state/lattice-module')
  const codeCharts = createCodeCharts({ cli: {}, stateDir, charts })
  const make = () => createDiagramSnapshots({ root, stateDir, tool, codeCharts, now: () => world.clock,
    cli: { fetchDiagrams: async (repo, seconds, token, extraEnv) => { world.fetched.push({ repo, token, extraEnv }); return fetchImpl ? fetchImpl(repo, token, extraEnv) : { exitCode: 0 } } },
    diagramGate: { config: () => ({ state: gateRepos.length ? 'on' : 'off', repos: gateRepos }), store: repo => join(stateDir, 'diagram-stores', `${repo.toLowerCase()}.git`) },
    bundle: async (storePath, ref, outPath) => { world.bundles.push({ storePath, ref, outPath }); await writeFile(outPath, 'bundle'); return bundleImpl ? bundleImpl(storePath, ref, outPath) : { code: 0, stderr: '' } },
    run: async args => {
      world.runs.push(args)
      const id = args[1].split('/').at(-1)
      if (runImpl) return runImpl(id, args)
      await mkdir(args[1], { recursive: true })
      if (world.next[id]) await writeFile(join(args[1], 'snapshot.json'), world.next[id])
      const commit = world.next[id] ? JSON.parse(world.next[id]).commit : 'f'.repeat(40)
      return { code: 0, stdout: `HEAD=${commit}\n`, stderr: '' }
    } })
  return { root, stateDir, world, codeCharts, make, placedOf: id => join(stateDir, 'diagram-snapshots', `${id}.json`) }
}
const sender = (sent, answer = () => 'delivered') => async (method, params) => { sent.push(params.target); return { delivery: answer(params.target) } }

test('builds per chart, fetches store before placing, tells each owner once, isolates charts, then takes next commit', async t => {
  const { world, make, placedOf } = await fixture(t, { gateRepos: ['o/r', 'o/olt'], charts: {
    books: { url: 'https://github.com/o/r.git', branch: 'main' },
    olt: { url: 'https://github.com/o/olt.git', branch: 'main' },
  } })
  const snapshots = make(), sent = []
  world.next.olt = snapshot('o/olt', 'a', [])
  assert.deepEqual(snapshots.env('books'), {})
  assert.deepEqual(snapshots.env('unbound'), {})
  await snapshots.request('books')
  await snapshots.request('olt')
  assert.deepEqual(world.fetched.map(f => f.repo), ['o/r', 'o/olt'])
  assert.deepEqual(snapshots.env('books'), { LATTICE_DIAGRAM_SNAPSHOT: placedOf('books') })
  assert.deepEqual(snapshots.env('olt'), { LATTICE_DIAGRAM_SNAPSHOT: placedOf('olt') })
  assert.deepEqual(snapshots.env('unbound'), {})
  world.clock += 120000; world.next.books = snapshot('o/r', '2', [])
  await snapshots.request('books')
  assert.equal(JSON.parse(await readFile(placedOf('books'), 'utf8')).commit, '2'.repeat(40), 'a newer commit is placed while messages are still pending')
  await snapshots.deliver(sender(sent, id => id === 'bot-bbbbbbbb' ? 'failed' : 'delivered'))
  await make().deliver(sender(sent)) // restarted child sends only what is left
  await snapshots.deliver(sender(sent))
  assert.deepEqual(sent, ['bot-aaaaaaaa', 'bot-bbbbbbbb', 'bot-bbbbbbbb'])
  world.clock += 120000
  await snapshots.request('books')
  assert.equal(JSON.parse(await readFile(placedOf('books'), 'utf8')).commit, '2'.repeat(40))
})

test('private repo listed in diagram-gate places snapshot without redundant anonymous fetch failing', async t => {
  const { world, make, placedOf } = await fixture(t, {
    gateRepos: ['o/r'],
    fetchImpl: (repo, token) => token ? { exitCode: 0 } : { exitCode: 1, code: 'DIAGRAM_REPO_AUTH_FAILED' },
    runImpl: async (id, args) => {
      if (!args[4]) return { code: 128, stdout: '', stderr: 'Authentication failed' }
      await mkdir(args[1], { recursive: true })
      await writeFile(join(args[1], 'snapshot.json'), snapshot('o/r', '5', []))
      return { code: 0, stdout: `HEAD=${'5'.repeat(40)}\n`, stderr: '' }
    },
  })
  const snapshots = make()
  await snapshots.request('books', new Map([['o', 'tok_priv']]))
  assert.equal(world.fetched.length, 2, 'only buildWithBundle fetched (anonymous + authenticated); no redundant anonymous fetch in place()')
  assert.deepEqual(snapshots.env('books'), { LATTICE_DIAGRAM_SNAPSHOT: placedOf('books') })
  assert.equal(JSON.parse(await readFile(placedOf('books'), 'utf8')).commit, '5'.repeat(40))
})

test('private repo creates credential-free git bundle from refs/remotes/origin/<branch> under state/diagram-bundles (outside 0700 stateDir), removes empty legacy dir, and unlinks bundle after run', async t => {
  let attempt = 0
  const { root, world, make, stateDir, placedOf } = await fixture(t, {
    gateRepos: [],
    fetchImpl: (repo, token) => token ? { exitCode: 0 } : { exitCode: 1, code: 'DIAGRAM_REPO_AUTH_FAILED' },
    runImpl: async (id, args) => {
      attempt++
      if (attempt === 1) return { code: 128, stdout: '', stderr: 'Authentication failed' }
      const expectedBundle = join(root, 'state', 'diagram-bundles', 'books.bundle')
      assert.equal(args[4], expectedBundle)
      assert.equal(existsSync(expectedBundle), true)
      assert.equal((await stat(join(root, 'state', 'diagram-bundles'))).mode & 0o777, 0o711)
      assert.equal((await stat(expectedBundle)).mode & 0o777, 0o644)
      assert.equal((await stat(stateDir)).mode & 0o777, 0o700)
      await mkdir(args[1], { recursive: true })
      await writeFile(join(args[1], 'snapshot.json'), snapshot('o/r', '3', []))
      return { code: 0, stdout: `HEAD=${'3'.repeat(40)}\n`, stderr: '' }
    },
  })
  const legacyDir = join(stateDir, 'diagram-bundles')
  await mkdir(stateDir, { recursive: true, mode: 0o700 })
  await chmod(stateDir, 0o700)
  await mkdir(legacyDir, { recursive: true })
  const tokens = new Map([['o', 'tok_priv']])
  const snapshots = make()
  await snapshots.request('books', tokens)
  assert.equal(world.bundles.length, 1)
  assert.equal(world.bundles[0].ref, 'refs/remotes/origin/main')
  assert.equal(world.fetched[1].token, 'tok_priv')
  assert.equal(world.fetched[1].extraEnv.LATTICE_DIAGRAM_REPOS, 'o/r')
  assert.equal(existsSync(join(root, 'state', 'diagram-bundles', 'books.bundle')), false, 'bundle unlinked in finally')
  assert.equal(existsSync(legacyDir), false, 'empty legacy state/lattice-module/diagram-bundles removed')
  assert.deepEqual(snapshots.env('books'), { LATTICE_DIAGRAM_SNAPSHOT: placedOf('books') })
})

test('the first deliver of a child generation builds every chart with one token per account, and never calls effect after it returned', async t => {
  const { make, placedOf, codeCharts } = await fixture(t, {
    gateRepos: [],
    charts: {
      books: { url: 'https://github.com/quolu/books.git', branch: 'main' },
      oltranslator: { url: 'https://github.com/kitepon/OLTranslator.git', branch: 'main' },
      license: { url: 'https://github.com/quolu/license.git', branch: 'main' },
    },
    fetchImpl: (repo, token) => token ? { exitCode: 0 } : { exitCode: 1, code: 'DIAGRAM_REPO_AUTH_FAILED' },
    runImpl: async (id, args) => {
      await new Promise(r => setTimeout(r, 15))
      if (!args[4]) return { code: 128, stdout: '', stderr: 'Authentication failed' }
      const repo = codeCharts.repoOf(id)
      await mkdir(args[1], { recursive: true })
      await writeFile(join(args[1], 'snapshot.json'), snapshot(repo, '4', []))
      return { code: 0, stdout: `HEAD=${'4'.repeat(40)}\n`, stderr: '' }
    },
  })
  const snapshots = make(), creds = [], logs = []
  let nudgeActive = true
  const core = createLatticeCore({
    cli: { coordinator: async () => ({ state: 'absent' }) },
    codeCharts,
    snapshots,
    diagramGate: { active: () => false, config: () => ({ state: 'off', repos: [] }) },
    log: line => logs.push(line),
  })
  const effect = async (method, params) => {
    if (!nudgeActive) throw Object.assign(new Error('LATTICE_IPC_INVALID'), { code: 'LATTICE_IPC_INVALID' })
    if (method === 'diagrams.credential') {
      creds.push(params.repository)
      const owner = params.repository.split('/')[0].toLowerCase()
      return { ok: true, token: `tok_${owner}` }
    }
    return {}
  }
  await core.deliver({}, effect).catch(() => {}) // the notice part has no Lattice here
  nudgeActive = false // deliver returned; the detached builds must never call effect().
  await new Promise(r => setTimeout(r, 200))
  assert.equal(creds.length, 2, 'one credential call per GitHub account (quolu, kitepon)')
  assert.ok(existsSync(placedOf('books')))
  assert.ok(existsSync(placedOf('oltranslator')))
  assert.ok(existsSync(placedOf('license')))
  assert.deepEqual(logs, [])
})

test('no .c4 repo exits 0 with no snapshot and clears stale placed snapshot; clear() unlinks on delete', async t => {
  const { world, make, placedOf } = await fixture(t)
  const snapshots = make()
  await snapshots.request('books')
  assert.ok(snapshots.env('books').LATTICE_DIAGRAM_SNAPSHOT)
  world.clock += 120000
  world.next.books = null
  const workDir = world.runs[0][1]
  await rm(join(workDir, 'snapshot.json'), { force: true })
  await snapshots.deliver(sender([]))
  await snapshots.request('books')
  assert.deepEqual(snapshots.env('books'), {})
  assert.equal(existsSync(placedOf('books')), false)
})

test('a link, another repository or a broken shape is not read', async t => {
  const { root } = await fixture(t)
  const built = join(root, 'snapshot.json')
  await writeFile(built, snapshot('o/r', '1'))
  assert.ok(await readSnapshot(built, 'O/R'))
  assert.equal(await readSnapshot(built, 'o/other'), null)
  await symlink(built, join(root, 'link.json'))
  assert.equal(await readSnapshot(join(root, 'link.json'), 'o/r'), null)
  await writeFile(built, snapshot('o/r', '1', [5]))
  assert.equal(await readSnapshot(built, 'o/r'), null)
})

test('createBundle bundles only the tip and the seat script fetches it into a repo marked shallow at that tip', async t => {
  const { execFileSync } = await import('node:child_process')
  const { createBundle } = await import('../src/lattice/diagram-snapshot.mjs')
  const root = await mkdtemp(join(tmpdir(), 'bundle-tip-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=a', '-c', 'user.email=a@a', ...args], { cwd, encoding: 'utf8' }).trim()
  const store = join(root, 'store.git'), work = join(root, 'work'), out = join(root, 'out.bundle'), repo = join(root, 'repo')
  git(root, 'init', '-q', '--bare', store)
  git(root, 'clone', '-q', store, work)
  for (const n of ['1', '2', '3']) { await writeFile(join(work, 'f'), n); git(work, 'add', 'f'); git(work, 'commit', '-qm', n) }
  git(work, 'push', '-q', 'origin', 'HEAD:refs/remotes/origin/main')
  assert.equal((await createBundle(store, 'refs/remotes/origin/main', out)).code, 0)
  assert.equal(existsSync(`${out}.shallow`), false)
  git(root, 'init', '-q', repo)
  const lines = readFileSync(new URL('../src/lattice/diagram-snapshot.mjs', import.meta.url), 'utf8').split('\n')
  const at = lines.findIndex(line => line.includes('tip="$(git bundle list-heads'))
  execFileSync('sh', ['-c', `set -eu\n${lines.slice(at, at + 3).join('\n')}\ngit checkout -q --detach FETCH_HEAD`, 'x', '', '', '', '', out], { cwd: repo })
  assert.equal(git(repo, 'rev-parse', 'HEAD'), git(work, 'rev-parse', 'HEAD'))
  assert.equal(git(repo, 'rev-list', '--count', 'HEAD'), '1')
})

test('createBundle omits oversized media blobs at tip and SCRIPT maps the synthetic commit back to the real tip SHA', async t => {
  const { execFileSync } = await import('node:child_process')
  const { createBundle } = await import('../src/lattice/diagram-snapshot.mjs')
  const root = await mkdtemp(join(tmpdir(), 'bundle-large-tip-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=a', '-c', 'user.email=a@a', ...args], { cwd, encoding: 'utf8' }).trim()
  const store = join(root, 'store.git'), work = join(root, 'work'), out = join(root, 'out.bundle'), workDir = join(root, 'snap'), tool = join(root, 'fake-diagrams')
  git(root, 'init', '-q', '--bare', store)
  git(root, 'clone', '-q', store, work)
  await mkdir(join(work, 'docs', 'sub dir'), { recursive: true })
  await writeFile(join(work, 'docs', 'sub dir', 'model.c4'), 'specification {}\n')
  await writeFile(join(work, 'big.mp4'), Buffer.alloc(64 * 1024, 0x42))
  git(work, 'add', '.')
  git(work, 'commit', '-qm', 'with big mp4')
  git(work, 'push', '-q', 'origin', 'HEAD:refs/remotes/origin/main')
  const realTip = git(work, 'rev-parse', 'HEAD')
  assert.equal((await createBundle(store, 'refs/remotes/origin/main', out, { maxBlobBytes: 1024 })).code, 0)
  assert.equal(existsSync(`${out}.shallow`), false)
  assert.ok((await stat(out)).size < 4096, 'bundle must exclude the 64 KiB oversized blob')

  await writeFile(tool, `#!/bin/sh\necho "{\\"commit\\":\\"$(git rev-parse HEAD)\\"}" > "$3"\n`, { mode: 0o755 })
  const src = readFileSync(new URL('../src/lattice/diagram-snapshot.mjs', import.meta.url), 'utf8')
  const script = /const SCRIPT = `([\s\S]*?)`\n/u.exec(src)[1].replaceAll('${TIP_MARKER}', 'bellteam-diagram-tip:').replaceAll('\\${', '${').replaceAll('\\"', '"').replaceAll('\\`', '`').replaceAll('\\\\', '\\')
  const stdout = execFileSync('sh', ['-c', script, 'diagram-snapshot', tool, workDir, 'https://github.com/o/r.git', 'main', out], { encoding: 'utf8' })
  assert.equal(stdout.trim(), `HEAD=${realTip}`)
  assert.equal(existsSync(join(workDir, 'repo', 'big.mp4')), false)
  assert.equal(readFileSync(join(workDir, 'repo', 'docs', 'sub dir', 'model.c4'), 'utf8'), 'specification {}\n')
  assert.equal(JSON.parse(readFileSync(join(workDir, 'snapshot.json'), 'utf8')).commit, realTip)

  // Power loss leaves zero-byte files; the next boot (another boot id) must rebuild the work repo instead of failing forever.
  await writeFile(join(workDir, 'repo', '.git', 'HEAD'), '')
  await writeFile(join(workDir, 'snapshot.json'), '')
  await writeFile(join(workDir, 'boot'), 'earlier-boot\n')
  const again = execFileSync('sh', ['-c', script, 'diagram-snapshot', tool, workDir, 'https://github.com/o/r.git', 'main', out], { encoding: 'utf8' })
  assert.equal(again.trim(), `HEAD=${realTip}`)
})

test('createBundle and refreshAll respect AbortSignal without spawning or logging spurious failures', async t => {
  const { createBundle } = await import('../src/lattice/diagram-snapshot.mjs')
  const ac = new AbortController()
  ac.abort()
  let spawned = false
  const abortedBundle = await createBundle('/nonexistent', 'refs/remotes/origin/main', '/tmp/unused.bundle', {
    spawnImpl: () => { spawned = true; throw new Error('must not spawn') },
    signal: ac.signal,
  })
  assert.equal(abortedBundle.code, null)
  assert.equal(spawned, false)

  const logs = []
  const { make, world } = await fixture(t, {
    charts: { books: { url: 'https://github.com/o/r.git', branch: 'main' }, olt: { url: 'https://github.com/o/olt.git', branch: 'main' } },
    runImpl: async (id, args) => {
      if (id === 'books') ac2.abort()
      return { code: null, stdout: '', stderr: '' }
    },
  })
  const ac2 = new AbortController()
  const dsRoot = await mkdtemp(join(tmpdir(), 'ds-abort-'))
  const dsState = await mkdtemp(join(tmpdir(), 'ds-abort-s-'))
  t.after(() => rm(dsRoot, { recursive: true, force: true }))
  t.after(() => rm(dsState, { recursive: true, force: true }))
  const snapshots = createDiagramSnapshots({
    root: dsRoot,
    codeCharts: createCodeCharts({ cli: {}, stateDir: dsState, charts: { books: { url: 'https://github.com/o/r.git', branch: 'main' }, olt: { url: 'https://github.com/o/olt.git', branch: 'main' } } }),
    cli: { fetchDiagrams: async () => ({ exitCode: 0 }) },
    diagramGate: { config: () => ({ state: 'off', repos: [] }) },
    log: line => logs.push(line),
  })
  assert.equal(snapshots.refreshAll(null, ac.signal), null)
  assert.equal(logs.length, 0)
  // Also confirm fixture's refresh stops before the second chart when aborted.
  const snap2 = make()
  world.runs.length = 0
  await snap2.refreshAll(null, ac2.signal)
  assert.equal(world.runs.length, 1, 'refreshAll stops after abort signal fires')
})

test('createBundle with base makes two small commits holding only the merge base and head trees, mapped to the real SHAs', async t => {
  const { execFileSync } = await import('node:child_process')
  const { createBundle } = await import('../src/lattice/diagram-snapshot.mjs')
  const root = await mkdtemp(join(tmpdir(), 'bundle-base-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=a', '-c', 'user.email=a@a', ...args], { cwd, encoding: 'utf8' }).trim()
  const store = join(root, 'store.git'), work = join(root, 'work'), out = join(root, 'out.bundle'), repo = join(root, 'repo')
  git(root, 'init', '-q', '--bare', store)
  git(root, 'clone', '-q', store, work)
  const commit = async (name, content, message) => { await writeFile(join(work, name), content); git(work, 'add', '.'); git(work, 'commit', '-qm', message); return git(work, 'rev-parse', 'HEAD') }
  await commit('old.mp4', Buffer.alloc(64 * 1024, 1), 'media in history')
  git(work, 'rm', '-q', 'old.mp4')
  const mergeBase = await commit('a', '1', 'base')
  git(work, 'switch', '-qc', 'feat')
  const head = await commit('b', '2', 'head')
  git(work, 'push', '-q', 'origin', `${mergeBase}:refs/remotes/origin/main`, 'feat:refs/remotes/origin/feat')

  const made = await createBundle(store, 'feat', out, { base: 'main', maxBlobBytes: 1024 })
  assert.equal(made.code, 0)
  assert.deepEqual([made.commits.base, made.commits.mergeBase, made.commits.head], [mergeBase, mergeBase, head])
  assert.ok((await stat(out)).size < 4096, 'history blobs must not be packed')
  git(root, 'init', '-q', repo)
  git(repo, 'fetch', '-q', out, '+refs/remotes/origin/*:refs/remotes/origin/*')
  assert.equal(git(repo, 'merge-base', 'origin/rd-base', 'origin/rd-head'), made.commits.made.mergeBase)
  assert.equal(git(repo, 'diff', '--name-only', 'origin/rd-base', 'origin/rd-head'), 'b')
  assert.equal((await createBundle(store, 'nope', out, { base: 'main' })).missing, 'nope')
})

test('a snapshot placed without views is replaced at the same commit without telling its findings again', async t => {
  const { world, make, placedOf } = await fixture(t)
  const snapshots = make(), sent = []
  await snapshots.request('books')
  await snapshots.deliver(sender(sent))
  world.next.books = JSON.stringify({ ...JSON.parse(world.next.books), views: {} })
  assert.deepEqual(await snapshots.request('books'), { result: 'placed', commit: '1'.repeat(40) })
  assert.ok(JSON.parse(await readFile(placedOf('books'), 'utf8')).views)
  await snapshots.deliver(sender(sent))
  assert.deepEqual(sent, ['bot-aaaaaaaa', 'bot-bbbbbbbb'])
  assert.deepEqual(await snapshots.request('books'), { result: 'unchanged', commit: '1'.repeat(40) })
})

test('triggers during a running build queue one more build, and an open screen goes first', async t => {
  let release
  const gate = new Promise(resolve => { release = resolve }), order = []
  const { make } = await fixture(t, {
    charts: Object.fromEntries(['a', 'b', 'c'].map(id => [id, { url: 'https://github.com/o/r.git', branch: 'main' }])),
    runImpl: async id => { order.push(id); await gate; return { code: 0, stdout: '', stderr: '' } },
  })
  const snapshots = make()
  const first = snapshots.request('a')
  await new Promise(resolve => setImmediate(resolve))
  const again = [snapshots.request('a'), snapshots.request('a')]
  const back = snapshots.request('b'), front = snapshots.request('c', null, undefined, { front: true })
  release()
  await Promise.all([first, ...again, back, front])
  assert.equal(again[0], again[1])
  assert.deepEqual(order, ['a', 'c', 'a', 'b'])
})

test('the witness list is a read', () => {
  assert.equal(latticeRunReads({ args: ['todo', 'independence', 'witness', 'list', '--json'] }), true)
})

test('diagrams.feed and diagrams.build: declared files, deletes and recorded diagrams per open task, and the card button', async t => {
  const ref = { repository: 'o/r', commit: null, path: 'docs/a.md', heading: 'A', blob: null }
  const witness = { schema: 'lattice.todo_witness_list_result.v1', project_id: 'books', unreadable: [{ plan_key: 'x', reason: 'damaged' }],
    plans: [{ plan_key: 'p', tasks: [
      { task_id: 't1', declaration: { owns: ['src/a.mjs'], reads: [], writes: [] }, deletes: null, diagrams: null },
      { task_id: 't2', declaration: null, deletes: [{ path: 'src/b.mjs', symbol: null }, { path: 'src/c.mjs', symbol: 'f' }], diagrams: [{ task_id: 't2', function: ref, data_flow: null, state: null }] }] }] }
  const display = { state: 'verified', store: { members: [{ plan: { plan_key: 'p', tasks: [{ task_id: 't1', title: 'one', lane: 'main' }, { task_id: 't2', title: 'two' }] }, tasks: [], activity: {} }] } }
  const { make, codeCharts } = await fixture(t)
  const snapshots = make()
  const cli = {
    coordinator: async () => ({ state: 'absent' }), exists: async () => true, readArchiveRecord: async () => ({ books: {} }),
    sources: async ids => new Map(ids.map(id => [id, '1'])), list: async () => [{ id: 'books', name: 'b', createdBy: null, source: '1' }],
    run: async ({ args }) => ({ exitCode: 0, stderr: '', stdout: JSON.stringify(args[2] === 'witness' ? witness : args[1] === 'display' ? display : { next_ready: [] }) }),
  }
  const core = createLatticeCore({ cli, codeCharts, snapshots, diagramGate: { active: () => false, config: () => ({ state: 'off', repos: [] }) }, log: () => {} })
  const effect = async () => ({ members: [] })
  assert.deepEqual(await core['diagrams.build']({ projectId: 'books' }, effect), { result: 'placed', commit: '1'.repeat(40) })
  const feed = await core['diagrams.feed']({ projectId: 'books' }, effect)
  validateLatticeResult('diagrams.feed', feed)
  assert.equal(feed.repository, 'o/r')
  assert.equal(feed.snapshot.commit, '1'.repeat(40))
  assert.deepEqual(feed.tasks.map(task => [task.taskId, task.lane, task.files, task.diagrams]), [
    ['t1', null, { owns: ['src/a.mjs'], reads: [] }, null],
    ['t2', null, { owns: [], reads: [], deletes: ['src/b.mjs'] }, [ref]]])
  assert.deepEqual(feed.degraded, ['unreadable:x'])
  const chart = await core.chart({ projectId: 'books' }, effect)
  validateLatticeResult('chart', chart)
  assert.deepEqual(chart.cards.map(card => card.diagram === true), [true, false])
  assert.deepEqual((await core['diagrams.feed']({ projectId: 'unbound' }, effect)).repository, null)
})

test('diagrams.feed probes fresh K2 tokens past cli.held and refreshes witness declarations on token moves or repoBinding.set', async t => {
  const { make, codeCharts } = await fixture(t)
  const snapshots = make()
  let sourceToken = 'tok-1', taskStatus = 'in_progress', witnessOwns = ['src/a.mjs'], witnessCalls = 0, existsCalls = 0
  const cli = {
    coordinator: async () => ({ state: 'absent' }),
    exists: async () => { existsCalls++; return true },
    readArchiveRecord: async () => ({ books: { at: '2027-01-02T00:00:00Z' } }),
    writeArchiveRecord: async () => {},
    held: ids => new Map(ids.map(id => [id, 'tok-1'])),
    sources: async ids => new Map(ids.map(id => [id, sourceToken])),
    list: async () => [{ id: 'books', name: 'b', createdBy: null, source: sourceToken }],
    run: async ({ args }) => {
      if (args[2] === 'witness') {
        witnessCalls++
        return { exitCode: 0, stderr: '', stdout: JSON.stringify({
          schema: 'lattice.todo_witness_list_result.v1', project_id: 'books', unreadable: [],
          plans: [{ plan_key: 'p', tasks: [{ task_id: 't1', declaration: { owns: witnessOwns, reads: [], writes: [] }, deletes: null, diagrams: null }] }],
        }) }
      }
      if (args[1] === 'display') {
        return { exitCode: 0, stderr: '', stdout: JSON.stringify({
          state: 'verified', next_ready: [],
          store: { members: [{
            plan: { plan_key: 'p', tasks: [{ task_id: 't1', title: 'one', lane: 'bot-a' }, { task_id: 't2', title: 'two', lane: 'bot-a' }] },
            tasks: [{ task_id: 't1', status: taskStatus }, { task_id: 't2', status: 'pending' }],
            activity: { tasks: [{ task_id: 't1', started: { agent: 'bot-a', at: '2027-01-02T12:00:00Z' }, changed_at: '2027-01-02T12:00:00Z' }] },
          }] },
        }) }
      }
      return { exitCode: 0, stderr: '', stdout: JSON.stringify({ next_ready: [] }) }
    },
  }
  const core = createLatticeCore({ cli, codeCharts, snapshots, diagramGate: { active: () => false, config: () => ({ state: 'off', repos: [] }) }, log: () => {} })
  const effect = async () => ({ members: [{ id: 'bot-a', name: 'A', color: '#fff', avatarVersion: '1', deleting: false }] })
  await core['diagrams.build']({ projectId: 'books' }, effect)

  const feed1 = await core['diagrams.feed']({ projectId: 'books' }, effect)
  validateLatticeResult('diagrams.feed', feed1)
  assert.equal(feed1.tasks.find(x => x.taskId === 't1').state, 'in-progress')
  assert.equal(witnessCalls, 1)

  sourceToken = 'tok-2'
  taskStatus = 'done'
  witnessOwns = ['src/a.mjs', 'src/b.mjs']

  const heldChart = await core.chart({ projectId: 'books' }, effect)
  assert.equal(heldChart.cards.find(c => c.taskId === 't1').state, 'in-progress', 'chart() keeps L4d cli.held')

  existsCalls = 0
  const feed2 = await core['diagrams.feed']({ projectId: 'books' }, effect)
  assert.equal(existsCalls, 0, 'a successful source probe needs no existence check')
  validateLatticeResult('diagrams.feed', feed2)
  assert.equal(feed2.tasks.find(x => x.taskId === 't1').state, 'done')
  assert.deepEqual(feed2.tasks.find(x => x.taskId === 't1').files, { owns: ['src/a.mjs', 'src/b.mjs'], reads: [] })
  assert.equal(witnessCalls, 2)

  witnessOwns = ['src/a.mjs', 'src/b.mjs', 'src/c.mjs']
  await core['repoBinding.set']({ projectId: 'books', url: 'https://github.com/o/r.git', branch: 'main' }, effect)
  const feed3 = await core['diagrams.feed']({ projectId: 'books' }, effect)
  assert.deepEqual(feed3.tasks.find(x => x.taskId === 't1').files, { owns: ['src/a.mjs', 'src/b.mjs', 'src/c.mjs'], reads: [] })
  assert.equal(witnessCalls, 3)
})

test('sweepBundles removes only old bundle leftovers', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bundle-sweep-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, 'a.1.2.bundle.tmp.shallow'))
  for (const name of ['a.1.2.bundle.tmp', 'a.1.2.bundle.tmp.lock', 'a.bundle', 'keep.txt']) await writeFile(join(dir, name), '')
  await sweepBundles(dir)
  assert.equal(existsSync(join(dir, 'a.bundle')), true, 'a live bundle stays')
  await sweepBundles(dir, { now: Date.now() + 7200000 })
  assert.deepEqual(await readdir(dir), ['keep.txt'])
})

test('gcDiagramStores repacks each store without losing unreachable commits, once per period', async t => {
  const root = await mkdtemp(join(tmpdir(), 'store-gc-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = join(root, 'o', 'r.git')
  const git = (...args) => execFileSync('git', ['--git-dir', store, '-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args], { encoding: 'utf8', input: '' }).trim()
  execFileSync('git', ['init', '-q', '--bare', store])
  const tree = git('mktree')
  const kept = git('commit-tree', tree, '-m', 'kept')
  git('update-ref', 'refs/remotes/origin/main', kept)
  const dropped = git('commit-tree', tree, '-m', 'unreachable')
  await gcDiagramStores(root)
  assert.ok((await readdir(join(store, 'objects', 'pack'))).some(name => name.endsWith('.pack')), 'packed')
  assert.equal(git('cat-file', '-t', dropped), 'commit')
  assert.equal(existsSync(join(store, 'refs', 'remotes', 'origin', 'main')), true, 'refs are left alone')
  const loose = git('commit-tree', tree, '-m', 'later')
  await gcDiagramStores(root)
  assert.equal(existsSync(join(store, 'objects', loose.slice(0, 2), loose.slice(2))), true, 'not run again within the period')
})
