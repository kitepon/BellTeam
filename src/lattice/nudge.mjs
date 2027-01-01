// Prompt sweep (README L13-L15; Owner 2026-11-12): every chart's cards and verified audit_pending phases from the memo projection (the screens' read,
// no `todo nudge`) -> ONE prompt per lane/owner Bot that is not running and has an in-progress/startable task or an audit_pending phase waiting to be closed.
// A card whose lane is no Bot and not the Owner goes to the chart's creator Bot instead, asking it to reassign the card (a145).
import { createRunner } from '../diagrams/runner.mjs'
import holdMachine from './retract-hold.machine.json' with { type: 'json' }
import { delayOf, step, tagged } from './machine-step.mjs'
import newsMachine from './connection-news.machine.json' with { type: 'json' }
import backoffMachine from './nudge-backoff.machine.json' with { type: 'json' }
import warningMachine from './reassign-warning.machine.json' with { type: 'json' }
import { CLONE_SESSION } from '../lattice-protocol.mjs'

const LIMIT = 4000
// gemini-web seats (Owner 2026-12-16) reach Lattice only through the `lattice` MCP tool {project, args}: no shell, no schedule tool.
// Owner 2026-12-17 14:20 JST: a gemini-web seat is never sent a command, flag or JSON arg array; it gets `plain` words (README "Gemini Web: natural language only").
const act = (web, text, plain) => web ? plain : `\`lattice ${text}\``
const HEAD_WEB = 'Lattice: you are not running, and you have tasks in progress or tasks that can start (every prerequisite is done). Work on at least one now with the lattice tool: continue in-progress tasks first. Mark a task as started before working on it.\n'
  + 'If you have nothing you can move right now, your chart setup is wrong (the wait is not linked, or the task is still in-progress): do not just reply \"waiting\". '
  + 'Link the wait as a 前工程 or a cross-chart task 接続 to the member that settles it, or, if the task is in progress, undo its start so it returns to pending and this nudge stops.\n'
const HEAD = 'Lattice: you are not running, and you have tasks in progress or tasks that can start (every prerequisite is done). Work on at least one now: continue in-progress tasks first. Run `todo start` before working on a task.\n'
  // Owner-approved 2026-11-28 (Tronie): the CLI how-to lived here and repeated common rules SECTION waiting; two lines point there.
  // Owner-approved 2026-12-07 (Snow White f1): bots replied "waiting" to this nudge and left the chart wrong; name the cause and the `todo retract` fix.
  + 'If you have nothing you can move right now, your chart setup is wrong (the wait is not linked, or the task is still in-progress): do not just reply "waiting". '
  + 'Fix the chart now per common rules SECTION waiting. Other AI work needs a 前工程 or cross-chart task 接続. Owner judgment, device action or input needs an approval-box 前工程 and exactly one Approval Box card (request_decision). External review or a fixed time needs a schedule 接続 and no card. '
  + 'Then run `todo retract` if it is in-progress so it returns to pending and this nudge stops.\n'

// Task a145 (Owner 2026-11-15 「こんなに工程があるのに、動いてるやつが少ない…催促で動くんじゃないんだっけ」): Lattice takes any lane id,
// so a card whose lane is no roster Bot and not the Owner reaches nobody; the chart's creator is asked to give it to a member.
const REASSIGN = 'Lattice: on charts you created, these tasks are in progress or can start, but their lane is not a BellTeam Bot or the Owner, so nobody is prompted to do them. '
  + 'Give each one to the member who does it (a Bot id) or to `owner`: `lattice plan show <P> --json`, change the task\'s lane, and send the whole plan back with `lattice plan revise --plan <P> --input <file>`; '
  + 'or retire it (`lattice todo retire --plan <P> --task <T> --reason <why>`) and add it again in the right lane with a plan draft (`lattice plan backchain --template --plan <P> --json`, then a draft as its input, with `task.lane` of each step set to a Bot id or approval-box; `todo add` is retired).\n'

const REASSIGN_WEB = 'Lattice: on charts you created, these tasks are in progress or can start, but their lane is not a BellTeam Bot or the Owner, so nobody is prompted to do them. '
  + 'Give each one to the member who does it (a Bot id) or to the Owner: read the plan with the lattice tool, change the task\'s lane, and send the whole plan back with the lattice tool.\n'

