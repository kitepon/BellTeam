// Single owner of clone lifecycles and taskKey leases (seat-clones README §3, §5-§7).
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { writeAtomic } from '../json-file.mjs'
import * as workspaces from './workspace.mjs'

export const FOLD_SETTLE_MS = 60_000
const REMIND_MS = [5, 15, 60].map(minutes => minutes * 60_000)
const RETENTION_MS = 24 * 60 * 60_000
const LEASE_FREE = new Set(['folded', 'cleaned'])
const HELD = new Set(['spawning', 'running', 'resuming', 'folding_prepare'])
const WAITING = new Set(['spawning', 'resuming'])
const LAUNCHED = new Set(['spawning', 'running', 'resuming'])

export const cloneError = code => Object.assign(new Error(code), { code })

export function cloneSessionName(botId, cloneId) {
  const prefixMax = 64 - '-clone-'.length - cloneId.length
  const prefix = botId.length <= prefixMax ? botId
    : `${botId.slice(0, prefixMax - 9)}-${createHash('sha256').update(botId).digest('hex').slice(0, 8)}`
  return `${prefix}-clone-${cloneId}`
}

const ended = task => ['done', 'retired', 'blocked'].includes(task.status) || task.openWait === 'other_wait'

export async function createCloneManager({ stateFile, members, lattice, execution, conversation, release = '', paused,
  workspace = workspaces, now = Date.now, newId = () => randomBytes(6).toString('hex'), log = () => {} }) {
  let data = { clones: {}, unsupported: {}, stopped: false }
  try { data = JSON.parse(await readFile(stateFile, 'utf8')) }
  catch (error) { if (error.code !== 'ENOENT') throw error }
  // AiControl owns the pause: its value at child start replaces the saved one.
  if (paused !== undefined) data.stopped = paused
  // A restart re-queues an unacknowledged handoff; the folder is intact (§7 adopting x restart).
  for (const clone of Object.values(data.clones)) {
    if (clone.state === 'adopting') Object.assign(clone, { state: 'awaiting_main_adopt', awaitingAck: false, remindAt: 0 })
  }
  const barred = new Set(), launches = new Map(), releases = []
  let queue = Promise.resolve()

  const all = () => Object.values(data.clones)
  const leaseFor = taskKey => all().find(clone => clone.taskKey === taskKey && !LEASE_FREE.has(clone.state))
  const save = () => writeAtomic(stateFile, data)
  // Mutations run one at a time; the lock-free reads below answer neighbours that call back during one.
  const locked = task => {
    const result = queue.then(async () => {
      try { return await task() }
      finally {
        await save()
        for (const { botId, cloneId } of releases.splice(0)) {
          Promise.resolve(conversation.releaseCloneDeliveries(botId, cloneId)).catch(error => log('release', error))
        }
      }
    })
    queue = result.catch(() => {})
    return result
  }
  const move = (clone, state) => {
    if (WAITING.has(clone.state) && !WAITING.has(state)) releases.push(clone)
    clone.state = state
    if (state === 'cleaned') clone.closedAt = now()
  }
  const target = clone => ({ bot: clone.bot, cloneId: clone.cloneId, sessionName: clone.sessionName })
  const taskStates = async keys => keys.length ? (await lattice.taskStates({ taskKeys: keys })).states : {}

  const taskText = clone => [
    `# Clone task ${clone.taskKey}`,
    clone.title,
    clone.prompt,
    `Your only task is ${clone.taskKey}. Work in ${clone.cloneDir}; put non-git deliverables in out/.`,
    'For repository work create a worktree with: bellteam-clone-worktree <repoPath> [baseRef]',
    'Declare your witness (todo independence witness declare) before todo start.',
    'Do not edit docs, memory or files outside your folder; the main seat adopts your work after the fold.',
    clone.unjudged ? 'CONFLICT_STATUS: unjudged' : '',
  ].filter(Boolean).join('\n\n')

  // Only for a launch that certainly never started.
  const discard = async clone => {
    await rm(clone.cloneDir, { recursive: true, force: true })
    move(clone, 'cleaned')
  }
  const preserve = (clone, reason) => { clone.reason = reason; clone.remindAt = 0; move(clone, 'failed_preserved') }
  const fold = (clone, reason) => { clone.reason = reason; clone.foldAt = now(); move(clone, 'folding_prepare') }

  const outcome = async (clone, state, error) => {
    if (data.clones[clone.cloneId] !== clone || clone.state !== state) return
    if (!error) {
      if (state === 'resuming') clone.zeroTurnLaunches = clone.turnsSinceLaunch ? 0 : clone.zeroTurnLaunches + 1
      clone.turnsSinceLaunch = 0
      return move(clone, 'running')
    }
    log('launch', clone.cloneId, error.code ?? error.message)
    clone.lastError = error.code ?? 'CLONE_LAUNCH_UNKNOWN'
    if (error.code === 'CLONE_UNSUPPORTED') {
      data.unsupported[clone.botId] = { harness: clone.bot.harness, release }
      if (state === 'spawning') await discard(clone)
      else preserve(clone, 'launch_failed')
    } else if (error.code === 'CLONE_RESUME_UNAVAILABLE') clone.noResume = true
    else if (error.effect !== 'not_started') return
    else if (state === 'spawning') await discard(clone)
    else if (error.permanent) preserve(clone, 'launch_failed')
  }

  // Outside the lock: a launch can take far longer than the lattice effect that asked for it.
  const launch = clone => {
    const state = clone.state
    // Execution launches with the Bot's current model and settings, not the few fields kept in state.
    const run = Promise.resolve().then(async () => execution.runClone({
      ...target(clone), bot: await members.bot(clone.botId) ?? clone.bot, project: clone.bot.project, cwd: clone.cloneDir, resume: state === 'resuming' && !clone.noResume, origin: 'sweep',
      envOverrides: { THROUGHLINE_SESSION_KIND: 'clone', THROUGHLINE_CLONE_ID: clone.cloneId, THROUGHLINE_PROJECT_PATH: clone.bot.project },
      addendumPrompt: taskText(clone),
      initialPrompt: `Read ${join(clone.cloneDir, workspaces.META, 'CLONE_TASK.md')} and carry out task ${clone.taskKey}.`,
    })).then(() => null, error => error)
      .then(error => locked(() => outcome(clone, state, error)))
      .catch(error => log('launch outcome', error))
      .finally(() => launches.delete(clone.cloneId))
    launches.set(clone.cloneId, run)
  }

  const dispatch = ({ botId, readyTasks, inProgressCloneTasks = [] }) => locked(async () => {
    const claimed = []
    const bot = await members.bot(botId)
    const known = data.unsupported[botId]
    if (bot && !bot.terminalId && !data.stopped && !barred.has(botId)
      && !(known && known.harness === bot.harness && known.release === release)) {
      const offered = new Set(readyTasks.map(task => task.taskKey))
      const states = await taskStates(readyTasks.filter(task => !leaseFor(task.taskKey)).map(task => task.taskKey))
      for (const task of readyTasks) {
        const state = states[task.taskKey]
        if (leaseFor(task.taskKey) || state?.status !== 'ready' || state.holderSession != null) continue
        // A conflicting task that is not on offer is already active.
        if (task.conflict?.conflictsWith?.some(key => !offered.has(key) || claimed.includes(key) || leaseFor(key))) continue
        const cloneId = newId()
        const clone = {
          cloneId, botId, taskKey: task.taskKey, sessionName: cloneSessionName(botId, cloneId),
          cloneDir: join(bot.project, 'work', '.clones', cloneId),
          bot: { id: bot.id, project: bot.project, harness: bot.harness },
          title: task.title, prompt: task.prompt, unjudged: task.conflict === 'unjudged',
          state: 'spawning', startedAt: now(), turns: 0, turnsSinceLaunch: 0, zeroTurnLaunches: 0, turnIds: [], reminders: 0,
        }
        data.clones[cloneId] = clone
        await save()
        try { await workspace.createWorkspace(clone.cloneDir, taskText(clone)) }
        catch (error) { log('workspace', error); await discard(clone); continue }
        claimed.push(task.taskKey)
        launch(clone)
      }
    }
    const heldTaskKeys = [...new Set([...readyTasks.map(task => task.taskKey), ...inProgressCloneTasks])]
      .filter(key => HELD.has(leaseFor(key)?.state))
    return { claimedTaskKeys: claimed, heldTaskKeys }
  })

  // Kills the clone's own commands and its session; both must be confirmed before anything is captured.
  const stopWriters = async (clone, force) => {
    const commands = await members.cancelClone({ ownerId: clone.botId, cloneId: clone.cloneId })
    const session = await execution.stopClone(target(clone), { force })
    return { commands: commands.stopConfirmed === true, session: session.result === 'absent' }
  }

  const phaseOne = async clone => {
    const force = data.stopped || barred.has(clone.botId) || now() - clone.foldAt >= FOLD_SETTLE_MS
    if (!force && (await execution.cloneStatus(target(clone))).turn === 'working') return
    const stopped = await stopWriters(clone, force)
    if (!stopped.commands || !stopped.session) return
    clone.writersStopped = true
    try { clone.manifest = await workspace.capture(clone.cloneDir) }
    catch (error) { log('capture', error); preserve(clone, 'capture_failed'); return }
    clone.remindAt = 0
    move(clone, 'awaiting_main_adopt')
  }

  const message = clone => {
    const manifest = clone.manifest
    const files = manifest?.files ?? []
    return [
      `Clone ${clone.cloneId} finished with task ${clone.taskKey} (${clone.state === 'failed_preserved' ? 'preserved after a failure: ' : ''}${clone.reason}).`,
      `Folder: ${clone.cloneDir}`,
      ...(manifest?.worktrees ?? []).map(record => `Worktree ${record.worktreePath}: branch ${record.branch}, head ${record.head}, ${record.commits.length} new commit(s)${record.dirtyPreserved ? ', includes a safety commit' : ''}`),
      ...(manifest?.repositories ?? []).map(path => `Unrecorded repository: ${path}`),
      files.length ? `Files (${files.length}): ${files.slice(0, 50).map(file => file.relativePath).join(', ')}` : '',
      clone.answer ? `Final answer:\n${clone.answer}` : '',
      clone.evidence ? `Lattice evidence: ${clone.evidence}` : '',
      `Throughline clone session: ${clone.sessionName}`,
      clone.unjudged ? 'CONFLICT_STATUS: unjudged - review carefully before adopting.' : '',
      clone.reason === 'handed_back' ? 'The task was handed back: run todo start on it before acknowledging.' : '',
      `When adopted, call clone_fold_ack({ cloneId: "${clone.cloneId}" }).`,
    ].filter(Boolean).join('\n')
  }

  // Delivers the handoff while main is idle, with 5/15/60 minute reminders until it acknowledges.
  const handoff = async clone => {
    if (data.stopped) return
    const main = await execution.mainState(clone.botId)
    if (main === 'unknown' || main.running) return
    if (clone.awaitingAck) {
      if (!(main.lastTurnEndAt > clone.deliveredAt)) return
      clone.awaitingAck = false
      clone.remindAt = now() + REMIND_MS[Math.min(clone.reminders++, REMIND_MS.length - 1)]
      if (clone.state === 'adopting') move(clone, 'awaiting_main_adopt')
      return
    }
    if (now() < clone.remindAt) return
    const fast = clone.state === 'awaiting_main_adopt' && clone.reason !== 'handed_back' && !workspace.hasArtifacts(clone.manifest)
    try {
      await conversation.deliverFoldHandoff(clone.botId, { handoffId: randomUUID(), cloneId: clone.cloneId, taskKey: clone.taskKey, message: message(clone) })
    } catch (error) { log('handoff', clone.cloneId, error.code ?? error.message); return }
    clone.deliveredAt = now()
    if (fast) return move(clone, 'folded')
    clone.awaitingAck = true
    if (clone.state === 'awaiting_main_adopt') move(clone, 'adopting')
  }

  const step = async (clone, task) => {
    const known = task && task !== 'unknown'
    if (WAITING.has(clone.state)) {
      if (known && task.openWait !== 'process_wait_own' && ended(task)) { fold(clone, 'task_ended'); return phaseOne(clone) }
      if (launches.has(clone.cloneId)) return
      const { state } = await execution.cloneStatus(target(clone))
      if (state === 'live' || state === 'hibernated') return move(clone, 'running')
      if (state !== 'absent') return
      if (clone.state === 'spawning') return discard(clone)
      if (clone.zeroTurnLaunches >= 3) return preserve(clone, 'crash_loop')
      return launch(clone)
    }
    if (clone.state === 'running') {
      if (!known || task.openWait === 'process_wait_own') return
      if (ended(task) || task.status === 'pending') { clone.evidence = task.evidence; fold(clone, 'task_ended'); return phaseOne(clone) }
      if (task.status === 'in-progress' && task.holderSession != null && task.holderSession !== clone.sessionName) {
        fold(clone, 'main_started')
        return phaseOne(clone)
      }
      const status = await execution.cloneStatus(target(clone))
      if (status.state === 'unknown') return
      if (status.state === 'absent') {
        move(clone, 'resuming')
        if (clone.zeroTurnLaunches >= 3) return preserve(clone, 'crash_loop')
        return launch(clone)
      }
      if (status.turn !== 'idle') return
      if (task.status === 'ready' && clone.turns > 0) { fold(clone, 'handed_back'); return phaseOne(clone) }
      if (task.status === 'ready' || task.holderSession === clone.sessionName) {
        await execution.sendClone(clone.sessionName, `Task ${clone.taskKey} is still open. Continue it, or record why it cannot continue.`, { origin: 'sweep' })
      }
      return
    }
    if (clone.state === 'folding_prepare') return phaseOne(clone)
    if (clone.state === 'awaiting_main_adopt' || clone.state === 'adopting') return handoff(clone)
    if (clone.state === 'failed_preserved') {
      if (!clone.writersStopped) {
        const stopped = await stopWriters(clone, true)
        clone.writersStopped = stopped.commands && stopped.session
      }
      if (clone.writersStopped) return handoff(clone)
      return
    }
    if (clone.state === 'folded') {
      const { state } = await execution.cloneStatus(target(clone))
      if (state === 'unknown') return
      if (state !== 'absent') return execution.stopClone(target(clone), { force: true })
      await workspace.cleanup(clone.cloneDir, { deleteBranches: clone.deleteBranches })
      return move(clone, 'cleaned')
    }
    if (clone.state === 'cleaned' && now() - clone.closedAt >= RETENTION_MS) delete data.clones[clone.cloneId]
  }

  const tick = () => locked(async () => {
    let states = {}
    try { states = await taskStates(all().filter(clone => LAUNCHED.has(clone.state)).map(clone => clone.taskKey)) }
    catch (error) { log('tasks.state', error) }
    // One clone's failure must not stop the sweep for the others; it is retried next time.
    for (const clone of all()) {
      try { await step(clone, states[clone.taskKey]) }
      catch (error) { log('sweep', clone.cloneId, error) }
    }
  })

  const onCloneTurn = ({ sessionName, turnId, outcome: result, answer }) => locked(() => {
    const clone = all().find(item => item.sessionName === sessionName)
    if (!clone || clone.turnIds.includes(turnId)) return
    clone.turnIds = [...clone.turnIds, turnId].slice(-50)
    if (result !== 'completed') return
    clone.turns++
    clone.turnsSinceLaunch++
    clone.zeroTurnLaunches = 0
    if (answer) clone.answer = answer
  })

  const foldAck = ({ botId, cloneId, deleteBranches = false }) => locked(() => {
    const clone = data.clones[cloneId]
    if (!clone) throw cloneError('CLONE_NOT_FOUND')
    if (clone.botId !== botId) throw cloneError('CLONE_NOT_OWNED')
    // A repeated acknowledgement (lost response, late reminder) succeeds.
    if (LEASE_FREE.has(clone.state)) return { state: 'folded' }
    // A delivered handoff stays acknowledgeable while its reminder is pending.
    const delivered = clone.state === 'awaiting_main_adopt' && clone.deliveredAt
    if (!delivered && clone.state !== 'adopting' && !(clone.state === 'failed_preserved' && clone.writersStopped)) {
      throw cloneError('CLONE_ACK_STATE_INVALID')
    }
    clone.deleteBranches = deleteBranches
    move(clone, 'folded')
    return { state: 'folded' }
  })

  const stopClones = async clones => {
    const unconfirmed = new Set()
    let commandsConfirmed = true
    for (const clone of clones) {
      if (LAUNCHED.has(clone.state) || clone.state === 'failed_preserved') {
        const stopped = await stopWriters(clone, true)
        if (!stopped.commands) commandsConfirmed = false
        if (!stopped.session) unconfirmed.add(clone.botId)
        clone.writersStopped = stopped.commands && stopped.session
        if (clone.state !== 'failed_preserved') preserve(clone, 'stopped')
      } else if (clone.state === 'folding_prepare') {
        clone.foldAt = now() - FOLD_SETTLE_MS
        await phaseOne(clone)
      } else if (clone.state === 'adopting') {
        clone.awaitingAck = false
        move(clone, 'awaiting_main_adopt')
      }
    }
    return { unconfirmedBotIds: [...unconfirmed], commandsConfirmed }
  }

  return {
    dispatch,
    tick,
    onCloneTurn,
    foldAck,
    stopAll() {
      data.stopped = true
      return locked(() => stopClones(all()))
    },
    // stopAll and resumeAll set the flag in call order, so the latest call wins; the lock only saves it.
    resumeAll() {
      data.stopped = false
      return locked(() => {})
    },
    stopBot(botId, { forRemoval = false } = {}) {
      if (forRemoval) barred.add(botId)
      return locked(() => stopClones(all().filter(clone => clone.botId === botId)))
    },
    releaseBot(botId) { barred.delete(botId) },
    removeBot: botId => locked(() => {
      for (const clone of all()) if (clone.botId === botId) delete data.clones[clone.cloneId]
      delete data.unsupported[botId]
      barred.delete(botId)
    }),
    resolveSession({ sessionName }) {
      const clone = all().find(item => item.sessionName === sessionName && HELD.has(item.state))
      if (!clone) return null
      const { botId, cloneId, taskKey, cloneDir, state } = clone
      return { botId, cloneId, taskKey, cloneDir, state }
    },
    leaseOf({ taskKey }) {
      const clone = leaseFor(taskKey)
      return clone ? { cloneId: clone.cloneId, sessionName: clone.sessionName, state: clone.state } : null
    },
    resolveTarget(botId, cloneId) {
      const clone = data.clones[cloneId]
      if (!clone || clone.botId !== botId) return { route: 'main', taskKey: null, state: 'unknown' }
      if (clone.state === 'running') return { route: 'clone', sessionName: clone.sessionName }
      if (WAITING.has(clone.state)) return { route: 'wait' }
      return { route: 'main', taskKey: clone.taskKey, state: clone.state }
    },
    listActive: botId => all().filter(clone => clone.botId === botId && !LEASE_FREE.has(clone.state))
      .map(({ cloneId, taskKey, state }) => ({ cloneId, taskKey, state })),
    listActiveClones: () => all().filter(clone => !LEASE_FREE.has(clone.state))
      .map(({ cloneId, botId, taskKey, state, startedAt }) => ({ cloneId, botId, taskKey, state, startedAt })),
    // Waits for launches in flight (child quiesce and tests).
    async settled() { await Promise.all(launches.values()); await queue },
  }
}
