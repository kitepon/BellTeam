import assert from 'node:assert/strict'
import test from 'node:test'
import { geminiLaunchText, geminiWebPort, geminiWebReady } from '../src/gemini-web-mount.mjs'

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

test('the start context given to gemini-web is the text of members\' launchContext object, not the object', async () => {
  const seen = []
  const bots = { launchContext: async (botId, options, context) => { seen.push([botId, options, context]); return { text: 'START', staticText: 's', dynamicText: 'd', staticWritten: false } } }
  assert.equal(await geminiLaunchText(bots)('bot-a'), 'START')
  assert.deepEqual(seen, [['bot-a', { sessionName: 'gemini-web:bot-a', shortTermMemory: '' }, {}]])
})

test('geminiWebReady: null unmounted; any login_required wins; none or no gemini-web member is ready (gw06e)', () => {
  const bots = new Map([['a', { id: 'a', harness: 'gemini-web' }], ['b', { id: 'b', harness: 'gemini-web' }], ['c', { id: 'c', harness: 'claude' }]])
  const answers = { a: { state: 'ready', notice: null }, b: { state: 'login_required', notice: 'log in' } }
  const seat = () => ({ ready: id => answers[id] })
  assert.equal(geminiWebReady({ bots, seat, mounted: () => false })(), null)
  assert.deepEqual(geminiWebReady({ bots, seat, mounted: () => true })(), answers.b)
  answers.b = { state: 'ready', notice: null }
  assert.deepEqual(geminiWebReady({ bots, seat, mounted: () => true })(), { state: 'ready', notice: null })
  assert.deepEqual(geminiWebReady({ bots: new Map(), seat, mounted: () => true })(), { state: 'ready', notice: null })
})
