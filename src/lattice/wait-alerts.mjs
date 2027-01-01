// Deadlock and broken-wait notification (README L28; Owner direction 2026-12-13, Lattice 0.128.0 `wait_alerts` host pull port): the whole chain goes once to the owner of every chart in the cycle; a broken wait goes to the owner of its task's chart.
// Pure parts (parse, message) and one sweep over injected reads and sends; the child core wires the CLI, the record and the effect.
import { createHash } from 'node:crypto'
import { isWeb } from './web-seats.mjs'
import { delayOf, step, tagged } from './machine-step.mjs'
import alertMachine from './wait-alert.machine.json' with { type: 'json' }
import cardMachine from './orphan-card.machine.json' with { type: 'json' }
import lateMachine from './late-task.machine.json' with { type: 'json' }
const LIMIT = 4000
const ID = /^[A-Za-z0-9:_-]{8,128}$/u
const ACCEPTED = ['running', 'steered', 'queued', 'delivered', 'answered']
// Lattice text rides in a Bot message: control characters out, each field short.
const clean = (value, max = 200) => String(value ?? '').replace(/[\u0000-\u001f\u007f]/gu, ' ').slice(0, max)
const refs = value => Array.isArray(value) ? value.filter(item => typeof item === 'string').map(item => clean(item)) : []

// `charts list --json` top level `wait_alerts`; a missing key (a CLI older than 0.128.0) is no alert, a malformed entry is dropped alone.
export function parseWaitAlerts(value) {
  const alerts = value?.wait_alerts
  const deadlocks = (Array.isArray(alerts?.deadlocks) ? alerts.deadlocks : []).filter(item => typeof item?.id === 'string' && ID.test(item.id)).map(item => ({
    id: item.id, charts_involved: [...new Set(refs(item.charts_involved))], cycle: refs(item.cycle) }))
  const brokenWaits = (Array.isArray(alerts?.broken_waits) ? alerts.broken_waits : []).filter(item => typeof item?.id === 'string' && ID.test(item.id)).map(item => ({
    id: item.id, task_ref: clean(item.task_ref), kind: clean(item.kind, 64) }))
  return { deadlocks, brokenWaits }
}

const edgeLine = (edge, web = false) => {
  const command = edge?.remove_command
  const call = Array.isArray(command?.argv) && typeof command.project_id === 'string' ? JSON.stringify({ project: clean(command.project_id, 64), args: command.argv.map(arg => clean(arg, 300)) }) : null
  const why = edge?.reason ? ': ' + clean(edge.reason) : ''
  const since = (edge?.recorded_at ? '; since ' + clean(edge.recorded_at, 40) : '') + (edge?.actor ? ' by ' + clean(edge.actor, 64) : '')
  return '- ' + clean(edge?.from) + ' waits for ' + clean(edge?.to) + ' (' + clean(edge?.kind, 40) + why + since + ')\n  '
    + (call ? (web ? 'remove it with the lattice tool: take this wait away from ' + clean(edge?.from) : 'remove it with the bellteam MCP tool lattice: ' + call) : 'cannot be removed by one command' + (edge?.resolve_hint ? ': ' + clean(edge.resolve_hint) : ''))
}

// One broken wait of `todo waits --json` -> one message: the wait as one edge line (its remove_command is null today, then the resolve hint stands).
export function brokenWaitMessage(entry, web = false) {
  return 'Lattice: a wait of a task in a chart you own is broken: as it stands it can never be satisfied. Advice, not an order: fix or remove the wait (the owner of the chart decides how).\n'
    + 'Broken wait ' + clean(entry.id, 128) + '; kind: ' + clean(entry.kind, 64) + '\nEdge:\n'
    + edgeLine({ from: entry.task_ref, to: entry.target_ref, kind: entry.kind, reason: entry.reason, remove_command: entry.remove_command, resolve_hint: entry.resolve_hint }, web)
    + (web ? '\nNext: read all waits of every chart with the lattice tool.' : '\nNext: lattice todo waits --all-charts --json (the bellteam MCP tool lattice, any chart).')
}

