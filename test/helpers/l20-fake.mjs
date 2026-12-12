// A stand-in for the L20 half of Lattice: it remembers each ownerTask by operationId and answers ownerTaskReceipt with the receipt shape of Lattice 0.126.0 (read from a real run).
// mem.fail(params) true -> the write did not happen (no receipt). Returns undefined for any other method.
export const L20_METHODS = ['lattice.ownerTask', 'lattice.ownerTaskReceipt', 'lattice.ownerLinkState']
const flag = (args, name) => args[args.indexOf(name) + 1]
export function receiptReference(params) {
  const { args, input } = params
  if (args[0] === 'plan') return { action: 'plan backchain', targets: [{ planKey: input.plan_key, role: 'plan', taskId: null }, { planKey: input.plan_key, role: 'final', taskId: input.final.task.task_id }] }
  if (args[1] === 'predecessor') { const [plan, task] = flag(args, '--after').split('/'); return { action: `todo predecessor ${args[2]}`, targets: [{ planKey: flag(args, '--plan'), role: 'successor', taskId: flag(args, '--task') }, { planKey: plan, role: 'predecessor', taskId: task }] } }
  return { action: `todo ${args[1]}`, targets: [{ planKey: flag(args, '--plan'), role: 'task', taskId: flag(args, '--task') }] }
}
export function l20Fake(mem = { ops: new Map(), fail: () => false, writes: [] }) {
  mem.ops ??= new Map(); mem.writes ??= []; mem.fail ??= () => false
  return async (method, params) => {
    if (method === 'lattice.ownerLinkState') return { projectId: params.projectId, plan: params.plan, taskId: params.taskId, state: 'absent' }
    if (method === 'lattice.ownerTaskReceipt') {
      const done = mem.ops.get(params.operationId)
      const out = { projectId: params.projectId, operationId: params.operationId, invocationId: null, outcome: 'unknown', receipt: null }
      if (!done) return out
      const reference = receiptReference(done.params)
      return { ...out, invocationId: done.invocationId, outcome: 'committed', receipt: { schema: 'lattice.operation_receipt.v1', projectId: params.projectId, operationId: params.operationId, invocationId: done.invocationId, status: 'committed',
        reference, requiredEffects: [{ id: 'primary' }], completedEffects: [{ id: 'primary', reference }] } }
    }
    if (method === 'lattice.ownerTask') {
      if (mem.fail(params)) return { exitCode: 1, result: { code: 'X' }, stdout: null, stderr: '' }
      if (!mem.ops.has(params.operationId)) { mem.ops.set(params.operationId, { params, invocationId: params.invocationId }); mem.writes.push(params) } // a replay writes nothing
      return { exitCode: 0, result: {}, stdout: null, stderr: '' }
    }
    return undefined
  }
}
