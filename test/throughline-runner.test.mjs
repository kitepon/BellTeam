import assert from 'node:assert/strict'
import test from 'node:test'
import { createThroughlineRunner } from '../src/throughline-runner.mjs'

const capture = bin => async () => ({ components: { 'runtime-throughline': { bin: { throughline: bin } } } })

test('a seat installation runs the selected binary as the seat user anchored at the root', async () => {
  const calls = []
  const run = createThroughlineRunner({ root: '/srv/bellteam', seatCommands: true, capture: capture('/x/bin/throughline'),
    seatRunner: (project, options) => async (command, args, more) => { calls.push({ project, options, command, args, more }); return { stdout: 'ok', stderr: '' } } })
  assert.deepEqual(await run(['observer-check', '--json'], { input: '{}', acceptNonzero: true }), { stdout: 'ok', stderr: '', code: 0, signal: null })
  assert.deepEqual(calls, [{ project: '/srv/bellteam', options: { environment: 'base' }, command: '/x/bin/throughline', args: ['observer-check', '--json'],
    more: { input: '{}', maxBuffer: 16 * 1024 * 1024, acceptNonzero: true } }])
})

test('standalone closes stdin, honors acceptNonzero, and an unreadable selection throws', async () => {
  const node = createThroughlineRunner({ capture: capture(process.execPath) })
  const echo = 'let t="";process.stdin.on("data",c=>t+=c).on("end",()=>{process.stdout.write(t);process.exitCode=Number(process.argv[1])})'
  assert.deepEqual(await node(['-e', echo, '0'], { input: 'in' }), { stdout: 'in', stderr: '', code: 0, signal: null })
  const failed = await node(['-e', echo, '3'], { input: 'x', acceptNonzero: true })
  assert.deepEqual([failed.stdout, failed.code], ['x', 3])
  await assert.rejects(node(['-e', echo, '3']), { code: 3 })
  await assert.rejects(createThroughlineRunner({ capture: async () => { throw Object.assign(new Error('x'), { code: 'RUNTIME_BINDING_UNAVAILABLE' }) } })(['--version']), { code: 'RUNTIME_BINDING_UNAVAILABLE' })
})