// Dead schedule 接続 (Owner Option A, 2026-12-14): an open `schedule:<id>` wait of a task whose schedule BellTeam no longer has, or can never fire again.
// waiting: `todo waits --all-charts --json` `waiting[]`; schedules: the body's `schedules.read` list [{id, name, enabled, nextRunAt}]. Pure; ids are stable per (task, schedule).
const SCHEDULE_REF = /^schedule:([A-Za-z0-9._:-]{1,128})$/u
const TASK_REF = /^task:([^/]+)\/([^/]+)\/([^/]+)$/u
export function deadScheduleWaits(waiting, schedules) {
  const known = new Map(schedules.map(item => [item.id, item])), out = []
  for (const row of Array.isArray(waiting) ? waiting : []) {
    const task = TASK_REF.exec(String(row?.task_ref))
    if (!task) continue
    for (const wait of Array.isArray(row.direct_waits) ? row.direct_waits : []) {
      const id = SCHEDULE_REF.exec(String(wait?.ref))?.[1], found = id && known.get(id)
      // A live process wait (README L30) is alive whatever enabled / nextRunAt say.
      if (!id || (found && (found.source === 'process_wait' || !(found.enabled === false && !found.nextRunAt)))) continue
      out.push({ id: 'sched:' + createHash('sha256').update(row.task_ref + '|' + id).digest('hex').slice(0, 32), kind: 'schedule', task_ref: row.task_ref,
        charts_involved: [task[1]], project: task[1], plan: task[2], task: task[3], schedule_id: id, schedule_name: found ? clean(found.name, 80) : null,
        state: found ? 'disabled, with no next run' : 'missing (deleted)' })
    }
  }
  return out
}

// One dead schedule wait -> one message; the exact removal is one `todo connect condition remove` call, advice only (nothing is removed).
export function scheduleWaitMessage(entry, web = false) {
  const call = { project: entry.project, args: ['todo', 'connect', 'condition', 'remove', '--plan', entry.plan, '--task', entry.task, '--to', 'schedule:' + entry.schedule_id, '--reason', 'schedule can never fire again'] }
  return 'Lattice: a task of a chart you own waits for a BellTeam schedule that can never fire again, so the task can never start. Advice, not an order: remove the wait, or make a new schedule and connect it.\n'
    + 'Task ' + clean(entry.project) + '/' + clean(entry.plan) + '/' + clean(entry.task) + ' waits for schedule ' + clean(entry.schedule_id, 128) + (entry.schedule_name ? ' 「' + entry.schedule_name + '」' : '') + '\nSchedule state: ' + entry.state
    + (web ? '\nRemove the wait with the lattice tool: take the wait on schedule ' + clean(entry.schedule_id, 128) + ' away from that task, giving the reason that the schedule can never fire again.' : '\nRemove the wait with the bellteam MCP tool lattice: ' + JSON.stringify(call))
}

// Missing Approval Box card (README L28b, Trony 2026-12-14): an Owner-lane task that can start and has no open request for THAT task, for 15 minutes in a row, goes to the chart owner once.
export const ORPHAN_GRACE_MS = delayOf(cardMachine, 'counting')
const OWNER_LANES = ['approval-box', '決裁箱']
// charts: the nudge tick's verified chart reads [{projectId, cards, verified}]; the retired `owner` / `指揮官` spellings are not judged (extension O1 tells only the new lane).
export function orphanCandidates(charts, laneOf) {
  return charts.filter(chart => chart.verified).flatMap(chart => chart.cards
    .filter(card => (card.state === 'ready' || card.state === 'in-progress') && laneOf(card.lane) === 'owner' && OWNER_LANES.includes(String(card.lane).toLowerCase()))
    .map(card => ({ projectId: chart.projectId, plan: card.plan, taskId: card.taskId, key: chart.projectId + '/' + card.plan + '/' + card.taskId, addedBy: card.addedBy ?? null })))
}
// results: approvals.openCards `results`; seen: Map key -> first time of `none` (mutated). Only `none` for the whole grace is an orphan; a task missing from results is `unknown`, which keeps the clock.
export function orphanCards(candidates, results, seen, nowMs, graceMs = ORPHAN_GRACE_MS) {
  const keys = new Set(candidates.map(item => item.key)), out = []
  const stateOf = key => !seen.has(key) ? 'unseen' : nowMs - seen.get(key) < graceMs ? 'counting' : 'orphan'
  const on = (key, type) => { if (step(cardMachine, stateOf(key), type) === 'unseen') seen.delete(key) }
  for (const key of [...seen.keys()]) if (!keys.has(key)) on(key, 'LEFT')
  for (const item of candidates) {
    const state = results?.[item.key]
    if (state === 'open' || state === 'deferred') { on(item.key, 'CARD_OPEN'); continue }
    if (state !== 'none') continue
    if (step(cardMachine, stateOf(item.key), 'NO_CARD') === 'counting' && !seen.has(item.key)) seen.set(item.key, nowMs)
    if (stateOf(item.key) !== 'orphan') continue
    const ref = 'task:' + item.key
    out.push({ id: 'abx:' + createHash('sha256').update(ref).digest('hex').slice(0, 32), kind: 'orphan', task_ref: ref, charts_involved: [item.projectId], project: item.projectId, plan: item.plan, task: item.taskId, added_by: item.addedBy })
  }
  return out
}

