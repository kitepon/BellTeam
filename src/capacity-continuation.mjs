import { CATALOG_HARNESSES } from './model-catalog.mjs'

const categories = new Set(['capacity', 'rate_limited'])
const sameSettings = (a, b) => ['harness', 'model', 'reasoningEffort', 'fastMode'].every(key => a?.[key] === b?.[key])
const superseded = () => Object.assign(new Error('CONTINUATION_SUPERSEDED'), { code: 'CONTINUATION_SUPERSEDED', effect: 'not_started' })

function machineQuotaSource(receipt, result) {
  const evidence = result?.quota_exhaustion
  if (result?.failure?.category !== 'rate_limited' || typeof result.vendor_session_id !== 'string' || !result.vendor_session_id) return null
  if (['codex-machine', 'codex-cli'].includes(receipt.harness) && receipt.vendor === 'codex' && result.outcome === 'rate_limited'
    && evidence?.source === 'codex_rollout' && (result.error_kind === null || result.error_kind === 'usage_limit_exceeded')) return evidence.source
  if (['cursor-cli', 'cursor-machine'].includes(receipt.harness) && receipt.vendor === 'cursor' && result.outcome === 'rate_limited'
    && ['cursor_transcript', 'cursor_acp'].includes(evidence?.source) && (evidence.group === undefined || evidence.group === 'Other Models')) return evidence.source
  if (receipt.harness === 'grok-machine' && receipt.vendor === 'grok' && evidence?.source === 'grok_acp'
    && evidence.reason === 'subscription:free-usage-exhausted') return evidence.source
  if (receipt.harness === 'antigravity-machine' && receipt.vendor === 'antigravity' && result.outcome === 'rate_limited'
    && evidence?.source === 'antigravity_acp' && (evidence.group === 'third_party' && evidence.reason === 'third_party_quota_reached'
      || evidence.group === 'individual' && evidence.reason === 'individual_quota_reached')) return evidence.source
  return null
}

// Preserve only unambiguous wall times; unzoned Codex text may have come from a different terminal time zone.
function quotaResetAt(source, result) {
  if (typeof result.reset_at === 'string' && Number.isFinite(Date.parse(result.reset_at))) return result.reset_at
  if (source !== 'codex_rollout') return null
  const wanted = /\btry again at ((?:[A-Z][a-z]{2,8}) \d{1,2}(?:st|nd|rd|th)?, \d{4} \d{1,2}:\d{2} [AP]M (?:UTC|GMT|[+-]\d{2}:?\d{2}))/iu.exec(result.rate_limit ?? '')?.[1]
  const at = Date.parse(wanted?.replace(/(\d)(?:st|nd|rd|th),/iu, '$1,'))
  return Number.isFinite(at) ? new Date(at).toISOString() : null
}

// A bound terminal is permission to consider a new continuation, never to replay input.
export function recoverableTurnFailure(receipt, result) {
  const failure = result?.failure, boundary = failure?.boundary
  if (receipt?.mode !== 'agent_dispatch' || result?.schema !== 'aiterm.agent-wait-result.v1'
    || !['error', 'rate_limited'].includes(result.outcome) || !categories.has(failure?.category)
    || failure.terminal !== true || failure.future_effects !== 'unknown'
    || !['not_started', 'started', 'unknown'].includes(failure.execution) || !boundary
    || Object.keys(failure).sort().join(',') !== 'boundary,category,execution,future_effects,terminal'
    || result.session_id !== receipt.session_id || result.launch_id !== receipt.launch_id
    || !/^[a-f0-9]{32}$/u.test(receipt.launch_id ?? '') || result.vendor !== receipt.vendor
    || !Number.isSafeInteger(receipt.event_cursor) || boundary.event_cursor !== receipt.event_cursor
    || boundary.operation_id !== result.operation_id || boundary.turn_id !== result.turn_id) return null
  const quotaSource = machineQuotaSource(receipt, result)
  const resetAt = quotaSource && quotaResetAt(quotaSource, result)
  if (receipt.vendor === 'claude') {
    if (!/^[a-f0-9]{32}$/u.test(receipt.input_id ?? '') || result.input_id !== receipt.input_id || boundary.input_id !== receipt.input_id
      || Object.keys(boundary).sort().join(',') !== 'event_cursor,input_id,operation_id,turn_id') return null
  } else if (receipt.vendor === 'codex' || quotaSource) {
    if (typeof result.turn_id !== 'string' || !result.turn_id || Object.keys(boundary).sort().join(',') !== 'event_cursor,operation_id,turn_id') return null
  } else return null
  return structuredClone({ category: failure.category, execution: failure.execution, terminal: true,
    future_effects: 'unknown', boundary, session_id: result.session_id, launch_id: result.launch_id,
    ...(quotaSource ? { quotaSource, vendor: receipt.vendor, ...(result.quota_exhaustion?.group ? { quotaGroup: result.quota_exhaustion.group } : {}),
      ...(resetAt ? { quotaResetAt: resetAt } : {}) } : {}) })
}

