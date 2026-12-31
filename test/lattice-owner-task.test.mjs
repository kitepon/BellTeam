import './helpers/no-live-root.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ownerTaskCheck } from '../src/lattice/owner-task.mjs'
import { ownerDecisions } from '../src/lattice/owner-decisions.mjs'
import { laneResolver } from '../src/lattice/projection.mjs'
import { createLatticeCli } from '../src/lattice/cli.mjs'
import { createLatticeCore } from '../src/lattice/core.mjs'
import { validateLatticeRequest, validateLatticeResult, latticeWireError } from '../src/lattice-protocol.mjs'

const refused = (args, input = null, linked = () => false) => assert.throws(() => ownerTaskCheck(args, input, linked), { code: 'LATTICE_OWNER_TASK_REFUSED', status: 403 })
const ok = (args, input = null, linked = () => false) => assert.doesNotThrow(() => ownerTaskCheck(args, input, linked))
const dec = 'dec-k-abc123'

test('owner task check: a decision draft (0.119.0) is one final-only plan approval-k-<id> with the task decide', () => {
  const draft = { schema: 'lattice.plan_draft.v1', project_id: 'bellteam', plan_key: 'approval-k-rh2nqh', goal: { purpose: 'p', outcome: 'o', acceptance: 'a' }, final: { task: { kind: 'task', task_id: 'decide', title: 't', lane: 'approval-box', design_memo: 'm', done: 'd' }, result: { capability: 'c', acceptance: 'a' } }, steps: [], observations: [] }
  ok(['plan', 'backchain', '--json'], draft)
  ok(['plan', 'backchain', '--dry-run', '--json'], draft)
  refused(['plan', 'backchain', '--json'], { ...draft, plan_key: 'approval-box' })
  refused(['plan', 'backchain', '--json'], { ...draft, plan_key: 'p1' })
  refused(['plan', 'backchain', '--json'], { ...draft, final: { task: { ...draft.final.task, lane: 'bot-a' } } })
  refused(['plan', 'backchain', '--json'], { ...draft, final: { task: { ...draft.final.task, task_id: 'dec-k-x' } } })
  refused(['plan', 'backchain', '--json'], { ...draft, steps: [{ before: 'decide' }] })
  refused(['plan', 'backchain', '--json'], { ...draft, base_plan_version: 'v1' })
  refused(['plan', 'backchain', '--json'], null)
  refused(['plan', 'backchain', '--template', '--json'], draft)
  refused(['plan', 'backchain', '--input', '/etc/passwd', '--json'], draft)
  for (const verb of ['start', 'done', 'note']) ok(['todo', verb, '--plan', 'approval-k-rh2nqh', '--task', 'decide'])
  refused(['todo', 'start', '--plan', 'approval-k-rh2nqh', '--task', 'other'])
  ok(['todo', 'predecessor', 'add', '--plan', 'p1', '--task', 't1', '--after', 'approval-k-rh2nqh/decide', '--reason', 'waits'])
})

