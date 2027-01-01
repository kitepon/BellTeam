import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createSyntheticNotificationsProcess } from './helpers/notifications-process.mjs'
import { createApplicationRuntime } from '../src/application-runtime.mjs'
import { BotRegistry } from '../src/bot-registry.mjs'
import { FeatureSettings } from '../src/feature-settings.mjs'
import { OwnerProfile } from '../src/owner-profile.mjs'
import { UserRules } from '../src/user-rules.mjs'

const appRoot = fileURLToPath(new URL('../', import.meta.url))
async function started(t) {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-stop-'))
  const seedPath = join(root, 'seed.json')
  await writeFile(seedPath, JSON.stringify({ schema: 'bellteam.bots.v1', bots: [] }))
  const bots = new BotRegistry({ seedPath, botsRoot: join(root, 'bots') })
  const settings = new FeatureSettings({ root, environment: {} })
  const ownerProfile = new OwnerProfile({ root }), userRules = new UserRules({ root })
  for (const value of [bots, settings, ownerProfile, userRules]) await value.initialize()
  const runtime = await createApplicationRuntime({ root, appRoot, home: join(root, 'home'),
    environment: { BELLTEAM_WEB_PORT: '0', BELLTEAM_INTERNAL_PORT: '0' },
    bootstrap: { createNotificationsProcess: createSyntheticNotificationsProcess, bots, settings, ownerProfile, userRules,
      aiterm: { command: 'synthetic-aiterm', args: ['/synthetic/native.js', '--execution-interrupt'] }, refreshGlobalInstructions: async () => {} },
    client: { async call() { return { content: [] } }, async close() {} } })
  t.after(async () => { await runtime.close().catch(() => {}); await rm(root, { recursive: true, force: true }) })
  await runtime.start()
  return runtime
}
const status = (port) => new Promise(resolve => {
  const req = request({ host: '127.0.0.1', port, path: '/healthz' }, res => { res.resume(); resolve(res.statusCode) })
  req.on('error', () => resolve(0)); req.end()
})

test('body stop: the public port answers until the last step, and a step that never finishes does not hold the exit', { timeout: 120_000 }, async t => {
  const runtime = await started(t)
  const port = runtime.gateway.address.port
  const original = runtime.services.scheduler.stop.bind(runtime.services.scheduler)
  let atSlowEnd = null, atClose = null
  runtime.services.scheduler.stop = async () => { await original(); await new Promise(resolve => setTimeout(resolve, 3600)); atSlowEnd = await status(port) } // a slow step in the middle of the close
  // Order, not elapsed time: healthy when the slow step ends, and still answering when the gateway is about to close.
  const gateway = runtime.gateway, close = gateway.close.bind(gateway)
  gateway.close = async () => { atClose ??= { slowStepDone: atSlowEnd !== null, answers: await status(port) !== 0 }; await close() }
  assert.equal(await status(port), 200)
  const stderr = []
  const write = process.stderr.write.bind(process.stderr)
  process.stderr.write = chunk => { stderr.push(String(chunk)); return true }
  try { await runtime.stop() } finally { process.stderr.write = write }
  assert.equal(atSlowEnd, 200)
  assert.deepEqual(atClose, { slowStepDone: true, answers: true }, 'the slow step is awaited to its end, never cut, and the port is the last thing closed')
  assert.ok(stderr.some(line => line.startsWith('BODY_STOP_PENDING') && line.includes('scheduler.stop')), 'the slow step names itself while it runs')
})

test('body stop closes the auth-mediation caller sockets (their listening servers held the idle Body alive to SIGKILL)', { timeout: 20000 }, async t => {
  const runtime = await started(t)
  let closed = 0
  runtime.services.authMediationCallerSockets = { close: async () => { closed++ } }
  await runtime.stop()
  assert.equal(closed, 1)
})

test('body stop kills commands first, closes work-graph beside the approval-box then lattice pair, and keeps auth sockets until after transport', { timeout: 20000 }, async t => {
  const runtime = await started(t)
  const order = []
  const fake = (name, wait = 0) => ({ close: async () => { order.push(`${name}:start`); await new Promise(resolve => setTimeout(resolve, wait)); order.push(`${name}:end`) } })
  const { services } = runtime
  const shutdown = services.scheduler.shutdownCommands.bind(services.scheduler)
  services.scheduler.shutdownCommands = async () => { order.push('commands'); await shutdown() }
  services.directMessages = { stop: async () => { order.push('direct:stop') }, ...fake('direct') }
  Object.assign(services, { workGraphModule: fake('workGraph', 50), approvalsModule: fake('approvals', 10), latticeModule: fake('lattice'), authMediationModule: fake('auth'), members: fake('members') })
  await runtime.stop()
  const at = name => { const index = order.indexOf(name); assert.ok(index >= 0, `${name} in ${order}`); return index }
  assert.ok(at('commands') < at('direct:stop'))
  assert.ok(at('direct:stop') < at('direct:start'), 'writers close after the stop steps')
  assert.ok(at('lattice:start') < at('workGraph:end'), 'the pair does not wait for work-graph')
  assert.ok(at('approvals:end') < at('lattice:start'))
  assert.ok(at('workGraph:end') < at('auth:start'))
  assert.ok(at('auth:end') < at('members:start'))
})
