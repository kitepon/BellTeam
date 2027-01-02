import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { SEAT_COMMANDS, asCaller, checkSeatArgs } from './cli.mjs'
import { CLONE_HELD_STATES, isPlanList, latticeCliCode, latticeError, latticeItem, latticeRunReads, NOTE_REFUSALS } from '../lattice-protocol.mjs'
import { todoStartTarget, todoRetractTarget } from './add-gate.mjs'
import { auditTick, connectionState, createEntryCheck, ask, isConditionAdd, refusal } from './connection-check.mjs'
import { laneResolver, projectChart, projectHistory } from './projection.mjs'
import { createCodeCharts, repoSlugOf } from './code-chart.mjs'
import { changesPermission, chartRows, createDiagramGate, reposOfRefs } from './diagram-gate.mjs'
import { createNoticeDelivery } from './notices.mjs'
import { holdAfter, liveHold, nudgeSweep, processWaitEntry, RETRACT_HOLD_MS } from './nudge.mjs'
import { deadScheduleWaits, orphanCandidates, orphanCards, waitAlertSweep } from './wait-alerts.mjs'
import { ownerDecisions } from './owner-decisions.mjs'
import { delayOf, step, tagged } from './machine-step.mjs'
import warmupMachine from './sweep-warmup.machine.json' with { type: 'json' }
import archiveMachine from './chart-archive.machine.json' with { type: 'json' }
import fetchMachine from './diagram-fetch.machine.json' with { type: 'json' }
import memoMachine from './chart-memo.machine.json' with { type: 'json' }
import { isWeb, webSeats } from './web-seats.mjs'
import { decisionTask, ownerTaskCheck } from './owner-task.mjs'
import { stopsOf, unblockOutcome } from './blockers.mjs'

// Display reads of changed charts, up to 16 at once (README L4); tokens, names and creators come in one `charts list` / `charts source` process (K1/K2).
const CHART_PARALLEL = 16, STDOUT_KEPT = 64 * 1024
// A pool, not batches: a slow read holds one slot, not the next 15 charts (production 2026-11-14).
async function pool(ids, fn) {
  const out = new Array(ids.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(CHART_PARALLEL, ids.length) }, async () => { while (next < ids.length) { const i = next++; out[i] = await fn(ids[i]) } }))
  return out
}
// A live round or list does not re-read a chart fully read less than max(READ_GAP_MS, READ_GAP_FACTOR x that read's duration) ago: writes in between share one read (incident 2026-11-26: a busy chart's 17 MB read ran ~14 times per 20 s).
const READ_GAP_MS = 10_000, READ_GAP_FACTOR = 4
// A list asked during the child's first read waits this long for the charts to be read (the body's 60 s request timeout is the outer bound).
const FIRST_LIST_WAIT_MS = 30_000
// A root chart or receipt read answers inside this, below the parent's 60 s IPC timeout (d0a42588).
const CHART_DEADLINE_MS = 50_000
// The content of a chart never read.
const UNREAD = Object.freeze({ name: null, createdBy: null, coordinator: false, state: 'unavailable', verifiedAt: null, members: [], cards: [], edges: [], waits: [], phases: [] })
const unreadable = content => ({ ...content ?? UNREAD, degraded: [...new Set([...content?.degraded ?? [], 'lattice-read'])].sort() })
const iso = ms => new Date(ms).toISOString()
// diagram_context.modules[] of a todo start answer: the modules shown in full (more_modules are names only; a null mermaid was left out for size).
const shownModulesOf = value => (Array.isArray(value?.diagram_context?.modules) ? value.diagram_context.modules : [])
  .filter(item => item?.function_view?.mermaid !== null).map(item => item?.id).filter(id => typeof id === 'string' && id)
const parse = text => { try { return JSON.parse(text) } catch { return undefined } }