// Connection news (README L26, Tronie 2026-11-28): what changed about the thing a task is connected to, from Lattice's own state and content digest; one line, information only.
const NEWS = 'Lattice: something a task of yours is connected to has changed.\n'
// Never told (README "L26 entries never told"): a closed card, and a finished process wait (its result already went to the seat that started it).
const closedCard = card => card.state === 'done' || card.state === 'retired'
const untold = (card, item) => closedCard(card) || item.kind === 'schedule' && item.ref.startsWith('pw-') && item.state === 'settled'

// Audit-pending phases (Lattice ADR 0148/0159/0200): all tasks in the phase are done, so the phase waits to be closed explicitly.
// Starts with "Lattice: you are not running" so BellTeam's sweep launch gate (SWEEP_PROMPT) applies identically when a Bot has only audit_pending phases.
const AUDIT = 'Lattice: you are not running, and every task in these phases is finished, so the phase is waiting to be closed (audit_pending). Review/accept or close unaudited so the plan does not stay open forever.\n'
const STATE_TEXT = item => item.state === 'open' ? (item.kind === 'schedule' ? 'the schedule waits again' : 'the target was reopened: the task waits again')
  : item.state === 'settled' ? (item.kind === 'schedule' ? 'the schedule ran' : 'the target is done')
    : item.reason === 'target_retired' ? 'the target was retired' : item.reason === 'schedule_removed' ? 'the schedule was removed' : 'the target no longer exists'
const newsLine = ({ card, news: { item, stateChanged, contentChanged } }, web) => {
  const what = [stateChanged && STATE_TEXT(item), contentChanged && (stateChanged ? 'its content also changed' : "the target's content changed (title, done condition, lane or split)")].filter(Boolean).join('; ')
  return `- ${card.plan}/${card.taskId} 「${card.title}」 is connected to ${item.ref}${item.targetTitle ? ` 「${item.targetTitle}」` : ''}${item.chartName ? ` (${item.chartName})` : ''}: ${what}`
    + (card.state === 'ready' ? ' -> it can start now' : '')
}

// Tree order (README L13, Lattice >= 0.136.0): (tree_severity_rank, tree_goal_created_at with null last, tree_rank, projectId, plan, task) ascending; tree_rank is chart-local, so across charts the first two decide.
// A read without tree_rank (older Lattice) keeps the previous key (severity_rank, goal_created_at with null last, plan, task) and says so; a task without order data ranks 2 and undated.
const focusOf = entry => entry.focus ?? { rank: 2, goal: null }
const time = goal => goal === null ? Infinity : Date.parse(goal)
const cmp = (a, b) => a === b ? 0 : a < b ? -1 : 1
const byTree = (a, b) => { const x = a.focus.tree, y = b.focus.tree
  return x.severity - y.severity || cmp(time(x.goal), time(y.goal)) || x.rank - y.rank || cmp(a.projectId, b.projectId) || cmp(a.card.plan, b.card.plan) || cmp(a.card.taskId, b.card.taskId) }
const byFocus = (a, b) => focusOf(a).rank - focusOf(b).rank || cmp(time(focusOf(a).goal), time(focusOf(b).goal)) || cmp(a.card.plan, b.card.plan) || cmp(a.card.taskId, b.card.taskId)

// Owner 2026-12-29: the message never tells a Bot which ready task to start; it lists them and the Bot (or clone) chooses.
const line = card => `- ${card.plan}/${card.taskId} 「${card.title}」: ${card.state === 'ready' ? 'can start' : 'in progress'}`
const auditLine = (phase, web) => {
  const target = `--plan ${phase.plan} --phase ${phase.phaseId}`
  const label = `${phase.plan}/${phase.phaseId}${phase.title ? ` 「${phase.title}」` : ''}`
  if (phase.status === 'reviewing') return `- ${label}: reviewing -> ${act(web, `todo phase accept ${target}`, 'accept the phase')} or ${act(web, `todo phase reject ${target} --reason <text>`, 'reject it and say why')}`
  if (phase.status === 'rejected') return `- ${label}: rejected -> ${act(web, `todo phase reopen ${target} --reason <text>`, 'reopen the phase and say why')}`
  return phase.auditRequired
    ? `- ${label}: gate_ready (audit required) -> ${act(web, `todo phase review ${target} --reason <text>`, 'send the phase to review and say why')}`
    : `- ${label}: gate_ready -> ${act(web, `todo phase close-unaudited ${target} --reason <text>`, 'close the phase without an audit and say why')} (or ${act(web, `todo phase review ${target} --reason <text>`, 'send it to review and say why')})`
}
const lineOf = (card, reassign, entry, web) => entry?.news ? newsLine(entry, web) : entry?.auditPhase ? auditLine(entry.auditPhase, web) : reassign ? `- ${card.plan}/${card.taskId} 「${card.title}」: lane ${card.lane ? `"${card.lane}" is not a Bot` : 'is empty'}` : line(card)

