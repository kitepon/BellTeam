import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { cloneSessionName, createCloneManager, FOLD_SETTLE_MS, IDLE_STANDBY_MS } from '../src/seat-clones/manager.mjs'
import { addWorktree, capture, cleanup, createWorkspace, captureReadOnly, hasArtifacts, integrate, keepsFolder, looseFiles, outDir, reclaim, recycle, retained } from '../src/seat-clones/workspace.mjs'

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

test("the runtime's own hook files are not the clone's work; anything else loose still is", async t => {
  const dir = await temp(t)
  const cloneDir = join(dir, 'work', '.clones', 'h1')
  await createWorkspace(cloneDir, 'task')
  for (const path of ['.claude/settings.json', '.codex/hooks.json', '.cursor/hooks.json', '.grok/hooks/bellteam-ratchet.json', '.agents/hooks.json']) {
    await mkdir(dirname(join(cloneDir, path)), { recursive: true })
    await writeFile(join(cloneDir, path), '{}')
  }
  const manifest = await capture(cloneDir)
  assert.deepEqual(manifest.files, [])
  assert.equal(retained(manifest), false)
  await writeFile(join(cloneDir, '.claude', 'notes.md'), 'n')
  assert.deepEqual((await capture(cloneDir)).files.map(file => file.relativePath), ['.claude/notes.md'])
})

test('a repository folder name that git refuses in a branch still gets its worktree', async t => {
  const dir = await temp(t)
  await repository(dir)
  for (const [index, [folder, name]] of [['demo app', 'demo-app'], ['.a..b: c.lock', 'a.b--c-lock']].entries()) {
    const repo = join(dir, folder)
    await cp(join(dir, 'repo'), repo, { recursive: true })
    const cloneDir = join(dir, 'work', '.clones', `s${index}`)
    await createWorkspace(cloneDir, 'task')
    const made = await addWorktree(cloneDir, repo, 'main')
    assert.equal(made.branch, `clone/s${index}-${name}`)
    assert.equal((await addWorktree(cloneDir, repo, 'main')).branch, `${made.branch}-2`)
    await change(made.worktreePath, 'w\n', 'work')
    assert.equal(retained(await capture(cloneDir)), false)
    assert.notEqual(sh(repo, 'for-each-ref', 'refs/heads/' + made.branch), '')
  }
})

test('an untouched worktree is artifact free and is removed with its branch', async t => {
  const dir = await temp(t)
  const repo = await repository(dir)
  const cloneDir = join(dir, 'work', '.clones', 'c1')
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
  const cloneDir = join(dir, 'work', '.clones', 'c2')
  await createWorkspace(cloneDir, 'task')
  const made = await addWorktree(cloneDir, repo, 'main')
  await writeFile(join(made.worktreePath, 'a.txt'), 'changed\n')
  await writeFile(join(made.worktreePath, 'secret.log'), 's')
  await writeFile(join(cloneDir, 'out', 'video.bin'), 'v')
  const manifest = await capture(cloneDir)
  assert.equal(manifest.worktrees[0].dirtyPreserved, true)
  assert.equal(manifest.worktrees[0].commits.length, 1)
  assert.deepEqual(manifest.files.map(file => file.relativePath).sort(), ['repos/repo/secret.log'])
  await cleanup(cloneDir)
  assert.match(sh(repo, 'branch', '--list', made.branch), /clone\/c2-repo/u)
  // The deliverable stays where it was cited.
  assert.equal(await readFile(join(outDir(cloneDir), 'video.bin'), 'utf8'), 'v')
})

test('cleanup ends after the source worktree or the repository is gone, or the list is broken', async t => {
  const dir = await temp(t)
  const repo = await repository(dir)
  const linked = join(dir, 'linked')
  sh(repo, 'worktree', 'add', '-q', '-b', 'side', linked)
  const cloneDir = join(dir, 'work', '.clones', 'c3')
  await createWorkspace(cloneDir, 'task')
  const made = await addWorktree(cloneDir, linked, 'side')
  sh(repo, 'worktree', 'remove', linked)
  await cleanup(cloneDir)
  assert.equal(existsSync(cloneDir), false)
  assert.equal(sh(repo, 'branch', '--list', made.branch), '')

  const gone = join(dir, 'work', '.clones', 'c4')
  await createWorkspace(gone, 'task')
  await addWorktree(gone, repo, 'main')
  await rm(repo, { recursive: true, force: true })
  await cleanup(gone)
  assert.equal(existsSync(gone), false)

  const broken = join(dir, 'work', '.clones', 'c5')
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
  const cloneDir = join(dir, 'work', '.clones', 'c6')
  await createWorkspace(cloneDir, 'task')
  await mkdir(join(cloneDir, 'repos'))
  await symlink(outside, join(cloneDir, 'repos', 'link'))
  const paths = [outside, join(cloneDir, 'repos', 'link'), `${cloneDir}/repos/../../../../main-worktree`]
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
    const cloneDir = join(project, 'work', '.clones', 'c7')
    await createWorkspace(cloneDir, 'task')
    const made = await addWorktree(cloneDir, repo, 'main')
    const heads = () => [sh(project, 'rev-parse', 'HEAD'), sh(repo, 'rev-parse', 'main'), sh(repo, 'rev-parse', 'other')]
    const before = heads()
    await broke({ repo, made, other })
    await writeFile(join(made.worktreePath, 'new.txt'), 'n')
    const manifest = await capture(cloneDir)
    assert.equal(hasArtifacts(manifest), true, name)
    assert.deepEqual(heads(), before, name)
    await cleanup(cloneDir)
    assert.equal(existsSync(cloneDir), false, name)
    assert.deepEqual(heads(), before, name)
  }
})

test('commits stay visible after the clone deleted its worktree folder; a locked worktree does not stop cleanup', async t => {
  const dir = await temp(t)
  const repo = await repository(dir)
  const cloneDir = join(dir, 'work', '.clones', 'c8')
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
  await cleanup(cloneDir)
  assert.equal(existsSync(cloneDir), false)
})

async function work(t, { commit = true } = {}) {
  const dir = await temp(t)
  const repo = await repository(dir)
  sh(repo, 'checkout', '-q', '-b', 'feature')
  const cloneDir = join(dir, 'work', '.clones', 'c9')
  await createWorkspace(cloneDir, 'task')
  const made = await addWorktree(cloneDir, repo)
  await writeFile(join(made.worktreePath, 'new.txt'), 'n\n')
  if (commit) { sh(made.worktreePath, 'add', '.'); sh(made.worktreePath, 'commit', '-qm', 'work') }
  const run = async (merge = true) => integrate(cloneDir, { manifest: await capture(cloneDir), merge })
  return { dir, repo, cloneDir, made, run }
}
const change = async (path, text, message) => { await writeFile(join(path, 'a.txt'), text); if (message) sh(path, 'commit', '-qam', message) }

