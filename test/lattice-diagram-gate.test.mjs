import './helpers/no-live-root.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLatticeCli } from '../src/lattice/cli.mjs'
import { createLatticeCore } from '../src/lattice/core.mjs'
import { changesPermission, createDiagramGate, reposOfRefs } from '../src/lattice/diagram-gate.mjs'
import { latticeToolHandlers } from '../src/lattice/mcp.mjs'
import { nudgeSweep } from '../src/lattice/nudge.mjs'
import { latticeRunReads, validateLatticeEffect, validateLatticeEffectResult } from '../src/lattice-protocol.mjs'

test('which commands change the permission, and which repositories a reference needs', () => {
  for (const args of [['session-context'], ['todo', 'start'], ['todo', 'done'], ['todo', 'retract'], ['todo', 'retire'], ['todo', 'diagrams', 'set'], ['todo', 'diagrams', 'need'], ['plan', 'revise'], ['plan', 'backchain']])
    assert.equal(changesPermission(args), true, args.join(' '))
  for (const args of [['status'], ['todo', 'note'], ['todo', 'diagrams', 'show'], ['plan', 'backchain', '--dry-run'], ['plan', 'create', '--template'], ['todo', 'start', '--help']])
    assert.equal(changesPermission(args), false, args.join(' '))
  const listed = ['kitepon/BellTeam', 'kitepon/Lattice']
  assert.deepEqual(reposOfRefs(['https://github.com/kitepon/lattice.git@abc:a.md#A'], listed), ['kitepon/Lattice'])
  assert.deepEqual(reposOfRefs(['docs/a.md#A'], listed, 'kitepon/bellteam'), ['kitepon/BellTeam'])
  assert.deepEqual(reposOfRefs(['docs/a.md#A'], listed), [])
  assert.equal(latticeRunReads({ args: ['diagrams', 'fetch', 'a.md#A'] }), true)
  assert.equal(latticeRunReads({ args: ['todo', 'diagrams', 'show'] }), true)
  assert.equal(latticeRunReads({ args: ['todo', 'diagrams', 'set'] }), false)
  validateLatticeEffect('members.list', { jobTitle: true, sessions: true })
  validateLatticeEffectResult('members.list', { members: [{ id: 'b', name: 'n', color: 'c', avatarVersion: 'v', deleting: false, session: 's' }] })
  validateLatticeEffect('clones.held', { botId: 'b', readyKeys: ['a/p/t'], inProgressCloneTasks: [], drawingKeys: ['a/p/t'] })
})

const TOKEN = 'dummy-token', HEADER = Buffer.from(`x-access-token:${TOKEN}`).toString('base64')
const AUTH = { exitCode: 1, code: 'DIAGRAM_REPO_AUTH_FAILED' }