// One orphan Owner-lane task -> one message; advice only (nothing is retired or filed).
export function orphanCardMessage(entry, web = false) {
  const call = { project: entry.project, args: ['todo', 'retire', '--plan', entry.plan, '--task', entry.task, '--reason', 'the decision is no longer needed'] }
  const task = 'Task ' + clean(entry.project) + '/' + clean(entry.plan) + '/' + clean(entry.task) + (entry.added_by ? ' (added by ' + clean(entry.added_by, 64) + ')' : '')
  // gemini-web seats file cards too (request_decision through @Bellteam Mcp); only the retire call is put in words for them.
  return 'Lattice: a task of a chart you own is waiting for the Owner, but no open Approval Box card exists for it, so the Owner cannot see it and it can never move. Advice, not an order: file the request. Retire the task only if the decision is no longer needed (retiring removes the Owner gate and lets later tasks start).\n'
    + task
    + '\nFile ONE Approval Box request with request_decision and session_label "Lattice ' + clean(entry.project) + ' ' + clean(entry.plan) + '/' + clean(entry.task) + '" (title: what the Owner is to decide, in his language; extension L8 attaches it to the task). Only if no decision is needed any more, retire the task with the '
    + (web ? 'lattice tool, giving that reason.' : 'bellteam MCP tool lattice: ' + JSON.stringify(call))
}

// One deadlock of `todo waits --json` (schema lattice.todo_waits_result.v1) -> one message, within LIMIT; edges that do not fit are counted in the last line.
export function waitAlertMessage(deadlock, web = false) {
  const head = 'Lattice: charts you own are in a deadlock: these tasks wait for each other, so none of them can ever start. Advice, not an order: remove one wait in the cycle (the owner of the chart that holds it decides which).\n'
    + 'Deadlock ' + clean(deadlock.id, 128) + '; cycle: ' + refs(deadlock.cycle).join(' -> ') + '\nCharts: ' + refs(deadlock.charts_involved).join(', ')
  const tail = (deadlock.affected_downstream?.length ? '\nStarved downstream: ' + refs(deadlock.affected_downstream).join(', ') : '') + (web ? '\nNext: read all waits of every chart with the lattice tool.' : '\nNext: lattice todo waits --all-charts --json (the bellteam MCP tool lattice, any chart).')
  const edges = Array.isArray(deadlock.edges) ? deadlock.edges : []
  let room = LIMIT - head.length - tail.length - 60, text = '', left = 0
  for (const edge of edges) {
    const piece = '\n' + edgeLine(edge, web)
    if (left || piece.length > room) { left++; continue }
    room -= piece.length; text += piece
  }
  return head + '\nEdges:' + text + (left ? '\n... and ' + left + ' more edges: see todo waits.' : '') + tail
}

