import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { createApplicationRuntime } from '../src/application-runtime.mjs'
import { createExecutionAssembly } from '../src/execution-assembly.mjs'
import { createExecutionFactoryLoader } from '../src/execution-loader.mjs'
import * as engine from '../src/execution-dispatcher.mjs'
import { BotRegistry } from '../src/bot-registry.mjs'
import { OwnerProfile } from '../src/owner-profile.mjs'
import { UserRules } from '../src/user-rules.mjs'
import { FeatureSettings } from '../src/feature-settings.mjs'
import { createSyntheticNotificationsProcess } from './helpers/notifications-process.mjs'
import { createFixtureJobClient } from './fixtures/update-job-client.mjs'
import { AitermGenerationClient } from '../src/aiterm-generation-client.mjs'
import { createUsageFacade } from '../src/usage/facade.mjs'

test('normal parent callers and durable Update use one execution engine without outer producers or shared-client closure', { timeout: 15000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'execution-common-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'state'), { mode: 0o700 })
  const seedPath = join(root, 'seed.json'); await writeFile(seedPath, JSON.stringify({ schema: 'bellteam.bots.v1', bots: [] }))
  const bots = new BotRegistry({ seedPath, botsRoot: join(root, 'bots') }), settings = new FeatureSettings({ root, environment: {} })
  const ownerProfile = new OwnerProfile({ root }), userRules = new UserRules({ root })
  for (const value of [bots, settings, ownerProfile, userRules]) await value.initialize()
  const version = 'a'.repeat(64), source = 'b'.repeat(40), calls = []
  let clientCloses = 0, assembly, continuationPort
  const localMcpPorts = []
  const fallbackPorts = [], usageContexts = [], settingsReads = []
  const fallbackRecord = { revision: randomUUID(), patterns: [{ steps: [{ harness: 'codex', model: 'home' }, { harness: 'claude', model: 'alternate' }] }] }
  let childError
  const { settings: usageSettings } = createUsageFacade({ request: async (...args) => {
    settingsReads.push(args)
    if (childError) throw childError
    return fallbackRecord
  } })
  const usageAssembly = { facade: { settings: usageSettings, secretRequests: { watch: () => () => {} } },
    async initializeSubscriptions() {}, async initializeServices() {}, async close() {},
    systemContext(method) { const context = { method }; usageContexts.push(context); return context } }
  const client = { async connect() {}, async call(method) { calls.push(method); assert.equal(method, 'pty_list'); return { content: [{ type: 'text', text: '' }] } }, async close() { clientCloses++ } }
  const descriptor = async id => ({ versionId: id, sourceCommit: source, protocolVersion: 1, platform: { os: 'linux', arch: 'amd64' },
    stateCompatibility: engine.EXECUTION_STATE_COMPATIBILITY, appRoot: `/run/bellteam-maintenance/execution/releases/${id}/payload` })
  const loadExecutionFactory = createExecutionFactoryLoader({ prepareRelease: descriptor,
    builtinIdentity: async () => 'f'.repeat(40),
    importFactory: async url => ({
      ...engine,
      EXECUTION_LOCAL_SEAT_MCP: url.includes(version),
      EXECUTION_RATE_LIMIT_FALLBACK: url.includes(version),
      createExecutionDispatcher(input) {
        const { localSeatMcp, ...ports } = input.ports
        localMcpPorts.push(localSeatMcp)
        const { rateLimitFallback, ...continuation } = ports.continuation
        fallbackPorts.push(rateLimitFallback)
        ports.continuation = continuation
        return engine.createExecutionDispatcher({ ...input, ports })
      },
    }),
  })
  // Durable update jobs (2026-11-06 contract): admission before 202, parent-reported activation, job reads.
  const hostUpdateClient = { ...createFixtureJobClient(root), jobs: async () => ({ jobs: [] }), capabilities: async () => ({ supported: false, reason: 'HOST_UPDATE_UNAVAILABLE', currentRequestId: null, previousRequestId: null }),
    catalog: async id => {
      const url = `https://github.com/kitepon/BellTeam/releases/download/updates-20261104T000000Z/execution-${source}-linux-amd64.tar.gz`
      return { schema: 'bellteam.update-catalog.selection.v1', catalogSha256: 'd'.repeat(64), publishedAt: '2026-11-04T00:00:00Z', expiresAt: '2099-01-01T00:00:00Z',
        publication: { status: 'verified', checkedAt: '2026-11-04T00:00:00Z', error: null }, release: id !== 'execution' ? null : {
          componentId: id, versionId: version, sourceCommit: source, platform: { os: 'linux', arch: 'amd64' }, changes: ['execution fixture'],
          compatibility: { nodeMajor: 26, parentProtocol: 1, stateSchema: null, containerUpdate: null, stateCompatibility: engine.EXECUTION_STATE_COMPATIBILITY },
          artifact: { kind: 'archive', archive: { url, sha256: version, bytes: 1000 }, bundle: { url: url + '.sigstore.json', sha256: 'e'.repeat(64), bytes: 100 }, signerCommit: source },
        } }
    } }
  const portProbe = createServer().listen(0, '127.0.0.1')
  await once(portProbe, 'listening')
  const { port: internalPort } = portProbe.address()
  portProbe.close()
  await once(portProbe, 'close')
  const runtime = await createApplicationRuntime({ root, appRoot: new URL('../', import.meta.url).pathname, home: join(root, 'home'),
    environment: { BELLTEAM_WEB_PORT: '0', BELLTEAM_INTERNAL_PORT: String(internalPort), BELLTEAM_REMOTE_SEAT_PORT: '0' }, client,
    bootstrap: { bots, settings, ownerProfile, userRules, refreshGlobalInstructions: async () => {}, aiterm: { command: 'synthetic-aiterm', args: ['/synthetic/aiterm.js'] },
      createNotificationsProcess: createSyntheticNotificationsProcess, hostUpdateClient, loadExecutionFactory, prepareExecutionRelease: descriptor, usageAssembly,
      createExecutionAssembly: options => {
        // Test storage has the current fixture UID; production keeps the fixed 1001 contract.
        options.ports.configurationStorage.ownerUid = process.getuid()
        continuationPort = options.ports.continuation.messenger
        assembly = createExecutionAssembly(options); return assembly
      },
    } })
  t.after(() => runtime.close())
  assert.equal(runtime.services.execution, assembly)
  assert.equal(runtime.services.transport, assembly.transport); assert.equal(runtime.services.administration, assembly.administration)
  assert.equal(runtime.services.goals.source, assembly.goals); assert.ok(runtime.services.transport.client instanceof AitermGenerationClient); assert.equal(runtime.services.transport.client.current.client, client)
  assert.equal(runtime.services.idleSessions, null); assert.equal(runtime.services.seatTurns, null)
  const originalSend = runtime.services.messenger.sendmessage
  const message = { from: 'scheduler', target: 'bot-fixture', message: 'synthetic pointer only' }, options = { admissionCheck() {} }
  const receipt = Object.assign(Promise.resolve({ delivery_id: 'fixture-delivery' }), { completion: Promise.resolve() })
  runtime.services.messenger.sendmessage = (input, context) => { assert.equal(input, message); assert.equal(context, options); return receipt }
  assert.equal(continuationPort.sendmessage(message, options), receipt)
  runtime.services.messenger.sendmessage = originalSend
  await runtime.start()
  assert.deepEqual(runtime.services.transport.queueItems(), [])
  assert.equal(runtime.services.transport.queueItems() instanceof Promise, false)
  const port = runtime.gateway.address.port, parent = process.pid, stableTransport = runtime.services.transport
  const request = async (path, body) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/updates${path}`, body ? { method: 'POST', body: JSON.stringify(body) } : {})
    const value = await response.json(); assert.ok(response.ok, JSON.stringify(value)); return value
  }
  const exchange = async action => {
    const { plan } = await request('/plans', { scope: 'component', componentId: 'execution', ...(action ? { action } : {}) }), requestId = randomUUID()
    await request('/operations', { planId: plan.planId, requestId, confirmContainerRestart: false })
    for (let i = 0; i < 200; i++) {
      const { operation } = await request('/operations/' + requestId)
      if (['completed', 'failed', 'unknown'].includes(operation.phase)) { assert.equal(operation.phase, 'completed', JSON.stringify(operation)); return }
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.fail('execution operation did not finish')
  }
  assert.equal(localMcpPorts.at(-1), undefined)
  assert.equal(fallbackPorts.at(-1), undefined)
  await exchange(); assert.equal(assembly.controller.snapshot().currentVersionId, version)
  const readFallback = fallbackPorts.at(-1)
  assert.equal(settingsReads.length, 0)
  assert.equal(await readFallback(), fallbackRecord)
  childError = Object.assign(new Error('unsupported request'), { code: 'USAGE_INPUT_INVALID', outcome: 'not_accepted' })
  assert.equal(await readFallback(), null)
  childError = Object.assign(new Error('invalid stored settings'), { code: 'RATE_LIMIT_FALLBACK_STATE_INVALID' })
  await assert.rejects(readFallback(), error => error === childError)
  assert.equal(settingsReads.length, 3)
  assert.equal(new Set(usageContexts).size, 3)
  for (const [index, call] of settingsReads.entries()) assert.deepEqual(call, ['settings.rateLimitFallback', {}, usageContexts[index]])
  assert.ok(usageContexts.every(context => context.method === 'settings.rateLimitFallback'))
  const localSeatMcp = localMcpPorts.at(-1)
  assert.equal(localSeatMcp.internalPort, internalPort)
  assert.equal(localSeatMcp.callBridgeEnabled(), false)
  await settings.update('callBridge', { enabled: true, values: { url: 'http://127.0.0.1:18910/mcp' } })
  assert.equal(localSeatMcp.callBridgeEnabled(), true)
  const record = join(root, 'state/execution-release.json')
  assert.equal(JSON.parse(await readFile(record)).currentVersionId, version); assert.equal((await stat(record)).mode & 0o777, 0o600)
  await exchange('rollback')
  assert.equal(localMcpPorts.at(-1), undefined)
  assert.equal(fallbackPorts.at(-1), undefined)
  assert.equal(assembly.controller.snapshot().currentVersionId, null)
  assert.equal(JSON.parse(await readFile(record)).currentVersionId, null)
  assert.equal(runtime.services.transport, stableTransport); assert.equal(runtime.gateway.address.port, port)
  assert.equal(process.pid, parent); assert.equal(clientCloses, 0)
  await runtime.close(); assert.equal(clientCloses, 1)
  assert.equal(assembly.controller.snapshot().phase, 'closed')
  assert.ok(calls.every(method => method === 'pty_list'))
})
