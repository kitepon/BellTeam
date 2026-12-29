import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cloneSessionName, createCloneManager, FOLD_SETTLE_MS } from '../src/seat-clones/manager.mjs'
import { addWorktree, capture, cleanup, createWorkspace, hasArtifacts } from '../src/seat-clones/workspace.mjs'

const sh = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' })
const temp = async t => {
  const dir = await mkdtemp(join(tmpdir(), 'seat-clones-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}
async function repository(dir) {
  const repo = join(dir, 'repo')
  await mkdir(repo)
  sh(repo, 'init', '-q', '-b', 'main')
  sh(repo, 'config', 'user.name', 't')
  sh(repo, 'config', 'user.email', 't@example.test')
  await writeFile(join(repo, 'a.txt'), 'a\n')
  await writeFile(join(repo, '.gitignore'), 'secret.log\nnode_modules/\n')
  sh(repo, 'add', '.')
  sh(repo, 'commit', '-qm', 'base')
  return repo
}

test('an untouched worktree is artifact free and is removed with its branch', async t => {
  const dir = await temp(t)
  const repo = await repository(dir)
  const cloneDir = join(dir, 'c1')
  await createWorkspace(cloneDir, 'task')
  const made = await addWorktree(cloneDir, repo, 'main')
  await mkdir(join(made.worktreePath, 'node_modules'))
  await writeFile(join(made.worktreePath, 'node_modules', 'x.js'), 'x')
  assert.equal(hasArtifacts(await capture(cloneDir)), false)
  await cleanup(cloneDir)
  assert.equal(existsSync(cloneDir), false)
  assert.equal(sh(repo, 'branch', '--list', made.branch), '')
})

test('dirty, ignored and loose files are captured and an unmerged branch survives cleanup', async t => {
  const dir = await temp(t)
  const repo = await repository(dir)
  const cloneDir = join(dir, 'c2')
  await createWorkspace(cloneDir, 'task')
  const made = await addWorktree(cloneDir, repo, 'main')
  await writeFile(join(made.worktreePath, 'a.txt'), 'changed\n')
  await writeFile(join(made.worktreePath, 'secret.log'), 's')
  await writeFile(join(cloneDir, 'out', 'video.bin'), 'v')
  const manifest = await capture(cloneDir)
  assert.equal(manifest.worktrees[0].dirtyPreserved, true)
  assert.equal(manifest.worktrees[0].commits.length, 1)
  assert.deepEqual(manifest.files.map(file => file.relativePath).sort(), ['out/video.bin', 'repos/repo/secret.log'])
  await cleanup(cloneDir)
  assert.match(sh(repo, 'branch', '--list', made.branch), /clone\/c2-repo/u)
})

test('cleanup ends after the source worktree or the repository is gone, or the list is broken', async t => {
  const dir = await temp(t)
  const repo = await repository(dir)
  const linked = join(dir, 'linked')
  sh(repo, 'worktree', 'add', '-q', '-b', 'side', linked)
  const cloneDir = join(dir, 'c3')
  await createWorkspace(cloneDir, 'task')
  const made = await addWorktree(cloneDir, linked, 'side')
  sh(repo, 'worktree', 'remove', linked)
  await cleanup(cloneDir)
  assert.equal(existsSync(cloneDir), false)
  assert.equal(sh(repo, 'branch', '--list', made.branch), '')

  const gone = join(dir, 'c4')
  await createWorkspace(gone, 'task')
  await addWorktree(gone, repo, 'main')
  await rm(repo, { recursive: true, force: true })
  await cleanup(gone)
  assert.equal(existsSync(gone), false)

  const broken = join(dir, 'c5')
  await createWorkspace(broken, 'task')
  await writeFile(join(broken, '.bellteam-clone', 'worktrees.json'), '{')
  await assert.rejects(capture(broken))
  await cleanup(broken)
  assert.equal(existsSync(broken), false)
})

test('a record pointing outside the clone folder is named and never touched', async t => {
  const dir = await temp(t)
  const repo = await repository(dir)
  const outside = join(dir, 'main-worktree')
  sh(repo, 'worktree', 'add', '-q', '-b', 'mine', outside)
  await writeFile(join(outside, 'a.txt'), 'uncommitted\n')
  const cloneDir = join(dir, 'c6')
  await createWorkspace(cloneDir, 'task')
  await mkdir(join(cloneDir, 'repos'))
  await symlink(outside, join(cloneDir, 'repos', 'link'))
  const paths = [outside, join(cloneDir, 'repos', 'link'), `${cloneDir}/repos/../../main-worktree`]
  await writeFile(join(cloneDir, '.bellteam-clone', 'worktrees.json'), JSON.stringify(paths.map(worktreePath =>
    ({ repoPath: join(repo, '.git'), worktreePath, branch: 'clone/c6-x', baseSha: 'HEAD' }))))
  const head = sh(outside, 'rev-parse', 'HEAD')
  const manifest = await capture(cloneDir)
  assert.deepEqual(manifest.skipped, paths)
  assert.deepEqual(manifest.worktrees, [])
  await cleanup(cloneDir)
  assert.equal(existsSync(cloneDir), false)
  assert.equal(sh(outside, 'rev-parse', 'HEAD'), head)
  assert.equal(await readFile(join(outside, 'a.txt'), 'utf8'), 'uncommitted\n')
})

test('a lost or replaced .git never moves another branch and the folder still goes', async t => {
  const breakers = {
    missing: ({ made }) => rm(join(made.worktreePath, '.git')),
    reinitialised: async ({ made }) => { await rm(join(made.worktreePath, '.git')); sh(made.worktreePath, 'init', '-q') },
    'pointing at the repository': ({ repo, made }) => writeFile(join(made.worktreePath, '.git'), `gitdir: ${join(repo, '.git')}\n`),
    'copy of another worktree': async ({ made, other }) => {
      await rm(made.worktreePath, { recursive: true })
      await cp(other, made.worktreePath, { recursive: true })
    },
    pruned: async ({ repo, made }) => { await rm(join(made.worktreePath, '.git')); sh(repo, 'worktree', 'prune') },
  }
  for (const [name, broke] of Object.entries(breakers)) {
    const dir = await temp(t)
    const repo = await repository(dir)
    const other = join(dir, 'other')
    sh(repo, 'worktree', 'add', '-q', '-b', 'other', other)
    // The clone folder sits inside a project repository, as under <project>/work/.clones.
    const project = join(dir, 'project')
    await mkdir(project)
    sh(project, 'init', '-q')
    sh(project, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base', '--allow-empty')
    const cloneDir = join(project, 'c7')
    await createWorkspace(cloneDir, 'task')
    const made = await addWorktree(cloneDir, repo, 'main')
    const heads = () => [sh(project, 'rev-parse', 'HEAD'), sh(repo, 'rev-parse', 'main'), sh(repo, 'rev-parse', 'other')]
    const before = heads()
    await broke({ repo, made, other })
    await writeFile(join(made.worktreePath, 'new.txt'), 'n')
    const manifest = await capture(cloneDir)
    assert.equal(hasArtifacts(manifest), true, name)
    assert.deepEqual(heads(), before, name)
    await cleanup(cloneDir, { deleteBranches: true })
    assert.equal(existsSync(cloneDir), false, name)
    assert.deepEqual(heads(), before, name)
  }
})

test('commits stay visible after the clone deleted its worktree folder; a locked worktree does not stop cleanup', async t => {
  const dir = await temp(t)
  const repo = await repository(dir)
  const cloneDir = join(dir, 'c8')
  await createWorkspace(cloneDir, 'task')
  const made = await addWorktree(cloneDir, repo, 'main')
  await writeFile(join(made.worktreePath, 'a.txt'), 'work\n')
  sh(made.worktreePath, 'commit', '-qam', 'work')
  const head = sh(made.worktreePath, 'rev-parse', 'HEAD').trim()
  sh(repo, 'worktree', 'lock', made.worktreePath)
  await rm(made.worktreePath, { recursive: true })
  const manifest = await capture(cloneDir)
  assert.deepEqual(manifest.worktrees[0].commits, [head])
  assert.equal(hasArtifacts(manifest), true)
  await cleanup(cloneDir, { deleteBranches: true })
  assert.equal(existsSync(cloneDir), false)
})

async function harness(t) {
  const dir = await temp(t)
  const world = {
    clock: 1_000, tasks: {}, status: { state: 'live', turn: 'working' }, main: { running: true, lastTurnEndAt: 0 },
    stop: 'absent', launches: [], handoffs: [], released: [], sent: [], launchError: null,
  }
  let ids = 0
  const ports = {
    stateFile: join(dir, 'state.json'),
    now: () => world.clock,
    newId: () => String(++ids).padStart(12, '0'),
    members: {
      bot: async id => ({ id, project: dir, harness: 'claude-machine', model: 'm1' }),
      cancelClone: async () => ({ stopConfirmed: true }),
    },
    lattice: { taskStates: async ({ taskKeys }) => ({ states: Object.fromEntries(taskKeys.map(key =>
      [key, world.tasks[key] ?? { status: 'ready', openWait: 'none', holderSession: null }])) }) },
    execution: {
      runClone: async input => { world.launches.push(input); if (world.launchError) throw world.launchError; return { accepted: true } },
      sendClone: async name => { world.sent.push(name) },
      cloneStatus: async () => world.status,
      stopClone: async () => ({ result: world.stop }),
      mainState: async () => world.main,
    },
    conversation: {
      releaseCloneDeliveries: async (botId, cloneId) => { world.released.push(cloneId) },
      deliverFoldHandoff: async (botId, payload) => { world.handoffs.push(payload) },
    },
  }
  const manager = await createCloneManager(ports)
  const dispatch = async (keys, extra = {}) => {
    const readyTasks = keys.map(task => typeof task === 'string' ? { taskKey: task, conflict: 'clear' } : task)
    const result = await manager.dispatch({ botId: 'bot-a', mainRunning: true, nudgePrompt: 'ready tasks', readyTasks, ...extra })
    await manager.settled()
    return result
  }
  // Spawns the next clone (one tick later) and, like lattice around todo start, leases the given tasks to it.
  const offer = async (...keys) => {
    world.clock += 60_000
    const { spawnedCloneId } = await dispatch(keys)
    const sessionName = `bot-a-clone-${spawnedCloneId}`
    for (const taskKey of keys) {
      await manager.bind({ sessionName, taskKey })
      await manager.confirm({ sessionName, taskKey })
    }
    return spawnedCloneId
  }
  const sweep = async () => { await manager.tick(); await manager.settled() }
  return { world, manager, dispatch, offer, sweep, ports, dir }
}
const own = 'bot-a-clone-000000000001'
const first = '000000000001'
const open = (extra = {}) => ({ status: 'in-progress', openWait: 'none', holderSession: own, ...extra })
const done = { status: 'done', openWait: 'none', holderSession: null, evidence: 'ok' }
const idle = { state: 'live', turn: 'idle' }
const turn = (manager, outcome = 'completed') => manager.onCloneTurn({ sessionName: own, turnId: 't1', outcome, answer: 'note' })

test('spawns only while main runs, one unbound clone per tick, and never a second while the first has done nothing', async t => {
  const { world, manager, dispatch } = await harness(t)
  assert.equal((await dispatch(['p/x/1'], { mainRunning: false })).spawnedCloneId, null)
  assert.equal((await dispatch(['p/x/1'], { allowSpawn: false })).spawnedCloneId, null)
  assert.equal((await dispatch(['p/x/1', 'p/x/2'])).spawnedCloneId, first)
  assert.deepEqual(manager.listActive('bot-a')[0].taskKeys, [])
  assert.equal(world.launches[0].bot.model, 'm1')
  assert.match(world.launches[0].addendumPrompt, /From this point on, you are a clone seat\. Do not start a task the main seat is already working on\./u)
  world.clock += 60_000
  assert.equal((await dispatch(['p/x/1'])).spawnedCloneId, null)
  await turn(manager)
  await manager.bind({ sessionName: own, taskKey: 'p/x/1' })
  world.clock += 1
  assert.notEqual((await dispatch(['p/x/1', 'p/x/2'])).spawnedCloneId, null)
  assert.equal((await dispatch(['p/x/1', 'p/x/2'])).spawnedCloneId, null)
})

test('a conflict with a running or leased task is not demand, a ready pair is', async t => {
  const { world, offer, dispatch } = await harness(t)
  world.tasks['p/x/busy'] = open()
  assert.equal((await dispatch([{ taskKey: 'p/x/1', conflict: { conflictsWith: ['p/x/busy'] } }])).spawnedCloneId, null)
  assert.ok((await dispatch([{ taskKey: 'p/x/2', conflict: { conflictsWith: ['p/x/3'] } }, { taskKey: 'p/x/3', conflict: { conflictsWith: ['p/x/2'] } }])).spawnedCloneId)
})

test('bind leases several tasks to one clone and unbind releases only an unconfirmed one', async t => {
  const { world, manager, offer, dispatch } = await harness(t)
  await offer('p/x/1', 'p/x/2')
  assert.deepEqual(manager.resolveSession({ sessionName: own }).taskKeys, ['p/x/1', 'p/x/2'])
  const view = await manager.held({ botId: 'bot-a', readyKeys: ['p/x/1', 'p/x/7'] })
  assert.deepEqual([view.heldTaskKeys, view.leasedTaskKeys, view.openKeys], [['p/x/1'], ['p/x/1', 'p/x/2'], []])
  world.clock += 60_000
  assert.deepEqual((await manager.held({ botId: 'bot-a', readyKeys: ['p/x/1', 'p/x/7'] })).openKeys, ['p/x/7'])
  await manager.bind({ sessionName: own, taskKey: 'p/x/3' })
  await manager.unbind({ sessionName: own, taskKey: 'p/x/3' })
  await manager.unbind({ sessionName: own, taskKey: 'p/x/1' })
  assert.equal(manager.leaseOf({ taskKey: 'p/x/3' }), null)
  assert.equal(manager.leaseOf({ taskKey: 'p/x/1' }).cloneId, first)
  await offer('p/x/4')
  await assert.rejects(manager.bind({ sessionName: 'bot-a-clone-000000000002', taskKey: 'p/x/1' }), { code: 'TASK_LEASED_TO_CLONE' })
  await assert.rejects(manager.bind({ sessionName: 'nobody', taskKey: 'p/x/9' }), { code: 'CLONE_NOT_RUNNING' })
})

test('a lease is taken while a sweep is busy, and that sweep does not judge it from its older read', async t => {
  const { world, manager, offer, ports } = await harness(t)
  await offer('p/x/1')
  world.tasks['p/x/1'] = done
  let release
  const blocked = new Promise(resolve => { release = resolve })
  let entered
  const inStatus = new Promise(resolve => { entered = resolve })
  ports.execution.cloneStatus = async () => { entered(); await blocked; return idle }
  const sweeping = manager.tick()
  await inStatus
  await manager.bind({ sessionName: own, taskKey: 'p/x/2' })
  await manager.confirm({ sessionName: own, taskKey: 'p/x/2' })
  release()
  await sweeping
  assert.equal(manager.listActive('bot-a')[0].state, 'running')
  assert.deepEqual(manager.listActive('bot-a')[0].taskKeys, ['p/x/1', 'p/x/2'])
})

test('a clone folds only when idle with every task ended, then hands over while main is idle', async t => {
  const { world, manager, offer, sweep } = await harness(t)
  await offer('p/x/1', 'p/x/2')
  world.tasks['p/x/1'] = done
  world.tasks['p/x/2'] = open()
  world.status = idle
  await sweep()
  assert.deepEqual(world.sent, [own])
  world.tasks['p/x/2'] = done
  world.status = { state: 'live', turn: 'working' }
  await sweep()
  assert.equal(manager.listActive('bot-a')[0].state, 'running')
  world.status = idle
  await sweep()
  assert.equal(manager.listActive('bot-a')[0].state, 'awaiting_main_adopt')
  await sweep()
  assert.equal(world.handoffs.length, 0)
  world.main = { running: false, lastTurnEndAt: 0 }
  await sweep()
  assert.deepEqual(world.handoffs[0].taskKeys, ['p/x/1', 'p/x/2'])
  assert.equal(manager.leaseOf({ taskKey: 'p/x/1' }), null)
  world.status = { state: 'absent', turn: 'unknown' }
  await sweep()
  assert.deepEqual(manager.listActive('bot-a'), [])
})

test('a clone that took nothing is cleaned without a handoff and holds its tasks back for 1 then 5 minutes', async t => {
  const { world, manager, dispatch, sweep } = await harness(t)
  await dispatch(['p/x/1'])
  await turn(manager, 'failed')
  world.status = idle
  world.main = { running: false, lastTurnEndAt: 0 }
  await sweep()
  assert.deepEqual(manager.listActive('bot-a'), [])
  assert.equal(world.handoffs.length, 0)
  world.clock += 59_000
  assert.equal((await dispatch(['p/x/1'])).spawnedCloneId, null)
  world.clock += 2_000
  const second = (await dispatch(['p/x/1'])).spawnedCloneId
  await manager.onCloneTurn({ sessionName: `bot-a-clone-${second}`, turnId: 't', outcome: 'completed' })
  await sweep()
  world.clock += 4 * 60_000
  assert.equal((await dispatch(['p/x/1'])).spawnedCloneId, null)
  assert.ok((await dispatch(['p/x/1', 'p/x/new'])).spawnedCloneId)
})

test('a binding whose write never landed is dropped after ten minutes', async t => {
  const { world, manager, dispatch, sweep } = await harness(t)
  await dispatch(['p/x/1'])
  await manager.bind({ sessionName: own, taskKey: 'p/x/1' })
  await turn(manager)
  world.status = idle
  await sweep()
  assert.equal(manager.leaseOf({ taskKey: 'p/x/1' }).cloneId, first)
  world.clock += 10 * 60_000
  await sweep()
  assert.equal(manager.leaseOf({ taskKey: 'p/x/1' }), null)
})

test('a handed back task keeps its lease, is reminded after 5 minutes and is released by the ack', async t => {
  const { world, manager, offer, sweep } = await harness(t)
  await offer('p/x/1')
  await turn(manager)
  world.status = idle
  world.main = { running: false, lastTurnEndAt: 0 }
  await sweep()
  await sweep()
  assert.match(world.handoffs[0].message, /Handed back: run todo start on p\/x\/1/u)
  await assert.rejects(manager.foldAck({ botId: 'bot-b', cloneId: first }), { code: 'CLONE_NOT_OWNED' })
  world.clock += 10
  world.main = { running: false, lastTurnEndAt: world.clock }
  await sweep()
  await sweep()
  assert.equal(world.handoffs.length, 1)
  world.clock += 5 * 60_000
  await sweep()
  assert.equal(world.handoffs.length, 2)
  assert.notEqual(world.handoffs[0].handoffId, world.handoffs[1].handoffId)
  assert.equal(manager.leaseOf({ taskKey: 'p/x/1' }).state, 'adopting')
  await manager.foldAck({ botId: 'bot-a', cloneId: first })
  assert.equal(manager.leaseOf({ taskKey: 'p/x/1' }), null)
  assert.deepEqual(await manager.foldAck({ botId: 'bot-a', cloneId: first }), { state: 'folded' })
})

test('the latest global stop or resume wins and the value given at child start replaces the saved one', async t => {
  const { manager, dispatch, ports } = await harness(t)
  await Promise.all([manager.stopAll(), manager.resumeAll(), manager.stopAll()])
  assert.equal((await dispatch(['p/x/1'])).spawnedCloneId, null)
  const restarted = await createCloneManager({ ...ports, paused: false })
  const result = await restarted.dispatch({ botId: 'bot-a', mainRunning: true, readyTasks: [{ taskKey: 'p/x/1', conflict: 'clear' }] })
  await restarted.settled()
  assert.ok(result.spawnedCloneId)
})

test('a turn that starts during the fold returns the clone to running; an unconfirmed stop is forced later', async t => {
  const { world, manager, offer, sweep } = await harness(t)
  await offer('p/x/1')
  world.tasks['p/x/1'] = done
  world.status = idle
  world.stop = 'busy'
  await sweep()
  assert.equal(manager.listActive('bot-a')[0].state, 'running')
  world.stop = 'unknown'
  await sweep()
  assert.equal(manager.listActive('bot-a')[0].state, 'folding_prepare')
  assert.deepEqual((await manager.stopBot('bot-a')).unconfirmedBotIds, ['bot-a'])
  world.clock += FOLD_SETTLE_MS
  world.stop = 'absent'
  await sweep()
  assert.equal(manager.listActive('bot-a')[0].state, 'awaiting_main_adopt')
})

test('a vanished clone resumes in place and a loop without turns is preserved', async t => {
  const { world, manager, offer, sweep } = await harness(t)
  await offer('p/x/1')
  world.tasks['p/x/1'] = open()
  world.status = { state: 'absent', turn: 'unknown' }
  for (let i = 0; i < 5; i++) await sweep()
  assert.equal(manager.listActive('bot-a')[0].state, 'failed_preserved')
  assert.equal(world.launches.length, 4)
  assert.equal(world.launches[1].resume, true)
  assert.equal(world.launches[1].cwd, world.launches[0].cwd)
})

test('own process wait keeps the clone, a task taken by main is dropped, and state survives a restart', async t => {
  const { world, manager, offer, sweep, ports } = await harness(t)
  await offer('p/x/1', 'p/x/2')
  world.status = { state: 'hibernated', turn: 'idle' }
  world.tasks['p/x/1'] = open({ openWait: 'process_wait_own' })
  world.tasks['p/x/2'] = open({ holderSession: 'bot-a' })
  await sweep()
  assert.equal(world.sent.length, 0)
  assert.equal(manager.leaseOf({ taskKey: 'p/x/2' }), null)
  const restarted = await createCloneManager(ports)
  assert.equal(restarted.leaseOf({ taskKey: 'p/x/1' }).state, 'running')
})

test('clones get the lowest free number per Bot, reused after the fold and backfilled for saved clones', async t => {
  const { world, manager, offer, sweep, ports } = await harness(t)
  const numbers = () => manager.listActive('bot-a').map(row => row.cloneNumber)
  const first = await offer('p/x/1')
  await offer('p/x/2')
  assert.deepEqual(numbers(), [1, 2])
  assert.equal(manager.resolveSession({ sessionName: `bot-a-clone-${first}` }).cloneNumber, 1)
  world.status = { state: 'live', turn: 'idle' }
  world.main = { running: false, lastTurnEndAt: 0 }
  world.tasks['p/x/1'] = open({ status: 'done' })
  await sweep()
  await sweep()
  assert.equal(world.handoffs[0].cloneNumber, 1)
  await offer('p/x/3')
  assert.deepEqual(numbers().sort(), [1, 2])

  await manager.settled()
  const saved = JSON.parse(await readFile(ports.stateFile, 'utf8'))
  for (const clone of Object.values(saved.clones)) delete clone.number
  await writeFile(ports.stateFile, JSON.stringify(saved))
  const restarted = await createCloneManager(ports)
  assert.deepEqual(restarted.listActive('bot-a').map(row => row.cloneNumber).sort(), [1, 2])
  assert.equal(Object.values(JSON.parse(await readFile(ports.stateFile, 'utf8')).clones).filter(clone => clone.number).length, 2)
})

test('active counts are published on start, one call at a time, and a rejection is retried at the next save', async t => {
  const { ports, manager, offer } = await harness(t)
  await offer('p/x/1')
  const calls = []
  const restarted = await createCloneManager({ ...ports, observe: { activeCounts: counts => new Promise((resolve, reject) => calls.push({ counts, resolve, reject })) } })
  const turn = () => new Promise(resolve => setImmediate(resolve))
  assert.equal(calls.length, 0)
  restarted.startObserving()
  await turn()
  assert.deepEqual(calls.map(call => call.counts.counts), [{ 'bot-a': 1 }])
  assert.deepEqual(Object.values(calls[0].counts.addressable['bot-a'][0]).length, 2)
  await restarted.removeBot('bot-a')
  await turn()
  assert.equal(calls.length, 1)
  calls[0].resolve()
  await turn()
  assert.deepEqual(calls[1].counts, { counts: {}, addressable: {} })
  calls[1].reject(new Error('old body'))
  await turn()
  assert.equal(calls.length, 2)
  await restarted.removeBot('bot-a')
  await turn()
  assert.deepEqual(calls[2].counts, { counts: {}, addressable: {} })
})

test('clone words and answers are recorded in order, a failed answer is retried, a permanent refusal is dropped', async t => {
  const { world, manager, offer, sweep, ports } = await harness(t)
  const rows = []
  let failure = null
  ports.conversation.recordCloneTurn = async (botId, input) => {
    if (failure) throw Object.assign(new Error(failure), { code: failure })
    rows.push([input.turnId, input.kind, input.text, input.number])
  }
  const id = await offer('p/x/1')
  const sessionName = `bot-a-clone-${id}`
  const say = (turnId, text, seq = 1) => manager.onCloneWords({ sessionName, cloneId: id, turnId, seq, text, at: 'now' })
  const done = (turnId, answer) => manager.onCloneTurn({ sessionName, turnId, outcome: 'completed', answer, at: 'now' })
  say('t1', 'looking')
  const first = done('t1', 'found')
  say('t1', 'late', 2)
  await first
  await manager.settled()
  // The answer that repeats the last words is already the final bubble.
  say('t2', 'same')
  await done('t2', 'same')
  await manager.settled()
  assert.deepEqual(rows.splice(0), [['t1', 'interim', 'looking', 1], ['t1', 'answer', 'found', 1], ['t2', 'interim', 'same', 1]])

  failure = 'CONVERSATION_UNAVAILABLE'
  await done('t3', 'kept')
  await manager.settled()
  failure = null
  await sweep()
  assert.deepEqual(rows.splice(0), [['t3', 'answer', 'kept', 1]])

  failure = 'MESSAGE_INPUT_INVALID'
  await done('t4', 'refused')
  await manager.settled()
  failure = null
  await sweep()
  assert.deepEqual(rows, [])
  assert.equal(world.sent.length, 0)
})

test('launch refusals release the clone or leave it spawning as the table says', async t => {
  const { world, manager, dispatch } = await harness(t)
  world.launchError = Object.assign(new Error('held'), { code: 'CLONE_LAUNCH_HELD_MEMORY', effect: 'not_started' })
  await dispatch(['p/x/1'])
  assert.deepEqual(manager.listActive('bot-a'), [])
  world.launchError = new Error('timeout')
  world.clock += 60_000
  await dispatch(['p/x/1'])
  assert.equal(manager.listActive('bot-a')[0].state, 'spawning')
  await manager.stopBot('bot-a')
  world.launchError = Object.assign(new Error('no'), { code: 'CLONE_UNSUPPORTED', effect: 'not_started', permanent: true })
  world.clock += 60_000
  await dispatch(['p/x/2'])
  world.launchError = null
  world.clock += 30_000
  assert.equal((await dispatch(['p/x/2'])).spawnedCloneId, null)
  world.clock += 30_000
  assert.ok((await dispatch(['p/x/3'])).spawnedCloneId)
  await manager.stopBot('bot-a')
  world.clock += 60_000
  assert.ok((await dispatch(['p/x/2'])).spawnedCloneId)
})

test('stop preserves a clone with work, folds an empty one, bars removal dispatch and prunes on removal', async t => {
  const { world, manager, offer, dispatch, dir } = await harness(t)
  await offer('p/x/1')
  await dispatch(['p/x/9'], { mainRunning: false })
  world.clock += 60_000
  await dispatch(['p/x/2'])
  assert.deepEqual(await manager.stopBot('bot-a', { forRemoval: true }), { unconfirmedBotIds: [], commandsConfirmed: true })
  assert.deepEqual(manager.listActive('bot-a').map(row => row.state), ['failed_preserved'])
  world.clock += 60_000
  assert.equal((await dispatch(['p/x/3'])).spawnedCloneId, null)
  await manager.removeBot('bot-a')
  assert.deepEqual(manager.listActiveClones(), [])
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'state.json'), 'utf8')).clones, {})
})

test('a Bot deleted while the child was down is pruned on the sweep; a failed read changes nothing', async t => {
  const { world, ports, manager } = await harness(t)
  await manager.dispatch({ botId: 'bot-a', mainRunning: true, readyTasks: [{ taskKey: 'p/t1' }] })
  await manager.settled()
  ports.members.bot = async () => { throw new Error('registry down') }
  await manager.tick()
  assert.equal(manager.listActive('bot-a').length, 1)
  ports.members.bot = async () => null
  await manager.tick()
  assert.equal(manager.listActive('bot-a').length, 0)
  assert.equal(world.handoffs.length, 0)
})

test('session names stay inside the Aiterm limit', () => {
  const name = cloneSessionName('b'.repeat(80), 'abcdefabcdef')
  assert.equal(name.length, 64)
  assert.match(name, /^[A-Za-z0-9_-]+-clone-abcdefabcdef$/u)
})