test('finished work is merged into the checked-out branch; unverified, uncommitted and main work is left', async t => {
  const merged = await work(t)
  assert.equal(merged.made.target, 'feature')
  assert.equal((await merged.run(false)).worktrees[0].outcome, 'left')
  assert.deepEqual((await merged.run()).worktrees[0].outcome, 'merged')
  assert.equal(await readFile(join(merged.repo, 'new.txt'), 'utf8'), 'n\n')
  assert.equal((await merged.run()).worktrees[0].outcome, 'merged')
  await cleanup(merged.cloneDir)
  assert.equal(existsSync(merged.cloneDir), false)
  assert.equal(sh(merged.repo, 'branch', '--list', merged.made.branch), '')

  const dirty = await work(t, { commit: false })
  assert.equal((await dirty.run()).worktrees[0].outcome, 'left')
  assert.equal(existsSync(join(dirty.repo, 'new.txt')), false)

  const main = await work(t)
  sh(main.repo, 'checkout', '-q', 'main')
  const records = join(main.cloneDir, '.bellteam-clone', 'worktrees.json')
  await writeFile(records, (await readFile(records, 'utf8')).replace('"target":"feature"', '"target":"main"').replace('"target": "feature"', '"target": "main"'))
  assert.equal((await main.run()).worktrees[0].outcome, 'left')
})

test("a repository outside the member's project is merged; one inside another member's project is left and says so", async t => {
  const dir = await temp(t)
  const run = async (place, cloneId) => {
    await mkdir(join(dir, place), { recursive: true })
    const repo = await repository(join(dir, place))
    sh(repo, 'checkout', '-q', '-b', 'feature')
    const cloneDir = join(dir, 'bots', 'bot-a', 'work', '.clones', cloneId)
    await createWorkspace(cloneDir, 'task')
    const made = await addWorktree(cloneDir, repo)
    await change(made.worktreePath, 'w\n', 'work')
    return (await integrate(cloneDir, { manifest: await capture(cloneDir), merge: true })).worktrees[0]
  }
  assert.equal((await run('Developer', 'o1')).outcome, 'merged')
  const other = await run(join('bots', 'bot-b'), 'o2')
  assert.equal(other.outcome, 'left')
  assert.match(other.reason, /another member's project/u)
  assert.equal(sh(join(dir, 'bots', 'bot-b', 'repo'), 'show', 'feature:a.txt'), 'a\n')
})

test('a conflict or an overlap with uncommitted files changes nothing in the tree; a free branch is merged by ref', async t => {
  const conflict = await work(t)
  await change(conflict.made.worktreePath, 'clone\n', 'clone')
  await change(conflict.repo, 'seat\n', 'seat')
  await writeFile(join(conflict.repo, 'mine.txt'), 'uncommitted')
  const before = sh(conflict.repo, 'status', '--porcelain')
  assert.equal((await conflict.run()).worktrees[0].outcome, 'conflict')
  assert.equal(sh(conflict.repo, 'status', '--porcelain'), before)

  const overlap = await work(t)
  await writeFile(join(overlap.repo, 'new.txt'), 'mine\n')
  assert.equal((await overlap.run()).worktrees[0].outcome, 'refused')
  assert.equal(await readFile(join(overlap.repo, 'new.txt'), 'utf8'), 'mine\n')

  const free = await work(t)
  sh(free.repo, 'checkout', '-q', 'main')
  assert.equal((await free.run()).worktrees[0].outcome, 'merged')
  assert.equal(sh(free.repo, 'show', 'feature:new.txt'), 'n\n')
})

test('a branch under rebase is not moved, and an ignored file alone does not retain the folder', async t => {
  const busy = await work(t)
  const head = sh(busy.repo, 'rev-parse', 'feature')
  await change(busy.repo, 'seat\n', 'seat')
  sh(busy.repo, 'checkout', '-q', 'main')
  await mkdir(join(busy.repo, '.git', 'rebase-merge'))
  await writeFile(join(busy.repo, '.git', 'rebase-merge', 'head-name'), 'refs/heads/feature\n')
  assert.equal((await busy.run()).worktrees[0].outcome, 'refused')
  assert.notEqual(sh(busy.repo, 'rev-parse', 'feature'), head)
  await writeFile(join(busy.made.worktreePath, 'secret.log'), 's')
  assert.equal((await busy.run()).retained, false)
  await writeFile(join(busy.cloneDir, 'loose.txt'), 'x')
  assert.equal((await busy.run()).retained, true)
  await cleanup(busy.cloneDir, { retain: true })
  assert.equal(existsSync(busy.made.worktreePath), true)
})

async function harness(t) {
  const dir = await temp(t)
  const world = {
    clock: 1_000, tasks: {}, status: { state: 'live', turn: 'working' }, main: { running: true, lastTurnEndAt: 0 },
    stop: 'absent', launches: [], notes: [], noteError: null, outcome: 'unchanged', merges: [], handoffs: [], released: [], sent: [], launchError: null,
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
      [key, world.tasks[key] ?? { status: 'ready', openWait: 'none', holderSession: null }])) }),
      taskNote: async input => { if (world.noteError) throw world.noteError; world.notes.push(input) },
      // Without world.start this is a lattice that has no start port: the list is offered.
      taskStart: async input => { if (!world.start) throw Object.assign(new Error('LATTICE_INVALID'), { code: 'LATTICE_INVALID' }); return world.start(input) },
      taskRelease: async input => world.release(input) },
    execution: {
      runClone: async input => { world.launches.push(input); if (world.launchError) throw world.launchError; return { accepted: true } },
      sendClone: async name => { world.sent.push(name) },
      cloneStatus: async () => world.status,
      stopClone: async () => ({ result: world.stop }),
    },
    conversation: {
      releaseCloneDeliveries: async (botId, cloneId) => { world.released.push(cloneId) },
    },
  }
  // The real workspace, with the integration outcome chosen by the test (merge behaviour is tested above).
  ports.workspace = { META: '.bellteam-clone', createWorkspace, capture, hasArtifacts, cleanup, captureReadOnly, retained, recycle, reclaim, list: async () => [], looseFiles, keepsFolder, remove: path => rm(path, { recursive: true, force: true }),
    integrate: async (cloneDir, { manifest, merge } = {}) => {
      if (!existsSync(cloneDir)) return { gone: true, worktrees: [], retained: false }
      if (!manifest) return null
      world.merges.push(merge)
      return { worktrees: [{ branch: 'clone/x', target: 'feature', head: 'abc', on: 'clone/x', outcome: world.outcome }], retained: false }
    } }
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
      world.tasks[taskKey] ??= { status: 'in-progress', openWait: 'none', holderSession: sessionName }
      await manager.bind({ sessionName, taskKey })
      await manager.confirm({ sessionName, taskKey, verified: true })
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

test('spawns only while main runs, and never a second clone while the first has not started a task', async t => {
  const { world, manager, dispatch } = await harness(t)
  assert.equal((await dispatch(['p/x/1'], { mainRunning: false })).spawnedCloneId, null)
  assert.equal((await dispatch(['p/x/1'], { allowSpawn: false })).spawnedCloneId, null)
  assert.equal((await dispatch(['p/x/1', 'p/x/2'])).spawnedCloneId, first)
  assert.deepEqual(manager.listActive('bot-a')[0].taskKeys, [])
  assert.equal(world.launches[0].bot.model, 'm1')
  assert.match(world.launches[0].addendumPrompt, /From this point on, you are a clone seat\. Do not start a task the main seat is already working on\./u)
  const next = async () => (await dispatch(['p/x/2'])).spawnedCloneId
  const openKeys = async () => (await manager.held({ botId: 'bot-a', readyKeys: ['p/x/2'] })).openKeys
  // No age opens it, and neither does a finished turn without a task.
  world.clock += 3_600_000
  assert.equal(await next(), null)
  await turn(manager)
  assert.deepEqual(await openKeys(), [])
  assert.equal(await next(), null)
  // An unconfirmed binding of a ready task is not a start.
  await manager.bind({ sessionName: own, taskKey: 'p/x/1' })
  assert.equal(await next(), null)
  // The first sweep after the start gives the second clone, and that one holds the third back.
  await manager.confirm({ sessionName: own, taskKey: 'p/x/1' })
  world.tasks['p/x/1'] = open()
  assert.notEqual(await next(), null)
  assert.equal((await dispatch(['p/x/3'])).spawnedCloneId, null)
})