test('private repository: the token is in that process env only, never argv', async t => {
  const home = await mkdtemp(join(tmpdir(), 'lattice-cred-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const spawned = []
  const spawnImpl = (_, argv, options) => {
    spawned.push({ argv, env: options.env })
    const child = new EventEmitter()
    child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => {}
    setImmediate(() => { child.stderr.emit('data', Buffer.from('{"code":"DIAGRAM_REPO_AUTH_FAILED"}\n')); child.emit('close', 1) })
    return child
  }
  const cli = createLatticeCli({ bin: '/x', chartsRoot: home, home, stateDir: home, spawnImpl })
  assert.deepEqual(await cli.fetchDiagrams('o/R', 25), AUTH)
  await cli.fetchDiagrams('o/R', 25, TOKEN)
  assert.equal('GIT_CONFIG_COUNT' in spawned[0].env, false)
  assert.equal(spawned[1].env.GIT_CONFIG_KEY_0, 'http.https://github.com/o/R.git.extraheader')
  assert.equal(spawned[1].env.GIT_CONFIG_VALUE_0, `Authorization: Basic ${HEADER}`)
  assert.equal(spawned[1].argv.join(' ').includes(HEADER) || spawned[1].argv.join(' ').includes(TOKEN), false)
})

// private = refuses without a token; 'o/locked' refuses the token too.
function privateCore({ listed, stored = () => false }) {
  const fetched = []
  const cli = { fetchDiagrams: async (repo, seconds, token) => {
    fetched.push([repo, token ?? null])
    return repo === 'o/public' || token && repo !== 'o/locked' ? { exitCode: 0 } : AUTH
  } }
  const diagramGate = { config: () => ({ state: 'on', repos: listed }), store: repo => stored(repo) ? '.' : '/nonexistent', env: () => ({}), apply: () => {}, active: () => true }
  return { fetched, core: createLatticeCore({ cli, diagramGate, log: () => {} }) }
}

test('private repository: anonymous first, then one token; the outcome is reported', async () => {
  const { fetched, core } = privateCore({ listed: ['o/public', 'o/secret', 'o/locked'] })
  const asked = []
  const run = (answer, ...repos) => core.run({ from: 'bot-0000000a', projectId: 'alpha', args: ['diagrams', 'fetch', ...repos.map(repo => `${repo}@abc:a.md#A`)], input: null },
    async (method, params) => { asked.push([method, params.repository]); return answer() })
  const granted = () => ({ ok: true, token: TOKEN })
  assert.deepEqual((await run(granted, 'o/public', 'o/secret', 'o/locked')).result.repositories, [
    { repo: 'o/public', exitCode: 0 }, { repo: 'o/secret', exitCode: 0 }, { repo: 'o/locked', ...AUTH, credential: 'refused' }])
  assert.deepEqual(asked.map(row => row[1]).sort(), ['o/locked', 'o/secret'])
  assert.deepEqual((await run(() => ({ ok: false, outcome: 'denied' }), 'o/secret')).result.repositories, [{ repo: 'o/secret', ...AUTH, credential: 'denied' }])
  assert.deepEqual((await run(() => { throw new Error('old body') }, 'o/secret')).result.repositories, [{ repo: 'o/secret', ...AUTH, credential: 'unavailable' }])
  validateLatticeEffect('diagrams.credential', { repository: 'o/secret' })
  validateLatticeEffectResult('diagrams.credential', { ok: false, outcome: 'not-registered' })
  assert.throws(() => validateLatticeEffectResult('diagrams.credential', { ok: false, outcome: 'x' }))
  assert.equal(fetched.filter(([repo]) => repo === 'o/public').length, 1)
})

test('private repository: the sweep asks inside its own call, once per account', async () => {
  const { fetched, core } = privateCore({ listed: ['o/public', 'o/a', 'o/b'] })
  let answer = () => { throw new Error('busy') }
  const asked = []
  const effect = async (method, params) => {
    if (method !== 'diagrams.credential') return {}
    asked.push(params.repository)
    return answer()
  }
  const sweep = async () => { await core.nudge({}, effect).catch(() => null); await new Promise(resolve => setImmediate(resolve)) }
  await sweep()
  assert.deepEqual(asked, [])
  await sweep()
  assert.equal(asked.length, 1)
  answer = () => ({ ok: true, token: TOKEN })
  await sweep()
  assert.deepEqual(fetched.filter(([, token]) => token).map(([repo]) => repo).sort(), ['o/a', 'o/b'])
  await sweep()
  assert.equal(asked.length, 2)
})

test('seat tool: a refused set says why the fetch failed', async () => {
  const lattice = { run: async params => params.args[0] === 'diagrams'
    ? { exitCode: 0, result: { repositories: [{ repo: 'o/secret', ...AUTH, credential: 'denied' }] } } : { exitCode: 1, result: { code: 'X' } } }
  const answer = await latticeToolHandlers.lattice({ lattice, from: 'bot-0000000a', registry: new Map(),
    args: { project: 'alpha', args: ['todo', 'diagrams', 'set', '--plan', 'p', '--task', 't', '--function', 'a.md#A'] } })
  assert.deepEqual(answer.diagram_fetch, [{ repo: 'o/secret', code: AUTH.code, credential: 'denied' }])
})

test('seat tool: fetches before a set, and diagrams is never a seat command', async () => {
  const runs = []
  const lattice = { run: async params => { runs.push(params.args); return { exitCode: 1, result: null } } }
  const call = args => latticeToolHandlers.lattice({ lattice, from: 'bot-0000000a', args: { project: 'alpha', args }, registry: new Map() })
  await call(['todo', 'diagrams', 'set', '--plan', 'p', '--task', 't', '--function', 'a.md#A', '--data-flow=a.md#B', '--state', 'a.md#C'])
  assert.deepEqual(runs[0], ['diagrams', 'fetch', 'a.md#A', 'a.md#B', 'a.md#C'])
  runs.length = 0
  await call(['todo', 'start', '--plan', 'p', '--task', 't'])
  assert.equal(runs.length, 1)
  await assert.rejects(call(['diagrams', 'fetch']), { code: 'LATTICE_COMMAND_NOT_SEAT_SURFACE' })
})

test('no clone for a drawing task: its key goes to clones.held', async () => {
  const held = []
  const card = taskId => ({ id: `p/${taskId}`, plan: 'p', taskId, title: taskId, state: 'ready', lane: 'bot-0000000a', connections: [] })
  const effect = async (method, params) => method === 'clones.held' ? (held.push(params), { available: true, heldTaskKeys: [], leasedTaskKeys: [], openKeys: [] })
    : method === 'turns.read' ? { turns: { 'bot-0000000a': 'working' } } : {}
  const chart = diagrams => ({ projectId: 'alpha', cards: [card('t1'), card('t2')], diagrams, verified: true, sessions: new Map(), focus: new Map(), auditPending: [], news: [] })
  const sweep = diagrams => nudgeSweep([chart(diagrams)], { laneOf: lane => lane, log: () => {}, effect })
  await sweep(new Map([['p/t2', { drawing: true }]]))
  assert.deepEqual(held[0].drawingKeys, ['alpha/p/t2'])
  await sweep(new Map())
  assert.equal('drawingKeys' in held[1], false)
})

const bin = new URL('../distribution/lattice/node_modules/@quolu/lattice/bin/lattice.mjs', import.meta.url).pathname
const BOT = 'bot-0000000a', CLONE = `${BOT}-clone-0123456789ab`
test('real Lattice: one row per state of the permission table', { skip: !existsSync(bin) && 'distribution/lattice not installed' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'lattice-gate-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim()
  const repo = join(root, 'repo'), store = join(root, 'state', 'lattice-module', 'diagram-stores', 'o', 'r.git')
  await mkdir(repo, { recursive: true }); await mkdir(store, { recursive: true })
  const graph = '```mermaid\nflowchart LR\n  A --> B\n```\n'
  await writeFile(join(repo, 'a.md'), `## Function\n${graph}## Flow\n${graph}## State\nStateless: nothing kept\n## Flow two\n${graph}`)
  git(repo, 'init', '-q', '-b', 'main'); git(repo, 'add', 'a.md'); git(repo, 'commit', '-qm', 'a')
  const head = git(repo, 'rev-parse', 'HEAD')
  git(store, 'init', '-q', '--bare'); git(store, 'fetch', '-q', repo, '+refs/heads/*:refs/remotes/origin/*')
  const configFile = join(root, 'state', 'diagram-gate', 'config.json'), sessions = join(root, 'state', 'diagram-gate', 'sessions')
  const config = async text => { await mkdir(join(root, 'state', 'diagram-gate'), { recursive: true }); await writeFile(configFile, text) }
  const listed = JSON.stringify({ schema: 'bellteam.diagram-gate-config.v1', listedRepos: ['o/r'] })
  let session = `${BOT}-1st-aaa`, oldBody = false
  const effect = async (method, params) => {
    if (method === 'members.list') {
      if (oldBody && params.sessions) throw Object.assign(new Error('x'), { code: 'LATTICE_INVALID' })
      return { members: [{ id: BOT, name: 'a', color: 'c', avatarVersion: 'v', deleting: false, ...params.sessions && { session } }] }
    }
    return method === 'messages.send' ? { delivery: 'queued', deliveryId: 'd' } : method === 'reminders.read' ? { default: false, charts: {} } : {}
  }
  const start = () => {
    const gate = createDiagramGate({ root, log: line => assert.fail(line) })
    const cli = createLatticeCli({ bin, chartsRoot: join(root, 'charts'), home: join(root, 'home'), stateDir: join(root, 'state', 'lattice-module'), diagramEnv: gate.env })
    return createLatticeCore({ cli, diagramGate: gate, firstNudgeMs: 60_000, log: () => {} })
  }
  let core = start()
  const run = async (args, { input = null, session: as } = {}) => core.run({ from: BOT, projectId: 'alpha', args, input, ...as && { session: as } }, effect)
  const ok = async (args, options) => { const value = await run(args, options); assert.equal(value.exitCode, 0, `${args.join(' ')} ${JSON.stringify(value.result)}`); return value }
  const entries = async () => Object.fromEntries(await Promise.all((await readdir(sessions).catch(() => [])).sort().map(async file =>
    [file.slice(0, -5), JSON.parse(await readFile(join(sessions, file), 'utf8')).tasks.map(task => [task.task, task.recorded])])))
  const todo = (verb, task, ...rest) => ['todo', verb, '--plan', 'p', '--task', task, ...rest]
  const refs = (flow = 'Flow') => ['--function', `o/r@${head}:a.md#Function`, '--data-flow', `o/r@${head}:a.md#${flow}`, '--state', `o/r@${head}:a.md#State`]
  const set = (task, flow) => ['todo', 'diagrams', 'set', '--plan', 'p', '--task', task, ...refs(flow)]
  const tasks = ['t1', 't2', 't3', 't4'].map(task_id => ({ task_id, kind: 'task', title: `Task ${task_id}`, purpose: `Users have ${task_id}`, phase_id: 'a', design_memo: 'm', lane: BOT }))
  const plan = { schema: 'lattice.plan_create_input.v7', plan_key: 'p', phases: [{ phase_id: 'a', title: 'A' }], tasks, hard_dependencies: [] }

  // not listed: nothing is written
  await ok(['plan', 'create', '--json'], { input: plan })
  await ok(todo('start', 't1'))
  assert.equal(existsSync(sessions), false)

  // listed, locked: the sweep writes the entry of what is already held, reminders off or not, before the first nudge is due
  await config(listed)
  await core.nudge({}, effect)
  assert.deepEqual(await entries(), { [session]: [['t1', false]] })
  assert.equal((await stat(sessions)).mode & 0o777, 0o711)
  assert.equal((await stat(join(sessions, `${session}.json`))).mode & 0o777, 0o644)
  // open: the set is there before the answer returns, and replacing it keeps the session open
  await ok(set('t1'))
  assert.deepEqual(await entries(), { [session]: [['t1', true]] })
  await ok(set('t1', 'Flow two'))
  assert.deepEqual(await entries(), { [session]: [['t1', true]] })
  // a clone has its own entry
  await ok(todo('start', 't2'), { session: CLONE })
  assert.deepEqual(await entries(), { [session]: [['t1', true]], [CLONE]: [['t2', false]] })
  // a move to another session: rebuilt at its session-context
  const first = session
  session = `${BOT}-2nd-bbb`
  await ok(['session-context'])
  assert.deepEqual(Object.keys(await entries()), [CLONE, session].sort())
  assert.equal(first in await entries(), false)
  // restart: the files persist, and the first sweep rewrites them
  await writeFile(join(sessions, `${session}.json`), '{}')
  core = start()
  await core.nudge({}, effect)
  assert.deepEqual(await entries(), { [session]: [['t1', true]], [CLONE]: [['t2', false]] })
  // locked again: done, retract, retire of the last such task
  await ok(todo('done', 't1', '--message', 'x'))
  await ok(todo('retract', 't2', '--reason', 'x'), { session: CLONE })
  assert.deepEqual(await entries(), {})
  await ok(todo('start', 't3'))
  await ok(todo('retract', 't3', '--reason', 'x'))
  await ok(todo('retire', 't3', '--reason', 'x'))
  assert.deepEqual(await entries(), {})
  // an older body names no main session: clone entries are still written
  oldBody = true
  await ok(todo('start', 't2'), { session: CLONE })
  await ok(todo('start', 't4'))
  assert.deepEqual(await entries(), { [CLONE]: [['t2', false]] })
  oldBody = false
  // unreadable config: no writes, and a set is refused rather than falling back to standalone
  await config('{')
  const before = await entries()
  const refused = await run(set('t4'))
  assert.notEqual(refused.exitCode, 0)
  assert.match(JSON.stringify(refused.result), /repository_not_listed/)
  assert.deepEqual(await entries(), before)
  // the fetch takes no chart
  assert.deepEqual((await run(['diagrams', 'fetch', 'a.md#A'])).result, { repositories: [] })
})

test('modules shown by todo start stay on the entry through a rewrite and a restart, with the gate off', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lattice-shown-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const entry = join(root, 'state/diagram-gate/sessions/bot-0000000a.json')
  const row = { botId: 'bot-0000000a', sessionName: 'bot-0000000a', project: 'alpha', plan: 'p', task: 't', recorded: false, branched: false }
  const make = () => createDiagramGate({ root, log: line => assert.fail(line) })
  const read = async () => JSON.parse(await readFile(entry, 'utf8')).tasks[0].shownModules
  const gate = make()
  assert.equal(gate.active(), false)
  gate.noteShown(row, ['seat-clones'])
  assert.equal(gate.active(), true)
  gate.apply(new Map([['alpha', [row]]]))
  assert.deepEqual(await read(), ['seat-clones'])
  const restarted = make()
  restarted.apply(new Map([['alpha', [row]]]), { complete: true })
  assert.deepEqual(await read(), ['seat-clones'])
  restarted.apply(new Map([['alpha', []]]))
  assert.equal(existsSync(entry), false)
  assert.equal(restarted.active(), false)
})
