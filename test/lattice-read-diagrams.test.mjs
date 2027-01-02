import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { latticeCancelled, validateLatticeRequest, validateLatticeResult } from '../src/lattice-protocol.mjs'
import { createCodeCharts } from '../src/lattice/code-chart.mjs'
import { latticeToolHandlers } from '../src/lattice/mcp.mjs'
import { createReadDiagrams, isRepoAdmitted, ownerIn } from '../src/lattice/read-diagrams.mjs'

const COMMIT_A = '1'.repeat(40)
const COMMIT_B = '2'.repeat(40)
const makeSnapshot = (repo, commit) => JSON.stringify({
  schema: 'diagrams.snapshot.v1',
  repository: repo,
  commit,
  previous_commit: null,
  model: {
    schema: 'diagrams.model.v1',
    modules: [
      { id: 'lattice', source: ['src/lattice/'] },
      { id: 'integration', source: ['src/'] },
      { id: 'diagrams', source: ['diagrams/'] },
      { id: 'runtime', source: ['src/runtime/'] },
    ],
    machines: [{ id: 'lattice-diagram-snapshot', module: 'lattice', file: 'src/lattice/diagram-snapshot.machine.json' }],
  },
  modules: [
    { id: 'lattice', botId: 'bot-7e777fe5', file: 'docs/architecture/modules/lattice/module.c4', moved: true, functionView: 'lattice_function', flows: [{ view: 'lattice_seat_call', anchors: ['src/lattice/core.mjs#createLatticeCore'] }], machines: ['lattice-diagram-snapshot'], neighbours: [{ module: 'integration', direction: 'in', port: 'p_lattice_chart', botId: 'bot-39be7047' }] },
    { id: 'integration', botId: 'bot-39be7047', file: 'docs/architecture/modules/integration/module.c4', moved: true, functionView: 'integration_function', flows: [], machines: [], neighbours: [] },
    { id: 'diagrams', botId: 'bot-3109fb01', file: 'docs/architecture/modules/diagrams/module.c4', moved: true, functionView: 'diagrams_function', flows: [], machines: [], neighbours: [] },
    { id: 'runtime', botId: 'bot-39be7047', file: 'docs/architecture/modules/runtime/module.c4', moved: true, functionView: 'runtime_function', flows: [], machines: [], neighbours: [] },
  ],
  mermaid: {
    lattice_function: 'flowchart LR\n  a --> b',
    lattice_seat_call: 'sequenceDiagram\n  a->>b: call',
    'lattice-diagram-snapshot': 'stateDiagram-v2\n  idle --> waiting',
  },
  findings: [{ code: 'flow_step_not_drawn', key: ['k'], modules: ['lattice'], path: 'docs/architecture/modules/lattice/module.c4', line: 10, detail: 'd', write: 'w' }],
  new_findings: [],
})

test('ownerIn matches longest prefix and returns null on tie', () => {
  const units = [{ id: 'integration', source: ['src/'] }, { id: 'lattice', source: ['src/lattice/'] }, { id: 'dup', source: ['src/dup/'] }, { id: 'dup2', source: ['src/dup/'] }]
  assert.equal(ownerIn(units, 'src/lattice/core.mjs'), 'lattice')
  assert.equal(ownerIn(units, 'src/other.mjs'), 'integration')
  assert.equal(ownerIn(units, 'src/dup/a.mjs'), null)
  assert.equal(ownerIn(units, 'docs/none.md'), null)
})

test('C6 repo admission checks codeCharts, diagramGate, and allowedOwners', () => {
  const codeCharts = createCodeCharts({ cli: {}, charts: { books: { url: 'https://github.com/quolu/books.git', branch: 'main' } } })
  const diagramGate = { config: () => ({ state: 'on', repos: ['kitepon/Listed'] }) }
  assert.equal(isRepoAdmitted('quolu/books', { codeCharts, diagramGate }), true)
  assert.equal(isRepoAdmitted('kitepon/Listed', { codeCharts, diagramGate }), true)
  assert.equal(isRepoAdmitted('other/secret', { codeCharts, diagramGate }), false)
  assert.equal(isRepoAdmitted('acme/app', { codeCharts, diagramGate, allowedOwners: new Set(['acme']) }), true)
})

