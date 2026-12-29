import assert from 'node:assert/strict'
import test from 'node:test'

import { createAddGate, openAddGate, ADD_CHECK_CODE, START_CHECK_CODE, DONE_ROOT_CAUSE_CODE, TASK_KIND_CODE, READ_ARM_TTL_MS } from '../src/lattice/add-gate.mjs'
import { latticeToolHandlers, latticeTools } from '../src/lattice/mcp.mjs'
import { OWNER_SKILL, OWNER_SKILL_PATH } from '../src/conversation/send-gate.mjs'

const registry = new Map([
  ['bot-a', { id: 'bot-a', name: 'A' }],
  ['bot-b', { id: 'bot-b', name: 'B', jobTitle: { id: 'general', name: '一般' }, assignment: '開発', role: '開発担当' }],
  ['bot-c', { id: 'bot-c', name: 'C', position: '試験', role: '試験担当' }],
  ['bot-r', { id: 'bot-r', name: 'R', terminalId: 'mac', projectRoot: '/Users/q/BellTeam/bots/bot-r' }],
])
const setup = (answer = { exitCode: 0, result: {} }, cards = null) => {
  const runs = [], dry = []
  const addGate = createAddGate()
  const lattice = {
    ...(cards !== null && { chart: async projectId => ({ projectId, state: 'verified', cards }) }),
    // The B1 dry run of a refused first publish is a read: it is kept apart so the gate tests still count real runs.
    run: async params => { if (params.args.at(-1) === '--dry-run') dry.push(params.args); else if (params.args[1] !== 'show') runs.push(params.args); return typeof answer === 'function' ? answer(params) : answer },
  }
  const call = (args, input, from = 'bot-a', project = 'p') => latticeToolHandlers.lattice({ lattice, from, registry, addGate, args: { project, args, ...(input && { input }) } })
  return { runs, dry, call }
}
const publish = ['plan', 'backchain', '--json']
const draft = (...lanes) => ({ schema: 'lattice.plan_draft.v1', steps: lanes.map((lane, i) => ({ before: 't0', task: { task_id: `t${i + 1}`, kind: 'task', lane } })) })
const planInput = (...lanes) => ({ schema: 'lattice.plan_create_input.v5', plan_key: 'p1', tasks: lanes.map((lane, i) => ({ task_id: `t${i + 1}`, kind: 'task', lane })) })

test('plan create / revise / backchain refuse a task without kind "task" | "bug" before anything runs, and spend no owner pass', async () => {
  const { runs, call } = setup()
  const noKind = { ...planInput('bot-b'), tasks: [{ task_id: 't1', lane: 'bot-b' }, { task_id: 't2', kind: '', lane: 'bot-b' }, { task_id: 't3', kind: 'bug' }] }
  await assert.rejects(call(['plan', 'create', '--json'], noKind), error => error.code === TASK_KIND_CODE && error.message.includes('tasks[0] (t1)') && error.message.includes('tasks[1] (t2)') && !error.message.includes('t3'))
  await assert.rejects(call(['plan', 'revise', '--dry-run', '--json'], { tasks: [{ task_id: 't1', kind: 'epic' }] }), { code: TASK_KIND_CODE })
  await assert.rejects(call(publish, { final: { task: { task_id: 'f' } }, steps: [{ task: { task_id: 's1', kind: 'task' } }, { task: { task_id: 's2' } }] }), error => error.code === TASK_KIND_CODE && error.message.includes('final.task (f)') && error.message.includes('steps[1].task (s2)'))
  assert.equal(runs.length, 0)
  await assert.rejects(call(publish, draft('bot-b')), { code: ADD_CHECK_CODE })
  await call(['plan', 'backchain', '--template', '--json'])
  await call(['plan', 'create', '--json'], { tasks: [{ task_id: 'a', kind: 'bug' }, { task_id: 'b', kind: 'task' }] })
  assert.equal(runs.length, 2)
})

