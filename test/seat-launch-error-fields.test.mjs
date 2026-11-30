import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AitermClient } from '../src/aiterm-client.mjs'
import { AitermTransport } from '../src/aiterm-transport.mjs'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { diagnosticRequestContext } from '../src/diagnostic-request-context.mjs'
import { captureMcpError } from '../src/returned-mcp-error.mjs'
import { launchRefusal, startupScreenExcerpt } from '../src/agent-launch-error.mjs'

const secret = 'synthetic-private-value'
const launch = { cwd: '/synthetic-seat', prompt: secret }
async function crossBoundary(error, inputLaunch = launch, observation = null, rawResult = null) {
  const bootstrap = String.raw`
import { registerHooks } from 'node:module';
Object.assign(process,{getuid:()=>1000,geteuid:()=>1000,getgid:()=>1000,cwd:()=>'/synthetic-seat'});
registerHooks({
 resolve(specifier,context,next){return specifier==='./aiterm-client.mjs'?{url:'fixture:aiterm-client',shortCircuit:true}:next(specifier,context)},
 load(url,context,next){return url==='fixture:aiterm-client'?{format:'module',shortCircuit:true,source:
  "export const runtimeLaunchEnv=()=>({}); export const accountLoginEnvironment=async()=>({});"+
  "export class AitermClient { async call(name,args,opts){opts.observeLaunch?.(args,JSON.parse(process.env.FIXTURE_RESULT));throw Object.assign(new Error('synthetic refusal'),JSON.parse(process.env.FIXTURE_ERROR))} async close(){} }"}:next(url,context)}
});
await import(process.env.TEST_ENTRY);
`
  const entry = process.env.SEAT_LAUNCH_UNDER_TEST ? pathToFileURL(process.env.SEAT_LAUNCH_UNDER_TEST)
    : new URL('../src/run-seat-aiterm-launch.mjs', import.meta.url)
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', bootstrap], {
    input: JSON.stringify({ command: 'fixture-only', args: [], launch: inputLaunch,
      ...(inputLaunch.remote ? { privateEnvNames: ['SYNTHETIC_VALUE'], privateEnv: { SYNTHETIC_VALUE: secret } } : {}),
      ...(observation ? { launchObservation: observation } : {}) }), encoding: 'utf8',
    env: { ...process.env, PRIVATE_VALUE: secret, FIXTURE_ERROR: JSON.stringify(error), FIXTURE_RESULT: JSON.stringify(rawResult), TEST_ENTRY: entry.href },
  })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stderr, '')
  assert.ok(!result.stdout.includes(secret))
  const response = JSON.parse(result.stdout)
  return observation ? response : response.error
}

const preflight = { schema: 'aiterm.agent-launch-error.v1', harness: 'claude-code',
  code: 'CLAUDE_AUTH_NOT_AUTHENTICATED', phase: 'authentication_preflight', effect: 'not_issued', session_created: false }

test('seat launch fields: validated native preflight survives the fixed boundary into parent diagnostics', async () => {
  const value = await crossBoundary(Object.assign(new Error('synthetic refusal'), {
    agentLaunchError: { ...preflight, ignored: secret }, env: { PRIVATE_VALUE: secret }, arbitrary: secret,
  }))
  assert.deepEqual(value.agentLaunchError, preflight)
  assert.equal(value.env, undefined)
  assert.equal(value.arbitrary, undefined)
  const details = diagnosticRequestContext({ method: 'POST', url: '/api/bots/bot-a/messages' }, [], value)
  assert.match(details, /native_launch_phase=authentication_preflight/)
  assert.match(details, /native_launch_effect=not_issued/)
  assert.match(details, /native_session_created=false/)
  const invalid = await crossBoundary(Object.assign(new Error('synthetic refusal'), { agentLaunchError: { ...preflight, session_created: true } }))
  assert.equal(invalid.agentLaunchError, undefined)
})

test('seat launch fields: sanitized reportable MCP fields survive while private or invalid records stay excluded', async () => {
  const detail = captureMcpError('pty_send', 'native token=synthetic-token prompt ' + secret, { text: secret })
  const value = await crossBoundary(Object.assign(new Error('synthetic refusal'), { mcp_error: { ...detail, ignored: secret } }))
  assert.deepEqual(value.mcp_error, detail)
  assert.ok(diagnosticRequestContext({ method: 'POST', url: '/api/bots/bot-a/messages' }, [], value)
    .includes('mcp_error=' + JSON.stringify(detail)))
  for (const record of [{ tool: 'agent_launch', message: 'private tool', truncated: false },
    { tool: 'pty_send', message: 'invalid record', truncated: 'false' }]) {
    const invalid = await crossBoundary(Object.assign(new Error('synthetic refusal'), { mcp_error: record }))
    assert.equal(invalid.mcp_error, undefined)
  }
})

test('seat launch fields: validated launchRefusal survives the fixed boundary, invalid or extra fields do not', async () => {
  const refusal = { schema: 'aiterm.agent-launch-error.v1', harness: 'claude-code', code: 'CWD_UNAVAILABLE',
    phase: 'terminal', effect: 'not_started', session_created: false, action: 'Choose an existing folder.' }
  const value = await crossBoundary(Object.assign(new Error('synthetic refusal'), { code: 'CWD_UNAVAILABLE', launchRefusal: { ...refusal, ignored: secret } }))
  assert.deepEqual(value.launchRefusal, refusal)
  assert.deepEqual(launchRefusal(value.launchRefusal), refusal)
  const invalid = await crossBoundary(Object.assign(new Error('synthetic refusal'), { launchRefusal: { ...refusal, session_created: true } }))
  assert.equal(invalid.launchRefusal, undefined)
})

