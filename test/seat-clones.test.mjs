import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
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
  const offer = async (...tasks) => {
    const result = await manager.dispatch({ botId: 'bot-a', readyTasks: tasks.map(task => typeof task === 'string' ? { taskKey: task, conflict: 'clear' } : task) })
    await manager.settled()
    return result
  }
  return { world, manager, offer, ports, dir }
}
const own = 'bot-a-clone-000000000001'
const first = '000000000001'
const open = (extra = {}) => ({ status: 'in-progress', openWait: 'none', holderSession: own, ...extra })

test('dispatch claims once, holds the lease and blocks conflicts but not unjudged tasks', async t => {
  const { world, manager, offer } = await harness(t)
  const result = await offer('p/x/1', { taskKey: 'p/x/2', conflict: { conflictsWith: ['p/x/1'] } },
    { taskKey: 'p/x/3', conflict: 'unjudged' }, { taskKey: 'p/x/4', conflict: { conflictsWith: ['p/x/active'] } })
  assert.deepEqual(result.claimedTaskKeys, ['p/x/1', 'p/x/3'])
  const again = await offer('p/x/1')
  assert.deepEqual(again, { claimedTaskKeys: [], heldTaskKeys: ['p/x/1'] })
  assert.equal(world.launches.length, 2)
  assert.equal(world.launches[0].bot.model, 'm1')
  assert.equal(manager.resolveSession({ sessionName: own }).taskKey, 'p/x/1')
  assert.equal(manager.resolveTarget('bot-a', first).route, 'clone')
  assert.ok(world.released.includes(first))
})

test('a finished task is captured, handed over while main is idle and cleaned up without artifacts', async t => {
  const { world, manager, offer } = await harness(t)
  await offer('p/x/1')
  world.tasks['p/x/1'] = { status: 'done', openWait: 'none', holderSession: null, evidence: 'ok' }
  world.status = { state: 'live', turn: 'idle' }
  await manager.tick()
  assert.equal(manager.listActive('bot-a')[0].state, 'awaiting_main_adopt')
  await manager.tick()
  assert.equal(world.handoffs.length, 0)
  world.main = { running: false, lastTurnEndAt: 0 }
  await manager.tick()
  assert.equal(world.handoffs.length, 1)
  assert.equal(manager.leaseOf({ taskKey: 'p/x/1' }), null)
  world.status = { state: 'absent', turn: 'unknown' }
  await manager.tick()
  assert.deepEqual(manager.listActive('bot-a'), [])
})

test('a handed back task keeps its lease, is reminded after 5 minutes and is released by the ack', async t => {
  const { world, manager, offer } = await harness(t)
  await offer('p/x/1')
  await manager.onCloneTurn({ sessionName: own, turnId: 't1', outcome: 'completed', answer: 'cannot' })
  world.status = { state: 'live', turn: 'idle' }
  world.main = { running: false, lastTurnEndAt: 0 }
  await manager.tick()
  await manager.tick()
  assert.match(world.handoffs[0].message, /handed back/u)
  await assert.rejects(manager.foldAck({ botId: 'bot-b', cloneId: first }), { code: 'CLONE_NOT_OWNED' })
  world.clock += 10
  world.main = { running: false, lastTurnEndAt: world.clock }
  await manager.tick()
  await manager.tick()
  assert.equal(world.handoffs.length, 1)
  world.clock += 5 * 60_000
  await manager.tick()
  assert.equal(world.handoffs.length, 2)
  assert.notEqual(world.handoffs[0].handoffId, world.handoffs[1].handoffId)
  assert.equal(manager.leaseOf({ taskKey: 'p/x/1' }).state, 'adopting')
  await manager.foldAck({ botId: 'bot-a', cloneId: first })
  assert.equal(manager.leaseOf({ taskKey: 'p/x/1' }), null)
  assert.deepEqual(await manager.foldAck({ botId: 'bot-a', cloneId: first }), { state: 'folded' })
})