test('first plan backchain publish naming a lane Bot is refused and runs nothing, the next one runs, the pass is spent', async () => {
  const { runs, call } = setup()
  await assert.rejects(call(publish, draft('bot-b')), error =>
    error.code === ADD_CHECK_CODE
    && error.message.includes(OWNER_SKILL)
    && error.message.includes('「B」（一般 / 開発 / 開発担当、bot-b）')
    && !error.message.includes('coordinator-guidance'))
  assert.equal(runs.length, 0)
  await call(publish, draft('bot-b'))
  assert.equal(runs.length, 1)
  await assert.rejects(call(publish, draft('bot-b')), { code: ADD_CHECK_CODE })
})

test('plan create, plan revise, and plan backchain final.task.lane are gated identically', async () => {
  const { runs, call } = setup()
  await assert.rejects(call(['plan', 'create', '--json'], planInput('bot-b')), { code: ADD_CHECK_CODE })
  assert.equal(runs.length, 0)
  await call(['plan', 'create', '--json'], planInput('bot-b'))
  assert.equal(runs.length, 1)

  await assert.rejects(call(['plan', 'revise', '--plan', 'p1', '--json'], planInput('bot-c')), error =>
    error.code === ADD_CHECK_CODE && error.message.includes('「C」（試験 / 試験担当、bot-c）'))
  await call(['plan', 'revise', '--plan', 'p1', '--json'], planInput('bot-c'))
  assert.equal(runs.length, 2)

  const finalOnly = { schema: 'lattice.plan_draft.v1', final: { task: { task_id: 't0', kind: 'task', lane: 'bot-b' } }, steps: [] }
  await assert.rejects(call(publish, finalOnly), { code: ADD_CHECK_CODE })
  await call(publish, finalOnly)
  assert.equal(runs.length, 3)
})

test('each (caller, lane Bot) pair is judged on its own; one refusal names every unarmed Bot of the write', async () => {
  const { runs, call } = setup()
  await assert.rejects(call(publish, draft('bot-b', 'bot-c', 'bot-b')), error => error.message.includes('bot-b') && error.message.includes('bot-c'))
  await assert.rejects(call(publish, draft('bot-b'), 'bot-c'), { code: ADD_CHECK_CODE })
  await assert.rejects(call(publish, draft('bot-b', 'bot-a')), { code: ADD_CHECK_CODE }) // bot-a is new to this caller's write
  await call(publish, draft('bot-b', 'bot-a'))
  assert.equal(runs.length, 1)
})

test('todo start is gated per (caller, project, plan, task), checks assign-owner + SECTION diagrams, and keeps pass on Lattice refusal', async () => {
  let code = 2
  const { runs, call } = setup(() => code === 0 ? { exitCode: 0, result: {} } : { exitCode: code, result: { code: 'WITNESS_REQUIRED' } })
  const start = ['todo', 'start', '--plan', 'p1', '--task', 't01']
  await assert.rejects(call(start, null, 'bot-b', 'bellteam'), error =>
    error.code === START_CHECK_CODE
    && error.message.includes('bellteam/p1/t01')
    && error.message.includes(OWNER_SKILL)
    && error.message.includes('SECTION diagrams'))
  assert.equal(runs.length, 0)

  // Lattice refuses (e.g. witness undeclared): the pass is kept so the retry after declaring is not refused twice.
  const refused = await call(start, null, 'bot-b', 'bellteam')
  assert.equal(refused.exitCode, 2)
  assert.equal(runs.length, 1)

  code = 0
  await call(['todo', 'start', '--plan=p1', '--task=t01'], null, 'bot-b', 'bellteam')
  assert.equal(runs.length, 2)

  // Pass was spent on acceptance: another start on the same or a different task/caller requires a fresh check.
  await assert.rejects(call(start, null, 'bot-b', 'bellteam'), { code: START_CHECK_CODE })
  await assert.rejects(call(['todo', 'start', '--plan', 'p1', '--task', 't02'], null, 'bot-b', 'bellteam'), { code: START_CHECK_CODE })
  await assert.rejects(call(start, null, 'bot-c', 'bellteam'), { code: START_CHECK_CODE })
})

