import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { configurationSettings, configurationDigest, configurationBinding,
  configurationReceipt, configurationError, CONFIGURATION_VERSION } from './configuration-request.mjs'

// New requests only. Existing IDs are read through reconcile, never applied again.
export class ConfigurationRequests {
  constructor({ client, intents, lock = null }) {
    this.client = client
    this.lock = lock
    this.intents = intents
    this.pending = new Map()
    this.active = new Set()
    this.latest = new Map()
    this.unboundHandoffs = new Map()
  }

  view(botId) {
    const value = this.latest.get(botId)
    return value ? structuredClone({ binding: value.intent.binding, requested: value.intent.requested, receipt: value.receipt, receipt_persisted: value.persisted === true,
      ...(value.localNotIssued ? { local_not_issued: true } : {}) }) : null
  }

  async apply(botId, sessionId, launchId, settings, id = randomUUID()) {
    const requested = configurationSettings(settings)
    const binding = configurationBinding({ id, session_id: sessionId, launch_id: launchId, digest: configurationDigest(requested) })
    const intent = { schema: 'bellteam.configuration-intent.v1', botId, binding, requested, version: CONFIGURATION_VERSION }
    const latest = { intent, receipt: null, persisted: false }
    this.latest.set(botId, latest)
    let published = false
    try { await this.intents.publish(botId, intent); published = true }
    catch { this.auditWarning(botId, id) }
    const { session_id, ...request } = binding
    let result, refusal = null
    // configuration-lock.md: BellTeam's own call carries the launcher key, so a locked seat still takes the Owner's change.
    const lockKey = await this.lock?.key(botId).catch(() => null)
    try {
      result = await this.client.call('agent_configure', { action: 'apply', session_id, request, ...(lockKey ? { configuration_lock_key: lockKey } : {}),
        ...Object.fromEntries(Object.entries(requested).filter(([, value]) => value !== null)) })
    } catch (error) {
      // Aiterm returned its error after recording the terminal result; read that record by the same ID, never apply again.
      if (error?.aitermResponseReturned !== true) throw error
      refusal = error
      result = await this.client.call('agent_configure', { action: 'reconcile', session_id, request }).catch(() => { throw refusal })
    }
    let receipt
    try { receipt = configurationReceipt(result?.structuredContent, binding) }
    catch { this.auditWarning(botId, id); if (refusal) throw refusal; return null }
    latest.receipt = receipt
    try { if (published) latest.persisted = Boolean(await this.intents.saveTerminal(botId, receipt, 'apply')) }
    catch { this.auditWarning(botId, id) }
    if (receipt.request_state === 'terminal' && receipt.outcome === 'not_applied') {
      const error = configurationError('CONFIGURATION_NOT_APPLIED', receipt.later_effect === 'excluded' ? 'not_started' : 'possible')
      // Aiterm's reply is "aiterm: <CODE> vendor=… session=…" then its own explanation for people.
      const reason = String(refusal?.publicMessage ?? refusal?.message ?? '').split('\n').slice(1).join('\n').trim()
      if (reason) error.reason = reason
      if (refusal?.configureRefusal) error.refusal = refusal.configureRefusal
      // The race between observe and configure: the seat went dormant in between (configuration-requests.md "Hibernated seat").
      if (refusal?.aitermErrorCode === 'AGENT_RESUME_REQUIRED' || /^(?:aiterm: )?AGENT_RESUME_REQUIRED:/u.test(String(refusal?.message ?? ''))) error.aitermErrorCode = 'AGENT_RESUME_REQUIRED'
      throw error
    }
    if (refusal) throw refusal
    return receipt
  }

  auditWarning(botId, requestId) {
    try { process.stderr.write(JSON.stringify({ code: 'CONFIGURATION_AUDIT_UNAVAILABLE', botId, requestId }) + '\n') } catch {}
  }

  async prepareHandoff(botId, launch, settings, id = randomUUID()) {
    if (this.active.has(botId)) throw configurationError('CONFIGURATION_REQUEST_PENDING')
    const requested = configurationSettings(settings)
    const binding = configurationBinding({ id, ...launch, digest: configurationDigest(requested) })
    const original = { schema: 'bellteam.configuration-intent.v1', botId, binding, requested, version: CONFIGURATION_VERSION }
    this.active.add(botId)
    try {
      this.pending.set(botId, original); this.latest.set(botId, { intent: original, receipt: null })
      try { await this.intents.publish(botId, original) } catch { this.auditWarning(botId, binding.id) }
      this.unboundHandoffs.set(botId, original)
      return original
    } finally { this.active.delete(botId) }
  }

  claimHandoff(botId, binding) {
    if (!isDeepStrictEqual(this.unboundHandoffs.get(botId)?.binding, binding)) throw configurationError('CONFIGURATION_REQUEST_PENDING')
    this.unboundHandoffs.delete(botId)
  }

  async finishNotIssued(botId, binding) {
    try { await this.intents.saveNotIssued(botId, binding) } catch { this.auditWarning(botId, binding.id) }
    if (this.unboundHandoffs.get(botId)?.binding.id === binding.id) this.unboundHandoffs.delete(botId)
    if (this.pending.get(botId)?.binding.id === binding.id) this.pending.delete(botId)
    const value = this.latest.get(botId)
    if (value?.intent.binding.id === binding.id) value.localNotIssued = true
  }

  async record(botId, receipt, origin) {
    const latest = this.latest.get(botId)
    const same = latest?.intent.binding.id === receipt.binding.id
    const directApply = origin === 'apply' && receipt.request_state === 'terminal' && receipt.outcome === 'applied' ? receipt
      : same ? latest.directApply : null
    if (same) { latest.receipt = receipt; latest.persisted = false; latest.directApply = directApply }
    const equivalent = directApply && isDeepStrictEqual({ ...directApply, observed_at: null }, { ...receipt, observed_at: null })
    const saved = await this.intents.saveTerminal(botId, equivalent ? directApply : receipt, equivalent ? 'apply' : origin)
    const original = await this.intents.read(botId, receipt.binding.id)
    if (this.pending.has(botId) && this.pending.get(botId).binding.id !== receipt.binding.id) return
    this.latest.set(botId, { intent: original, receipt, persisted: Boolean(saved), directApply })
    if (receipt.request_state === 'terminal' && (saved?.origin === 'apply' && receipt.outcome === 'applied' || receipt.later_effect === 'excluded')) this.pending.delete(botId)
    else this.pending.set(botId, original)
  }

  async recordHandoff(botId, snapshot) {
    let saved = snapshot
    try { saved = await this.intents.saveHandoffTerminal(botId, snapshot) } catch { this.auditWarning(botId, snapshot.operation.id) }
    if (this.pending.get(botId)?.binding.id === saved.operation.id) this.pending.delete(botId)
    return saved
  }

  async reconcile(botId, id) {
    const original = await this.intents.read(botId, id)
    if (await this.intents.notIssued(botId, original.binding)) throw Object.assign(configurationError('CONFIGURATION_REQUEST_NOT_ISSUED'), { status: 409 })
    const { session_id, ...request } = original.binding
    const result = await this.client.call('agent_configure', { action: 'reconcile', session_id, request })
    const receipt = configurationReceipt(result?.structuredContent, original.binding)
    await this.record(botId, receipt, 'reconcile')
    return receipt
  }
}