test('the latest global stop or resume wins and the value given at child start replaces the saved one', async t => {
  const { manager, offer, ports } = await harness(t)
  await Promise.all([manager.stopAll(), manager.resumeAll(), manager.stopAll()])
  assert.deepEqual((await offer('p/x/1')).claimedTaskKeys, [])
  const restarted = await createCloneManager({ ...ports, paused: false })
  const result = await restarted.dispatch({ botId: 'bot-a', readyTasks: [{ taskKey: 'p/x/1', conflict: 'clear' }] })
  await restarted.settled()
  assert.deepEqual(result.claimedTaskKeys, ['p/x/1'])
})

test('nothing is captured until the session is gone, and the fold is forced after the settle time', async t => {
  const { world, manager, offer } = await harness(t)
  await offer('p/x/1')
  world.tasks['p/x/1'] = open({ status: 'retired' })
  world.stop = 'busy'
  await manager.tick()
  world.clock += FOLD_SETTLE_MS
  await manager.tick()
  assert.equal(manager.listActive('bot-a')[0].state, 'folding_prepare')
  world.stop = 'absent'
  await manager.tick()
  assert.equal(manager.listActive('bot-a')[0].state, 'awaiting_main_adopt')
})

test('a vanished clone resumes in place and a loop without turns is preserved', async t => {
  const { world, manager, offer } = await harness(t)
  await offer('p/x/1')
  world.tasks['p/x/1'] = open()
  world.status = { state: 'absent', turn: 'unknown' }
  for (let i = 0; i < 5; i++) { await manager.tick(); await manager.settled() }
  assert.equal(manager.listActive('bot-a')[0].state, 'failed_preserved')
  assert.equal(world.launches.length, 4)
  assert.equal(world.launches[1].resume, true)
  assert.equal(world.launches[1].cwd, world.launches[0].cwd)
})

test('own process wait keeps the clone, an idle open task is nudged, and state survives a restart', async t => {
  const { world, manager, offer, ports } = await harness(t)
  await offer('p/x/1')
  world.status = { state: 'hibernated', turn: 'idle' }
  world.tasks['p/x/1'] = open({ openWait: 'process_wait_own' })
  await manager.tick()
  assert.equal(world.sent.length, 0)
  world.tasks['p/x/1'] = open()
  await manager.tick()
  assert.deepEqual(world.sent, [own])
  const restarted = await createCloneManager(ports)
  assert.equal(restarted.leaseOf({ taskKey: 'p/x/1' }).state, 'running')
})

test('launch refusals release or keep the lease as the table says', async t => {
  const { world, manager, offer } = await harness(t)
  world.launchError = Object.assign(new Error('held'), { code: 'CLONE_LAUNCH_HELD_MEMORY', effect: 'not_started' })
  await offer('p/x/1')
  assert.equal(manager.leaseOf({ taskKey: 'p/x/1' }), null)
  world.launchError = new Error('timeout')
  await offer('p/x/1')
  assert.equal(manager.leaseOf({ taskKey: 'p/x/1' }).state, 'spawning')
  world.launchError = Object.assign(new Error('no'), { code: 'CLONE_UNSUPPORTED', effect: 'not_started', permanent: true })
  await offer('p/x/2')
  assert.deepEqual((await offer('p/x/3')).claimedTaskKeys, [])
})

test('stop preserves running clones, bars removal dispatch and prunes on removal', async t => {
  const { world, manager, offer, dir } = await harness(t)
  await offer('p/x/1')
  assert.deepEqual(await manager.stopBot('bot-a', { forRemoval: true }), { unconfirmedBotIds: [], commandsConfirmed: true })
  assert.equal(manager.listActive('bot-a')[0].state, 'failed_preserved')
  assert.deepEqual((await offer('p/x/2')).claimedTaskKeys, [])
  await manager.removeBot('bot-a')
  assert.deepEqual(manager.listActiveClones(), [])
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'state.json'), 'utf8')).clones, {})
  assert.equal(world.launches.length, 1)
})

test('session names stay inside the Aiterm limit', () => {
  const name = cloneSessionName('b'.repeat(80), 'abcdefabcdef')
  assert.equal(name.length, 64)
  assert.match(name, /^[A-Za-z0-9_-]+-clone-abcdefabcdef$/u)
})