test('dry-run, template, non-Bot lanes, incomplete start args, and other commands are not gated', async () => {
  const { runs, call } = setup()
  await call(['plan', 'backchain', '--dry-run', '--json'], draft('bot-b'))
  await call(['plan', 'create', '--dry-run', '--json'], planInput('bot-b'))
  await call(['plan', 'create', '--template', '--json'])
  await call(['plan', 'revise', '--template', '--plan', 'p1', '--json'])
  await call(['plan', 'backchain', '--template', '--plan', 'p', '--json'])
  await call(publish, draft('approval-box', 'owner'))
  await call(['plan', 'create', '--json'], planInput('approval-box'))
  await call(publish, { schema: 'lattice.plan_draft.v1', steps: [{ before: 't0', task: { task_id: 't1', kind: 'task' } }] })
  await call(['todo', 'start', '--help'])
  await call(['todo', 'start', '--plan', 'p1']) // missing --task falls through to Lattice CLI arg check
  await call(['todo', 'note', '--plan', 'p1', '--task', 't01', '--message', 'ok'])
  assert.equal(runs.length, 11)
})

test('a plan write Lattice refuses keeps the pass, and LATTICE_WRITE_PENDING spends it', async () => {
  let pending = false
  const { runs, call } = setup(() => pending ? { exitCode: null, result: { code: 'LATTICE_WRITE_PENDING' } } : { exitCode: 2, result: { code: 'DESIGN_MEMO_REQUIRED' } })
  await assert.rejects(call(['plan', 'create', '--json'], planInput('bot-b')), { code: ADD_CHECK_CODE })
  await call(['plan', 'create', '--json'], planInput('bot-b'))
  pending = true
  await call(['plan', 'create', '--json'], planInput('bot-b'))
  assert.equal(runs.length, 2)
  await assert.rejects(call(['plan', 'create', '--json'], planInput('bot-b')), { code: ADD_CHECK_CODE })
})

test('the tool description names the two-step owner checks, task kind: "bug", and the two-way root-cause gate without 種別: 非バグ', () => {
  assert.match(latticeTools[0].description, /plan create \/ plan revise \/ plan backchain/u)
  assert.match(latticeTools[0].description, /kind: "bug"/u)
  assert.match(latticeTools[0].description, /TODO_ADD_OWNER_CHECK_REQUIRED/u)
  assert.match(latticeTools[0].description, /TODO_START_OWNER_CHECK_REQUIRED/u)
  assert.match(latticeTools[0].description, /TODO_DONE_ROOT_CAUSE_REQUIRED/u)
  assert.doesNotMatch(latticeTools[0].description, /種別: 非バグ/u)
})

test('both refusals name the skill path valid on the caller seat: container path, remote <workspaceRoot> path, container fallback for an unknown caller', async () => {
  const { call } = setup()
  const start = ['todo', 'start', '--plan', 'p1', '--task', 't01']
  await assert.rejects(call(publish, draft('bot-b'), 'bot-r'), error => error.code === ADD_CHECK_CODE && error.message.includes('/Users/q/BellTeam/shared/tools/assign-owner/SKILL.md') && !error.message.includes(OWNER_SKILL_PATH))
  await assert.rejects(call(start, null, 'bot-r'), error => error.code === START_CHECK_CODE && error.message.includes('/Users/q/BellTeam/shared/tools/assign-owner/SKILL.md') && !error.message.includes(OWNER_SKILL_PATH))
  await assert.rejects(call(publish, draft('bot-b'), 'bot-a'), error => error.message.includes(OWNER_SKILL_PATH))
  await assert.rejects(call(start, null, 'bot-unknown'), error => error.message.includes(OWNER_SKILL_PATH))
})

