// Approval Box extension F4 (README "L20 recovery"): the identity of one decision action and the proof that Lattice committed it. Pure; core.mjs owns the store.
// An action's identity is (decisionId, version, verb, target, after, occurrence). No decision text enters a key; the operationId is an opaque UUID kept in ops.json.
import { createRunner } from '../diagrams/runner.mjs'
import stepMachine from './step.machine.json' with { type: 'json' }

export const UNKNOWN_REISSUE_MS = 15 * 60_000 // shortcut: fixed wait before an unproven step is issued again under the same operationId (the product answers a replay with the receipt, a changed command with a collision); upgrade when Lattice reports a send fence

const flag = (args, name) => { const at = args.indexOf(name); return at < 0 ? null : args[at + 1] ?? null }
const ref = text => { const at = String(text ?? '').indexOf('/'); return at < 0 ? { plan: null, taskId: null } : { plan: text.slice(0, at), taskId: text.slice(at + 1) } }

// The state of a step (step.machine.json) is read from its saved fields, so ops.json keeps its format.
export const stepState = step => step.done ? 'done' : step.invocations.length ? 'issued' : 'planned'
const STEP_GUARDS = {
  firstSend: event => event.sends === 1,
  reissueDue: event => event.action && event.now - event.issuedAt >= UNKNOWN_REISSUE_MS,
}
// -> {state, send}: the state after the event, and whether the step is to be sent now. An event the state does not take changes nothing.
export function stepNext(state, event) {
  let send = false
  const runner = createRunner(stepMachine, { guards: STEP_GUARDS, actions: { send: () => { send = true } }, saved: { id: stepMachine.id, version: stepMachine.version, value: state, timers: [] } })
  runner.send(event)
  return { state: runner.value, send }
}

// action: {op:'link', projectId, plan, taskId} | {op:'ownerTask', projectId, args, input?} -> {verb, projectId, plan, taskId, after: {plan, taskId}|null}
export function describeAction(action) {
  if (action.op === 'link' || action.op === 'unlink') return { verb: action.op, projectId: action.projectId, plan: action.plan, taskId: action.taskId, after: null }
  const [group, name, sub] = action.args
  if (group === 'plan') return { verb: `plan ${name}`, projectId: action.projectId, plan: action.input?.plan_key ?? null, taskId: action.input?.final?.task?.task_id ?? null, after: null }
  const edge = name === 'predecessor'
  return { verb: `todo ${name}${edge ? ` ${sub}` : ''}`, projectId: action.projectId, plan: flag(action.args, '--plan'), taskId: flag(action.args, '--task'), after: edge ? ref(flag(action.args, '--after')) : null }
}

// One key per action of a batch; occurrence counts the identical tuples before it.
export function keysOf(decisionId, version, actions) {
  const seen = new Map()
  return actions.map(action => {
    const at = describeAction(action), tuple = [decisionId, version, at.verb, at.projectId, at.plan, at.taskId, at.after?.plan ?? '', at.after?.taskId ?? ''].join('|')
    const occurrence = seen.get(tuple) ?? 0
    seen.set(tuple, occurrence + 1)
    return `${tuple}|${occurrence}`
  })
}

const targetsOf = at => at.verb === 'plan backchain' ? [{ planKey: at.plan, role: 'plan', taskId: null }, { planKey: at.plan, role: 'final', taskId: at.taskId }]
  : at.after ? [{ planKey: at.plan, role: 'successor', taskId: at.taskId }, { planKey: at.after.plan, role: 'predecessor', taskId: at.after.taskId }]
  : [{ planKey: at.plan, role: 'task', taskId: at.taskId }]
const sameTargets = (left, right) => left?.length === right.length && right.every((want, i) => left[i]?.planKey === want.planKey && left[i]?.role === want.role && (left[i]?.taskId ?? null) === want.taskId)

// at: describeAction(action), kept in the batch so a later version can still judge an old step. answer: the facade's {projectId, operationId, invocationId, outcome, receipt}. -> 'done' | 'refused' | 'collision' | 'unknown'.
// 'done' needs a committed (or provider-reported no-op) receipt of an invocation we issued, the same project and operation, one primary effect completed, and the frozen action and ordered targets.
export function judgeReceipt({ at, projectId, operationId, invocations }, answer) {
  if (answer.outcome === 'refused' || answer.outcome === 'collision') return answer.outcome
  const receipt = answer.receipt
  if (!['committed', 'noop'].includes(answer.outcome) || receipt?.schema !== 'lattice.operation_receipt.v1' || receipt.projectId !== projectId || receipt.operationId !== operationId
    || !invocations.includes(receipt.invocationId)) return 'unknown'
  const effects = receipt.requiredEffects ?? [], done = new Set((receipt.completedEffects ?? []).map(item => item.id))
  if (answer.outcome === 'noop') return 'done' // the provider says the requested state already holds; it proves no mutation of ours and asks for no retry
  const ok = effects.length > 0 && effects.every(item => done.has(item.id)) && receipt.reference?.action === at.verb && sameTargets(receipt.reference.targets, targetsOf(at))
  return ok ? 'done' : 'unknown'
}
