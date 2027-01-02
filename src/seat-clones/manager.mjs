// Single owner of clone lifecycles and taskKey leases, 0..N per clone (seat-clones README §3, §5-§7; states in clone.machine.json and key.machine.json).
import { createHash, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createRunner } from '../diagrams/runner.mjs'
import { writeAtomic } from '../json-file.mjs'
import machine from './clone.machine.json' with { type: 'json' }
import keyMachine from './key.machine.json' with { type: 'json' }
import * as workspaces from './workspace.mjs'

export const FOLD_SETTLE_MS = 60_000
export const IDLE_STANDBY_MS = Number(Object.keys(machine.states.standby.after)[0])
const STANDBY_TIMER = { state: `${machine.id}.standby`, delay: IDLE_STANDBY_MS }
const RETRY_MS = [5, 15, 60].map(minutes => minutes * 60_000)
const RETENTION_MS = 24 * 60 * 60_000
const SWEEP_EVERY_MS = 24 * 60 * 60_000
// AGAIN_MIN of the nudge: how long a clone that took nothing keeps the same tasks from counting again.
const BACKOFF_MS = [1, 5, 15].map(minutes => minutes * 60_000)
const UNCONFIRMED_MS = 10 * 60_000
// A merge git keeps refusing without changing anything (uncommitted overlap, rebase in progress) is kept after this.
const REFUSED_MS = 60 * 60_000
const CLOSED = new Set(['folded', 'cleaned'])
const LEASE_FREE = new Set([...CLOSED, 'kept'])
// reserving and releasing: the clone holds (or is giving back) a task it has no process for yet (README §5.2).
const RESERVATION = new Set(['reserving', 'releasing'])
const HELD = new Set(['spawning', 'running', 'resuming', 'settling', 'folding_prepare', ...RESERVATION])
// An old Body or lattice without the start port: the clone is offered the list, as before.
const portAbsent = error => ['SEAT_CLONES_IPC_INVALID', 'LATTICE_INVALID'].includes(error?.code)
const WAITING = new Set(['spawning', 'resuming'])
// A message to these states queues; leaving them releases it.
const QUEUES = new Set([...WAITING, ...RESERVATION, 'settling'])
const LAUNCHED = new Set(['spawning', 'running', 'resuming'])
// Seats that are (or may be) alive: addressable, and stopped by a stop.
const ALIVE = new Set([...LAUNCHED, ...RESERVATION, 'settling', 'standby'])
// A reuse send refused without anything typed: the clone goes back to waiting.
const SEND_REFUSED = new Set(['BOT_RATE_LIMIT_WAIT', 'AI_STOPPED', 'BOT_UPDATE_HOLD', 'BOT_BROWSER_WAIT', 'CLONE_LAUNCH_HELD_MEMORY', 'CLONE_LAUNCH_HELD_SEAT', 'CLONE_RESUME_UNAVAILABLE'])
const reuseText = command => `Your earlier work was integrated and its worktrees removed. Start only ready tasks; create new worktrees with ${command} <repoPath>.`
// A terminal member's folders are on the terminal, written in its own path form; this code runs on the server (README §10).
const botRoot = bot => bot.terminalId ? bot.projectRoot : bot.project
const pathIn = (bot, base, ...parts) => bot.terminalId ? workspaces.terminalJoin(base, ...parts) : join(base, ...parts)
const worktreeCommand = clone => clone.bot.terminalId
  ? `node "${pathIn(clone.bot, clone.cloneDir, workspaces.META, 'bin', 'scripts', 'bellteam-clone-worktree.mjs')}"`
  : 'bellteam-clone-worktree'
const taskFile = clone => pathIn(clone.bot, clone.cloneDir, workspaces.META, 'CLONE_TASK.md')
const outFolder = clone => pathIn(clone.bot, botRoot(clone.bot), 'work', 'clone-out', clone.cloneId)
const SHARED_MACHINE = 'This machine is shared with your main seat and other clones. Build inside your own worktree, with its own build output folder (for example its own DerivedData). Take a free port instead of a fixed one, and boot your own simulator or emulator. Before you use the screen, signing, a shared build folder or a device that exists once, look whether it is in use; do not close, kill, reset or uninstall anything you did not start. In a terminal browser or desktop tool, work only in windows you opened. If it is busy, do other work, or write a `todo note` and `todo retract`.'
// The terminal did not answer: the folder's state is unknown, never gone (README §10.4).
const UNREACHABLE = new Set(['WORKSPACE_UNREACHABLE', 'SEAT_CLONES_IPC_TIMEOUT'])
const unreachable = (clone, error) => Boolean(clone.bot.terminalId) && UNREACHABLE.has(error?.code)
// The member was moved: the old folder is out of reach of the guarded port. A Bot that cannot be read is not a moved one.
const moved = (clone, bot) => Boolean(clone.bot.terminalId && bot) && (bot.terminalId !== clone.bot.terminalId || bot.projectRoot !== clone.bot.projectRoot)

export const cloneError = code => Object.assign(new Error(code), { code })

const isCloneOrForkSession = value => typeof value === 'string' && (/-clone-[0-9a-f]{12}$/u.test(value) || /-fork-/u.test(value))
const PERMANENT_DELIVERY = new Set(['MESSAGE_INPUT_INVALID', 'BOT_NOT_FOUND'])

// C5(2): collision-safe Lattice planKey (<= 64 chars) on the seat's personal chart <botId>.
export function adhocPlanKey(origin, requestId) {
  const prefix = origin === 'dm_offload' ? 'dm-' : 'manual-'
  const raw = String(requestId ?? '')
  const sanitized = raw.toLowerCase().replace(/[^a-z0-9-]+/gu, '-').replace(/-+/gu, '-').replace(/^-|-$/gu, '')
  const maxBase = 64 - prefix.length
  const needsHash = raw.length > 56 || sanitized !== raw.toLowerCase() || !sanitized
  if (!needsHash && sanitized.length <= maxBase) return `${prefix}${sanitized}`
  const hash = createHash('sha256').update(raw).digest('hex').slice(0, 8)
  const trimmed = sanitized.slice(0, Math.max(0, maxBase - 9)).replace(/-+$/gu, '')
  return trimmed ? `${prefix}${trimmed}-${hash}` : `${prefix}${hash}`
}

export function cloneSessionName(botId, cloneId) {
  const prefixMax = 64 - '-clone-'.length - cloneId.length
  const prefix = botId.length <= prefixMax ? botId
    : `${botId.slice(0, prefixMax - 9)}-${createHash('sha256').update(botId).digest('hex').slice(0, 8)}`
  return `${prefix}-clone-${cloneId}`
}

// clone.state in state.json is the saved value of the machine; the standby timer is rebuilt from idleSince.
const GUARDS = { hasKeys: event => event.keys > 0, tornDownFromStandby: event => event.warm === true, reused: event => event.reused === true }
const NO_TIMERS = { now: Date.now, setTimer: () => null, clearTimer: () => {} }
const runnerFor = (clone, { clock = NO_TIMERS, timers = [], expire = () => {} } = {}) => createRunner(machine,
  { guards: GUARDS, actions: { expire }, clock, saved: { id: machine.id, version: machine.version, value: clone.state, timers } })
function nextState(clone, event) {
  if (!machine.states[clone.state]?.on?.[event.type]) throw cloneError(`CLONE_TRANSITION_UNDEFINED:${clone.state}:${event.type}`)
  const runner = runnerFor(clone)
  runner.send(event)
  return runner.value
}

// One task bound to a clone (key.machine.json); the saved flag `confirmed` is its state, a dropped key is deleted.
const keyStep = (clone, taskKey, event) => {
  const key = clone.keys[taskKey]
  const next = key && keyMachine.states[key.confirmed ? 'confirmed' : 'unconfirmed'].on[event]?.target
  if (next === 'dropped') delete clone.keys[taskKey]
  else if (next) key.confirmed = next === 'confirmed'
}
const keysOf = clone => Object.keys(clone.keys)
const restAssignment = () => ({ everStarted: false, turns: 0, turnsSinceLaunch: 0, zeroTurnLaunches: 0, reminders: 0 })
const idleTurn = status => ['live', 'hibernated'].includes(status.state) && status.turn === 'idle'
const holdsNothing = clone => !keysOf(clone).length && !clone.dropped.length
const handedBack = (key, task) => key.confirmed && task.status === 'ready' && task.holderSession == null && task.openWait === 'none'
const ended = (key, task) => ['done', 'retired'].includes(task.status)
  || (task.openWait !== 'process_wait_own' && (['blocked', 'pending'].includes(task.status) || task.openWait === 'other_wait' || handedBack(key, task)))

