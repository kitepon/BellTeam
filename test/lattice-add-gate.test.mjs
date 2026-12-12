import assert from 'node:assert/strict'
import test from 'node:test'

import { createAddGate, openAddGate, ADD_CHECK_CODE, START_CHECK_CODE, DONE_ROOT_CAUSE_CODE } from '../src/lattice/add-gate.mjs'
import { latticeToolHandlers, latticeTools } from '../src/lattice/mcp.mjs'
import { OWNER_SKILL, OWNER_SKILL_PATH } from '../src/conversation/send-gate.mjs'

const registry = new Map([
  ['bot-a', { id: 'bot-a', name: 'A' }],
  ['bot-b', { id: 'bot-b', name: 'B', jobTitle: { id: 'general', name: '一般' }, assignment: '開発', role: '開発担当' }],
  ['bot-c', { id: 'bot-c', name: 'C', position: '試験', role: '試験担当' }],
  ['bot-r', { id: 'bot-r', name: 'R', terminalId: 'mac', projectRoot: '/Users/q/BellTeam/bots/bot-r' }],
])
const setup = (answer = { exitCode: 0, result: {} }) => {
  const runs = []
  const addGate = createAddGate()
  const lattice = { run: async params => { runs.push(params.args); return typeof answer === 'function' ? answer(params) : answer } }
  const call = (args, input, from = 'bot-a', project = 'p') => latticeToolHandlers.lattice({ lattice, from, registry, addGate, args: { project, args, ...(input && { input }) } })
  return { runs, call }
}
const publish = ['plan', 'backchain', '--json']
const draft = (...lanes) => ({ schema: 'lattice.plan_draft.v1', steps: lanes.map((lane, i) => ({ before: 't0', task: { task_id: `t${i + 1}`, lane } })) })
const planInput = (...lanes) => ({ schema: 'lattice.plan_create_input.v5', plan_key: 'p1', tasks: lanes.map((lane, i) => ({ task_id: `t${i + 1}`, lane })) })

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

  const finalOnly = { schema: 'lattice.plan_draft.v1', final: { task: { task_id: 't0', lane: 'bot-b' } }, steps: [] }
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
  await call([...publish, '--dry-run'], draft('bot-b'))
  await call(['plan', 'create', '--dry-run', '--json'], planInput('bot-b'))
  await call(['plan', 'create', '--template', '--json'])
  await call(['plan', 'revise', '--template', '--plan', 'p1', '--json'])
  await call(['plan', 'backchain', '--template', '--plan', 'p', '--json'])
  await call(publish, draft('approval-box', 'owner'))
  await call(['plan', 'create', '--json'], planInput('approval-box'))
  await call(publish, { schema: 'lattice.plan_draft.v1', steps: [{ before: 't0', task: { task_id: 't1' } }] })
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

test('the tool description names the two-step owner checks and the bug-fix done root-cause gate', () => {
  assert.match(latticeTools[0].description, /plan create \/ plan revise \/ plan backchain/u)
  assert.match(latticeTools[0].description, /TODO_ADD_OWNER_CHECK_REQUIRED/u)
  assert.match(latticeTools[0].description, /TODO_START_OWNER_CHECK_REQUIRED/u)
  assert.match(latticeTools[0].description, /TODO_DONE_ROOT_CAUSE_REQUIRED/u)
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
    tasks: [{ task_id: 't1', title: 'update catalog', lane: 'bot-b', owns: ['config/update-catalog.json'] }],
  }
  await assert.rejects(runCall(withQa, ['plan', 'create', '--json'], missingQaPlan), { code: ADD_CHECK_CODE })
  const warned = await runCall(withQa, ['plan', 'create', '--json'], missingQaPlan)
  assert.equal(warned.exitCode, 0)
  assert.match(warned.advisory, /製品試験・受入担当「QA」（bot-qa）/u)

  // Including the QA lane suppresses the advisory.
  const withQaLane = { ...missingQaPlan, tasks: [...missingQaPlan.tasks, { task_id: 't2', title: '受入試験', lane: 'bot-qa' }] }
  await assert.rejects(runCall(withQa, ['plan', 'create', '--json'], withQaLane), { code: ADD_CHECK_CODE })
  const clean = await runCall(withQa, ['plan', 'create', '--json'], withQaLane)
  assert.equal(clean.advisory, undefined)

  // Standalone workspace with no product-test seat emits no advisory.
  await assert.rejects(runCall(registry, ['plan', 'create', '--json'], missingQaPlan), { code: ADD_CHECK_CODE })
  const standalone = await runCall(registry, ['plan', 'create', '--json'], missingQaPlan)
  assert.equal(standalone.advisory, undefined)
})