// ONE message per Bot per tick (Owner; Epinel gate): each part's head once, then a header per chart and its task lines, within LIMIT.
// Lines that do not fit are left out and counted in the last line, so the Bot still gets exactly one prompt.
const more = (n, web) => `\n... and ${n} more of your tasks are in progress or can start: ${web ? 'ask the lattice tool for the status of each chart' : 'see `lattice status` on each chart'}.`
// Process waits that need a decision (README L30): the process was NOT stopped and the connection stays open, so this is never a "can start" text. Every name in it is an MCP tool, so the web text is the same.
// Starts with "Lattice: you are not running" so the sweep launch gate (SWEEP_PROMPT) applies to it too.
const WAIT_HEAD = 'Lattice: you are not running, and a background process you started with start_process_wait is still running past its check time and needs your decision. It was NOT stopped. Its Lattice connection stays open, so the connected task is not startable.\n'
const WAIT_TAIL = '\nDecide now: extend_process_wait {id, checkAfterMinutes} to keep waiting, or cancel_process_wait {id} to stop it; list_process_waits shows the output tail.'
const WAIT_TAIL_WEB = '\nDecide now: keep waiting by extending the process wait with a new check time in minutes (extend_process_wait), or stop it (cancel_process_wait); list_process_waits shows the output tail.'
const WAIT_ROOM = 1500
const waitLine = ({ wait }) => `- ${wait.id} 「${String(wait.name).slice(0, 80)}」: lease ${wait.leaseCount}, running ${wait.elapsedSec}s, connected to ${wait.connect.project}/${wait.connect.plan}/${wait.connect.task}`
// A schedules.read row -> a nudge entry; elapsed seconds are renewed by every re-read.
export const processWaitEntry = (row, nowMs) => ({ projectId: row.connect.project, wait: { id: row.id, name: row.name, leaseCount: row.leaseCount, ownerId: row.ownerId, connect: row.connect,
  elapsedSec: Math.max(0, Math.round((nowMs - Date.parse(row.startedAt)) / 1000)) || 0 } })
export function nudgeMessage(entries, web = false) {
  const waits = entries.filter(entry => entry.wait)
  if (!waits.length) return taskMessage(entries, web, LIMIT)
  const tail = web ? WAIT_TAIL_WEB : WAIT_TAIL
  let text = WAIT_HEAD, room = WAIT_ROOM - WAIT_HEAD.length - tail.length, left = 0
  for (const entry of waits) { const piece = waitLine(entry); if (left || piece.length + 1 > room) { left++; continue } room -= piece.length + 1; text += piece + '\n' }
  text = text.trimEnd() + (left ? `\n... and ${left} more process waits: call list_process_waits.` : '') + tail
  const rest = entries.filter(entry => !entry.wait)
  return rest.length ? text + '\n\n' + taskMessage(rest, web, LIMIT - text.length - 2) : text
}
// The startable tasks across every chart in the shared order.
const readyOrder = entries => {
  const ready = entries.filter(entry => !entry.reassign && !entry.news && !entry.auditPhase && entry.card?.state === 'ready')
  return ready.sort(ready.every(entry => entry.focus?.tree) ? byTree : byFocus)
}
const keyOf = entry => `${entry.projectId}/${entry.card.plan}/${entry.card.taskId}`
const isOwn = entry => entry.card && !entry.reassign && !entry.news
function taskMessage(entries, web, limit) {
  const plain = entries.filter(entry => !entry.reassign && !entry.news && !entry.auditPhase)
  // In-progress tasks first (finish WIP), then the startable ones across every chart in the shared order.
  const own = [...plain.filter(entry => entry.card.state !== 'ready'), ...readyOrder(plain)]
  const other = entries.filter(entry => entry.reassign)
  const audits = entries.filter(entry => entry.auditPhase)
  const told = entries.filter(entry => entry.news)
  const sections = [[web ? HEAD_WEB : HEAD, own], [web ? REASSIGN_WEB : REASSIGN, other], [AUDIT, audits], [NEWS, told]].filter(([, part]) => part.length)
  let room = limit - more(entries.length, web).length - sections.map(([head]) => head).join('\n\n').length
  let text = '', left = 0
  for (const [head, part] of sections) {
    text += (text ? '\n\n' : '') + head
    let chart = null
    for (const entry of part) {
      const { projectId, card, reassign } = entry
      // shortcut: a single task line over LIMIT is left out and counted; titles are short. Upgrade if titles ever grow past a few hundred chars.
      const piece = `${projectId === chart ? '' : `\nChart ${projectId} (${web ? `lattice MCP tool, project ${projectId}` : `bellteam MCP tool lattice, project ${projectId}; never shell lattice`}):`}\n${lineOf(card, reassign, entry, web)}`
      if (left || piece.length > room) { left++; continue }
      room -= piece.length
      text += piece
      chart = projectId
    }
  }
  return left ? text + more(left, web) : text
}