// Chart state of one child generation: a memo per chart, re-read only when its token moves or it is dirty (README State it owns, task a95).
// README L13 (a509, Owner 2026-11-22): the first sweep of a child generation waits 3 minutes, so the body's auto-resume of cut turns comes first.
export const FIRST_NUDGE_MS = delayOf(warmupMachine, 'warming')
export function createLatticeCore({ cli, now = () => Date.now(), refreshMs = 2000, firstNudgeMs = FIRST_NUDGE_MS, firstListWaitMs = FIRST_LIST_WAIT_MS, chartDeadlineMs = CHART_DEADLINE_MS,
  log = line => process.stderr.write(line + '\n'), codeCharts = createCodeCharts({ cli, now, log }), diagramGate = createDiagramGate({ log }), snapshots = null, readDiagrams = null }) {
  let quiet = 0 // consecutive refresh rounds that returned no change (F22: 2 s -> 10 s -> 30 s while nothing moves)
  const epoch = randomUUID(), startedAt = now(), memos = new Map(), locks = new Map(), warned = new Map(), promptedAt = new Map(), again = new Map(), endedSent = new Set(), unjudged = new Set()
  // README "AI stop": null = an older Body without S1, or a failed read: not stopped. A new stop (epoch) forgets the back-off, seen or not by a tick.
  let pauseEpoch
  const aiControl = async effect => {
    const value = await effect('aiControl.read', {}).catch(() => null)
    if (!value) return null
    if (value.paused || value.epoch !== pauseEpoch) again.clear()
    pauseEpoch = value.epoch
    return value
  }
  // Seat runs on one chart run one at a time, so a code chart's fast-forward and sensor sync never overlap a write.
  const inTurn = (tails = new Map()) => (id, fn) => {
    const next = (tails.get(id) ?? Promise.resolve()).then(fn, fn)
    tails.set(id, next.then(() => {}, () => {}))
    return next
  }
  // The chart lock holds only what must be in order with other writes. The re-sync and the notices of a write follow outside it,
  // each in write order per chart, before the write is answered.
  const locked = inTurn(locks), syncing = inTurn(), noticing = inTurn()
  const written = async (id, effect, fn) => {
    let follow
    const value = await locked(id, () => fn(next => { follow = next }))
    // An older body refuses lane.release; it then sends the next write when this one is answered, as before.
    if (follow) await Promise.all([Promise.resolve().then(() => effect?.('lane.release', {})).catch(() => {}), follow()])
    return value
  }
  let maintaining = Promise.resolve(), snapshotting = Promise.resolve(), backgroundController = new AbortController()
  // README "Retract hold": one object per child generation and queued writes (as archiveOnce: projects run at once and share one temp file name).
  let holdRecord, holdWrite = Promise.resolve()
  const holdFailed = error => log(`lattice-retract-hold ${error?.code ?? 'FAILED'}`)
  const retractHolds = () => holdRecord ??= Promise.resolve().then(() => cli.readRetractHoldRecord()).catch(error => { holdRecord = undefined; holdFailed(error); return {} })
  async function recordRetractHold(projectId, args, session) {
    // A task sent back to wait for its drawing is not "handed back": clones may take it the moment the set is there.
    if (args[0] === 'todo' && args[1] === 'diagrams' && args[2] === 'need') {
      const value = flag => args[args.indexOf(flag) + 1], plan = value('--plan')
      const tasks = ['--task', '--also'].filter(flag => args.includes(flag)).flatMap(flag => value(flag).split(','))
      const holds = await retractHolds()
      for (const id of tasks.map(task => `${projectId}/${plan}/${task}`)) if (holdAfter(holds[id], 'DRAWING_NEEDED', now()) === 'free') delete holds[id]
      if (!tasks.length) return
      holdWrite = holdWrite.then(() => cli.writeRetractHoldRecord({ ...holds })).catch(holdFailed)
      return holdWrite
    }
    const back = todoRetractTarget(projectId, args), taken = todoStartTarget(projectId, args), target = back ?? taken
    if (!target) return
    const holds = await retractHolds(), key = `${target.projectId}/${target.plan}/${target.task}`
    if (taken && !holds[key]) return
    if (holdAfter(holds[key], back ? 'RETRACT' : 'START', now()) === 'held') holds[key] = { retractedAt: now(), session: session ?? null }
    else delete holds[key]
    for (const [id, row] of Object.entries(holds)) if (!liveHold(row, now())) delete holds[id]
    holdWrite = holdWrite.then(() => cli.writeRetractHoldRecord({ ...holds })).catch(holdFailed)
    await holdWrite
  }
  let roster = [], coordinator = { state: 'absent' }, coordinatorLogged = null
  // README "Coordinator setting": the operator's file wins; without one, the built-in 統括 job title.
  const isCoordinator = createdBy => Boolean(createdBy) && (coordinator.state === 'valid' ? createdBy === coordinator.botId
    : coordinator.state === 'absent' && roster.some(member => member.id === createdBy && !member.deleting && member.jobTitleId === 'coordinator'))
  async function readCoordinator() {
    coordinator = await cli.coordinator()
    const detail = coordinator.state === 'invalid' ? coordinator.detail : null
    if (detail && detail !== coordinatorLogged) log(`lattice-coordinator ${detail}`)
    coordinatorLogged = detail
  }
  const notices = createNoticeDelivery({ run: (id, args) => lattice(id, args), log })

  // Codes go to the diagnostic log only; the snapshot says just 'lattice-read'.
  async function lattice(id, args, signal) {
    const result = await cli.run({ id, args, env: {}, signal })
    if (result.exitCode !== 0) throw Object.assign(new Error('read'), { code: result.exitCode === null ? result.stderr.trim().slice(0, 64) || 'LATTICE_CLI_FAILED' : `LATTICE_CLI_EXIT_${result.exitCode}` })
    const value = parse(result.stdout)
    if (value === undefined) throw Object.assign(new Error('read'), { code: 'LATTICE_CLI_BAD_JSON' })
    return value
  }
  // K2 tokens; a failed probe or no chart is null (the caller reads again).
  const sourcesOf = ids => cli.sources(ids).catch(() => new Map())
  const othersOf = memo => [...new Set((memo.projection?.externals ?? []).map(item => item.projectId))].sort()
  // What a projection was made from besides the read. The roster and coordinator are written out once per roster read and stand in the key as a number:
  // writing them out per chart was 215 x 2 whole-roster strings per list, and one copy kept in every memo.
  let viewBase, viewNo = 0
  const noteRoster = () => { const base = JSON.stringify([roster, coordinator]); if (base !== viewBase) { viewBase = base; viewNo++ } }
  const viewOf = (memo, rosterBad) => JSON.stringify([rosterBad, viewNo, othersOf(memo).map(other => memos.get(other)?.version ?? null)])
  // Own source (from K1 when the caller has it) + each external predecessor chart's source (README L4): no time ceiling.
  // byId = tokens the caller already holds (one K1 list or K2 call for the round); only an external chart missing from it costs a process.
  // A complete byId (a K1 list) knows every chart: an id missing from it is gone. Own and missing tokens come in one K2 process.
  async function token(id, memo, known, byId) {
    const others = othersOf(memo)
    const wanted = [...known === undefined ? [id] : [], ...others.filter(other => !byId?.has(other) && !byId?.complete)]
    const fetched = wanted.length ? await sourcesOf(wanted) : new Map()
    const own = known !== undefined ? known : fetched.get(id) ?? null
    if (own === null || !others.length) return own
    // A gone chart (null from a probe that answered) is a stable part of the token; only an unanswered probe (undefined) is unknown.
    // Live Z201 2026-11-26: since login-billing was removed (11-24) every chart linked to it read null, so each list, round and sweep re-read it whole.
    const sourceOf = other => byId?.has(other) ? byId.get(other) : byId?.complete ? null : fetched.get(other)
    return others.some(other => sourceOf(other) === undefined) ? null : JSON.stringify([own, ...others.map(other => [other, sourceOf(other)])])
  }
  // A row being re-read after a write (source undefined, L6a) is left out, so a reader of it asks K2 rather than take an old token.
  const tokensOf = rows => { const known = [...rows].filter(([, row]) => row.source !== undefined); return Object.assign(new Map(known.map(([id, row]) => [id, row.source ?? null])), { complete: known.length === rows.size }) }
  // Lattice's own answer to which tasks can start (K9 `next_ready`, a448; of the open read, or of `todo status` for an older Lattice). Only a verified store has one: for any other state no card is ready; a verified chart whose status read failed is a failed read.
  // Tree order (README L13, Lattice >= 0.136.0): each entry also carries Lattice's severity_rank / goal_created_at and tree_rank / tree_severity_rank / tree_goal_created_at; a Map id -> order data, absent fields rank 2 / no date, `tree` null when Lattice sends no tree_rank.
  const readyOf = (read, status) => {
    if (read?.state !== 'verified') return null
    if (!Array.isArray(status?.next_ready)) throw status instanceof Error ? status : Object.assign(new Error('read'), { code: 'LATTICE_CLI_BAD_JSON' })
    const when = value => typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? value : null
    return new Map(status.next_ready.map(task => [`${task?.plan_key}/${task?.task_id}`, { rank: Number.isInteger(task?.severity_rank) ? task.severity_rank : 2, goal: when(task?.goal_created_at),
      tree: Number.isInteger(task?.tree_rank) ? { rank: task.tree_rank, severity: Number.isInteger(task?.tree_severity_rank) ? task.tree_severity_rank : 2, goal: when(task?.tree_goal_created_at) } : null }]))
  }
  // A chart's name and creator are Lattice's (K1/K4); a caller that already listed passes its row.
  // The last catalogue rows by id. A single-chart read of a chart that answered K2 takes name and creator from its row even after the token moved: every task write moves it, and a full list costs 3.5-8 s on 215 charts (d0a42588).
  // A name changes only through this module's `chart set`, which drops the row; every list replaces the rows with cli.mjs's kept ones (L6a).
  const catalogueRows = new Map()
  const remember = rows => { catalogueRows.clear(); for (const row of rows) catalogueRows.set(row.id, row) }
  const metaOf = async (id, row) => {
    const kept = row?.source != null ? catalogueRows.get(id) : undefined
    const found = row && 'name' in row ? row : kept ?? (remember(await cli.list()), catalogueRows.get(id))
    if (!found) throw Object.assign(new Error('meta'), { code: 'LATTICE_CHART_GONE' })
    return { name: found.name, createdBy: found.createdBy }
  }

  // Declared files and recorded diagrams per task, from Lattice's one read of all open plans; a Lattice without the command gives none.
  // Marked stale by every accepted write of the chart; the old value serves until the next read answers.
  const declared = new Map(), NOTHING = { tasks: new Map(), unreadable: [] }
  const ownerOfCards = value => [...value.tasks].filter(([, row]) => row.declaration?.owns?.length).map(([id]) => id).sort().join()
  function declarationsOf(id) {
    let kept = declared.get(id)
    if (!kept) declared.set(id, kept = { value: NOTHING, stale: true, read: null })
    if (kept.stale && !kept.read) {
      kept.stale = false
      kept.read = cli.run({ id, args: ['todo', 'independence', 'witness', 'list', '--json'], env: { LATTICE_SEAT_ID: 'scheduler' }, input: null }).then(result => {
        const answer = result.exitCode === 0 ? parse(result.stdout) : null
        if (answer?.schema !== 'lattice.todo_witness_list_result.v1') return
        const value = { tasks: new Map(answer.plans.flatMap(plan => plan.tasks.map(task => [`${plan.plan_key}/${task.task_id}`, task]))), unreadable: answer.unreadable.map(item => item.plan_key) }
        const changed = ownerOfCards(value) !== ownerOfCards(kept.value), memo = memos.get(id)
        kept.value = value
        // The chart was sent without waiting for this read: a new version carries the button.
        if (changed && memo) memo.version++
      }).catch(() => {}).finally(() => { kept.read = null })
    }
    return kept.read ? kept.read.then(() => kept.value) : Promise.resolve(kept.value)
  }
  const staleDeclarations = id => { const kept = declared.get(id); if (kept) kept.stale = true }
  // Recorded diagrams of a task as refs, from a witness list row or a display read row.
  const refsOf = row => (Array.isArray(row) ? row : row?.sources ?? []).flatMap(source => [source?.function, source?.data_flow, source?.state].filter(Boolean))
  // The card key "diagram" (「図面で見る」): only on a bound chart, for a task with declared files or recorded diagrams.
  const withButton = (id, memo, content) => {
    if (!codeCharts.isCode?.(id) || !content?.cards?.length) return content
    declarationsOf(id)
    const kept = declared.get(id).value
    return { ...content, cards: content.cards.map(card => kept.tasks.get(card.id)?.declaration?.owns?.length || refsOf(memo.projection?.diagrams?.get(card.id)).length ? { ...card, diagram: true } : card) }
  }
  const snapshotOf = (id, memo) => ({ schema: 'bellteam.lattice-chart.v1', epoch, version: memo.version, at: iso(now()), projectId: id, ...withButton(id, memo, memo.content) })

  // Diagram builds are queued by chart events, never by a timer. `effect` is the triggering root call: a private repository's token is asked only inside it.
  async function queueBuilds(ids, effect, options) {
    const repos = [...new Set(ids.flatMap(id => snapshots?.authReposFor?.(id) ?? []))]
    const tokens = repos.length && effect ? await acquireRepoTokens(repos, effect) : null
    const signal = backgroundController.signal
    const jobs = ids.map(id => Promise.resolve(snapshots?.request?.(id, tokens, signal, options)))
    snapshotting = Promise.all([snapshotting, ...jobs.map(job => job.catch(() => {}))])
    return { jobs }
  }
  // Every chart bound to the same repository.
  const sameRepo = projectId => {
    const repo = codeCharts.repoOf?.(projectId)?.toLowerCase()
    return repo ? (codeCharts.ids?.() ?? [projectId]).filter(id => codeCharts.repoOf(id)?.toLowerCase() === repo) : []
  }
  let generationBuilt = false
  function commit(id, memo, content) {
    const key = JSON.stringify({ ...content, verifiedAt: content.state === 'verified' ? null : content.verifiedAt })
    memo.content = content
    if (key !== memo.key) { memo.key = key; memo.version++ }
  }

  // Callers reading one chart at once (several clients' lists after a boot, a refresh) share one read: each used to spawn its own, and the 3-process gate (a466f) queued them past 60 s.
  // Callers match the live policy and source token here; the display read itself is shared below, whatever the policy.
  const flights = new Map()
  // One display read per chart and token, whoever asks: refresh and chart calls (with a row), nudge / deliver / link / tasks.state (without one)
  // and the list refresh (cancellable) each started their own (live 2026-12-29: up to 4 at once, up to 13.9 CPU-s each).
  // A caller's signal ends only its own wait; the CLI child is killed when every holder has cancelled.
  const reads = new Map() // chart id -> Map(token -> flight)
  function displayRead(id, token, signal, began) {
    // Before any child: a flight left with no holder and no handler would take the whole process down on its rejection.
    if (signal?.aborted) return Promise.reject(signal.reason)
    const args = ['todo', 'display', 'read', '--json', '--open']
    if (token === null) return lattice(id, args, signal)
    const of = reads.get(id) ?? reads.set(id, new Map()).get(id)
    const drop = flight => { if (of.get(token) !== flight) return; of.delete(token); if (!of.size && reads.get(id) === of) reads.delete(id) }
    let flight = of.get(token)
    if (!flight) {
      const controller = new AbortController(), made = flight = { controller, holders: 0, began: now() }
      flight.answer = lattice(id, args, controller.signal).finally(() => drop(made))
      of.set(token, flight)
    }
    flight.holders++
    began(flight.began) // every holder measures the whole read, so a late joiner never shortens the re-read gap
    if (!signal) return flight.answer
    return new Promise((resolve, reject) => {
      const stop = () => { if (--flight.holders === 0) { drop(flight); flight.controller.abort(signal.reason) } reject(signal.reason) }
      signal.addEventListener('abort', stop, { once: true })
      flight.answer.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop))
    })
  }
  // `limit` (a chart call's deadline) cancels the display reads this read starts, as a failed read; callers that join the flight share its answer.
  function sync(id, members, row, byId, live = false, signal, limit) {
    if (signal || row?.source === undefined || row.source === null) return syncOnce(id, members, row, byId, live, signal, limit)
    const key = JSON.stringify([id, live, row.source, othersOf(memos.get(id) ?? {}).map(other => byId?.get(other) ?? null)])
    if (flights.has(key)) return flights.get(key)
    const flight = syncOnce(id, members, row, byId, live, undefined, limit).finally(() => flights.delete(key))
    flights.set(key, flight)
    return flight
  }
  // Lattice 0.138.0 reads every plan of the working store, finished ones too, until the chart is archived once (README L4c); later finishes archive themselves.
  // The record is loaded once per child generation into one object, and its writes queue: 16 charts sync at once and share one temp file name.
  const archiving = new Map(), archiveSettled = new Set()
  let archiveRecord, recordWrite = Promise.resolve()
  async function archiveOnce(id) {
    const record = await (archiveRecord ??= cli.readArchiveRecord())
    const from = record[id] ? 'archived' : 'untried'
    if (!tagged(archiveMachine, from, 'tries')) return false
    const moving = step(archiveMachine, from, 'FIRST_READ')
    const result = await cli.run({ id, args: ['todo', 'archive', '--json'], env: { LATTICE_SEAT_ID: 'scheduler' }, input: null })
    const answer = parse(result.stdout) ?? parse(result.stderr)
    // A chart with no Store has nothing to move, now or later (a new one is written by 0.138.0 from the start).
    if (step(archiveMachine, moving, result.exitCode !== 0 && answer?.code !== 'STORE_UNINITIALIZED' ? 'FAILED' : 'MOVED') === 'failed') {
      log(`lattice-archive ${id} ${answer?.code ?? latticeCliCode(result.exitCode, result.stderr)}`)
      return true // a killed or failed move may have moved something
    }
    record[id] = { at: iso(now()) }
    recordWrite = recordWrite.then(() => cli.writeArchiveRecord(record)).catch(error => log(`lattice-archive-record ${error?.code ?? 'FAILED'}`))
    await recordWrite
    return result.exitCode === 0 && answer?.archived?.length > 0
  }
  // One attempt per chart and child generation; true = the chart's token may have moved.
  function archived(id) {
    if (!archiving.has(id)) archiving.set(id, archiveOnce(id)
      .catch(error => { log(`lattice-archive ${id} ${error?.code ?? 'FAILED'}`); return true })
      .finally(() => archiveSettled.add(id)))
    return archiving.get(id)
  }
  const invalidate = memo => { memo.state = step(memoMachine, memo.state, 'INVALIDATE') }
  async function syncOnce(id, members, row, byId, live = false, signal, limit) {
    let memo = memos.get(id)
    if (!memo) memos.set(id, memo = { token: null, version: 0, key: null, content: null, projection: null, read: null, ready: null, meta: null, view: null, state: memoMachine.initial, logged: null, readAt: null, readMs: 0 })
    const settled = archiveSettled.has(id), moved = await archived(id)
    // The caller stopped waiting while the chart was being archived; the move itself goes on.
    if (signal?.aborted || limit?.aborted) return memo
    // Tokens taken before the move are stale: ask again.
    const stale = moved && !settled
    const current = await token(id, memo, row && !stale ? row.source : undefined, stale ? undefined : byId)
    const rosterBad = await members(), viewKey = viewOf(memo, rosterBad)
    const same = memo.content && memo.state === 'fresh' && current !== null && current === memo.token
    if (same && viewKey === memo.view) return memo
    // A roster change or another chart's new memo version only re-projects the kept read; no CLI.
    if (same) return project(id, memo, memo.read, memo.meta, rosterBad, viewKey)
    // A live caller never starts a second read while one runs: `readAt` moves only when a read ends.
    if (live && memo.content && (reads.has(id) || now() - memo.readAt < Math.max(READ_GAP_MS, READ_GAP_FACTOR * memo.readMs))) return memo
    let read, meta, ready, focus = null
    const previousRead = memo.read
    let began = now()
    try {
      // A caller without a row (tasks.state, link, plan list, the clone starts, a permission write's entry sync) has just taken `current` from K2: the same rule as a row that answered K2.
      ;[read, meta] = await Promise.all([displayRead(id, current, signal ?? limit, at => { began = at }), metaOf(id, row ?? { source: current })])
      if (signal?.aborted) return memo
      // Another holder of the same read has already applied it: nothing to project again.
      if (memo.read === read && memo.token === current && memo.state === 'fresh' && memo.view === viewKey) return memo
      // Open read v2 (Lattice 0.114.0) carries next_ready; a verified read without it is an older Lattice: ask `todo status` as before.
      const answer = read?.state === 'verified' && !Array.isArray(read.next_ready) ? await lattice(id, ['todo', 'status', '--json'], signal ?? limit).catch(error => error) : read
      ready = readyOf(read, answer)
      // Lattice's own oldest-goal focus (README, Oldest-goal focus), from the same answer as next_ready; passed through, never worked out here. A Lattice before 0.134.0 sends no goal/tree lists: no focus.
      const ids = value => Array.isArray(value) && value.every(id => typeof id === 'string') ? value : null
      const goalCardIds = ids(answer?.focus_goal_card_ids), cardIds = ids(answer?.focus_tree_card_ids)
      focus = typeof answer?.focus_plan_key === 'string' && answer.focus_plan_key && goalCardIds && cardIds ? { planKey: answer.focus_plan_key, goalCardIds, cardIds } : null
    } catch (error) {
      if (signal?.aborted || signal && previousRead !== memo.read) return memo
      invalidate(memo)
      Object.assign(memo, { readAt: now(), readMs: now() - began })
      if (memo.logged !== error.code) { memo.logged = error.code; log(`lattice-read ${id} ${error.code ?? 'LATTICE_CLI_FAILED'}`) }
      commit(id, memo, unreadable(memo.content))
      return memo
    }
    if (signal?.aborted || signal && previousRead !== memo.read) return memo
    // A read Lattice could not verify still exits 0: its inconsistency code is the only record of why a plan list was refused (d0a42588).
    const fault = read?.state !== 'verified' && read?.inconsistency?.code ? `${read.inconsistency.code} ${read.inconsistency.detail?.reason ?? '-'}` : null
    if (fault && memo.logged !== fault) log(`lattice-read ${id} ${fault}`)
    if (memo.token !== null && memo.token !== current) staleDeclarations(id)
    Object.assign(memo, { token: current, state: step(memoMachine, memo.state, 'READ'), logged: fault, read, meta, ready, focus, readAt: now(), readMs: now() - began })
    return project(id, memo, read, meta, rosterBad, viewKey)
  }
  function project(id, memo, read, meta, rosterBad, viewKey) {
    // shortcut: the other chart's title/producer come from its memo as last read (none until the child reads it once); its state is Lattice's own, read now.
    const elsewhere = (projectId, cardId) => {
      const other = memos.get(projectId)?.content, card = other?.cards?.find(item => item.id === cardId)
      return other && { chartName: other.name, title: card?.title ?? null, producer: card?.producer ?? null }
    }
    const projection = projectChart({ read, ready: memo.ready, focus: memo.focus, members: roster, previous: memo.projection, elsewhere })
    const known = new Map(roster.filter(member => !member.deleting).map(member => [member.id, member]))
    Object.assign(memo, { projection, view: viewKey })
    const createdBy = meta.createdBy ?? projection.createdBy
    commit(id, memo, { name: meta.name, createdBy, coordinator: isCoordinator(createdBy), state: projection.state, verifiedAt: projection.verifiedAt,
      degraded: rosterBad ? ['members'] : [],
      members: projection.memberIds.filter(botId => known.has(botId)).map(botId => ({ botId, name: known.get(botId).name, color: known.get(botId).color,
        avatarVersion: known.get(botId).avatarVersion })),
      cards: projection.cards, edges: projection.edges, waits: projection.waits, phases: projection.phases, externals: projection.externals, history: { closed: projection.closedTasks }, focus: projection.oldestGoal })
    return memo
  }

  // One roster read per root call; a failed read keeps the last roster and reports true.
  const rosterReader = effect => {
    let pending
    // A body older than the jobTitle param refuses it as LATTICE_INVALID; ask it the old way.
    // `sessions` is asked only for the diagram gate; a body older than a param refuses it, and each is dropped in turn.
    const older = next => error => { if (error?.code !== 'LATTICE_INVALID') throw error; return next() }
    const titled = () => effect('members.list', { jobTitle: true }).catch(older(() => effect('members.list', {})))
    const list = () => diagramGate.active() ? effect('members.list', { jobTitle: true, sessions: true }).catch(older(titled)) : titled()
    return () => pending ??= readCoordinator().then(list).then(value => { roster = value.members; return false }, () => true).then(bad => { noteRoster(); return bad })
  }
  async function syncAll(ids, effect, rows = new Map(), byId, live = false, limit) {
    const members = rosterReader(effect)
    return pool(ids, id => sync(id, members, rows.get(id), byId, live, undefined, limit))
  }
  // A caller without a list asks K2 once for its charts and their known external charts (as the daily connection check and the chart read do), not once per chart or pool turn.
  // `rows` gives names when the caller has a list; `existing` leaves out a chart the probe did not find (a failed probe finds none). Answers id -> memo.
  async function syncProbed(ids, effect, { rows, existing = false } = {}) {
    const sources = await sourcesOf([...new Set(ids.flatMap(id => [id, ...othersOf(memos.get(id) ?? {})]))])
    const wanted = existing ? ids.filter(id => sources.get(id) != null) : ids
    const synced = await syncAll(wanted, effect, new Map(wanted.map(id => [id, { ...rows?.get(id), id, source: sources.get(id) ?? null }])), sources)
    return new Map(wanted.map((id, i) => [id, synced[i]]))
  }
  const sessionOf = botId => roster.find(member => member.id === botId)?.session
  const rowsOf = (id, memo) => chartRows(id, memo.content, memo.projection, sessionOf)
  // README "Private repositories": anonymous first; the token is asked only after GitHub refuses, inside a live root call.
  const AUTH_FAILED = 'DIAGRAM_REPO_AUTH_FAILED'
  const fetchOne = (repo, seconds, token, signal) => cli.fetchDiagrams(repo, seconds, token, {}, signal)
    .then(result => ({ repo, ...result }), () => ({ repo, exitCode: null }))
  async function credentialOf(repo, effect, ms) {
    let timer
    try {
      const value = await Promise.race([effect('diagrams.credential', { repository: repo }),
        new Promise((_, reject) => { timer = setTimeout(reject, ms) })])
      return value.ok ? { token: value.token } : { outcome: value.outcome }
    } catch { return { outcome: 'unavailable' } } finally { clearTimeout(timer) }
  }
  const fetched = result => result.code === AUTH_FAILED ? 'AUTH_FAILED' : result.exitCode === 0 ? 'FETCHED' : 'FAILED'
  // One limit covers the anonymous fetch, the token and the authenticated fetch.
  async function fetchForCall(repo, effect, seconds) {
    const deadline = now() + seconds * 1000
    const first = await fetchOne(repo, seconds)
    const asking = step(fetchMachine, 'anonymous', fetched(first))
    if (asking !== 'asking') return first
    const { token, outcome } = await credentialOf(repo, effect, Math.max(0, deadline - now()))
    const left = Math.floor((deadline - now()) / 1000)
    if (step(fetchMachine, asking, token === undefined || left < 1 ? 'NO_TOKEN' : 'TOKEN') !== 'authenticated') return { ...first, credential: outcome ?? 'unavailable' }
    const second = await fetchOne(repo, left, token)
    return fetched(second) === 'AUTH_FAILED' ? { ...second, credential: 'refused' } : second
  }
  // The first fetch of a listed repository takes its whole history: once per child generation, never inside a seat call.
  const stored = new Set(), needsCredential = new Set()
  let background = Promise.resolve()
  function fetchInBackground(repos, token) {
    const { signal } = backgroundController
    background = background.then(() => signal.aborted ? undefined : pool(repos, async repo => {
      if (signal.aborted) return
      const result = await fetchOne(repo, 600, token, signal).catch(() => null)
      if (!result || signal.aborted) return
      const { exitCode, code } = result
      const next = step(fetchMachine, token === undefined ? 'anonymous' : 'authenticated', fetched(result))
      if (next === 'done') return
      log(`lattice-diagram-fetch ${repo} ${exitCode}${token !== undefined && code === AUTH_FAILED ? ' refused' : ''}`)
      if (next === 'asking') needsCredential.add(repo)
      else if (code !== AUTH_FAILED && step(fetchMachine, next, 'RETRY') === 'anonymous') stored.delete(repo)
    }))
  }
  // Acquire one read-only GitHub token per account while the root RPC is still active, never inside detached background work.
  async function acquireRepoTokens(repos, effect) {
    const accounts = new Map(), tokens = new Map()
    for (const repo of repos) {
      if (!repo || !repo.includes('/')) continue
      const owner = repo.split('/')[0].toLowerCase()
      if (!accounts.has(owner)) accounts.set(owner, repo)
    }
    await Promise.all([...accounts].map(async ([owner, repo]) => {
      const { token, outcome } = await credentialOf(repo, effect, 25_000)
      if (token !== undefined) tokens.set(owner, token)
      else log(`lattice-code-credential ${repo} ${outcome ?? 'unavailable'}`)
    }))
    return tokens
  }
  // Asked once per account, within the sweep's own call: a background fetch has no root to ask in.
  async function fetchPrivate(repos, effect) {
    const accounts = new Map()
    for (const repo of needsCredential) {
      if (!repos.includes(repo) || (existsSync(diagramGate.store(repo)) && step(fetchMachine, 'asking', 'STORED') === 'done')) { needsCredential.delete(repo); continue }
      const owner = repo.split('/')[0].toLowerCase()
      accounts.set(owner, [...accounts.get(owner) ?? [], repo])
    }
    await Promise.all([...accounts.values()].map(async owned => {
      const { token, outcome } = await credentialOf(owned[0], effect, 25_000)
      const next = step(fetchMachine, 'asking', token !== undefined ? 'TOKEN' : outcome === 'unavailable' || outcome === 'error' ? 'UNAVAILABLE' : 'NO_TOKEN')
      if (next === 'asking') return
      for (const repo of owned) needsCredential.delete(repo)
      if (next === 'authenticated') fetchInBackground(owned, token)
      else log(`lattice-diagram-fetch ${owned[0].split('/')[0]} ${outcome}`)
    }))
  }
  // Every entry from every chart, whatever its reminder switch says. True = K1 answered in this call.
  async function syncEntries(effect) {
    if (!diagramGate.active()) return false
    const { state, repos } = diagramGate.config()
    if (state === 'on') await fetchListed(repos, effect)
    let read = false
    try {
      const { ids, rows } = await listed()
      read = true
      const synced = await syncAll(ids, effect, rows, tokensOf(rows))
      diagramGate.apply(new Map(ids.map((id, i) => [id, rowsOf(id, synced[i])])), { complete: true })
    } catch (error) { log(`lattice-diagram-gate ${error?.code ?? 'FAILED'}`) }
    return read
  }
  async function fetchListed(repos, effect) {
    const fresh = repos.filter(repo => !stored.has(repo) && !existsSync(diagramGate.store(repo)))
    for (const repo of repos) stored.add(repo)
    if (fresh.length) fetchInBackground(fresh)
    await fetchPrivate(repos, effect)
  }
  // Before the seat's answer returns: its next edit is judged by this entry.
  async function syncChartEntries(projectId, effect) {
    if (!effect || !diagramGate.active()) return
    try {
      const [synced] = await syncAll([projectId], effect)
      diagramGate.apply(new Map([[projectId, rowsOf(projectId, synced)]]))
    } catch (error) { log(`lattice-diagram-gate ${error?.code ?? 'FAILED'}`) }
  }
  const listed = async options => { const rows = await cli.list(options); remember(rows); return { ids: rows.map(row => row.id), rows: new Map(rows.map(row => [row.id, row])), alerts: rows.waitAlerts ?? { deadlocks: [], brokenWaits: [] } } }
  // A chart Lattice no longer has leaves the known rows at once, not at the next list (L3).
  const forget = id => { catalogueRows.delete(id); memos.delete(id) }
  const mustExist = async id => { if (!await cli.exists(id)) throw latticeError('LATTICE_CHART_NOT_FOUND', 404) }
  // Dead schedule 接続 check (README L28): at most every 5 min; a dead wait is told only when two checks in a row saw it, so a schedule created a moment after its 接続 is never reported.
  // null = not checked (a failed read of either side is never "dead"; the told records stay).
  const scheduleCheck = { at: -Infinity, seen: new Set() }
  async function deadScheduleCheck(effect, projectIds) {
    if (now() - scheduleCheck.at < 300_000 || !projectIds.length) return null
    let schedules, waits
    try {
      schedules = (await effect('schedules.read', {}))?.schedules
      if (!Array.isArray(schedules)) return null // an older body: no such effect, nothing is judged
      waits = await cli.waits(projectIds[0])
    } catch (error) { log(`lattice-schedule-check ${error?.code ?? 'FAILED'}`); return null }
    scheduleCheck.at = now()
    const dead = deadScheduleWaits(waits.waiting, schedules), before = scheduleCheck.seen
    scheduleCheck.seen = new Set(dead.map(item => item.id))
    return dead.filter(item => before.has(item.id))
  }
  // Missing Approval Box card check (README L28b): at most every 5 min, one batch effect per 100 candidates; null = not checked (an older body, a failed effect), the told records stay.
  const orphan = { at: -Infinity, seen: new Map() }
  async function orphanCardCheck(effect, charts, laneOf) {
    if (now() - orphan.at < 300_000) return null
    const candidates = orphanCandidates(charts, laneOf), results = {}
    try {
      for (let i = 0; i < candidates.length; i += 100) Object.assign(results, (await effect('approvals.openCards', { tasks: candidates.slice(i, i + 100).map(({ projectId, plan, taskId }) => ({ projectId, plan, taskId })) }))?.results)
    } catch (error) { log(`lattice-orphan-check ${error?.code ?? 'FAILED'}`); return null }
    orphan.at = now()
    return orphanCards(candidates, results, orphan.seen, now())
  }
  // Connection checks (README "Connection checks"): the reads both triggers judge from.
  const entryCheck = createEntryCheck({ now })
  const showTask = async (project, plan, task) => (await lattice(project, ['todo', 'show', '--plan', plan, '--task', task, '--json'])).task
  const scheduleRows = async effect => { const rows = (await effect('schedules.read', {}))?.schedules; if (!Array.isArray(rows)) throw latticeError('LATTICE_UNAVAILABLE', 503); return rows }
  const laneName = lane => roster.find(member => member.id === lane)?.name ?? lane
  // -> the rules a wait breaks, [] = fine or nothing to judge, null = unavailable (a failed read or decision).
  async function judgeWait(effect, wait, rows, daily) {
    try {
      await rosterReader(effect)().catch(() => {})
      const state = await connectionState(wait, { show: showTask, rows, laneName, daily })
      return state ? await ask(effect, state) : []
    } catch (error) { log(`lattice-connection-check ${error?.code ?? 'FAILED'}`); return null }
  }
  // Before the write lane is taken: a seat's (and set_schedule's) `todo connect condition add`. null = write it.
  async function connectionRefusal(params, effect) {
    if (!effect || !isConditionAdd(params.args)) return null
    const rules = await entryCheck({ project: params.projectId, args: params.args }, wait => judgeWait(effect, wait, () => scheduleRows(effect), false))
    if (!rules) return null
    return refusal(rules, { web: isWeb(await webSeats(effect), params.from), schedule: params.args.some(arg => arg.startsWith('schedule:')) })
  }
  // Every open task / schedule wait at least a day old, of every chart; a future once schedule, a process wait and a missing schedule are not candidates.
  async function openWaits(effect, known, list) {
    const rows = known ?? (await list()).rows, ids = [...rows.keys()]
    const memoOf = await syncProbed(ids, effect, { rows, existing: true })
    if (ids.length && !memoOf.size) throw latticeError('LATTICE_UNAVAILABLE', 503)
    const schedules = new Map((await scheduleRows(effect)).map(row => [row.id, row]))
    const laneOf = laneResolver(roster), waits = []
    for (const [project, memo] of memoOf) {
      const owner = laneOf(rows.get(project)?.createdBy)
      if (memo.content.state !== 'verified' || memo.content.degraded?.length || !owner || owner === 'owner') continue
      for (const card of memo.content.cards) {
        if (card.state === 'done' || card.state === 'retired') continue
        for (const wait of card.connections ?? []) {
          if (wait.kind !== 'task' && wait.kind !== 'schedule' || !(now() - Date.parse(wait.since) >= 86_400_000)) continue
          let to
          if (wait.kind === 'task') to = 'task:' + wait.ref.replace(':', '/')
          else {
            const id = wait.ref.replace(/^schedule:/u, ''), row = schedules.get(id)
            if (id.startsWith('pw-') || !row || row.kind === 'once' && Date.parse(row.nextRunAt) > now()) continue
            to = 'schedule:' + id
          }
          waits.push({ project, plan: card.plan, task: card.taskId, to, reason: wait.kind === 'task' ? wait.reason : null, owner })
        }
      }
    }
    return waits
  }
  async function connectionAudit(effect, known, list = listed) {
    try {
      const record = await cli.readAuditRecord()
      let rows
      await auditTick(record, { effect, log, now, save: () => cli.writeAuditRecord(record), webSeats: () => webSeats(effect),
        collect: () => openWaits(effect, known, list),
        judge: wait => judgeWait(effect, wait, () => rows ??= scheduleRows(effect), true) })
    } catch (error) { log(`lattice-connection-audit ${error?.code ?? 'FAILED'}`) }
  }
  async function readChart(projectId, effect, limit, fresh = false) {
    // One K2 probe answers both the existence check and the read's change token.
    const wanted = [projectId, ...othersOf(memos.get(projectId) ?? {})]
    // Held tokens need no process for `chart` (README L4d); `diagrams.feed` probes as before.
    const sources = (fresh ? null : cli.held?.(wanted)) ?? await cli.sources(wanted).catch(() => null)
    if (!sources) await mustExist(projectId) // a failed probe: the existence check reports it as before
    else if (sources.get(projectId) == null) throw latticeError('LATTICE_CHART_NOT_FOUND', 404)
    const [memo] = sources ? await syncAll([projectId], effect, new Map([[projectId, { id: projectId, source: sources.get(projectId) }]]), sources, false, limit) : await syncAll([projectId], effect, undefined, undefined, false, limit)
    return snapshotOf(projectId, memo)
  }
  // At the deadline the answer is the failed-read answer, never a parent IPC timeout: queued merged probes are not waited for.
  async function chartWithDeadline(projectId, effect, fresh = false) {
    const limit = new AbortController()
    let timer
    const late = new Promise(resolve => {
      timer = setTimeout(() => {
        limit.abort(latticeError('LATTICE_CLI_TIMEOUT', 503))
        const memo = memos.get(projectId)
        if (memo) invalidate(memo)
        log(`lattice-read ${projectId} LATTICE_CHART_DEADLINE`)
        resolve(snapshotOf(projectId, { version: memo?.version || 1, content: unreadable(memo?.content) }))
      }, chartDeadlineMs)
    })
    try { return await Promise.race([readChart(projectId, effect, limit.signal, fresh), late]) } finally { clearTimeout(timer) }
  }
  let listRefresh, pendingList, listPaused = false
  function refreshList(charts, rows, byId, rosterBad) {
    if (listPaused) return
    pendingList = { charts, rows, byId, rosterBad }
    if (listRefresh || !charts.length) return
    const controller = new AbortController()
    const refresh = async () => {
      while (pendingList && !controller.signal.aborted) {
        const next = pendingList
        pendingList = undefined
        // The shared pool (README L6a): serial reads left a cold boot under setup load short of two nonempty charts inside the 30 s list wait. The CLI slots still bound the processes.
        await pool(next.charts.map(chart => chart.projectId), async projectId => {
          if (controller.signal.aborted) return
          // A newer catalogue can remove a chart or move its source before this read starts.
          const current = pendingList ?? next
          const row = current.rows.get(projectId)
          if (row) await sync(projectId, () => current.rosterBad, row, current.byId, true, controller.signal)
        })
      }
    }
    // Let the root response go out before refreshing even a purely in-memory projection.
    const completion = new Promise(resolve => setImmediate(resolve)).then(refresh)
      .catch(() => log('lattice-list-refresh failed')).finally(() => { listRefresh = undefined })
    listRefresh = { controller, completion }
  }

  async function offload(id, args, options) {
    const result = await cli.offload(id, args, options)
    const answer = parse(result.stdout) ?? parse(result.stderr)
    if (result.exitCode === 0 && answer) return { answer }
    return { refused: typeof answer?.code === 'string' ? answer.code : latticeCliCode(result.exitCode, result.stderr) }
  }

  const api = {
    epoch,
    resumeListRefresh() {
      listPaused = false
      if (backgroundController.signal.aborted) backgroundController = new AbortController()
    },
    drainAcks: () => Promise.all([notices.idle(), maintaining, background, snapshotting]),
    // A move outlives a chart deadline or a cancelled list refresh: the generation ends only after it.
    drainArchives: async () => { await Promise.allSettled([...archiving.values()]); await recordWrite },
    acksPending: () => notices.busy(),
    async stopListRefresh() {
      listPaused = true
      pendingList = undefined
      backgroundController.abort()
      listRefresh?.controller.abort()
      await listRefresh?.completion
    },
    async charts(params, effect, waited = false) {
      const [{ rows }, rosterBad] = await Promise.all([listed({ forSummary: true }), rosterReader(effect)()])
      for (const id of memos.keys()) if (!rows.has(id)) memos.delete(id)
      const byId = tokensOf(rows)
      let unread = false
      const charts = await Promise.all([...rows.values()].map(async row => {
        const memo = memos.get(row.id)
        // The list never waits for a probe: a token still being re-read leaves the version out.
        const pending = memo && (row.source === undefined || !byId.complete && othersOf(memo).some(other => !byId.has(other)))
        const current = memo?.content && !pending ? await token(row.id, memo, row.source ?? null, byId) : null
        const createdBy = row.createdBy ?? memo?.projection?.createdBy ?? null
        // Callers that cache cards must ask for a fresh detail when this summary is stale.
        const version = current !== null && current === memo.token && memo.state === 'fresh' && memo.view === viewOf(memo, rosterBad)
          ? { epoch, version: memo.version } : {}
        if (!memo?.content) unread = true
        return { projectId: row.id, name: row.name, coordinator: isCoordinator(createdBy), createdBy, ...version,
          counts: memo?.projection?.counts ?? { total: 0, done: 0, working: 0, waiting: 0, blocked: 0, connections: 0 },
          activeMembers: [...new Set((memo?.content?.cards ?? []).filter(card => card.state === 'in-progress' && card.producer).map(card => card.producer))].sort(),
          updatedAt: memo?.projection?.updatedAt ?? null, state: memo?.content?.state ?? 'unavailable' }
      }))
      charts.sort((a, b) => b.coordinator - a.coordinator || (b.updatedAt ? Date.parse(b.updatedAt) : -Infinity) - (a.updatedAt ? Date.parse(a.updatedAt) : -Infinity)
        || a.projectId.localeCompare(b.projectId))
      refreshList(charts, rows, byId, rosterBad)
      // Released desktop clients consume auto-open on the first successful list.
      if (unread && charts.filter(chart => chart.counts.total > 0).length < 2) {
        // The background read above is under way: answer once it has read the charts, and refuse only if it never does or the child is quiescing (desktop auto-open needs real counts).
        if (waited) throw latticeError('LATTICE_LIST_UNREAD', 503)
        const readEnough = () => [...rows.keys()].every(id => memos.get(id)?.content) || [...rows.keys()].filter(id => memos.get(id)?.projection?.counts.total > 0).length >= 2
        for (const stop = Date.now() + firstListWaitMs; !readEnough() && !listPaused && Date.now() < stop;) await new Promise(resolve => setTimeout(resolve, 50))
        return this.charts(params, effect, true)
      }
      return { schema: 'bellteam.lattice-charts.v1', at: iso(now()), charts }
    },
    chart: ({ projectId }, effect) => chartWithDeadline(projectId, effect),
    // One page of the closed trees' finished cards, read from Lattice only now (README L24, a457); nothing is kept, so a closed card never sits in the memo.
    // L31, port `lattice-retention`: a Lattice refusal is returned as its code.
    async 'retention.charts'() {
      return { project_ids: (await cli.list()).map(row => row.id) }
    },
    async 'retention.list'({ project_id: id, before }) {
      const { answer, refused } = await offload(id, ['list', '--before', before, '--json'])
      if (refused === 'STORE_UNINITIALIZED') return { items: [] }
      return refused ? { refused } : { items: answer.plans.map(plan => ({ item_id: `${id}#${plan.plan_key}`, bytes: plan.bytes, in_git: plan.in_git })) }
    },
    async 'retention.export'({ item_id: item, to }) {
      const { projectId, plan } = latticeItem(item)
      const { answer, refused } = await offload(projectId, ['export', '--plan', plan, '--to', to, '--json'], { limitMs: 30 * 60_000 })
      return refused ? { refused } : { digest: answer.digest }
    },
    async 'retention.remove'({ item_id: item, digest, before, in_git: inGit }) {
      const { projectId, plan } = latticeItem(item)
      // `--commit-store` must be the last argument (Lattice reads it there).
      const args = ['remove', '--plan', plan, ...digest !== undefined ? ['--digest', digest] : ['--delete', '--before', before], '--json', ...inGit ? ['--commit-store'] : []]
      const { answer, refused } = await offload(projectId, args, { limitMs: 10 * 60_000, write: true })
      const memo = memos.get(projectId)
      if (memo) invalidate(memo)
      staleDeclarations(projectId)
      return refused ? { refused } : { outcome: answer.outcome, ...answer.state && { state: answer.state }, ...answer.removed && { digest: answer.removed.digest } }
    },
    async history({ projectId, before, limit }, effect) {
      await mustExist(projectId)
      await rosterReader(effect)()
      let result
      try { result = await lattice(projectId, ['todo', 'display', 'history', '--json', '--limit', String(limit), ...before === null ? [] : ['--before', before]]) } catch (error) {
        throw error.code === 'LATTICE_CLI_EXIT_2' ? latticeError('LATTICE_INVALID') : latticeError(/^LATTICE_CLI_(?:EXIT_[0-9]{1,3}|TIMEOUT|SPAWN_FAILED|FAILED|BAD_JSON)$/u.test(error.code) ? error.code : 'LATTICE_HISTORY_READ_FAILED', 503) // exit 2 = Lattice refused the cursor or the limit
      }
      const page = projectHistory({ result, members: roster })
      const known = new Map(roster.filter(member => !member.deleting).map(member => [member.id, member]))
      return { schema: 'bellteam.lattice-history.v1', projectId, at: iso(now()), state: page.state, closed: page.closed,
        members: page.memberIds.filter(botId => known.has(botId)).map(botId => ({ botId, name: known.get(botId).name, color: known.get(botId).color, avatarVersion: known.get(botId).avatarVersion })),
        cards: page.cards, next: page.next }
    },
    // Returns each chart whose version moved since it was last returned here, so a read by another caller is never lost to subscribers.
    async refresh({ projectIds }, effect) {
      // One K2 call for the round; a failed probe keeps every chart in it, where its read reports degraded:['lattice-read'].
      // The same process also answers for each asked chart's external predecessors (their tokens join the chart's token).
      const wanted = [...new Set([...projectIds, ...projectIds.flatMap(id => othersOf(memos.get(id) ?? {}))])]
      const sources = await cli.sources(wanted).catch(() => null)
      const ids = projectIds.filter(id => !sources || sources.get(id) !== null)
      const snapshots = []
      ;(await syncAll(ids, effect, new Map(sources ? ids.map(id => [id, { id, source: sources.get(id) }]) : []), sources ?? undefined, true)).forEach((memo, i) => {
        if (memo.version !== memo.pushed) { memo.pushed = memo.version; snapshots.push(snapshotOf(ids[i], memo)) }
      })
      // A seat write or an Owner action reads at once (facade run/ownerTask/unblock); only an outside write waits for the tick.
      quiet = snapshots.length ? 0 : quiet + 1
      return { snapshots, nextRefreshMs: refreshMs * [1, 5, 15][Math.min(quiet, 2)] }
    },
    // `name` alone (args []) only names the chart; with args it names it and then runs the command.
    // A read-only seat run on an existing chart runs beside writes: no per-chart lock, no maintenance (README L3).
    // A chart of the last list is known without a probe (L3); Lattice itself answers for one removed since.
    // A command word sent as `name` (with no command in args) is a mistyped call, not a chart name: {name:'session-context', args:[]} overwrote one (2026-12-07).
    run: async (params, effect, signal) => params.args[0] === 'diagrams' && params.args[1] === 'fetch'
      // The host's own fetch before a set (README "Diagram gate"): no chart, no lane, no lock.
      ? { exitCode: 0, result: { repositories: await Promise.all(reposOfRefs(params.args.slice(2), diagramGate.config().repos, codeCharts.repoOf?.(params.projectId))
        .map(repo => fetchForCall(repo, effect, 25))) }, stdout: null, stderr: '' }
      : SEAT_COMMANDS.includes(params.name) && !SEAT_COMMANDS.includes(params.args[0])
      ? { exitCode: 1, result: { schema: 'bellteam.lattice-name-refusal.v1', code: 'LATTICE_NAME_IS_COMMAND', next_action: `Nothing changed: "${params.name}" is a command, not a chart name. Put it first in args and leave name out.` }, stdout: null, stderr: '' }
      : latticeRunReads(params) && (catalogueRows.has(params.projectId) || await cli.exists(params.projectId))
      ? runOnce(params, effect, true, signal) : await connectionRefusal(params, effect) ?? written(params.projectId, effect, later => runOnce(params, effect, false, signal, later)),
    // Each new child generation (parent onGeneration): unacked notices of every chart, at most NOTICE_SLICE sends.
    async deliver(params, effect) {
      // The first of a child generation also builds every bound chart: a build lost to a hot swap is made again.
      if (!generationBuilt) {
        generationBuilt = true
        await queueBuilds(codeCharts.ids?.() ?? [], effect).catch(error => log(`lattice-diagram-snapshot ${error?.code ?? 'FAILED'}`))
      }
      await cli.removeNewsRecord?.().catch(error => log(`lattice-news-remove ${error?.code ?? 'FAILED'}`))
      const { ids, rows } = await listed()
      // Once per child generation: what BellTeam kept inside Lattice's root before a102 moves out (names to Lattice, the record to BellTeam's state).
      try { const moved = await cli.migrateLegacy([...rows.values()]); if (moved.names) catalogueRows.clear(); if (moved.names || moved.record) log(`lattice-migrated names=${moved.names} record=${moved.record}`) } catch (error) { log(`lattice-migrate ${error?.code ?? 'FAILED'}`) }
      if ((await aiControl(effect))?.paused) { notices.defer(ids); return { delivered: 0, failed: 0 } }
      await syncEntries(effect)
      await rosterReader(effect)()
      return notices.deliverAll(ids, { roster, effect, lock: noticing })
    },
    // Every minute (README L13-L15): the facade passes enabled project IDs.
    async nudge({ projectIds }, effect) {
      const empty = { charts: 0, prompted: 0, skipped: 0, failed: 0, filed: 0, routed: 0 }
      // One K1 per tick (215 charts, 3.5-8 s each): after the entry sync has listed, the sweep takes the kept copy of that answer, which this child's own writes keep current (L6a).
      const entriesListed = diagramGate.active() && !(await aiControl(effect))?.paused && await syncEntries(effect)
      const tickList = () => listed(entriesListed ? { forSummary: true } : undefined)
      const wantedRepos = codeCharts.pendingAuthRepos?.() ?? []
      const tokens = wantedRepos.length && effect ? await acquireRepoTokens(wantedRepos, effect) : null
      const bgSignal = backgroundController.signal
      for (const id of codeCharts.needsCredentialIds?.() ?? []) maintaining = Promise.all([maintaining, codeCharts.maintain(id, tokens, bgSignal)])
      if (!tagged(warmupMachine, now() - startedAt < firstNudgeMs ? 'warming' : 'sweeping', 'sweeps')) return empty
      const control = await aiControl(effect)
      if (control?.paused) return empty
      snapshots?.gcStores?.(bgSignal)
      try { await snapshots?.deliver(effect) } catch (error) { log(`lattice-diagram-snapshot deliver ${error?.code ?? 'FAILED'}`) }
      // README L12: charts the generation's deliver ran out of time for; a failed read or send ends this part of the tick, the next tick retries.
      if (notices.hasUnvisited()) try { await rosterReader(effect)(); await notices.deliverUnvisited({ roster, effect, lock: noticing }) } catch (error) { log(`lattice-deliver-resume ${error?.code ?? 'FAILED'}`) }
      // Process waits (README L30): rows of the body's schedules.read; a failed read or an older body is no rows (unknown is never a decision to make).
      const pwRows = await effect('schedules.read', {}).then(value => (Array.isArray(value?.schedules) ? value.schedules : []).filter(row => row.source === 'process_wait'), () => [])
      const waits = pwRows.filter(row => row.waitState === 'needs_decision').map(row => processWaitEntry(row, now()))
      // No projectIds (L13): the switches are applied here, to the same list the sweep uses. All OFF and no wait = no reminder sweep (L30); the daily connection check still reads every chart.
      const switches = projectIds === undefined ? await effect('reminders.read', {}) : null
      const anyOn = switches ? switches.default || Object.values(switches.charts).includes(true) : projectIds.length > 0
      if (!anyOn && !waits.length) { await connectionAudit(effect, undefined, tickList); return empty }
      const { rows, alerts: listAlerts } = await tickList()
      for (const id of memos.keys()) if (!rows.has(id)) memos.delete(id)
      const ids = switches ? [...rows.keys()].filter(id => switches.charts[id] ?? switches.default) : projectIds.filter(projectId => rows.has(projectId))
      if (!ids.length && !waits.length) { await connectionAudit(effect, rows); return empty }
      const synced = await syncAll(ids, effect, rows, tokensOf(rows))
      const charts = ids.map((projectId, i) => ({ projectId, name: synced[i].content.name, createdBy: synced[i].content.createdBy, cards: synced[i].content.cards,
        auditPending: synced[i].projection?.auditPending ?? [], focus: synced[i].projection?.focus ?? new Map(),
        sessions: synced[i].projection?.sessions ?? new Map(), diagrams: synced[i].projection?.diagrams ?? new Map(), verified: synced[i].content.state === 'verified' && !synced[i].content.degraded?.length }))
      const laneOf = laneResolver(roster), live = roster.filter(member => !member.deleting)
      // Just before a send: the chart is read again (K2 token, a CLI read only if it moved). A card or audit_pending phase no longer open, or on a chart whose read failed (its memo is then the last good read), is not prompted.
      const fresh = async entries => {
        // A process wait is kept only while its row still needs a decision at the same lease (README L30); the elapsed time is renewed.
        const rowsNow = entries.some(entry => entry.wait) ? await effect('schedules.read', {}).then(value => value.schedules, () => []) : []
        const kept = entries.flatMap(entry => {
          if (!entry.wait) return []
          const row = rowsNow.find(item => item.id === entry.wait.id)
          return row?.source === 'process_wait' && row.waitState === 'needs_decision' && row.leaseCount === entry.wait.leaseCount ? [processWaitEntry(row, now())] : []
        })
        entries = entries.filter(entry => !entry.wait)
        const ids = [...new Set(entries.map(entry => entry.projectId))], reread = new Map((await syncAll(ids, effect)).map((memo, i) => [ids[i], memo]))
        return kept.concat(entries.flatMap(entry => {
          const memo = reread.get(entry.projectId), content = memo.content
          if (entry.auditPhase) {
            const current = content.degraded?.length ? null : (memo.projection?.auditPending ?? [])
              .find(item => item.plan === entry.auditPhase.plan && item.phaseId === entry.auditPhase.phaseId)
            return current ? [{ ...entry, auditPhase: current }] : []
          }
          const current = content.degraded?.length ? null : content.cards.find(item => item.id === entry.card.id && (item.state === 'in-progress' || item.state === 'ready'))
          return current ? [{ ...entry, card: current, focus: memo.projection?.focus?.get(current.id) ?? entry.focus }] : []
        }))
      }
      const independence = (projectId, plan) => lattice(projectId, ['todo', 'independence', '--plan', plan, '--json'])
      // Whether the main seat has started is read from every chart, a switched-off one too (README "Sweep" step 0).
      const starts = async () => [...(await syncProbed([...rows.keys()], effect, { rows })).values()].map(memo => ({ cards: memo.content.cards, holders: memo.projection?.holders, sessions: memo.projection?.sessions,
        verified: memo.content.state === 'verified' && !memo.content.degraded?.length }))
      const holds = await retractHolds()
      const out = await nudgeSweep(charts, { starts, retractHeld: key => liveHold(holds[key], now()), waits, laneOf, log, effect, warned, promptedAt, again, fresh, unjudged, independence, clock: now, stoppable: control !== null })
      // Task end of a process wait (README L30, spec R6): the memo already says whether its task is done or retired; no todo show. Unknown (chart not read, card absent) is never ended.
      for (const id of endedSent) if (!pwRows.some(row => row.id === id)) endedSent.delete(id)
      const memoOf = new Map(charts.map(chart => [chart.projectId, chart]))
      const ended = pwRows.filter(row => !endedSent.has(row.id) && memoOf.get(row.connect.project)?.verified
        && ['done', 'retired'].includes(memoOf.get(row.connect.project).cards.find(card => card.id === `${row.connect.plan}/${row.connect.task}`)?.state)).map(row => row.id)
      if (ended.length) await effect('processWaits.taskEnded', { ids: ended.slice(0, 200) }).then(value => { for (const id of value.accepted) endedSent.add(id) }, error => log(`lattice-wait-task-ended ${error?.code ?? 'FAILED'}`))
      // Owner-lane filing (L18-L19); a failed record read or write ends this part of the tick, the next tick retries.
      let owner = { filed: 0, routed: 0 }
      try {
        owner = await ownerDecisions(charts, { laneOf, names: new Map(live.map(member => [member.id, member.name])), bots: new Set(live.map(member => member.id)),
          records: { read: () => cli.readOwnerRecord(), write: value => cli.writeOwnerRecord(value) }, effect, log })
      } catch (error) { log(`lattice-owner-record ${error?.code ?? 'FAILED'}`) }
      // Deadlock chain to every chart owner, broken wait to its task's chart owner (L28); a failed read or record ends this part of the tick, the next tick retries.
      try {
        const alerts = { ...listAlerts }
        alerts.deadSchedules = await deadScheduleCheck(effect, [...rows.keys()])
        alerts.orphanCards = await orphanCardCheck(effect, charts, laneOf)
        const record = await cli.readWaitAlertRecord()
        if (alerts.deadlocks.length || alerts.brokenWaits.length || alerts.deadSchedules?.length || alerts.orphanCards?.length || Object.keys(record).length) {
          await waitAlertSweep(alerts, { effect, log, record, webSeats: () => webSeats(effect), save: () => cli.writeWaitAlertRecord(record),
            ownerOf: projectId => { const bot = laneOf(rows.get(projectId)?.createdBy); return bot === 'owner' ? null : bot }, fetchChain: async alert => {
              const waits = await cli.waits(alert.charts_involved.find(projectId => rows.has(projectId)) ?? alert.charts_involved[0])
              return ((alert.kind === 'broken' ? waits.broken_waits : waits.deadlocks) ?? []).find(item => item?.id === alert.id) ?? null
            } })
        }
      } catch (error) { log(`lattice-wait-alert ${error?.code ?? 'FAILED'}`) }
      await connectionAudit(effect, rows)
      return { ...out, ...owner, failed: out.failed + synced.filter(memo => memo.content.degraded?.includes('lattice-read')).length }
    },
    // SC1b (README "Seat clones"): what seat-clones needs to know about the tasks it leases. Unknown is never guessed.
    async 'tasks.state'({ taskKeys }, effect) {
      const parts = taskKeys.map(key => key.split('/')), ids = [...new Set(parts.map(([projectId]) => projectId))]
      // One probe says which charts exist and gives the read its tokens; a failed probe finds no chart, so every state is unknown.
      const memoOf = await syncProbed(ids, effect, { existing: true })
      const rows = await effect('schedules.read', {}).then(value => Array.isArray(value?.schedules) ? value.schedules : null, () => null)
      const states = {}
      await Promise.all(parts.map(async ([projectId, plan, task], i) => {
        states[taskKeys[i]] = memoOf.has(projectId) ? await taskState(projectId, memoOf.get(projectId), plan, task, rows).catch(() => 'unknown') : 'unknown'
      }))
      return { states }
    },
    // SC1c (README "Seat clones"): one plain note on the task, any status. Only a definite "no such task" is a refusal value; anything else throws (retryable).
    async 'tasks.note'({ botId, taskKey, text }) {
      const [projectId, plan, task] = taskKey.split('/')
      if (!await cli.exists(projectId)) return { refused: 'CHART_NOT_FOUND' }
      return locked(projectId, async () => {
        // Lattice reads a value starting "--" as a flag.
        const result = await cli.run({ id: projectId, args: ['todo', 'note', '--plan', plan, '--task', task, '--message', text.startsWith('--') ? ` ${text}` : text], env: { LATTICE_SEAT_ID: botId } })
        if (result.exitCode === 0) return { ok: true }
        const code = parse(result.stderr)?.code
        // An archived plan takes no note ever again. It travels as PLAN_NOT_FOUND so an older body's validator accepts it.
        if (code === 'PLAN_ARCHIVED') return { refused: 'PLAN_NOT_FOUND' }
        if (NOTE_REFUSALS.includes(code)) return { refused: code }
        throw latticeError(latticeCliCode(result.exitCode, result.stderr), 503)
      })
    },
    // README "Seat clones": the start seat-clones asks for a clone it has not launched yet; the same path as that clone's own todo start.
    async 'tasks.start'({ botId, sessionName, taskKey }, effect) {
      const [projectId, plan, task] = taskKey.split('/')
      try {
        if (!await cli.exists(projectId)) return { refused: 'CHART_NOT_FOUND' }
        const { exitCode, result } = await written(projectId, effect, later => runOnce({ from: botId, projectId, session: sessionName, args: ['todo', 'start', '--plan', plan, '--task', task], input: null }, effect, false, undefined, later))
        if (exitCode !== 0) return { refused: result?.code ?? 'LATTICE_CLI_FAILED' }
        if (result?.status === 'in-progress') return { started: true }
        return result?.status === 'pending' ? { refused: 'FUNCTION_SPLIT_HELD' } : { unknown: true }
      } catch (error) {
        log(`lattice-task-start ${error?.code ?? 'FAILED'}`)
        return { unknown: true }
      }
    },
    // The take-back of such a start: only while exactly that session holds the task, and with no retract hold (nobody worked on it).
    async 'tasks.release'({ botId, sessionName, taskKey, reason }, effect) {
      const [projectId, plan, task] = taskKey.split('/'), notHeld = { refused: 'TASK_NOT_HELD_BY_SESSION' }
      try {
        if (!await cli.exists(projectId)) return { refused: 'CHART_NOT_FOUND' }
        return await written(projectId, effect, async later => {
          const shown = await cli.run({ id: projectId, args: ['todo', 'show', '--plan', plan, '--task', task, '--json'], env: {} })
          // A task or plan Lattice no longer has is held by nobody.
          if (shown.exitCode !== 0) return ['PLAN_ARCHIVED', 'TASK_NOT_FOUND', ...NOTE_REFUSALS].includes(parse(shown.stderr)?.code) ? notHeld : { unknown: true }
          const value = parse(shown.stdout)
          if (!value?.state) return { unknown: true }
          if (value.state.status !== 'in-progress' || value.started_session !== sessionName) return notHeld
          // Lattice reads a value starting "--" as a flag.
          const args = ['todo', 'retract', '--plan', plan, '--task', task, '--reason', reason.startsWith('--') ? ` ${reason}` : reason]
          const { exitCode, result } = await runOnce({ from: botId, projectId, session: sessionName, args, input: null, hold: false }, effect, false, undefined, later)
          return exitCode === 0 ? { released: true } : { refused: result?.code ?? 'LATTICE_CLI_FAILED' }
        })
      } catch (error) {
        log(`lattice-task-release ${error?.code ?? 'FAILED'}`)
        return { unknown: true }
      }
    },
    // C1: read-only diagrams.read backend (bellteam.read-diagrams.v1). Pre-fetches repo token while root RPC is active.
    async 'diagrams.read'(params, effect, signal) {
      if (!readDiagrams) return { schema: 'bellteam.read-diagrams.v1', ok: false, error: { code: 'DIAGRAM_UNAVAILABLE', message: 'read_diagrams backend is not configured.' } }
      const resolved = readDiagrams.resolveRepo(params)
      if (resolved.error) return resolved.error
      const tokens = effect ? await acquireRepoTokens([resolved.repo], effect) : null
      return readDiagrams.read(params, { tokens, signal })
    },
    // Port `lattice-diagram-feed` (README "Diagram feed and triggers"). A read: no repository fetch.
    async 'diagrams.feed'({ projectId }, effect) {
      const answer = { schema: 'bellteam.lattice-diagram-feed.v1', projectId, repository: null, snapshot: null, tasks: [], degraded: [] }
      const entry = codeCharts.get?.(projectId)
      if (!entry) return answer
      const chart = await chartWithDeadline(projectId, effect, true)
      const diagrams = memos.get(projectId)?.projection?.diagrams
      const kept = await declarationsOf(projectId)
      const open = new Set(chart.cards.filter(card => card.state !== 'done' && card.state !== 'retired').map(card => card.plan))
      return { ...answer, repository: codeCharts.repoOf(projectId) && (repoSlugOf(entry.url) ?? entry.url), snapshot: await snapshots?.placed?.(projectId) ?? null,
        // shortcut: done tasks of a finished tree inside an open plan are not in the open read, so they are not listed.
        tasks: chart.cards.filter(card => open.has(card.plan) && card.state !== 'retired').map(card => {
          const row = kept.tasks.get(card.id)
          const deletes = (row?.deletes ?? []).filter(item => item.symbol === null).map(item => item.path)
          const refs = refsOf(row?.diagrams ?? diagrams?.get(card.id))
          return { plan: card.plan, taskId: card.taskId, state: ['ready', 'in-progress', 'done'].includes(card.state) ? card.state : 'pending', lane: card.lane, producer: card.producer, title: card.title,
            files: row?.declaration || deletes.length ? { owns: row.declaration?.owns ?? [], reads: row.declaration?.reads ?? [], ...deletes.length && { deletes } } : null,
            diagrams: refs.length ? refs : null }
        }),
        degraded: [...chart.degraded, ...chart.state === 'verified' ? [] : ['lattice-read'], ...kept.unreadable.map(plan => `unreadable:${plan}`)] }
    },
    // An open screen's build goes before the background ones and answers when it ends.
    async 'diagrams.build'({ projectId }, effect) {
      if (!codeCharts.isCode?.(projectId)) return { result: 'none', commit: null }
      const { jobs: [job] } = await queueBuilds([projectId], effect, { front: true })
      return await job ?? { result: 'failed', commit: null }
    },
    // Per-chart repo binding API (README "Code charts", C2a): Owner-only HTTP /api/lattice/charts/:id/repo.
    'repoBinding.get': async ({ projectId }) => ({ projectId, repo: codeCharts.get?.(projectId) ?? null }),
    async 'repoBinding.set'({ projectId, url, branch, noCodeLanes }, effect) {
      const prev = codeCharts.get?.(projectId) ?? null
      const repo = codeCharts.set(projectId, { url, branch, ...(noCodeLanes !== undefined && { noCodeLanes }) })
      staleDeclarations(projectId)
      if (prev && prev.url !== repo.url) await snapshots?.clear?.(projectId)
      await queueBuilds([projectId], effect).catch(error => log(`lattice-diagram-snapshot ${projectId} ${error?.code ?? 'FAILED'}`))
      return { projectId, repo }
    },
    async 'repoBinding.delete'({ projectId }) {
      codeCharts.remove?.(projectId)
      declared.delete(projectId)
      await snapshots?.clear?.(projectId)
      return { projectId, repo: null }
    },
    // Ad-hoc clone tasks on personal chart <botId> (d5-flora-lattice-design, Eternity C2).
    async 'tasks.createAdhoc'({ botId, planKey, title, prompt, sessionName }, effect) {
      const taskKey = `${botId}/${planKey}/run`
      const input = {
        schema: 'lattice.plan_create_input.v7',
        plan_key: planKey,
        phases: [{ phase_id: 'main', title: 'main' }],
        tasks: [{
          task_id: 'run',
          purpose: `Ad-hoc clone request ${planKey} has a recorded outcome or hand-back on personal chart ${botId}.`,
          title,
          kind: 'task',
          lane: botId,
          phase_id: 'main',
          design_memo: prompt,
        }],
        hard_dependencies: [],
      }
      try {
        return await written(botId, effect, async later => {
          const created = await cli.run({ id: botId, args: ['plan', 'create', '--json'], input, env: { LATTICE_SEAT_ID: botId, LATTICE_TODO_ACTOR_SESSION: sessionName } })
          if (created.exitCode === null) return { unknown: true }
          if (created.exitCode !== 0) {
            const code = parse(created.stderr)?.code ?? parse(created.stdout)?.code
            if (code !== 'PLAN_EXISTS' && code !== 'PLAN_ALREADY_EXISTS') return { refused: code ?? 'LATTICE_CLI_FAILED' }
            const shown = await cli.run({ id: botId, args: ['todo', 'show', '--plan', planKey, '--task', 'run', '--json'], env: {} })
            const status = parse(shown.stdout)?.state?.status
            if (shown.exitCode !== 0 || status === 'done' || status === 'retired') return { refused: 'PLAN_ALREADY_CLOSED' }
          }
          const { exitCode, result } = await runOnce({ from: botId, projectId: botId, session: sessionName, args: ['todo', 'start', '--plan', planKey, '--task', 'run'], input: null }, effect, false, undefined, later)
          if (exitCode === null) return { unknown: true }
          if (exitCode !== 0) return { refused: result?.code ?? 'LATTICE_CLI_FAILED' }
          if (result?.status === 'in-progress') return { started: true, taskKey }
          return result?.status === 'pending' ? { refused: 'FUNCTION_SPLIT_HELD' } : { unknown: true }
        })
      } catch (error) {
        log(`lattice-task-create-adhoc ${error?.code ?? 'FAILED'}`)
        return { unknown: true }
      }
    },
    async 'tasks.archiveAdhoc'({ botId, planKey }, effect) {
      if (!await cli.exists(botId)) return { archived: true }
      return written(botId, effect, async () => {
        const shown = await cli.run({ id: botId, args: ['todo', 'show', '--plan', planKey, '--task', 'run', '--json'], env: {} })
        if (shown.exitCode !== 0) {
          const code = parse(shown.stderr)?.code ?? parse(shown.stdout)?.code
          if (['PLAN_ARCHIVED', 'PLAN_NOT_FOUND', 'NOTE_TASK_NOT_FOUND', 'CHART_NOT_FOUND', 'STORE_UNINITIALIZED'].includes(code)) return { archived: true }
          throw latticeError(latticeCliCode(shown.exitCode, shown.stderr), 503)
        }
        const status = parse(shown.stdout)?.state?.status
        if (status && status !== 'done' && status !== 'retired') {
          const retired = await cli.run({ id: botId, args: ['todo', 'retire', '--plan', planKey, '--task', 'run', '--reason', 'ad-hoc clone ended'], env: { LATTICE_SEAT_ID: botId } })
          if (retired.exitCode !== 0) {
            const code = parse(retired.stderr)?.code ?? parse(retired.stdout)?.code
            if (!['PLAN_ARCHIVED', 'PLAN_NOT_FOUND', 'TASK_ALREADY_RETIRED'].includes(code)) throw latticeError(latticeCliCode(retired.exitCode, retired.stderr), 503)
          }
        }
        // C2: inspect todo phase status (accept phase_gate_not_ready when run is already retired/closed) before close-unaudited + archive.
        const phaseStatus = await cli.run({ id: botId, args: ['todo', 'phase', 'status', '--plan', planKey, '--json'], env: {} })
        const phaseCode = phaseStatus.exitCode !== 0 ? (parse(phaseStatus.stderr)?.code ?? parse(phaseStatus.stdout)?.code) : null
        const phases = phaseStatus.exitCode === 0 ? parse(phaseStatus.stdout)?.phases ?? [] : []
        const mainPhase = phases.find(p => p?.phase_id === 'main')
        const shouldClose = mainPhase ? ['gate_ready', 'reviewing', 'rejected', 'audit_pending'].includes(mainPhase.status) : phaseStatus.exitCode === 0
        if (shouldClose && phaseCode !== 'phase_gate_not_ready') {
          const closed = await cli.run({ id: botId, args: ['todo', 'phase', 'close-unaudited', '--plan', planKey, '--phase', 'main', '--reason', 'ad-hoc clone plan closed'], env: { LATTICE_SEAT_ID: botId } })
          if (closed.exitCode !== 0) {
            const code = parse(closed.stderr)?.code ?? parse(closed.stdout)?.code
            if (!['PLAN_ARCHIVED', 'PLAN_NOT_FOUND', 'phase_gate_not_ready', 'PHASE_ALREADY_CLOSED'].includes(code)) throw latticeError(latticeCliCode(closed.exitCode, closed.stderr), 503)
          }
        }
        const archived = await cli.run({ id: botId, args: ['todo', 'archive', '--json'], env: { LATTICE_SEAT_ID: 'scheduler' } })
        if (archived.exitCode !== 0) {
          const code = parse(archived.stderr)?.code ?? parse(archived.stdout)?.code
          if (!['PLAN_ARCHIVED', 'PLAN_NOT_FOUND', 'STORE_UNINITIALIZED'].includes(code)) throw latticeError(latticeCliCode(archived.exitCode, archived.stderr), 503)
        }
        const memo = memos.get(botId)
        if (memo) invalidate(memo)
        staleDeclarations(botId)
        return { archived: true }
      })
    },
    // Owner stop list (L16): a read, so no chart lock; a chart that fails is named in unreadCharts.
    async blockers() {
      const { ids, rows: listedRows } = await listed(), rows = [], unreadCharts = []
      const byId = tokensOf(listedRows)
      // A memo current with this list and holding no blocked card answers "no stop" without a process; anything less sure asks Lattice.
      const stopless = async id => {
        const memo = memos.get(id), source = listedRows.get(id).source
        return source != null && memo?.state !== 'stale' && memo?.content?.state === 'verified' && !memo.content.degraded.length && !memo.read.dropped_members?.length
          && !memo.content.cards.some(card => card.state === 'blocked') && await token(id, memo, source, byId) === memo.token
      }
      await pool(ids, async id => {
        try {
          if (await stopless(id)) return
          const value = await lattice(id, ['todo', 'blockers', '--json'])
          rows.push(...stopsOf(id, value, { name: listedRows.get(id).name, createdBy: listedRows.get(id).createdBy }))
        } catch (error) { unreadCharts.push(id); log(`lattice-blockers ${id} ${error?.code ?? 'LATTICE_CLI_FAILED'}`) }
      })
      const order = row => [row.projectId, row.plan, row.taskId]
      rows.sort((a, b) => order(a).join('\0').localeCompare(order(b).join('\0')))
      return { schema: 'bellteam.lattice-blockers.v1', at: iso(now()), blockers: rows, unreadCharts: unreadCharts.sort() }
    },
    // Owner-task port (L20; Approval Box extension): the Owner actor, confined to decision tasks and cards `link` registered. Notices go out as 'scheduler' like L17.
    // operationId + invocationId (L20 evidence) reach the CLI only as environment, never in argv or input.
    ownerTask: async ({ projectId, args, input, operationId, invocationId }, effect) => {
      const record = await cli.readOwnerRecord()
      ownerTaskCheck(args, input, (plan, task) => record[`${projectId}/${plan}/${task}`]?.status === 'linked')
      const ids = operationId === undefined ? {} : { LATTICE_OPERATION_ID: operationId, LATTICE_INVOCATION_ID: invocationId }
      return written(projectId, effect, later => runOnce({ from: 'owner', sender: 'scheduler', projectId, args, input, ids }, effect, false, undefined, later))
    },
    // L20 receipt lookup (extension only): a read beside the project's writes, so no lock; it never creates a chart and never sends a command again.
    // The CLI keys the receipt by project, the Owner actor and the operation; the same call sees a write still in flight as `unknown`.
    // At the deadline the answer is `unknown` (no evidence, observed again later), never a parent IPC timeout or a filed 503.
    ownerTaskReceipt: async ({ projectId, operationId }) => {
      const out = { projectId, operationId, invocationId: null, outcome: 'unknown', receipt: null }
      const limit = new AbortController()
      const read = async () => {
        if (!await cli.exists(projectId) || limit.signal.aborted) return out
        const result = await cli.run({ id: projectId, args: ['todo', 'operation', 'show', '--json'], env: { LATTICE_SEAT_ID: 'owner', LATTICE_OPERATION_ID: operationId }, input: null, signal: limit.signal })
        if (limit.signal.aborted) return out
        if (result.exitCode !== 0) throw latticeError('LATTICE_UNAVAILABLE', 503)
        const receipt = parse(result.stdout)
        if (receipt?.schema !== 'lattice.operation_receipt.v1' || receipt.operationId !== operationId || receipt.projectId !== projectId) return out
        const outcome = ['committed', 'refused', 'noop', 'collision'].includes(receipt.status) ? receipt.status : 'unknown'
        return { ...out, invocationId: typeof receipt.invocationId === 'string' ? receipt.invocationId : null, outcome, receipt }
      }
      let timer
      const late = new Promise(resolve => {
        timer = setTimeout(() => {
          resolve(out)
          limit.abort(latticeError('LATTICE_CLI_TIMEOUT', 503))
          log(`lattice-read ${projectId} LATTICE_RECEIPT_DEADLINE`)
        }, chartDeadlineMs)
      })
      // The race holds the read's handlers, so its rejection after the deadline (the aborted queue wait) is not unhandled.
      try { return await Promise.race([read(), late]) } finally { clearTimeout(timer) }
    },
    // L20 link observation (extension only): exact status `linked` proves association; no row is `absent`; a legacy row is `unknown`.
    ownerLinkState: async ({ projectId, plan, taskId }) => {
      const row = (await cli.readOwnerRecord())[`${projectId}/${plan}/${taskId}`]
      return { projectId, plan, taskId, state: !row ? 'absent' : row.status === 'linked' ? 'linked' : 'unknown' }
    },
    // L20/L28b unlink (extension only): removes a stale `linked` row so a cancelled request cannot hide the card; any other row, or none, stays as it is.
    unlink: async ({ projectId, plan, taskId }) => {
      const record = await cli.readOwnerRecord(), key = `${projectId}/${plan}/${taskId}`
      if (record[key]?.status === 'linked') { delete record[key]; await cli.writeOwnerRecord(record) }
      return { schema: 'bellteam.lattice-unlink.v1', projectId, plan, taskId, linked: false }
    },
    // Marks a card decision-driven (L20): the Owner-lane hand-over skips it. A card that is not a decision task must exist in lane owner.
    link: async ({ projectId, plan, taskId }, effect) => {
      if (!decisionTask(plan, taskId)) {
        // One K2 answers the existence check and the read's token (as the chart read does); a failed probe throws as before.
        const sources = await cli.sources([projectId, ...othersOf(memos.get(projectId) ?? {})])
        if (sources.get(projectId) === null) throw latticeError('LATTICE_CHART_NOT_FOUND', 404)
        const [memo] = await syncAll([projectId], effect, new Map([[projectId, { id: projectId, source: sources.get(projectId) }]]), sources)
        const card = memo.content.cards.find(item => item.plan === plan && item.taskId === taskId)
        if (!card || laneResolver(roster)(card.lane) !== 'owner') throw latticeError('LATTICE_OWNER_TASK_REFUSED', 403)
      }
      const record = await cli.readOwnerRecord(), key = `${projectId}/${plan}/${taskId}`
      // Legacy open/reask records and final routed/closed ones keep their state: each already skips the hand-over (L18-L19).
      if (!record[key] || record[key].status === 'asked') {
        record[key] = { projectId, plan, taskId, status: 'linked', linkedAt: iso(now()) }
        await cli.writeOwnerRecord(record)
      }
      return { schema: 'bellteam.lattice-link.v1', projectId, plan, taskId, linked: true }
    },
    // Owner unblock (L17): the only Owner write; actor 'owner' reaches LATTICE_SEAT_ID only here (named protection, README L17).
    unblock: ({ projectId, stopId }, effect) => locked(projectId, async () => {
      const answer = outcome => ({ schema: 'bellteam.lattice-unblock.v1', projectId, stopId, ...outcome })
      if (!await cli.exists(projectId)) return answer({ outcome: 'already-gone' })
      const stop = stopsOf(projectId, await lattice(projectId, ['todo', 'blockers', '--json'])).find(row => row.stopId === stopId)
      if (!stop) return answer({ outcome: 'already-gone' })
      const result = await cli.run({ id: projectId, args: ['todo', 'unblock', '--plan', stop.plan, '--task', stop.taskId, '--json'], env: { LATTICE_SEAT_ID: 'owner' }, input: null })
      const memo = memos.get(projectId)
      if (memo) invalidate(memo)
      staleDeclarations(projectId)
      if (result.exitCode === 0) await syncChartEntries(projectId, effect)
      const out = parse(result.stdout)
      if (result.exitCode === 0 && effect) {
        // The messenger refuses 'owner' as a sender, so released notices go out from 'scheduler'.
        await noticing(projectId, async () => {
          try { await rosterReader(effect)(); await notices.afterRun(projectId, out, { from: 'scheduler', roster, effect }) } catch (error) { log(`lattice-notice ${projectId} ${error?.code ?? 'FAILED'}`) }
        })
      }
      return answer(unblockOutcome({ exitCode: result.exitCode, out, err: parse(result.stderr) }))
    }),
  }
  return api
  async function taskState(projectId, memo, plan, task, rows) {
    const { content, projection } = memo, id = `${plan}/${task}`
    if (content.state !== 'verified' || content.degraded?.includes('lattice-read')) return 'unknown'
    const card = content.cards.find(item => item.id === id), finished = state => state === 'done' || state === 'retired'
    if (!card || finished(card.state)) {
      const state = (await lattice(projectId, ['todo', 'show', '--plan', plan, '--task', task, '--json'])).state
      return finished(state?.status) ? { status: state.status, openWait: 'none', holderSession: null, evidence: state.evidence?.message ?? null } : 'unknown'
    }
    const holderSession = card.state === 'in-progress' ? projection.sessions?.get(id) ?? null : null
    const unmet = content.edges.some(edge => edge.to === id && !finished(content.cards.find(item => item.id === edge.from)?.state))
    // A gone pw- entry is a finished process wait (failed or cancelled), often already replaced: it holds nothing.
    let openWait = unmet || projection.news?.some(item => item.cardId === id && item.state === 'gone' && !(item.kind === 'schedule' && item.ref.startsWith('pw-'))) ? 'other_wait' : 'none'
    for (const item of card.connections ?? []) {
      if (item.kind === 'priority' || openWait === 'other_wait') continue
      if (item.kind !== 'schedule' || !item.ref.startsWith('pw-')) { openWait = 'other_wait'; continue }
      const row = rows?.find(entry => entry.id === item.ref)
      if (!row) return 'unknown'
      openWait = row.cloneId ? 'process_wait_own' : 'other_wait'
    }
    return { status: card.state, openWait, holderSession, evidence: null }
  }
  // SC3 lease around todo start (README "Seat clones"), inside the chart lock. A refusal travels as the run's result.
  async function startGate({ projectId, plan, task }, session, effect) {
    const taskKey = `${projectId}/${plan}/${task}`
    const refuse = (code, next_action) => ({ refusal: { exitCode: 1, result: { schema: 'bellteam.lattice-clone-refusal.v1', code, next_action }, stdout: null, stderr: '' } })
    if (!session) {
      const lease = await effect('clones.leaseOf', { taskKey }).then(value => value.lease, () => null)
      if (!lease || !CLONE_HELD_STATES.has(lease.state)) return {}
      // A clone that retracted keeps its lease while it runs: main may start unless that clone still runs the task (unreadable = keep refusing).
      const state = await lattice(projectId, ['todo', 'show', '--plan', plan, '--task', task, '--json']).catch(() => null)
      return state?.state && !(state.state.status === 'in-progress' && state.started_session === lease.sessionName)
        ? {} : refuse('TASK_LEASED_TO_CLONE', 'Your own clone is working on this task. Take another one; the clone records its result on the task when it finishes.')
    }
    const shown = await lattice(projectId, ['todo', 'show', '--plan', plan, '--task', task, '--json']).catch(() => null)
    if (!shown?.state) return refuse('TASK_STATE_UNREADABLE', 'The task could not be read. Run the same todo start again.')
    if (shown.state.status === 'in-progress' && shown.started_session !== session) return refuse('TASK_IN_PROGRESS_ELSEWHERE', 'Another session is working on this task. Start a ready one.')
    const hold = (await retractHolds())[taskKey]
    if (liveHold(hold, now()) && hold.session !== session)
      return refuse('TASK_HELD_AFTER_RETRACT', `Another seat handed this task back. Take another ready one; it is free again at ${new Date(hold.retractedAt + RETRACT_HOLD_MS + 9 * 3_600_000).toISOString().slice(11, 16)} JST.`)
    const lease = { sessionName: session, taskKey }
    const settle = (method, extra) => effect(method, { ...lease, ...extra }).catch(error => log(`lattice-${method} ${error?.code ?? 'FAILED'}`))
    const answer = await effect('clones.bind', { ...lease, unjudged: unjudged.has(taskKey) }).catch(() => null)
    // A lost answer may have left a lease behind: drop it, and do not start.
    if (!answer) { await settle('clones.unbind'); return refuse('SEAT_CLONES_UNAVAILABLE', 'The lease could not be taken. Run the same todo start again later.') }
    if (answer.refused) return refuse(answer.refused, 'This task cannot be started by this clone. Take another ready one.')
    // No exit code = the outcome is unknown: neither confirm nor unbind, seat-clones settles it.
    // verified only when this start's own answer says so; it lets the fold merge the work without anyone reviewing it.
    const verified = ({ advisory } = {}) => advisory?.coverage === 'verified' && advisory.conflicts_with_active?.length === 0 && advisory.uncovered_active_task_ids?.length === 0
    // A function split exits 0 with the task still pending: nothing is held.
    return { settle: ({ exitCode, stdout }) => exitCode === 0 && parse(stdout)?.status !== 'pending' ? settle('clones.confirm', verified(parse(stdout) ?? undefined) && { verified: true }) : exitCode === null ? null : settle('clones.unbind') }
  }
  // A clone started before it declared: judged again after its accepted declaration, so the fold may still merge the work (README "Seat clones").
  async function judgeDeclared(projectId, args, session, answer, effect) {
    const flag = name => args[args.indexOf(name) + 1], plan = flag('--plan'), task = flag('--task')
    if (!answer?.compiled || !answer.declaration?.written || !Array.isArray(answer.declaration.conflicts)) return
    try {
      // Only a task this clone already holds: a confirm would lease one it has not started.
      const shown = await lattice(projectId, ['todo', 'show', '--plan', plan, '--task', task, '--json'])
      if (shown.state?.status !== 'in-progress' || shown.started_session !== session) return
      const judged = await lattice(projectId, ['todo', 'independence', '--plan', plan, '--json'])
      if (judged.coverage !== 'verified' || judged.uncovered_active_task_ids?.length !== 0
        || answer.declaration.conflicts.some(conflict => judged.active_task_ids.includes(conflict.with))) return
      await effect('clones.confirm', { sessionName: session, taskKey: `${projectId}/${plan}/${task}`, verified: true })
    } catch (error) { log(`lattice-clones.confirm ${error?.code ?? 'FAILED'}`) }
  }
  async function runOnce({ from, sender = from, projectId, args, input, name, session, ids = {}, hold = true }, effect, read = false, signal, later = null) {
    if (isPlanList(args) && name === undefined && input == null) {
      if (!read) await mustExist(projectId)
      const [{ content, projection }] = await syncAll([projectId], effect)
      if (content.state !== 'verified' || content.degraded.includes('lattice-read')) {
        if (read && !await cli.exists(projectId)) { forget(projectId); throw latticeError('LATTICE_CHART_NOT_FOUND', 404) }
        throw latticeError('LATTICE_UNAVAILABLE', 503)
      }
      const plans = new Map()
      function row(key) {
        if (!plans.has(key)) plans.set(key, { plan_key: key, open_task_count: 0, startable_task_ids: [], in_progress_task_ids: [] })
        return plans.get(key)
      }
      for (const card of content.cards) {
        if (card.state === 'done' || card.state === 'retired') continue
        const plan = row(card.plan)
        plan.open_task_count++
        if (card.state === 'ready') plan.startable_task_ids.push(card.taskId)
        if (card.state === 'in-progress') plan.in_progress_task_ids.push(card.taskId)
      }
      for (const phase of projection.auditPending) row(phase.plan)
      return { exitCode: 0, result: { plans: [...plans.values()] }, stdout: null, stderr: '' }
    }
    const naming = name !== undefined
    const renameOnly = naming && args.length === 0 && input === null
    if (!renameOnly) checkSeatArgs(args, input)
    // Renaming needs a chart; only a Lattice store-creating command makes one (K5).
    else await mustExist(projectId)
    // Lattice makes the chart on its first store-creating command and records the creator from LATTICE_SEAT_ID (K5); BellTeam makes no dirs.
    const memo = memos.get(projectId)
    if (memo && !read) invalidate(memo)
    if (args.length === 0) { await cli.setName(projectId, name, from); catalogueRows.delete(projectId); return { exitCode: 0, result: { name }, stdout: null, stderr: '' } }
    // Pre-fetch per-account credentials while this root RPC is still active so detached maintain/refresh never call an expired effect.
    const wantedRepos = !read && effect ? [...new Set([
      ...(codeCharts.needsAuth?.(projectId) ? [codeCharts.repoOf?.(projectId)] : []),
    ].filter(Boolean))] : []
    const tokens = wantedRepos.length ? await acquireRepoTokens(wantedRepos, effect) : null
    // Not awaited: a repo and sensor sync takes up to a minute and no write waits for it.
    const bgSignal = backgroundController.signal
    if (!read) maintaining = Promise.all([maintaining, codeCharts.maintain(projectId, tokens, bgSignal)])
    // Owner 2026-11-28 (six charts renamed 'x'): a name given with a command only names a chart this command makes; an existing chart is renamed by `args: []` + name alone.
    const existed = !naming || await cli.exists(projectId)
    const start = !read && effect ? todoStartTarget(projectId, args) : null
    const gate = start ? await startGate(start, session, effect) : {}
    if (gate.refusal) return gate.refusal
    const result = await cli.run({ id: projectId, args, env: { LATTICE_SEAT_ID: from, ...session && { LATTICE_TODO_ACTOR_SESSION: session }, ...ids }, input, ...(signal && { signal }) })
    await gate.settle?.(result)
    // Audit D2: harnesses other than Claude never see this answer, so Ratchet learns the shown modules from the session entry.
    if (start && result.exitCode === 0) diagramGate.noteShown({ project: projectId, plan: start.plan, task: start.task }, shownModulesOf(parse(result.stdout)))
    if (result.exitCode === 0 && hold) await recordRetractHold(projectId, args, session)
    // A seat write with no exit code (killed at the CLI limit) may have been saved: fail it as unknown, so no late answer calls it "refused".
    // Extension writes (ownerTask, from 'owner') keep the raw answer.
    if (!read && from !== 'owner' && result.exitCode === null) throw latticeError(latticeCliCode(null, result.stderr), 503)
    // The name is set once the chart exists, so a refused command never leaves a named empty chart (K4).
    if (naming && !existed && result.exitCode === 0 && await cli.exists(projectId)) { await cli.setName(projectId, name, from); catalogueRows.delete(projectId) }
    // Lattice prints refusals (lattice.cli_error.v2: code, detail.pointer, detail.next_action) on stderr; they reach the seat as result.
    // undefined = not JSON; a valid JSON null on stdout stays the result.
    const out = parse(result.stdout)
    const value = out !== undefined ? out : result.stdout.trim() === '' ? parse(result.stderr) : undefined
    if (read && value?.code === 'CHART_NOT_FOUND') forget(projectId)
    if (session && effect && !read && result.exitCode === 0 && args.slice(0, 4).join(' ') === 'todo independence witness declare') await judgeDeclared(projectId, args, session, value, effect)
    // L31: Lattice names `todo archive restore`, which a seat is refused (K5); say where the copy is instead.
    if (value?.code === 'PLAN_STORED_ELSEWHERE') value.detail = { ...value.detail, next_action: `Data retention moved this plan's details to the Owner's retention destination (export digest ${value.detail?.removed?.digest}). A seat cannot restore it; titles, state and dates stay in todo display history.` }
    // session-context is a read, but it is how a seat that moved to another session gets its entry at once.
    const sync = result.exitCode === 0 && changesPermission(args)
    // Delivery never changes the seat's result; its failures stay unacked in Lattice and are re-listed later.
    // A seat's own `todo notice list|ack` is not a release write: its notices are that seat's reading, never sent or acked here.
    const notify = effect && !read && result.exitCode === 0 && !(args[0] === 'todo' && args[1] === 'notice')
    const accepted = !read && result.exitCode === 0
    if (accepted) staleDeclarations(projectId)
    // An accepted change of tasks builds the diagrams again, after the write lane is released; the build itself is not awaited.
    const rebuild = accepted && (args[0] === 'todo' && ['start', 'done', 'retract', 'retire'].includes(args[1])
      || args[0] === 'plan' && ['create', 'revise', 'backchain'].includes(args[1]))
    const follow = () => Promise.all([
      rebuild && queueBuilds(sameRepo(projectId), effect).catch(error => log(`lattice-diagram-snapshot ${projectId} ${error?.code ?? 'FAILED'}`)),
      sync && syncing(projectId, () => syncChartEntries(projectId, effect)),
      notify && noticing(projectId, async () => {
        try { await rosterReader(effect)(); await notices.afterRun(projectId, value, { from: sender, roster, effect }) } catch (error) { log(`lattice-notice ${projectId} ${error?.code ?? 'FAILED'}`) }
      }),
    ])
    if (!later) await follow()
    else if (sync || notify || rebuild) later(follow)
    // A refusal parsed from stderr is the result; repeating it as raw stderr doubles what the seat reads (tool-efficiency C7).
    const fromStderr = out === undefined && value !== undefined
    return { exitCode: result.exitCode, result: value === undefined ? null : value, stdout: value === undefined ? result.stdout.slice(0, STDOUT_KEPT) : null, stderr: fromStderr ? '' : result.stderr }
  }
}