test('bug-fix todo done refuses missing/unknown root cause statelessly (no blind second-call pass) and accepts proven cause', async () => {
  const { runs, call } = setup()
  const badNoCause = ['todo', 'done', '--plan', 'bug-1945911dc8cb-r3', '--task', 't00-kiro-fix', '--message', 'nullガード追加でクラッシュ解消 PR #4056']
  await assert.rejects(call(badNoCause), { code: DONE_ROOT_CAUSE_CODE })
  // Retrying the exact same symptom-only message stays refused (stateless exit gate, not a two-step arm).
  await assert.rejects(call(badNoCause), { code: DONE_ROOT_CAUSE_CODE })
  assert.equal(runs.length, 0)

  for (const unknownMsg of [
    '原因: 不明 / 修正: try-catchで保護 PR #4056',
    '原因: 未特定だが一旦リトライ追加',
    'cause: unknown, added fallback default',
    '原因: 再現せず原因は不明のためtimeoutを60sに延長',
    '原因: ok / 修正: https://github.com/kitepon/BellTeam/pull/4056',
  ]) {
    await assert.rejects(
      call(['todo', 'done', '--plan', 'bug-1945911dc8cb-r3', '--task', 't00-kiro-fix', '--message', unknownMsg]),
      { code: DONE_ROOT_CAUSE_CODE },
    )
  }
  assert.equal(runs.length, 0)

  await call([
    'todo', 'done', '--plan', 'bug-1945911dc8cb-r3', '--task', 't00-kiro-fix',
    '--message', '原因: swap時のquiesce後に旧generationのsessionIdでresumeを呼びAGENT_RESUME_FAILEDが発生 (server.log L412) / 修正: PR #4056 (sha 1234abcd)',
  ])
  await call([
    'todo', 'done', '--plan=hotfix-auth', '--task=t1',
    '--message=cause: token refresh raced with concurrent logout clearing session key in auth.mjs#refresh / fix: PR #92',
  ])
  assert.equal(runs.length, 2)
})

test('emergency first-aid (止血 / mitigation) requires an existing open follow-up root-cause task on the chart', async () => {
  const cards = [
    { plan: 'bug-900', taskId: 't01-fix', title: '本番クラッシュ止血', state: 'in-progress', lane: 'bot-b' },
    { plan: 'bug-900', taskId: 't02-root', title: '根本原因特定と止血ガード撤去', state: 'pending', lane: 'bot-b' },
    { plan: 'bug-900', taskId: 't03-closed', title: '旧調査', state: 'done', lane: 'bot-b' },
  ]
  const runs = []
  const addGate = createAddGate()
  const lattice = {
    chart: async () => ({ state: 'verified', cards }),
    run: async params => { runs.push(params.args); return { exitCode: 0, result: {} } },
  }
  const call = message => latticeToolHandlers.lattice({
    lattice, from: 'bot-b', registry, addGate,
    args: { project: 'yui', args: ['todo', 'done', '--plan', 'bug-900', '--task', 't01-fix', '--message', message] },
  })

  // Missing follow-up task label -> refused
  await assert.rejects(call('止血: nullチェックで本番500を即時停止 PR #49'), { code: DONE_ROOT_CAUSE_CODE })
  // Self-referencing follow-up -> refused
  await assert.rejects(call('止血: nullチェックで本番500を即時停止 / 根治工程: bug-900/t01-fix'), { code: DONE_ROOT_CAUSE_CODE })
  // Non-existent follow-up task on chart -> refused
  await assert.rejects(call('止血: nullチェックで本番500を即時停止 / 根治工程: bug-900/t99-missing'), { code: DONE_ROOT_CAUSE_CODE })
  // Already-closed follow-up task on chart -> refused
  await assert.rejects(call('止血: nullチェックで本番500を即時停止 / 根治工程: bug-900/t03-closed'), { code: DONE_ROOT_CAUSE_CODE })
  assert.equal(runs.length, 0)

  // Open follow-up task on chart (even when root cause is currently unknown) -> accepted!
  await call('止血: nullチェックで本番500を即時停止（現時点で原因不明） PR #49 / 根治工程: bug-900/t02-root')
  // Single-segment task ref within the same plan also resolves to open t02-root
  await call('mitigation: temporary guard on nil payload / followup: t02-root')
  assert.equal(runs.length, 2)
})

