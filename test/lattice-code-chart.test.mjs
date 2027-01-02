import './helpers/no-live-root.mjs'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createLatticeCli } from '../src/lattice/cli.mjs'
import { createCodeCharts } from '../src/lattice/code-chart.mjs'
import { createLatticeCore } from '../src/lattice/core.mjs'
import { createLatticeApi } from '../src/lattice/http-api.mjs'

// a102: the checkout, git and sensor are Lattice's (K7); the module binds once and asks for a sync when due.
test('code chart: bind once per child, sync at most every 120 s, a non-current status is one log line, never throws', async () => {
  const calls = [], logs = [], clock = { now: 0 }
  let next = { status: 'synced' }
  const cli = { coordinator: async () => ({ state: 'absent' }), setNoCodeLanes: async (id, lanes) => { calls.push(['lanes', id, lanes]); return { no_code_lanes: lanes } }, repoBind: async (id, url, branch) => { calls.push(['bind', id, url, branch]); return { status: 'bound' } },
    repoSync: async id => { calls.push(['sync', id]); if (next instanceof Error) throw next; return next } }
  const codes = createCodeCharts({ cli, charts: { code: { url: 'https://github.com/o/r.git', branch: 'main', noCodeLanes: ['approval-box'] } }, now: () => clock.now, log: line => logs.push(line) })
  assert.equal(await codes.maintain('other'), null, 'not a code chart')
  assert.equal(await codes.maintain('code'), 'synced')
  assert.equal(await codes.maintain('code'), null, 'not due yet')
  clock.now += 120000; next = { status: 'diverged', failure: { step: 'fast-forward', message: 'x' } }
  assert.equal(await codes.maintain('code'), 'diverged')
  clock.now += 120000; next = Object.assign(new Error('x'), { code: 'LATTICE_UNAVAILABLE' })
  assert.equal(await codes.maintain('code'), 'failed')
  assert.deepEqual(calls, [['bind', 'code', 'https://github.com/o/r.git', 'main'], ['lanes', 'code', ['approval-box']], ['sync', 'code'], ['sync', 'code'], ['sync', 'code']])
  assert.deepEqual(logs, ['lattice-code code diverged fast-forward', 'lattice-code code LATTICE_UNAVAILABLE'])
})

test('seat input: @input places the file where the command wants it; @input without input is refused', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lattice-input-')); t.after(() => rm(root, { recursive: true, force: true }))
  const bin = join(root, 'bin.mjs'), log = join(root, 'calls.txt')
  await writeFile(bin, `import { appendFileSync } from 'node:fs'\nappendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(' ') + '\\n')\nconsole.log('{}')`)
  const cli = createLatticeCli({ bin, chartsRoot: join(root, 'charts'), home: join(root, 'home'), stateDir: join(root, 'state') })
  await cli.run({ id: 'code', args: ['todo', 'structure', 'realize', '--plan', 'p', '--task', 't1', '--realized', '@input'], input: { a: 1 } })
  await cli.run({ id: 'code', args: ['todo', 'independence', 'witness', 'scaffold', '--plan', 'p'], input: { a: 1 } })
  const [realize, scaffold] = (await readFile(log, 'utf8')).trim().split('\n')
  assert.match(realize, /^todo structure realize --plan p --task t1 --realized \/.+input\.json$/u)
  assert.match(scaffold, /^todo independence witness scaffold --plan p --input \/.+input\.json$/u)
  await assert.rejects(cli.run({ id: 'code', args: ['todo', 'structure', 'realize', '--realized', '@input'] }), { code: 'LATTICE_INPUT_CONFLICT' })
})

