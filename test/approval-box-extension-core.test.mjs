import { tellState } from '../src/approval-box-extension/owner-lane.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { classifyOrigin, toViewDecision, summarize } from '../src/approval-box-extension/origin-view.mjs'
import { entitlementFrom, cacheMillis } from '../src/approval-box-extension/entitlement.mjs'
import { planLink, targetChart, planKeyOf, attachTarget } from '../src/approval-box-extension/link-plan.mjs'
import { createApprovalBoxExtensionCore } from '../src/approval-box-extension/core.mjs'

const roster = [{ id: 'bot-823b56e9', name: 'ブレッディ' }]
const decision = (extra = {}) => ({ id: 'K-1', title: '請求を同じにするか', context: '', options: [{ id: 'o1', label: '同じにする' }, { id: 'o2', label: '別にする' }], recommendation: 'o1', urgency: 'high',
  status: 'pending', version: 1, created_at: '2026-11-15T01:00:00Z', updated_at: '2026-11-15T01:00:00Z', resume_phrase: 'x', history: [{ at: 't', kind: 'created', by: 'ai' }],
  source: { client: 'claude-code', session_label: 'ブレッディ / billing', requester: 'ブレッディ', requester_bot_id: 'bot-823b56e9', via: 'connector' }, ...extra })

test('origin: bot id, then roster name, then external, then unknown; nothing is hidden', () => {
  assert.deepEqual(classifyOrigin(decision().source, roster).origin.basis, 'botId')
  assert.equal(classifyOrigin({ client: 'codex', requester: 'ブレッディ' }, roster).origin.basis, 'name')
  const external = classifyOrigin({ client: 'cursor', session_label: 'Mac / receipts', requester: '他社のAI' }, roster)
  assert.equal(external.origin.kind, 'external'); assert.equal(external.requester, null); assert.equal(external.origin.tool, 'Cursor')
  assert.equal(classifyOrigin({}, roster).origin.kind, 'unknown')
  assert.equal(classifyOrigin({ client: 'x-new', session_label: 's' }, roster).origin.client, 'other')
})

test('ViewDecision: recommended, amended, answer and attachments map; summary counts every origin', () => {
  const amended = decision({ version: 2, history: [{ at: 'a', kind: 'created', by: 'ai' }, { at: 'b', kind: 'amended', by: 'ai', fields: ['options'] }] })
  const view = toViewDecision(amended, { roster })
  assert.equal(view.options[0].recommended, true); assert.deepEqual(view.amended, { is: true, fields: ['options'], note: null, at: 'b' }); assert.equal(view.requester.name, 'ブレッディ')
  const answered = toViewDecision(decision({ status: 'answered', answer: { option_id: 'o2', answered_at: 'z', attachments: [] }, delivery: 'unknown' }), { roster })
  assert.equal(answered.answer.optionId, 'o2'); assert.equal(answered.delivery, 'unknown')
  const outside = decision({ id: 'K-2', source: { client: 'chatgpt', session_label: 'x' } })
  assert.deepEqual(summarize([decision(), outside, decision({ id: 'K-3', status: 'held' })], { roster }), { schema: 'bellteam.approvals-summary.v1', pending: 2, urgent: 2, held: 1, answeredToday: 0, filedToday: 0, byOrigin: { bellteam: 1, external: 1 } })
})

test('entitlement: trial and billing-off are entitled (Owner decision d); expired, revoked, none are not; unknown never locks', () => {
  const now = Date.parse('2026-11-15T00:00:00Z'), future = '2027-01-01T00:00:00Z', past = '2026-10-01T00:00:00Z'
  const at = (me, extra) => entitlementFrom(me, { now, ...extra })
  assert.equal(at({ plan: 'active', expires_at: future, billing: 'store', store: 'app_store' }).state, 'paid')
  assert.equal(at({ plan: 'trial', billing: 'store' }).entitled, true)
  assert.equal(at({ plan: 'active', billing: 'off' }).state, 'paid')
  assert.equal(at({ plan: 'expired', expires_at: past }).entitled, false)
  assert.equal(at({ plan: 'expired', expires_at: future }).state, 'revoked')
  assert.equal(at({}).state, 'none'); assert.equal(at({ plan: 'active' }, { credential: false }).entitled, false)
  const known = at({ plan: 'active', expires_at: future })
  assert.equal(at(null, { reachable: false, previous: known }), known)
  assert.equal(at(null, { reachable: false }).entitled, true)
  assert.equal(at({ plan: 'active', billing: 'store' }).state, 'paid') // billing-exempt account: no expires_at, no store
  assert.equal(at({ plan: 'active', expires_at: past, billing: 'store' }, { previous: known }).state, 'unknown')
  assert.equal(cacheMillis(known), 300_000); assert.equal(cacheMillis(at({})), 60_000)
})