test('card-title bug detection, non-fix step exemptions, non-bug self-exit, degraded chart fallback, and openAddGate work cleanly', async () => {
  const cards = [
    { plan: 'yui-106', taskId: 't02', title: '子アカウント削除時の親ホーム消失バグの修正', state: 'in-progress', lane: 'bot-b' },
    { plan: 'yui-106', taskId: 't03', title: '設定画面の文言整理', state: 'in-progress', lane: 'bot-b' },
    { plan: 'bug-900', taskId: 't04', title: 'アンカー成果確認', state: 'in-progress', lane: 'bot-c' },
    { plan: 'bug-900', taskId: 't05', title: '公開決裁', state: 'in-progress', lane: 'approval-box' },
  ]
  const runs = []
  let failChart = false
  const addGate = createAddGate()
  const lattice = {
    chart: async () => { if (failChart) throw new Error('LATTICE_UNAVAILABLE'); return { state: 'verified', cards } },
    run: async params => { runs.push(params.args); return { exitCode: 0, result: {} } },
  }
  const call = (plan, task, message, gate = addGate) => latticeToolHandlers.lattice({
    lattice, from: 'bot-b', registry, addGate: gate,
    args: { project: 'yui', args: ['todo', 'done', '--plan', plan, '--task', task, '-m', message] },
  })

  // Japanese card title naming a bug fix inside a release plan is caught even without bug/fix in ASCII IDs.
  await assert.rejects(call('yui-106', 't02', 'PR #48 マージ完了'), { code: DONE_ROOT_CAUSE_CODE })
  await call('yui-106', 't02', '原因: deleteAccountが共有homeIdの残存親メンバー数を確認せずcascade削除していた / 修正: PR #48')

  // Ordinary feature/UI task in the same plan is untouched.
  await call('yui-106', 't03', 'PR #50 マージ完了')

  // Verification/triage/owner-lane tasks inside a bug-* plan are exempt.
  await call('bug-900', 't01-triage', '担当を特定して引渡し')
  await call('bug-900', 't04', '本番で再現しないことを確認')
  await call('bug-900', 't05', '承認済み')
  await call('approval-k-x57wwk', 'decide', '案Aで承認')

  // Non-bug self-exit (`種別: 非バグ` / `scope: non-bug`) passes when a non-bug task ID contains `fix`.
  await assert.rejects(call('docs-20261211', 'fix-typo', 'READMEの誤字修正'), { code: DONE_ROOT_CAUSE_CODE })
  await call('docs-20261211', 'fix-typo', '種別: 非バグ (README誤字修正) / PR #51')

  // Chart read error falls back to ID matching without crashing non-bug tasks.
  failChart = true
  await call('yui-106', 't03', 'PR #52')
  await assert.rejects(call('bug-900', 't01-fix', 'PR #53'), { code: DONE_ROOT_CAUSE_CODE })

  // openAddGate bypasses all gates for test harnesses that opt out.
  await call('bug-900', 't01-fix', 'PR #53', openAddGate)
  assert.equal(runs.length, 9)
})
