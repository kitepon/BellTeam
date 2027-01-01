// Approval Box extension F3: the decision -> chart-task link rules L1-L10 (README) as a pure planner. It decides; an executor calls the Lattice
// facade (ownerTask / link / chart) and writes the link row. Nothing here reads or writes a store.
import { createRunner } from '../diagrams/runner.mjs'
import linkMachine from './link.machine.json' with { type: 'json' }
import { CHART_LABEL } from './origin-view.mjs'
import { isOwnerLane } from './owner-lane.mjs'

// /v1 `session_label` is the display line `requester / label`; `work_label` is the label as the Bot filed it, and only that can be matched exactly.
export const filedLabel = origin => origin.workLabel || origin.sessionLabel
// An answer that does not end the wait on an attached task: free text, or an option whose id says so (README L2; agreed with Flora's hand-over text). No prose is read.
export const HOLD_OPTION_IDS = new Set(['hold', 'wait', 'later', 'not-yet'])
const keepsWaiting = (optionId, text) => (optionId == null && text != null) || HOLD_OPTION_IDS.has(optionId) // option + comment follows the option
export const DECISION_LANE = 'approval-box' // the extension is the worker of a wait on the Owner; lane `owner` is no longer used (a188)
// One goal-declared plan per decision (Lattice 0.119.0 retired `todo add`; Snow White 2026-12-05): plan `approval-<id>`, its one task `decide`. Older `approval-box/dec-*` rows still resolve by their stored plan/task.
export const DECIDE_TASK = 'decide'
export const planKeyOf = decisionId => `approval-${decisionId.toLowerCase()}`
// The state of a link row after an event (link.machine.json); no row yet is `undefined`. An event the state does not take changes nothing.
export function linkState(state, type) {
  const runner = createRunner(linkMachine, { saved: state ? { id: linkMachine.id, version: linkMachine.version, value: state, timers: [] } : null })
  runner.send({ type })
  return runner.value
}
// L12 (F10c): an own `approval-k-<id>` plan whose one task ended leaves its phase `main` gate_ready (audit_pending for ever) until it is closed. -> the owner args, or null.
// The CLI refuses an operation context for a phase command, so this action has no operationId and sits outside the L20 batch (core.mjs link_).
export const phaseClose = row => (row.state === 'answered' || row.state === 'closed') && !row.attached && !row.phaseClosed && /^approval-k-/u.test(row.plan ?? '')
  ? ['todo', 'phase', 'close-unaudited', '--plan', row.plan, '--phase', 'main', '--reason', '決裁が解決したため'] : null
const ended = card => card?.state === 'done' || card?.state === 'retired'
export const jst = iso => { const t = new Date(Date.parse(iso) + 9 * 3_600_000); return `${t.getUTCMonth() + 1}月${t.getUTCDate()}日 ${String(t.getUTCHours()).padStart(2, '0')}:${String(t.getUTCMinutes()).padStart(2, '0')}` }
// The owner-task allowlist reads a value that starts with `--` as a missing value and refuses (documented shortcut there), so free text never starts with dashes.
export const safe = text => String(text ?? '').replace(/^[\s-]+/u, '') || '決裁'
export const owner = (projectId, args, input) => ({ op: 'ownerTask', projectId, args, ...(input ? { input } : {}) })
export const attachTarget = sessionLabel => { const m = CHART_LABEL.exec(sessionLabel ?? ''); return m ? { projectId: m[1], plan: m[2], taskId: m[3] } : null }

// Rule T: which chart a BellTeam decision's task goes on. charts: [{projectId, createdBy, coordinator}].
// fresh: the answer arrived through the live path (event or first read), not the history recovery. Only recovery limits itself to answers that keep the wait open (README L8).
export function answeredAttachTarget(sessionLabel, optionId, text, fresh = false) {
  if (!fresh && !keepsWaiting(optionId, text)) return null
  const named = attachTarget(sessionLabel)
  return named && sessionLabel === `Lattice ${named.projectId} ${named.plan}/${named.taskId}` ? named : null
}

