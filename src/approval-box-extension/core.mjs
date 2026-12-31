// Approval Box extension: the child core (README F1-F7). Roots are the contract's calls; `refresh` is the engine tick, because effects exist only
// inside a root call. The extension copies no decision: ids and state go to links.json, everything else is read from Approval Box on demand.
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as setTimeoutAsync } from 'node:timers/promises'
import { createApprovalBoxClient } from './client.mjs'
import { toViewDecision, summarize, attachmentView } from './origin-view.mjs'
import { entitlementFrom, cacheMillis } from './entitlement.mjs'
import { nextConnect } from './connect-state.mjs'
import { createSecretMirror } from './secret-mirror.mjs'
import { answeredAttachTarget, attachTarget, filedLabel, phaseClose, planLink, targetChart } from './link-plan.mjs'
import { describeAction, keysOf, judgeReceipt, UNKNOWN_REISSUE_MS } from './operations.mjs'
import { WITHDRAW_REASON, holds, isOwnerLane, cardsToTell, adderOf, tellMessage, keyOf, TELL_PER_SCAN, cardsToWithdraw, withdrawKey, withdrawMessage } from './owner-lane.mjs'
import { planRelay, relayAccepted, RELAY_MAX_AGE_MS, RELAY_ROW_KEEP_MS, RELAY_FEATURE_START } from './answer-relay.mjs'
import { approvalsError } from '../approval-box-extension-protocol.mjs'

export const STATE_DIR = '/srv/bellteam/state/approval-box-extension'
const fail = (code, status) => approvalsError(code, status)
const ROW_KEEP_MS = 30 * 86_400_000, RING = 200, PER_TICK = 5, CATCH_UP_MS = 5 * 60_000, ROSTER_MS = 60_000, OWNER_SCAN_MS = 60_000, READ_AHEAD = 3
const fileOps = {
  read: async path => readFile(path, 'utf8').catch(error => (error.code === 'ENOENT' ? null : Promise.reject(error))),
  write: async (path, text) => { await mkdir(join(path, '..'), { recursive: true, mode: 0o700 }); const temp = `${path}.${process.pid}.${randomUUID()}.tmp`; await writeFile(temp, text, { mode: 0o600 }); await rename(temp, path) },
}
const sleep = (ms, signal) => setTimeoutAsync(ms, undefined, { signal }).catch(() => {}) // an abort only ends the wait early
const JST = 9 * 3_600_000
const sameJstDay = (iso, now) => typeof iso === 'string' && Math.floor((Date.parse(iso) + JST) / 86_400_000) === Math.floor((now + JST) / 86_400_000)