test('owner task check: only decision tasks, and cards that were linked; no file flags, no other verbs', () => {
  const plan = { plan_key: 'approval-box', tasks: [{ task_id: dec, lane: 'approval-box' }] }
  ok(['plan', 'create', '--json'], plan)
  refused(['plan', 'create', '--json'], { ...plan, plan_key: 'other' })
  refused(['plan', 'create', '--json'], { plan_key: 'approval-box', tasks: [{ task_id: 't1', lane: 'owner' }] })
  refused(['plan', 'create', '--json'], { plan_key: 'approval-box', tasks: [{ task_id: dec, lane: 'bot-a' }] })
  ok(['todo', 'add', '--plan', 'approval-box', '--task', dec, '--title', 'x', '--lane', 'approval-box', '--after', 'dec-k-prev'])
  ok(['todo', 'add', '--plan', 'approval-box', '--task', dec, '--title', 'x', '--lane', 'approval-box'])
  refused(['todo', 'add', '--plan', 'approval-box', '--task', dec, '--title', 'x', '--lane', 'owner'])
  ok(['plan', 'create', '--json'], { ...plan, tasks: [{ task_id: dec, lane: 'approval-box' }] })
  refused(['todo', 'add', '--plan', 'approval-box', '--task', dec, '--title', 'x'], null)
  refused(['todo', 'add', '--plan', 'approval-box', '--task', dec, '--lane', 'bot-a'])
  refused(['todo', 'add', '--plan', 'p1', '--task', 't9', '--lane', 'owner'])
  for (const verb of ['start', 'done', 'retire', 'note', 'retract']) ok(['todo', verb, '--plan', 'approval-box', '--task', dec])
  ok(['todo', 'done', '--plan', 'approval-box', '--task', dec, '--message', 'answered'])
  refused(['todo', 'start', '--plan', 'p1', '--task', 't1'])
  ok(['todo', 'start', '--plan', 'p1', '--task', 't1'], null, (plan, task) => `${plan}/${task}` === 'p1/t1')
  refused(['todo', 'start', '--plan', 'p1', '--task', 't2'], null, (plan, task) => `${plan}/${task}` === 'p1/t1')
  for (const verb of ['block', 'unblock', 'reopen']) refused(['todo', verb, '--plan', 'approval-box', '--task', dec])
  refused(['todo', 'done', '--plan', 'approval-box', '--task', dec, '--evidence', '/etc/passwd'])
  refused(['todo', 'done', '--plan', 'approval-box', '--task', dec, '--test-result', '/x'])
  refused(['todo', 'done', '--plan', 'approval-box', '--task', dec, '--some-future-file-flag', '/x'])
  refused(['todo', 'note', '--plan', 'approval-box', '--task', dec, '--message', 'x', 'stray'])
  refused(['todo', 'start', '--plan', 'approval-box', '--task', dec, '--rebind'])
  ok(['todo', 'start', '--plan', 'approval-box', '--task', dec, '--parallel-frontier', '--override-reason', 'why'])
  refused(['todo', 'retire', '--plan', 'approval-box', '--task', dec, '--message', 'x'])
  refused(['todo', 'note', '--plan', 'approval-box', '--task', dec, '--input=/etc/passwd'])
  refused(['todo', 'start', '--plan', 'approval-box', '--plan', 'p1', '--task', dec])
  refused(['todo', 'start', '--plan=p1', '--task', 't1'], null, () => true)
  refused(['todo', 'start', '--task', dec])
  refused(['plan', 'revise', '--plan', 'p1'])
  refused(['status'])
  refused(['todo', 'dependency', 'connect', '--reason', 'why', '--from-plan', 'approval-box', '--from-task', dec, '--to-plan', 'p1', '--to-task', 's1']) // retired in 0.104.0
  const predecessor = (verb, ...rest) => ['todo', 'predecessor', verb, '--reason', 'why', ...rest]
  for (const verb of ['add', 'remove']) {
    ok(predecessor(verb, '--plan', 'p1', '--task', 's1', '--after', `approval-box/${dec}`))
    ok(predecessor(verb, '--plan', 'approval-box', '--task', dec, '--after', 'p1/s1'))
    refused(predecessor(verb, '--plan', 'p1', '--task', 's1', '--after', 'p1/s2'))
    refused(predecessor(verb, '--plan', 'p1', '--task', 's1', '--after', 'approval-box'))
    refused(predecessor(verb, '--plan', 'p1', '--task', 's1', '--after', `approval-box/${dec}`, '--from-project', 'other'))
  }
  refused(['todo', 'predecessor', 'set', '--plan', 'approval-box', '--task', dec, '--after', 'p1/s1'])
})