const view = (extra = {}, source = decision().source) => toViewDecision(decision({ source, ...extra }), { roster })
const chart = (cards = [], edges = []) => ({ projectId: 'bellteam', cards, edges })
const kinds = plan => plan.actions.map(a => a.op === 'ownerTask' ? a.args.slice(0, 2).join(' ') : a.op)

test('L9: an external decision causes no chart action and no row', () => {
  const plan = planLink({ d: view({}, { client: 'cursor', session_label: 'Mac / receipts' }), row: null, chart: chart() })
  assert.deepEqual(plan, { actions: [], row: null })
})

test('L1: a BellTeam decision links first, then makes its own goal-declared plan with one approval-box-lane task (plan backchain draft)', () => {
  const plan = planLink({ d: view(), row: null, chart: chart() })
  assert.deepEqual(kinds(plan), ['link', 'plan backchain'])
  assert.deepEqual([plan.actions[0].plan, plan.actions[0].taskId], ['approval-k-1', 'decide'])
  const { input } = plan.actions[1]
  assert.equal(input.schema, 'lattice.plan_draft.v1'); assert.equal(input.plan_key, 'approval-k-1'); assert.deepEqual(input.steps, [])
  assert.equal(input.final.task.task_id, 'decide'); assert.equal(input.final.task.lane, 'approval-box'); assert.ok(input.goal.outcome)
  assert.deepEqual([plan.row.plan, plan.row.taskId], ['approval-k-1', 'decide'])
  assert.equal(plan.row.state, 'linked')
  assert.deepEqual(planLink({ d: view(), row: plan.row, chart: chart([{ id: 'approval-k-1/decide', plan: 'approval-k-1', taskId: 'decide', state: 'ready', lane: 'approval-box' }]) }).actions, []) // replay is quiet
})

test('L2: answered -> start then done; an in-progress card only gets done; a done card gets nothing', () => {
  const row = { decisionId: 'K-1', projectId: 'bellteam', plan: 'approval-box', taskId: 'dec-k-1', state: 'linked', attached: false, sessionLabel: 's', handledVersion: 1 }
  const answered = view({ status: 'answered', version: 2, answer: { option_id: 'o1', answered_at: '2026-11-15T01:30:00Z' } })
  const card = state => chart([{ id: 'approval-box/dec-k-1', plan: 'approval-box', taskId: 'dec-k-1', state, lane: 'approval-box' }])
  const ready = planLink({ d: answered, row, chart: card('ready') })
  assert.deepEqual(kinds(ready), ['todo start', 'todo done']); assert.equal(ready.row.state, 'answered')
  assert.match(ready.actions[1].args.at(-1), /同じにする.*11月15日 10:30/u)
  assert.deepEqual(kinds(planLink({ d: answered, row, chart: card('in-progress') })), ['todo done'])
  assert.deepEqual(planLink({ d: answered, row, chart: card('done') }).actions, [])
})

test('L2 hold: on an attached task a not-yet option (id hold|wait|later|not-yet) or a free-text answer only notes; a go option closes; an unattached decision task closes on any answer', () => {
  const attached = { decisionId: 'K-1', projectId: 'bellteam', plan: 'p', taskId: 't0', state: 'linked', attached: true, sessionLabel: 's', handledVersion: 1 }
  const own = { ...attached, plan: 'approval-k-1', taskId: 'decide', attached: false }
  const answer = (answer, source) => view({ status: 'answered', version: 2, options: [{ id: 'go', label: '再開する' }, { id: 'hold', label: 'まだ止めておく' }], answer: { answered_at: '2026-11-15T01:30:00Z', ...answer } }, source)
  const card = (plan, taskId) => chart([{ id: `${plan}/${taskId}`, plan, taskId, state: 'in-progress', lane: 'approval-box' }])
  for (const a of [{ option_id: 'hold' }, { option_id: 'wait' }, { option_id: 'later' }, { option_id: 'not-yet' }, { text: 'まだ止めておく' }]) {
    const plan = planLink({ d: answer(a), row: attached, chart: card('p', 't0') })
    assert.deepEqual(kinds(plan), ['todo note']); assert.equal(plan.row.state, 'answered'); assert.match(plan.actions[0].args.at(-1), /開いたまま/u)
  }
  assert.deepEqual(kinds(planLink({ d: answer({ option_id: 'go' }), row: attached, chart: card('p', 't0') })), ['todo done'])
  const withComment = planLink({ d: answer({ option_id: 'go', text: '来週から' }), row: attached, chart: card('p', 't0') }) // option + comment follows the option
  assert.deepEqual(kinds(withComment), ['todo done']); assert.match(withComment.actions[0].args.at(-1), /再開する \/ 来週から/u)
  assert.deepEqual(kinds(planLink({ d: answer({ option_id: 'hold', text: 'まだ' }), row: attached, chart: card('p', 't0') })), ['todo note'])
  assert.deepEqual(kinds(planLink({ d: answer({ option_id: 'hold' }), row: own, chart: card('approval-k-1', 'decide') })), ['todo done'])
})

