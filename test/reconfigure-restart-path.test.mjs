import assert from 'node:assert/strict'
import test from 'node:test'
import { AitermTransport } from '../src/aiterm-transport.mjs'
import { BotAdministration } from '../src/bot-administration.mjs'

// configuration-delivery.md "Restart path of a settings change" (BugHub b5159a79 r6).
const settle = () => new Promise(resolve => setTimeout(resolve, 10))

async function apply(error, notice) {
  let bot = { id: 'bot-a', harness: 'codex', model: 'm', terminalId: 'linux', fastMode: false }
  const bots = new Map([[bot.id, bot]]), reports = []
  bots.refresh = async () => {}
  bots.previewUpdate = async (id, changes) => ({ ...bots.get(id), ...changes })
  bots.update = async (id, changes) => { bot = { ...bots.get(id), ...changes }; bots.set(id, bot); return bot }
  const transport = { async isRunning() { return true }, seatLaunch: () => notice && { code: notice },
    async reconfigure() { throw error } }
  const admin = new BotAdministration({ bots, rooms: {}, transport, writeLog() {}, reportError: report => reports.push(report) })
  await admin.update('bot-a', { fastMode: true })
  await settle()
  return { reports, application: admin.applications.get('bot-a'), fastMode: bots.get('bot-a').fastMode }
}

const refusal = (code, extra) => Object.assign(new Error(code), { code, effect: 'not_started', ...extra })
const launchRefusal = code => refusal(code, { launchRefusal: { schema: 'aiterm.agent-launch-error.v1', harness: 'antigravity-machine',
  code, phase: 'input', effect: 'not_started', session_created: false, action: 'log in' } })

test('a refused launch the member already shows drops the application and files nothing', async () => {
  const preflight = { schema: 'aiterm.agent-launch-error.v1', harness: 'claude-machine', code: 'CLAUDE_AUTH_STATUS_TIMEOUT',
    phase: 'authentication_preflight', effect: 'not_issued', session_created: false }
  for (const error of [launchRefusal('AGENT_AUTH_REQUIRED'), refusal('TERMINAL_NOT_FOUND', { preLaunch: true }),
    refusal(preflight.code, { agentLaunchError: preflight })]) {
    const result = await apply(error, error.code)
    assert.deepEqual([result.reports, result.application, result.fastMode], [[], undefined, true], error.code)
  }
})

test('no notice, a refused close or a reachability code stays a failed, reported application', async () => {
  for (const [error, notice] of [[launchRefusal('AGENT_AUTH_REQUIRED'), null], [refusal('UNREACHABLE'), 'UNREACHABLE'],
    [refusal('RESTART_CLOSE_FAILED'), 'UNREACHABLE']]) {
    const result = await apply(error, notice)
    assert.equal(result.reports[0]?.code, 'SERVER_MODEL_CONFIGURATION_FAILED', error.code)
    assert.equal(result.application.state, 'failed')
    assert.equal(result.fastMode, false)
  }
})

test('a fallback seat is kept only while the next home is known-limited', async t => {
  let limit = { resetAt: null }, restarts = 0
  const accounts = { watch: () => () => {}, close: () => {}, state: { seats: {} }, now: () => Date.now(),
    knownLimit: async () => limit, limitFor: () => [] }
  const current = { id: 'bot-a', harness: 'codex', model: 'm' }, next = { id: 'bot-a', harness: 'claude', model: 'sonnet' }
  const transport = new AitermTransport({ client: {}, accounts, resolveBot: () => next })
  t.after(() => transport.close())
  let session = 'bot-a-1st-fallback' + 'a'.repeat(32)
  transport.session = () => session
  transport.requireAccess = async () => {}
  transport.memberOperation = async (bot, operation) => operation({})
  transport.restartNow = async () => { restarts++; return 'bot-a' }
  assert.equal((await transport.reconfigureNow(current, next, {}, false)).reason, 'rate_limited')
  assert.equal(restarts, 0)
  session = 'bot-a'
  assert.equal((await transport.reconfigureNow(current, next, {}, false)).mode, 'restart')
  session = 'bot-a-1st-fallback' + 'a'.repeat(32); limit = null
  assert.equal((await transport.reconfigureNow(current, next, {}, false)).mode, 'restart')
  assert.equal(restarts, 2)
})