test('a clone whose keys all ended blocks; its own process wait or an unreadable task keeps it started', async t => {
  const { world, offer, dispatch } = await harness(t)
  await offer('p/x/1')
  const next = async () => (await dispatch(['p/x/2'])).spawnedCloneId
  const handedBack = { status: 'ready', openWait: 'none', holderSession: null }
  for (const ended of [done, handedBack, { status: 'pending', openWait: 'other_wait', holderSession: null }]) {
    world.tasks['p/x/1'] = ended
    assert.equal(await next(), null)
  }
  // The last answer was "ended", and an unreadable task keeps it.
  world.tasks['p/x/1'] = 'unknown'
  assert.equal(await next(), null)
  world.tasks['p/x/1'] = open()
  assert.equal((await dispatch(['p/x/9'], { allowSpawn: false })).spawnedCloneId, null)
  world.tasks['p/x/1'] = { status: 'pending', openWait: 'process_wait_own', holderSession: null }
  assert.notEqual(await next(), null)
})

test('a confirmed task that cannot be read does not block', async t => {
  const { world, offer, dispatch } = await harness(t)
  await offer('p/x/1')
  world.tasks['p/x/1'] = 'unknown'
  assert.notEqual((await dispatch(['p/x/2'])).spawnedCloneId, null)
})

test('held reads no chart', async t => {
  const { manager, offer, ports } = await harness(t)
  await offer('p/x/1')
  ports.lattice.taskStates = async () => { throw new Error('no chart read in held') }
  assert.deepEqual((await manager.held({ botId: 'bot-a', readyKeys: ['p/x/2'] })).openKeys, ['p/x/2'])
})

test('a conflict with a running or leased task is not demand, a ready pair is', async t => {
  const { world, offer, dispatch } = await harness(t)
  world.tasks['p/x/busy'] = open()
  assert.equal((await dispatch([{ taskKey: 'p/x/1', conflict: { conflictsWith: ['p/x/busy'] } }])).spawnedCloneId, null)
  assert.ok((await dispatch([{ taskKey: 'p/x/2', conflict: { conflictsWith: ['p/x/3'] } }, { taskKey: 'p/x/3', conflict: { conflictsWith: ['p/x/2'] } }])).spawnedCloneId)
})

test('a drawing task is never offered to a clone', async t => {
  const { manager } = await harness(t)
  const view = await manager.held({ botId: 'bot-a', readyKeys: ['p/x/draw', 'p/x/1'], drawingKeys: ['p/x/draw'] })
  assert.deepEqual(view.openKeys, ['p/x/1'])
})

