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
  const req = request({ host: '127.0.0.1', port, path: '/healthz', timeout: 500 }, res => { res.resume(); resolve(res.statusCode) })
  req.on('error', () => resolve(0)); req.on('timeout', () => { req.destroy(); resolve(-1) }); req.end()
})

test('body stop: the public port answers until the last step, and a step that never finishes does not hold the exit', { timeout: 20000 }, async t => {
  const runtime = await started(t)
  const port = runtime.gateway.address.port
  let stepDone = null
  const original = runtime.services.scheduler.stop.bind(runtime.services.scheduler)
  let finished = false
  runtime.services.scheduler.stop = async () => { await original(); await new Promise(resolve => setTimeout(resolve, 3600)); finished = true } // a slow step in the middle of the close
  assert.equal(await status(port), 200)
  const answers = []
  let probing = true
  const probe = (async () => { while (probing) { answers.push([Date.now(), await status(port)]); await new Promise(r => setTimeout(r, 25)) } })()
  const stderr = []
  const write = process.stderr.write.bind(process.stderr)
  process.stderr.write = chunk => { stderr.push(String(chunk)); return true }
  const began = Date.now()
  try { await runtime.stop(); stepDone = Date.now() } finally { process.stderr.write = write }
  probing = false; await probe
  assert.ok(finished && stepDone - began >= 3500, 'the slow step is awaited to its end, never cut')
  assert.ok(stderr.some(line => line.startsWith('BODY_STOP_PENDING') && line.includes('scheduler.stop')), 'the slow step names itself while it runs')
  const lastOk = Math.max(...answers.filter(([, code]) => code === 200).map(([at]) => at))
  assert.ok(lastOk >= stepDone - 400, `still answering 200 until the gateway is the last thing closed (last 200 ${stepDone - lastOk}ms before the end)`)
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
