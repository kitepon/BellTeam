// Update Center provider for the browser-runtime companion (docs/architecture/modules/runtime/browser-runtime-update.md).
// monitor.snapshot() -> state | null (Ink's browser monitor); client = container-update client; hold = { acquire(), release() } (execution.lifecycle.holdBrowser/releaseBrowser).
import { randomUUID } from 'node:crypto'
const COMPONENT = 'browser-runtime'
const PLAN_TTL_MS = 300000
const refuse = (code, status) => Object.assign(new Error(code), { code, status })
// fallback: the build version the monitor read from /v1/status, shown when the host did not record an image digest.
const version = (digest, origin, fallback = null) => ({ version: digest ?? fallback ?? 'unknown', sourceCommit: null, digest: /^sha256:[a-f0-9]{64}$/.test(digest ?? '') ? digest : null, origin })

export function createBrowserRuntimeUpdate({ monitor, client, hold = null, now = Date.now }) {
  const plans = new Map(), operations = new Map()
  const finish = (requestId, view) => {
    const entry = operations.get(requestId)
    if (entry?.held && ['completed', 'failed'].includes(view.phase)) { entry.held = false; Promise.resolve(hold?.release()).catch(() => {}) }
    return view
  }
  const view = (requestId, value) => {
    const plan = operations.get(requestId).plan
    return finish(requestId, { requestId, plan, admission: value.admission, phase: value.phase, execution: value.execution, verification: value.verification,
      error: value.error ? { code: value.error, message: value.error } : null, reference: value.jobId ?? requestId })
  }
  return {
    snapshot: () => monitor.snapshot(),
    hasPlan: planId => plans.has(planId),
    hasOperation: requestId => operations.has(requestId),
    async plan(input) {
      if (input.action !== 'restart') throw refuse('UPDATE_ACTION_UNSUPPORTED', 409)
      const state = await monitor.snapshot()
      if (!state) throw refuse('UPDATE_COMPONENT_NOT_INSTALLED', 409)
      const planId = randomUUID(), pin = version(state.pin, 'published')
      const plan = { planId, scope: 'component', componentId: COMPONENT, action: 'restart', expiresAt: new Date(now() + PLAN_TTL_MS).toISOString(),
        targets: [{ componentId: COMPONENT, current: version(state.installedDigest, 'container', state.build?.version), published: pin }],
        compatibility: { compatible: true, reason: null }, impact: { containerRestart: false, description: '' }, capability: { supported: true, reason: null } }
      plans.set(planId, plan)
      return plan
    },
    async start({ planId, requestId, idempotencyKey }) {
      const plan = plans.get(planId)
      if (!plan) throw refuse('UPDATE_PLAN_NOT_FOUND', 404)
      if (Date.parse(plan.expiresAt) <= now()) throw refuse('UPDATE_PLAN_EXPIRED', 409)
      const entry = { plan, held: false }
      operations.set(requestId, entry)
      // The hold keeps new browser work off the sidecar; it is released when the job ends (180 s lease covers 120 s recreate + 30 s probe).
      try { await hold?.acquire(); entry.held = Boolean(hold) } catch { operations.delete(requestId); throw refuse('BOT_UPDATE_HOLD', 409) }
      try { return view(requestId, await client.restartCompanion({ requestId, ...(idempotencyKey === undefined ? {} : { idempotencyKey }) })) }
      catch (error) { entry.held = false; await Promise.resolve(hold?.release()).catch(() => {}); operations.delete(requestId); throw error }
    },
    async operation(requestId) { return view(requestId, await client.operation(requestId)) },
  }
}
