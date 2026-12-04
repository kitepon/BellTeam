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
  const call = (args, from = 'bot-a') => latticeToolHandlers.lattice({ lattice, from, registry, addGate, args: { project: 'p', args } })
  return { runs, call }
}
const add = lane => ['todo', 'add', '--plan', 'p', '--task', 't', '--lane', lane]

test('first todo add for a lane Bot is refused and runs nothing, the next one runs, the pass is spent', async () => {
  const { runs, call } = setup()
  await assert.rejects(call(add('bot-b')), error => error.code === ADD_CHECK_CODE && error.message.includes(OWNER_SKILL) && error.message.includes('「B」（開発 / 開発担当、bot-b）'))
  assert.equal(runs.length, 0)
  await call(add('bot-b'))
  assert.equal(runs.length, 1)
  await assert.rejects(call(add('bot-b')), { code: ADD_CHECK_CODE })
})

test('each (caller, lane Bot) pair is judged on its own; other lanes and commands are not gated', async () => {
  const { runs, call } = setup()
  await assert.rejects(call(add('bot-b')), { code: ADD_CHECK_CODE })
  await assert.rejects(call(add('bot-c')), { code: ADD_CHECK_CODE })
  await assert.rejects(call(add('bot-b'), 'bot-c'), { code: ADD_CHECK_CODE })
  await call(add('approval-box'))
  await call(['todo', 'add', '--plan', 'p', '--task', 't'])
  await call(['todo', 'start', '--plan', 'p', '--task', 't', '--lane', 'bot-b'])
  await call(['todo', 'add', '--plan', 'p', '--lane=bot-c']) // the armed pair runs in the --lane=value form too
  assert.equal(runs.length, 4)
})

test('an add Lattice refuses keeps the pass', async () => {
  const { runs, call } = setup({ exitCode: 2, result: { code: 'DESIGN_MEMO_REQUIRED' } })
  await assert.rejects(call(add('bot-b')), { code: ADD_CHECK_CODE })
  await call(add('bot-b'))
  await call(add('bot-b'))
  assert.equal(runs.length, 2)
})

test('the tool description names the two-step', () => {
  assert.match(latticeTools[0].description, /TODO_ADD_OWNER_CHECK_REQUIRED/u)
})