test('fast path serves summary, show, file from cached snapshot (all 4 modules, bypassing 3-module cap)', async t => {
  const root = await mkdtemp(join(tmpdir(), 'rd-fast-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const stateDir = join(root, 'state/lattice-module')
  await mkdir(join(stateDir, 'diagram-snapshots'), { recursive: true })
  await writeFile(join(stateDir, 'diagram-snapshots/bellteam.json'), makeSnapshot('kitepon/BellTeam', COMMIT_A))
  const codeCharts = createCodeCharts({ cli: {}, stateDir, charts: { bellteam: { url: 'https://github.com/kitepon/BellTeam.git', branch: 'main' } } })
  const rd = createReadDiagrams({ cli: {}, codeCharts, diagramGate: { config: () => ({ state: 'off', repos: [] }) }, root, stateDir, tool: join(root, 'missing'), tip: async () => COMMIT_A })

  const summary = await rd.read({ project: 'bellteam', action: 'summary' })
  assert.equal(summary.ok, true)
  assert.equal(summary.source, 'snapshot')
  assert.equal(summary.modules.length, 4)
  assert.equal(summary.modules[0].machines[0].file, 'src/lattice/diagram-snapshot.machine.json')

  const show = await rd.read({ project: 'bellteam', action: 'show', views: ['lattice_seat_call', 'lattice-diagram-snapshot'] })
  assert.equal(show.views.length, 2)
  assert.equal(show.views[1].kind, 'machine')
  assert.equal(show.views[1].file, 'src/lattice/diagram-snapshot.machine.json')

  const file = await rd.read({ project: 'bellteam', action: 'file', path: 'src/lattice/core.mjs' })
  assert.equal(file.module, 'lattice')
  assert.equal(file.machines[0].mermaid, 'stateDiagram-v2\n  idle --> waiting')
  assert.equal(file.findings.length, 1)
})

test('without ref the cache is not served once the branch moved', async t => {
  const root = await mkdtemp(join(tmpdir(), 'rd-moved-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const stateDir = join(root, 'state/lattice-module')
  await mkdir(join(stateDir, 'diagram-snapshots'), { recursive: true })
  await writeFile(join(stateDir, 'diagram-snapshots/bellteam.json'), makeSnapshot('kitepon/BellTeam', COMMIT_A))
  const codeCharts = createCodeCharts({ cli: {}, stateDir, charts: { bellteam: { url: 'https://github.com/kitepon/BellTeam.git', branch: 'main' } } })
  const rd = createReadDiagrams({ cli: {}, codeCharts, diagramGate: { config: () => ({ state: 'off', repos: [] }) }, root, stateDir, tool: join(root, 'missing'), tip: async () => COMMIT_B })
  assert.equal((await rd.read({ project: 'bellteam', action: 'summary' })).error.code, 'DIAGRAM_UNAVAILABLE', 'takes the live path')
  assert.equal((await rd.read({ project: 'bellteam', action: 'summary', ref: COMMIT_A })).source, 'snapshot')
})

test('live path check & non-HEAD summary use unique bundle filename, unlink in finally, and serialize per-repo mutex', async t => {
  const root = await mkdtemp(join(tmpdir(), 'rd-live-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const stateDir = join(root, 'state/lattice-module')
  const tool = join(root, 'bin/diagrams')
  await mkdir(dirname(tool), { recursive: true }); await writeFile(tool, '')
  const codeCharts = createCodeCharts({ cli: {}, stateDir, charts: { books: { url: 'https://github.com/quolu/books.git', branch: 'main' } } })
  const bundles = [], active = [], fetched = []
  let inFlight = 0, maxInFlight = 0
  const rd = createReadDiagrams({
    cli: { fetchDiagrams: async (repo, s, token) => { fetched.push({ repo, token }); return { exitCode: token ? 0 : 1, code: token ? undefined : 'DIAGRAM_REPO_AUTH_FAILED' } } },
    codeCharts,
    diagramGate: { config: () => ({ state: 'off', repos: [] }), store: repo => join(stateDir, 'diagram-stores', `${repo.toLowerCase()}.git`) },
    root, stateDir, tool,
    bundle: async (storePath, ref, outPath, { base }) => { assert.deepEqual([ref, base], ['feat', 'main']); bundles.push(outPath); await writeFile(outPath, 'b'); return { code: 0, stderr: '' } },
    run: async args => {
      const action = args[5], bundlePath = args[8]
      if (!bundlePath) return { code: 128, stdout: '', stderr: 'Authentication failed', truncated: false, timedOut: false, aborted: false }
      inFlight++; maxInFlight = Math.max(maxInFlight, inFlight); active.push(bundlePath)
      await new Promise(r => setTimeout(r, 20))
      if (action === 'summary') {
        await mkdir(args[1], { recursive: true })
        await writeFile(join(args[1], 'read-snapshot.json'), makeSnapshot('quolu/books', COMMIT_B))
      }
      inFlight--
      return { code: 0, stdout: `__RD_META__=${COMMIT_A} ${COMMIT_B} ${COMMIT_A}\ncheck output\n__RD_EXIT__=1\n`, stderr: '', truncated: false, timedOut: false, aborted: false }
    },
  })
  const tokens = new Map([['quolu', 'tok_priv']])
  const [checkRes, snapRes] = await Promise.all([
    rd.read({ project: 'books', action: 'check', baseRef: 'main', ref: 'feat' }, { tokens }),
    rd.read({ project: 'books', action: 'summary', ref: 'feat', baseRef: 'main' }, { tokens }),
  ])
  assert.equal(checkRes.ok, true)
  assert.equal(checkRes.source, 'git')
  assert.equal(checkRes.exitCode, 1)
  assert.equal(checkRes.mergeBaseCommit, COMMIT_A)
  assert.equal(checkRes.output, 'check output')
  assert.equal(snapRes.ok, true)
  assert.equal(snapRes.source, 'git')
  assert.equal(snapRes.commit, COMMIT_B)
  assert.equal(snapRes.modules.length, 4)
  assert.equal(maxInFlight, 1, 'per-repo mutex serialized concurrent reads')
  assert.equal(bundles.length, 2)
  assert.notEqual(bundles[0], bundles[1], 'unique per-call bundle filenames')
  for (const b of bundles) assert.equal(existsSync(b), false, 'bundle unlinked in finally')
})

test('C1 protocol accepts latticeCancelled() and ok:false refusals; mcp handler throws code: message', async () => {
  validateLatticeRequest('diagrams.read', { project: 'bellteam', action: 'summary' }, { generation: 'g1' })
  assert.throws(() => validateLatticeRequest('diagrams.read', { project: 'bellteam', repo: 'a/b', action: 'summary' }, { generation: 'g1' }))
  validateLatticeResult('diagrams.read', latticeCancelled())
  validateLatticeResult('diagrams.read', { schema: 'bellteam.read-diagrams.v1', ok: false, error: { code: 'DIAGRAM_REPO_NOT_ALLOWED', message: 'nope' } })
  validateLatticeResult('diagrams.read', { schema: 'bellteam.read-diagrams.v1', ok: true, source: 'snapshot' })
  await assert.rejects(
    latticeToolHandlers.read_diagrams({ lattice: { readDiagrams: async () => ({ schema: 'bellteam.read-diagrams.v1', ok: false, error: { code: 'DIAGRAM_REPO_NOT_ALLOWED', message: 'denied' } }) }, args: { repo: 'x/y', action: 'summary' } }),
    /DIAGRAM_REPO_NOT_ALLOWED: denied/u,
  )
})
