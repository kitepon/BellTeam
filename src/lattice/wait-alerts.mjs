// Deadlock and broken-wait notification (README L28; Owner direction 2026-12-13, Lattice 0.128.0 `wait_alerts` host pull port): the whole chain goes once to the owner of every chart in the cycle; a broken wait goes to the owner of its task's chart.
// Pure parts (parse, message) and one sweep over injected reads and sends; the child core wires the CLI, the record and the effect.
import { createHash } from 'node:crypto'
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

const edgeLine = edge => {
  const command = edge?.remove_command
  const call = Array.isArray(command?.argv) && typeof command.project_id === 'string' ? JSON.stringify({ project: clean(command.project_id, 64), args: command.argv.map(arg => clean(arg, 300)) }) : null
  const why = edge?.reason ? ': ' + clean(edge.reason) : ''
  const since = (edge?.recorded_at ? '; since ' + clean(edge.recorded_at, 40) : '') + (edge?.actor ? ' by ' + clean(edge.actor, 64) : '')
  return '- ' + clean(edge?.from) + ' waits for ' + clean(edge?.to) + ' (' + clean(edge?.kind, 40) + why + since + ')\n  '
    + (call ? 'remove it with the bellteam MCP tool lattice: ' + call : 'cannot be removed by one command' + (edge?.resolve_hint ? ': ' + clean(edge.resolve_hint) : ''))
}

// One broken wait of `todo waits --json` -> one message: the wait as one edge line (its remove_command is null today, then the resolve hint stands).
export function brokenWaitMessage(entry) {
  return 'Lattice: a wait of a task in a chart you own is broken: as it stands it can never be satisfied. Advice, not an order: fix or remove the wait (the owner of the chart decides how).\n'
    + 'Broken wait ' + clean(entry.id, 128) + '; kind: ' + clean(entry.kind, 64) + '\nEdge:\n'
    + edgeLine({ from: entry.task_ref, to: entry.target_ref, kind: entry.kind, reason: entry.reason, remove_command: entry.remove_command, resolve_hint: entry.resolve_hint })
    + '\nNext: lattice todo waits --all-charts --json (the bellteam MCP tool lattice, any chart).'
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
      if (!id || (found && !(found.enabled === false && !found.nextRunAt))) continue
      out.push({ id: 'sched:' + createHash('sha256').update(row.task_ref + '|' + id).digest('hex').slice(0, 32), kind: 'schedule', task_ref: row.task_ref,
        charts_involved: [task[1]], project: task[1], plan: task[2], task: task[3], schedule_id: id, schedule_name: found ? clean(found.name, 80) : null,
        state: found ? 'disabled, with no next run' : 'missing (deleted)' })
    }
  }
  return out
}

// One dead schedule wait -> one message; the exact removal is one `todo connect condition remove` call, advice only (nothing is removed).
export function scheduleWaitMessage(entry) {
  const call = { project: entry.project, args: ['todo', 'connect', 'condition', 'remove', '--plan', entry.plan, '--task', entry.task, '--to', 'schedule:' + entry.schedule_id, '--reason', 'schedule can never fire again'] }
  return 'Lattice: a task of a chart you own waits for a BellTeam schedule that can never fire again, so the task can never start. Advice, not an order: remove the wait, or make a new schedule and connect it.\n'
    + 'Task ' + clean(entry.project) + '/' + clean(entry.plan) + '/' + clean(entry.task) + ' waits for schedule ' + clean(entry.schedule_id, 128) + (entry.schedule_name ? ' 「' + entry.schedule_name + '」' : '') + '\nSchedule state: ' + entry.state
    + '\nRemove the wait with the bellteam MCP tool lattice: ' + JSON.stringify(call)
}