test('L3/L4/L6: cancel retires, amend notes, a card closed by hand is only marked diverged', () => {
  const row = { decisionId: 'K-1', projectId: 'bellteam', plan: 'approval-box', taskId: 'dec-k-1', state: 'linked', attached: false, sessionLabel: 's', handledVersion: 1 }
  const card = state => chart([{ id: 'approval-box/dec-k-1', plan: 'approval-box', taskId: 'dec-k-1', state, lane: 'approval-box' }])
  assert.deepEqual(kinds(planLink({ d: view({ status: 'cancelled', cancel_reason: '統合した' }), row, chart: card('ready') })), ['todo retire'])
  const amended = view({ version: 2, history: [{ at: 'b', kind: 'amended', by: 'ai', fields: ['options'] }] })
  const noted = planLink({ d: amended, row, chart: card('ready') })
  assert.deepEqual(kinds(noted), ['todo note']); assert.equal(noted.row.handledVersion, 2)
  const diverged = planLink({ d: view(), row, chart: card('done') })
  assert.deepEqual(diverged.actions, []); assert.equal(diverged.row.state, 'diverged')
})

test('L7: a new decision of the same session takes over the unfinished successors of the answered one', () => {
  const answeredRow = { decisionId: 'K-0', projectId: 'bellteam', plan: 'approval-box', taskId: 'dec-k-0', state: 'answered', attached: false, sessionLabel: 'ブレッディ / billing', handledVersion: 2 }
  const c = chart([{ id: 'approval-box/dec-k-0', plan: 'approval-box', taskId: 'dec-k-0', state: 'done', lane: 'approval-box' }, { id: 'p/impl', plan: 'p', taskId: 'impl', state: 'pending', lane: 'bot-823b56e9' }],
    [{ from: 'approval-box/dec-k-0', to: 'p/impl' }])
  const plan = planLink({ d: view(), row: null, rows: [answeredRow], chart: c })
  const preds = plan.actions.filter(a => a.args?.[1] === 'predecessor')
  assert.deepEqual(preds.map(a => a.args[2]), ['add', 'remove'])
  assert.equal(preds[0].args[preds[0].args.indexOf('--after') + 1], 'approval-k-1/decide')
})

test('L8/L10: a decision naming a chart task attaches to it (never creates), kind does not matter; a missing card, or one outside lane approval-box (owner included), waits', () => {
  const src = { client: 'claude-code', session_label: 'ブレッディ / Lattice bellteam a1/t07', requester: 'ブレッディ' }
  const card = lane => chart([{ id: 'a1/t07', plan: 'a1', taskId: 't07', state: 'ready', lane }])
  const plan = planLink({ d: view({}, src), row: null, chart: card('approval-box') })
  assert.deepEqual(kinds(plan), ['link']); assert.equal(plan.row.attached, true)
  assert.deepEqual(planLink({ d: view({}, src), row: null, chart: card('bot-1') }).actions, [])
  assert.deepEqual(planLink({ d: view({}, src), row: null, chart: card('owner') }).actions, [])
  assert.deepEqual(attachTarget('Lattice bellteam a1/t07'), { projectId: 'bellteam', plan: 'a1', taskId: 't07' })
})

