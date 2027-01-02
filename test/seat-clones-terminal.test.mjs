// Clones of a terminal member (seat-clones README §10).
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCloneManager } from '../src/seat-clones/manager.mjs'
import { terminalJoin, retained } from '../src/seat-clones/workspace.mjs'
import { createCloneWorkspacePort } from '../src/seat-clones-parent.mjs'

const sh = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' })
const temp = async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'seat-clones-terminal-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}
// The terminals port as it wraps a program: `node -` with the program on stdin, here on this machine.
const runNodeOnTerminal = ({ cwd, program }) => new Promise((resolve, reject) => {
  const child = execFile(process.execPath, ['-'], { cwd: '/' }, (error, stdout) => error ? reject(error) : resolve({ stdout, exitCode: 0 }))
  child.stdin.end(`(function () { process.chdir(${JSON.stringify(cwd)});\n${program}\n})()\n`)
})
const folderId = '0123456789ab'

test('the workspace of a terminal clone runs from the program the Body sends, and the folder carries its own worktree command', async t => {
  const project = await temp(t)
  const repo = join(project, 'work', 'repo')
  await mkdir(repo, { recursive: true })
  sh(repo, 'init', '-q', '-b', 'main')
  sh(repo, '-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '-qm', 'base', '--allow-empty')
  sh(repo, 'checkout', '-q', '-b', 'feature')
  const bots = new Map([['bot-a', { id: 'bot-a', terminalId: 't1', projectRoot: project, project: '/server/bot-a' }]])
  const port = createCloneWorkspacePort({ bots, connection: () => ({ runNodeOnTerminal }), supportsRemoteClones: () => true })
  const at = { botId: 'bot-a', terminalId: 't1', projectRoot: project }
  const cloneDir = join(project, 'work', '.clones', folderId)
  await port('createWorkspace', cloneDir, { taskText: 'task', at })
  assert.equal(await readFile(join(cloneDir, '.bellteam-clone', 'CLONE_TASK.md'), 'utf8'), 'task')
  const command = join(cloneDir, '.bellteam-clone', 'bin', 'scripts', 'bellteam-clone-worktree.mjs')
  const made = execFileSync(process.execPath, [command, repo], { cwd: cloneDir, encoding: 'utf8' }).trim()
  await writeFile(join(made, 'b.txt'), 'b')
  const manifest = await port('capture', cloneDir, { at })
  assert.equal(manifest.worktrees[0].dirtyPreserved, true)
  assert.deepEqual(manifest.files, [])
  assert.equal((await port('integrate', cloneDir, { at, options: { manifest, merge: false } })).retained, false)
  await port('cleanup', cloneDir, { at, options: {} })
  assert.equal(existsSync(cloneDir), false)
  // A folder outside <projectRoot>/work/.clones is never touched.
  await assert.rejects(port('remove', repo, { at }), { code: 'CLONE_WORKSPACE_INVALID' })
  const probe = await port.probe('bot-a')
  assert.ok(probe.ready === true || ['memory', 'tools'].includes(probe.reason), JSON.stringify(probe))
})

test('a terminal that does not answer is unreachable, and an engine without terminal clones offers none', async t => {
  const project = await temp(t)
  const bots = new Map([['bot-a', { id: 'bot-a', terminalId: 't1', projectRoot: project }]])
  const connection = () => ({ runNodeOnTerminal: async () => { throw Object.assign(new Error('TERMINAL_UNAVAILABLE'), { code: 'TERMINAL_UNAVAILABLE' }) } })
  const port = createCloneWorkspacePort({ bots, connection, supportsRemoteClones: () => true })
  const at = { botId: 'bot-a', terminalId: 't1', projectRoot: project }
  await assert.rejects(port('capture', join(project, 'work', '.clones', folderId), { at }), { code: 'WORKSPACE_UNREACHABLE' })
  assert.deepEqual(await port.probe('bot-a'), { ready: false, reason: 'unreachable' })
  assert.deepEqual(await createCloneWorkspacePort({ bots, connection }).probe('bot-a'), { ready: false, reason: 'unsupported' })
})

test('Windows paths are joined and split in the terminal form', () => {
  assert.equal(terminalJoin('C:\\Users\\u\\a', 'work', 'x'), 'C:\\Users\\u\\a\\work\\x')
  assert.equal(terminalJoin('/Users/u/a/', 'work'), '/Users/u/a/work')
  assert.equal(retained({ repositories: [], files: [{ relativePath: 'repos/r/secret.log' }], worktrees: [{ inspected: true, worktreePath: 'C:\\c\\repos\\r' }] }), false)
})

const root = '/Users/u/bots/bot-a'
const folder = `${root}/work/.clones/000000000001`
async function harness(t) {
  const dir = await temp(t)
  const world = { probe: { ready: true }, bot: { terminalId: 't1', projectRoot: root }, status: { state: 'live', turn: 'working' },
    launches: [], notes: [], calls: [], started: [], down: false }
  const workspace = { META: '.bellteam-clone', hasArtifacts: () => false, retained: () => false, keepsFolder: () => false, looseFiles: () => [], list: async () => [], probe: async () => world.probe }
  for (const op of ['createWorkspace', 'capture', 'integrate', 'cleanup', 'remove', 'captureReadOnly', 'recycle', 'reclaim']) workspace[op] = async (cloneDir, ...args) => {
    world.calls.push({ op, cloneDir, at: args.at(-1) })
    if (world.down) throw Object.assign(new Error('WORKSPACE_UNREACHABLE'), { code: 'WORKSPACE_UNREACHABLE' })
    return { worktrees: [], repositories: [], files: [], skipped: [] }
  }
  const manager = await createCloneManager({
    stateFile: join(dir, 'state.json'), newId: () => '000000000001', workspace,
    members: { bot: async id => ({ id, project: '/server/bot-a', harness: 'claude-machine', ...world.bot }), cancelClone: async () => ({ stopConfirmed: true }) },
    lattice: {
      taskStates: async ({ taskKeys }) => ({ states: Object.fromEntries(taskKeys.map(key => [key, world.task ?? { status: 'ready', openWait: 'none', holderSession: null }])) }),
      taskNote: async input => { world.notes.push(input) },
      taskStart: async input => { world.started.push(input); return { started: true } },
      taskRelease: async () => ({ released: true }),
    },
    execution: { runClone: async input => { world.launches.push(input) }, sendClone: async () => {}, cloneStatus: async () => world.status, stopClone: async () => ({ result: 'absent' }) },
    conversation: { releaseCloneDeliveries: async () => {} },
  })
  t.after(() => manager.stopTimers())
  const dispatch = async () => {
    const result = await manager.dispatch({ botId: 'bot-a', mainRunning: true, nudgePrompt: 'ready', readyTasks: [{ taskKey: 'p/x/1', conflict: 'clear' }] })
    await manager.settled()
    return result.spawnedCloneId
  }
  const sweep = async () => { await manager.tick(); await manager.settled() }
  return { world, manager, dispatch, sweep }
}

test('a terminal member gets a clone in its own folder only when the probe is ready', async t => {
  const { world, manager, dispatch } = await harness(t)
  world.probe = { ready: false, reason: 'memory' }
  assert.equal(await dispatch(), null)
  assert.deepEqual(world.started, [])
  world.probe = { ready: true }
  assert.equal(await dispatch(), '000000000001')
  assert.deepEqual(world.calls[0], { op: 'createWorkspace', cloneDir: folder, at: { botId: 'bot-a', terminalId: 't1', projectRoot: root } })
  assert.equal(world.launches[0].project, root)
  assert.equal(world.launches[0].cwd, folder)
  assert.ok(world.launches[0].addendumPrompt.includes(`node "${folder}/.bellteam-clone/bin/scripts/bellteam-clone-worktree.mjs" <repoPath>`))
  assert.match(world.launches[0].addendumPrompt, /This machine is shared/u)
  const seat = manager.resolveSession({ sessionName: 'bot-a-clone-000000000001' })
  assert.deepEqual([seat.terminalId, seat.projectRoot], ['t1', root])
})

test('a terminal that does not answer keeps the clone and its lease until it is back', async t => {
  const { world, manager, dispatch, sweep } = await harness(t)
  await dispatch()
  world.task = { status: 'done', openWait: 'none', holderSession: null }
  world.status = { state: 'live', turn: 'idle' }
  world.down = true
  await sweep()
  await sweep()
  assert.equal(manager.listActive('bot-a')[0].state, 'settling')
  assert.notEqual(manager.leaseOf({ taskKey: 'p/x/1' }), null)
  world.down = false
  await sweep()
  assert.equal(manager.listActive('bot-a')[0].state, 'standby')
})

test('a member moved to another terminal leaves the old folder alone: kept with the lease released', async t => {
  const { world, manager, dispatch, sweep } = await harness(t)
  await dispatch()
  world.calls.length = 0
  world.bot = { terminalId: 't2', projectRoot: root }
  await sweep()
  await sweep()
  assert.equal(manager.listActive('bot-a')[0].state, 'kept')
  assert.equal(manager.leaseOf({ taskKey: 'p/x/1' }), null)
  assert.match(world.notes[0].text, /on terminal t1/u)
  assert.deepEqual(world.calls, [])
})
