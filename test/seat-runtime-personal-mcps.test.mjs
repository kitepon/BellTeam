import test from 'node:test'
import assert from 'node:assert/strict'
import { SeatRuntime } from '../src/seat-runtime.mjs'

// MI-01(a): the personal MCP list crosses uid 1001 -> 1000 only in the stdin JSON of the seat runtime call, never in argv.
test('configureHarnesses and configureMembersHarnesses send personalMcps in stdin; userToolNames asks list-user-tools', async () => {
  const sent = []
  const records = [{ id: 'my-tool', name: 'My tool', transport: 'stdio', command: 'x', env: { K: 'secret-canary' } }]
  const run = async (_program, args, options) => { sent.push({ args, input: JSON.parse(options.input) }); return { stdout: JSON.stringify({ result: [] }), stderr: '' } }
  const runtime = new SeatRuntime({ root: '/r', home: '/h', run, stream: () => {}, personalMcps: () => records })
  const bots = new Map([['a', { id: 'a', project: '/r/bots/a' }]])
  await runtime.configureHarnesses(bots, { x: 1 }, { enabled: true })
  await runtime.configureMembersHarnesses(async () => ['a'], { x: 1 }, () => ({ enabled: false }))
  await runtime.userToolNames()
  assert.deepEqual(sent.map(call => call.input.action), ['configure-harnesses', 'configure-harnesses', 'list-user-tools'])
  assert.deepEqual(sent[0].input.personalMcps, records)
  assert.deepEqual(sent[1].input.personalMcps, records)
  assert.doesNotMatch(JSON.stringify(sent.map(call => call.args)), /secret-canary/u)
})

test('without a personal MCP source the list is empty', async () => {
  let input
  const runtime = new SeatRuntime({ root: '/r', home: '/h', run: async (_p, _a, options) => { input = JSON.parse(options.input); return { stdout: '{"result":null}', stderr: '' } }, stream: () => {} })
  await runtime.configureHarnesses(new Map(), {}, { enabled: false })
  assert.deepEqual(input.personalMcps, [])
})
