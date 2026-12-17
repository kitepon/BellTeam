// Body side of the approval-box-extension child's effects (runtime/approval-box-extension-child.md, data-flow rows 3-7).
// Ports are injected; the child never gets the facade or the credential store, only these fixed methods.
export const APPROVAL_BOX_SESSION_SCOPE = Object.freeze({ terminalId: 'approval-box-extension', purpose: 'approval-box.session' })
const fail = (code, status) => Object.assign(new Error(code), { code, status })
const unavailable = () => fail('APPROVAL_BOX_EXTENSION_SESSION_UNAVAILABLE', 503)
const text = value => value == null ? '' : String(value)

// Refusals that repeat whatever happens later (Bot deleted, bad text): the child records them instead of retrying forever (as lattice-facade.mjs does).
const PERMANENT = /^(SENDER_NOT_FOUND|BOT_NOT_FOUND|MESSAGE_REQUIRED)\b/u

// messenger + runAs: the public send path, the same one the sendmessage tool and Lattice's notices use (README section 13, F8). No messenger: the child retries on the next tick.
export function createApprovalBoxExtensionEffects({ lattice, bots, credentials = null, scope = APPROVAL_BOX_SESSION_SCOPE, decisions = null, messenger = null, secrets = null, runAs = (actor, send) => send() }) {
  // F11 (README section 14): usage's secret requests, status plus the Owner's submit / cancel. secrets: {requests: usage facade.secretRequests, capture(operation) -> Owner context}. The last 500 settled events stay in memory; no value is ever held here.
  let settledSeq = 0
  const settled = []
  secrets?.requests.watchLifecycle(({ event, item }) => {
    if (event === 'submitted' || event === 'cancelled') { settled.push({ seq: ++settledSeq, id: item.id, status: event }); if (settled.length > 500) settled.shift() }
  })
  // A usage refusal becomes a fixed code and never repeats its message, which may sit near a value.
  const viaUsage = async call => {
    if (!secrets) throw unavailable()
    try { return await call(secrets.requests) } catch (error) { throw error?.message === 'SECRET_REQUEST_CLOSED' || error?.code === 'SECRET_REQUEST_CLOSED' ? fail('APPROVALS_EFFECT_REFUSED', 409) : fail('APPROVALS_EFFECT_FAILED', 503) }
  }
  const viaP1 = async (call, gone = null) => {
    const port = typeof decisions === 'function' ? decisions() : decisions
    if (!port) throw fail('APPROVAL_BOX_EXTENSION_DECISIONS_UNAVAILABLE', 503)
    try { return await call(port) } catch (error) {
      if (error?.kind === 'REFUSED') throw fail('APPROVALS_EFFECT_REFUSED', 409)
      if (error?.kind === 'GONE' && gone) return gone()
      throw fail('APPROVAL_BOX_EXTENSION_DECISIONS_UNAVAILABLE', 503)
    }
  }
  return async (method, params) => {
    switch (method) {
      // A refused Owner-task write is told apart so the child skips that decision; every other failure ends the tick (the child's retry).
      // L20: a facade queue expiry proves the invocation was never sent (lattice-child.md), so the child may issue the same operation again; every other failure stays unknown.
      case 'lattice.ownerTask': return lattice.ownerTask({ projectId: params.projectId, args: params.args, input: params.input ?? null, ...params.operationId === undefined ? {} : { operationId: params.operationId, invocationId: params.invocationId } })
        .catch(error => { throw error?.code === 'LATTICE_OWNER_TASK_REFUSED' ? fail('APPROVALS_EFFECT_REFUSED', 409) : error?.cause === 'QUEUE_WAIT_EXPIRED' ? fail('APPROVALS_NOT_DISPATCHED', 409) : error })
      case 'lattice.ownerTaskReceipt': return lattice.ownerTaskReceipt({ projectId: params.projectId, operationId: params.operationId })
      case 'lattice.unlink': return lattice.unlink({ projectId: params.projectId, plan: params.plan, taskId: params.taskId })
      case 'lattice.ownerLinkState': return lattice.ownerLinkState({ projectId: params.projectId, plan: params.plan, taskId: params.taskId })
      case 'lattice.link': return lattice.link({ projectId: params.projectId, plan: params.plan, taskId: params.taskId })
      // The facade returns the full snapshot and {schema, at, charts}; the child's protocol takes only the narrowed shapes (the validator refuses extra keys).
      case 'lattice.chart': {
        const { state, degraded, cards, edges } = await lattice.chart(params.projectId)
        if (state !== 'verified' || degraded?.includes('lattice-read')) throw fail('LATTICE_UNAVAILABLE', 503)
        return { cards, edges }
      }
      case 'lattice.charts': return (await lattice.charts()).charts.map(chart => ({ projectId: chart.projectId, name: chart.name ?? null, createdBy: chart.createdBy ?? null, coordinator: chart.coordinator === true, ...chart.epoch === undefined ? {} : { epoch: chart.epoch, version: chart.version } }))
      case 'seat.message': {
        if (!messenger) throw unavailable()
        try {
          const value = await runAs({ kind: 'scheduler' }, () => messenger.sendmessage({ from: 'scheduler', target: params.target, message: params.message }))
          return { delivery: text(value?.delivery) || 'delivered', deliveryId: value?.delivery_id ?? null }
        } catch (error) {
          const code = PERMANENT.exec(error?.message ?? '')?.[1]
          if (code) return { delivery: 'refused', deliveryId: null, code }
          throw error
        }
      }
      case 'secrets.sync': {
        if (!secrets) throw unavailable()
        const pending = (await secrets.requests.pending()).map(item => ({ id: item.id, botId: item.botId ?? null, label: text(item.label), message: text(item.message), terminalId: item.terminalId ?? null }))
        return { seq: settledSeq, pending, settled: settled.filter(item => item.seq > params.after) }
      }
      case 'secrets.submit': return viaUsage(async requests => { await requests.submit(params.id, params.value, await secrets.capture('secrets.submit')); return { ok: true } })
      case 'secrets.cancel': return viaUsage(async requests => { await requests.cancel(params.id, await secrets.capture('secrets.cancel')); return { ok: true } })
      case 'members.list': return (await bots.listForClient()).map(item => ({ id: text(item.id), name: text(item.name), ...(typeof item.harness === 'string' ? { harness: item.harness } : {}) }))
      case 'session.get': {
        if (!credentials) throw unavailable()
        const current = await credentials.current(scope)
        if (!current) return null
        if (!current.available) throw unavailable()
        // The value file is lost (usage SECRET_SOURCE_UNAVAILABLE): erase the stale handle and answer not connected, so a new connect is possible.
        return credentials.withResolved(current.handle, { ...scope, memberId: null }, value => ({ value }))
          .catch(async error => { if (error?.code !== 'SECRET_SOURCE_UNAVAILABLE') throw error; await credentials.erase(scope); return null })
      }
      case 'session.put':
        if (typeof credentials?.put !== 'function') throw unavailable()
        await credentials.put(scope, params.value)
        return { ok: true }
      case 'session.erase':
        if (typeof credentials?.erase !== 'function') throw unavailable()
        await credentials.erase(scope)
        return { ok: true }
      // F9 withdrawal (README section 5b): the module cancels only the machine-written requests it once filed, through P1 (decision-port.md, origin lattice).
      // REFUSED (already answered) reaches the child as APPROVALS_EFFECT_REFUSED; GONE (Approval Box no longer knows the id) as the result status 'gone'; P1 unavailable as a failed effect.
      case 'decisions.cancel': return viaP1(port => port.cancel(params.decisionId, params.reason), () => ({ status: 'gone' }))
      default: throw fail('APPROVAL_BOX_EXTENSION_EFFECT_INVALID', 400)
    }
  }
}