// One deadlock of `todo waits --json` (schema lattice.todo_waits_result.v1) -> one message, within LIMIT; edges that do not fit are counted in the last line.
export function waitAlertMessage(deadlock) {
  const head = 'Lattice: charts you own are in a deadlock: these tasks wait for each other, so none of them can ever start. Advice, not an order: remove one wait in the cycle (the owner of the chart that holds it decides which).\n'
    + 'Deadlock ' + clean(deadlock.id, 128) + '; cycle: ' + refs(deadlock.cycle).join(' -> ') + '\nCharts: ' + refs(deadlock.charts_involved).join(', ')
  const tail = (deadlock.affected_downstream?.length ? '\nStarved downstream: ' + refs(deadlock.affected_downstream).join(', ') : '') + '\nNext: lattice todo waits --all-charts --json (the bellteam MCP tool lattice, any chart).'
  const edges = Array.isArray(deadlock.edges) ? deadlock.edges : []
  let room = LIMIT - head.length - tail.length - 60, text = '', left = 0
  for (const edge of edges) {
    const piece = '\n' + edgeLine(edge)
    if (left || piece.length > room) { left++; continue }
    room -= piece.length; text += piece
  }
  return head + '\nEdges:' + text + (left ? '\n... and ' + left + ' more edges: see todo waits.' : '') + tail
}

// alerts: parseWaitAlerts result; ownerOf(projectId) -> roster Bot id | null; fetchChain(alert) -> the `todo waits` entry (deadlocks[] or, for kind 'broken', broken_waits[]) or null.
const projectOf = ref => /^[a-z]+:([^/]+)\//u.exec(ref)?.[1]
// record: {<id>: {to: [Bot ids already told]}}, changed in place; save() persists it. A recipient enters `to` only after an accepted send.
export async function waitAlertSweep(alerts, { ownerOf, fetchChain, effect, record, save, log }) {
  const list = [...(alerts.deadSchedules ?? []), ...alerts.deadlocks.map(alert => ({ ...alert, kind: 'deadlock' })), ...alerts.brokenWaits.map(alert => ({ ...alert, kind: 'broken', charts_involved: [projectOf(alert.task_ref)].filter(Boolean) }))]
  const current = new Set(list.map(alert => alert.id)), told = []
  let dirty = false
  // deadSchedules null/absent = the schedule check did not run this tick: its records stay.
  for (const id of Object.keys(record)) if (!current.has(id) && !(id.startsWith('sched:') && !alerts.deadSchedules)) { delete record[id]; dirty = true }
  for (const alert of list) {
    const tag = 'lattice-wait-alert ' + alert.id.slice(0, 12)
    const targets = [...new Set(alert.charts_involved.map(ownerOf).filter(Boolean))], seen = new Set(record[alert.id]?.to ?? [])
    if (!targets.length) { log(tag + ' no-owner'); continue }
    const open = targets.filter(target => !seen.has(target))
    if (!open.length) continue
    let chain = alert.kind === 'schedule' ? alert : null
    if (!chain) try { chain = await fetchChain(alert) } catch (error) { log(tag + ' chain ' + (error?.code ?? 'FAILED')); continue }
    if (!chain) { log(tag + ' chain-gone'); continue }
    const message = (alert.kind === 'schedule' ? scheduleWaitMessage : alert.kind === 'broken' ? brokenWaitMessage : waitAlertMessage)({ ...chain, id: alert.id })
    for (const target of open) {
      const value = await effect('messages.send', { from: 'scheduler', target, message }).catch(error => ({ delivery: 'error', code: error?.code }))
      if (ACCEPTED.includes(value?.delivery)) {
        seen.add(target); record[alert.id] = { to: [...seen] }; dirty = true; told.push(target)
        log(tag + ' sent ' + target + ' ' + value.delivery)
        await save()
      } else log(tag + ' not-accepted ' + target + ' ' + (/^[a-z_]{1,64}$/u.test(value?.delivery ?? '') ? value.delivery : 'unknown'))
    }
  }
  if (dirty) await save()
  return told
}
