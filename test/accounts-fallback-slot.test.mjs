import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { AitermTransport } from '../src/aiterm-transport.mjs'
import { HarnessAccounts, seatFiles } from '../src/harness-accounts.mjs'

// harness-accounts.md "Claude step login" (production 2027-01-01: a fallback seat stayed on the limited 1st while the 2nd was free).
test('a Claude fallback step on a limited 1st runs the next delivery on the free 2nd, once', async t => {
  const home = await mkdtemp(join(tmpdir(), 'accounts-fallback-slot-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  for (const slot of ['1st', '2nd']) {
    await mkdir(join(home, '.bellteam-accounts/claude', slot), { recursive: true })
    await writeFile(join(home, '.bellteam-accounts/claude', slot, 'oauth-token'), 'tok-' + slot)
  }
  const accounts = new HarnessAccounts({ home, statePath: join(home, 'state.json'), log: () => {}, seat: async (op, ...args) => seatFiles(op, ...args) })
  t.after(() => accounts.close())
  const bot = { id: 'bot-a', session: 'bot-a', harness: 'antigravity', model: 'm', project: home }
  const plan = { home: { harness: 'antigravity', model: 'm', reasoningEffort: null }, steps: [{ harness: 'claude', model: 'sonnet' }], index: 0 }
  const first = `bot-a-1st-fallback${'a'.repeat(32)}`
  const launches = { [first]: { fallback: plan, botId: 'bot-a' } }
  await accounts.setSeat('bot-a', '1st', await accounts.stamp('claude', '1st'))
  await accounts.recordLimit({ harness: 'antigravity', slot: '1st', model: 'm', resetAt: new Date(Date.now() + 3_600_000).toISOString() })
  await accounts.recordLimit({ harness: 'claude', slot: '1st', model: 'sonnet', text: "You've hit your weekly limit · resets 8am (UTC)" })
  const sent = []
  const transport = new AitermTransport({ client: { call: async () => ({}) }, accounts, resolveBot: () => bot })
  t.after(() => transport.close())
  transport.sessions.set('bot-a', first)
  transport.requireAccess = async () => {}
  transport.memberOperation = async (_bot, operation) => operation({})
  transport.imageFiles = async () => []
  transport.seatTargetChanged = async () => false
  transport.seatRulesChanged = async () => false
  transport.readRuntimeLaunches = async () => launches
  transport.recordRuntimeLaunch = async (session, _runtime, _harness, seat) => { launches[session] = seat }
  transport.updateSession = async () => {}
  transport.observeForDispatch = async () => ({ schema: 'aiterm.pty-observe-result.v1', exists: false, launch_id: null, session_id: first })
  transport.sendToSession = async session => { sent.push(session); return { structuredContent: { mode: 'agent_dispatch', event_cursor: 1, wait_process: {} } } }

  await transport.dispatchInOrder(bot, 'one', [], {})
  assert.match(sent[0], /^bot-a-1st-fallback/)
  assert.notEqual(sent[0], first)
  assert.equal(accounts.seatSlot('bot-a'), '2nd')
  assert.equal(launches[sent[0]].fallback, plan)
  await transport.dispatchInOrder(bot, 'two', [], {})
  assert.equal(sent[1], sent[0])
})