// charts: [{projectId, createdBy, cards}] from the memo (cards as projection.mjs makes them); laneOf(lane) -> roster Bot id | 'owner' | null.
// `warned`: the reassign warnings already delivered (key = chart/plan/task/lane/state -> creator), so one task's warning reaches its creator once
// and again only when the task changes (b25, Shiratsuru: three warnings in minutes, each delivery starting a turn). The in-prompt tasks repeat by
// design (the Owner's nudge); only the creator warning is once. shortcut: kept in memory per child generation, so a child restart warns once more; upgrade if restarts get frequent.
// `promptedAt`: when each Bot was last prompted (fairness among Claude seats under the cap; shortcut: per child generation, a restart forgets it).
// `again`: per Bot {sig, count, at} of its last accepted prompt; unchanged cards are re-prompted after 1, 5, 15 min (nudge-backoff.machine.json; Owner-approved 2026-11-28; shortcut: per child generation).
const HOLDS = ['hold1', 'hold5', 'hold15'], DUES = ['due1', 'due5', 'due15']
function backoffOf(last, sig, nowMs) {
  if (!last) return 'new'
  const i = Math.min(last.count, HOLDS.length) - 1
  const state = nowMs - last.at < delayOf(backoffMachine, HOLDS[i]) ? HOLDS[i] : DUES[i]
  return last.sig === sig ? state : step(backoffMachine, state, 'CHANGED')
}
// A Bot whose turn ended less than this ago is not swept: its async chart write or projection may not have landed yet (Trony 2026-12-20, NC-01..NC-04). Self-exits by elapsed time.
export const POST_TURN_COOLDOWN_MS = 60_000
export const RETRACT_HOLD_MS = Number(Object.keys(holdMachine.states.held.after)[0])
// A retract-holds.json row that still holds (README "Retract hold"); corrupt or future rows hold nothing. Self-exits by elapsed time.
export const liveHold = (row, nowMs) => (row?.session === null || typeof row?.session === 'string') && Number.isFinite(row.retractedAt) && nowMs - row.retractedAt >= 0 && nowMs - row.retractedAt < RETRACT_HOLD_MS
// One step of the hold of one task (retract-hold.machine.json): the saved row says where it stands, elapsed time is its `after`.
const NO_TIMERS = { now: Date.now, setTimer: () => null, clearTimer: () => {} }
export function holdAfter(row, type, nowMs) {
  const runner = createRunner(holdMachine, { clock: NO_TIMERS, saved: { id: holdMachine.id, version: holdMachine.version, value: liveHold(row, nowMs) ? 'held' : 'free', timers: [] } })
  runner.send({ type })
  return runner.value
}
export async function nudgeSweep(charts, { retractHeld = () => false, waits = [], laneOf, log, effect, warned = new Map(), news = null, promptedAt = new Map(), again = new Map(), clock = Date.now, fresh = async entries => entries,
  unjudged = new Set(), independence = async () => null, stoppable = false, starts = async () => charts }) {
  const lanes = new Map(), orphans = new Set(), current = new Set(), out = { charts: charts.length, prompted: 0, skipped: 0, failed: 0 }
  const record = await news?.read().catch(error => (log(`lattice-news-record ${error?.code ?? 'FAILED'}`), null)) ?? null, seen = new Set()
  let recordDirty = false, selfRemoved = null
  // A told or untellable line advances the record; anything else leaves it, so the next sweep finds the change again.
  const advance = (key, next, type) => { if (step(newsMachine, 'pending', type) === 'recorded') { record[key] = next; recordDirty = true } }
  const forget = bot => { if (step(backoffMachine, 'hold1', 'CLEARED') === 'new') again.delete(bot) }
  const flush = async () => { if (recordDirty) { recordDirty = false; await news.write(record).catch(error => log(`lattice-news-record ${error?.code ?? 'FAILED'}`)) } }
  for (const { projectId, createdBy, cards, focus, sessions, diagrams } of charts) for (const card of cards) {
    if (card.state !== 'in-progress' && card.state !== 'ready') continue
    const bot = laneOf(card.lane)
    if (bot === 'owner') continue
    // A lane that is no Bot goes to the chart's creator (a roster Bot), in its one message (a145).
    const target = bot ?? laneOf(createdBy)
    if (!target || target === 'owner') { orphans.add(projectId); continue }
    const key = bot ? null : `${projectId}\0${card.plan}\0${card.taskId}\0${card.lane ?? ''}\0${card.state}`
    if (key) {
      current.add(key)
      const state = warned.get(key) === target ? 'warned' : warned.has(key) ? step(warningMachine, 'warned', 'RETARGETED') : 'unwarned'
      if (!tagged(warningMachine, state, 'warns')) continue
    }
    lanes.set(target, [...lanes.get(target) ?? [], { projectId, card, reassign: !bot, key, focus: focus?.get(`${card.plan}/${card.taskId}`),
      session: sessions?.get(card.id) ?? null, drawing: diagrams?.get(card.id)?.drawing === true }])
  }
  for (const { projectId, createdBy, auditPending = [] } of charts) for (const phase of auditPending) {
    const target = laneOf(phase.owner) ?? laneOf(createdBy)
    if (!target || target === 'owner') { orphans.add(projectId); continue }
    lanes.set(target, [...lanes.get(target) ?? [], { projectId, auditPhase: phase }])
  }
  // Connection news (README L26): first sight is recorded silently; a different state or content digest is one line in the lane's one message; the record advances only on an accepted send or an Owner lane.
  for (const { projectId, createdBy, cards, news: items = [], verified } of record ? charts : []) {
    for (const item of items) {
      const card = cards.find(entry => entry.id === item.cardId)
      if (!card) continue
      const key = `${projectId}/${item.cardId}/${item.ref}`, was = record[key], next = { state: item.state, content: item.content ?? was?.content ?? null }
      seen.add(key)
      const stateChanged = !!was && was.state !== item.state, contentChanged = !!was?.content && !!item.content && was.content !== item.content
      if (step(newsMachine, was ? 'recorded' : 'unseen', stateChanged || contentChanged ? 'CHANGED' : 'UNCHANGED') === 'recorded') { if (!was || was.content !== next.content) { record[key] = next; recordDirty = true } continue }
      const bot = laneOf(card.lane)
      if (bot === 'owner' || untold(card, item)) { advance(key, next, 'SILENT'); continue }
      // Its own Bot removed this schedule (README L26, Owner 2026-12-16): nothing to tell it; the record advances. An unreadable list is not self.
      if (item.kind === 'schedule' && item.state === 'gone' && item.reason === 'schedule_removed') {
        selfRemoved ??= new Set(await effect('schedules.selfRemoved', {}).then(value => value.ids, () => []))
        if (selfRemoved.has(item.ref)) { advance(key, next, 'SILENT'); continue }
      }
      const target = bot ?? laneOf(createdBy)
      if (!target || target === 'owner') { log(`lattice-news ${projectId} no-creator`); continue }
      lanes.set(target, [...lanes.get(target) ?? [], { projectId, card, news: { item, stateChanged, contentChanged }, newsKey: key, next }])
    }
    // A key whose entry left a verified read of its chart is deleted (the record stays as small as the open connections).
    if (verified) for (const key of Object.keys(record)) if (key.startsWith(`${projectId}/`) && !seen.has(key) && step(newsMachine, 'recorded', 'LEFT') === 'unseen') { delete record[key]; recordDirty = true }
  }
  // Process waits that need a decision go to their owner only (README L30, spec R3), never to the connected task's lane Bot or the chart creator.
  for (const entry of waits) {
    const bot = laneOf(entry.wait.ownerId)
    if (!bot || bot === 'owner') { log(`lattice-nudge-lane ${entry.wait.id} no-owner`); continue }
    lanes.set(bot, [...lanes.get(bot) ?? [], entry])
  }
  for (const key of warned.keys()) if (!current.has(key) && step(warningMachine, 'warned', 'LEFT') === 'unwarned') warned.delete(key)
  for (const projectId of orphans) log(`lattice-nudge-lane ${projectId} no-creator`)
  for (const bot of again.keys()) if (!lanes.has(bot)) forget(bot) // nothing to prompt it with: forgotten, so a new card starts at 1 min
  if (!lanes.size) { await flush(); return out }
  // Seat clones, step 1 (README "Seat clones"): before every skip, ask which tasks a clone holds and drop them from the main seat's message.
  const clones = new Map()
  for (const [bot, entries] of lanes) {
    const own = entries.filter(isOwn)
    if (!own.length) continue
    const cloneTasks = own.filter(entry => entry.card.state === 'in-progress' && CLONE_SESSION.test(entry.session ?? ''))
    // No clone for a drawing task: its set needs a commit on origin (README "Diagram gate"). Omitted when empty: an older body refuses the key.
    const ready = readyOrder(own), drawingKeys = ready.filter(entry => entry.drawing).map(keyOf)
    const value = await effect('clones.held', { botId: bot, readyKeys: ready.map(keyOf), ...drawingKeys.length && { drawingKeys },
      inProgressCloneTasks: cloneTasks.map(entry => ({ taskKey: keyOf(entry), sessionName: entry.session })) }).catch(() => null)
    const held = new Set(value?.available ? value.heldTaskKeys : cloneTasks.map(keyOf))
    if (value?.available && value.openKeys.length) clones.set(bot, { own, open: value.openKeys, leased: new Set(value.leasedTaskKeys) })
    // A clone's lease outlives its retract: it never hides a retracted ready task, or one the main seat now runs, from main.
    const mains = ({ card, session, ...entry }) => card.state === 'ready' ? Boolean(card.startedAt || retractHeld(keyOf({ card, ...entry }))) : card.state === 'in-progress' && Boolean(session) && !CLONE_SESSION.test(session)
    if (held.size) lanes.set(bot, entries.filter(entry => !isOwn(entry) || !held.has(keyOf(entry)) || mains(entry)))
  }
  // Only 'working' proves the Bot is running (script/CI waits included, bellteam-running); unknown or a failed read is prompted.
  const turns = await effect('turns.read', { botIds: [...lanes.keys()] }).then(value => value.turns, () => ({}))
  // An old body lacks the effect: no endedAt, no cooldown (fail open). A clock stepped back (ended > now) never cools down.
  const endedAtOf = ids => effect('turns.lastEndedAt', { botIds: ids }).then(value => value.endedAt ?? {}, () => ({}))
  const cooling = ended => typeof ended === 'number' && ended <= clock() && clock() - ended < POST_TURN_COOLDOWN_MS
  const endedAt = await endedAtOf([...lanes.keys()])
  // Claude cap (README L15, Owner 2026-11-28 rate-limit order): a Claude seat is started only while fewer than `cap` Claude seats work; a failed read means no cap.
  let readFailed = false
  const read = await effect('claude.load', {}).catch(() => { readFailed = true; return null })
  const load = Array.isArray(read?.claude) && Array.isArray(read.working) && read.cap >= 1 ? read : null // an old body or a failed read: no cap
  const claude = new Set(load?.claude ?? [])
  const geminiWeb = new Set(Array.isArray(read?.geminiWeb) ? read.geminiWeb : []) // an old body sends none: the standard text; a FAILED read is unknown, so every Bot gets plain words (never a command to a web seat)
  let places = load ? load.cap - load.working.length : Infinity
  // Fairest first: the Bot prompted longest ago (never prompted first); the order only matters under the cap.
  const order = [...lanes].sort(([a], [b]) => (promptedAt.get(a) ?? 0) - (promptedAt.get(b) ?? 0))
  const skip = (bot, reason) => { out.skipped++; log(`lattice-nudge-skip ${bot} ${reason}`) }
  let capped = 0
  for (const [bot, entries] of order) {
    if (!entries.length) { skip(bot, 'clone-held'); forget(bot); continue }
    if (turns[bot] === 'working') { skip(bot, 'working-batch'); continue }
    if (cooling(endedAt[bot])) { skip(bot, 'post-turn-cooldown'); continue }
    const sig = entries.map(entry => entry.wait ? `pw:${entry.wait.id}/${entry.wait.leaseCount}` : entry.auditPhase
      ? `${entry.projectId}/${entry.auditPhase.plan}/${entry.auditPhase.phaseId}/${entry.auditPhase.status}/${entry.auditPhase.auditRequired ? 'ar' : 'a'}`
      : `${entry.projectId}/${entry.card.plan}/${entry.card.taskId}/${entry.card.state}/${entry.newsKey ?? ''}/${entry.reassign ? 'r' : ''}`).sort().join('\n'), last = again.get(bot)
    const backoff = backoffOf(last, sig, clock())
    if (!tagged(backoffMachine, backoff, 'prompts')) { skip(bot, 'again-window'); continue }
    if (claude.has(bot) && places <= 0) { skip(bot, 'cap'); capped++; continue }
    // The sends run one by one (a wake can take long), so the batch read above can be stale: a Bot that started a turn since then reads again just before its own send (a481, Mint 2026-11-21).
    const now = await effect('turns.read', { botIds: [bot] }).then(value => value.turns[bot], () => turns[bot])
    if (now === 'working') { skip(bot, 'working-recheck'); continue }
    // A turn can end during an earlier slow send of this tick: read its end time again right before the send.
    if (cooling((await endedAtOf([bot]))[bot] ?? endedAt[bot])) { skip(bot, 'post-turn-cooldown'); continue }
    // The batch read above is up to a whole tick old (sends run one by one): a card done since then is dropped, or its text renewed, just before the send (Hammering 2026-11-30 15:1x, three prompts for a done task).
    const open = (await fresh(entries)).filter(entry => {
      if (!entry.news || !closedCard(entry.card)) return true
      advance(entry.newsKey, entry.next, 'SILENT')
      return false
    })
    if (!open.length) { skip(bot, 'no-open'); continue }
    const message = nudgeMessage(open, readFailed || geminiWeb.has(bot))
    // README "AI stop" S2: every line of a repeatable prompt is made again by a later sweep; only a Body that answered S1 takes the mark.
    const repeatable = stoppable && open.every(entry => !entry.news && !entry.reassign)
    const value = await effect('messages.send', { from: 'scheduler', target: bot, message, ...repeatable ? { repeatable } : {} })
      .catch(error => ({ delivery: 'error', code: error?.code }))
    // AI stop began during this tick: nothing advances and nothing more is started.
    if (value?.delivery === 'stopped') { log(`lattice-nudge-send ${bot} stopped`); await flush(); return out }
    if (['running', 'steered', 'queued', 'delivered', 'answered'].includes(value?.delivery)) {
      log(`lattice-nudge-send ${bot} prompted ${value.delivery}`)
      out.prompted++
      promptedAt.set(bot, clock())
      again.set(bot, { sig, count: HOLDS.indexOf(step(backoffMachine, backoff, 'PROMPTED')) + 1, at: clock() })
      if (claude.has(bot)) places--
      for (const entry of entries) { if (entry.key && step(warningMachine, 'unwarned', 'SENT') === 'warned') warned.set(entry.key, bot); if (entry.newsKey) advance(entry.newsKey, entry.next, 'ACCEPTED') }
      await flush()
    } else {
      out.failed++
      const delivery = /^[a-z_]{1,64}$/u.test(value?.delivery ?? '') ? value.delivery : 'unknown'
      const code = /^(?:BOT|LATTICE|MESSAGE|SENDER)_[A-Z_]{1,56}$/u.test(value?.code ?? '') ? value.code : 'none'
      log(`lattice-nudge-send ${bot} not accepted ${delivery} code=${code} length=${message.length}`)
    }
  }
  // Seat clones, step 2: after the main sends, so a slow conflict read never delays a nudge. Only while the main seat runs.
  const conflicts = new Map()
  const readConflicts = (projectId, plan) => { const id = `${projectId}/${plan}`; if (!conflicts.has(id)) conflicts.set(id, independence(projectId, plan).catch(() => null)); return conflicts.get(id) }
  // The main seat has started (README "Sweep" step 0): some verified chart shows an in-progress task it started. Every chart, read again now.
  const mainStarted = async bot => (await starts().catch(error => (log(`lattice-clone-starts ${error?.code ?? 'FAILED'}`), []))).some(chart => chart.verified
    && chart.cards.some(card => card.state === 'in-progress' && chart.holders?.get(card.id) === bot && !CLONE_SESSION.test(chart.sessions?.get(card.id) ?? '')))
  for (const [bot] of order) {
    const clone = clones.get(bot)
    if (!clone) continue
    const open = new Set(clone.open)
    if (!open.size || claude.has(bot) && places <= 0) continue
    if (await effect('turns.read', { botIds: [bot] }).then(value => value.turns[bot], () => 'unknown') !== 'working') continue
    // A retract hold skips the task alone: it holds no conflict partner back (README "Retract hold").
    const ready = readyOrder(clone.own).filter(entry => open.has(keyOf(entry)) && !retractHeld(keyOf(entry)))
    if (!ready.length) continue
    const demand = await demandOf(ready, clone.leased, charts, readConflicts)
    if (!demand.length || !await mainStarted(bot)) continue
    const web = readFailed || geminiWeb.has(bot)
    const value = await effect('clones.dispatch', { botId: bot, mainRunning: true, allowSpawn: true, nudgePrompt: nudgeMessage(demand.map(item => item.entry), web), inProgressCloneTasks: [],
      readyTasks: demand.map(({ entry, conflict }) => ({ taskKey: keyOf(entry), projectId: entry.projectId, planKey: entry.card.plan, taskId: entry.card.taskId, title: entry.card.title, conflict })) })
      .catch(error => (log(`lattice-clone-dispatch ${bot} ${error?.code ?? 'FAILED'}`), null))
    for (const item of demand) item.conflict === 'unjudged' ? unjudged.add(keyOf(item.entry)) : unjudged.delete(keyOf(item.entry))
    if (value?.spawnedCloneId && claude.has(bot)) places--
  }
  if (capped) log(`lattice-nudge-cap ${load.working.length}/${load.cap}`)
  await flush()
  return out
}