test('owner task protocol: link and ownerTask requests and results, the refusal code crosses the wire', () => {
  const context = { generation: 'g1' }
  validateLatticeRequest('link', { projectId: 'alpha', plan: 'approval-box', taskId: dec }, context)
  validateLatticeRequest('ownerTask', { projectId: 'alpha', args: ['todo', 'start'], input: null }, context)
  assert.throws(() => validateLatticeRequest('ownerTask', { from: 'owner', projectId: 'alpha', args: [], input: null }, context), { code: 'LATTICE_INVALID' })
  assert.throws(() => validateLatticeRequest('link', { projectId: 'alpha', plan: 'a/b', taskId: 't' }, context), { code: 'LATTICE_INVALID' })
  assert.throws(() => validateLatticeRequest('link', { projectId: 'Bad', plan: 'p', taskId: 't' }, context), { code: 'LATTICE_PROJECT_INVALID' })
  validateLatticeResult('link', { schema: 'bellteam.lattice-link.v1', projectId: 'alpha', plan: 'p', taskId: 't', linked: true })
  assert.throws(() => validateLatticeResult('link', { schema: 'bellteam.lattice-link.v1', projectId: 'alpha', plan: 'p', taskId: 't', linked: false }), { code: 'LATTICE_IPC_INVALID' })
  validateLatticeResult('ownerTask', { exitCode: 0, result: null, stdout: null, stderr: '' })
  assert.deepEqual(latticeWireError({ code: 'LATTICE_OWNER_TASK_REFUSED' }, 'not_accepted'), { code: 'LATTICE_OWNER_TASK_REFUSED', status: 403, outcome: 'not_accepted' })
})

test('owner hand-over a145/R3: a linked card is not handed over', async () => {
  const members = [{ id: 'bot-c', name: 'Cee', deleting: false }]
  const old = new Date(Date.now() - 2 * 3600e3).toISOString()
  const cards = ['t1', 't2'].map(taskId => ({ plan: 'p1', taskId, title: taskId, state: 'ready', lane: 'owner' }))
  const sent = []
  const effect = async method => method === 'messages.send' ? (sent.push(1), { delivery: 'running' }) : { turns: {} }
  const stored = { 'alpha/p1/t1': { projectId: 'alpha', plan: 'p1', taskId: 't1', status: 'linked', linkedAt: old } }
  const records = { read: async () => structuredClone(stored), write: async () => assert.fail('nothing to write') }
  await ownerDecisions([{ projectId: 'alpha', name: 'A', createdBy: 'bot-c', cards: cards.slice(0, 1) }], { laneOf: laneResolver(members), names: new Map(), bots: new Set(['bot-c']), records, effect, log: () => {} })
  assert.equal(sent.length, 0, 'linked: not handed over')
})

test('unlink (L28b): removes only a linked row; other rows and a missing row stay; the answer is the same', async () => {
  const stored = { 'a/p/l': { status: 'linked' }, 'a/p/k': { status: 'asked' }, 'a/p/o': { status: 'open' } }, writes = []
  const core = createLatticeCore({ cli: { readOwnerRecord: async () => structuredClone(stored), writeOwnerRecord: async value => { writes.push(value) } }, log: () => {} })
  for (const taskId of ['l', 'k', 'o', 'none']) {
    const out = await core.unlink({ projectId: 'a', plan: 'p', taskId })
    assert.deepEqual(out, { schema: 'bellteam.lattice-unlink.v1', projectId: 'a', plan: 'p', taskId, linked: false })
    validateLatticeResult('unlink', out)
  }
  assert.deepEqual(writes, [{ 'a/p/k': { status: 'asked' }, 'a/p/o': { status: 'open' } }], 'only the linked row was written out')
})