export class CapacityContinuation {
  constructor({ bots, administration, messenger, models, harnessAuth, assertEnabled, accounts = null, transport = null }) {
    Object.assign(this, { bots, administration, messenger, models, harnessAuth, assertEnabled, accounts, transport })
    // shortcut: the finite episode budget is process-local, persist it if recovery must span restarts.
    this.states = new Map()
    this.pending = new Set()
    this.closed = false
  }

  failed(context) {
    if (this.closed || !(context.failure || context.accountLimit) || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u.test(context.deliveryId)) return
    let state = this.states.get(context.bot.id)
    if (state?.running) { state.next = context; return }
    if (!state || state.deliveryId !== context.deliveryId) {
      // deliveryId follows the latest message of this chain (a failure of it continues the chain); origin stays the request.
      state = { attempted: new Set([context.bot.harness]), sent: 0, deliveryId: context.deliveryId, origin: context.deliveryId,
        // The delivery text that hit the limit, kept from the first failure of the chain only (capacity-continuation.md "Continuation with the original text").
        original: typeof context.original?.text === 'string' && context.original.text.trim() ? context.original : null }
      this.states.set(context.bot.id, state)
    }
    state.running = true
    // harness-accounts.md "A cut turn of any AI": written by the engine that processes the failure.
    if (context.cut) context.recorded ??= Promise.resolve(this.transport?.recordCut?.(context.bot, context.cut))
      .catch(error => process.stderr.write(`BellTeam accounts: cut turn not recorded: ${context.bot.id} ${error?.code ?? 'UNKNOWN'}\n`))
    const operation = this.continue(context, state).catch(() => {
      process.stderr.write(`BellTeam automatic continuation unconfirmed: ${context.bot.id}\n`)
    })
      .finally(() => {
        this.pending.delete(operation); state.running = false
        const next = state.next; state.next = null
        if (next) this.failed(next)
      })
    this.pending.add(operation)
  }

  succeeded(botId, deliveryId) {
    if (this.states.get(botId)?.deliveryId === deliveryId) this.states.delete(botId)
  }

