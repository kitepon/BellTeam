// Approval Box extension F11 (README section 14): every BellTeam secret request is mirrored to one Approval Box secret card.
// The module holds ids and state only. A secret exists in memory between `secret/take` and `secrets.submit`; it is never stored, logged, noted or returned.
import { createRunner } from '../diagrams/runner.mjs'
import secretMachine from './secret.machine.json' with { type: 'json' }

// The state of a row after an event (secret.machine.json); no row yet is `undefined`. An event the state does not take changes nothing.
export function secretNext(state = 'new', type) {
  const runner = createRunner(secretMachine, { saved: { id: secretMachine.id, version: secretMachine.version, value: state, timers: [] } })
  runner.send({ type })
  return runner.value
}

export const SECRET_ROW_KEEP_MS = 30 * 86_400_000
const cardTitle = item => `秘密の入力：${String(item.label ?? '').trim() || '秘密情報'}`.slice(0, 120)
const REASON = status => (status === 'submitted' ? 'submitted_externally' : 'cancelled_externally')
const unavailable = () => Object.assign(new Error('APPROVALS_UNAVAILABLE'), { code: 'APPROVALS_UNAVAILABLE', status: 503 })

// abx(effect, method, path, options) -> {status, json}; members(effect) -> [{id, name}]; diagOnce(key, type, detail).
export function createSecretMirror({ files, path, now, abx, members, diagOnce }) {
  let state = null // {after, rows: {<requestId>: {decisionId, state: 'open'|'settled', updatedAt}}}
  const aged = row => secretNext(row.state, 'AGED') === 'removed' && now() - Date.parse(row.updatedAt) >= SECRET_ROW_KEEP_MS
  const load = async () => {
    if (state) return state
    const text = await files.read(path), parsed = text ? JSON.parse(text) : null
    const rows = Object.fromEntries(Object.entries(parsed?.rows ?? {}).filter(([, row]) => !aged(row)))
    return (state = { after: Number.isInteger(parsed?.after) ? parsed.after : 0, rows })
  }
  const save = () => files.write(path, `${JSON.stringify({ version: 1, ...state })}\n`)
  // A re-file after 410 / secret_lost keeps the row with a higher attempt, so its Idempotency-Key is new (Approval Box replays a card by key).
  // The row's state is written only from the machine.
  const write = (id, type, row) => {
    const from = state.rows[id]?.state, to = secretNext(from, type)
    if (to !== (from ?? 'new')) state.rows[id] = { ...row, state: to, updatedAt: new Date(now()).toISOString() }
  }
  const refile = id => write(id, 'LOST', { attempt: (state.rows[id]?.attempt ?? 0) + 1 })
  const close = id => write(id, 'CLOSED', state.rows[id])
  const requesterOf = async (item, effect) => {
    const name = item.botId ? (await members(effect)).find(member => member.id === item.botId)?.name : null
    return { requester: name ?? (item.terminalId ? '端末' : 'BellTeam'), ...(item.botId ? { requester_bot_id: item.botId } : {}) }
  }

  // S1, S4, S5: one pass over the parent's view of the requests. Throws only when the parent cannot answer.
  async function scan(effect) {
    const s = await load()
    const sync = await effect('secrets.sync', { after: s.after })
    if (sync.seq < s.after) s.after = sync.seq // the parent restarted: its counter began again
    const pending = new Map(sync.pending.map(item => [item.id, item])), settled = new Map(sync.settled.map(item => [item.id, item.status]))
    let changed = false
    for (const item of pending.values()) { // S1
      if (s.rows[item.id]?.decisionId) continue
      const source = { ...await requesterOf(item, effect), session_label: '秘密の入力' }
      const response = await abx(effect, 'POST', '/v1/decisions', { json: { input_mode: 'secret', title: cardTitle(item), context: String(item.message ?? '').slice(0, 4000), source }, headers: { 'idempotency-key': `abx-secret-${item.id}-${s.rows[item.id]?.attempt ?? 0}` } })
        .catch(error => ({ status: 0, code: error?.code }))
      if ((response.status !== 200 && response.status !== 201) || !response.json?.id) { diagOnce(`secret-create|${response.status}`, 'secret_create_failed', { status: response.status, code: response.code ?? null }); continue } // S6: tried again next scan
      write(item.id, 'FILED', { ...s.rows[item.id], decisionId: response.json.id }); changed = true
    }
    for (const [id, row] of Object.entries(s.rows)) { // S4, S5
      if (row.state !== 'open' || pending.has(id)) continue
      const response = await abx(effect, 'POST', `/v1/decisions/${row.decisionId}/cancel`, { json: { reason: REASON(settled.get(id)) } }).catch(error => ({ status: 0, code: error?.code }))
      if (response.status === 0 || response.status >= 500) { diagOnce(`secret-cancel|${response.status}`, 'secret_cancel_failed', { status: response.status, code: response.code ?? null }); continue }
      close(id); changed = true // 200, or the card is already settled / gone (409, 404, 410): nothing is left to close
    }
    for (const item of sync.settled) s.after = Math.max(s.after, item.seq)
    for (const [id, row] of Object.entries(s.rows)) if (aged(row)) { delete s.rows[id]; changed = true }
    if (changed || sync.settled.length) await save()
  }

  const rowOf = async decisionId => { const s = await load(); const found = Object.entries(s.rows).find(([, row]) => row.decisionId === decisionId); return found ? { id: found[0], row: found[1] } : null }
  const isMirrored = async decisionId => Boolean(await rowOf(decisionId))
  const openDecisionIds = async () => Object.values((await load()).rows).filter(row => row.state === 'open').map(row => row.decisionId)

  // S2, S3: the Owner's act in Approval Box. decision: the raw /v1 decision (it never carries a secret value).
  async function onDecision(effect, decision) {
    const found = await rowOf(decision.id)
    if (!found || found.row.state !== 'open') return
    const { id } = found
    if (decision.status === 'answered' && decision.answer?.secret_submitted) {
      const taken = await abx(effect, 'POST', `/v1/decisions/${decision.id}/secret/take`, { json: {} })
      if (taken.status === 410) { refile(id); await save(); return } // already taken or expired: S1 files a fresh card while the request is pending
      if (taken.status !== 200 || typeof taken.json?.secret !== 'string') throw unavailable() // not taken: the same take is tried again
      let secret = taken.json.secret
      try { await effect('secrets.submit', { id, value: secret }); close(id) } catch (error) {
        if (error?.code === 'APPROVALS_EFFECT_REFUSED') close(id) // closed elsewhere meanwhile
        else { refile(id); diagOnce('secret-lost', 'secret_lost', { code: error?.code ?? null }) } // taken but not delivered: never kept, a fresh card asks the Owner again
      } finally { secret = null }
      await save(); return
    }
    if (decision.status === 'cancelled') {
      await effect('secrets.cancel', { id }).catch(error => { if (error?.code !== 'APPROVALS_EFFECT_REFUSED') throw error })
      close(id); await save()
    }
  }
  return { scan, onDecision, isMirrored, openDecisionIds }
}