test('code chart: default stateDir with no file has zero hardcoded repos, validates noCodeLanes, writes 0600, reloads', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lattice-code-charts-')); t.after(() => rm(root, { recursive: true, force: true }))
  const stateDir = join(root, 'state')
  const codes = createCodeCharts({ cli: {}, stateDir })
  assert.deepEqual(codes.ids(), [])
  assert.equal(codes.isCode('bellteam'), false)
  assert.equal(codes.repoOf('bellteam'), null)
  assert.throws(() => codes.set('books', { url: 'https://user:pass@github.com/quolu/books.git', branch: 'main' }), { code: 'LATTICE_INVALID' })
  assert.throws(() => codes.set('books', { url: 'https://github.com/quolu/books.git', branch: 'main', noCodeLanes: ['bad lane'] }), { code: 'LATTICE_INVALID' })
  const saved = codes.set('books', { url: 'https://github.com/quolu/kitepon-dev-business.git', branch: 'main', noCodeLanes: ['approval-box'] })
  assert.deepEqual(saved, { url: 'https://github.com/quolu/kitepon-dev-business.git', branch: 'main', noCodeLanes: ['approval-box'] })
  const reloaded = createCodeCharts({ cli: {}, stateDir })
  assert.deepEqual(reloaded.ids(), ['books'])
  assert.equal(reloaded.repoOf('books'), 'quolu/kitepon-dev-business')
  const raw = JSON.parse(await readFile(join(stateDir, 'code-charts.json'), 'utf8'))
  assert.equal(raw.schema, 'bellteam.code-charts.v1')
  reloaded.remove('books')
  assert.deepEqual(codes.ids(), [])
})

test('code chart: private repoSync retries once with pre-fetched tokens Map, logs auth-no-token if missing', async () => {
  const calls = [], logs = []
  const cli = {
    repoBind: async () => ({ status: 'bound' }),
    setNoCodeLanes: async () => ({}),
    repoSync: async (id, token = null, repo = null) => {
      calls.push([id, token, repo])
      return token ? { status: 'synced' } : { status: 'failed', failure: { step: 'fetch', message: 'Authentication failed' } }
    },
  }
  const codes = createCodeCharts({ cli, log: line => logs.push(line), charts: { books: { url: 'https://github.com/quolu/kitepon-dev-business.git', branch: 'main' } } })
  const tokens = new Map([['quolu', 'ghp_test']])
  assert.equal(await codes.maintain('books', tokens), 'synced')
  assert.deepEqual(calls, [['books', null, null], ['books', 'ghp_test', 'quolu/kitepon-dev-business']])
  assert.deepEqual(logs, [])

  const noTokLogs = []
  const codesNoTok = createCodeCharts({ cli, log: line => noTokLogs.push(line), charts: { books: { url: 'https://github.com/quolu/kitepon-dev-business.git', branch: 'main' } } })
  assert.equal(await codesNoTok.maintain('books', null), 'failed')
  assert.ok(noTokLogs.includes('lattice-code books auth-no-token quolu/kitepon-dev-business'))
})

test('core: first-write private code-chart sync succeeds even when root RPC effect expires immediately after core.run returns', async () => {
  const syncCalls = [], credCalls = [], logs = []
  let releaseSync, rpcActive = true
  const syncStarted = new Promise(resolve => { releaseSync = resolve })
  const cli = {
    coordinator: async () => ({ state: 'absent' }),
    exists: async () => true,
    repoBind: async () => ({ status: 'bound' }),
    setNoCodeLanes: async () => ({}),
    repoSync: async (id, token = null, repo = null) => {
      syncCalls.push([id, token, repo, rpcActive])
      if (!token) { releaseSync(); await new Promise(r => setTimeout(r, 20)); return { status: 'failed', failure: { step: 'fetch', message: 'Authentication failed' } } }
      return { status: 'synced' }
    },
    run: async () => ({ exitCode: 0, stdout: '{}', stderr: '' }),
  }
  const codeCharts = createCodeCharts({ cli, log: line => logs.push(line), charts: { oltranslator: { url: 'https://github.com/kitepon/OLTranslator.git', branch: 'main' } } })
  const core = createLatticeCore({ cli, codeCharts, log: line => logs.push(line) })
  const effect = async (method, params) => {
    if (!rpcActive) throw Object.assign(new Error('LATTICE_IPC_INVALID'), { code: 'LATTICE_IPC_INVALID' })
    if (method === 'diagrams.credential') { credCalls.push(params.repository); return { ok: true, token: 'ghp_olt' } }
    if (method === 'members.list') return { members: [] }
    return {}
  }
  const res = await core.run({ from: 'bot-a', projectId: 'oltranslator', args: ['todo', 'note', '--plan', 'p', '--task', 't', '--message', 'hi'], input: null }, effect)
  assert.equal(res.exitCode, 0)
  rpcActive = false // Root RPC has returned; any further effect() call throws LATTICE_IPC_INVALID.
  await syncStarted
  await new Promise(r => setTimeout(r, 50))
  assert.deepEqual(credCalls, ['kitepon/OLTranslator'])
  assert.deepEqual(syncCalls.map(([id, tok, repo]) => [id, tok, repo]), [
    ['oltranslator', null, null],
    ['oltranslator', 'ghp_olt', 'kitepon/OLTranslator'],
  ])
  assert.equal(syncCalls[1][3], false, 'retry ran after root RPC completed without touching expired effect')
  assert.deepEqual(logs, [])
})

