import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { AitermTransport } from '../src/aiterm-transport.mjs'
import { IdleSessions } from '../src/idle-sessions.mjs'
import { SeatActivity } from '../src/seat-activity.mjs'

// a48 (execution harness-accounts.md "Old seat exit").
const quiet = { exists: true, state: 'idle', reason: 'composer_ready', pending_child_deliveries: 0,
  activity: { post_startup_process_count: 0 } }

function fake({ rows = [], launches = {}, observations = {} } = {}) {
  const calls = []
  const client = { async call(name, args) {
    calls.push(args?.session_id ? `${name}:${args.session_id}` : name)
    if (name === 'pty_list') return { structuredContent: { sessions: rows } }
    if (name === 'pty_observe') {
      const observation = observations[args.session_id]
      if (observation instanceof Error) throw observation
      return { structuredContent: observation ?? { exists: false } }
    }
    if (name === 'pty_close') return { structuredContent: { outcome: 'closed' } }
    throw new Error(`unexpected ${name}`)
  } }
  const self = { client, activity: new SeatActivity(), session: bot => bot.session ?? bot.id, readRuntimeLaunches: async () => launches,
    dropSessions: () => calls.push('dropSessions') }
  return { calls, run: bots => AitermTransport.prototype.closeOldSeats.call(self, bots) }
}

test('closes only quiet seats an account move left; the current seat, forks, dormant rows and working seats stay', async () => {
  const bot = { id: 'bot-a', session: 'bot-a-2nd-mwc5' }
  const { calls, run } = fake({
    rows: [{ session_id: 'bot-a-2nd-mwc5' }, { session_id: 'bot-a-1st-old', current_command: 'claude' },
      { session_id: 'bot-a-1st-gone', current_command: 'hibernated' }, { session_id: 'bot-a-2nd-mwc5-fork-0123456789ab' },
      { session_id: 'bot-b' }, { session_id: 'bot-a-1st-busy' }],
    // a terminal seat has no pty_list row: it comes from the launch record (Rapi's bot-ed14f4f7 on the Mac, 11/11-11/13).
    launches: { 'bot-a': { botId: 'bot-a' }, 'bot-b-1st-x': { botId: 'bot-b' } },
    observations: { 'bot-a': quiet, 'bot-a-1st-old': quiet,
      'bot-a-1st-busy': { ...quiet, activity: { post_startup_process_count: 2 } } },
  })
  assert.deepEqual(await run([bot]), ['bot-a', 'bot-a-1st-old'])
  assert.deepEqual(calls.filter(call => call.startsWith('pty_close')), ['pty_close:bot-a', 'pty_close:bot-a-1st-old'])
  assert.equal(calls.at(-1), 'dropSessions', 'seats ended here: the held seat list is dropped')
  assert.ok(!calls.some(call => /bot-a-2nd-mwc5$|fork|gone|bot-b/u.test(call)), calls.join(' '))
})

test('an observe failure is logged and the other old seats are still closed', async () => {
  const { run } = fake({ rows: [{ session_id: 'bot-a-1st-x' }, { session_id: 'bot-a-1st-y' }],
    observations: { 'bot-a-1st-x': new Error('ssh down'), 'bot-a-1st-y': quiet } })
  assert.deepEqual(await run([{ id: 'bot-a', session: 'bot-a-2nd-z' }]), ['bot-a-1st-y'])
})

test('IdleSessions passes only Bots whose pending decisions are known 0, and not while closing is not allowed', async () => {
  const passed = [], reports = []
  let allow = true
  const transport = { isIdle: () => true, observeChain: async () => ({ observation: { exists: false }, generation: null }),
    closeOldSeats: async bots => { passed.push(bots.map(bot => bot.id)); return ['bot-a-1st-old'] } }
  const idle = new IdleSessions({ bots: new Map([['bot-a', { id: 'bot-a', harness: 'claude' }], ['bot-c', { id: 'bot-c', harness: 'codex' }]]),
    transport, pendingDecisions: async bot => bot.id === 'bot-a' ? 0 : null, allowClose: () => allow, report: line => reports.push(line) })
  await idle.check()
  assert.deepEqual(passed, [['bot-a']])
  assert.ok(reports.some(line => line.includes('bot-a-1st-old')))
  allow = false
  await idle.check()
  assert.equal(passed.length, 1)
})

test('a recorded seat seen gone is not asked again; its record stays until the name is launched again', async t => {
  const root = await mkdtemp(join(tmpdir(), 'old-seat-gone-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const path = join(root, 'launches.json'), observed = []
  await writeFile(path, JSON.stringify({ launches: { 'bot-a-1st-x': { botId: 'bot-a', generation: 'g' } } }))
  const client = { async call(name, args) {
    if (name === 'pty_list') return { structuredContent: { sessions: [] } }
    observed.push(args.session_id); return { structuredContent: { exists: false } }
  } }
  const transport = new AitermTransport({ client, runtimeLaunchesPath: path })
  const bot = { id: 'bot-a', session: 'bot-a' }
  await transport.closeOldSeats([bot]); await transport.closeOldSeats([bot])
  assert.deepEqual(observed, ['bot-a-1st-x'])
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')).launches['bot-a-1st-x'], { botId: 'bot-a', generation: 'g', gone: true })
  await transport.recordRuntimeLaunch('bot-a-1st-x', { generation: 'h' }, null, { botId: 'bot-a' })
  await transport.closeOldSeats([bot])
  assert.equal(observed.length, 2)
})
