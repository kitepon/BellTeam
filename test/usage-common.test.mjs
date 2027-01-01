import test from 'node:test'
import { createUsageProjection } from '../src/usage/projection.mjs'
import { createUsageServices } from '../src/usage/services.mjs'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:net'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { createApplicationRuntime } from '../src/application-runtime.mjs'
import { createUsageAssembly } from '../src/usage-assembly.mjs'
import { createUsageParentEffects } from '../src/usage-parent-effects.mjs'
import { USAGE_STATE_COMPATIBILITY } from '../src/usage/state-compatibility.mjs'
import { assertModuleCatalogRelease } from '../src/module-release.mjs'
import { BotRegistry } from '../src/bot-registry.mjs'
import { OwnerProfile } from '../src/owner-profile.mjs'
import { UserRules } from '../src/user-rules.mjs'
import { createSyntheticNotificationsProcess } from './helpers/notifications-process.mjs'
import { createFixtureJobClient } from './fixtures/update-job-client.mjs'

test('usage staged parent assembly authenticates HTTP and seat callers and uses one controller for durable updates', { timeout: 20000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'usage-common-')), children = []
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'state'))
  const seedPath = join(root, 'seed.json')
  await writeFile(seedPath, JSON.stringify({ schema: 'bellteam.bots.v1', bots: [
    { id: 'bot-fixture', name: 'Fixture', harness: 'codex', session: 'bot-fixture', project: join(root, 'bots/bot-fixture') },
  ] }))
  const bots = new BotRegistry({ seedPath, botsRoot: join(root, 'bots') }), ownerProfile = new OwnerProfile({ root }), userRules = new UserRules({ root })
  for (const value of [bots, ownerProfile, userRules]) await value.initialize()
  const versions = ['a'.repeat(64), 'c'.repeat(64)], source = 'b'.repeat(40)
  let graph = { bots }, published = versions[0], sharedCloses = 0
  const prepareUsageRelease = async (versionId, options) => {
    const descriptor = { versionId, sourceCommit: source, protocolVersion: 1, platform: { os: 'linux', arch: 'amd64' }, stateCompatibility: USAGE_STATE_COMPATIBILITY,
      appRoot: `/run/bellteam-maintenance/usage/releases/${versionId}/payload` }
    if (options.expectedRelease) assertModuleCatalogRelease('usage', options.expectedRelease, descriptor)
    return descriptor
  }
  const effects = createUsageParentEffects({ getServices: () => graph, getFeatures: () => ({ onChange: graph.settings?.onChange }) })
  const usageAssembly = createUsageAssembly({ root, getServices: () => graph, onEffect: effects, prepareRelease: prepareUsageRelease,
    spawnProcess: (entry, args, options) => {
      assert.equal(entry, '/usr/local/libexec/bellteam-usage-start')
      for (const child of children) { assert.notEqual(child.exitCode, null); assert.equal(child.connected, false); assert.equal(child.stdout.closed, true); assert.equal(child.stderr.closed, true) }
      const child = spawn(process.execPath, [new URL('./fixtures/usage-runtime-child.mjs', import.meta.url).pathname, root, args[0]], options)
      children.push(child); return child
    } })
  t.after(() => usageAssembly.close())
  await usageAssembly.initializeSettings()
  assert.equal(usageAssembly.controller.snapshot().phase, 'initializing')
  assert.equal(usageAssembly.facade.settings.list().length, 7)
  const hostUpdateClient = { ...createFixtureJobClient(root), jobs: async () => ({ jobs: [] }), capabilities: async () => ({ supported: false, reason: 'HOST_UPDATE_UNAVAILABLE', currentRequestId: null, previousRequestId: null }),
    catalog: async id => {
      const url = `https://github.com/kitepon/BellTeam/releases/download/updates-20261104T000000Z/usage-${source}-linux-amd64.tar.gz`
      return { schema: 'bellteam.update-catalog.selection.v1', catalogSha256: 'd'.repeat(64), publishedAt: '2026-11-04T00:00:00Z', expiresAt: '2099-01-01T00:00:00Z',
        publication: { status: 'verified', checkedAt: '2026-11-04T00:00:00Z', error: null }, release: id !== 'usage' ? null : {
          componentId: id, versionId: published, sourceCommit: source, platform: { os: 'linux', arch: 'amd64' }, changes: ['usage fixture'],
          compatibility: { nodeMajor: 26, parentProtocol: 1, stateSchema: null, containerUpdate: null, stateCompatibility: USAGE_STATE_COMPATIBILITY },
          artifact: { kind: 'archive', archive: { url, sha256: published, bytes: 1000 }, bundle: { url: url + '.sigstore.json', sha256: 'e'.repeat(64), bytes: 100 }, signerCommit: source },
        } }
    } }
  const allocation = createServer()
  await new Promise(resolve => allocation.listen(0, '127.0.0.1', resolve))
  const internalPort = allocation.address().port
  await new Promise(resolve => allocation.close(resolve))
  const runtime = await createApplicationRuntime({ root, appRoot: new URL('../', import.meta.url).pathname, home: join(root, 'home'),
    environment: { BELLTEAM_WEB_PORT: '0', BELLTEAM_INTERNAL_PORT: String(internalPort), BELLTEAM_REMOTE_SEAT_PORT: '0' },
    bootstrap: { bots, settings: usageAssembly.facade.settings, ownerProfile, userRules, usageAssembly, attachUsageServices: value => { graph = value },
      refreshGlobalInstructions: async () => {}, aiterm: { command: 'synthetic-aiterm', args: [] },
      createNotificationsProcess: createSyntheticNotificationsProcess, hostUpdateClient, prepareUsageRelease },
    client: { call: async () => ({ content: [{ type: 'text', text: '(セッション無し)' }] }), close: async () => { sharedCloses++ } } })
  t.after(() => runtime.close())
  // This fixture covers the parent wiring; it does not launch AI or shell producers.
  for (const producer of ['scheduler', 'selfTurns', 'seatTurns', 'idleSessions']) runtime.services[producer].start = () => {}
  assert.equal(runtime.services.settings, usageAssembly.facade.settings)
  assert.equal(usageAssembly.controller.snapshot().available, true)
  await runtime.start()
  const port = runtime.gateway.address.port, parent = process.pid
  const call = async (path, body, { internal = false, seat = undefined, method = body ? 'POST' : 'GET' } = {}) => {
    const target = internal ? runtime.internalServer.address().port : port
    const response = await fetch(`http://127.0.0.1:${target}${path}`, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(seat ? { 'X-Bellteam-Seat': seat } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) })
    return { response, value: await response.json() }
  }
  let result = await call('/api/settings/routing', { enabled: false }, { method: 'PATCH' })
  assert.equal(result.response.status, 200, JSON.stringify(result.value))
  assert.equal(result.value.setting.enabled, false)
  result = await call('/api/secret-requests', { botId: 'bot-fixture', toolId: 'fixture', label: 'key', message: 'synthetic' }, { internal: true })
  assert.equal(result.response.status, 403)
  result = await call('/api/secret-requests', { botId: 'forged-other-bot', toolId: 'fixture', label: 'key', message: 'synthetic' }, { internal: true, seat: 'bot-fixture' })
  assert.equal(result.response.status, 201, JSON.stringify(result.value))
  const id = result.value.request.id
  assert.equal(result.value.request.botId, 'bot-fixture')
  const mcp = new Client({ name: 'usage-fixture', version: '0' }, { capabilities: {} })
  await mcp.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${internalPort}/mcp`), { requestInit: { headers: { 'X-Bellteam-Seat': 'bot-fixture' } } }))
  t.after(() => mcp.close())
  const card = await mcp.callTool({ name: 'request_secret', arguments: { toolId: 'mcp-fixture', label: 'key', message: 'synthetic MCP' } })
  assert.equal(JSON.parse(card.content[0].text).request.botId, 'bot-fixture')
  await mcp.close()
  result = await call('/api/secret-requests/' + id)
  assert.equal(result.response.status, 200); assert.equal(result.value.request.status, 'pending')
  const update = async action => {
    const plan = await call('/api/updates/plans', { scope: 'component', componentId: 'usage', ...(action ? { action } : {}) })
    assert.equal(plan.response.status, 200, JSON.stringify(plan.value))
    const requestId = randomUUID()
    const started = await call('/api/updates/operations', { planId: plan.value.plan.planId, requestId, confirmContainerRestart: false })
    assert.equal(started.response.status, 202, JSON.stringify(started.value))
    for (let i = 0; i < 200; i++) {
      const { value } = await call('/api/updates/operations/' + requestId)
      if (['completed', 'failed', 'unknown'].includes(value.operation.phase)) { assert.equal(value.operation.phase, 'completed', JSON.stringify(value)); return }
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.fail('usage operation did not complete')
  }
  await update(); published = versions[1]; await update(); await update('rollback')
  assert.equal(usageAssembly.controller.snapshot().currentVersionId, versions[0])
  result = await call('/api/secret-requests/' + id)
  assert.equal(result.value.request.status, 'pending')
  assert.equal(runtime.gateway.address.port, port); assert.equal(process.pid, parent); assert.equal(sharedCloses, 0)
  await runtime.close(); assert.equal(sharedCloses, 1)
  assert.equal(JSON.parse(await readFile(join(root, 'state/secret-requests', id + '.json'))).botId, 'bot-fixture')
  for (const child of children) assert.equal(child.exitCode, 0)
})

test('usage-projection-copy: every row of the machine, seen through what readers and the receiver get', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-projection-copy-'))
  const bots = new Map()
  const service = createUsageServices({ root, bots, rooms: new Map(), effect: async () => {}, onProjection: () => {} })
  const seed = await service.initializeSettings(); await service.initialize()
  t.after(async () => { await service.quiesce(); service.close(); await rm(root, { recursive: true, force: true }) })
  const rows = [...service.snapshot()], settings = rows.find(row => row.type === 'settings')
  const copy = createUsageProjection({ bots })
  const refused = (run, code) => assert.throws(run, { code })
  const send = generation => { for (const row of rows) copy.accept(row, generation) }
  // none: readers refused, nothing is taken without a seed or a snapshot
  refused(() => copy.list(), 'USAGE_PROJECTION_UNAVAILABLE')
  refused(() => copy.accept(settings, 'a'), 'USAGE_PROJECTION_GENERATION')
  refused(() => copy.commit('a'), 'USAGE_PROJECTION_INCOMPLETE')
  // seeded, then seeded again by the same and by another generation
  copy.seed(seed, 'a'); assert.ok(copy.list().length)
  copy.seed({ ...seed, revision: seed.revision + 1 }, 'a')
  copy.seed(seed, 'b'); assert.ok(copy.list().length)
  refused(() => copy.accept(settings, 'a'), 'USAGE_PROJECTION_GENERATION')
  // staging: rows, an incomplete commit, another generation's discard, a second begin, discard
  copy.begin('b'); copy.accept(settings, 'b')
  refused(() => copy.commit('b'), 'USAGE_PROJECTION_INCOMPLETE')
  copy.discard('other'); copy.accept(rows.find(row => row.type === 'onboarding'), 'b')
  copy.begin('b'); copy.discard('b')
  refused(() => copy.commit('b'), 'USAGE_PROJECTION_INCOMPLETE')
  // committed
  copy.begin('b'); send('b'); copy.commit('b')
  assert.ok(copy.onboarding())
  refused(() => copy.commit('b'), 'USAGE_PROJECTION_INCOMPLETE')
  refused(() => copy.accept(settings, 'b'), 'USAGE_PROJECTION_GENERATION') // not a newer revision
  copy.accept({ ...settings, revision: 1e9 }, 'b')
  // a later child's seed is held: readers keep the committed copy until its snapshot is complete
  copy.seed(seed, 'c'); assert.ok(copy.onboarding())
  refused(() => copy.accept({ ...settings, revision: 2e9 }, 'c'), 'USAGE_PROJECTION_GENERATION')
  copy.begin('c'); send('c'); copy.commit('c'); assert.ok(copy.onboarding())
  // a first snapshot without any seed
  const direct = createUsageProjection({ bots })
  direct.begin('d'); for (const row of rows) direct.accept(row, 'd'); direct.commit('d'); assert.ok(direct.list().length)
})

test('usage-projection: every row of the machine, seen through what a request gets', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-usage-projection-'))
  let failing = false, published = 0
  const service = createUsageServices({ root, bots: new Map(), rooms: new Map(), effect: async () => {},
    onProjection: async () => { published++; if (failing) throw new Error('not acknowledged') } })
  await service.initializeSettings(); await service.initialize()
  t.after(async () => { await service.quiesce(); service.close(); await rm(root, { recursive: true, force: true }) })
  const owner = { kind: 'owner', botId: null }, list = () => service.request('settings.list', {}, owner)
  const closed = run => assert.rejects(run, { code: 'USAGE_PROJECTION_UNAVAILABLE' })
  await list() // synced
  failing = true
  await closed(list()) // synced -> behind
  await closed(list()) // behind -> resyncing -> behind: a row was not acknowledged
  failing = false
  const before = published
  const [a, b] = await Promise.all([list(), list()]) // behind -> resyncing, shared -> synced
  assert.deepEqual(a, b)
  assert.ok(published > before)
  await list()
})