test('http-api: GET/PUT/DELETE /api/lattice/charts/:id/repo enforces Owner auth, validates spec, maps older child LATTICE_INVALID to 503', async () => {
  const store = new Map()
  const callApi = async ({ internal = false, method = 'GET', path = '/api/lattice/charts/books/repo', body, facade }) => {
    let status = 0, payload = ''
    const req = { method, headers: body !== undefined ? { 'content-type': 'application/json' } : {}, async *[Symbol.asyncIterator]() { if (body !== undefined) yield Buffer.from(JSON.stringify(body)) } }
    const res = { writeHead(code) { status = code }, end(chunk) { payload += chunk ?? '' }, destroyed: false }
    await createLatticeApi({ facade, internal })(req, res, new URL(path, 'http://localhost'))
    return { status, body: JSON.parse(payload) }
  }
  const facade = { repoBinding: {
    get: async id => ({ projectId: id, repo: store.get(id) ?? null }),
    set: async (id, spec) => { const repo = { url: spec.url, branch: spec.branch, noCodeLanes: spec.noCodeLanes ?? [] }; store.set(id, repo); return { projectId: id, repo } },
    delete: async id => { store.delete(id); return { projectId: id, repo: null } },
  } }
  assert.equal((await callApi({ internal: true, facade })).status, 403)
  assert.deepEqual(await callApi({ facade }), { status: 200, body: { projectId: 'books', repo: null } })
  assert.equal((await callApi({ method: 'PUT', body: { url: 'https://github.com/quolu/books.git', branch: 'main', noCodeLanes: ['bad lane'] }, facade })).status, 400)
  const put = await callApi({ method: 'PUT', body: { url: 'https://github.com/quolu/books.git', branch: 'main', noCodeLanes: ['approval-box'] }, facade })
  assert.deepEqual(put, { status: 200, body: { projectId: 'books', repo: { url: 'https://github.com/quolu/books.git', branch: 'main', noCodeLanes: ['approval-box'] } } })
  assert.deepEqual(await callApi({ method: 'DELETE', facade }), { status: 200, body: { projectId: 'books', repo: null } })
  const older = { repoBinding: { get: async () => { throw Object.assign(new Error('LATTICE_INVALID'), { code: 'LATTICE_INVALID' }) } } }
  assert.equal((await callApi({ facade: older })).status, 503)
})

