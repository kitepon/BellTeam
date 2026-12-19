// Update Center provider for the browser-runtime companion (docs/architecture/modules/runtime/browser-runtime-update.md).
// monitor.snapshot() -> state | null (Ink's browser monitor); client = container-update client; hold = { acquire(), release() } (execution.lifecycle.holdBrowser/releaseBrowser).
import { randomUUID } from 'node:crypto'
import { validateUpdateResponse } from './update-center-contract.mjs'
const COMPONENT = 'browser-runtime'
const PLAN_TTL_MS = 300000
const HOLD_BUDGET_MS = 180000 // the hold lease; the server releases at the latest here even when no client polls
const IMPACT = 'ブラウザ実行環境だけを再起動します。本体は止まらず、Geminiなどのブラウザ操作は数十秒中断します。'
const refuse = (code, status) => Object.assign(new Error(code), { code, status })
// fallback: the build version the monitor read from /v1/status, shown when the host did not record an image digest.
const version = (digest, origin, fallback = null) => ({ version: digest ?? fallback ?? 'unknown', sourceCommit: null, digest: /^sha256:[a-f0-9]{64}$/.test(digest ?? '') ? digest : null, origin })

export function createBrowserRuntimeUpdate({ monitor, client, hold = null, now = Date.now, pollMs = 5000 }) {
  const plans = new Map(), operations = new Map()
  const finish = (requestId, view) => {
    const entry = operations.get(requestId)
    if (entry?.held && ['completed', 'failed'].includes(view.phase)) { entry.held = false; Promise.resolve(hold?.release()).catch(() => {}) }
    return view
  }
  const view = (requestId, value) => {
    const plan = operations.get(requestId).plan
    const result = { requestId, plan, admission: value.admission, phase: value.phase, execution: value.execution, verification: value.verification,
      error: value.error ? { code: value.error, message: value.error } : null, reference: value.jobId ?? requestId, ...(value.job ? { jobs: [value.job] } : {}) }
    validateUpdateResponse('operation', { operation: result })
    return finish(requestId, result)
  }
  // Self-exit of the 'updating' hold: whoever polls, the server follows the job to its end or the lease budget, then releases.
  const watch = (requestId, entry) => {
    const deadline = now() + HOLD_BUDGET_MS
    const tick = async () => {
      if (!entry.held) return
      if (now() >= deadline) { entry.held = false; await Promise.resolve(hold?.release()).catch(() => {}); return }
      try { view(requestId, await client.operation(requestId)) } catch {}
      if (entry.held) setTimeout(tick, pollMs).unref?.()
    }
    setTimeout(tick, pollMs).unref?.()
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
        compatibility: { compatible: true, reason: null }, impact: { containerRestart: false, description: IMPACT }, capability: { supported: true, reason: null } }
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
      try { const started = view(requestId, await client.restartCompanion({ requestId, ...(idempotencyKey === undefined ? {} : { idempotencyKey }) })); if (entry.held) watch(requestId, entry); return started }
      catch (error) { entry.held = false; await Promise.resolve(hold?.release()).catch(() => {}); operations.delete(requestId); throw error }
    },
    async operation(requestId) { return view(requestId, await client.operation(requestId)) },
  }
}
