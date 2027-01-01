// Approval Box extension F9 (README section 5b). The module never writes an Approval Box card for a chart task (Owner 2026-11-28):
// the Bot that added an Owner-lane task is told to file it itself, until a request is linked. Pure helpers; the core reads the charts and writes the told record.
import { createRunner } from '../diagrams/runner.mjs'
import tellingMachine from './telling.machine.json' with { type: 'json' }

export const WITHDRAW_REASON = '作り直します' // the short reason the Owner reads on a machine-written card that is withdrawn
// The Owner lane as the chart spells it, matched case-insensitively as Lattice resolves it. The retired spellings `owner` / `指揮官` stay out: L8 never attached them (a188).
export const OWNER_LANES = Object.freeze(['approval-box', '決裁箱'])
export const isOwnerLane = lane => OWNER_LANES.includes(String(lane ?? '').trim().toLowerCase())
export const TELL_PER_SCAN = 5 // shortcut: fixed 60 min between tellings of one card (telling.machine.json), when the Owner wants another interval make it a setting
const TELL_MS = Number(Object.keys(tellingMachine.states.told.after)[0])
const STARTABLE = new Set(['ready', 'in-progress']) // Lattice's own word for a task that can start (a pending task behind an open predecessor is not told)
export const keyOf = (projectId, card) => `${projectId}/${card.plan}/${card.taskId}`
export const labelOf = (projectId, card) => `Lattice ${projectId} ${card.plan}/${card.taskId}`
export const holds = row => row.state === 'linked' || row.state === 'deferred' || row.state === 'diverged' || (row.attached && (row.state === 'answered' || row.state === 'closed')) // closed + attached: its request was cancelled; the canceller is not told again (Owner 2026-12-14), Lattice wait-alerts catch an orphan

// The state of one card's telling (telling.machine.json) after an optional event. It is read from the record's toldAt, so owner-told.json keeps its format.
export function tellState(record, now, type) {
  const { id, version } = tellingMachine
  const saved = record ? { id, version, value: 'told', timers: [{ state: `${id}.told`, delay: TELL_MS, dueAt: Date.parse(record.toldAt) + TELL_MS }] } : null
  let elapsed // no real timer is set: an hour that has already passed fires below
  const runner = createRunner(tellingMachine, { saved, clock: { now: () => now, setTimer: (run, ms) => { if (ms === 0) elapsed = run }, clearTimer: () => {} } })
  elapsed?.()
  if (type) runner.send({ type })
  return runner.value
}

// cards of one chart that must be told now: Owner lane, can start, no link row, not in state `told`. told: {key: {toldAt}}.
export const cardsToTell = ({ projectId, cards, rows, told, now }) => cards.filter(card => isOwnerLane(card.lane) && STARTABLE.has(card.state)
  && !rows.some(row => row.projectId === projectId && row.plan === card.plan && row.taskId === card.taskId && holds(row))
  && tellState(told[keyOf(projectId, card)], now) !== 'told')

// Who is told: the Bot that added the task, else the chart's creator; only a Bot of the roster. -> Bot id | null
export const adderOf = ({ card, chart, roster }) => [card.addedBy, chart.createdBy].find(id => id && roster.has(id)) ?? null