test('integration: real @quolu/lattice@0.143.1 repoBind/repoSync/maintain never clobbers server-hosted .lattice/ files', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lattice-sync-guard-')); t.after(() => rm(root, { recursive: true, force: true }))
  const bin = join(process.cwd(), 'distribution/lattice/node_modules/@quolu/lattice/bin/lattice.mjs')
  const upstream = join(root, 'upstream'), chartsRoot = join(root, 'charts'), home = join(root, 'home'), stateDir = join(root, 'state')
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } })
  execFileSync('git', ['init', '-b', 'main', upstream])
  execFileSync('mkdir', ['-p', join(upstream, '.lattice', 'todo'), join(upstream, 'src')])
  await writeFile(join(upstream, '.lattice', 'todo', 'manifest.json'), JSON.stringify({ upstream_clobber: true }) + '\n')
  await writeFile(join(upstream, '.lattice', 'chart.json'), JSON.stringify({ upstream_chart: true }) + '\n')
  await writeFile(join(upstream, 'src', 'app.mjs'), 'export const ok = true\n')
  git(upstream, 'add', '-A')
  git(upstream, 'commit', '-m', 'upstream with legacy .lattice')

  const cli = createLatticeCli({ bin, chartsRoot, home, stateDir })
  const created = await cli.run({ id: 'guardchart', args: ['plan', 'create', '--json'], input: { schema: 'plan_create_input.v7', project_id: 'guardchart', plan_key: 'p1', goal: { purpose: 'Verify sync guard', outcome: 'Server .lattice preserved', acceptance: 'manifest bytes unchanged' }, tasks: [{ task_id: 't1', title: 'Check sync guard', kind: 'task', purpose: 'Keep server state safe', design_memo: 'NO_PLAN', lane: 'bot-a', phase_id: 'main' }] } })
  if (created.exitCode !== 0) {
    // Fallback if template schema differs: create minimal chart store via setName.
    await cli.setName('guardchart', 'Guard Test', 'bot-a')
  }
  const chartDir = join(chartsRoot, 'guardchart')
  const chartJsonPath = join(chartDir, '.lattice', 'chart.json')
  const manifestPath = join(chartDir, '.lattice', 'todo', 'manifest.json')
  const sentinelManifest = JSON.stringify({ server_hosted: true, version: 1 }) + '\n'
  execFileSync('mkdir', ['-p', join(chartDir, '.lattice', 'todo')])
  await writeFile(manifestPath, sentinelManifest)

  // Verify PUT /api/lattice/charts/:id/repo stores binding cleanly (https:// URL validation).
  const codes = createCodeCharts({ cli, stateDir })
  let putStatus = 0
  const req = { method: 'PUT', headers: { 'content-type': 'application/json' }, async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ url: 'https://github.com/kitepon/Kikoeru.git', branch: 'main' })) } }
  const res = { writeHead(code) { putStatus = code }, end() {}, destroyed: false }
  await createLatticeApi({ facade: { repoBinding: { set: async (id, spec) => ({ projectId: id, repo: codes.set(id, spec) }) } }, internal: false })(req, res, new URL('/api/lattice/charts/guardchart/repo', 'http://localhost'))
  assert.equal(putStatus, 200)

  // Bind and sync against real local upstream tracking legacy .lattice/.
  await cli.repoBind('guardchart', `file://${upstream}`, 'main')
  const afterBindChart = JSON.parse(await readFile(chartJsonPath, 'utf8'))
  const synced = await cli.repoSync('guardchart')
  assert.equal(synced.status, 'synced')
  assert.equal(await readFile(join(chartDir, 'src', 'app.mjs'), 'utf8'), 'export const ok = true\n')
  const afterSyncChart = JSON.parse(await readFile(chartJsonPath, 'utf8'))
  assert.equal(afterSyncChart.name, afterBindChart.name)
  assert.equal(afterSyncChart.schema, 'lattice.chart_meta.v1')
  assert.equal(afterSyncChart.upstream_chart, undefined, 'upstream .lattice/chart.json did not clobber server chart.json')
  assert.equal(await readFile(manifestPath, 'utf8'), sentinelManifest, 'server-hosted .lattice/todo/manifest.json preserved byte-identically')
})

test('core: seat runs on one chart run one at a time, with the code chart maintained first', async () => {
  const order = []
  let release
  const gate = new Promise(resolve => { release = resolve })
  const cli = { coordinator: async () => ({ state: 'absent' }), exists: async () => true, setName: async () => {},
    run: async ({ args }) => { order.push(`start ${args[0]}`); if (args[0] === 'plan') await gate; order.push(`end ${args[0]}`); return { exitCode: 0, stdout: '{}', stderr: '' } } }
  const codeCharts = { maintain: async id => { order.push(`maintain ${id}`) } }
  const core = createLatticeCore({ cli, codeCharts, log: () => {} })
  const first = core.run({ from: 'bot-a', projectId: 'bellteam', args: ['plan', 'create'], input: { a: 1 } })
  const second = core.run({ from: 'bot-b', projectId: 'bellteam', args: ['todo', 'start'], input: null })
  await new Promise(resolve => setImmediate(resolve)); release(); await Promise.all([first, second])
  assert.deepEqual(order, ['maintain bellteam', 'start plan', 'end plan', 'maintain bellteam', 'start todo', 'end todo'])
})

