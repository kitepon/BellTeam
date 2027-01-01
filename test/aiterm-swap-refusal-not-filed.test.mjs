import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { AitermTransport } from '../src/aiterm-transport.mjs'
import { updateHoldError } from '../src/update-hold.mjs'

// a465 (BugHub 7681ba25, Z122): a launch the swap refuses before any input (update-hold.md H2) is a designed hold that the
// durable receipt requeues; the transport must not file it as a delivery failure. Any other launch failure still files.
for (const [label, error, filed, options, seat] of [
  ['入れ替えの保留による起動の拒否', updateHoldError(), 0],
  ['それ以外の起動の失敗', Object.assign(new Error('boom'), { code: 'PTY_BACKEND_FAILED' }), 1],
  // BugHub 7681ba25 r44: a receipted launch failure is filed by direct-receipt-assembly only.
  ['受領を持つ配送の起動の失敗', Object.assign(new Error('boom'), { code: 'PTY_BACKEND_FAILED' }), 0, { durableReceipt: true }],
  // BugHub 3beb1932: the API key switch is off, so BellTeam refuses the launch itself and tells the sender what to do.
  ['設定がオフで断った起動', null, 0, undefined, { harness: 'opencode', model: 'google/m' }],
]) test(`${label}は、配送失敗として ${filed ? '記録する' : '記録しない'}`, async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-swap-refusal-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const reports = []
  const client = { async call(name) {
    if (name === 'pty_list') return { content: [{ type: 'text', text: '' }] }
    if (name === 'pty_observe') return { structuredContent: { schema: 'aiterm.pty-observe-result.v1', session_id: 'bot-a', exists: false, launch_id: null } }
    if (name === 'pty_close') return { content: [{ type: 'text', text: 'closed' }] }
    if (name === 'agent_launch') throw error
    throw new Error(`unexpected tool: ${name}`)
  } }
  const transport = new AitermTransport({ client, handoffContext: async () => '', reportError: async value => { reports.push(value) } })
  const bot = { id: 'bot-a', session: 'bot-a', harness: 'codex', project: root, ...seat }
  await assert.rejects(transport.turn(bot, '再現用の本文', options), error ? Boolean : { code: 'OPENCODE_API_KEY_OFF' })
  assert.deepEqual(reports.map(value => value.code).filter(code => code.startsWith('SERVER_DELIVERY_')), Array(filed).fill('SERVER_DELIVERY_LAUNCH_FAILED'))
})

// BugHub 7681ba25 (11,997): a durable receipt re-asks a not-started launch about every second; the same delivery files once, not per attempt.
test('同じ配送が起動に何度失敗しても、配送失敗は一度だけ記録する', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-failure-once-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const reports = []
  const client = { async call(name) {
    if (name === 'pty_list') return { content: [{ type: 'text', text: '' }] }
    if (name === 'pty_observe') return { structuredContent: { schema: 'aiterm.pty-observe-result.v1', session_id: 'bot-a', exists: false, launch_id: null } }
    if (name === 'pty_close') return { content: [{ type: 'text', text: 'closed' }] }
    if (name === 'agent_launch') throw Object.assign(new Error('boom'), { code: 'PTY_BACKEND_FAILED' })
    throw new Error(`unexpected tool: ${name}`)
  } }
  const transport = new AitermTransport({ client, handoffContext: async () => '', reportError: async value => { reports.push(value) } })
  const bot = { id: 'bot-a', session: 'bot-a', harness: 'codex', project: root }
  for (let attempt = 0; attempt < 3; attempt++) await assert.rejects(transport.turn(bot, '再現用の本文', { queue: { groupId: 'same-delivery' } }))
  assert.equal(reports.filter(value => value.code === 'SERVER_DELIVERY_LAUNCH_FAILED').length, 1)
})