test('seat launch fields: the startup screen excerpt survives the boundary as plain capped text only', async () => {
  const screen = 'Select login method\n1. Claude account'
  const value = await crossBoundary(Object.assign(new Error('synthetic refusal'), { startupScreenExcerpt: screen + '\u001b\u0000' }))
  assert.equal(value.startupScreenExcerpt, screen)
  assert.equal((await crossBoundary(Object.assign(new Error('synthetic refusal'), { startupScreenExcerpt: { text: secret } }))).startupScreenExcerpt, undefined)
  assert.equal(startupScreenExcerpt('x'.repeat(4000)).length, 3000)
  assert.equal(startupScreenExcerpt(' \u0000 '), null)
})


const observation = { botId: 'bot-0d7da1c1', terminalId: 'fox-windows',
  deliveryId: '01234567-89ab-4cde-8fab-0123456789ab', attemptId: 'abcdef01-2345-4abc-8abc-abcdef012345',
  routeRevision: '6:123' }
const observedLaunch = { cwd: 'C:\\fixture', session_name: 'bot-0d7da1c1-1st-example', harness: 'codex-cli',
  remote: { host: secret }, prompt: secret, mcp_config: { private: secret } }
const maskedRefusal = { isError: true,
  content: [{ type: 'text', text: secret }, { type: 'text', text: 'remote=private-address remote_aiterm=0.70.124' }],
  _meta: { 'aiterm/launch_error': { ...preflight, harness: 'codex-cli', code: 'AGENT_STARTUP_BLOCKED', phase: 'native_create',
    effect: 'not_started', action: 'Inspect the startup screen.', startup_screen_excerpt: 'Masked [redacted]\u001b', private: secret } } }

test('Anis observation: seat helper returns only the typed launch projection for an exact scope', async () => {
  const error = { code: 'AGENT_STARTUP_BLOCKED', effect: 'not_started' }
  const disabled = await crossBoundary(error, observedLaunch, { ...observation, botId: 'bot-other' }, maskedRefusal)
  assert.equal(disabled.launchObservation, undefined)
  const armed = await crossBoundary(error, observedLaunch, observation, maskedRefusal)
  assert.deepEqual(armed.error, disabled.error)
  const { at, ...row } = armed.launchObservation
  assert.ok(Number.isFinite(Date.parse(at)))
  assert.deepEqual(row, {
    schema: 'bellteam.anis-launch-observation.v1', ...observation,
    session: observedLaunch.session_name, route: 'remote', harness: 'codex-cli', mode: 'cli',
    trustRevision: null, credentialRevision: null, requireExistingResume: false, initialPromptPresent: true,
    returned: true, isError: true, receiverVersion: '0.70.124', returnedSession: null, launchId: null,
    startup: null, startupReason: null, initialPrompt: null, code: 'AGENT_STARTUP_BLOCKED',
    phase: 'native_create', effect: 'not_started', startupScreenExcerpt: 'Masked [redacted]',
  })
  assert.ok(!JSON.stringify(armed.launchObservation).includes('private-address'))
})

test('Anis observation: SDK result and rejection are observed without altering the launch outcome', async () => {
  const client = new AitermClient()
  const outcomes = []
  const disconnect = new Error('synthetic disconnect')
  let failure = null, calls = 0
  client.client = { async callTool() { calls++; if (failure) throw failure; return maskedRefusal } }
  const options = { observeLaunch: (_args, result) => { outcomes.push(result); throw Error('observer failed') } }
  await assert.rejects(client.call('agent_launch', observedLaunch, options), { code: 'AGENT_STARTUP_BLOCKED' })
  failure = disconnect
  await assert.rejects(client.call('agent_launch', observedLaunch, options), error => error === disconnect)
  assert.deepEqual(outcomes, [maskedRefusal, undefined])
  assert.equal(calls, 2)
})

test('Anis observation: the ordinary wake consumes the selected delivery once across launch attempts', async t => {
  const root = await mkdtemp(join(tmpdir(), 'anis-observation-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const bot = { id: observation.botId, terminalId: observation.terminalId, session: observedLaunch.session_name,
    project: root, projectRoot: observedLaunch.cwd, harness: 'claude', model: 'sonnet' }
  const calls = []
  let machineRefused = false
  const transport = new AitermTransport({
    runtimeLaunchesPath: join(root, 'execution-runtime-launches.json'),
    captureRuntime: async () => ({ generation: null }),
    remoteSeats: {
      prepare: async (_bot, args) => ({ args: { ...args, remote: {} }, route: { revision: '6:123' } }),
      handoffContext: async () => '', launched() {}, launchFailed() {}, notice() {}, close() {},
    },
    client: { launchOptions: async () => ({}), async call(name, args, options) {
      assert.equal(name, 'agent_launch')
      calls.push(options.launchObservation)
      if (args.harness === 'claude-machine' && !machineRefused) {
        machineRefused = true
        throw Object.assign(new Error('machine unavailable'), { code: 'AGENT_HARNESS_UNAVAILABLE', effect: 'not_started' })
      }
      return { structuredContent: { session_id: args.session_name, harness: args.harness } }
    } },
  })
  t.after(() => transport.close())
  const wake = groupId => transport.wake(bot, { job: { bot, info: { groupId } } })
  await writeFile(join(root, `anis-launch-observation-${observation.deliveryId}.armed`), '')
  await wake('11234567-89ab-4cde-8fab-0123456789ab')
  assert.deepEqual(calls.splice(0), [undefined, undefined])
  machineRefused = false
  await wake(observation.deliveryId)
  await wake(observation.deliveryId)
  const [selected, ...others] = calls
  assert.deepEqual({ ...selected, attemptId: observation.attemptId }, observation)
  assert.ok(others.length >= 2 && others.every(value => value === undefined))
})