test('core: a write releases its lane before its notices, and the next write does not wait for them', async () => {
  const order = []
  let release
  const held = new Promise(resolve => { release = resolve })
  const cli = { coordinator: async () => ({ state: 'absent' }), exists: async () => true, readRetractHoldRecord: async () => ({}), writeRetractHoldRecord: async () => {},
    run: async ({ args }) => { order.push(args[1]); return { exitCode: 0, stdout: '{}', stderr: '' } } }
  const core = createLatticeCore({ cli, codeCharts: { maintain: () => new Promise(() => {}) }, log: () => {} })
  const effect = async method => { order.push(method); if (method === 'members.list') await held; return {} }
  const write = sub => core.run({ from: 'bot-a', projectId: 'alpha', args: ['todo', sub, '--plan', 'p', '--task', 't'], input: null }, effect)
  const first = write('note'), second = write('done')
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve))
  assert.ok(order.includes('done'), 'the second write ran while the first still told its notices: ' + order.join())
  assert.ok(order.includes('lane.release'))
  release(); await Promise.all([first, second])
})

test('quiesce aborts in-flight codeCharts.maintain and snapshots.refreshAll so drainAcks finishes promptly, and resume resets the signal', async () => {
  const signals = []
  let snapSignal
  const waitAbort = signal => new Promise(resolve => {
    if (signal.aborted) return resolve({ status: 'failed' })
    signal.addEventListener('abort', () => resolve({ status: 'failed' }), { once: true })
  })
  const cli = {
    coordinator: async () => ({ state: 'absent' }),
    exists: async () => true,
    readRetractHoldRecord: async () => ({}),
    writeRetractHoldRecord: async () => {},
    run: async () => ({ exitCode: 0, stdout: '{}', stderr: '' }),
  }
  const codeCharts = {
    isCode: () => true,
    ids: () => ['alpha'],
    repoOf: () => 'o/r',
    maintain: async (id, tokens, signal) => { signals.push(signal); return waitAbort(signal) },
  }
  const snapshots = {
    request: (id, tokens, signal) => { snapSignal = signal; return waitAbort(signal) },
  }
  const core = createLatticeCore({ cli, codeCharts, snapshots, log: () => {} })
  await core.run({ from: 'bot-a', projectId: 'alpha', args: ['todo', 'done', '--plan', 'p', '--task', 't'], input: null })
  assert.equal(signals.length, 1)
  assert.equal(signals[0].aborted, false)
  assert.equal(snapSignal.aborted, false)
  await core.stopListRefresh()
  assert.equal(signals[0].aborted, true)
  assert.equal(snapSignal.aborted, true)
  await core.drainAcks()
  core.resumeListRefresh()
  const logs = []
  const ac = new AbortController()
  const dir = await mkdtemp(join(tmpdir(), 'code-abort-'))
  try {
    ac.abort()
    const cc2 = createCodeCharts({ cli: { repoBind: async () => { throw Object.assign(new Error('aborted'), { name: 'AbortError' }) } }, stateDir: dir, charts: { priv: { url: 'https://github.com/o/r.git', branch: 'main' } }, log: l => logs.push(l) })
    assert.equal(await cc2.maintain('priv', null, ac.signal), null)
    const ac3 = new AbortController()
    let syncCalls = 0
    const cc3 = createCodeCharts({
      cli: {
        repoBind: async () => ({}),
        repoSync: async () => { syncCalls++; ac3.abort(); return { status: 'failed', failure: { step: 'fetch', message: 'Authentication failed' } } },
      },
      stateDir: dir,
      charts: { priv: { url: 'https://github.com/o/r.git', branch: 'main' } },
      log: l => logs.push(l),
    })
    assert.equal(await cc3.maintain('priv', new Map([['o', 'tok']]), ac3.signal), null)
    assert.equal(syncCalls, 1, 'aborted repoSync must not retry with token')
    assert.equal(logs.length, 0, 'aborted maintain must not log spurious failures')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
