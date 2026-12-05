import assert from 'node:assert/strict'
import test from 'node:test'

import { createAddGate, ADD_CHECK_CODE } from '../src/lattice/add-gate.mjs'
import { latticeToolHandlers, latticeTools } from '../src/lattice/mcp.mjs'
import { OWNER_SKILL } from '../src/conversation/send-gate.mjs'

const registry = new Map([
  ['bot-a', { id: 'bot-a', name: 'A' }],
  ['bot-b', { id: 'bot-b', name: 'B', position: '開発', role: '開発担当' }],
  ['bot-c', { id: 'bot-c', name: 'C' }],
])
const setup = (answer = { exitCode: 0, result: {} }) => {
  const runs = []
  const addGate = createAddGate()
  const lattice = { run: async params => { runs.push(params.args); return answer } }
  const call = (args, input, from = 'bot-a') => latticeToolHandlers.lattice({ lattice, from, registry, addGate, args: { project: 'p', args, ...(input && { input }) } })
  return { runs, call }
}
const publish = ['plan', 'backchain', '--plan', 'p', '--json']
const draft = (...lanes) => ({ schema: 'lattice.plan_draft.v1', steps: lanes.map((lane, i) => ({ before: 't0', task: { task_id: `t${i + 1}`, lane } })) })

test('first draft publish naming a lane Bot is refused and runs nothing, the next one runs, the pass is spent', async () => {
  const { runs, call } = setup()
  await assert.rejects(call(publish, draft('bot-b')), error => error.code === ADD_CHECK_CODE && error.message.includes(OWNER_SKILL) && error.message.includes('「B」（開発 / 開発担当、bot-b）'))
  assert.equal(runs.length, 0)
  await call(publish, draft('bot-b'))
  assert.equal(runs.length, 1)
  await assert.rejects(call(publish, draft('bot-b')), { code: ADD_CHECK_CODE })
})

test('each (caller, lane Bot) pair is judged on its own; one refusal names every unarmed Bot of the draft', async () => {
  const { runs, call } = setup()
  await assert.rejects(call(publish, draft('bot-b', 'bot-c', 'bot-b')), error => error.message.includes('bot-b') && error.message.includes('bot-c'))
  await assert.rejects(call(publish, draft('bot-b'), 'bot-c'), { code: ADD_CHECK_CODE })
  await assert.rejects(call(publish, draft('bot-b', 'bot-a')), { code: ADD_CHECK_CODE }) // bot-a is new to this caller's draft
  await call(publish, draft('bot-b', 'bot-a'))
  assert.equal(runs.length, 1)
})

test('dry-run, template, other lanes and other commands are not gated', async () => {
  const { runs, call } = setup()
  await call([...publish, '--dry-run'], draft('bot-b'))
  await call(['plan', 'backchain', '--template', '--plan', 'p', '--json'])
  await call(publish, draft('approval-box', 'owner'))
  await call(publish, { schema: 'lattice.plan_draft.v1', steps: [{ before: 't0', task: { task_id: 't1' } }] })
  await call(['todo', 'start', '--plan', 'p', '--task', 't', '--lane', 'bot-b'])
  assert.equal(runs.length, 5)
})

test('a draft Lattice refuses keeps the pass', async () => {
  const { runs, call } = setup({ exitCode: 2, result: { code: 'DESIGN_MEMO_REQUIRED' } })
  await assert.rejects(call(publish, draft('bot-b')), { code: ADD_CHECK_CODE })
  await call(publish, draft('bot-b'))
  await call(publish, draft('bot-b'))
  assert.equal(runs.length, 2)
})

test('the tool description names the draft route and the two-step', () => {
  assert.match(latticeTools[0].description, /plan","backchain","--template/u)
  assert.match(latticeTools[0].description, /TODO_ADD_OWNER_CHECK_REQUIRED/u)
})