test('bind leases several tasks to one clone and unbind releases only an unconfirmed one', async t => {
  const { world, manager, offer, dispatch } = await harness(t)
  await offer('p/x/1', 'p/x/2')
  assert.deepEqual(manager.resolveSession({ sessionName: own }).taskKeys, ['p/x/1', 'p/x/2'])
  const view = await manager.held({ botId: 'bot-a', readyKeys: ['p/x/1', 'p/x/7'] })
  assert.deepEqual([view.heldTaskKeys, view.leasedTaskKeys, view.openKeys], [['p/x/1'], ['p/x/1', 'p/x/2'], ['p/x/7']])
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

test('a clone folds only when idle with every task ended, merges and records itself without any message to main', async t => {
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
  world.outcome = 'merged'
  await sweep()
  assert.deepEqual(world.merges, [true])
  assert.deepEqual(world.notes.map(note => note.taskKey), ['p/x/1', 'p/x/2'])
  assert.match(world.notes[0].text, /Merged clone\/x abc into feature\./u)
  assert.equal(manager.leaseOf({ taskKey: 'p/x/1' }), null)
  assert.equal(manager.listActive('bot-a')[0].state, 'standby')
  world.status = { state: 'absent', turn: 'unknown' }
  await sweep()
  await sweep()
  assert.equal(manager.listActiveClones().length, 0)
})

test('retired or unverified work is never merged', async t => {
  const { world, manager, offer, dispatch, sweep } = await harness(t)
  await offer('p/x/1')
  world.tasks['p/x/1'] = { ...done, status: 'retired' }
  world.status = idle
  await sweep()
  // The finished clone leaves its standby first, or it would be the one reused.
  world.clock += IDLE_STANDBY_MS
  await sweep()
  world.status = { state: 'live', turn: 'working' }
  world.clock += 60_000
  const second = (await dispatch(['p/x/2'])).spawnedCloneId
  const sessionName = `bot-a-clone-${second}`
  await manager.bind({ sessionName, taskKey: 'p/x/2' })
  await manager.confirm({ sessionName, taskKey: 'p/x/2' })
  world.tasks['p/x/2'] = done
  world.status = idle
  await sweep()
  assert.deepEqual(world.merges, [false, false])
})

test('a conflict is kept lease-free, noted once, retried and closed without an acknowledgement', async t => {
  const { world, manager, offer, sweep } = await harness(t)
  await offer('p/x/1', 'p/x/2')
  world.tasks['p/x/1'] = world.tasks['p/x/2'] = done
  world.status = idle
  world.outcome = 'conflict'
  world.noteError = Object.assign(new Error('down'), { code: 'LATTICE_UNAVAILABLE' })
  await sweep()
  assert.deepEqual(manager.listActive('bot-a').map(row => [row.state, row.reason, row.branch, row.target]), [['kept', 'conflict', 'clone/x', 'feature']])
  assert.equal(manager.leaseOf({ taskKey: 'p/x/1' }), null)
  world.noteError = null
  await sweep()
  await sweep()
  assert.equal(world.notes.length, 2)
  assert.match(world.notes[0].text, /KEPT, not merged: conflict/u)
  world.outcome = 'merged'
  world.clock += 5 * 60_000
  await sweep()
  assert.deepEqual(manager.listActive('bot-a'), [])
})

test('a refused merge waits, then is kept after an hour and closes when the folder is removed', async t => {
  const { world, manager, offer, sweep, dir } = await harness(t)
  await offer('p/x/1')
  world.tasks['p/x/1'] = done
  world.status = idle
  world.outcome = 'refused'
  await sweep()
  assert.equal(manager.listActive('bot-a')[0].state, 'integrating')
  world.clock += 60 * 60_000
  await sweep()
  assert.equal(manager.listActive('bot-a')[0].reason, 'refused')
  await rm(join(dir, 'work', '.clones', first), { recursive: true })
  await sweep()
  assert.deepEqual(manager.listActive('bot-a'), [])
})

test('clones saved by v4 while waiting on main are folded again and never merged', async t => {
  const { world, manager, offer, ports } = await harness(t)
  await offer('p/x/1')
  await manager.settled()
  const saved = JSON.parse(await readFile(ports.stateFile, 'utf8'))
  saved.clones[first].state = 'adopting'
  await writeFile(ports.stateFile, JSON.stringify(saved))
  const restarted = await createCloneManager(ports)
  await restarted.tick()
  assert.deepEqual(world.merges, [false])
  assert.deepEqual(restarted.listActive('bot-a'), [])
  assert.equal(world.notes.length, 1)
})

test('a clone that took nothing is cleaned without a note and holds its tasks back for 1 then 5 minutes', async t => {
  const { world, manager, dispatch, sweep } = await harness(t)
  await dispatch(['p/x/1'])
  await turn(manager, 'failed')
  world.status = idle
  world.main = { running: false, lastTurnEndAt: 0 }
  await sweep()
  assert.deepEqual(manager.listActive('bot-a'), [])
  assert.equal(world.notes.length, 0)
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

test('a handed back task is noted, released and held back before another clone takes it', async t => {
  const { world, manager, offer, dispatch, sweep } = await harness(t)
  await offer('p/x/1')
  world.tasks['p/x/1'] = { status: 'ready', openWait: 'none', holderSession: null }
  await turn(manager)
  world.status = idle
  await sweep()
  assert.match(world.notes[0].text, /handed_back/u)
  assert.equal(manager.leaseOf({ taskKey: 'p/x/1' }), null)
  world.clock += 56_000
  assert.equal((await dispatch(['p/x/1'])).spawnedCloneId, null)
  world.clock += 5_000
  assert.ok((await dispatch(['p/x/1'])).spawnedCloneId)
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
  const { world, manager, offer, sweep, ports } = await harness(t)
  // Settling cannot read the workspace, so the normal fold runs.
  ports.workspace.captureReadOnly = async () => { throw new Error('unreadable') }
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
  assert.deepEqual(manager.listActive('bot-a'), [])
})

test('a vanished clone resumes in place and a loop without turns is folded', async t => {
  const { world, manager, offer, sweep } = await harness(t)
  await offer('p/x/1')
  world.tasks['p/x/1'] = open()
  world.status = { state: 'absent', turn: 'unknown' }
  for (let i = 0; i < 5; i++) await sweep()
  assert.deepEqual(manager.listActive('bot-a'), [])
  assert.match(world.notes[0].text, /crash_loop/u)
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
  world.tasks['p/x/1'] = open({ status: 'done' })
  world.tasks['p/x/2'] = open({ holderSession: 'bot-a-clone-000000000002' })
  await sweep()
  assert.match(world.notes[0].text, /^Clone 1 /u)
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

test('stop folds every clone, bars removal dispatch and prunes on removal', async t => {
  const { world, manager, offer, dispatch, dir } = await harness(t)
  await offer('p/x/1')
  await dispatch(['p/x/9'], { mainRunning: false })
  world.clock += 60_000
  await dispatch(['p/x/2'])
  assert.deepEqual(await manager.stopBot('bot-a', { forRemoval: true }), { unconfirmedBotIds: [], commandsConfirmed: true })
  assert.deepEqual(manager.listActive('bot-a').map(row => row.state), ['folding_prepare', 'folding_prepare'])
  assert.equal(world.notes.length, 0)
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
})

test('end to end with the real workspace: a finished clone is merged, noted and removed, with no message to main', async t => {
  const { world, ports, dir } = await harness(t)
  const repo = await repository(dir)
  sh(repo, 'checkout', '-q', '-b', 'feature')
  delete ports.workspace
  const manager = await createCloneManager({ ...ports, stateFile: join(dir, 'e2e.json') })
  const sweep = async () => { await manager.tick(); await manager.settled() }
  const { spawnedCloneId: id } = await manager.dispatch({ botId: 'bot-a', mainRunning: true, readyTasks: [{ taskKey: 'p/x/1', conflict: 'clear' }] })
  await manager.settled()
  const sessionName = `bot-a-clone-${id}`
  await manager.bind({ sessionName, taskKey: 'p/x/1' })
  await manager.confirm({ sessionName, taskKey: 'p/x/1', verified: true })
  const cloneDir = join(dir, 'work', '.clones', id)
  const made = await addWorktree(cloneDir, repo)
  await writeFile(join(made.worktreePath, 'new.txt'), 'n\n')
  sh(made.worktreePath, 'add', '.')
  sh(made.worktreePath, 'commit', '-qm', 'work')
  await writeFile(join(cloneDir, 'out', 'report.md'), 'r')
  world.tasks['p/x/1'] = done
  world.status = idle
  await sweep()
  // Integrated at once; the seat and its folder stay, the worktree and merged branch are gone.
  assert.equal(await readFile(join(repo, 'new.txt'), 'utf8'), 'n\n')
  assert.equal(existsSync(made.worktreePath), false)
  assert.equal(sh(repo, 'branch', '--list', made.branch), '')
  assert.equal(existsSync(join(cloneDir, '.bellteam-clone', 'CLONE_TASK.md')), true)
  const task = await readFile(join(cloneDir, '.bellteam-clone', 'CLONE_TASK.md'), 'utf8')
  assert.match(task, /docs\/, memory and settings directly/u)
  assert.doesNotMatch(task, /may not make|Do not edit docs/u)
  world.status = { state: 'absent', turn: 'unknown' }
  await sweep()
  await sweep()
  assert.equal(await readFile(join(repo, 'new.txt'), 'utf8'), 'n\n')
  assert.equal(await readFile(join(dir, 'work', 'clone-out', id, 'report.md'), 'utf8'), 'r')
  assert.equal(existsSync(cloneDir), false)
  assert.match(world.notes[0].text, /Merged clone\/.+ into feature\./u)
  assert.deepEqual(manager.listActiveClones(), [])
})

// The manager's standby timer, fired by the test instead of by time.
function timers(ports) {
  const armed = new Map()
  let ids = 0
  ports.setTimer = (run, delay) => { armed.set(++ids, { run, delay }); return ids }
  ports.clearTimer = id => armed.delete(id)
  return armed
}
async function finishedClone(t, prepare = () => {}) {
  const made = await harness(t)
  const armed = timers(made.ports)
  prepare(made)
  const manager = await createCloneManager(made.ports)
  made.world.clock += 60_000
  await manager.dispatch({ botId: 'bot-a', mainRunning: true, readyTasks: [{ taskKey: 'p/x/1', conflict: 'clear' }] })
  await manager.settled()
  await manager.bind({ sessionName: own, taskKey: 'p/x/1' })
  await manager.confirm({ sessionName: own, taskKey: 'p/x/1', verified: true })
  made.world.tasks['p/x/1'] = done
  made.world.status = idle
  const state = () => manager.listActive('bot-a')[0]?.state
  const finish = async (turnId = 't1') => { await manager.onCloneTurn({ sessionName: own, turnId, outcome: 'completed', answer: '' }); await manager.settled() }
  const offer = async key => {
    const result = await manager.dispatch({ botId: 'bot-a', mainRunning: true, nudgePrompt: 'NUDGE', readyTasks: [{ taskKey: key, conflict: 'clear' }] })
    await manager.settled()
    return result
  }
  return { ...made, manager, armed, state, finish, offer }
}

test('the turn end integrates at once; the standby clone is reused, never doubled, and torn down after 90 s', async t => {
  const { world, manager, armed, state, finish, offer } = await finishedClone(t)
  await finish()
  assert.equal(state(), 'standby')
  assert.equal(world.notes.length, 1)
  assert.match(world.notes[0].text, /integrated: ended/u)
  assert.deepEqual(manager.resolveTarget('bot-a', first), { route: 'clone', sessionName: own })
  assert.deepEqual([...armed.values()].map(timer => timer.delay), [IDLE_STANDBY_MS])
  const open = async () => (await manager.held({ botId: 'bot-a', readyKeys: ['p/x/2'] })).openKeys
  assert.deepEqual(await open(), ['p/x/2'])
  // A standby clone whose turn works is not reused, and no clone is created beside it.
  world.status = { state: 'live', turn: 'working' }
  assert.equal((await offer('p/x/2')).spawnedCloneId, null)
  assert.equal(state(), 'standby')
  world.status = idle
  assert.equal((await offer('p/x/2')).spawnedCloneId, first)
  // The reused clone has not started yet.
  assert.deepEqual(await open(), [])
  assert.equal(state(), 'running')
  assert.equal(armed.size, 0)
  assert.equal(world.launches.length, 1)
  assert.deepEqual(world.sent, [own])
  await manager.bind({ sessionName: own, taskKey: 'p/x/2' })
  world.tasks['p/x/2'] = done
  await finish('t2')
  assert.equal(state(), 'standby')
  // An Owner message answered in standby restarts the clock.
  world.clock += 50_000
  await finish('t3')
  const fire = async () => { for (const [id, timer] of armed) { armed.delete(id); timer.run() } await manager.settled() }
  world.clock += 60_000
  await fire()
  assert.equal(state(), 'standby')
  await finish('t4')
  world.clock += IDLE_STANDBY_MS
  await fire()
  assert.equal(state(), undefined)
})

test('settling never commits on a live seat: dirty, raced or refused work goes back or folds', async t => {
  let inspected
  const raced = await finishedClone(t, ({ ports }) => {
    ports.workspace.captureReadOnly = async () => { inspected?.(); return { worktrees: [], repositories: [], files: [], skipped: [] } }
  })
  // A turn that starts and ends during the read is seen although settling holds the lock.
  inspected = () => { inspected = null; void raced.manager.onCloneTurn({ sessionName: own, turnId: 'raced', outcome: 'completed', answer: '' }) }
  raced.world.tasks['p/x/1'] = done
  await raced.manager.tick()
  await raced.manager.settled()
  // Back to running, then settled again by the raced turn itself.
  assert.equal(raced.state(), 'standby')
  assert.equal(raced.world.notes.length, 1)

  const dirty = await finishedClone(t, ({ ports }) => {
    ports.workspace.captureReadOnly = async () => ({ worktrees: [{ dirty: true, commits: [] }], repositories: [], files: [], skipped: [] })
  })
  await dirty.finish()
  assert.notEqual(dirty.state(), 'standby')

  const unrecyclable = await finishedClone(t, ({ ports }) => { ports.workspace.recycle = async () => { throw new Error('old body') } })
  await unrecyclable.finish()
  assert.equal(unrecyclable.state(), undefined)
  assert.match(unrecyclable.world.notes.at(-1).text, /folded/u)
})

test('a stop tears a standby clone down and a refused reuse send returns it to standby', async t => {
  const refused = await finishedClone(t, ({ ports }) => {
    ports.execution.sendClone = async () => { throw Object.assign(new Error('wait'), { code: 'BOT_RATE_LIMIT_WAIT' }) }
  })
  await refused.finish()
  assert.equal((await refused.offer('p/x/2')).spawnedCloneId, first)
  assert.equal(refused.state(), 'standby')
  await refused.manager.stopAll()
  assert.equal(refused.state(), undefined)
})

test('a late confirm keeps the clone working, and a turn during a reuse send is settled after it', async t => {
  let during
  const late = await finishedClone(t, ({ ports }) => {
    ports.workspace.captureReadOnly = async () => { await during?.(); during = null; return { worktrees: [], repositories: [], files: [], skipped: [] } }
    ports.execution.sendClone = async () => { void late.manager.onCloneTurn({ sessionName: own, turnId: 'in-flight', outcome: 'failed', answer: null }) }
  })
  during = () => late.manager.confirm({ sessionName: own, taskKey: 'p/x/9' })
  await late.finish()
  assert.equal(late.state(), 'running')
  assert.deepEqual(late.manager.listActive('bot-a')[0].taskKeys, ['p/x/9'])
  late.world.tasks['p/x/9'] = done
  await late.finish('t2')
  assert.equal(late.state(), 'standby')
  await late.offer('p/x/2')
  // The clone took nothing in that turn: the next sweep folds it, as a new clone would.
  await late.manager.tick()
  await late.manager.settled()
  assert.equal(late.state(), undefined)
})

test('a gemini-web record is not work, a branch merged outside HEAD is removed, and a safety commit stays one', async t => {
  const dir = await temp(t)
  const repo = await repository(dir)
  const linked = join(dir, 'linked')
  sh(repo, 'worktree', 'add', '-q', '-b', 'side', linked)
  const cloneDir = join(dir, 'work', '.clones', 'd1')
  await createWorkspace(cloneDir, 'task')
  await mkdir(join(cloneDir, '.gemini-web'))
  await writeFile(join(cloneDir, '.gemini-web', 'session.json'), '{}')
  const made = await addWorktree(cloneDir, linked, 'side')
  await change(made.worktreePath, 'w\n', 'work')
  const manifest = await captureReadOnly(cloneDir)
  assert.equal(retained(manifest), false)
  assert.equal((await integrate(cloneDir, { manifest, merge: true })).worktrees[0].outcome, 'merged')
  await recycle(cloneDir, { manifest })
  assert.equal(sh(repo, 'branch', '--list', made.branch), '')
  assert.equal(existsSync(join(cloneDir, '.gemini-web', 'session.json')), true)

  const again = await addWorktree(cloneDir, linked, 'side')
  await writeFile(join(again.worktreePath, 'a.txt'), 'half done\n')
  assert.equal((await capture(cloneDir)).worktrees[0].dirtyPreserved, true)
  // The restart case: captured again, now clean.
  assert.equal((await capture(cloneDir)).worktrees[0].dirtyPreserved, true)
})

test('recycle removes nothing when any worktree changed, and a reused clone takes a new branch name', async t => {
  const dir = await temp(t)
  const repo = await repository(dir)
  const cloneDir = join(dir, 'work', '.clones', 'c9')
  await createWorkspace(cloneDir, 'task')
  const clean = await addWorktree(cloneDir, repo, 'main')
  const changed = await addWorktree(cloneDir, repo, 'main')
  await change(clean.worktreePath, 'work\n', 'work')
  await writeFile(join(changed.worktreePath, 'a.txt'), 'dirty\n')
  const manifest = await captureReadOnly(cloneDir)
  assert.deepEqual(manifest.worktrees.map(record => record.dirty ?? false), [false, true])
  assert.equal(sh(repo, 'log', '--oneline', changed.branch).trim().split('\n').length, 1)
  assert.equal(sh(repo, 'for-each-ref', 'refs/clone-kept'), '')
  await assert.rejects(recycle(cloneDir, { manifest }), { code: 'CLONE_RECYCLE_UNSAFE' })
  assert.equal(existsSync(clean.worktreePath), true)
  sh(changed.worktreePath, 'checkout', '-q', 'a.txt')
  await recycle(cloneDir, { manifest: await captureReadOnly(cloneDir) })
  assert.equal(existsSync(clean.worktreePath), false)
  assert.equal(existsSync(cloneDir), true)
  // The unmerged branch survives and its name is not taken again.
  assert.match(sh(repo, 'branch', '--list', clean.branch), /clone\/c9-repo/u)
  assert.equal((await addWorktree(cloneDir, repo, 'main')).branch, 'clone/c9-repo-2')
})

test('with two standby clones one is reused and none is created', async t => {
  const { world, manager, offer, dispatch, sweep } = await harness(t)
  const ids = [await offer('p/x/1'), await offer('p/x/2')]
  world.tasks['p/x/1'] = done
  world.tasks['p/x/2'] = done
  world.status = idle
  await sweep()
  assert.deepEqual(manager.listActive('bot-a').map(row => row.state), ['standby', 'standby'])
  assert.ok(ids.includes((await dispatch(['p/x/3'])).spawnedCloneId))
  assert.equal(manager.listActive('bot-a').length, 2)
})

test('session names stay inside the Aiterm limit', () => {
  const name = cloneSessionName('b'.repeat(80), 'abcdefabcdef')
  assert.equal(name.length, 64)
  assert.match(name, /^[A-Za-z0-9_-]+-clone-abcdefabcdef$/u)
})

// The versions before clone.machine.json saved clone.state and idleSince only: each saved clone goes on from there.
test('a state.json written without the machine continues every saved clone, standby with its remaining time', async t => {
  const made = await harness(t)
  const { ports, world } = made
  const armed = timers(ports)
  world.clock = 100_000
  const states = ['spawning', 'running', 'resuming', 'settling', 'standby', 'folding_prepare', 'integrating', 'kept', 'folded', 'cleaned']
  const id = state => String(states.indexOf(state) + 1).padStart(12, '0')
  const clones = Object.fromEntries(states.map((state, index) => [id(state), {
    cloneId: id(state), number: index + 1, botId: 'bot-a', sessionName: `bot-a-clone-${id(state)}`,
    cloneDir: join(dirname(ports.stateFile), 'work', '.clones', id(state)), bot: { id: 'bot-a', project: dirname(ports.stateFile), harness: 'claude-machine' },
    keys: ['spawning', 'running', 'resuming', 'settling'].includes(state) ? { [`p/x/${state}`]: { confirmed: true, verified: true, boundAt: 1 } } : {},
    dropped: [], offered: [], noted: [], prompt: '', state, startedAt: index, turnIds: [], turns: 1, turnsSinceLaunch: 1, zeroTurnLaunches: 0, reminders: 0, everStarted: true,
    foldAt: 1, closedAt: world.clock, retryAt: Number.MAX_SAFE_INTEGER, retries: 0, reason: 'ended', keptReason: 'conflict', manifest: { worktrees: [], files: [] },
    ...(state === 'standby' ? { idleSince: world.clock - 30_000 } : {}),
  }]))
  for (const state of states) world.tasks[`p/x/${state}`] = { status: 'in-progress', openWait: 'process_wait_own', holderSession: `bot-a-clone-${id(state)}` }
  await writeFile(ports.stateFile, JSON.stringify({ clones, spawns: {}, stopped: false }))
  for (const state of ['folding_prepare', 'integrating', 'kept', 'folded']) await createWorkspace(clones[id(state)].cloneDir, 'task')
  const manager = await createCloneManager(ports)
  assert.deepEqual([...armed.values()].map(timer => timer.delay), [IDLE_STANDBY_MS - 30_000])
  const saved = async () => Object.fromEntries(Object.values(JSON.parse(await readFile(ports.stateFile, 'utf8')).clones).map(clone => [clone.cloneId, clone.state]))
  ports.execution.cloneStatus = async ({ sessionName }) => ['folding_prepare', 'integrating', 'kept', 'folded', 'cleaned'].some(state => sessionName.endsWith(id(state)))
    ? { state: 'absent' } : { state: 'live', turn: 'working' }
  await manager.tick()
  await manager.settled()
  const after = await saved()
  assert.deepEqual(Object.fromEntries(states.map(state => [state, after[id(state)]])), {
    spawning: 'running', running: 'running', resuming: 'running', settling: 'running', standby: 'standby',
    folding_prepare: 'folded', integrating: 'folded', kept: 'kept', folded: 'cleaned', cleaned: 'cleaned',
  })
  // The remaining 60 s run out: the timer of the saved clone tears it down.
  world.clock += IDLE_STANDBY_MS - 30_000
  ports.execution.cloneStatus = async () => ({ state: 'live', turn: 'idle' })
  const [timer] = armed.values()
  timer.run()
  await manager.settled()
  assert.notEqual((await saved())[id('standby')], 'standby')
})

test('a restart keeps an unconfirmed key that is half over and drops it when its ten minutes are up', async t => {
  const made = await harness(t)
  const { ports, world } = made
  world.clock = 1_000_000
  const id = '000000000001', sessionName = `bot-a-clone-${id}`
  const clone = {
    cloneId: id, number: 1, botId: 'bot-a', sessionName, cloneDir: join(dirname(ports.stateFile), 'work', '.clones', id),
    bot: { id: 'bot-a', project: dirname(ports.stateFile), harness: 'claude-machine' },
    keys: { 'p/x/open': { confirmed: true, boundAt: 1 }, 'p/x/half': { confirmed: false, boundAt: world.clock - 5 * 60_000 } },
    dropped: [], offered: [], noted: [], prompt: '', state: 'running', startedAt: 1, turnIds: [], turns: 1, turnsSinceLaunch: 1, zeroTurnLaunches: 0, reminders: 0, everStarted: true,
  }
  world.tasks['p/x/open'] = { status: 'in-progress', openWait: 'process_wait_own', holderSession: sessionName }
  world.tasks['p/x/half'] = { status: 'ready', openWait: 'none', holderSession: null }
  await writeFile(ports.stateFile, JSON.stringify({ clones: { [id]: clone }, spawns: {}, stopped: false }))
  ports.execution.cloneStatus = async () => ({ state: 'live', turn: 'idle' })
  const manager = await createCloneManager(ports)
  const keys = async () => { await manager.tick(); await manager.settled(); return manager.resolveSession({ sessionName }).taskKeys }
  assert.deepEqual(await keys(), ['p/x/open', 'p/x/half'])
  world.clock += 5 * 60_000
  assert.deepEqual(await keys(), ['p/x/open'])
})

// README 5.2: the task is started for the clone before the clone exists.
const reserving = async t => {
  const h = await harness(t)
  const calls = { start: [], release: [] }
  h.world.start = ({ taskKey, sessionName }) => {
    calls.start.push(taskKey)
    h.world.tasks[taskKey] = { status: 'in-progress', openWait: 'none', holderSession: sessionName }
    return { started: true }
  }
  h.world.release = ({ taskKey }) => { calls.release.push(taskKey); delete h.world.tasks[taskKey]; return { released: true } }
  const notStarted = () => Object.assign(new Error('CLONE_LAUNCH_FAILED'), { code: 'CLONE_LAUNCH_FAILED', effect: 'not_started' })
  return { ...h, calls, notStarted }
}

test('a clone is launched only after its one task is started for it; a refused start tries the next', async t => {
  const { world, manager, dispatch, calls } = await reserving(t)
  const accept = world.start
  world.start = input => input.taskKey === 'p/x/1' ? (calls.start.push(input.taskKey), { refused: 'FUNCTION_SPLIT_HELD' }) : accept(input)
  assert.equal((await dispatch(['p/x/1', 'p/x/2'])).spawnedCloneId, first)
  assert.deepEqual(calls.start, ['p/x/1', 'p/x/2'])
  assert.deepEqual(manager.listActive('bot-a')[0].taskKeys, ['p/x/2'])
  assert.match(world.launches[0].addendumPrompt, /Your task is p\/x\/2\. It is already started/u)
  assert.doesNotMatch(world.launches[0].addendumPrompt, /ready tasks\n/u)
})

test('a busy chart is not asked again for its other candidates', async t => {
  const { world, dispatch, calls } = await reserving(t)
  const accept = world.start
  world.start = input => input.taskKey === 'p/x/1' ? (calls.start.push(input.taskKey), { refused: 'LATTICE_UNAVAILABLE' }) : accept(input)
  await dispatch(['p/x/1', 'p/x/2', 'q/x/1'])
  assert.deepEqual(calls.start, ['p/x/1', 'q/x/1'])
})

test('when every start is refused nothing is launched and no record stays', async t => {
  const { world, manager, dispatch } = await reserving(t)
  world.start = () => ({ refused: 'TASK_NOT_READY' })
  assert.equal((await dispatch(['p/x/1'])).spawnedCloneId, null)
  assert.equal(world.launches.length, 0)
  assert.deepEqual(manager.listActive('bot-a'), [])
})

test('a launch that certainly never started gives the task back and backs it off 1 then 5 minutes', async t => {
  const { world, manager, dispatch, calls, notStarted } = await reserving(t)
  world.launchError = notStarted()
  await dispatch(['p/x/1'])
  assert.deepEqual(calls.release, ['p/x/1'])
  assert.deepEqual(manager.listActive('bot-a'), [])
  assert.equal((await dispatch(['p/x/1'])).spawnedCloneId, null)
  world.clock += 60_000
  assert.notEqual((await dispatch(['p/x/1'])).spawnedCloneId, null)
  assert.equal(calls.release.length, 2)
  world.clock += 4 * 60_000
  await manager.held({ botId: 'bot-a', readyKeys: ['p/x/1'] })
  assert.equal((await dispatch(['p/x/1'])).spawnedCloneId, null)
})

test('an open release keeps the lease and is retried until lattice answers', async t => {
  const { world, manager, dispatch, sweep, notStarted } = await reserving(t)
  world.launchError = notStarted()
  world.release = () => ({ unknown: true })
  await dispatch(['p/x/1'])
  assert.equal(manager.leaseOf({ taskKey: 'p/x/1' }).state, 'releasing')
  await assert.rejects(manager.bind({ sessionName: own, taskKey: 'p/x/1' }), { code: 'CLONE_NOT_RUNNING' })
  world.release = () => ({ refused: 'TASK_NOT_HELD_BY_SESSION' })
  await sweep()
  assert.equal(manager.leaseOf({ taskKey: 'p/x/1' }), null)
})

test('an unknown start is not asked again: the chart decides launch or discard', async t => {
  for (const held of [true, false]) {
    const { world, manager, dispatch, sweep, calls } = await reserving(t)
    const accept = world.start
    world.start = input => { if (held) accept(input); else calls.start.push(input.taskKey); return { unknown: true } }
    await dispatch(['p/x/1'])
    assert.equal(world.launches.length, 0)
    assert.equal(manager.leaseOf({ taskKey: 'p/x/1' }), null)
    await sweep()
    assert.equal(calls.start.length, 1)
    assert.equal(world.launches.length, held ? 1 : 0)
    assert.equal(manager.listActive('bot-a').length, held ? 1 : 0)
  }
})

test('a start that arrives while an unstarted reservation is being removed cannot bind', async t => {
  const { world, manager, dispatch, sweep, ports } = await reserving(t)
  world.start = () => ({ unknown: true })
  await dispatch(['p/x/1'])
  const remove = ports.workspace.remove
  let late
  ports.workspace.remove = async dir => {
    late = await manager.bind({ sessionName: own, taskKey: 'p/x/1' }).then(() => 'bound', error => error.code)
    return remove(dir)
  }
  await sweep()
  assert.equal(late, 'CLONE_NOT_RUNNING')
  assert.deepEqual(manager.listActive('bot-a'), [])
})

test('a start that commits while the sweep reads the chart keeps its clone', async t => {
  const { world, manager, dispatch, sweep, ports } = await reserving(t)
  world.start = () => ({ unknown: true })
  await dispatch(['p/x/1'])
  const read = ports.lattice.taskStates
  ports.lattice.taskStates = async input => {
    const stale = await read(input)
    ports.lattice.taskStates = read
    await manager.bind({ sessionName: own, taskKey: 'p/x/1' })
    world.tasks['p/x/1'] = { status: 'in-progress', openWait: 'none', holderSession: own }
    await manager.confirm({ sessionName: own, taskKey: 'p/x/1' })
    return stale
  }
  await sweep()
  assert.deepEqual(manager.listActive('bot-a')[0]?.taskKeys, ['p/x/1'])
  await sweep()
  assert.equal(world.launches.length, 1)
})

test('a restarted child settles a saved reservation', async t => {
  const { world, dispatch, ports } = await reserving(t)
  const accept = world.start
  world.start = input => { accept(input); return { unknown: true } }
  await dispatch(['p/x/1'])
  const restarted = await createCloneManager(ports)
  await restarted.tick()
  await restarted.settled()
  assert.equal(world.launches.length, 1)
  restarted.stopTimers()
})

test('a standby clone takes a reserved task; refused or unsent it stays in standby', async t => {
  const { world, manager, dispatch, sweep, calls, notStarted, ports } = await reserving(t)
  await dispatch(['p/x/1'])
  world.status = idle
  world.tasks['p/x/1'] = done
  await turn(manager)
  await manager.settled()
  const state = () => manager.listActive('bot-a')[0].state
  assert.equal(state(), 'standby')
  const accept = world.start
  world.start = () => ({ refused: 'TASK_NOT_READY' })
  assert.equal((await dispatch(['p/x/2'])).spawnedCloneId, null)
  assert.equal(state(), 'standby')
  // bind alone does not wake it (C2).
  await manager.bind({ sessionName: own, taskKey: 'p/x/9' })
  assert.equal(state(), 'standby')
  await manager.unbind({ sessionName: own, taskKey: 'p/x/9' })
  world.start = accept
  const send = ports.execution.sendClone
  ports.execution.sendClone = async () => { throw notStarted() }
  await dispatch(['p/x/2'])
  assert.deepEqual(calls.release, ['p/x/2'])
  assert.equal(state(), 'standby')
  ports.execution.sendClone = send
  assert.equal((await dispatch(['p/x/3'])).spawnedCloneId, first)
  assert.equal(state(), 'running')
  assert.deepEqual(manager.listActive('bot-a')[0].taskKeys, ['p/x/3'])
})

test('a stop takes an open reservation back instead of launching it', async t => {
  for (const stop of [manager => manager.stopAll(), manager => manager.stopBot('bot-a')]) {
    const { world, manager, dispatch, calls } = await reserving(t)
    const accept = world.start
    world.start = input => { accept(input); return { unknown: true } }
    await dispatch(['p/x/1'])
    await stop(manager)
    await manager.settled()
    assert.equal(world.launches.length, 0)
    assert.deepEqual(calls.release, ['p/x/1'])
    assert.deepEqual(manager.listActive('bot-a'), [])
  }
})

const limit = () => Object.assign(new Error('BOT_RATE_LIMIT_WAIT'), { code: 'BOT_RATE_LIMIT_WAIT', effect: 'not_started' })

test('a clone whose account is at its usage limit gives its step back and says why once', async t => {
  const released = []
  const { world, manager, ports, state } = await finishedClone(t)
  world.release = input => {
    if (released.length === 0) { released.push(null); return { unknown: true } }
    released.push(input.taskKey)
    delete world.tasks[input.taskKey]
    return { released: true }
  }
  // The turn ended at the limit: the task is still open and execution refuses the next input.
  world.tasks['p/x/1'] = open()
  await manager.onCloneTurn({ sessionName: own, turnId: 't1', outcome: 'failed', answer: null })
  ports.execution.sendClone = async () => { throw limit() }
  const sweep = async () => { await manager.tick(); await manager.settled() }
  // An unknown release keeps the lease; the next sweep asks again.
  await sweep()
  assert.equal(state(), 'folding_prepare')
  assert.notEqual(manager.leaseOf({ taskKey: 'p/x/1' }), null)
  await sweep()
  assert.deepEqual(released, [null, 'p/x/1'])
  assert.equal(manager.leaseOf({ taskKey: 'p/x/1' }), null)
  assert.equal(world.notes.length, 1)
  assert.match(world.notes[0].text, /usage limit/u)
})

test('a relaunch refused at the usage limit gives the step back too', async t => {
  const released = []
  const { world, manager, ports } = await finishedClone(t)
  world.release = input => { released.push(input.taskKey); delete world.tasks[input.taskKey]; return { released: true } }
  world.tasks['p/x/1'] = open()
  world.status = { state: 'absent', turn: 'idle' }
  ports.execution.runClone = async () => { throw limit() }
  await manager.tick()
  await manager.settled()
  await manager.tick()
  await manager.settled()
  assert.deepEqual(released, ['p/x/1'])
  assert.equal(manager.leaseOf({ taskKey: 'p/x/1' }), null)
})

test('reclaim moves loose files to clone-out and removes the folder without losing unmerged work', async t => {
  const dir = await temp(t)
  const repo = await repository(dir)
  const cloneDir = join(dir, 'work', '.clones', 'aaaaaaaaaaa1')
  await createWorkspace(cloneDir, 'task')
  const made = await addWorktree(cloneDir, repo, 'main')
  await writeFile(join(made.worktreePath, 'a.txt'), 'dirty\n')
  await writeFile(join(made.worktreePath, 'secret.log'), 's')
  await mkdir(join(cloneDir, 'scratch'))
  await writeFile(join(cloneDir, 'scratch', 'test.log'), 'log')
  assert.deepEqual(await reclaim(cloneDir), { removed: true })
  assert.equal(existsSync(cloneDir), false)
  assert.equal(await readFile(join(outDir(cloneDir), 'left', 'scratch', 'test.log'), 'utf8'), 'log')
  assert.equal(existsSync(join(outDir(cloneDir), 'left', 'repos')), false)
  assert.equal(sh(repo, 'show', `${made.branch}:a.txt`), 'dirty\n')
  assert.deepEqual(await reclaim(cloneDir), { removed: true })
})

test('reclaim keeps a folder with a nested repository, a differing target, or no clone metadata', async t => {
  const dir = await temp(t)
  const nested = join(dir, 'work', '.clones', 'aaaaaaaaaaa2')
  await createWorkspace(nested, 'task')
  await mkdir(join(nested, 'own'))
  sh(join(nested, 'own'), 'init', '-q')
  assert.equal((await reclaim(nested)).removed, false)
  assert.equal(existsSync(join(nested, 'own', '.git')), true)

  const clash = join(dir, 'work', '.clones', 'aaaaaaaaaaa3')
  await createWorkspace(clash, 'task')
  await writeFile(join(clash, 'x.log'), 'new')
  await mkdir(join(outDir(clash), 'left'), { recursive: true })
  await writeFile(join(outDir(clash), 'left', 'x.log'), 'old')
  assert.equal((await reclaim(clash)).removed, false)
  assert.equal(await readFile(join(clash, 'x.log'), 'utf8'), 'new')
  // The clone can write clone-out: a link there does not redirect the move.
  await rm(join(outDir(clash), 'left'), { recursive: true })
  await symlink(dir, join(outDir(clash), 'left'))
  assert.equal((await reclaim(clash)).removed, false)
  assert.equal(existsSync(join(dir, 'x.log')), false)

  const bare = join(dir, 'work', '.clones', 'aaaaaaaaaaa4')
  await mkdir(bare, { recursive: true })
  assert.equal((await reclaim(bare)).removed, false)
  assert.equal(existsSync(bare), true)
  await assert.rejects(reclaim(join(dir, 'work', '.clones', 'bt-main')), { code: 'CLONE_WORKSPACE_INVALID' })
})

test('the orphan sweep reclaims only folders with no record and no seat, and a removal waits for it', async t => {
  const dir = await temp(t)
  const calls = []
  let release, status = { state: 'live' }, clock = 0
  const manager = await createCloneManager({
    stateFile: join(dir, 'state.json'), now: () => clock,
    members: { bot: async id => ({ id, project: dir, harness: 'claude-machine' }), cancelClone: async () => ({ stopConfirmed: true }) },
    lattice: { taskStates: async () => ({ states: {} }) },
    execution: { cloneStatus: async () => status },
    conversation: { releaseCloneDeliveries: async () => {} },
    workspace: { list: async () => [{ botId: 'bot-a', cloneId: 'aaaaaaaaaaa1' }],
      reclaim: cloneDir => new Promise(resolve => { calls.push(cloneDir); release = () => resolve({ removed: true }) }) },
  })
  await manager.tick()
  await manager.settled()
  assert.deepEqual(calls, [])
  status = { state: 'absent' }
  clock += 24 * 60 * 60_000
  await manager.tick()
  while (!calls.length) await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls, [join(dir, 'work', '.clones', 'aaaaaaaaaaa1')])
  let stopped = false
  const stop = manager.stopBot('bot-a', { forRemoval: true }).then(() => { stopped = true })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(stopped, false)
  release()
  await stop
  clock += 24 * 60 * 60_000
  await manager.tick()
  await manager.settled()
  assert.equal(calls.length, 1)
  manager.stopTimers()
})