// alerts: parseWaitAlerts result; ownerOf(projectId) -> roster Bot id | null; fetchChain(alert) -> the `todo waits` entry (deadlocks[] or, for kind 'broken', broken_waits[]) or null.
const projectOf = ref => /^[a-z]+:([^/]+)\//u.exec(ref)?.[1]
// record: {<id>: {to: [Bot ids already told]}}, changed in place; save() persists it. A recipient enters `to` only after an accepted send.
// webSeats() -> {ids, unknown} (web-seats.mjs, README L15 `claude.load.geminiWeb`); read once, only when a message is built; a failed read is unknown: plain words for everyone.
export async function waitAlertSweep(alerts, { ownerOf, fetchChain, effect, record, save, log, webSeats = async () => ({ ids: new Set(), unknown: false }) }) {
  let web = null
  const list = [...(alerts.deadSchedules ?? []), ...(alerts.orphanCards ?? []), ...alerts.deadlocks.map(alert => ({ ...alert, kind: 'deadlock' })), ...alerts.brokenWaits.map(alert => ({ ...alert, kind: 'broken', charts_involved: [projectOf(alert.task_ref)].filter(Boolean) }))]
  const current = new Set(list.map(alert => alert.id)), told = []
  let dirty = false
  // deadSchedules null/absent = the schedule check did not run this tick: its records stay.
  // `late:` entries belong to the late-task notice (L32); only lateNoticeSweep removes them.
  for (const id of Object.keys(record)) if (!current.has(id) && !id.startsWith('late:') && !(id.startsWith('sched:') && !alerts.deadSchedules) && !(id.startsWith('abx:') && !alerts.orphanCards) && step(alertMachine, 'told', 'GONE') === 'untold') { delete record[id]; dirty = true }
  for (const alert of list) {
    const tag = 'lattice-wait-alert ' + alert.id.slice(0, 12)
    const targets = [...new Set(alert.charts_involved.map(ownerOf).filter(Boolean))], seen = new Set(record[alert.id]?.to ?? [])
    if (!targets.length) { log(tag + ' no-owner'); continue }
    const open = targets.filter(target => tagged(alertMachine, seen.has(target) ? 'told' : 'untold', 'sends'))
    if (!open.length) continue
    let chain = alert.kind === 'schedule' || alert.kind === 'orphan' ? alert : null
    if (!chain) try { chain = await fetchChain(alert) } catch (error) { log(tag + ' chain ' + (error?.code ?? 'FAILED')); continue }
    if (!chain) { log(tag + ' chain-gone'); continue }
    const build = (alert.kind === 'orphan' ? orphanCardMessage : alert.kind === 'schedule' ? scheduleWaitMessage : alert.kind === 'broken' ? brokenWaitMessage : waitAlertMessage)
    for (const target of open) {
      web ??= await webSeats().catch(() => ({ ids: new Set(), unknown: true }))
      const message = build({ ...chain, id: alert.id }, isWeb(web, target))
      const value = await effect('messages.send', { from: 'scheduler', target, message }).catch(error => ({ delivery: 'error', code: error?.code }))
      if (ACCEPTED.includes(value?.delivery) && step(alertMachine, 'untold', 'ACCEPTED') === 'told') {
        seen.add(target); record[alert.id] = { to: [...seen] }; dirty = true; told.push(target)
        log(tag + ' sent ' + target + ' ' + value.delivery)
        await save()
      } else log(tag + ' not-accepted ' + target + ' ' + (/^[a-z_]{1,64}$/u.test(value?.delivery ?? '') ? value.delivery : 'unknown'))
    }
  }
  if (dirty) await save()
  return told
}

// Late-task notice (README L32): a task in progress for 1 h, or waiting 1 h for an open task / schedule 接続, goes to the owner of its chart. Notify only.
const HOUR = 3_600_000
const LATE_AFTER_MS = delayOf(lateMachine, 'young')
const LATE_HEAD = 'Lattice: tasks in charts you own are taking long. Nothing was stopped or changed. Close a task whose work is done, and check that what a task waits for is still coming.'
const jst = ms => new Date(ms + 9 * HOUR).toISOString().slice(0, 16).replace('T', ' ') + ' JST'

