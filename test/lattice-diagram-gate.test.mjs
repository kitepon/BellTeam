import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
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
  assert.deepEqual(reposOfRefs(['docs/a.md#A'], listed), listed)
  assert.equal(latticeRunReads({ args: ['diagrams', 'fetch', 'a.md#A'] }), true)
  assert.equal(latticeRunReads({ args: ['todo', 'diagrams', 'show'] }), true)
  assert.equal(latticeRunReads({ args: ['todo', 'diagrams', 'set'] }), false)
  validateLatticeEffect('members.list', { jobTitle: true, sessions: true })
  validateLatticeEffectResult('members.list', { members: [{ id: 'b', name: 'n', color: 'c', avatarVersion: 'v', deleting: false, session: 's' }] })
  validateLatticeEffect('clones.held', { botId: 'b', readyKeys: ['a/p/t'], inProgressCloneTasks: [], drawingKeys: ['a/p/t'] })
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