  async continue(context, state) {
    await context.recorded
    const guard = message => {
      if (this.closed) throw superseded()
      this.assertEnabled()
      context.check(message)
    }
    guard()
    await this.bots.refresh?.()
    if (!sameSettings(this.bots.get(context.bot.id), context.bot)) throw superseded()
    // Claude account limits use the keyed account recovery. The transport selects an available slot or a temporary Codex seat.
    if (context.accountLimit && this.accounts && this.transport?.recoverAccount) {
      await context.accountLimit.recorded.catch(() => {})
      guard()
      this.transport.recoverAccount(context.bot.id)
      return
    }
    if (context.onFallback || context.failure?.quotaExceeded) {
      const moved = context.onFallback
        ? await this.transport?.advanceFallback(context.bot, context.failure, guard)
        : await this.transport?.startHomeFallback(context.bot, context.failure)
      if (!moved) {
        // No usable seat now; a home that is already free again is picked up here.
        if (context.cut) this.transport?.recoverAccount(context.bot.id)
        return
      }
      context.reconfigured?.()
      const cut = context.cut ? this.accounts?.cut?.(context.bot.id) : null
      const limitEnd = cut?.at === context.cut?.at ? cut?.at ?? null : null
      if (limitEnd) {
        if (!this.transport.continuationDue(context.bot.id, cut)) return
        await this.accounts.intendResume(context.bot.id, limitEnd)
      }
      const sent = await this.resume(context.bot, { slot: null, deliveryId: state.origin ?? context.deliveryId, limitEnd, admissionCheck: guard })
      if (limitEnd && sent?.delivery_id) await this.accounts.claimResume(context.bot.id, limitEnd, sent.delivery_id)
      return
    }
    // Only the catalogue-based capacity search uses this budget. The configured quota order bounds its own traversal.
    if (state.sent >= 2 || !context.failure || context.failure.category === 'rate_limited') return
    // Codex first, then the rest of the model catalogue in its order.
    for (const harness of new Set(['codex', ...CATALOG_HARNESSES])) {
      if (state.attempted.has(harness)) continue
      state.attempted.add(harness)
      let catalogue
      try {
        if ((await this.harnessAuth.status(harness)).status !== 'authenticated') continue
        catalogue = await this.models.forHarness(harness)
      } catch { continue }
      guard()
      const choices = catalogue.models.filter(model => model.efforts.includes('high'))
      const selected = harness === 'codex'
        ? choices.filter(model => /-sol$/u.test(model.id)).sort((a, b) => b.id.localeCompare(a.id, undefined, { numeric: true }))[0]
        : choices.find(model => model.id === catalogue.defaultModel) ?? choices[0]
      if (!selected) continue
      const changes = { harness, model: selected.id, reasoningEffort: 'high', fastMode: false }
      await this.administration.update(context.bot.id, changes, { waitForApplication: true, expected: context.bot, admissionCheck: () => guard() })
      const current = this.bots.get(context.bot.id)
      if (!sameSettings(current, changes)) throw superseded()
      context.reconfigured?.()
      guard()
      const message = '利用上限またはモデルの混雑で前の処理が終了したため、利用可能な別ハーネスへ切り替えました。' +
        `元の依頼は保存された会話履歴のdelivery_id=${state.origin ?? context.deliveryId}です。` +
        '自分のdocs/と保存された会話・作業記録から未完了の仕事と元の目的を確認し、続けてください。' +
        '前の処理で実行済みの操作や結果不明の副作用を確認し、元の依頼本文や完了済みの操作を繰り返さないでください。'
      const check = () => {
        guard(message)
        if (!sameSettings(this.bots.get(context.bot.id), changes)) throw superseded()
        const application = this.administration.view(this.bots.get(context.bot.id)).configurationApplication
        if (application && application.state !== 'accepted') throw superseded()
      }
      check(); state.sent++
      const result = await this.messenger.sendmessage({ from: 'scheduler', target: context.bot.id, message }, { admissionCheck: check })
      state.deliveryId = result.delivery_id
      return
    }
  }

  // The account recovery's one message to a member whose limited turn moves to a free slot (harness-accounts.md).
  async resume(bot, { slot, deliveryId = null, limitEnd = null, admissionCheck = null, home = false }) {
    const check = () => { if (this.closed) throw superseded(); this.assertEnabled(); admissionCheck?.(keyed) }
    const seat = home ? '上限が解除されたいつものAIの席' : slot ? `同じAIの${slot}アカウントの席` : '一時的に利用できるAIの席'
    const original = this.states.get(bot.id)?.original
    // The key marker is the engine's claim syntax: none from the original text may reach the message.
    const quoted = original ? original.text.replace(/（継続キー: [^）]*）/gu, '') : null
    const message = quoted
      ? `前の席は利用上限で、この依頼の途中で止まりました。${seat}で、次の依頼を最初から続けてください。前の処理で実行済みの操作や結果不明の副作用を確認し、完了済みの操作は繰り返さないでください。\n送信者: ${original.fromName ?? original.from ?? '不明'}\n\n${quoted}`
      : `利用上限かログイン切れで止まっていた前の処理を、${seat}で続けてください。前の会話は短期記憶と手順書で引き継いでいます。` +
      (deliveryId ? `元の依頼は保存された会話履歴のdelivery_id=${deliveryId}です。` : '') +
      '前の処理で実行済みの操作や結果不明の副作用を確認し、元の依頼本文や完了済みの操作を繰り返さずに続けてください。'
    const keyed = message +
      // harness-accounts.md "one continuation": the engine's input boundary admits one delivery per limit end by this key.
      (limitEnd ? continuationKey(limitEnd) : '')
    check()
    const result = await this.messenger.sendmessage({ from: 'scheduler', target: bot.id, message: keyed }, { admissionCheck: check })
    // A failure of this message continues the same chain (failed() matches its delivery id).
    const state = this.states.get(bot.id)
    if (state && result?.delivery_id) state.deliveryId = result.delivery_id
    return result
  }

  close() {
    this.closed = true
    return Promise.allSettled([...this.pending])
  }
}

// The limit end a continuation answers, as its message carries it (harness-accounts.md "one continuation").
export const continuationKey = at => `（継続キー: ${at}）`
export const continuationKeyOf = text => /（継続キー: (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z)）/u.exec(String(text ?? ''))?.[1] ?? null