// charts: [{projectId, verified, cards, since: Map card id -> ISO of the current start}]; listed: Set of every chart id of the list.
// told: {'late:...': {since, n, at}}, the child's memory, changed in place; save() persists it. An entry advances only after an accepted send.
export async function lateNoticeSweep(charts, { listed, ownerOf, told, effect, save, log, nowMs, schedules = [] }) {
  const items = [], keep = new Set(), read = new Set()
  for (const chart of charts) {
    if (!chart.verified) continue
    read.add(chart.projectId)
    for (const card of chart.cards) {
      const task = chart.projectId + '/' + card.id
      const add = (kind, key, since, waitsFor) => {
        keep.add(key)
        const sinceMs = Date.parse(since)
        if (Number.isNaN(sinceMs)) return log('lattice-late-notice ' + key + ' no-since')
        items.push({ kind, key, since, sinceMs, task, lane: card.lane, waitsFor, projectId: chart.projectId })
      }
      // A blocked task returns to in-progress with the same start: its entry stays.
      if (card.state === 'blocked') keep.add('late:run:' + task)
      if (card.state === 'done' || card.state === 'retired') continue
      if (card.state === 'in-progress') add('run', 'late:run:' + task, chart.since.get(card.id))
      for (const wait of card.connections ?? []) if (wait.kind === 'task' || wait.kind === 'schedule') add('wait', 'late:wait:' + task + '|' + wait.ref, wait.since, wait)
    }
  }
  let dirty = false
  for (const key of Object.keys(told)) {
    const projectId = key.split(':')[2]?.split('/')[0]
    if (!keep.has(key) && (read.has(projectId) || !listed.has(projectId)) && step(lateMachine, 'told', 'GONE') === 'young') { delete told[key]; dirty = true }
  }
  const stateOf = item => {
    const entry = told[item.key]
    if (!entry || entry.since !== item.since) return nowMs - item.sinceMs >= LATE_AFTER_MS ? 'due' : 'young'
    return item.kind === 'wait' && nowMs >= Date.parse(entry.at) + Math.min(2 ** (entry.n - 1), 24) * HOUR ? step(lateMachine, 'told', 'REPEAT_DUE') : 'told'
  }
  const due = items.filter(item => stateOf(item) === 'due').sort((a, b) => a.sinceMs - b.sinceMs || a.key.localeCompare(b.key))
  const owners = new Map(), unowned = new Set()
  for (const item of due) {
    const owner = ownerOf(item.projectId)
    if (owner) owners.set(owner, [...owners.get(owner) ?? [], item])
    else unowned.add(item.projectId)
  }
  for (const projectId of unowned) log('lattice-late-notice ' + projectId + ' no-owner')
  const persist = async () => { try { await save() } catch (error) { log('lattice-late-notice record ' + (error?.code ?? 'FAILED')) } }
  const line = item => {
    const name = item.waitsFor?.kind === 'schedule' && schedules.find(row => 'schedule:' + row.id === item.waitsFor.ref || row.id === item.waitsFor.ref)?.name
    return '- ' + clean(item.task) + ' (lane ' + clean(item.lane ?? 'none', 64) + '): ' + (item.kind === 'run' ? 'in progress' : 'waiting') + ' since ' + jst(item.sinceMs) + ' (' + Math.floor((nowMs - item.sinceMs) / HOUR) + ' h)'
      + (item.kind === 'run' ? '' : ' for ' + (item.waitsFor.kind === 'schedule' ? 'schedule ' + clean(item.waitsFor.ref.replace(/^schedule:/u, '')) + (name ? ' 「' + clean(name, 80) + '」' : '') : 'task ' + clean(item.waitsFor.ref)))
  }
  let sent = 0
  for (const [target, list] of owners) {
    // A line that does not fit is not recorded: it goes on the next tick.
    let message = LATE_HEAD
    const fit = []
    for (const item of list) {
      const next = message + '\n' + line(item)
      if (next.length > LIMIT) break
      message = next; fit.push(item)
    }
    const value = await effect('messages.send', { from: 'scheduler', target, message }).catch(error => ({ delivery: 'error', code: error?.code }))
    if (!ACCEPTED.includes(value?.delivery)) { log('lattice-late-notice not-accepted ' + target); continue }
    for (const item of fit) if (step(lateMachine, 'due', 'ACCEPTED') === 'told') told[item.key] = { since: item.since, n: (told[item.key]?.since === item.since ? told[item.key].n : 0) + 1, at: new Date(nowMs).toISOString() }
    sent++
    log('lattice-late-notice sent ' + target + ' ' + fit.length)
    await persist()
  }
  // Also rewrites after an earlier failed write: save() does nothing when the file already holds the memory.
  if (dirty || !sent) await persist()
}