test('L8: recovery requires an exact label, an unresolved answer and the named open task', () => {
  const chart = { projectId: 'bellteam', cards: [{ id: 'p1/t1', plan: 'p1', taskId: 't1', state: 'ready', lane: 'approval-box' }], edges: [] }
  const label = 'Lattice bellteam p1/t1'
  const answered = (session_label, answer) => view({ status: 'answered', answer }, { client: 'codex', session_label })
  const wait = answered(label, { option_id: 'wait' })
  assert.equal(planLink({ d: wait, row: null, chart }).row.state, 'answered')
  for (const d of [answered(label, { option_id: 'o1', text: 'note' }), answered(`prefix ${label}`, { text: 'wait' }),
    answered('Lattice other p1/t1', { text: 'wait' })]) {
    assert.deepEqual(planLink({ d, row: null, chart }), { actions: [], row: null })
  }
  chart.cards[0].state = 'retired'
  assert.deepEqual(planLink({ d: wait, row: null, chart }), { actions: [], row: null })
})

test('L8: an answer that resolves, found before any link row (answered within one scan), closes the named task on the live path only', () => {
  const card = state => ({ projectId: 'bellteam', cards: [{ id: 'p1/t1', plan: 'p1', taskId: 't1', state, lane: 'approval-box' }], edges: [] })
  const d = view({ status: 'answered', answer: { option_id: 'approve', answered_at: '2026-12-13T14:04:46Z' } }, { client: 'codex', session_label: 'Lattice bellteam p1/t1' })
  const live = planLink({ d, row: null, chart: card('ready'), fresh: true })
  assert.deepEqual(kinds(live), ['link', 'todo start', 'todo done']); assert.equal(live.row.state, 'answered'); assert.equal(live.row.attached, true)
  assert.deepEqual(kinds(planLink({ d, row: null, chart: card('in-progress'), fresh: true })), ['link', 'todo done'])
  assert.deepEqual(kinds(planLink({ d, row: null, chart: card('pending'), fresh: true })), ['link', 'todo note']) // cannot start: a predecessor is open
  assert.deepEqual(planLink({ d, row: null, chart: card('done'), fresh: true }), { actions: [], row: null })
  assert.deepEqual(planLink({ d, row: null, chart: card('ready') }), { actions: [], row: null }) // history recovery never replays a resolving answer
  assert.deepEqual(planLink({ d: view({ status: 'answered', answer: { option_id: 'wait' } }, { client: 'codex', session_label: 'Lattice bellteam p1/t1' }), row: null, chart: card('ready'), fresh: true }).actions.map(a => a.op), ['link'])
})

test('rule T: the named chart, else the requester Bot chart, else the coordinator chart', () => {
  const charts = [{ projectId: 'bellteam', createdBy: 'bot-7b140b27', coordinator: true }, { projectId: 'billing', createdBy: 'bot-823b56e9', coordinator: false }]
  assert.equal(targetChart(view(), charts), 'billing')
  assert.equal(targetChart(view({}, { client: 'codex', requester: 'ブレッディ' }), [charts[0]]), 'bellteam')
  assert.equal(targetChart(view({}, { ...decision().source, session_label: 'Lattice bellteam a/b' }), charts), 'bellteam')
  assert.equal(planKeyOf('K-1A2'), 'approval-k-1a2')
})

test('L3: a dec-* task made by L1 is retired when its request is cancelled; an attached task is not (a withdrawn request is not the end of the work)', async () => {
  const { planLink } = await import('../src/approval-box-extension/link-plan.mjs')
  const d = view({ status: 'cancelled', cancel_reason: 'x' })
  const chart = { projectId: 'bellteam', cards: [{ id: 'approval-box/dec-k-aaaa', plan: 'approval-box', taskId: 'dec-k-aaaa', state: 'in-progress', lane: 'approval-box', title: 't' }, { id: 'p1/t1', plan: 'p1', taskId: 't1', state: 'ready', lane: 'approval-box', title: 't' }], edges: [] }
  const row = (plan, taskId, attached) => ({ decisionId: d.id, projectId: 'bellteam', plan, taskId, state: 'linked', attached, handledVersion: 1 })
  assert.ok(planLink({ d, row: row('approval-box', 'dec-k-aaaa', false), rows: [], chart }).actions.some(action => action.args?.includes('retire')))
  const attached = planLink({ d, row: row('p1', 't1', true), rows: [], chart })
  assert.deepEqual(attached.actions, [{ op: 'unlink', projectId: 'bellteam', plan: 'p1', taskId: 't1' }])
  assert.equal(attached.row.state, 'closed')
  const sibling = { ...row('p1', 't1', true), decisionId: 'K-OTHER' } // another live request still drives that task: the mark stays
  assert.deepEqual(planLink({ d, row: row('p1', 't1', true), rows: [sibling], chart }).actions, [])
})