test('accepted rollout/catalog plan create or revise emits a non-blocking 1-line acceptance advisory only when a product-test seat exists and is absent from tasks', async () => {
  const withQa = new Map([
    ...registry,
    ['bot-qa', { id: 'bot-qa', name: 'QA', assignment: '製品試験・事前受入', role: '候補imageの事前受入' }],
  ])
  const addGate = createAddGate()
  const lattice = { run: async () => ({ exitCode: 0, result: { ok: true } }) }
  const runCall = (reg, args, input) => latticeToolHandlers.lattice({ lattice, from: 'bot-a', registry: reg, addGate, args: { project: 'bellteam', args, input } })

  const missingQaPlan = {
    schema: 'lattice.plan_create_input.v5',
    plan_key: 'body-rollout-20261211',
    title: '本番スワップ展開',
    tasks: [{ task_id: 't1', kind: 'task', title: 'update catalog', lane: 'bot-b', owns: ['config/update-catalog.json'] }],
  }
  await assert.rejects(runCall(withQa, ['plan', 'create', '--json'], missingQaPlan), { code: ADD_CHECK_CODE })
  const warned = await runCall(withQa, ['plan', 'create', '--json'], missingQaPlan)
  assert.equal(warned.exitCode, 0)
  assert.match(warned.advisory, /製品試験・受入担当「QA」（bot-qa）/u)

  // Including the QA lane suppresses the advisory.
  const withQaLane = { ...missingQaPlan, tasks: [...missingQaPlan.tasks, { task_id: 't2', kind: 'task', title: '受入試験', lane: 'bot-qa' }] }
  await assert.rejects(runCall(withQa, ['plan', 'create', '--json'], withQaLane), { code: ADD_CHECK_CODE })
  const clean = await runCall(withQa, ['plan', 'create', '--json'], withQaLane)
  assert.equal(clean.advisory, undefined)

  // Standalone workspace with no product-test seat emits no advisory.
  await assert.rejects(runCall(registry, ['plan', 'create', '--json'], missingQaPlan), { code: ADD_CHECK_CODE })
  const standalone = await runCall(registry, ['plan', 'create', '--json'], missingQaPlan)
  assert.equal(standalone.advisory, undefined)
})

test('kind: "bug" todo done refuses missing/unknown root cause and 種別: 非バグ self-escape statelessly, and accepts proven cause regardless of task naming', async () => {
  const cards = [
    { plan: 'plan-create-manifest-cap', taskId: 't01', kind: 'bug', title: 'manifest member 上限撤廃', state: 'in-progress', lane: 'bot-b' },
    { plan: 'sec-214', taskId: 's2', kind: 'bug', title: 'Session rotation', state: 'in-progress', lane: 'bot-b' },
  ]
  const { runs, call } = setup({ exitCode: 0, result: {} }, cards)
  const badNoCause = ['todo', 'done', '--plan', 'plan-create-manifest-cap', '--task', 't01', '--message', 'nullガード追加で解消 PR #355']
  await assert.rejects(call(badNoCause), { code: DONE_ROOT_CAUSE_CODE })
  // Retrying the exact same symptom-only message stays refused (stateless exit gate, not a two-step arm).
  await assert.rejects(call(badNoCause), { code: DONE_ROOT_CAUSE_CODE })
  assert.equal(runs.length, 0)

  for (const invalidMsg of [
    '原因: 不明 / 修正: try-catchで保護 PR #355',
    '原因: 未特定だが一旦リトライ追加',
    'cause: unknown, added fallback default',
    '原因: 再現せず原因は不明のためtimeoutを60sに延長',
    '原因: ok / 修正: https://github.com/kitepon/Lattice/pull/355',
    '種別: 非バグ (自己脱出は廃止済み) / PR #355',
    'scope: non-bug (removed escape hatch)',
  ]) {
    await assert.rejects(
      call(['todo', 'done', '--plan', 'plan-create-manifest-cap', '--task', 't01', '--message', invalidMsg]),
      { code: DONE_ROOT_CAUSE_CODE },
    )
  }
  assert.equal(runs.length, 0)

  await call([
    'todo', 'done', '--plan', 'plan-create-manifest-cap', '--task', 't01',
    '--message', '原因: closed planもmanifestに残る仕様に対してvalidateTodoManifestが256上限を持っていた / 修正: PR #355',
  ])
  await call([
    'todo', 'done', '--plan=sec-214', '--task=s2',
    '--message=cause: token refresh raced with concurrent logout clearing session key in auth.mjs#refresh / fix: PR #63',
  ])
  assert.equal(runs.length, 2)
})