export function targetChart(d, charts) {
  const named = attachTarget(d.origin.sessionLabel)
  if (named && charts.some(chart => chart.projectId === named.projectId)) return named.projectId
  return (charts.find(chart => chart.createdBy && chart.createdBy === d.requester?.botId) ?? charts.find(chart => chart.coordinator))?.projectId ?? null
}

// d: ViewDecision; row: this decision's link row or null; rows: every link row; chart: {projectId, cards:[{id:'<plan>/<task>', plan, taskId, state, lane, title}], edges:[{from, to}]}.
// -> {actions: [{op:'link' | 'unlink', projectId, plan, taskId} | {op:'ownerTask', projectId, args, input?}], row: next link row or null}
export function planLink({ d, row, rows = [], chart, fresh = false }) {
  const live = d.status === 'pending' || d.status === 'held'
  const cardOf = r => chart.cards.find(card => card.id === `${r.plan}/${r.taskId}`)
  if (!row) {
    const named = live ? attachTarget(d.origin.sessionLabel)
      : d.status === 'answered' ? answeredAttachTarget(filedLabel(d.origin), d.answer?.optionId, d.answer?.text, fresh) : null
    if (!named && (!live || d.origin.kind !== 'bellteam')) return { actions: [], row: null } // L9: outside BellTeam, no chart action at all
    const base = { decisionId: d.id, projectId: chart.projectId, sessionLabel: d.origin.sessionLabel, handledVersion: d.version }
    if (named) { // L8/L10: attach to the existing approval-box-lane task
      const card = chart.cards.find(c => c.id === `${named.plan}/${named.taskId}`)
      if (!card || !isOwnerLane(card.lane) || (!live && (named.projectId !== chart.projectId || ended(card)))) return { actions: [], row: null }
      const linkAction = { op: 'link', projectId: chart.projectId, plan: named.plan, taskId: named.taskId }
      const attached = { ...base, plan: named.plan, taskId: named.taskId, state: linkState(undefined, live ? 'LINKED' : 'ANSWERED'), attached: true }
      // Answered before the first look and the answer resolves: close the task now through L2, or no later tick would (the row would already be answered).
      if (!live && !keepsWaiting(d.answer?.optionId, d.answer?.text)) { const closed = planLink({ d, row: { ...attached, state: linkState(undefined, 'LINKED') }, rows, chart }); return { actions: [linkAction, ...closed.actions], row: closed.row } }
      return { actions: [linkAction], row: attached }
    }
    const taskId = DECIDE_TASK, planKey = planKeyOf(d.id)
    const actions = [{ op: 'link', projectId: chart.projectId, plan: planKey, taskId }] // link BEFORE the plan exists so the hand-over cannot take the card in between
    // L7: a new decision of the same session, after a done decision task whose successors are not finished: insert after it, before them.
    const prev = d.origin.sessionLabel && rows.filter(r => r.projectId === chart.projectId && r.sessionLabel === d.origin.sessionLabel && r.state === 'answered').at(-1)
    const prevId = prev && `${prev.plan}/${prev.taskId}`
    const successors = prev ? chart.edges.filter(edge => edge.from === prevId).map(edge => chart.cards.find(c => c.id === edge.to)).filter(c => c && !ended(c)) : []
    const memo = `決裁箱の決裁「${safe(d.title)}」に指揮官が答えるまでの工程。決裁の内容は決裁箱にあり、ここへは写していない。`
    const title = safe(d.title)
    actions.push(owner(chart.projectId, ['plan', 'backchain', '--json'], { schema: 'lattice.plan_draft.v1', project_id: chart.projectId, plan_key: planKey,
      goal: { purpose: '決裁箱に申請が出たため、指揮官の判断が要る', outcome: `指揮官の答え：${title}`, acceptance: '決裁箱の答えが記録されている' },
      final: { task: { task_id: taskId, purpose: '指揮官の判断が記録され、止まっている後続の工程が再開できる状態にする', title, kind: 'task', lane: DECISION_LANE, design_memo: memo, done: '指揮官が答えた' }, result: { capability: `決裁「${title}」への指揮官の答え`, acceptance: '答えが記録されている' } }, steps: [], observations: [] }))
    for (const next of successors) {
      actions.push(owner(chart.projectId, ['todo', 'predecessor', 'add', '--plan', next.plan, '--task', next.taskId, '--after', `${planKey}/${taskId}`, '--reason', '決裁が先に要るため']))
      actions.push(owner(chart.projectId, ['todo', 'predecessor', 'remove', '--plan', next.plan, '--task', next.taskId, '--after', prevId, '--reason', '新しい決裁を間に差し込むため']))
    }
    return { actions, row: { ...base, plan: planKey, taskId, state: linkState(undefined, 'LINKED'), attached: false } }
  }
  const card = cardOf(row)
  const to = (event, actions = []) => ({ actions, row: { ...row, state: event ? linkState(row.state, event) : row.state, handledVersion: Math.max(row.handledVersion, d.version) } })
  if (d.status === 'answered') { // L2
    if (row.state === 'answered') return { actions: [], row }
    const chosen = d.options.find(option => option.id === d.answer?.optionId)?.label, label = [chosen, d.answer?.text].filter(Boolean).join(' / ')
    if (!card || ended(card)) return to('ANSWERED')
    if (row.attached && keepsWaiting(d.answer?.optionId, d.answer?.text)) return to('ANSWERED', [owner(row.projectId, ['todo', 'note', '--plan', row.plan, '--task', row.taskId, '--message', safe(`指揮官の答え：${label}（${jst(d.answer.answeredAt)}）。待ちの答えのため、工程は開いたままです`)])]) // a hold the Owner keeps must not be released (2026-12-05, K-SRM9U2)
    if (card.state === 'pending' || card.state === 'blocked') return row.state === 'deferred' ? { actions: [], row } : to('DEFERRED', [owner(row.projectId, ['todo', 'note', '--plan', row.plan, '--task', row.taskId, '--message', safe(`指揮官の答え：${label}（${jst(d.answer.answeredAt)}）。着手できる前に答えられました`)])]) // Lattice refuses start while a predecessor is open; L11 closes the task once it can start (a deferred row writes nothing more until then)
    return to('ANSWERED', [...(card.state === 'in-progress' ? [] : [owner(row.projectId, ['todo', 'start', '--plan', row.plan, '--task', row.taskId])]),
      owner(row.projectId, ['todo', 'done', '--plan', row.plan, '--task', row.taskId, '--message', safe(`指揮官の答え：${label}（${jst(d.answer.answeredAt)}）`)])])
  }
  if (d.status === 'cancelled') { // L3
    if (row.state === 'closed') return { actions: [], row }
    if (row.attached) { // an attached task existed before the request: withdrawing it is not the end of the work (README L3, O6); only Lattice's linked mark goes, and the canceller is not told again (Owner 2026-12-14)
      const other = rows.some(r => r.decisionId !== d.id && r.projectId === row.projectId && r.plan === row.plan && r.taskId === row.taskId && (r.state === 'linked' || r.state === 'deferred' || r.state === 'diverged'))
      return to('CANCELLED', other ? [] : [{ op: 'unlink', projectId: row.projectId, plan: row.plan, taskId: row.taskId }])
    }
    if (!card || ended(card)) return to('CANCELLED')
    return to('CANCELLED', [owner(row.projectId, ['todo', 'retire', '--plan', row.plan, '--task', row.taskId, '--reason', safe(d.cancelReason ?? '申請したAIが取り下げました')])])
  }
  if (ended(card) && row.state === 'linked') return to('CARD_ENDED') // L6: closed by hand while the decision is pending; the decision is the AI's, so nothing is cancelled
  if (d.amended.is && d.version > row.handledVersion && row.state !== 'diverged') // L4
    return to(null, [owner(row.projectId, ['todo', 'note', '--plan', row.plan, '--task', row.taskId, '--message', `内容が直されました（${d.amended.fields.join('・') || '本文'}）`])])
  return d.version > row.handledVersion ? to(null) : { actions: [], row }
}