// A core with a fake Approval Box whose pairing is always refused; `state.status` is what every signed call answers.
function connectRig({ session = null } = {}) {
  const state = { status: 200, poll: 'rejected', putFails: false, puts: 0 }
  const client = { async startPairing() { return { pairing_id: 'p', poll_secret: 's', qr_url: 'https://approval-box.kitepon.dev/p', expires_at: '2099-01-01T00:00:00Z' } }, async pollPairing() { return { status: state.poll, session: 'kss_new' } },
    async call() { return { status: state.status, json: { plan: 'active', expires_at: '2099-01-01T00:00:00Z', items: [], next_cursor: null } } } }
  const effect = async method => method === 'session.put' ? (state.puts++, state.putFails ? Promise.reject(new Error('store')) : {}) : method === 'session.get' ? session && { value: JSON.stringify({ token: session }) } : method === 'members.list' ? [] : {}
  const core = createApprovalBoxExtensionCore({ client, stateDir: '/x', files: { read: async () => null, write: async () => {} } })
  const shown = async () => (await core.connection({}, effect)).state
  const connectAndRefuse = async () => { await core.connect({}, effect); await new Promise(resolve => setImmediate(resolve)) }
  return { core, effect, state, shown, connectAndRefuse }
}

test('connect: cancel after a refusal shows not connected', async () => {
  const h = connectRig()
  await h.connectAndRefuse()
  assert.equal(await h.shown(), 'denied')
  assert.equal((await h.core.cancelConnect({}, h.effect)).state, 'not_connected')
})

test('connect: a refused second pairing does not replace "expired" when the held session ends', async () => {
  const h = connectRig({ session: 'kss_x' })
  await h.connectAndRefuse()
  assert.equal(await h.shown(), 'connected')
  h.state.status = 401
  await assert.rejects(h.core.summary({}, h.effect))
  assert.equal(await h.shown(), 'expired')
})

test('connect: a poll end forgets an old expiry, and an unsaved claimed session is put again', async () => {
  const h = connectRig({ session: 'kss_x' })
  await h.core.connection({}, h.effect)
  h.state.status = 401
  await assert.rejects(h.core.summary({}, h.effect))
  assert.equal(await h.shown(), 'expired')
  h.state.poll = 'expired'
  await h.connectAndRefuse()
  assert.equal(await h.shown(), 'not_connected')
  h.state.status = 200; h.state.poll = 'claimed'; h.state.putFails = true
  await h.connectAndRefuse()
  assert.equal(await h.shown(), 'connected')
  h.state.putFails = false
  await h.core.connection({}, h.effect)
  await h.core.connection({}, h.effect)
  assert.equal(h.state.puts, 3) // twice while refusing (adopt and the same root), once more until kept, then never
})

test('catch-up states: a gap during a pass keeps every page owed; a failed recent pass stays due', async () => {
  const { createRunner } = await import('../src/diagrams/runner.mjs')
  const { default: machine } = await import('../src/approval-box-extension/stream.machine.json', { with: { type: 'json' } })
  const runner = createRunner(machine)
  const at = (...types) => { types.forEach(type => runner.send({ type })); return runner.value.catchup }
  assert.equal(at('PASS_STARTED', 'GAP', 'PASS_COMPLETE'), 'fullOwed')
  assert.equal(at('PASS_STARTED', 'PASS_PARTIAL', 'AGED'), 'fullOwed')
  assert.equal(at('PASS_STARTED', 'PASS_COMPLETE', 'AGED', 'PASS_STARTED', 'PASS_FAILED'), 'due')
})

test('telling machine: told for an hour from toldAt, then due; SENT and GONE move it as owner-told.json does', () => {
  const at = Date.parse('2026-12-17T00:00:00Z'), record = { toldAt: new Date(at).toISOString() }
  assert.equal(tellState(undefined, at), 'quiet')
  assert.equal(tellState(undefined, at, 'SENT'), 'told')
  assert.equal(tellState(record, at + 3_599_999), 'told')
  assert.equal(tellState(record, at + 3_600_000), 'due')
  assert.equal(tellState(record, at + 3_600_000, 'SENT'), 'told')
  for (const now of [at, at + 3_600_000]) assert.equal(tellState(record, now, 'GONE'), 'removed')
})
