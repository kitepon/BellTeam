import assert from 'node:assert/strict'
import test from 'node:test'
import { createExecutionFactoryLoader } from '../src/execution-loader.mjs'
import { geminiLaunchText, geminiSummary, geminiWebPort, geminiWebReady, geminiResetBeforeRestart } from '../src/gemini-web-mount.mjs'

const seat = () => { seat.calls++; return { ready() {}, watch() {}, run() {}, stop() {}, loginDone() {} } }
seat.calls = 0

test('geminiWebSeat is mounted only for an engine that declares it and a build that lists the gemini-web harness', () => {
  const on = ['claude', 'gemini-web'], off = ['claude']
  const mounted = geminiWebPort({ factory: { supportsGeminiWebSeat: true }, harnesses: on, seat })
  assert.deepEqual(Object.keys(mounted), ['geminiWebSeat'])
  assert.deepEqual(Object.keys(mounted.geminiWebSeat), ['ready', 'watch', 'run', 'stop'])
  assert.deepEqual(geminiWebPort({ factory: { supportsGeminiWebSeat: true }, harnesses: off, seat }), {})
  assert.deepEqual(geminiWebPort({ factory: {}, harnesses: on, seat }), {})
  assert.equal(seat.calls, 1, 'the seat is built only when it is mounted')
})

test('the start context given to gemini-web is the text and rulesRevision of one members\' launchContext answer', async () => {
  const seen = []
  const bots = { launchContext: async (botId, options, context) => { seen.push([botId, options, context]); return { text: 'START', staticText: 's', dynamicText: 'd', staticWritten: false, rulesRevision: '0123456789abcdef' } } }
  assert.deepEqual(await geminiLaunchText(bots)('bot-a'), { text: 'START', rulesRevision: '0123456789abcdef' })
  assert.deepEqual(seen, [['bot-a', { sessionName: 'gemini-web:bot-a', shortTermMemory: '' }, {}]])
})

test('geminiWebReady: listed needs the harness and the mounted port; any login_required wins; none is ready (gw06f)', () => {
  const bots = new Map([['a', { id: 'a', harness: 'gemini-web' }], ['b', { id: 'b', harness: 'gemini-web' }], ['c', { id: 'c', harness: 'claude' }]])
  const answers = { a: { state: 'ready', notice: null }, b: { state: 'login_required', notice: 'log in' } }
  const seat = () => ({ ready: id => answers[id] })
  const ask = (mounted, harnesses = ['claude', 'gemini-web'], map = bots) => geminiWebReady({ bots: map, seat, mounted: () => mounted, harnesses })()
  assert.deepEqual(ask(false), { listed: false, login: null })
  assert.deepEqual(ask(true, ['claude']), { listed: false, login: null })
  assert.deepEqual(ask(true), { listed: true, login: answers.b })
  answers.b = { state: 'ready', notice: null }
  assert.deepEqual(ask(true), { listed: true, login: { state: 'ready', notice: null } })
  assert.deepEqual(ask(true, undefined, new Map()), { listed: true, login: { state: 'ready', notice: null } })
})

test('steer is forwarded only to an engine that declares EXECUTION_GEMINI_WEB_STEER', async () => {
  const port = { steer: async input => ({ delivery: 'steered', input }) }
  const mount = factory => geminiWebPort({ factory: { supportsGeminiWebSeat: true, ...factory }, harnesses: ['gemini-web'], seat: () => port }).geminiWebSeat
  assert.deepEqual(Object.keys(mount({ supportsGeminiWebSteer: true })), ['ready', 'watch', 'run', 'stop', 'steer'])
  assert.equal((await mount({ supportsGeminiWebSteer: true }).steer('x')).input, 'x')
  assert.equal('steer' in mount({}), false)
  const load = flags => createExecutionFactoryLoader({ builtinIdentity: async () => 'a'.repeat(40),
    importFactory: async () => ({ createExecutionDispatcher() {}, EXECUTION_STATE_COMPATIBILITY: 'x', ...flags }) })(null)
  assert.equal((await load({ EXECUTION_GEMINI_WEB_STEER: true })).supportsGeminiWebSteer, true)
  assert.equal((await load({})).supportsGeminiWebSteer, false)
})

const row = (n, message = `m${n}`, direction = 'outgoing') => ({ id: n, direction, message })

test('geminiSummary: scheduler nudge rows are skipped so stored CLI commands never reach a new chat', async () => {
  const rows = [{ ...row(0), message: 'lattice todo start --plan p', peer: 'scheduler', direction: 'received' }, row(1)]
  assert.equal(await geminiSummary({ timeline: async () => rows })('b'), `Recent BellTeam conversation (oldest first):\nOwner: ${rows[1].message}`)
})

test('geminiSummary: newest 12 rows, 300 characters a row, 2,500 in all, oldest dropped first, oldest-first order (gw15c)', async () => {
  const many = Array.from({ length: 30 }, (_, n) => row(n))
  const lines = (await geminiSummary({ timeline: async () => many })('b')).split('\n')
  assert.equal(lines[0], 'Recent BellTeam conversation (oldest first):')
  assert.deepEqual(lines.slice(1), many.slice(-12).map(r => `Owner: ${r.message}`))
  const long = Array.from({ length: 12 }, (_, n) => row(n, String(n % 10).repeat(1000)))
  const out = await geminiSummary({ timeline: async () => long })('b')
  assert.ok(out.length <= 2500, `${out.length} chars`)
  assert.ok(out.split('\n').slice(1).every(line => line.length <= 'Owner: '.length + 300))
  assert.ok(out.endsWith('1'.repeat(300)), 'the newest row (index 11) is kept')
  assert.ok(!out.includes('4'.repeat(300)), 'the oldest rows (index 0-4) are dropped')
})

test('geminiSummary: labels peers, skips rows without text, and is empty with no rows; an index with at() works (gw15c)', async () => {
  const rows = [row(1, 'hi', 'incoming'), { id: 2, direction: 'sent', peerName: 'Tronie', message: 'ship it' }, { id: 3, direction: 'received', peer: 'bot-x', message: 'ok' }, { id: 4, direction: 'outgoing', message: '' }]
  const index = { length: rows.length, at: i => rows.at(i) }
  assert.equal(await geminiSummary({ timeline: async () => index })('b'), 'Recent BellTeam conversation (oldest first):\nYou: hi\nYou -> Tronie: ship it\nbot-x -> You: ok')
  assert.equal(await geminiSummary({ timeline: async () => [] })('b'), '')
})

test('geminiResetBeforeRestart: only a gemini-web Bot with a mounted port resets the seat; the rest does nothing (gw15c)', async () => {
  const log = []
  let mounted = true
  const before = geminiResetBeforeRestart({ mounted: () => mounted, seat: () => ({ reset: async id => log.push(['reset', id]) }) })
  await before({ id: 'g', harness: 'gemini-web' })
  await before({ id: 'c', harness: 'claude' })
  mounted = false
  await before({ id: 'g2', harness: 'gemini-web' })
  assert.deepEqual(log, [['reset', 'g']])
})