const bin = new URL('../distribution/lattice/node_modules/@quolu/lattice/bin/lattice.mjs', import.meta.url).pathname
test('real Lattice: the Owner actor drives decision tasks only; link registers an Owner-lane card and refuses others', { skip: !existsSync(bin) && 'distribution/lattice not installed' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'lattice-owner-task-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const cli = createLatticeCli({ bin, chartsRoot: join(root, 'charts'), home: join(root, 'home'), stateDir: join(root, 'state') })
  const core = createLatticeCore({ cli, log: () => {} })
  const effect = async method => method === 'members.list' ? { members: ['bot-a'].map(id => ({ id, name: id, color: 'c', avatarVersion: 'v', deleting: false })) } : { turns: {} }
  const seat = (args, input = null) => core.run({ from: 'bot-a', projectId: 'alpha', args, input }, effect)
  const owner = (args, input = null) => core.ownerTask({ projectId: 'alpha', args, input }, effect)
  const planInput = { schema: 'lattice.plan_create_input.v5', plan_key: 'p1', phases: [{ phase_id: 'a', title: 'A' }], hard_dependencies: [],
    tasks: [{ task_id: 't1', kind: 'task', title: 'owner one', phase_id: 'a', design_memo: 'm', lane: 'owner' }, { task_id: 's1', kind: 'task', title: 'successor', phase_id: 'a', design_memo: 'm', lane: 'bot-a' }] }
  assert.equal((await seat(['plan', 'create', '--json'], planInput)).exitCode, 0)
  // link: a decision task needs no card; an existing card must be lane owner.
  assert.equal((await core.link({ projectId: 'alpha', plan: 'approval-box', taskId: dec }, effect)).linked, true)
  await assert.rejects(core.link({ projectId: 'alpha', plan: 'p1', taskId: 's1' }, effect), { code: 'LATTICE_OWNER_TASK_REFUSED' })
  await assert.rejects(core.link({ projectId: 'alpha', plan: 'p1', taskId: 'nope' }, effect), { code: 'LATTICE_OWNER_TASK_REFUSED' })
  assert.equal((await core.link({ projectId: 'alpha', plan: 'p1', taskId: 't1' }, effect)).linked, true)
  assert.equal((await core.link({ projectId: 'alpha', plan: 'p1', taskId: 't1' }, effect)).linked, true, 'idempotent')
  // The Owner actor (0.119.0+): a decision is its own plan approval-k-<id> made by a final-only backchain draft, then the edge to the waiting task, then the answer.
  const decPlan = 'approval-k-first'
  const draft = { schema: 'lattice.plan_draft.v1', project_id: 'alpha', plan_key: decPlan, goal: { purpose: 'p', outcome: 'o', acceptance: 'a' },
    final: { task: { kind: 'task', purpose: 'the waiting successors can resume once the Owner has answered', task_id: 'decide', title: 'decide', lane: 'approval-box', design_memo: 'the decision', done: 'answered' }, result: { capability: 'c', acceptance: 'a' } }, steps: [], observations: [] }
  const made = await owner(['plan', 'backchain', '--json'], draft)
  assert.equal(made.exitCode, 0, made.stderr)
  const edge = await owner(['todo', 'predecessor', 'add', '--plan', 'p1', '--task', 's1', '--after', `${decPlan}/decide`, '--reason', 'waits for the answer'])
  assert.equal(edge.exitCode, 0, edge.stderr)
  const started = await owner(['todo', 'start', '--plan', decPlan, '--task', 'decide'])
  assert.equal(started.exitCode, 0, started.stderr)
  assert.equal((await owner(['todo', 'start', '--plan', 'p1', '--task', 't1'])).exitCode, 0, 'a linked card')
  await assert.rejects(owner(['todo', 'start', '--plan', 'p1', '--task', 's1']), { code: 'LATTICE_OWNER_TASK_REFUSED' })
  const chart = await core.chart({ projectId: 'alpha' }, effect)
  assert.ok(chart.edges.some(item => item.from === `${decPlan}/decide` && item.to === 'p1/s1' && item.waiting), 'edges carry <plan>/<task> ids')
  assert.deepEqual(chart.cards.find(card => card.id === `${decPlan}/decide`)?.lane, 'approval-box')
})