// The demand tasks of the first plan (in the shared order) that has one: no conflict with an in-progress or leased task, one of each conflicting ready pair.
async function demandOf(startable, leased, charts, readConflicts) {
  const plans = new Map()
  for (const entry of startable) { const id = `${entry.projectId}/${entry.card.plan}`; plans.set(id, [...plans.get(id) ?? [], entry]) }
  for (const [planId, entries] of plans) {
    const { projectId, card: { plan } } = entries[0]
    const read = await readConflicts(projectId, plan)
    const running = new Set(charts.find(chart => chart.projectId === projectId).cards.filter(card => card.state === 'in-progress').map(card => `${projectId}/${card.id}`))
    const demand = [], chosen = new Set()
    for (const entry of entries) {
      const id = entry.card.taskId
      const partners = [...new Set([
        ...(read?.frontier?.serialize_pairs ?? []).filter(pair => pair.task_ids.includes(id)).map(pair => pair.task_ids.find(other => other !== id)),
        ...(read?.frontier?.conflicts_with_active ?? []).filter(item => item.ready_task_id === id).map(item => item.active_task_id),
      ])].map(other => `${planId}/${other}`)
      if (partners.some(key => running.has(key) || leased.has(key) || chosen.has(key))) continue
      const judged = read?.coverage === 'verified' && !read.uncovered_active_task_ids?.length && !read.frontier.unknown.some(item => item.task_id === id)
      chosen.add(keyOf(entry))
      demand.push({ entry, conflict: partners.length ? { conflictsWith: partners } : judged ? 'clear' : 'unjudged' })
    }
    if (demand.length) return demand
  }
  return []
}
