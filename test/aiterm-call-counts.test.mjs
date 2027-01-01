import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { AitermClient, aitermCallSite, createAitermCallCounts } from '../src/aiterm-client.mjs'

test('Aiterm calls are counted per tool and written once per interval, the heavy pty_list apart', async () => {
  const lines = []
  const counts = createAitermCallCounts({ intervalMs: 20, write: line => lines.push(line) })
  counts.note('pty_observe', { session_id: 'a' })
  counts.note('pty_list', {})
  counts.note('pty_list', { include: ['turn', 'own_work'] })
  counts.note('pty_observe', { session_id: 'b' })
  await delay(60)
  assert.deepEqual(lines, [`BellTeam aiterm calls 0s pid=${process.pid}: pty_observe=2 pty_list=1 pty_list+own_work+turn=1\n`])
  // A quiet interval writes nothing; the next call starts a new one.
  await delay(40)
  assert.equal(lines.length, 1)
  counts.note('stream_read', {})
  await delay(60)
  assert.equal(lines[1], `BellTeam aiterm calls 0s pid=${process.pid}: stream_read=1\n`)
})

test('each call is also counted under the place that asked, after the totals', async () => {
  const lines = []
  const counts = createAitermCallCounts({ intervalMs: 20, write: line => lines.push(line) })
  counts.note('pty_list', {}, 'aiterm-transport.mjs:589')
  counts.note('pty_list', {}, 'aiterm-transport.mjs:589')
  counts.note('pty_list', {}, 'aiterm-transport.mjs:1716')
  counts.note('pty_list', { include: ['turn', 'own_work'] }, 'aiterm-transport.mjs:2741')
  await delay(60)
  assert.deepEqual(lines, [`BellTeam aiterm calls 0s pid=${process.pid}: pty_list=3 pty_list+own_work+turn=1 | `
    + 'pty_list@aiterm-transport.mjs:589=2 pty_list@aiterm-transport.mjs:1716=1 pty_list+own_work+turn@aiterm-transport.mjs:2741=1\n'])
})

test('the place that asked is the first frame outside the client and the wrappers a call passes through', async () => {
  assert.equal(aitermCallSite(`Error
    at AitermClient.call (file:///app/src/aiterm-client.mjs:215:18)
    at file:///app/src/application-services.mjs:193:43
    at native.call (file:///run/bellteam-maintenance/execution/releases/ab/payload/src/execution-dispatcher.mjs:151:31)
    at ManagedTransport.runningSessions (file:///run/bellteam-maintenance/execution/releases/ab/payload/src/aiterm-transport.mjs:589:86)
    at async poll (file:///app/src/members/observe.mjs:12:3)`), 'aiterm-transport.mjs:589')
  assert.equal(aitermCallSite('Error\n    at AitermClient.call (file:///app/src/aiterm-client.mjs:215:18)\n    at node:internal/process/task_queues:105:5'), 'unknown')
  // The real client, asked through a wrapper as the execution module does: the frame is taken before the first await, so it is this file's line.
  const noted = []
  const client = new AitermClient({ callCounts: { note: (...seen) => noted.push(seen) } })
  client.client = { async callTool() { return { structuredContent: { sessions: [] } } } }
  const native = { call: (...args) => client.call(...args) }
  const patrol = async () => { await delay(1); return native.call('pty_list', {}) }
  await patrol()
  assert.equal(noted.length, 1)
  assert.match(noted[0][2], /^aiterm-call-counts\.test\.mjs:\d+$/u)
})