test('emergency first-aid (止血 / mitigation) on kind: "bug" requires an existing open kind: "bug" follow-up root-cause task', async () => {
  const cards = [
    { plan: 'inc-900', taskId: 't01', kind: 'bug', title: '本番クラッシュ止血', state: 'in-progress', lane: 'bot-b' },
    { plan: 'inc-900', taskId: 't02-root', kind: 'bug', title: '根本原因特定と止血ガード撤去', state: 'pending', lane: 'bot-b' },
    { plan: 'inc-900', taskId: 't03-closed', kind: 'bug', title: '旧調査', state: 'done', lane: 'bot-b' },
    { plan: 'inc-900', taskId: 't04-normal', title: '非バグ検収タスク', state: 'pending', lane: 'bot-c' },
  ]
  const { runs, call } = setup({ exitCode: 0, result: {} }, cards)
  const done = message => call(['todo', 'done', '--plan', 'inc-900', '--task', 't01', '--message', message], null, 'bot-b', 'yui')

  // Missing follow-up task label -> refused
  await assert.rejects(done('止血: nullチェックで本番500を即時停止 PR #49'), { code: DONE_ROOT_CAUSE_CODE })
  // Self-referencing follow-up -> refused
  await assert.rejects(done('止血: nullチェックで本番500を即時停止 / 根治工程: inc-900/t01'), { code: DONE_ROOT_CAUSE_CODE })
  // Non-existent follow-up task on chart -> refused
  await assert.rejects(done('止血: nullチェックで本番500を即時停止 / 根治工程: inc-900/t99-missing'), { code: DONE_ROOT_CAUSE_CODE })
  // Already-closed follow-up task on chart -> refused
  await assert.rejects(done('止血: nullチェックで本番500を即時停止 / 根治工程: inc-900/t03-closed'), { code: DONE_ROOT_CAUSE_CODE })
  // Follow-up task without kind: "bug" -> refused (cannot launder a bug into a normal task)
  await assert.rejects(done('止血: nullチェックで本番500を即時停止 / 根治工程: inc-900/t04-normal'), { code: DONE_ROOT_CAUSE_CODE })
  assert.equal(runs.length, 0)

  // Open kind: "bug" follow-up task on chart -> accepted
  await done('止血: nullチェックで本番500を即時停止（現時点で原因不明） PR #49 / 根治工程: inc-900/t02-root')
  await done('mitigation: temporary guard on nil payload / followup: t02-root')
  assert.equal(runs.length, 2)
})

test('tasks without kind: "bug" pass cleanly regardless of fix/bug words in IDs or titles, failed reads preserve the open task, and openAddGate bypasses', async () => {
  const cards = [
    { plan: 'docs-20261212', taskId: 'fix-typo', title: 'エラー文言の誤字修正', state: 'in-progress', lane: 'bot-b' },
    { plan: 'bug-900', taskId: 't01-triage', title: '担当特定', state: 'in-progress', lane: 'bot-b' },
    { plan: 'bug-900', taskId: 't02', kind: 'bug', title: '本体修正', state: 'in-progress', lane: 'bot-b' },
  ]
  const runs = []
  let failChart = false
  const addGate = createAddGate()
  const lattice = {
    chart: async projectId => { if (failChart) throw new Error('LATTICE_UNAVAILABLE'); return { projectId, state: 'verified', cards } },
    run: async params => { if (params.args[1] !== 'show') runs.push(params.args); return { exitCode: 0, result: {} } },
  }
  const call = (plan, task, message, gate = addGate) => latticeToolHandlers.lattice({
    lattice, from: 'bot-b', registry, addGate: gate,
    args: { project: 'yui', args: ['todo', 'done', '--plan', plan, '--task', task, '-m', message] },
  })

  // Normal tasks (no kind: 'bug') close directly without 種別: 非バグ even if named fix-typo or inside bug-900.
  await call('docs-20261212', 'fix-typo', 'READMEの誤字修正 PR #51')
  await call('bug-900', 't01-triage', '担当を特定して引渡し')

  // Structured kind: 'bug' task in the same plan is gated.
  await assert.rejects(call('bug-900', 't02', 'PR #52'), { code: DONE_ROOT_CAUSE_CODE })
  await call('bug-900', 't02', '原因: 競合ロック解放漏れで再試行時にデッドロックしていた / 修正: PR #52')

  await assert.rejects(call('bug-900', 'missing', 'PR #53'), { code: 'LATTICE_UNAVAILABLE' })
  failChart = true
  await assert.rejects(call('bug-900', 't02', 'PR #53'), /LATTICE_UNAVAILABLE/)
  await call('bug-900', 't02', 'PR #54', openAddGate)
  assert.equal(runs.length, 4)
})