export function createApprovalBoxExtensionCore({ client = createApprovalBoxClient(), now = Date.now, stateDir = STATE_DIR, files = fileOps, streamBackoffMs = 1000, effectTimeoutMs = 60_000, sendTimeoutMs = 20_000, scanBudgetMs = 20_000, tickBudgetMs = 15_000, rosterTimeoutMs = 5_000 } = {}) {
  let session, unsaved = false, rows = null, pairing = null, connectState = 'not_connected', entitlement = null, entitlementAt = 0, roster = null, rosterAt = 0
  let lastOwnerScan = -Infinity
  let seq = 0, ring = [], dirty = new Set(), caughtUp = false, lastCatchUp = 0, epoch = 1, fullDone = 0, stream = null, sessionInvalid = false, lastEventId = null
  const released = new AbortController() // the child is leaving: no stream or pairing poll may keep it alive
  const rowsPath = join(stateDir, 'links.json'), bookPath = join(stateDir, 'answers.json'), opsPath = join(stateDir, 'ops.json')
  let book = null
  const recoveryOnly = new Set(), liveRelayQueue = new Set()
  let liveRelayEffect = null, liveRelayDrain = Promise.resolve(), relayChain = Promise.resolve()
  const withRelayLock = fn => { const run = relayChain.then(fn, fn); relayChain = run.catch(() => {}); return run }
  const prioritizeDirty = ids => { const front = ids.filter(Boolean); if (front.length) dirty = new Set([...front, ...dirty]) }
  let secretMirror = null // F11, built after abx / members exist
  // diag.json: the last 100 notable engine facts (ids, codes, times; no text), because the child's stderr does not reach the Body log (2026-12-12: 14 min of silence left no trace).
  const diagPath = join(stateDir, 'diag.json'), diagSeen = new Map()
  let diagRows = [], diagWrittenAt = -Infinity, diagDirty = false, lastEntitled = null
  const diag = (type, detail = {}) => { diagRows.push({ at: new Date(now()).toISOString(), type, ...detail }); if (diagRows.length > 100) diagRows.shift(); diagDirty = true }
  const diagOnce = (key, type, detail) => { if (now() - (diagSeen.get(key) ?? -Infinity) < 5 * 60_000) return; diagSeen.set(key, now()); diag(type, detail) } // a failing id says so once per 5 min
  const flushDiag = async () => { if (!diagDirty || now() - diagWrittenAt < 10_000) return; diagWrittenAt = now(); diagDirty = false; await files.write(diagPath, `${JSON.stringify({ version: 1, rows: diagRows })}\n`).catch(() => {}) }

  const loadRows = async () => {
    if (rows) return rows
    const text = await files.read(rowsPath)
    const parsed = text ? JSON.parse(text) : null
    rows = (parsed?.rows ?? []).filter(row => !(row.state === 'answered' || row.state === 'closed') || now() - Date.parse(row.updatedAt) < ROW_KEEP_MS || (row.state === 'answered' && row.attached))
    return rows
  }
  const saveRows = () => files.write(rowsPath, `${JSON.stringify({ version: 1, rows })}\n`)
  // F8 ledger: since = the first time this file was written, so a first install never replays old answers (README section 13, A2).
  const loadBook = () => (bookLoading ??= readBook()).then(() => book) // the promise memoizes the first read only; relay replaces `book`
  const readBook = async () => {
    const text = await files.read(bookPath)
    const parsed = text ? JSON.parse(text) : null
    // Ledgers of version 1 were created at the first entitled tick, which on a closed gate (Owner account read expired, 11/27) was hours after install and hid the answers made meanwhile: one-time move back to the release date.
    const migrate = parsed && parsed.version !== 2
    book = { since: migrate ? RELAY_FEATURE_START : parsed?.since ?? new Date(now()).toISOString(), rows: (parsed?.rows ?? []).filter(row => now() - Date.parse(row.at) < RELAY_ROW_KEEP_MS) }
    if (!parsed || migrate) await saveBook()
    return book
  }
  let bookLoading = null
  const saveBook = () => files.write(bookPath, `${JSON.stringify({ ...book, version: 2 })}\n`)
  // F8 (README section 13, A4): claim at Approval Box, one send, report. The server holds who delivers, so one answer wakes a seat once.
  const bookRow = async (id, fields) => {
    const current = await loadBook()
    book = { ...current, rows: [...current.rows.filter(row => row.decisionId !== id), { decisionId: id, ...fields, at: new Date(now()).toISOString() }] }
    await saveBook()
  }
  const carry = (effect, id, state) => abx(effect, 'POST', `/v1/decisions/${id}/carry`, { json: { state } })
  // A4c: a row keeps its report word until the server answers it; a failure never stops the caller. false = not reached.
  const report = async (effect, id) => {
    const row = book.rows.find(item => item.decisionId === id)
    if (!row?.report) return true
    try {
      const { status } = await carry(effect, id, row.report)
      if (![200, 403, 404, 409].includes(status)) return true
      delete row.report
      await saveBook()
      return true
    } catch (error) { diagOnce(`report|${id}`, 'report_failed', { id, code: error?.code ?? null }); return false }
  }
  const flushReports = async effect => {
    for (const row of (await loadBook()).rows.filter(item => item.report)) if (!await report(effect, row.decisionId)) break // unreachable: the next tick tries again
  }
  const relay = (effect, d) => withRelayLock(async () => {
    const plan = planRelay(d, await loadBook(), now())
    if (!plan) return
    const answeredAt = Date.parse(d.answer?.answeredAt), lagMs = Number.isFinite(answeredAt) ? Math.max(0, now() - answeredAt) : null
    const claim = await carry(effect, d.id, 'claim'), reason = claim.json?.error?.reason ?? null
    diagOnce(`claim|${d.id}|${claim.status}`, 'claim', { id: d.id, status: claim.status, reason, ...(lagMs === null ? {} : { lagMs }) })
    if (claim.status === 404) return bookRow(d.id, { delivery: 'gone' })
    if (claim.status === 409 && reason === 'not_available') return bookRow(d.id, { delivery: 'yielded' })
    if (claim.status !== 200 && claim.status !== 403) throw fail('APPROVALS_UNAVAILABLE', 503) // includes 409 "claimed": asked again next tick
    const claimed = claim.status === 200
    if (claimed) await bookRow(d.id, { delivery: 'claimed', claim: 200 }) // before the send
    const sent = await effect('seat.message', { target: plan.target, message: claimed ? plan.message : plan.legacyMessage }, sendTimeoutMs)
      .catch(error => { if (!claimed) throw error; return null })
    const taken = Boolean(sent) && relayAccepted(sent.delivery)
    if (!claimed && !taken && sent.delivery !== 'refused') throw fail('APPROVALS_EFFECT_FAILED', 503)
    const delivery = taken || !claimed ? sent.delivery : 'failed' // A4b: one send per claim; on 'failed' the connector delivers
    await bookRow(d.id, { delivery, deliveryId: sent?.deliveryId ?? null, claim: claim.status, ...claimed ? { report: taken ? 'delivered' : 'failed' } : {} })
    process.stderr.write(`approval-box-extension relay ${d.id} claim ${claim.status} ${delivery}\n`)
    await report(effect, d.id)
  })

  // ---- connection (F7): the session lives in the usage secret store (R7); this process keeps it in memory only
  const loadSession = async effect => {
    if (session !== undefined) return
    const found = await effect('session.get', {})
    try { session = found ? JSON.parse(found.value) : null } catch { session = null }
    if (session && !session.token) session = null
  }
  const adoptPairing = async effect => {
    if (!pairing?.claimed) return
    const claimed = pairing.claimed
    pairing = null
    session = { token: claimed.session, expiresAt: claimed.expires_at ?? null }
    connectState = 'connected'; entitlement = null; entitlementAt = 0; sessionInvalid = false; oweFull()
    unsaved = true; await saveSession(effect) // a failed put never loses the one-time session: it stays in memory and is saved again on every later root
  }
  // shortcut: one extra effect per root while the store refuses, not a backoff; upgrade if the store gets slow (a198)
  const saveSession = async effect => {
    if (!unsaved || !session) return
    try { await effect('session.put', { value: JSON.stringify(session) }); unsaved = false } catch { /* keep unsaved, retry next root */ }
  }
  const dropSession = async effect => {
    stopStream()
    const had = session
    session = null; unsaved = false; entitlement = null; sessionInvalid = false; oweFull()
    connectState = nextConnect(had ? 'connected' : connectState, { type: 'unauthorized' }).state
    await effect('session.erase', {}).catch(() => {})
  }
  const ready = async effect => { await loadSession(effect); await adoptPairing(effect); await saveSession(effect); if (sessionInvalid) await dropSession(effect) }

  const abx = async (effect, method, path, options) => {
    if (!session) throw fail('APPROVALS_NOT_CONNECTED', 409)
    const response = await client.call(session.token, method, path, options)
    if (response.status === 401) { await dropSession(effect); throw fail('APPROVALS_NOT_CONNECTED', 409) }
    return response
  }
  const mapped = response => {
    const { status } = response
    if (status === 402) return fail('APPROVALS_SUBSCRIPTION_EXPIRED', 402)
    if (status === 404) return fail('APPROVALS_NOT_FOUND', 404)
    if (status === 429) return fail('APPROVALS_RATE_LIMITED', 429)
    if (status === 413) return fail('APPROVALS_TOO_LARGE', 413)
    if (status === 415) return fail('APPROVALS_UNSUPPORTED_TYPE', 415)
    if (status === 400) return Object.assign(fail('APPROVALS_VALIDATION_FAILED', 400), { detail: response.json?.error?.message })
    return fail('APPROVALS_UNAVAILABLE', 503)
  }

  // ---- entitlement (F6, R4): positive 5 min, negative 1 min; unknown keeps the last result
  const readEntitlement = async effect => {
    if (!session) return entitlementFrom(null, { now: now(), credential: false })
    if (entitlement && now() - entitlementAt < cacheMillis(entitlement)) return entitlement
    let next
    try {
      const response = await abx(effect, 'GET', '/v1/me')
      next = entitlementFrom(response.status === 200 ? response.json : null, { now: now(), reachable: response.status === 200, previous: entitlement })
    } catch (error) {
      if (error.code === 'APPROVALS_NOT_CONNECTED') return entitlementFrom(null, { now: now(), credential: false })
      next = entitlementFrom(null, { now: now(), reachable: false, previous: entitlement })
    }
    entitlement = next; entitlementAt = now()
    return next
  }
  const gate = async effect => {
    await ready(effect)
    if (!session) throw fail('APPROVALS_NOT_CONNECTED', 409)
    const result = await readEntitlement(effect)
    if (!session) throw fail('APPROVALS_NOT_CONNECTED', 409)
    if (!result.entitled) throw fail('APPROVALS_NOT_ENTITLED', 403)
  }

  const withLimit = (promise, ms) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(fail('APPROVALS_EFFECT_FAILED', 503)), ms)
    timer.unref?.()
    promise.then(resolve, reject).finally(() => clearTimeout(timer))
  })
  const members = async effect => {
    if (!roster || now() - rosterAt > ROSTER_MS) {
      const limit = Math.min(effectTimeoutMs, roster ? rosterTimeoutMs : Math.max(rosterTimeoutMs * 2, 10_000))
      try {
        roster = await withLimit(effect('members.list', {}, limit), limit)
        rosterAt = now()
      } catch (error) {
        diagOnce('members', 'members_failed', { code: error?.code ?? null })
        if (!roster) return []
        rosterAt = now() - ROSTER_MS + Math.min(10_000, ROSTER_MS)
      }
    }
    return roster
  }

  // ---- link view of one decision: read from the link record and the Lattice facade at call time, never stored
  const linkView = async (row, effect, memo) => {
    if (!row) return null
    try {
      memo.charts ??= await effect('lattice.charts', {})
      const chart = memo[row.projectId] ??= await effect('lattice.chart', { projectId: row.projectId })
      const id = `${row.plan}/${row.taskId}`, card = chart.cards.find(item => item.id === id)
      if (!card) return null
      const side = (from, to) => chart.edges.filter(edge => edge[from] === id).map(edge => chart.cards.find(item => item.id === edge[to])).filter(Boolean)
        .map(item => ({ title: item.title, state: item.state, cardId: item.id }))
      const meta = memo.charts.find(item => item.projectId === row.projectId)
      return { state: row.state, attached: row.attached, chart: { name: meta?.name ?? 'ほかの工程表', projectId: row.projectId },
        task: { title: card.title, state: card.state, lane: card.lane, cardId: id }, previous: side('to', 'from'), next: side('from', 'to') }
    } catch { return null }
  }
  const view = async (decision, effect, memo = {}) => {
    const list = await loadRows()
    const sent = (await loadBook()).rows.find(row => row.decisionId === decision.id)
    return toViewDecision(decision, { roster: await members(effect), link: await linkView(list.find(row => row.decisionId === decision.id), effect, memo), relayed: relayAccepted(sent?.delivery) })
  }
  const read = async (effect, id) => {
    const response = await abx(effect, 'GET', `/v1/decisions/${id}`)
    if (response.status !== 200) throw mapped(response)
    return response.json
  }
  // One decision for the engine, read from /v1; an id /v1 does not know is null (the engine then treats it as gone).
  const readEngine = (effect, id) => read(effect, id).catch(error => { if (error.code === 'APPROVALS_NOT_FOUND') return null; throw error })
  const relayFast = async (effect, id, decisionMemo = null, relayedThisTick = null, relayFailures = null) => {
    if (recoveryOnly.has(id) || relayedThisTick?.has(id)) return
    const currentBook = await loadBook()
    if (currentBook.rows.some(row => row.decisionId === id && row.delivery !== 'claimed')) return
    const decision = decisionMemo?.has(id) ? decisionMemo.get(id) : await readEngine(effect, id)
    if (decisionMemo && !decisionMemo.has(id)) decisionMemo.set(id, decision)
    if (!decision || decision.input_mode === 'secret' || decision.status !== 'answered') return
    relayedThisTick?.add(id)
    const d = toViewDecision(decision, { roster: await members(effect) })
    try { await relay(effect, d) } catch (error) {
      relayFailures?.set(id, error)
      process.stderr.write(`approval-box-extension relay ${id} ${error?.code ?? 'FAILED'}\n`)
    }
  }
  const wakeLiveRelay = id => {
    if (!id) return
    liveRelayQueue.add(id)
    if (!liveRelayEffect) return
    liveRelayDrain = liveRelayDrain.then(async () => {
      while (liveRelayEffect && liveRelayQueue.size) {
        const [nextId] = liveRelayQueue
        liveRelayQueue.delete(nextId)
        const activeEffect = liveRelayEffect
        if (!activeEffect) { liveRelayQueue.add(nextId); break }
        await relayFast(activeEffect, nextId).catch(error => {
          process.stderr.write(`approval-box-extension relay ${nextId} ${error?.code ?? 'FAILED'}\n`)
        })
      }
    })
  }

  secretMirror = createSecretMirror({ files, path: join(stateDir, 'secret-mirror.json'), now, abx, members, diagOnce })
  const summaryOf = async effect => {
    const decisions = []
    for (const status of ['pending,held', 'answered']) {
      let cursor = null
      for (let page = 0; page < (status === 'answered' ? 1 : 5); page++) {
        const response = await abx(effect, 'GET', `/v1/decisions?status=${status}&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`)
        if (response.status !== 200) throw mapped(response)
        decisions.push(...response.json.items)
        if (!(cursor = response.json.next_cursor)) break
      }
    }
    return summarize(decisions, { roster: await members(effect), today: iso => sameJstDay(iso, now()) })
  }

  // ---- Approval Box events held by the child (SSE), buffered with a sequence number
  // A full catch-up (every answered page) is owed until one completes for the current epoch (README "Catch-up depth").
  const oweFull = () => { epoch++; caughtUp = false }
  const stopStream = () => { stream?.abort(); stream = null }
  const ensureStream = () => {
    if (stream || !session || released.signal.aborted) return
    const controller = new AbortController(), token = session.token
    stream = controller
    void (async () => {
      let backoff = streamBackoffMs
      while (!controller.signal.aborted) {
        diag('stream_open', { lastEventId })
        try {
          for await (const item of client.events({ token, lastEventId, signal: controller.signal })) {
            backoff = streamBackoffMs
            if (item.id) lastEventId = item.id
            if (!/^decision\.(created|updated|deleted)$/u.test(item.event)) continue
            const data = JSON.parse(item.data)
            ring.push({ seq: ++seq, type: item.event, id: data.decision_id, version: data.version ?? 0 })
            if (ring.length > RING) ring.shift()
            if (item.event !== 'decision.deleted') wakeLiveRelay(data.decision_id)
          }
          diag('stream_end', {})
        } catch (error) { diag('stream_error', { code: error?.code ?? null, status: error?.status ?? null }); if (error?.status === 401) { sessionInvalid = true; stream = null; return } }
        if (controller.signal.aborted) return
        oweFull() // a gap: read the whole list once more
        await sleep(backoff, controller.signal); backoff = Math.min(backoff * 2, 30_000)
      }
    })()
  }

  const warned = new Map()
  const warnRefresh = error => { const code = error?.code ?? 'FAILED'; if (code === 'APPROVALS_NOT_CONNECTED' || now() - (warned.get(code) ?? -Infinity) < 5 * 60_000) return; warned.set(code, now()); process.stderr.write(`approval-box-extension refresh ${code}\n`) } // once per code per 5 min; not connected is a normal state

  // ---- link engine: one decision at a time, idempotent; a failed step keeps the id for the next tick
  // L20 (README "L20 recovery"): ops.json keeps, per decision, the batch of the version being applied: one opaque operationId per action and the invocations issued for it (ids and descriptors only, no text).
  // It is written before the first send, so a restart observes the receipt of an issued step instead of writing again. links.json is published only after every step is proven, then the batch goes.
  let ops = null
  const loadOps = async () => (ops ??= JSON.parse((await files.read(opsPath)) ?? '{"batches":{}}').batches ?? {})
  const saveOps = () => files.write(opsPath, `${JSON.stringify({ version: 1, batches: ops })}\n`)
  const dropStep = async (batch, step) => { batch.steps = batch.steps.filter(item => item !== step); await saveOps() }
  // -> true when the receipt proves the step; false when the evidence is still missing. A refusal or collision proves nothing was written under this key: drop the step so the next tick starts it afresh.
  const observe = async (effect, batch, step) => {
    const answer = await effect('lattice.ownerTaskReceipt', { projectId: step.at.projectId, operationId: step.operationId })
    const verdict = judgeReceipt({ at: step.at, projectId: step.at.projectId, operationId: step.operationId, invocations: step.invocations }, answer)
    if (verdict === 'done') { step.done = true; await saveOps(); return true }
    if (verdict !== 'unknown') { await dropStep(batch, step); process.stderr.write(`approval-box-extension link step ${verdict}\n`); throw fail('APPROVALS_EFFECT_REFUSED', 409) }
    return false
  }
  const issue = async (effect, batch, step, action) => {
    const invocationId = randomUUID()
    step.invocations.push(invocationId); step.issuedAt = now()
    await saveOps() // before the send: a crash after this line observes, never writes blind
    try { await effect('lattice.ownerTask', { projectId: action.projectId, args: action.args, input: action.input ?? null, operationId: step.operationId, invocationId }) } catch (error) {
      if (error?.code === 'APPROVALS_NOT_DISPATCHED') { step.invocations.pop(); delete step.issuedAt; await saveOps() } // the parent proved zero sends: the same operation may go again
      else if (error?.code === 'APPROVALS_EFFECT_REFUSED') await dropStep(batch, step)
      throw error
    }
    if (!(await observe(effect, batch, step))) throw fail('APPROVALS_EFFECT_FAILED', 503) // sent, no proof yet: later ticks observe
  }
  // An issued step is observed, never written again, until the proof comes; after UNKNOWN_REISSUE_MS without any it is issued again under the same operationId (a replay answers with the receipt).
  const settle = async (effect, batch, step, action) => {
    if (await observe(effect, batch, step)) return
    if (action && now() - step.issuedAt >= UNKNOWN_REISSUE_MS) return issue(effect, batch, step, action)
    throw fail('APPROVALS_EFFECT_FAILED', 503)
  }
  const execute = async (effect, d, plan) => {
    const all = await loadOps()
    let batch = all[d.id]
    if (batch && batch.version !== d.version) { // an older version's steps are resolved first; the newer version never inherits them
      for (const step of batch.steps.filter(item => !item.done && item.invocations.length)) await settle(effect, batch, step, null)
      batch = null
    }
    batch = all[d.id] = batch ?? { version: d.version, steps: [] }
    const keys = keysOf(d.id, d.version, plan.actions)
    for (const [i, action] of plan.actions.entries()) {
      if (action.op === 'link') { // idempotent and no chart write: nothing to recover
        if ((await effect('lattice.ownerLinkState', { projectId: action.projectId, plan: action.plan, taskId: action.taskId })).state !== 'linked') await effect('lattice.link', { projectId: action.projectId, plan: action.plan, taskId: action.taskId })
        continue
      }
      if (action.op === 'unlink') { // idempotent, only Lattice's linked mark: nothing to recover (README R8)
        await effect('lattice.unlink', { projectId: action.projectId, plan: action.plan, taskId: action.taskId })
        continue
      }
      let step = batch.steps.find(item => item.key === keys[i])
      if (step?.done) continue
      if (!step) { step = { key: keys[i], operationId: randomUUID(), at: describeAction(action), invocations: [] }; batch.steps.push(step); await saveOps() }
      if (step.invocations.length) await settle(effect, batch, step, action)
      else await issue(effect, batch, step, action)
    }
  }
  const process_ = async (effect, id, memo, decisionMemo = null, relayedThisTick = null, relayFailures = null) => {
    const decision = decisionMemo?.has(id) ? decisionMemo.get(id) : await readEngine(effect, id)
    if (!decision) return
    if (decision.input_mode === 'secret') return secretMirror.onDecision(effect, decision) // F11: a secret card is never linked to a task, never relayed (no answer text), never viewed
    const d = toViewDecision(decision, { roster: await members(effect) })
    // The answer goes first and independently: a Lattice step that fails every tick (chart busy, task refused) must never keep the seat from its answer. Each failure keeps the id for the next tick.
    let relayFailure = relayFailures?.get(id) ?? null
    if (!relayedThisTick?.has(id)) {
      try { if (!recoveryOnly.has(id)) await relay(effect, d) } catch (error) { relayFailure = error; process.stderr.write(`approval-box-extension relay ${id} ${error?.code ?? 'FAILED'}\n`) }
    }
    await link_(effect, id, d, memo)
    if (relayFailure) throw relayFailure
  }
  // Reuse a failed projection within this tick so the filing scan cannot race ahead of a pending attachment.
  let readTimes = [] // ms of each chart read started since the last owner scan, for diag
  const readChart = (effect, projectId, memo) => {
    if (!memo.has(projectId)) { const began = now(); memo.set(projectId, effect('lattice.chart', { projectId }).finally(() => readTimes.push(now() - began))) }
    return memo.get(projectId)
  }
  const link_ = async (effect, id, d, memo) => {
    const list = await loadRows(), row = list.find(item => item.decisionId === id) ?? null
    let projectId = row?.projectId
    if (!projectId) {
      if (d.status === 'answered') {
        const target = answeredAttachTarget(filedLabel(d.origin), d.answer?.optionId, d.answer?.text, !recoveryOnly.has(id))
        if (!target || !(await effect('lattice.charts', {})).some(chart => chart.projectId === target.projectId)) return
        projectId = target.projectId
      } else {
        if (d.status !== 'pending' && d.status !== 'held') return
        projectId = targetChart(d, await effect('lattice.charts', {}))
        if (!projectId) return
      }
    }
    const chart = { projectId, ...await readChart(effect, projectId, memo) }
    const plan = planLink({ d, row, rows: list, chart, fresh: !recoveryOnly.has(id) })
    if (!plan.actions.length && !plan.row) {
      if (!row && attachTarget(d.origin.sessionLabel)) diagOnce(`skip|${id}`, 'link_skip', { id, status: d.status }) // a named card the read did not attach would otherwise leave no trace
      return
    }
    try { await execute(effect, d, plan) } catch (error) { if (error?.code === 'APPROVALS_EFFECT_REFUSED') { process.stderr.write(`approval-box-extension link ${id} refused\n`); return } throw error }
    memo.delete(projectId) // the chart changed
    let closeFailure = null
    if (plan.row) {
      let next = { ...plan.row, updatedAt: new Date(now()).toISOString() }
      const close = phaseClose(next)
      if (close) { // L12: outside the L20 batch; a CLI exit != 0 or a refused call is final (already closed / not ready), no answer from Lattice is retried next tick
        try {
          const out = await effect('lattice.ownerTask', { projectId: next.projectId, args: close, input: null })
          if (out?.exitCode !== 0) process.stderr.write(`approval-box-extension phase close ${id} exit ${out?.exitCode}\n`)
          next = { ...next, phaseClosed: true }
        } catch (error) {
          if (error?.code === 'APPROVALS_EFFECT_REFUSED') next = { ...next, phaseClosed: true }
          else closeFailure = error
        }
      }
      rows = [...list.filter(item => item.decisionId !== id), next]
      await saveRows()
    }
    if ((await loadOps())[id]) { delete ops[id]; await saveOps() }
    if (closeFailure) throw closeFailure
  }

  const catchUp = async effect => {
    const started = epoch, full = fullDone < started
    let pages = 0, complete = false
    const list = await loadRows()
    for (const status of ['pending,held']) {
      let cursor = null
      for (let page = 0; page < 5; page++) {
        const response = await abx(effect, 'GET', `/v1/decisions?status=${status}&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`)
        if (response.status !== 200) throw mapped(response)
        response.json.items.forEach(item => dirty.add(item.id))
        if (!(cursor = response.json.next_cursor)) break
      }
    }
    const { since } = await loadBook()
    const linkedIds = new Set(list.map(row => row.decisionId)), relayIds = []
    let cursor = null
    do {
      // F8 relays answers inside the relay window. L8 recovers older links on a full catch-up, while the Approval Box still lists the answer.
      const path = `/v1/decisions?status=answered&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`
      const answered = await abx(effect, 'GET', path).catch(error => { if (error?.code === 'APPROVALS_NOT_CONNECTED') throw error; return { status: 0 } })
      if (answered.status !== 200) break
      pages++
      for (const item of answered.json.items) {
        const at = Date.parse(item.answer?.answered_at), label = [item.source?.work_label || item.source?.session_label, item.answer?.option_id, item.answer?.text]
        if (at >= Date.parse(since) && now() - at <= RELAY_MAX_AGE_MS && !book.rows.some(row => row.decisionId === item.id && row.delivery !== 'claimed')) {
          recoveryOnly.delete(item.id)
          dirty.add(item.id)
          relayIds.push(item.id)
        } else if (!linkedIds.has(item.id) && !dirty.has(item.id)) {
          // K-ASRN6V 2026-12-19: an answer made while this module ran (relay window) whose link never landed (relay already booked, chart read stale or failed, restart) is a missed live answer, not history: it closes the task.
          const missed = at >= Date.parse(since) && now() - at < RELAY_MAX_AGE_MS && answeredAttachTarget(...label, true)
          if (missed || answeredAttachTarget(...label)) {
            if (missed) recoveryOnly.delete(item.id); else recoveryOnly.add(item.id)
            dirty.add(item.id)
          }
        }
      }
      cursor = answered.json.next_cursor
      if (!cursor) complete = true
      // The list is newest updated_at first and answered_at <= updated_at: past the window nothing recent follows. NaN never stops.
      if (!full && now() - Date.parse(answered.json.items.at(-1)?.updated_at) > RELAY_MAX_AGE_MS) cursor = null
    } while (cursor)
    list.filter(row => row.state === 'linked' || row.state === 'diverged' || row.state === 'deferred').forEach(row => dirty.add(row.decisionId))
    ;(await secretMirror.openDecisionIds()).forEach(id => dirty.add(id)) // F11: an answer or cancel the stream missed
    if (epoch === started) { // a gap or a new session during this pass leaves the next tick to read again
      if (full && complete) fullDone = started
      caughtUp = true; lastCatchUp = now()
    }
    return { full, pages, relayIds }
  }

  // F9 (README section 5b). Two jobs, each scan: (O4) withdraw the machine-written requests of the first version; (O1) tell the Bot that added a startable Owner-lane task, hourly, until a request is linked.
  // Nothing is written for the Owner by this module. P1 / messenger unavailable ends the scan quietly (O5).
  let told = null
  const toldPath = join(stateDir, 'owner-told.json')
  const loadTold = async () => (told ??= JSON.parse((await files.read(toldPath)) ?? '{"items":{}}').items ?? {})
  const saveTold = () => files.write(toldPath, `${JSON.stringify({ version: 1, items: told })}\n`)
  const warn = (what, id, error) => process.stderr.write(`approval-box-extension owner-lane ${what} ${id} ${error?.code ?? 'FAILED'}\n`)
  const cardCache = new Map() // projectId -> { stamp, cards }: a chart whose epoch+version did not move keeps its cards, so a quiet minute spawns no Lattice CLI (audit F1)
  const ownerScan = async (effect, memo) => {
    if (now() - lastOwnerScan < OWNER_SCAN_MS) return
    const scanStart = now()
    lastOwnerScan = scanStart
    for (const row of (await loadRows()).filter(item => item.filed).slice(0, 10)) { // O4
      try { await effect('decisions.cancel', { decisionId: row.decisionId, reason: WITHDRAW_REASON }) } catch (error) { if (error?.code !== 'APPROVALS_EFFECT_REFUSED') { warn('withdraw', row.decisionId, error); continue } } // a failing cancel keeps its row for the next scan and never stops the telling below
      rows = (await loadRows()).filter(item => item !== row)
      await saveRows()
    }
    const record = await loadTold(), listed = await members(effect), roster = new Set(listed.map(member => member.id)), harnessOf = id => listed.find(member => member.id === id)?.harness, seen = new Set(), seenWithdraw = new Set()
    let sent = 0
    const charts = await effect('lattice.charts', {})
    let readCount = 0, deferred = 0
    const expired = new Set(rows.filter(row => row.state === 'answered' && row.attached && now() - Date.parse(row.updatedAt) >= ROW_KEEP_MS))
    const unread = new Set()
    for (const id of cardCache.keys()) if (!charts.some(chart => chart.projectId === id)) cardCache.delete(id)
    const stampOf = chart => (chart.epoch === undefined ? null : `${chart.epoch}:${chart.version}`)
    readTimes = []
    for (const [at, chart] of charts.entries()) { // O1
      // Read ahead: the facade reads charts in parallel, so the next cold ones start now and this loop awaits them in order (a serial scan took ~20 min for 215 charts after a restart, 2026-12-19).
      for (const next of charts.slice(at + 1, at + 1 + READ_AHEAD)) if (!memo.has(next.projectId) && !(stampOf(next) && cardCache.get(next.projectId)?.stamp === stampOf(next)) && now() - scanStart <= scanBudgetMs) readChart(effect, next.projectId, memo).catch(() => {})
      const stamp = stampOf(chart), kept = stamp && cardCache.get(chart.projectId)
      let cards = !memo.has(chart.projectId) && kept?.stamp === stamp ? kept.cards : null
      if (!cards && readCount > 0 && now() - scanStart > scanBudgetMs) { // a cold cache (after a child start) must not hold the engine tick for minutes: the rest waits for the next tick, its records are kept as unread
        unread.add(chart.projectId); deferred++
        continue
      }
      if (!cards) {
        readCount++
        const read = await readChart(effect, chart.projectId, memo).catch(() => null)
        if (!read) {
          unread.add(chart.projectId)
          cardCache.delete(chart.projectId)
          continue
        }
        cards = read.cards
        if (stamp) cardCache.set(chart.projectId, { stamp, cards })
      }
      for (const row of expired) {
        if (row.projectId === chart.projectId && cards.some(card => card.plan === row.plan && card.taskId === row.taskId && card.state !== 'done' && card.state !== 'retired')) expired.delete(row)
      }
      for (const card of cards) if (isOwnerLane(card.lane) && (card.state === 'ready' || card.state === 'in-progress')) seen.add(keyOf(chart.projectId, card))
      for (const row of await loadRows()) { // O7: a deferred answer runs again as soon as its task is no longer pending / blocked (startable, ended or gone)
        if (row.state === 'deferred' && row.projectId === chart.projectId && !['pending', 'blocked'].includes(cards.find(card => card.plan === row.plan && card.taskId === row.taskId)?.state)) dirty.add(row.decisionId)
      }
      for (const { card, row } of cardsToWithdraw({ projectId: chart.projectId, cards, rows: await loadRows(), told: record, now: now() })) { // O6
        if (sent >= TELL_PER_SCAN) break
        const target = adderOf({ card, chart, roster }), key = withdrawKey(chart.projectId, card)
        if (!target) continue
        const count = record[key]?.count ?? 0
        try {
          const open = await read(effect, row.decisionId).then(decision => decision.status === 'pending' || decision.status === 'held', () => false) // an answered or cancelled request is never withdrawn
          if (!open) continue
          const answer = await effect('seat.message', { target, message: withdrawMessage({ projectId: chart.projectId, chartName: chart.name, card, decisionId: row.decisionId, count, harness: harnessOf(target) }) })
          if (!relayAccepted(answer.delivery) && answer.delivery !== 'refused') continue
          record[key] = { toldAt: new Date(now()).toISOString(), count: count + 1, to: target }
          sent++
          await saveTold()
        } catch (error) { warn('withdraw-tell', key, error) }
      }
      for (const card of cards) if (isOwnerLane(card.lane) && (card.state === 'pending' || card.state === 'blocked')) seenWithdraw.add(withdrawKey(chart.projectId, card))
      for (const card of cardsToTell({ projectId: chart.projectId, cards, rows: await loadRows(), told: record, now: now() })) {
        if (sent >= TELL_PER_SCAN) break
        const target = adderOf({ card, chart, roster })
        if (!target) continue
        const key = keyOf(chart.projectId, card), count = record[key]?.count ?? 0
        try { // one card that fails (link refused, send failed) must not stop the cards after it
          if (count === 0) await effect('lattice.link', { projectId: chart.projectId, plan: card.plan, taskId: card.taskId }) // L18 then leaves the card to this telling
          const answer = await effect('seat.message', { target, message: tellMessage({ projectId: chart.projectId, chartName: chart.name, card, count, harness: harnessOf(target) }) })
          if (!relayAccepted(answer.delivery) && answer.delivery !== 'refused') continue // not taken: the next scan tries again
          record[key] = { toldAt: new Date(now()).toISOString(), count: count + 1, to: target }
          sent++
          await saveTold()
        } catch (error) { warn('tell', key, error) }
      }
    }
    if (deferred) lastOwnerScan = now() - OWNER_SCAN_MS // continue on the next tick, after the decisions in the queue have been served
    if (deferred || now() - scanStart > 5_000) diag('owner_scan', { charts: charts.length, read: readCount, deferred, ms: now() - scanStart, readMsMax: Math.max(0, ...readTimes), readMsAvg: readTimes.length ? Math.round(readTimes.reduce((a, b) => a + b, 0) / readTimes.length) : 0 })
    // O2/O3: a told record whose card is no longer an open startable Owner card, or that has a link row, is dropped
    const keptRows = rows.filter(row => !expired.has(row) || unread.has(row.projectId))
    if (keptRows.length !== rows.length) {
      rows = keptRows
      await saveRows()
    }
    const stays = ([key]) => {
      const [projectId] = key.replace(/^withdraw:/u, '').split('/')
      if (unread.has(projectId)) return true
      return key.startsWith('withdraw:')
        ? seenWithdraw.has(key) && rows.some(row => `withdraw:${row.projectId}/${row.plan}/${row.taskId}` === key && row.state === 'linked')
        : seen.has(key) && !rows.some(row => `${row.projectId}/${row.plan}/${row.taskId}` === key && holds(row))
    }
    const keep = Object.fromEntries(Object.entries(record).filter(stays))
    if (Object.keys(keep).length !== Object.keys(record).length) { told = keep; await saveTold() }
  }

  const connection = async effect => {
    await ready(effect)
    const result = entitlement ?? entitlementFrom(null, { now: now(), credential: Boolean(session), reachable: false }) // never a network call: the exchange probe must not wait on Approval Box
    return { state: session ? 'connected' : pairing ? pairing.status : connectState === 'connected' ? 'not_connected' : connectState, entitled: session ? result.entitled : false, entitlement: result,
      ...(session?.expiresAt ? { expiresAt: session.expiresAt } : {}) }
  }
  const pollLoop = async current => {
    let backoff = 1000
    while (pairing === current && current.status === 'waiting' && !released.signal.aborted) {
      try {
        const answer = await client.pollPairing(current.id, current.pollSecret, released.signal)
        backoff = 1000
        if (pairing !== current) return
        const step = nextConnect('waiting', { type: 'poll', status: answer.status })
        connectState = step.state
        if (answer.status === 'claimed') { current.claimed = { session: answer.session, expires_at: answer.expires_at }; return }
        if (step.state === 'denied') { current.status = 'denied'; return }
        if (step.state !== 'waiting') { pairing = null; return }
      } catch { await sleep(backoff, released.signal); backoff = Math.min(backoff * 2, 30_000); if (Date.parse(current.expiresAt) < now()) { if (pairing === current) { pairing = null; connectState = 'not_connected' } return } }
    }
  }

  return {
    // For exit and parent disconnect only: a quiesce followed by resume keeps the stream.
    release() { released.abort(); pairing = null; stopStream() },
    connection: (params, effect) => connection(effect),
    async connect(params, effect) {
      await ready(effect)
      if (pairing?.status === 'waiting' && Date.parse(pairing.expiresAt) > now()) return { authorizationUrl: pairing.url, expiresAt: pairing.expiresAt }
      const started = await client.startPairing()
      pairing = { id: started.pairing_id, pollSecret: started.poll_secret, url: started.qr_url, expiresAt: started.expires_at, status: 'waiting', claimed: null }
      connectState = nextConnect(connectState, { type: 'start' }).state
      void pollLoop(pairing)
      return { authorizationUrl: pairing.url, expiresAt: pairing.expiresAt }
    },
    async cancelConnect(params, effect) { pairing = null; connectState = nextConnect(connectState, { type: 'cancel' }).state; return connection(effect) },
    async disconnect(params, effect) {
      await ready(effect)
      pairing = null; stopStream(); session = null; unsaved = false; entitlement = null; connectState = 'not_connected'; oweFull()
      await effect('session.erase', {})
      return connection(effect)
    },
    async summary(params, effect) { await gate(effect); return summaryOf(effect) },
    async list({ status, origin, cursor, limit = 50 }, effect) {
      await gate(effect)
      const response = await abx(effect, 'GET', `/v1/decisions?status=${status.join(',')}&limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`)
      if (response.status !== 200) throw mapped(response)
      const memo = {}, items = []
      for (const decision of response.json.items) items.push(await view(decision, effect, memo))
      return { items: origin ? items.filter(item => (item.origin.kind === 'bellteam') === (origin === 'bellteam')) : items, ...(response.json.next_cursor ? { nextCursor: response.json.next_cursor } : {}) }
    },
    async get({ id }, effect) {
      await gate(effect)
      return view(await read(effect, id), effect)
    },
    // An answer is any of option, comment and attachments, at least one (Approval Box api.md: option_id, text, attachment_ids; an option may carry a comment and files).
    async answer({ id, optionId, text, attachmentIds, secret, secretCancelled, version, idempotencyKey }, effect) {
      await gate(effect)
      // A secret goes into this one request body and nowhere else: not a row, a note, a diag record, the dirty set or an error (README section 14).
      const response = await abx(effect, 'POST', `/v1/decisions/${id}/answer`, { json: secret !== undefined ? { secret, version } : secretCancelled ? { secret_cancelled: true, version } : { ...(optionId === undefined ? {} : { option_id: optionId }), ...(text === undefined ? {} : { text }),
        ...(attachmentIds?.length ? { attachment_ids: attachmentIds } : {}), version }, headers: { 'idempotency-key': idempotencyKey } })
      if (response.status === 409 && response.json?.error?.decision) return { outcome: 'conflict', decision: await view(response.json.error.decision, effect) }
      if (response.status !== 200) throw mapped(response)
      prioritizeDirty([id]) // the answer goes first; the task follows on the next tick
      return { outcome: 'answered', decision: await view(response.json, effect) }
    },
    async hold({ id }, effect) { await gate(effect); return hold(effect, id, 'hold') },
    async unhold({ id }, effect) { await gate(effect); return hold(effect, id, 'unhold') },
    async attachment({ id, aid }, effect) {
      await gate(effect)
      const response = await abx(effect, 'GET', `/v1/decisions/${id}/attachments/${aid}`, { raw: true })
      if (response.status !== 200) throw mapped(response)
      return { contentType: response.headers.get('content-type') ?? 'application/octet-stream', size: response.bytes.length, etag: response.headers.get('etag'), data: response.bytes.toString('base64') }
    },
    // Answer attachments: a draft is uploaded first, then named in `answer.attachmentIds`. The file is relayed as it is; Approval Box checks size and type.
    async uploadAttachment({ id, name, contentType, data, idempotencyKey }, effect) {
      await gate(effect)
      const response = await abx(effect, 'POST', `/v1/decisions/${id}/attachments?name=${encodeURIComponent(name)}`, { bytes: Buffer.from(data, 'base64'), headers: { 'content-type': contentType, 'idempotency-key': idempotencyKey } })
      if (response.status !== 200 && response.status !== 201) throw mapped(response)
      return attachmentView(response.json)
    },
    async deleteAttachment({ id, aid }, effect) {
      await gate(effect)
      const response = await abx(effect, 'DELETE', `/v1/decisions/${id}/attachments/${aid}`)
      if (response.status !== 200) throw mapped(response)
      return { ok: true }
    },
    async drafts({ id }, effect) {
      await gate(effect)
      const response = await abx(effect, 'GET', `/v1/decisions/${id}/attachments`)
      if (response.status !== 200) throw mapped(response)
      return { items: (response.json?.items ?? []).map(attachmentView) }
    },
    async byTask({ project, plan, task }, effect) {
      try {
        await gate(effect)
        const row = (await loadRows()).find(item => item.projectId === project && item.plan === plan && item.taskId === task)
        if (!row) return null
        const decision = await read(effect, row.decisionId)
        return { decisionId: decision.id, status: decision.status, title: decision.title }
      } catch { return null } // any failure draws no block
    },
    // a490g: ids and state only, for the apps' 「工程とのつながり」 panel and badge (peer-channel-feed.md section 5); no Approval Box call, so it works after the content routes close.
    // O8/R9: one batch read for Lattice wait-alerts. Reads only; unknown is never none, so a failed read never raises an alert.
    async openCards({ tasks }, effect) {
      const results = {}
      let ready = true
      try { await gate(effect) } catch { ready = false }
      const list = ready ? await loadRows() : []
      const decisions = new Map()
      for (const { projectId, plan, taskId } of tasks) {
        const key = `${projectId}/${plan}/${taskId}`
        if (!ready) { results[key] = 'unknown'; continue }
        const rowsOf = list.filter(item => item.projectId === projectId && item.plan === plan && item.taskId === taskId)
        if (rowsOf.some(item => item.state === 'deferred')) { results[key] = 'deferred'; continue }
        let state = 'none'
        for (const item of rowsOf.filter(row => row.state === 'linked' || row.state === 'diverged')) {
          if (!decisions.has(item.decisionId)) decisions.set(item.decisionId, read(effect, item.decisionId).then(decision => decision.status, () => null))
          const status = await decisions.get(item.decisionId)
          if (status === null) { state = 'unknown'; break }
          if (status === 'pending' || status === 'held') { state = 'open'; break }
          if (status === 'answered') { state = 'deferred'; break } // answered, the next tick closes the task (L2)
        }
        results[key] = state
      }
      return { results }
    },
    async byDecision({ id }, effect) {
      try {
        await gate(effect)
        const row = (await loadRows()).find(item => item.decisionId === id)
        return row ? { project: row.projectId, plan: row.plan, task: row.taskId, state: row.state, attached: Boolean(row.attached) } : null
      } catch { return null } // any failure draws no badge
    },
    async refresh({ since }, rawEffect) {
     // One effect the parent never answers would hold this refresh for ever, and every later refresh queues behind it in the child's write lane (2026-12-05: no link for 65 min across two child starts). A late answer is dropped; the id retries on the next tick.
     const tickBegan = now()
     let freshCount = 0
     const effect = (method, params, timeoutMs = effectTimeoutMs) => new Promise((resolve, reject) => {
       const timer = setTimeout(() => reject(fail('APPROVALS_EFFECT_FAILED', 503)), timeoutMs)
       timer.unref?.()
       rawEffect(method, params).then(resolve, reject).finally(() => clearTimeout(timer))
     })
     try {
      await ready(effect)
      await loadBook() // the ledger starts at the first tick after install, never at the first entitled tick (A2)
      const idle = { seq: since, events: [], summary: null }
      if (!session) return idle
      const gateNow = await readEntitlement(effect)
      if (gateNow.entitled !== lastEntitled) { diag('gate', { entitled: gateNow.entitled, state: gateNow.state }); lastEntitled = gateNow.entitled }
      if (!gateNow.entitled) return idle
      // Freeze `upto` synchronously with `fresh`: events arriving on SSE while this tick awaits effects carry seq > upto,
      // relay in-flight over `liveRelayEffect`, and remain unseen for the next tick's `fresh` (K-NRHM4F 2026-12-31).
      const upto = Math.max(since, seq)
      const fresh = ring.filter(event => event.seq > since && event.seq <= upto)
      freshCount = fresh.length
      liveRelayEffect = effect
      ensureStream()
      fresh.forEach(event => { recoveryOnly.delete(event.id); liveRelayQueue.delete(event.id) })
      const freshIds = [...new Set(fresh.map(event => event.id))]
      prioritizeDirty(freshIds)
      const decisionMemo = new Map(), relayedThisTick = new Set(), relayFailures = new Map()
      for (const id of [...new Set(fresh.filter(event => event.type !== 'decision.deleted').map(event => event.id))]) {
        await relayFast(effect, id, decisionMemo, relayedThisTick, relayFailures)
      }
      const catching = !caughtUp || now() - lastCatchUp > CATCH_UP_MS
      if (catching) {
        const began = now()
        const { full, pages, relayIds } = await catchUp(effect)
        diag('catch_up', { full, pages, dirty: dirty.size, ms: now() - began })
        if (relayIds.length) {
          prioritizeDirty([...freshIds, ...relayIds])
          for (const id of relayIds) await relayFast(effect, id, decisionMemo, relayedThisTick, relayFailures)
        }
      }
      await flushReports(effect)
      const memo = new Map()
      let processed = 0
      for (const id of [...dirty].slice(0, PER_TICK)) {
        if (processed > 0 && now() - tickBegan >= tickBudgetMs) break
        processed++
        const began = now()
        try { await process_(effect, id, memo, decisionMemo, relayedThisTick, relayFailures); dirty.delete(id); recoveryOnly.delete(id) } catch (error) { if (error?.code === 'APPROVALS_NOT_CONNECTED') return idle; diagOnce(`${id}|${error?.code}`, 'id_failed', { id, code: error?.code ?? null, ms: now() - began }); dirty.delete(id); dirty.add(id) } // a failing id goes to the back so five stuck ones cannot starve the rest
      }
      await secretMirror.scan(effect).catch(error => { if (error?.code === 'APPROVALS_NOT_CONNECTED') throw error; diagOnce(`secret-scan|${error?.code}`, 'secret_scan_failed', { code: error?.code ?? null }) }) // F11 (S1, S4, S5); S6: any other failure waits for the next scan
      // F9 runs once every decision Approval Box lists has been linked (an AI's own request with the card's label is attached by L8 first: no second request); an id that keeps failing holds it for 2 minutes after a catch-up at most.
      if ((!dirty.size || now() - lastCatchUp > 2 * 60_000) && now() - tickBegan < tickBudgetMs) {
        await ownerScan(effect, memo).catch(error => { if (error?.code === 'APPROVALS_NOT_CONNECTED') throw error; diagOnce(`owner-scan|${error?.code}`, 'owner_scan_failed', { code: error?.code ?? null }); process.stderr.write(`approval-box-extension owner-lane ${error?.code ?? 'FAILED'}\n`) })
      }
      return { seq: upto, events: fresh.map(({ type, id, version }) => ({ type, id, version })), summary: fresh.length || since === 0 ? await summaryOf(effect).catch(error => { diagOnce(`summary|${error?.code}`, 'summary_failed', { code: error?.code ?? null }); return null }) : null }
     } catch (error) { diagOnce(`refresh|${error?.code}`, 'refresh_failed', { code: error?.code ?? null }); warnRefresh(error); throw error } finally {
      liveRelayEffect = null
      await liveRelayDrain
      await relayChain
      if (now() - tickBegan >= 10_000) diag('refresh_slow', { ms: now() - tickBegan, dirty: dirty.size, fresh: freshCount })
      await flushDiag()
     } // the parent's tick swallows every error: this line is the only trace of a wedged engine (2026-12-05, no link for 65 min)
    },
  }
  async function hold(effect, id, verb) {
    const response = await abx(effect, 'POST', `/v1/decisions/${id}/${verb}`, { headers: { 'idempotency-key': crypto.randomUUID() } })
    if (response.status !== 200) throw mapped(response)
    return view(response.json, effect)
  }
}