const OP = '0b0f6f1e-65d9-4a53-9b0e-3f4d5a6b7c8d'
test('L20 protocol: ownerTask identity comes as a pair; receipt and link-state requests and results are strict', () => {
  const context = { generation: 'g1' }, base = { projectId: 'alpha', args: ['todo', 'start'], input: null }
  validateLatticeRequest('ownerTask', { ...base, operationId: OP, invocationId: 'inv-1' }, context)
  validateLatticeRequest('ownerTask', base, context)
  for (const bad of [{ operationId: OP }, { invocationId: 'inv-1' }, { operationId: 'not-a-uuid', invocationId: 'i' }, { operationId: OP, invocationId: '' }, { operationId: OP, invocationId: 'a b' }]) {
    assert.throws(() => validateLatticeRequest('ownerTask', { ...base, ...bad }, context), { code: 'LATTICE_INVALID' })
  }
  validateLatticeRequest('ownerTaskReceipt', { projectId: 'alpha', operationId: OP }, context)
  assert.throws(() => validateLatticeRequest('ownerTaskReceipt', { projectId: 'alpha', operationId: OP, invocationId: 'x' }, context), { code: 'LATTICE_INVALID' })
  validateLatticeRequest('ownerLinkState', { projectId: 'alpha', plan: 'p1', taskId: 't1' }, context)
  validateLatticeResult('ownerTaskReceipt', { projectId: 'alpha', operationId: OP, invocationId: null, outcome: 'unknown', receipt: null })
  assert.throws(() => validateLatticeResult('ownerTaskReceipt', { projectId: 'alpha', operationId: OP, invocationId: null, outcome: 'applied', receipt: null }))
  validateLatticeResult('ownerLinkState', { projectId: 'alpha', plan: 'p1', taskId: 't1', state: 'absent' })
  assert.throws(() => validateLatticeResult('ownerLinkState', { projectId: 'alpha', plan: 'p1', taskId: 't1', state: 'asked' }))
})

test('L20 child: identity goes to the CLI only as environment; receipt lookup sends only the operation id; link state reads the record', async () => {
  const runs = [], record = { 'alpha/p1/t1': { status: 'linked' }, 'alpha/p1/t2': { status: 'asked' } }
  const receipt = { schema: 'lattice.operation_receipt.v1', projectId: 'alpha', operationId: OP, invocationId: 'inv-1', status: 'committed', reference: null, requiredEffects: [], completedEffects: [] }
  const cli = { coordinator: async () => ({ state: 'absent' }), readOwnerRecord: async () => record, exists: async () => true, sources: async () => new Map(), list: async () => [],
    run: async call => (runs.push(call), { exitCode: 0, stdout: call.args[1] === 'operation' ? JSON.stringify(receipt) : '{}', stderr: '' }) }
  const core = createLatticeCore({ cli, log: () => {} }), effect = async () => ({ turns: {} })
  await core.ownerTask({ projectId: 'alpha', args: ['todo', 'start', '--plan', 'approval-box', '--task', dec], input: null, operationId: OP, invocationId: 'inv-1' }, effect)
  const write = runs.find(call => call.args[1] === 'start')
  assert.deepEqual([write.env.LATTICE_SEAT_ID, write.env.LATTICE_OPERATION_ID, write.env.LATTICE_INVOCATION_ID], ['owner', OP, 'inv-1'])
  assert.ok(!write.args.some(arg => arg.includes(OP) || arg.includes('inv-1')), 'never in argv')
  await core.ownerTask({ projectId: 'alpha', args: ['todo', 'start', '--plan', 'approval-box', '--task', dec], input: null }, effect)
  assert.equal(runs.at(-1).env.LATTICE_OPERATION_ID, undefined, 'a caller without identity keeps the old call')
  const found = await core.ownerTaskReceipt({ projectId: 'alpha', operationId: OP })
  const read = runs.at(-1)
  assert.deepEqual(read.args, ['todo', 'operation', 'show', '--json'])
  assert.deepEqual([read.env.LATTICE_SEAT_ID, read.env.LATTICE_OPERATION_ID, read.env.LATTICE_INVOCATION_ID], ['owner', OP, undefined])
  assert.deepEqual([found.outcome, found.invocationId, found.receipt.status], ['committed', 'inv-1', 'committed'])
  validateLatticeResult('ownerTaskReceipt', found)
  cli.exists = async () => false
  const before = runs.length
  assert.deepEqual(await core.ownerTaskReceipt({ projectId: 'alpha', operationId: OP }), { projectId: 'alpha', operationId: OP, invocationId: null, outcome: 'unknown', receipt: null })
  assert.equal(runs.length, before, 'a missing chart is never created or run')
  cli.exists = async () => true
  cli.run = async () => ({ exitCode: 2, stdout: '', stderr: 'x' })
  await assert.rejects(core.ownerTaskReceipt({ projectId: 'alpha', operationId: OP }), { code: 'LATTICE_UNAVAILABLE' })
  const state = taskId => core.ownerLinkState({ projectId: 'alpha', plan: 'p1', taskId })
  assert.deepEqual([(await state('t1')).state, (await state('t2')).state, (await state('t3')).state], ['linked', 'unknown', 'absent'])
})