test('first aid verifies the named chart even when a local bug has the same ID', async () => {
  const card = { plan: 'p', taskId: 'root', kind: 'bug', state: 'pending' }
  const local = { projectId: 'a', state: 'verified', cards: [card, { ...card, taskId: 'fix' }, { ...card, plan: 'b', taskId: 'p' }] }
  const remote = { projectId: 'b', state: 'verified', cards: [card] }
  let runs = 0
  const done = (snapshot, ref = 'b/p/root') => latticeToolHandlers.lattice({
    lattice: { chart: async id => id === 'a' ? local : snapshot, run: async params => { if (params?.args?.[1] !== 'show') runs++; return { exitCode: 0 } } },
    from: 'bot-a', registry, addGate: createAddGate(),
    args: { project: 'a', args: ['todo', 'done', '--plan', 'p', '--task', 'fix', '-m', 'mitigation: restored backup / followup: ' + ref] },
  })
  for (const cards of [[], [{ ...card, kind: 'task' }], [{ ...card, state: 'done' }], [{ ...card, state: 'retired' }]]) {
    await assert.rejects(done({ ...remote, cards }), { code: DONE_ROOT_CAUSE_CODE })
  }
  for (const ref of ['b/p/root/extra', 'b/p/']) await assert.rejects(done(remote, ref), { code: DONE_ROOT_CAUSE_CODE })
  for (const snapshot of [null, local, { ...remote, state: 'last_verified' }, { ...remote, degraded: ['lattice-read'] }]) {
    await assert.rejects(done(snapshot), { code: 'LATTICE_UNAVAILABLE' })
  }
  assert.equal(runs, 0)
  await done(remote)
  assert.equal(runs, 1)
})

// tool-efficiency t02c
const dryAnswer = params => params.args.at(-1) === '--dry-run' ? { exitCode: 2, result: { code: 'DESIGN_MEMO_REQUIRED', findings: ['t1 has no design_memo'] } } : { exitCode: 0, result: {} }
test('B1: the refused first publish carries the dry-run findings; no write, no name; the gate and the second call are unchanged', async () => {
  const { runs, dry, call } = setup(dryAnswer)
  const input = draft('bot-b')
  await assert.rejects(call(publish, input), error => error.code === ADD_CHECK_CODE && /DESIGN_MEMO_REQUIRED/u.test(error.message) && /何も書き込んでいません/u.test(error.message))
  assert.equal(runs.length, 0)
  assert.deepEqual(dry, [[...publish, '--dry-run']])
  await call(publish, input)
  assert.equal(runs.length, 1)
  assert.equal(dry.length, 1, 'the second call runs once, with no dry run')
})

test('B1: a gemini-web caller, a dry-run call and other commands get no dry run; a failed dry run adds nothing', async () => {
  const web = new Map([['bot-w', { id: 'bot-w', name: 'W', harness: 'gemini-web' }], ['bot-b', registry.get('bot-b')]])
  const dry = []
  const lattice = { run: async params => { if (params.args.at(-1) === '--dry-run') { dry.push(params.args); throw new Error('down') } return { exitCode: 0, result: {} } } }
  const call = (from, args) => latticeToolHandlers.lattice({ lattice, from, registry: web, addGate: createAddGate(), args: { project: 'p', args, input: draft('bot-b') } })
  await assert.rejects(call('bot-w', publish), { code: ADD_CHECK_CODE })
  assert.equal(dry.length, 0)
  await assert.rejects(call('bot-a', ['plan', 'revise', '--json']), { code: ADD_CHECK_CODE })
  assert.equal(dry.length, 0)
  await assert.rejects(call('bot-a', ['plan', 'create', '--json']), { code: ADD_CHECK_CODE })
  assert.equal(dry.length, 0, 'plan create has no --dry-run')
  await assert.rejects(call('bot-b', publish), error => error.code === ADD_CHECK_CODE && !/dry-run/u.test(error.message))
  assert.equal(dry.length, 1)
})