// The message between Bots (English). count: how many times this card was told before.
export const GEMINI_WEB = 'gemini-web' // its seat gets pure natural language, never tool or command syntax (Owner 2026-12-17)
export function tellMessage({ projectId, chartName, card, count, harness }) {
  const ref = `${card.plan}/${card.taskId}`
  if (harness === GEMINI_WEB) return [
    `Lattice: you added the task ${ref} 「${card.title}」 on the chart ${chartName ?? projectId} (project ${projectId}), and it is a task for the Owner (the approval-box lane) that can start now. No Approval Box request is linked to it yet.`,
    `Please send ONE Approval Box request for it yourself. If you already did, check your open requests and make sure its session label is exactly "${labelOf(projectId, card)}"; do not send it twice.`,
    `Write it for the Owner, in the user's language (the language line in the Owner information), so that it reads like a request you wrote by hand: the title says in one sentence what he is to do; the background says where (which screen or device), why, and what waits on it; every option says what happens after he picks it. No chart text in another language and no task ids on the card; put on the card what he must see to decide.`,
    `The Approval Box extension closes the task when he selects a resolving option. Free-text and hold answers keep the task open. The module never writes this card for you. ${count > 0 ? `This is reminder ${count + 1}: it repeats every 60 minutes until a request with that label exists.` : 'If no request exists, it tells you again every 60 minutes.'}`,
  ].join('\n')
  return [
    `Lattice: you added the task ${ref} 「${card.title}」 on the chart ${chartName ?? projectId} (lattice tool, project ${projectId}), and it is an Owner-lane (approval-box) task that can start now. No Approval Box request is linked to it yet.`,
    `File ONE Approval Box request for it yourself with request_decision (if you already did, check list_my_decisions and make sure its session_label is exactly \`${labelOf(projectId, card)}\`; file nothing twice).`,
    `Write it for the Owner, in the user's language (the language line in the Owner information), so that it reads like a request you wrote by hand: the title says in one sentence what he is to do; the background says where (which screen or device), why, and what waits on it; every option says what happens after he picks it. No chart text in another language and no task ids on the card; put on the card what he must see to decide.`,
    `The Approval Box extension closes the task when he selects a resolving option. Free-text and hold answers keep the task open. The module never writes this card for you. ${count > 0 ? `This is reminder ${count + 1}: it repeats every 60 minutes until a request with that label exists.` : 'If no request exists, it tells you again every 60 minutes.'}`,
  ].join('\n')
}

// O6: an attached request (a Bot filed it) whose Owner-lane card is no longer startable (a 前工程 reopened or a 接続 opened) must be withdrawn by its filer.
const NOT_STARTABLE = new Set(['pending', 'blocked'])
export const withdrawKey = (projectId, card) => `withdraw:${keyOf(projectId, card)}`
export const cardsToWithdraw = ({ projectId, cards, rows, told, now }) => cards.flatMap(card => {
  const row = rows.find(item => item.projectId === projectId && item.plan === card.plan && item.taskId === card.taskId && item.state === 'linked' && item.attached && !item.filed)
  const last = told[withdrawKey(projectId, card)]
  return row && isOwnerLane(card.lane) && NOT_STARTABLE.has(card.state) && tellState(last, now) !== 'told' ? [{ card, row }] : []
})
export function withdrawMessage({ projectId, chartName, card, decisionId, count, harness }) {
  const ref = `${card.plan}/${card.taskId}`
  if (harness === GEMINI_WEB) return [
    `Lattice: the Owner-lane task ${ref} 「${card.title}」 on the chart ${chartName ?? projectId} (project ${projectId}) can no longer start (a predecessor was reopened or a connection is open), but the Approval Box request ${decisionId} for it is still open on the Owner's list.`,
    `You sent it, so please withdraw that request yourself, with a short reason in the user's language (the language line in the Owner information), for example that the task cannot start yet and you will ask again when it can. The Owner must not be asked for work he cannot do yet.`,
    `When the task can start again, send ONE new request with the session label "${labelOf(projectId, card)}" (the module tells you then). Withdrawing the request does not retire the task.${count > 0 ? ` Reminder ${count + 1}, every 60 minutes until the request is withdrawn.` : ''}`,
  ].join('\n')
  return [
    `Lattice: the Owner-lane task ${ref} 「${card.title}」 on the chart ${chartName ?? projectId} (lattice tool, project ${projectId}) can no longer start (a predecessor was reopened or a connection is open), but the Approval Box request ${decisionId} for it is still open on the Owner's list.`,
    `You filed it, so withdraw it yourself: cancel_decision ${decisionId} with a short reason in the user's language (the language line in the Owner information), for example that the task cannot start yet and you will ask again when it can. The Owner must not be asked for work he cannot do yet.`,
    `When the task can start again, file ONE new request with session_label \`${labelOf(projectId, card)}\` (the module tells you then). Cancelling does not retire the task.${count > 0 ? ` Reminder ${count + 1}, every 60 minutes until the request is cancelled.` : ''}`,
  ].join('\n')
}