const bin126 = process.env.LATTICE_TEST_BIN ?? bin
test('real Lattice 0.127.0: an operation replays without a second write, a changed input collides, lookup reports it', { skip: !existsSync(bin126) && 'lattice not installed' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'lattice-l20-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const cli = createLatticeCli({ bin: bin126, chartsRoot: join(root, 'charts'), home: join(root, 'home'), stateDir: join(root, 'state') })
  const core = createLatticeCore({ cli, log: () => {} })
  const effect = async method => method === 'members.list' ? { members: [] } : { turns: {} }
  const draft = { schema: 'lattice.plan_draft.v1', project_id: 'alpha', plan_key: 'approval-k-abc123', goal: { purpose: 'p', outcome: 'o', acceptance: 'a' },
    final: { task: { kind: 'task', purpose: 'the waiting successors can resume once the Owner has answered', task_id: 'decide', title: 'decide', lane: 'approval-box', design_memo: 'm', done: 'd' }, result: { capability: 'c', acceptance: 'a' } }, steps: [], observations: [] }
  const ask = (input, ids) => core.ownerTask({ projectId: 'alpha', args: ['plan', 'backchain', '--json'], input, ...ids }, effect)
  const ids = { operationId: OP, invocationId: 'inv-1' }
  const lookup = () => core.ownerTaskReceipt({ projectId: 'alpha', operationId: OP })
  assert.equal((await lookup()).outcome, 'unknown', 'no chart yet')
  const first = await ask(draft, ids)
  assert.equal(first.exitCode, 0, first.stderr)
  const found = await lookup()
  assert.deepEqual([found.outcome, found.invocationId], ['committed', 'inv-1'])
  validateLatticeResult('ownerTaskReceipt', found)
  const replay = await ask(draft, { operationId: OP, invocationId: 'inv-2' })
  assert.equal(replay.result?.schema, 'lattice.operation_receipt.v1', 'replay answers the receipt, no second write')
  const changed = await ask({ ...draft, goal: { ...draft.goal, purpose: 'other' } }, ids)
  assert.equal(changed.result?.status, 'collision')
  assert.equal((await lookup()).invocationId, 'inv-1', 'the original binding stays')
})

test('F10c: only `todo phase close-unaudited` of phase main on an approval-k decision plan is allowed', () => {
  const close = (plan, phase = 'main', verb = 'close-unaudited') => ['todo', 'phase', verb, '--plan', plan, '--phase', phase, '--reason', 'r']
  ownerTaskCheck(close('approval-k-abc'), null, () => false)
  for (const bad of [close('approval-box'), close('bellteam'), close('approval-k-abc', 'other'), close('approval-k-abc', 'main', 'accept'), [...close('approval-k-abc'), '--message', 'x']]) assert.throws(() => ownerTaskCheck(bad, null, () => false), { code: 'LATTICE_OWNER_TASK_REFUSED' })
})