test('B2: the first todo start refusal carries the task card; an unreadable memo adds nothing; the second call still starts', async () => {
  const cards = [{ plan: 'p1', taskId: 't1', title: 'Do it', lane: 'bot-a', kind: 'bug', doneCondition: 'it works', designMemo: 'm'.repeat(2000) }]
  const { runs, call } = setup({ exitCode: 0, result: {} }, cards)
  const start = ['todo', 'start', '--plan', 'p1', '--task', 't1']
  await assert.rejects(call(start), error => error.code === START_CHECK_CODE && /題「Do it」/u.test(error.message) && /種別 bug/u.test(error.message) && /完了条件: it works/u.test(error.message) && !error.message.includes('m'.repeat(1501)))
  assert.equal(runs.length, 0)
  await call(start)
  assert.equal(runs.length, 1)
  const none = setup({ exitCode: 0, result: {} })
  await assert.rejects(none.call(start), error => error.code === START_CHECK_CODE && !/着手する工程/u.test(error.message))
  // A memo that does not answer in time adds nothing and does not hold the refusal (d0a42588).
  const stuck = { chart: () => new Promise(() => {}) }
  await assert.rejects(latticeToolHandlers.lattice({ lattice: stuck, from: 'bot-a', registry, addGate: createAddGate(), cardWaitMs: 10, args: { project: 'p', args: start } }),
    error => error.code === START_CHECK_CODE && !/着手する工程/u.test(error.message))
})

test('C6: todo done reads the task once; a task or a recorded cause never reads the chart; a bug is checked against that one card; first aid re-checks the chart; a failed show falls to the chart', async () => {
  const shows = [], charts = []
  const make = info => ({ chart: async projectId => { charts.push(projectId); return { projectId, state: 'verified', cards: [{ plan: 'p1', taskId: 't1', kind: 'bug', state: 'in-progress' }, { plan: 'p1', taskId: 'fix', kind: 'bug', state: 'pending' }] } },
    run: async params => { if (params.args[1] === 'show') { shows.push(1); if (info === 'down') throw new Error('x'); return { exitCode: 0, result: info } } return { exitCode: 0, result: {} } } })
  const done = (info, message) => latticeToolHandlers.lattice({ lattice: make(info), from: 'bot-a', registry, addGate: createAddGate(), args: { project: 'p', args: ['todo', 'done', '--plan', 'p1', '--task', 't1', '--message', message] } })
  await done({ task_kind: 'task', has_cause: false }, 'ok')
  await done({ task_kind: 'bug', has_cause: true }, 'ok')
  assert.equal(charts.length, 0)
  await done({ task_kind: 'bug', has_cause: false }, '原因: the input arrives before the state is written')
  assert.equal(charts.length, 0, 'a stated cause needs only the one card')
  await assert.rejects(done({ task_kind: 'bug', has_cause: false }, 'fixed it'), { code: DONE_ROOT_CAUSE_CODE })
  assert.equal(charts.length, 1, 'a refusal is re-checked against the chart (fail-closed)')
  charts.length = 0
  await done({ task_kind: 'bug', has_cause: false }, '止血: temporary stopgap / 根治工程: fix')
  assert.equal(charts.length, 1, 'first aid needs the follow-up card from the chart')
  charts.length = 0
  await assert.rejects(done('down', 'fixed it'), { code: DONE_ROOT_CAUSE_CODE })
  assert.equal(charts.length, 1)
})

test('todo done on a task, plan or chart that is not there gets Lattice\'s own refusal, not LATTICE_UNAVAILABLE', async () => {
  for (const code of ['NOTE_TASK_NOT_FOUND', 'PLAN_NOT_FOUND', 'CHART_NOT_FOUND']) {
    const lattice = { chart: async () => { throw new Error('not read') }, run: async params => ({ exitCode: 1, result: { code: params.args[1] === 'show' ? code : 'TASK_NOT_FOUND' } }) }
    const out = await latticeToolHandlers.lattice({ lattice, from: 'bot-a', registry, addGate: createAddGate(), args: { project: 'p', args: ['todo', 'done', '--plan', 'p1', '--task', 'nope'] } })
    assert.equal(out.result.code, 'TASK_NOT_FOUND')
  }
})