export async function createCloneManager({ stateFile, members, lattice, execution, conversation, paused,
  observe = null, workspace = workspaces, now = Date.now, newId = () => randomBytes(6).toString('hex'), log = () => {},
  setTimer = setTimeout, clearTimer = clearTimeout }) {
  let data = { clones: {}, spawns: {}, stopped: false }
  try { data = JSON.parse(await readFile(stateFile, 'utf8')) }
  catch (error) { if (error.code !== 'ENOENT') throw error }
  // AiControl owns the pause: its value at child start replaces the saved one.
  if (paused !== undefined) data.stopped = paused
  // States saved by v4 waited on the main seat: stop again, capture again, and never merge them (§7).
  for (const clone of Object.values(data.clones)) {
    if (['awaiting_main_adopt', 'adopting', 'failed_preserved'].includes(clone.state)) Object.assign(clone, { state: 'folding_prepare', forced: true, foldAt: 0, complete: false })
  }
  // The display number 「（分身N）」: the lowest one no unfolded clone of the Bot holds; folded and cleaned release it.
  const freeNumber = botId => {
    const taken = new Set(Object.values(data.clones).filter(clone => clone.botId === botId && !CLOSED.has(clone.state)).map(clone => clone.number))
    let number = 1
    while (taken.has(number)) number++
    return number
  }
  // Clones saved before numbers existed, oldest first; saved at once because resolveSession reads without the lock.
  const unnumbered = Object.values(data.clones).filter(clone => !CLOSED.has(clone.state) && !clone.number)
    .sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0) || a.cloneId.localeCompare(b.cloneId))
  for (const clone of unnumbered) clone.number = freeNumber(clone.botId)
  if (unnumbered.length) await writeAtomic(stateFile, data)
  data.answers ??= []
  const barred = new Set(), launches = new Map(), releases = [], lanes = new Map(), talk = new Map()
  let queue = Promise.resolve()
  // Turns finished per clone, counted on arrival: a turn that ends while settling holds the lock is still seen.
  const finished = new Map(), sends = new Map(), timers = new Map()

  const all = () => Object.values(data.clones)
  const restoreTimers = () => { for (const clone of all()) if (clone.state === 'standby') arm(clone) }
  const leaseFor = taskKey => all().find(clone => clone.keys[taskKey] && !LEASE_FREE.has(clone.state))
  // A record being removed takes no new bind: its start would be left with nobody on it.
  const launched = sessionName => all().find(clone => clone.sessionName === sessionName && !clone.discarding && (LAUNCHED.has(clone.state) || ['standby', 'reserving'].includes(clone.state)))
  // Saves run one after another; the lease calls below save without joining the mutation queue.
  let saving = Promise.resolve()
  const save = () => {
    const result = saving.then(() => writeAtomic(stateFile, data))
    saving = result.catch(() => {})
    void result.then(publishCounts, () => {})
    return result
  }
  // Clone chat: one record call at a time per clone, in order (conversation/clone-chat.md).
  const inLane = (cloneId, task) => {
    const next = (lanes.get(cloneId) ?? Promise.resolve()).then(task).catch(error => log('recordCloneTurn', cloneId, error))
    lanes.set(cloneId, next)
    void next.then(() => { if (lanes.get(cloneId) === next) lanes.delete(cloneId) })
  }
  const record = (clone, turn) => conversation.recordCloneTurn(clone.botId,
    { cloneId: clone.cloneId, ...(clone.number ? { number: clone.number } : {}), ...turn })
  // Answers wait in state.json, apart from the clone record, until conversation has them.
  const flush = cloneId => inLane(cloneId, async () => {
    let item
    while ((item = data.answers.find(answer => answer.clone.cloneId === cloneId))) {
      // Words that reached the log and equal the answer are already the turn's final bubble.
      const said = talk.get(item.sessionName)
      if (said?.recorded?.turnId !== item.turn.turnId || said.recorded.text !== item.turn.text) {
        try { await record(item.clone, item.turn) }
        catch (error) {
          if (!['MESSAGE_INPUT_INVALID', 'BOT_NOT_FOUND'].includes(error.code)) throw error
          log('recordCloneTurn dropped', cloneId, error)
        }
      }
      data.answers = data.answers.filter(answer => answer !== item)
      await save()
    }
  })
  // Interim words are sent once and never saved. No lock: a sweep must not delay them.
  const onCloneWords = ({ sessionName, turnId, seq, text, at }) => {
    const clone = all().find(item => item.sessionName === sessionName)
    const said = talk.get(sessionName) ?? {}
    if (!clone || clone.turnIds.includes(turnId) || said.ended === turnId) return
    talk.set(sessionName, said)
    inLane(clone.cloneId, async () => {
      await record(clone, { turnId, kind: 'interim', seq, text, at })
      said.recorded = { turnId, text }
    })
  }
  // SC6: the Body's display cache gets the whole map. One call in flight; null = this generation has published nothing.
  let accepted = null, publishing = false, observing = false
  const publishCounts = () => {
    if (!observing || publishing) return
    // addressable = a message to the clone reaches it (SC4 route clone or wait); counts also include a fold in progress.
    const counts = {}, addressable = {}
    for (const clone of Object.values(data.clones)) {
      if (HELD.has(clone.state)) counts[clone.botId] = (counts[clone.botId] ?? 0) + 1
      if (ALIVE.has(clone.state)) (addressable[clone.botId] ??= []).push({ cloneId: clone.cloneId, number: clone.number })
    }
    const key = JSON.stringify([Object.entries(counts).sort(), Object.entries(addressable).sort()])
    if (key === accepted) return
    publishing = true
    Promise.resolve().then(() => observe.activeCounts({ counts, addressable })).then(
      () => { accepted = key; publishing = false; publishCounts() },
      error => { publishing = false; log('observe.activeCounts', error) })
  }
  // Bindings changed since the sweep read the chart; that read says nothing about them.
  const touched = new Set()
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
  const disarm = clone => { timers.get(clone.cloneId)?.stop(); timers.delete(clone.cloneId) }
  // The 60 s tick alone would stretch the standby to 150 s.
  const arm = clone => {
    disarm(clone)
    // A clock stepped back must not stretch the wait.
    if (!(clone.idleSince <= now())) clone.idleSince = now()
    const clock = { now, clearTimer, setTimer: (run, ms) => { const timer = setTimer(run, ms); timer?.unref?.(); return timer } }
    timers.set(clone.cloneId, runnerFor(clone, { clock, timers: [{ ...STANDBY_TIMER, dueAt: clone.idleSince + IDLE_STANDBY_MS }], expire: () => {
      timers.delete(clone.cloneId)
      locked(() => standbyStep(clone)).catch(error => log('standby', clone.cloneId, error))
    } }))
  }
  // Every change of clone.state after the load goes through the machine.
  const move = (clone, type, facts = {}) => {
    const state = nextState(clone, { type, ...facts })
    if (QUEUES.has(clone.state) && !QUEUES.has(state)) releases.push(clone)
    if (clone.state === 'standby') disarm(clone)
    clone.state = state
    if (state === 'cleaned') clone.closedAt = now()
  }
  const target = clone => ({ bot: clone.bot, cloneId: clone.cloneId, sessionName: clone.sessionName })
  const taskStates = async keys => keys.length ? (await lattice.taskStates({ taskKeys: keys })).states : {}

  // The one task the runtime started for this clone (README §5.2); null when the list is offered instead.
  const assignedText = task => {
    if (!task) return null
    const [project, plan, id] = task.taskKey.split('/')
    return `Your task is ${task.taskKey}${task.title ? ` 「${task.title}」` : ''}. It is already started for you and it is yours: do not run todo start on it. Read its design memo and notes first (bellteam MCP tool lattice, project ${project}: todo show --plan ${plan} --task ${id}), then work.${task.prompt ? `\n\n${task.prompt}` : ''} If it is out of your scope or cannot be done, write a todo note and todo retract it.`
  }
  const taskText = clone => [
    `# Clone ${clone.cloneId}`,
    assignedText(clone.task) ?? clone.prompt,
    clone.dmOffload ? 'This clone was given an offloaded DM. Reply via your task work and close with todo done, or write a todo note and todo retract to hand the original DM back to the main seat.' : '',
    clone.reportBack?.enabled ? 'The runtime automatically delivers one completion/retract notice with evidence to the parent seat when your task ends.' : '',
    clone.task
      ? 'From this point on, you are a clone seat. Do not start a task the main seat is already working on. After your task you may take further ready tasks with todo start; your task and each one you start are yours. Never start, retract, finish or edit any other task.'
      : 'From this point on, you are a clone seat. Do not start a task the main seat is already working on. Start only ready tasks with todo start; each one you start is yours. Never start, retract, finish or edit a task you did not start.',
    `You may take several related tasks one after another. Finish or retract each of your own before you stop. Work in ${clone.cloneDir}; put non-git deliverables in out/.`,
    'Finished work is integrated as soon as your turn ends and its worktrees are removed; the seat stays for a short while for more ready tasks. Make a new worktree for each new assignment.',
    `For repository work create a worktree with: ${worktreeCommand(clone)} <repoPath> [baseRef]`,
    clone.task
      ? 'Declare your witness (todo independence witness declare) after you read the code and before you edit; for a further task declare before todo start. Its notes may name an earlier clone\'s branch.'
      : 'Declare your witness (todo independence witness declare) before todo start. Read a task\'s notes before starting it: earlier clone work may be on a branch.',
    'Create each worktree from the working copy whose branch the task belongs to; that branch is where your finished work is merged. Commit your work yourself.',
    `Close each task with todo done and evidence; for code, name the branch and commit SHA. Cite files in out/ as ${outFolder(clone)}/...`,
    'Change the Bot\'s docs/, memory and settings directly, as the main seat would; change an existing doc with edits, not full content. Repository work stays in your worktrees, so it is merged.',
    'update_self, restart_session and set_fast_mode act on the main seat, never on this clone. browser_* is not available to you: note a task that needs it and todo retract it.',
    'Never send the main seat (your own botId) a message or report.',
    clone.bot.terminalId ? SHARED_MACHINE : '',
  ].filter(Boolean).join('\n\n')

  // Terminals that did not answer in this sweep: their other clones wait for the next one.
  const down = new Set()
  // A terminal clone's operation names the folder's own terminal, never the member's current one.
  const files = async (clone, op, ...args) => {
    const at = clone.bot.terminalId ? [{ botId: clone.botId, terminalId: clone.bot.terminalId, projectRoot: clone.bot.projectRoot }] : []
    try { return await workspace[op](clone.cloneDir, ...args, ...at) }
    catch (error) {
      if (unreachable(clone, error)) down.add(clone.bot.terminalId)
      throw error
    }
  }
  // Only for a launch that certainly never started.
  const discard = async clone => {
    await files(clone, 'remove')
    move(clone, 'NOT_STARTED')
  }
  const fold = (clone, reason) => { clone.reason = reason; clone.foldAt = now(); move(clone, 'FOLD') }
  const holdBack = (botId, keys) => {
    if (!keys.length) return
    const { backoff } = data.spawns[botId] ??= { backoff: {} }
    for (const key of keys) {
      const step = backoff[key]?.step ?? 0
      backoff[key] = { step: step + 1, until: now() + BACKOFF_MS[Math.min(step, BACKOFF_MS.length - 1)] }
    }
  }
  // A clone that never got a start through holds its offered tasks back for a while, so it is not respawned every tick.
  const backOff = clone => { if (!clone.everStarted) holdBack(clone.botId, clone.offered) }
  // The seat has its task: from here the start is never taken back, and the task's back-off starts over.
  const delivered = clone => {
    if (!clone.reserved) return
    delete data.spawns[clone.botId]?.backoff[clone.task.taskKey]
    delete clone.reserved
    delete clone.reuseIdleSince
    delete clone.heldBack
  }
  const giveUp = (clone, reason) => {
    if (holdsNothing(clone) && reason !== 'stopped') backOff(clone)
    clone.forced = true
    fold(clone, reason)
  }

  const outcome = async (clone, state, error) => {
    if (data.clones[clone.cloneId] !== clone) return
    if (clone.state !== state) return
    if (!error) {
      delivered(clone)
      if (state === 'resuming') clone.zeroTurnLaunches = clone.turnsSinceLaunch ? 0 : clone.zeroTurnLaunches + 1
      clone.turnsSinceLaunch = 0
      return move(clone, 'LAUNCHED')
    }
    log('launch', clone.cloneId, error.code ?? error.message)
    clone.lastError = error.code ?? 'CLONE_LAUNCH_UNKNOWN'
    if (clone.reserved && (error.code === 'CLONE_UNSUPPORTED' || error.effect === 'not_started' || SEND_REFUSED.has(error.code) && error.code !== 'CLONE_RESUME_UNAVAILABLE'))
      return release(clone, 'launch_not_started')
    if (state === 'resuming' && limited(error)) return giveUpAtLimit(clone)
    // A refusal that would repeat on every sweep holds the offered tasks back (R1).
    if (state === 'spawning' && (error.code === 'CLONE_UNSUPPORTED' || error.code === 'CLONE_LAUNCH_FAILED' && error.effect === 'not_started')) backOff(clone)
    if (error.code === 'CLONE_UNSUPPORTED') {
      if (state === 'spawning') await discard(clone)
      else giveUp(clone, 'launch_failed')
    } else if (error.code === 'CLONE_RESUME_UNAVAILABLE') clone.noResume = true
    else if (error.effect !== 'not_started') return
    else if (state === 'spawning') await discard(clone)
    else if (error.permanent) giveUp(clone, 'launch_failed')
  }

  // Outside the lock: a launch can take far longer than the lattice effect that asked for it.
  const launchSeat = clone => {
    const state = clone.state
    // Execution launches with the Bot's current model and settings, not the few fields kept in state.
    const run = Promise.resolve().then(async () => execution.runClone({
      ...target(clone), bot: await members.bot(clone.botId) ?? clone.bot, project: botRoot(clone.bot), cwd: clone.cloneDir, resume: state === 'resuming' && !clone.noResume, origin: 'sweep',
      envOverrides: { THROUGHLINE_SESSION_KIND: 'clone', THROUGHLINE_CLONE_ID: clone.cloneId, THROUGHLINE_PROJECT_PATH: botRoot(clone.bot) },
      addendumPrompt: taskText(clone),
      initialPrompt: clone.reusePrompt ?? `Read ${taskFile(clone)} and follow it.`,
    })).then(() => null, error => error)
      .then(error => locked(() => outcome(clone, state, error)))
      .catch(error => log('launch outcome', error))
      .finally(() => launches.delete(clone.cloneId))
    launches.set(clone.cloneId, run)
  }

  // The bot, when a clone of it could be offered tasks now.
  const offerable = async botId => {
    const bot = await members.bot(botId)
    if (!bot || bot.terminalId && !bot.projectRoot || data.stopped || barred.has(botId)
      || busyClones(botId).some(clone => clone.state === 'settling' || RESERVATION.has(clone.state) || !keysOf(clone).length)) return null
    return bot
  }
  // Seat clones that hold no new clone back only once started (README §5.1); standby ones are judged apart.
  const busyClones = botId => all().filter(clone => clone.botId === botId && (LAUNCHED.has(clone.state) || RESERVATION.has(clone.state) || clone.state === 'settling'))
  // Started: a key in progress, or confirmed and not ended. An unread key keeps the last answer.
  const started = clone => clone.state !== 'settling' && !RESERVATION.has(clone.state) && Object.values(clone.keys).some(key => key.live ?? key.confirmed)
  const wake = clone => {
    if (clone.state !== 'standby') return
    delete clone.idleSince
    Object.assign(clone, { turns: 0, turnsSinceLaunch: 0, reminders: 0 })
    move(clone, 'WOKEN')
  }
  const waiting = clone => clone.state === 'standby' && !keysOf(clone).length
  const standbys = botId => all().filter(clone => clone.botId === botId && waiting(clone)).sort((a, b) => b.idleSince - a.idleSince)
  // The warmest standby clone that can take a turn now.
  const reusable = async bot => {
    for (const clone of standbys(bot.id)) {
      // A seat that cannot be read is not reused; it must not make held() unavailable.
      if (clone.bot.harness === bot.harness && idleTurn(await execution.cloneStatus(target(clone)).catch(() => ({}))) && waiting(clone)) return clone
    }
    return null
  }
  const backedOff = (botId, taskKey) => data.spawns[botId]?.backoff[taskKey]?.until > now()

  // Once per Bot per sweep, before the nudge skips. No chart read and no wait for a sweep.
  const held = async ({ botId, readyKeys, drawingKeys = [], inProgressCloneTasks = [] }) => {
    // A bind that never arrived is repaired from the holder the chart shows.
    for (const { taskKey, sessionName } of inProgressCloneTasks) {
      const clone = launched(sessionName)
      if (clone?.botId === botId && !leaseFor(taskKey)) {
        clone.keys[taskKey] = { boundAt: now() }
        keyStep(clone, taskKey, 'CONFIRM')
        clone.everStarted = true
        wake(clone)
      }
    }
    // A task that left ready starts over.
    const backoff = data.spawns[botId]?.backoff ?? {}
    // A reserved task is in progress for a moment; its step must survive a launch that is then refused.
    for (const key of Object.keys(backoff)) if (!readyKeys.includes(key) && !leaseFor(key)) delete backoff[key]
    const bot = await offerable(botId)
    const open = bot ? readyKeys.filter(key => !drawingKeys.includes(key) && !leaseFor(key) && !backedOff(botId, key)) : []
    const keys = [...new Set([...readyKeys, ...inProgressCloneTasks.map(task => task.taskKey)])]
    await save()
    return {
      available: true,
      heldTaskKeys: keys.filter(key => HELD.has(leaseFor(key)?.state)),
      leasedTaskKeys: all().filter(clone => clone.botId === botId && !LEASE_FREE.has(clone.state)).flatMap(keysOf),
      openKeys: open,
    }
  }

  const dispatch = ({ botId, mainRunning, allowSpawn = true, nudgePrompt = '', readyTasks }) => locked(async () =>
    ({ spawnedCloneId: mainRunning === true && allowSpawn ? await spawn(botId, nudgePrompt, readyTasks) : null }))

  // Unified on-demand launch port (README §11) for busy-seat DM offload and manual spawn_clone.
  const launch = input => locked(async () => {
    const { botId, callerSession, origin, mode, task, adhoc, reportBack = false, dmOffload } = input ?? {}
    if (isCloneOrForkSession(callerSession)) throw cloneError('CLONE_RECURSION_REFUSED')
    if (typeof botId !== 'string' || !botId || !['dm_offload', 'manual'].includes(origin) || !['task', 'adhoc'].includes(mode)) throw cloneError('CLONE_LAUNCH_INVALID')
    if (origin === 'dm_offload' ? !dmOffload?.deliveryId : Boolean(dmOffload)) throw cloneError('CLONE_LAUNCH_INVALID')
    if (data.stopped) throw cloneError('AI_STOPPED')
    if (barred.has(botId)) throw cloneError('BOT_REMOVING')
    const bot = await members.bot(botId)
    if (!bot || bot.terminalId && !bot.projectRoot) throw cloneError('BOT_NOT_FOUND')

    let taskKey, title, prompt, planKey = null
    if (mode === 'task') {
      if (!task?.project || !task?.plan || !task?.task) throw cloneError('CLONE_LAUNCH_INVALID')
      taskKey = `${task.project}/${task.plan}/${task.task}`
      title = task.title ?? task.task
      prompt = task.note ?? ''
      if (leaseFor(taskKey)) throw cloneError('TASK_LEASED_TO_CLONE')
    } else {
      if (!adhoc?.requestId || !adhoc?.title || !adhoc?.prompt) throw cloneError('CLONE_LAUNCH_INVALID')
      planKey = adhocPlanKey(origin, adhoc.requestId)
      taskKey = `${botId}/${planKey}/run`
      title = adhoc.title
      prompt = adhoc.prompt
      const existing = leaseFor(taskKey)
      if (existing) return { accepted: true, cloneId: existing.cloneId, sessionName: existing.sessionName, taskKey, reused: true, adhocPlan: true }
    }

    for (const clone of standbys(botId)) {
      if (moved(clone, bot)) await leaveMoved(clone)
      else if (clone.bot.harness !== bot.harness) await retire(clone, 'harness_changed')
    }
    const warm = await reusable(bot)
    if (!warm && bot.terminalId) {
      const probe = await workspace.probe({ botId })
        .catch(error => ({ ready: false, reason: error.code === 'SEAT_CLONES_IPC_INVALID' ? 'unsupported' : 'unreachable' }))
      if (!probe?.ready) throw Object.assign(cloneError('CLONE_PROBE_FAILED'), { reason: probe?.reason ?? 'unreachable' })
    }

    let clone = warm && waiting(warm) ? warm : null
    const reused = Boolean(clone)
    if (clone) {
      clone.reuseIdleSince = clone.idleSince
      move(clone, 'RESERVE')
    } else {
      const cloneId = newId()
      clone = {
        cloneId, number: freeNumber(botId), botId, sessionName: cloneSessionName(botId, cloneId),
        cloneDir: pathIn(bot, botRoot(bot), 'work', '.clones', cloneId),
        bot: { id: bot.id, project: bot.project, harness: bot.harness, ...(bot.terminalId && { terminalId: bot.terminalId, projectRoot: bot.projectRoot }) },
        prompt, keys: {}, dropped: [], offered: [taskKey], ...restAssignment(),
        state: 'reserving', startedAt: now(), turnIds: [],
      }
      data.clones[cloneId] = clone
    }
    clone.task = { taskKey, title, ...(mode === 'adhoc' ? { prompt, adhocPlan: true, planKey } : {}) }
    clone.reserved = true
    clone.offered = [taskKey]
    clone.prompt = prompt
    if (mode === 'adhoc') { clone.adhocPlan = { botId, planKey, archived: false }; clone.adhocArchived = false }
    clone.reportBack = { enabled: Boolean(reportBack), origin, taskKey, outcome: null, pending: false, sent: false }
    if (origin === 'dm_offload') clone.dmOffload = { deliveryId: dmOffload.deliveryId, taskKey, returned: false, pending: false }
    await save()

    let answer
    try {
      answer = mode === 'adhoc'
        ? await lattice.taskCreateAdhoc({ botId, planKey, title, prompt, sessionName: clone.sessionName })
        : await lattice.taskStart({ botId, sessionName: clone.sessionName, taskKey })
    } catch (error) {
      log(mode === 'adhoc' ? 'tasks.createAdhoc' : 'tasks.start', clone.cloneId, error.code ?? error.message)
      if (portAbsent(error)) {
        await abandon(clone)
        throw cloneError('SEAT_CLONES_UNAVAILABLE')
      }
      return { accepted: true, cloneId: clone.cloneId, sessionName: clone.sessionName, taskKey, reused, adhocPlan: mode === 'adhoc' }
    }
    if (!answer?.started) {
      if (answer?.refused) {
        log(mode === 'adhoc' ? 'tasks.createAdhoc refused' : 'tasks.start refused', clone.cloneId, taskKey, answer.refused)
        await abandon(clone)
        throw Object.assign(cloneError('TASK_NOT_STARTABLE'), { reason: answer.refused })
      }
      return { accepted: true, cloneId: clone.cloneId, sessionName: clone.sessionName, taskKey, reused, adhocPlan: mode === 'adhoc' }
    }
    const launchedId = await proceed(clone, prompt)
    if (!launchedId) throw cloneError(stopping(clone) ? 'AI_STOPPED' : 'CLONE_LAUNCH_FAILED')
    return { accepted: true, cloneId: clone.cloneId, sessionName: clone.sessionName, taskKey, reused, adhocPlan: mode === 'adhoc' }
  })

  const spawn = async (botId, prompt, readyTasks) => {
    const bot = await offerable(botId)
    if (!bot) return null
    // A seat launched with another harness than the Bot now has is not reused, nor one on a terminal the Bot has left.
    for (const clone of standbys(botId)) {
      if (moved(clone, bot)) await leaveMoved(clone)
      else if (clone.bot.harness !== bot.harness) await retire(clone, 'harness_changed')
    }
    const warm = await reusable(bot)
    const candidates = readyTasks.filter(task => !leaseFor(task.taskKey) && !backedOff(botId, task.taskKey))
    if (!candidates.length) return null
    // A bind or confirm during the read below marks its key again, and that key then keeps its own answer.
    for (const clone of busyClones(botId)) for (const key of Object.values(clone.keys)) touched.delete(key)
    const states = await taskStates([...new Set([...candidates.flatMap(task => [task.taskKey, ...task.conflict?.conflictsWith ?? []]),
      ...busyClones(botId).flatMap(keysOf)])])
    const busy = busyClones(botId)
    for (const clone of busy) readKeys(clone, states)
    if (!busy.every(started)) return null
    const demand = candidates.filter(task => {
      const state = states[task.taskKey]
      return state?.status === 'ready' && state.holderSession == null
        && !task.conflict?.conflictsWith?.some(key => leaseFor(key) || states[key]?.status === 'in-progress')
    })
    if (!demand.length) return null
    const offered = demand.map(task => task.taskKey)
    // A lock-free bind may have taken the standby clone during the reads above.
    if (warm && waiting(warm)) return reserve(warm, demand, prompt)
    // A standby clone is itself a seat without a task: none is created beside it.
    if (all().some(clone => clone.botId === botId && clone.state === 'standby')) return null
    if (bot.terminalId) {
      // Asked before any task is started (README §10.3). An old Body does not know the effect.
      const probe = await workspace.probe({ botId })
        .catch(error => ({ ready: false, reason: error.code === 'SEAT_CLONES_IPC_INVALID' ? 'unsupported' : 'unreachable' }))
      if (!probe?.ready) {
        log('probe', botId, probe?.reason)
        return null
      }
    }
    const cloneId = newId()
    const clone = {
      cloneId, number: freeNumber(botId), botId, sessionName: cloneSessionName(botId, cloneId),
      cloneDir: pathIn(bot, botRoot(bot), 'work', '.clones', cloneId),
      bot: { id: bot.id, project: bot.project, harness: bot.harness, ...(bot.terminalId && { terminalId: bot.terminalId, projectRoot: bot.projectRoot }) },
      prompt, keys: {}, dropped: [], offered, ...restAssignment(),
      state: 'reserving', startedAt: now(), turnIds: [],
    }
    data.clones[cloneId] = clone
    return reserve(clone, demand, prompt)
  }

  // No process and no send before an accepted start: the clone record is saved, then the tasks are tried in order.
  const reserve = async (clone, demand, prompt) => {
    if (clone.state === 'standby') {
      clone.reuseIdleSince = clone.idleSince
      move(clone, 'RESERVE')
    }
    const unavailable = new Set()
    for (const { taskKey, title } of demand) {
      const project = taskKey.split('/')[0]
      if (unavailable.has(project)) continue
      clone.task = { taskKey, title }
      clone.reserved = true
      await save()
      let answer
      try { answer = await lattice.taskStart({ botId: clone.botId, sessionName: clone.sessionName, taskKey }) }
      catch (error) {
        log('tasks.start', clone.cloneId, error.code ?? error.message)
        if (portAbsent(error)) {
          delete clone.task
          delete clone.reserved
          clone.offered = demand.map(task => task.taskKey)
          return proceed(clone, prompt)
        }
      }
      if (answer?.started) return proceed(clone, prompt)
      // Unknown: never asked again. The sweep reads the chart and settles it (settleReservation).
      if (!answer?.refused) return clone.cloneId
      log('tasks.start refused', clone.cloneId, taskKey, answer.refused)
      // Not about the task: its chart's next one would wait in the same queue, past the dispatch deadline.
      if (answer.refused === 'LATTICE_UNAVAILABLE') unavailable.add(project)
      keyStep(clone, taskKey, 'UNBIND')
    }
    await abandon(clone)
    return null
  }
  // Nothing is held: a new record goes, a standby clone returns with its old idle time.
  const abandon = async clone => {
    // The task stays on a new record: if the folder removal fails, the sweep needs it to come here again.
    if (clone.reuseIdleSince === undefined) {
      clone.discarding = true
      return discard(clone)
    }
    clone.idleSince = clone.reuseIdleSince
    delete clone.task
    delete clone.reserved
    delete clone.reuseIdleSince
    delete clone.heldBack
    move(clone, 'REUSE_REFUSED')
    if (clone.forced) return retire(clone, 'stopped')
    arm(clone)
  }
  // The start is settled (or there is no start port): launch a new seat, or send to the standby one.
  const proceed = async (clone, prompt) => {
    if (clone.task) {
      clone.keys[clone.task.taskKey] ??= { boundAt: now() }
      keyStep(clone, clone.task.taskKey, 'CONFIRM')
      clone.everStarted = true
      clone.offered = [clone.task.taskKey]
      if (stopping(clone)) { await release(clone, 'stopped'); return null }
    }
    if (clone.reuseIdleSince !== undefined) return reuse(clone, prompt)
    move(clone, 'RESERVED')
    await save()
    try { await files(clone, 'createWorkspace', taskText(clone)) }
    catch (error) {
      log('workspace', error)
      if (clone.reserved) await release(clone, 'workspace_failed')
      else await discard(clone)
      return null
    }
    launchSeat(clone)
    return clone.cloneId
  }

  // A launch or send that certainly never happened: the start is taken back, then the record goes or stands by.
  // The account's usage limit (README §5.2): execution refuses every further input until the reset, days away for a weekly
  // limit, so the clone is folded and its tasks go back to pending; the next clone takes whatever login is usable then.
  const limited = error => error?.code === 'BOT_RATE_LIMIT_WAIT'
  const giveUpAtLimit = async clone => {
    giveUp(clone, 'usage_limit')
    await phaseOne(clone)
  }
  // True once the clone holds none of its tasks on the chart; anything less sure is asked again by the sweep.
  const returnTasks = async clone => {
    for (const taskKey of keysOf(clone)) {
      let answer
      try { answer = await lattice.taskRelease({ botId: clone.botId, sessionName: clone.sessionName, taskKey, reason: 'the seat clone stopped at the account usage limit' }) }
      catch (error) {
        log('tasks.release', clone.cloneId, error.code ?? error.message)
        // lattice was rolled back: the fold and its note still free the lease.
        return portAbsent(error)
      }
      if (!answer?.released && answer?.refused !== 'TASK_NOT_HELD_BY_SESSION') return false
    }
    holdBack(clone.botId, keysOf(clone))
    return true
  }

  const release = async (clone, reason) => {
    clone.releaseReason = reason
    clone.releaseResumed = clone.state === 'resuming'
    move(clone, 'RELEASE')
    await save()
    await giveBack(clone)
  }
  const giveBack = async clone => {
    const { taskKey } = clone.task
    let answer
    try { answer = await lattice.taskRelease({ botId: clone.botId, sessionName: clone.sessionName, taskKey, reason: clone.releaseReason }) }
    catch (error) {
      log('tasks.release', clone.cloneId, error.code ?? error.message)
      if (!portAbsent(error)) return
      // lattice was rolled back under an open release: folding frees the lease and notes the task.
      delete clone.reserved
      fold(clone, clone.releaseReason)
      return phaseOne(clone)
    }
    if (!answer?.released && answer?.refused !== 'TASK_NOT_HELD_BY_SESSION') return
    keyStep(clone, taskKey, 'END')
    // Once per release: a folder that cannot be removed yet brings the sweep here again.
    if (!clone.heldBack) holdBack(clone.botId, [taskKey])
    clone.heldBack = true
    const { releaseReason, releaseResumed } = clone
    // C4 + C5(3): on spawn/send refusal, notify DM handback / reportBack, then archive adhoc plan before abandoning.
    if (!releaseResumed && releaseReason !== 'gone') {
      await finalizeAssignment(clone, { outcome: releaseReason === 'stopped' ? 'stopped' : 'retracted', reason: releaseReason ?? 'spawn_failed' })
    }
    // A resumed seat may have left work behind, and a gone seat cannot stand by: both are captured.
    if (releaseResumed || releaseReason === 'gone') {
      delete clone.reserved
      fold(clone, releaseReason)
      return phaseOne(clone)
    }
    await abandon(clone)
  }

  // standby -> reserving -> running: the same seat takes the next task. The send runs outside the lock, like a launch.
  const reuse = async (clone, prompt) => {
    const idleSince = clone.reuseIdleSince
    Object.assign(clone, { prompt, reusePrompt: [reuseText(worktreeCommand(clone)), assignedText(clone.task) ?? prompt].filter(Boolean).join('\n\n'), warm: false }, restAssignment())
    clone.everStarted = Boolean(clone.task)
    delete clone.idleSince
    move(clone, 'RESERVED', { reused: true })
    await save()
    // CLONE_TASK.md carries this assignment too.
    await files(clone, 'createWorkspace', taskText(clone)).catch(error => log('workspace', error))
    const send = Promise.resolve().then(() => execution.sendClone(clone.sessionName, clone.reusePrompt, { origin: 'sweep' }))
      .then(() => null, error => error)
      .then(error => locked(() => reuseOutcome(clone, idleSince, error)))
      .catch(error => log('reuse', error))
      .finally(() => sends.delete(clone.cloneId))
    sends.set(clone.cloneId, send)
    return clone.cloneId
  }
  // An unknown effect stays running; the idle nudge sends the same text again.
  const reuseOutcome = async (clone, idleSince, error) => {
    if (data.clones[clone.cloneId] !== clone) return
    if (clone.state !== 'running') return
    sends.delete(clone.cloneId)
    // A turn that ended while the send was in flight was left to this.
    if (!error) {
      delivered(clone)
      return clone.turns ? settleNow(clone) : undefined
    }
    log('reuse', clone.cloneId, error.code ?? error.message)
    if (clone.reserved) {
      if (error.code === 'CLONE_GONE') return release(clone, 'gone')
      if (error.effect === 'not_started' || SEND_REFUSED.has(error.code)) return release(clone, 'send_refused')
      return
    }
    delete clone.reuseIdleSince
    if (keysOf(clone).length) return
    if (error.code === 'CLONE_GONE') {
      fold(clone, 'gone')
      await phaseOne(clone)
    } else if (error.effect === 'not_started' || SEND_REFUSED.has(error.code)) {
      clone.idleSince = idleSince
      clone.offered = []
      move(clone, 'REUSE_REFUSED')
      arm(clone)
    }
  }

  // Standby teardown: the normal fold, which returns to standby if a turn began meanwhile.
  const retire = async (clone, reason) => {
    clone.warm = true
    if (reason === 'stopped') clone.forced = true
    fold(clone, reason)
    await phaseOne(clone)
  }
  const standbyStep = async clone => {
    if (data.clones[clone.cloneId] !== clone || clone.state !== 'standby' || barred.has(clone.botId)) return
    // bind no longer wakes a standby clone, so a bind whose write never landed expires here too.
    for (const [taskKey, key] of Object.entries(clone.keys)) if (now() - key.boundAt >= UNCONFIRMED_MS) keyStep(clone, taskKey, 'EXPIRE')
    if (!waiting(clone)) return
    const status = await execution.cloneStatus(target(clone))
    if (!waiting(clone)) return
    if (data.stopped) return retire(clone, 'stopped')
    if (status.state === 'absent') return retire(clone, 'standby_expired')
    // The clock does not run out while a turn works or cannot be read.
    if (idleTurn(status) && now() - clone.idleSince >= IDLE_STANDBY_MS) return retire(clone, 'standby_expired')
  }

  // Not clean: the normal fold redoes it with the writers stopped.
  const bail = async (clone, merged) => {
    if (merged) {
      delete clone.result
      Object.assign(clone, { recycling: false, noted: [], forced: true })
    }
    delete clone.manifest
    fold(clone, clone.reason)
    await phaseOne(clone)
  }
  const stopping = clone => clone.forced || data.stopped || barred.has(clone.botId)
  // Immediate integration with the seat kept alive (README §6.1). Every doubt folds.
  const settle = async clone => {
    if (barred.has(clone.botId)) return
    if (clone.recycling) return recycle(clone)
    let merged = false
    // Step 8 releases only these; a late confirm that adds a key meanwhile keeps its lease.
    clone.settled = { keys: keysOf(clone), dropped: [...clone.dropped] }
    try {
      if (stopping(clone)) return bail(clone, false)
      const turns = finished.get(clone.cloneId) ?? 0
      const began = status => status.turn === 'working' || (finished.get(clone.cloneId) ?? 0) !== turns
      const backToRunning = () => { delete clone.manifest; move(clone, 'TURN_BEGAN') }
      const commands = await members.cancelClone({ ownerId: clone.botId, cloneId: clone.cloneId })
      const before = await execution.cloneStatus(target(clone))
      if (began(before)) return backToRunning()
      if (commands.stopConfirmed !== true || !idleTurn(before)) return bail(clone, false)
      // A failed capture is judged only after the turn check: a turn may be why it failed.
      const manifest = await files(clone, 'captureReadOnly').catch(error => {
        if (unreachable(clone, error)) throw error
        log('capture', error)
        return null
      })
      const after = await execution.cloneStatus(target(clone))
      if (began(after)) return backToRunning()
      if (!manifest || !idleTurn(after) || manifest.worktrees.some(record => record.dirty) || workspace.retained(manifest) || stopping(clone)) return bail(clone, false)
      clone.manifest = manifest
      merged = true
      const result = await integration(clone)
      if (failed(result)) return bail(clone, true)
      clone.result = result
      if (!await writeNotes(clone) || !await finalizeAssignment(clone) || stopping(clone)) return bail(clone, true)
      clone.recycling = true
      await save()
    } catch (error) {
      log('settle', clone.cloneId, error)
      // Every step repeats safely: a terminal that did not answer is asked again by the sweep.
      if (unreachable(clone, error)) return
      return bail(clone, merged)
    }
    await recycle(clone)
  }
  const recycle = async clone => {
    // Named protection: nothing writes into a project that is being deleted.
    if (barred.has(clone.botId)) return
    try { await files(clone, 'recycle', { manifest: clone.manifest }) }
    catch (error) {
      log('recycle', clone.cloneId, error)
      if (unreachable(clone, error)) return
      return bail(clone, true)
    }
    const settled = clone.settled
    // A reply that arrives after the standby teardown still names what this clone worked on.
    clone.pastTaskKeys = [...new Set([...clone.pastTaskKeys ?? [], ...settled.keys])]
    for (const key of settled.keys) keyStep(clone, key, 'END')
    clone.dropped = clone.dropped.filter(key => !settled.dropped.includes(key))
    for (const field of ['manifest', 'result', 'refusedAt', 'reason', 'reusePrompt', 'settled', 'task', 'reserved', 'heldBack', 'reuseIdleSince', 'releaseReason', 'releaseResumed', 'adhocPlan', 'adhocArchived', 'reportBack', 'dmOffload']) delete clone[field]
    Object.assign(clone, { noted: [], handedBack: [], offered: [], complete: false, recycling: false }, restAssignment())
    const keys = keysOf(clone).length
    if (keys) clone.everStarted = true
    else clone.idleSince = now()
    move(clone, 'RECYCLED', { keys })
    if (!keys) arm(clone)
  }

  // Kills the clone's own commands and its session; both must be confirmed before anything is captured.
  const stopWriters = async (clone, force) => {
    const commands = await members.cancelClone({ ownerId: clone.botId, cloneId: clone.cloneId })
    const session = await execution.stopClone(target(clone), { force })
    return { commands: commands.stopConfirmed === true, session: session.result === 'absent' }
  }

  const phaseOne = async clone => {
    const stopEvent = clone.forced || data.stopped || barred.has(clone.botId)
    const force = stopEvent || now() - clone.foldAt >= FOLD_SETTLE_MS
    if (!stopEvent) {
      // A turn that began after the idle read goes back to running instead of being killed.
      const { turn } = await execution.cloneStatus(target(clone))
      if (turn === 'working' || (await execution.stopClone(target(clone), { force: false })).result === 'busy') {
        // No timer here: an expired clone would fire at once again. The turn end and the tick bring it back.
        return move(clone, 'TURN_BEGAN', { warm: clone.warm })
      }
    }
    const stopped = await stopWriters(clone, force)
    if (!stopped.commands || !stopped.session) return
    clone.writersStopped = true
    // A Bot being removed: nothing writes into a project that is being deleted.
    if (barred.has(clone.botId)) return
    if (clone.reason === 'usage_limit' && !await returnTasks(clone)) return
    try { clone.manifest = await files(clone, 'capture') }
    catch (error) {
      log('capture', error)
      return unreachable(clone, error) ? undefined : keep(clone, 'capture_failed')
    }
    if (holdsNothing(clone) && !workspace.hasArtifacts(clone.manifest)) return move(clone, 'NOTHING_TO_KEEP')
    move(clone, 'CAPTURED')
    await integrate(clone)
  }

  // A branch left without the workspace's own reason was never offered for merging (mergeable).
  const whyLeft = (clone, record) => {
    if (record.outcome !== 'left') return ''
    if (record.reason) return `: ${record.reason}`
    if (mergeable(clone)) return ''
    return clone.complete !== true || clone.dropped.length ? ': not every task of the clone was finished' : ": Lattice did not verify the independence of the clone's tasks"
  }
  const noteText = clone => [
    `Clone ${clone.number} (${clone.cloneId}) ${clone.state === 'settling' ? 'integrated' : 'folded'}: ${clone.reason}.`,
    clone.reason === 'usage_limit' ? 'The account reached its usage limit, so this step was given back to pending. Take it up from the branch named here, if any.' : '',
    clone.state === 'kept' ? `KEPT, not merged: ${clone.keptReason}. Workspace intact at ${clone.cloneDir}${clone.bot.terminalId ? ` on terminal ${clone.bot.terminalId}` : ''}.` : '',
    ...(clone.result?.worktrees ?? clone.manifest?.worktrees ?? []).map(record => record.outcome === 'unchanged' ? ''
      : record.outcome === 'merged' ? `Merged ${record.branch} ${record.head} into ${record.target}.`
        : `Left on branch ${record.on ?? record.branch} ${record.head}${record.outcome === 'conflict' ? ` (conflicts with ${record.target})` : ''}${whyLeft(clone, record)}.`),
    clone.manifest ? `Deliverables: ${outFolder(clone)} (if any).` : '',
    clone.state !== 'kept' && clone.manifest && workspace.keepsFolder(clone.manifest) ? `Folder retained (repositories or unreadable worktrees inside), remove them after taking the files: ${clone.cloneDir}` : '',
    clone.state !== 'kept' && clone.manifest && !workspace.keepsFolder(clone.manifest) && workspace.looseFiles(clone.manifest).length
      ? `Loose files of the folder move to ${pathIn(clone.bot, outFolder(clone), 'left')}.` : '',
    clone.bot.terminalId
      ? `Record: throughline detail --clone ${clone.cloneId} --bot ${clone.botId} on the server, or throughline detail --clone ${clone.cloneId} in ${clone.bot.projectRoot} on the terminal.`
      : `Record: throughline detail --clone ${clone.cloneId}`,
  // tasks.note takes at most 8000 characters; a longer text would be refused on every retry.
  ].filter(Boolean).join('\n').slice(0, 8000)

  // One note per task, remembered per key so a retry never repeats an accepted one. False = try again next tick.
  const writeNotes = async clone => {
    clone.noted ??= []
    for (const taskKey of [...keysOf(clone), ...clone.dropped]) {
      if (clone.noted.includes(taskKey)) continue
      try { await lattice.taskNote({ botId: clone.botId, taskKey, text: noteText(clone) }) }
      catch (error) {
        log('tasks.note', clone.cloneId, error.code ?? error.message)
        if (error.permanent !== true) return false
      }
      clone.noted.push(taskKey)
    }
    return true
  }
  // C5(1): force reportBack whenever an adhoc clone leaves unmerged commits, non-empty out/, artifacts, or incomplete state.
  const hasUnmergedOrOut = clone => {
    const worktrees = clone.result?.worktrees ?? clone.manifest?.worktrees ?? []
    const unmerged = worktrees.some(record => record.outcome === 'left' || record.outcome === 'conflict' || record.outcome === 'refused'
      || (record.outcome !== 'merged' && record.outcome !== 'unchanged' && (record.dirty || record.dirtyPreserved || (record.commits?.length ?? 0) > 0)))
    const hasFiles = Boolean(clone.manifest && (workspace.hasArtifacts(clone.manifest) || clone.manifest.outFiles?.length))
    return unmerged || hasFiles || Boolean(clone.result?.retained) || clone.complete !== true
  }
  const assignmentOutcome = (clone, override) => {
    if (override) return override
    if (clone.state === 'kept') return 'kept'
    if (clone.reason === 'usage_limit') return 'usage_limit'
    if (clone.reason === 'stopped') return 'stopped'
    return clone.complete === true ? 'done' : 'retracted'
  }
  // C4 + C5(3): strict order after writeNotes: deliverCloneReport / returnOffloadedDm -> taskArchiveAdhoc.
  const finalizeAssignment = async (clone, { outcome: override, reason } = {}) => {
    let ok = true
    const outcome = assignmentOutcome(clone, override)
    const shouldReport = Boolean(clone.reportBack && !clone.reportBack.sent
      && (clone.reportBack.enabled || (clone.adhocPlan && hasUnmergedOrOut(clone))))
    if (shouldReport) {
      clone.reportBack.outcome ??= outcome
      clone.reportBack.pending = true
      const evidence = Object.values(clone.keys).map(key => key.evidence).filter(Boolean).join('\n') || null
      try {
        await conversation.deliverCloneReport({
          botId: clone.botId, cloneId: clone.cloneId, cloneNumber: clone.number,
          taskKey: clone.reportBack.taskKey, outcome: clone.reportBack.outcome,
          evidence, summary: noteText(clone), note: reason ?? clone.reason ?? null,
        })
        clone.reportBack.sent = true
        clone.reportBack.pending = false
      } catch (error) {
        log('deliverCloneReport', clone.cloneId, error.code ?? error.message)
        if (PERMANENT_DELIVERY.has(error?.code) || error?.permanent === true) clone.reportBack.pending = false
        else ok = false
      }
    }
    // C4: fire returnOffloadedDm on EVERY non-done terminal exit of a dm_offload clone.
    if (clone.dmOffload && !clone.dmOffload.returned && outcome !== 'done') {
      clone.dmOffload.pending = true
      try {
        await conversation.returnOffloadedDm({
          botId: clone.botId, cloneId: clone.cloneId, deliveryId: clone.dmOffload.deliveryId,
          taskKey: clone.dmOffload.taskKey, reason: reason ?? clone.reason ?? outcome,
          note: noteText(clone),
        })
        clone.dmOffload.returned = true
        clone.dmOffload.pending = false
      } catch (error) {
        log('returnOffloadedDm', clone.cloneId, error.code ?? error.message)
        if (PERMANENT_DELIVERY.has(error?.code) || error?.permanent === true) clone.dmOffload.pending = false
        else ok = false
      }
    }
    if (!ok) return false
    if (clone.adhocPlan && !clone.adhocArchived) {
      try {
        const answer = await lattice.taskArchiveAdhoc({ botId: clone.adhocPlan.botId, planKey: clone.adhocPlan.planKey })
        if (!answer?.archived && !answer?.refused) return false
        clone.adhocPlan.archived = true
        clone.adhocArchived = true
      } catch (error) {
        log('tasks.archiveAdhoc', clone.cloneId, error.code ?? error.message)
        if (!portAbsent(error) && error?.permanent !== true) return false
        clone.adhocPlan.archived = true
        clone.adhocArchived = true
      }
    }
    return true
  }
  const keep = async (clone, reason) => {
    clone.keptReason = reason
    clone.retries = 0
    clone.retryAt = now() + RETRY_MS[0]
    move(clone, 'KEEP')
    if (await writeNotes(clone)) await finalizeAssignment(clone, { outcome: 'kept', reason })
  }
  // Merge only finished work whose independence Lattice itself verified (§6 Step 2).
  const mergeable = clone => clone.complete === true && !clone.dropped.length && Object.values(clone.keys).every(key => key.verified)
  const integration = clone => files(clone, 'integrate', { manifest: clone.manifest ?? null, merge: mergeable(clone) })
  const failed = result => result.worktrees.find(record => record.outcome === 'conflict' || record.outcome === 'refused')?.outcome
  const integrate = async clone => {
    if (barred.has(clone.botId)) return
    if (!clone.result) {
      let result
      try { result = await integration(clone) }
      catch (error) {
        // On a terminal a failure that is not about reach repeats on every sweep: keep the work and release the lease.
        if (!clone.bot.terminalId || unreachable(clone, error)) throw error
        log('integrate', clone.cloneId, error)
        return keep(clone, 'integrate_failed')
      }
      const conflict = result.worktrees.some(record => record.outcome === 'conflict')
      if (!conflict && failed(result)) {
        clone.refusedAt ??= now()
        if (now() - clone.refusedAt < REFUSED_MS) return
      }
      clone.result = result
      if (failed(result)) return keep(clone, conflict ? 'conflict' : 'refused')
    }
    if (await writeNotes(clone) && await finalizeAssignment(clone)) move(clone, 'INTEGRATED')
  }
  // A real failure, lease-free: leaves once the merge goes through or whoever resolved it removed the folder.
  const retry = async clone => {
    if (barred.has(clone.botId)) return
    const noted = await writeNotes(clone)
    if (noted) await finalizeAssignment(clone, { outcome: 'kept', reason: clone.keptReason })
    // While the member is elsewhere nothing is merged.
    if (moved(clone, await members.bot(clone.botId).catch(() => null))) return
    const due = clone.keptReason !== 'capture_failed' && now() >= clone.retryAt
    // Between retries only a removed folder is looked for: without a manifest nothing is merged.
    if (due) clone.retryAt = now() + RETRY_MS[Math.min(++clone.retries, RETRY_MS.length - 1)]
    const result = await files(clone, 'integrate', due ? { manifest: clone.manifest, merge: mergeable(clone) } : {})
    if (!result || !noted || !result.gone && failed(result)) return
    clone.result = result
    move(clone, 'INTEGRATED')
  }

  // The fold trigger and the nudge need every bound task known; unknown changes nothing.
  const allKnown = (clone, states) => Object.entries(clone.keys)
    .every(([taskKey, key]) => !touched.has(key) && states[taskKey] && states[taskKey] !== 'unknown')
  const readKeys = (clone, states) => {
    for (const [taskKey, key] of Object.entries(clone.keys)) {
      const task = states[taskKey]
      if (touched.has(key) || !task || task === 'unknown') continue
      if (task.status === 'in-progress' && task.holderSession != null && task.holderSession !== clone.sessionName) {
        keyStep(clone, taskKey, 'END')
        clone.dropped.push(taskKey)
        continue
      }
      if (task.holderSession === clone.sessionName || task.status !== 'ready') { keyStep(clone, taskKey, 'CONFIRM'); clone.everStarted = true }
      key.live = task.status === 'in-progress' || Boolean(key.confirmed) && !ended(key, task)
      if (task.evidence) key.evidence = task.evidence
    }
  }
  const foldIfOver = async (clone, states) => {
    const keys = Object.entries(clone.keys)
    if (!allKnown(clone, states) || (keys.length ? !keys.every(([taskKey, key]) => ended(key, states[taskKey])) : !clone.turns)) return false
    clone.handedBack = keys.filter(([taskKey, key]) => handedBack(key, states[taskKey])).map(([taskKey]) => taskKey)
    clone.complete = keys.length > 0 && keys.every(([taskKey]) => states[taskKey].status === 'done')
    const unbound = !keys.length
    if (unbound) backOff(clone)
    holdBack(clone.botId, clone.handedBack)
    const reason = clone.handedBack.length ? 'handed_back' : unbound ? 'unbound' : 'ended'
    // A live seat with finished tasks is integrated and kept; the others have nothing to keep warm.
    if (!unbound && clone.state === 'running') {
      clone.reason = reason
      move(clone, 'SETTLE')
      await settle(clone)
    } else {
      fold(clone, reason)
      await phaseOne(clone)
    }
    return true
  }
  const resume = clone => {
    move(clone, 'RESUME')
    if (clone.zeroTurnLaunches >= 3) return giveUp(clone, 'crash_loop')
    launchSeat(clone)
  }
  const nudge = async (clone, states) => {
    const keys = Object.entries(clone.keys)
    const open = keys.filter(([taskKey]) => states[taskKey].status === 'in-progress' && states[taskKey].openWait === 'none').map(([taskKey]) => taskKey)
    const returned = keys.some(([taskKey, key]) => !ended(key, states[taskKey]))
      ? keys.filter(([taskKey, key]) => handedBack(key, states[taskKey])).map(([taskKey]) => taskKey) : []
    const text = [
      open.length ? `Still open: ${open.join(', ')}. Continue, or record why it cannot continue.` : '',
      returned.length ? `Ready again and still yours: ${returned.join(', ')}. Run todo start to take it up, or say why not.` : '',
      (clone.reserved || !keys.length) && !clone.turns ? clone.reusePrompt ?? `Read ${taskFile(clone)} and follow it.` : '',
    ].filter(Boolean).join('\n')
    if (!text) return
    try { await execution.sendClone(clone.sessionName, text, { origin: 'sweep' }) }
    catch (error) {
      if (!limited(error)) throw error
      await giveUpAtLimit(clone)
    }
  }

  // A start whose answer was lost, or a child restart in between: the chart says whether this session holds the task.
  const settleReservation = async clone => {
    const { taskKey } = clone.task
    if (clone.keys[taskKey]) touched.delete(clone.keys[taskKey])
    const task = (await taskStates([taskKey]))[taskKey]
    // A bind or confirm during the read makes it stale: the next sweep reads again.
    if (!task || task === 'unknown' || touched.has(clone.keys[taskKey])) return
    if (task.status === 'in-progress') {
      if (task.holderSession === clone.sessionName) return proceed(clone, clone.prompt)
      if (task.holderSession == null) return
    }
    const key = clone.keys[taskKey]
    // Bound and still ready: the write may be on its way.
    if (key && !key.confirmed && task.status === 'ready' && now() - key.boundAt < UNCONFIRMED_MS) return
    keyStep(clone, taskKey, 'END')
    await abandon(clone)
  }

  // README §10.4: nothing on the old terminal is touched.
  const leaveMoved = async clone => {
    if (clone.state === 'folded') return move(clone, 'CLEANED')
    if (RESERVATION.has(clone.state)) {
      if (clone.task) {
        const answer = await lattice.taskRelease({ botId: clone.botId, sessionName: clone.sessionName, taskKey: clone.task.taskKey, reason: 'moved' })
        if (!answer?.released && answer?.refused !== 'TASK_NOT_HELD_BY_SESSION') return
        keyStep(clone, clone.task.taskKey, 'END')
      }
      return move(clone, 'NOT_STARTED')
    }
    if (clone.state === 'standby') return move(clone, 'MOVED')
    if (clone.state === 'spawning' && holdsNothing(clone)) return move(clone, 'NOT_STARTED')
    clone.reason = 'moved'
    return keep(clone, 'moved')
  }

  const step = async (clone, states) => {
    if (clone.state === 'reserving') return settleReservation(clone)
    if (clone.state === 'releasing') return giveBack(clone)
    if (WAITING.has(clone.state)) {
      readKeys(clone, states)
      if (launches.has(clone.cloneId)) return
      const { state } = await execution.cloneStatus(target(clone))
      if (state === 'live' || state === 'hibernated') { delivered(clone); return move(clone, 'LAUNCHED') }
      if (state !== 'absent') return
      if (await foldIfOver(clone, states)) return
      if (clone.state === 'spawning' && holdsNothing(clone)) return discard(clone)
      return resume(clone)
    }
    if (clone.state === 'running') {
      if (sends.has(clone.cloneId)) return
      readKeys(clone, states)
      const status = await execution.cloneStatus(target(clone))
      if (status.state === 'unknown') return
      const absent = status.state === 'absent'
      if (!absent && status.state !== 'hibernated' && status.turn !== 'idle') return
      // A binding whose write never landed is dropped.
      for (const [taskKey, key] of Object.entries(clone.keys)) {
        if (!touched.has(key) && states[taskKey]?.status === 'ready' && states[taskKey].holderSession == null && now() - key.boundAt >= UNCONFIRMED_MS) keyStep(clone, taskKey, 'EXPIRE')
      }
      if (await foldIfOver(clone, states)) return
      if (absent) return resume(clone)
      if (allKnown(clone, states)) await nudge(clone, states)
      return
    }
    if (clone.state === 'settling') return settle(clone)
    if (clone.state === 'standby') return standbyStep(clone)
    if (clone.state === 'folding_prepare') return phaseOne(clone)
    if (clone.state === 'integrating') return integrate(clone)
    if (clone.state === 'kept') return retry(clone)
    if (clone.state === 'folded') {
      if (barred.has(clone.botId)) return
      if (!await finalizeAssignment(clone)) return
      const { state } = await execution.cloneStatus(target(clone))
      if (state === 'unknown') return
      if (state !== 'absent') return execution.stopClone(target(clone), { force: true })
      const answer = await files(clone, 'reclaim')
      // A folder the manifest did not predict to stay: the note written at integrate did not say so.
      if (answer?.removed === false && !(clone.manifest && workspace.keepsFolder(clone.manifest))) {
        for (const taskKey of [...keysOf(clone), ...clone.dropped]) {
          try { await lattice.taskNote({ botId: clone.botId, taskKey, text: `Clone ${clone.number} (${clone.cloneId}) folder retained, ${answer.reason}: ${clone.cloneDir}` }) }
          catch (error) { if (error.permanent !== true) throw error }
        }
      }
      return move(clone, 'CLEANED')
    }
    if (clone.state === 'cleaned' && now() - clone.closedAt >= RETENTION_MS) delete data.clones[clone.cloneId]
  }

  const forget = botId => {
    data.answers = data.answers.filter(answer => answer.clone.botId !== botId)
    for (const clone of all()) if (clone.botId === botId) delete data.clones[clone.cloneId]
    delete data.spawns[botId]
    barred.delete(botId)
  }

  // Folders no record of any state owns (README §12.4). Runs beside the sweep lock; one folder at a time.
  let sweptAt = -Infinity, sweeping = null, reclaiming = null, draining = false
  const sweepOrphans = async () => {
    for (const { botId, cloneId } of await workspace.list()) {
      if (draining) return
      // Named protection: data loss. A record, a live seat or a Bot being removed leaves the folder alone.
      const owned = () => barred.has(botId) || Boolean(data.clones[cloneId])
      if (owned()) continue
      const done = (async () => {
        const bot = await members.bot(botId)
        if (!bot || bot.terminalId) return
        const seat = { bot: { id: bot.id, project: bot.project, harness: bot.harness }, cloneId, sessionName: cloneSessionName(botId, cloneId) }
        if ((await execution.cloneStatus(seat)).state !== 'absent' || owned()) return
        const answer = await workspace.reclaim(join(bot.project, 'work', '.clones', cloneId))
        if (answer?.removed === false) log('reclaim kept', cloneId, answer.reason)
      })().catch(error => log('reclaim', cloneId, error))
      reclaiming = { botId, done }
      await done
      reclaiming = null
    }
  }
  const sweepIfDue = () => {
    if (sweeping || draining || now() - sweptAt < SWEEP_EVERY_MS) return
    sweptAt = now()
    // A list that failed (old Body, restart) is asked again at the next tick.
    sweeping = sweepOrphans().catch(error => { sweptAt = -Infinity; log('sweepOrphans', error) }).finally(() => { sweeping = null })
  }

  const tick = () => locked(async () => {
    sweepIfDue()
    // A Bot deleted while the child was down never got removeBot. Only a positive null counts.
    for (const botId of new Set(all().map(clone => clone.botId))) {
      try { if (await members.bot(botId) === null) forget(botId) }
      catch (error) { log('members.bot', botId, error) }
    }
    let states = {}
    touched.clear()
    try { states = await taskStates([...new Set(all().filter(clone => LAUNCHED.has(clone.state)).flatMap(keysOf))]) }
    catch (error) { log('tasks.state', error) }
    for (const cloneId of new Set(data.answers.map(answer => answer.clone.cloneId))) flush(cloneId)
    // One clone's failure must not stop the sweep for the others; it is retried next time.
    down.clear()
    for (const clone of all()) {
      try {
        if (clone.bot.terminalId && !['kept', 'cleaned'].includes(clone.state) && moved(clone, await members.bot(clone.botId))) await leaveMoved(clone)
        else if (!down.has(clone.bot.terminalId)) await step(clone, states)
      } catch (error) { log('sweep', clone.cloneId, error) }
    }
  })

  // Called by lattice inside the chart lock, around todo start: memory and a save only, never behind a sweep.
  const bind = async ({ sessionName, taskKey, unjudged = false }) => {
    const clone = launched(sessionName)
    if (!clone) throw cloneError('CLONE_NOT_RUNNING')
    const holder = leaseFor(taskKey)
    if (holder && holder !== clone) throw cloneError('TASK_LEASED_TO_CLONE')
    // A standby clone wakes at confirm: a refused start leaves it with its idle time.
    const key = clone.keys[taskKey] ??= { confirmed: false, boundAt: now() }
    if (unjudged) key.unjudged = true
    touched.add(key)
    clone.dropped = clone.dropped.filter(item => item !== taskKey)
    await save()
    return { bound: true }
  }
  const confirm = async ({ sessionName, taskKey, verified }) => {
    const clone = all().find(item => item.sessionName === sessionName && !LEASE_FREE.has(item.state))
    if (!clone || (leaseFor(taskKey) ?? clone) !== clone) throw cloneError('CLONE_NOT_RUNNING')
    const key = clone.keys[taskKey] ??= { boundAt: now() }
    keyStep(clone, taskKey, 'CONFIRM')
    delete key.live
    if (verified === true) key.verified = true
    touched.add(key)
    clone.everStarted = true
    wake(clone)
    // For a reserved task the launch or send decides that (delivered).
    if (!clone.reserved) delete data.spawns[clone.botId]?.backoff[taskKey]
    await save()
    return { confirmed: true }
  }
  const unbind = async ({ sessionName, taskKey }) => {
    const clone = all().find(item => item.sessionName === sessionName)
    if (clone) keyStep(clone, taskKey, 'UNBIND')
    await save()
  }

  const onCloneTurn = ({ sessionName, turnId, outcome: result, answer, at }) => {
    // Marked on arrival: words that come after the answer are dropped, even while the answer waits for the lock.
    const said = talk.get(sessionName) ?? {}
    said.ended = turnId
    talk.set(sessionName, said)
    const known = all().find(item => item.sessionName === sessionName)
    if (known && !known.turnIds.includes(turnId)) finished.set(known.cloneId, (finished.get(known.cloneId) ?? 0) + 1)
    const count = clone => {
    clone.turnIds = [...clone.turnIds, turnId].slice(-50)
    // Any finished turn counts for the fold; only a completed one breaks a crash loop.
    clone.turns++
    delivered(clone)
    if (result !== 'completed') return
    clone.turnsSinceLaunch++
    clone.zeroTurnLaunches = 0
    if (!answer) return
    clone.answer = answer
    data.answers.push({ sessionName, clone: { botId: clone.botId, cloneId: clone.cloneId, number: clone.number },
      turn: { turnId, kind: 'answer', seq: 1, text: answer, at } })
    flush(clone.cloneId)
    }
    return locked(async () => {
      const clone = all().find(item => item.sessionName === sessionName)
      if (!clone || clone.turnIds.includes(turnId)) return
      count(clone)
      if (clone.state === 'standby') {
        clone.idleSince = now()
        move(clone, 'TURN_ENDED')
        arm(clone)
        // A stopped turn is the stop's to handle.
      } else if (result !== 'stopped') await settleNow(clone)
    })
  }
  // Integration starts when the turn ends; the tick is the backstop.
  const settleNow = async clone => {
    if (clone.state !== 'running' || !keysOf(clone).length || sends.has(clone.cloneId)) return
    for (const key of Object.values(clone.keys)) touched.delete(key)
    const states = await taskStates(keysOf(clone))
    const status = await execution.cloneStatus(target(clone))
    if (!idleTurn(status)) return
    readKeys(clone, states)
    if (keysOf(clone).length) await foldIfOver(clone, states)
  }

  const stopClones = async clones => {
    const unconfirmed = new Set()
    let commandsConfirmed = true
    for (const clone of clones) {
      if (clone.bot.terminalId && !['kept', 'cleaned'].includes(clone.state) && moved(clone, await members.bot(clone.botId).catch(() => null))) {
        await leaveMoved(clone)
        continue
      }
      // The merge and the notes are done: finish tidying, then stop the seat.
      if (clone.state === 'settling' && clone.recycling && !barred.has(clone.botId)) await recycle(clone)
      // Nothing was launched: the start is taken back (or read from the chart). A standby seat then stops below.
      if (RESERVATION.has(clone.state)) {
        clone.forced = true
        await step(clone, {})
        // Still open and the seat of a standby clone lives: stop it now, the sweep finishes the release.
        if (RESERVATION.has(clone.state) && clone.reuseIdleSince !== undefined && !(await stopWriters(clone, true)).session) unconfirmed.add(clone.botId)
      }
      if (ALIVE.has(clone.state) && !RESERVATION.has(clone.state)) {
        if (clone.state === 'settling') delete clone.manifest
        const stopped = await stopWriters(clone, true)
        if (!stopped.commands) commandsConfirmed = false
        if (!stopped.session) unconfirmed.add(clone.botId)
        giveUp(clone, 'stopped')
        await phaseOne(clone)
      } else if (clone.state === 'folding_prepare') {
        clone.forced = true
        await phaseOne(clone)
        if (!clone.writersStopped) unconfirmed.add(clone.botId)
      }
    }
    return { unconfirmedBotIds: [...unconfirmed], commandsConfirmed }
  }

  restoreTimers()
  return {
    // Called once the child is resumed: restored clones show without waiting for a save.
    startObserving() {
      draining = false
      observing = Boolean(observe); accepted = null; publishCounts()
      restoreTimers()
    },
    // Quiesce: no timer starts work while the child is drained.
    stopTimers() { draining = true; for (const clone of all()) disarm(clone) },
    onCloneWords,
    held,
    dispatch,
    launch,
    bind,
    confirm,
    unbind,
    tick,
    onCloneTurn,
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
      // A reclaim in flight writes refs and clone-out in the project: a removal waits for it.
      const inFlight = reclaiming?.botId === botId ? reclaiming.done : null
      const stop = () => locked(() => stopClones(all().filter(clone => clone.botId === botId)))
      return inFlight ? inFlight.then(stop) : stop()
    },
    releaseBot(botId) { barred.delete(botId) },
    removeBot: botId => locked(() => forget(botId)),
    resolveSession({ sessionName }) {
      const clone = all().find(item => item.sessionName === sessionName && (HELD.has(item.state) || item.state === 'standby'))
      if (!clone) return null
      const { botId, cloneId, number, cloneDir, state, bot: { terminalId, projectRoot } } = clone
      return { botId, cloneId, cloneNumber: number, taskKeys: keysOf(clone), cloneDir, state, ...(terminalId && { terminalId, projectRoot }) }
    },
    leaseOf({ taskKey }) {
      const clone = leaseFor(taskKey)
      // lattice's held states do not know settling; it blocks a main start the same way.
      return clone ? { cloneId: clone.cloneId, sessionName: clone.sessionName, state: clone.state === 'settling' ? 'folding_prepare' : clone.state } : null
    },
    resolveTarget(botId, cloneId) {
      const clone = data.clones[cloneId]
      if (!clone || clone.botId !== botId) return { route: 'main', taskKeys: [], state: 'unknown' }
      if (['running', 'standby'].includes(clone.state)) return { route: 'clone', sessionName: clone.sessionName }
      if (QUEUES.has(clone.state)) return { route: 'wait' }
      return { route: 'main', cloneNumber: clone.number, taskKeys: keysOf(clone).length ? keysOf(clone) : clone.pastTaskKeys ?? [], state: clone.state }
    },
    listActive: botId => all().filter(clone => clone.botId === botId && !CLOSED.has(clone.state))
      .map(clone => {
        const conflict = clone.result?.worktrees.find(record => record.outcome === 'conflict')
        return { cloneId: clone.cloneId, cloneNumber: clone.number, taskKeys: keysOf(clone), state: clone.state,
          ...(clone.state === 'kept' && { reason: clone.keptReason, ...(conflict && { branch: conflict.branch, target: conflict.target }) }) }
      }),
    listActiveClones: () => all().filter(clone => !CLOSED.has(clone.state))
      .map(clone => ({ cloneId: clone.cloneId, cloneNumber: clone.number, botId: clone.botId, taskKeys: keysOf(clone), state: clone.state, startedAt: clone.startedAt })),
    // Waits for launches in flight (child quiesce and tests).
    async settled() { await sweeping; await Promise.all(launches.values()); await Promise.all(sends.values()); await queue; await Promise.all(lanes.values()); await saving },
  }
}
