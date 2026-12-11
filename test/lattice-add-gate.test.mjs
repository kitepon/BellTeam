import assert from 'node:assert/strict'
import test from 'node:test'

import { createAddGate, ADD_CHECK_CODE, START_CHECK_CODE } from '../src/lattice/add-gate.mjs'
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

test('the tool description names both two-step owner checks', () => {
  assert.match(latticeTools[0].description, /plan create \/ plan revise \/ plan backchain/u)
  assert.match(latticeTools[0].description, /TODO_ADD_OWNER_CHECK_REQUIRED/u)
  assert.match(latticeTools[0].description, /TODO_START_OWNER_CHECK_REQUIRED/u)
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