test('C5: the tool description states the process-wait / schedule rule once and keeps every form', () => {
  const text = latticeTools[0].description
  assert.equal(text.split('start_process_wait').length - 1, 1)
  assert.equal(text.split('数分〜数十分で終わる外部の待ち').length - 1, 1)
  for (const word of ['set_schedule', 'checkAfterMinutes', 'extend_process_wait', 'cancel_process_wait', 'todo retract', 'gh run watch --exit-status', 'command="true"']) assert.ok(text.includes(word), word)
})

test('Read-to-Arm: a successful seat todo show passes the first todo start; unread, failed and fork reads do not', async () => {
  const start = ['todo', 'start', '--plan', 'p1', '--task', 't1'], show = ['todo', 'show', '--plan=p1', '--task', 't1', '--json']
  const run = async (answer, fork, args = show) => {
    const addGate = createAddGate()
    const lattice = { run: async () => answer }
    const call = a => latticeToolHandlers.lattice({ lattice, from: 'bot-a', registry, addGate, fork, args: { project: 'p', args: a } })
    await call(args)
    return call(start)
  }
  assert.deepEqual(await run({ exitCode: 0 }, false), { exitCode: 0 })
  await assert.rejects(run({ exitCode: 1 }, false), { code: START_CHECK_CODE })
  await assert.rejects(run({ exitCode: 0 }, true), { code: START_CHECK_CODE })
  await assert.rejects(run({ exitCode: 0 }, false, ['todo', 'note', '--plan', 'p1', '--task', 't1']), { code: START_CHECK_CODE })
  await assert.rejects(run({ exitCode: 0 }, false, [...show, '--help']), { code: START_CHECK_CODE })
})

test('Read-to-Arm: armRead passes exactly the read lanes, expires after 30 min, and never shortens a refusal pass', () => {
  let now = 0
  const gate = createAddGate({ clock: () => now }), b = registry.get('bot-b'), c = registry.get('bot-c')
  gate.armRead('bot-a', ['bot-b'])
  gate.armRead('bot-a', undefined)
  assert.throws(() => gate.admit('bot-x', [b]), { code: ADD_CHECK_CODE }) // another caller
  now = READ_ARM_TTL_MS - 1
  gate.admit('bot-a', [b])() // passes, consumed
  assert.throws(() => gate.admit('bot-a', [b]), { code: ADD_CHECK_CODE }) // now refusal-armed
  gate.armRead('bot-a', ['bot-b'])
  now += READ_ARM_TTL_MS * 10
  gate.admit('bot-a', [b]) // refusal pass has no expiry
  gate.armRead('bot-a', ['bot-c'])
  now += READ_ARM_TTL_MS
  assert.throws(() => gate.admit('bot-a', [c]), { code: ADD_CHECK_CODE })
})

test('input as a JSON string reaches every gate and the run as the same object as a plain object; anything else is LATTICE_INVALID before anything runs', async () => {
  const seen = []
  const lattice = { run: async params => { seen.push(params.input); return { exitCode: 0, result: {} } } }
  const call = input => latticeToolHandlers.lattice({ lattice, from: 'bot-a', registry, addGate: createAddGate(), args: { project: 'p', args: ['plan', 'create', '--dry-run', '--json'], input } })
  const value = { tasks: [{ task_id: 't1', kind: 'task' }] }, args = JSON.stringify(value)
  await call(value); await call(args)
  assert.deepEqual(seen, [value, value])
  await assert.rejects(call(JSON.stringify({ tasks: [{ task_id: 't1' }] })), { code: TASK_KIND_CODE })
  for (const bad of ['{"tasks":', '[1]', '"x"', 'null', '12', [1], 5, false]) await assert.rejects(call(bad), { code: 'LATTICE_INVALID', status: 400 }, String(bad))
  assert.equal(seen.length, 2)
  assert.deepEqual(latticeTools[0].inputSchema.properties.input.anyOf.map(branch => branch.type), ['object', 'string'])
})

test('a JSON-string draft meets the owner gate like an object draft', async () => {
  const { runs, call } = setup()
  await assert.rejects(call(publish, JSON.stringify(draft('bot-b'))), { code: ADD_CHECK_CODE })
  await call(publish, JSON.stringify(draft('bot-b')))
  assert.deepEqual(runs, [publish])
})
