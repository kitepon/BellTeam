import { createSyntheticNotificationsProcess } from './helpers/notifications-process.mjs'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import test from 'node:test'
import { createApplicationRuntime } from '../src/application-runtime.mjs'
import { createApplicationFeatures } from '../src/application-features.mjs'
import { BotRegistry } from '../src/bot-registry.mjs'
import { FeatureSettings } from '../src/feature-settings.mjs'
import { OwnerProfile } from '../src/owner-profile.mjs'
import { UserRules } from '../src/user-rules.mjs'

const appRoot = fileURLToPath(new URL('../', import.meta.url))

test('監視開始に失敗した本体は取得済み監視と機能のsocketを解放し、元の失敗を返す', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-start-failure-'))
  const home = join(root, 'home'), socketPath = join(root, 'calls.sock')
  const seedPath = join(root, 'seed.json')
  await writeFile(seedPath, JSON.stringify({ schema: 'bellteam.bots.v1', bots: [] }))
  const bots = new BotRegistry({ seedPath, botsRoot: join(root, 'bots') })
  const settings = new FeatureSettings({ root, environment: {} })
  const ownerProfile = new OwnerProfile({ root }), userRules = new UserRules({ root })
  for (const value of [bots, settings, ownerProfile, userRules]) await value.initialize()
  await settings.update('callBridge', { enabled: true,
    values: { url: 'http://127.0.0.1:9/mcp' } })
  let clientClosed = 0
  const runtime = await createApplicationRuntime({ root, appRoot, home,
    environment: { BELLTEAM_WEB_PORT: '0', BELLTEAM_INTERNAL_PORT: '0', BELLTEAM_CALL_BRIDGE_SOCKET: socketPath },
    bootstrap: { createNotificationsProcess: createSyntheticNotificationsProcess, bots, settings, ownerProfile, userRules,
      aiterm: { command: 'synthetic-aiterm', args: ['/synthetic/native.js', '--execution-interrupt'] },
      refreshGlobalInstructions: async () => {} },
    client: { async close() { clientClosed++ } },
  })
  t.after(async () => { await runtime.close(); await rm(root, { recursive: true, force: true }) })
  const failure = Object.assign(new Error('synthetic rooms watcher resource failure'), { code: 'EMFILE' })
  runtime.services.rooms.watch = async () => {
    assert.equal(runtime.services.store.listeners.size, 1)
    assert.ok((await stat(socketPath)).isSocket())
    throw failure
  }
  await assert.rejects(runtime.start(), error => error === failure)
  assert.equal(runtime.services.store.listeners.size, 0)
  assert.equal(runtime.server.listening, false)
  assert.equal(runtime.internalServer.listening, false)
  assert.equal(runtime.services.scheduler.timer, null)
  assert.equal(runtime.services.messenger.store, runtime.services.store)
  await assert.rejects(stat(socketPath), { code: 'ENOENT' })
  assert.equal(clientClosed, 1)
  await runtime.close()
  assert.equal(clientClosed, 1)
})

test('実HTTP終了のwatch例外を呼出元へ返し、後続の資源も解放して再closeで同じ結果を返す', { timeout: 5000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-watch-close-failure-'))
  const home = join(root, 'home'), socketPath = join(root, 'calls.sock')
  const seedPath = join(root, 'seed.json')
  await writeFile(seedPath, JSON.stringify({ schema: 'bellteam.bots.v1', bots: [] }))
  const bots = new BotRegistry({ seedPath, botsRoot: join(root, 'bots') })
  const settings = new FeatureSettings({ root, environment: {} })
  const ownerProfile = new OwnerProfile({ root }), userRules = new UserRules({ root })
  for (const value of [bots, settings, ownerProfile, userRules]) await value.initialize()
  await settings.update('callBridge', { enabled: true,
    values: { url: 'http://127.0.0.1:9/mcp' } })
  let clientClosed = 0, notificationsClosed = 0, failure
  const runtime = await createApplicationRuntime({ root, appRoot, home,
    environment: { BELLTEAM_WEB_PORT: '0', BELLTEAM_INTERNAL_PORT: '0', BELLTEAM_CALL_BRIDGE_SOCKET: socketPath },
    bootstrap: { createNotificationsProcess: createSyntheticNotificationsProcess, bots, settings, ownerProfile, userRules,
      aiterm: { command: 'synthetic-aiterm', args: ['/synthetic/native.js', '--execution-interrupt'] },
      refreshGlobalInstructions: async () => {} },
    client: { async call() { return { content: [{ type: 'text', text: '(セッション無し)' }] } }, async close() { clientClosed++ } },
  })
  t.after(async () => { await runtime.close().catch(() => {}); await rm(root, { recursive: true, force: true }) })
  const watch = runtime.services.store.watch.bind(runtime.services.store)
  const original = new Error('synthetic real HTTP watch close failure')
  runtime.services.store.watch = async (...args) => {
    const stop = await watch(...args)
    return () => { stop(); throw original }
  }
  const closeNotifications = runtime.services.notifications.close.bind(runtime.services.notifications)
  runtime.services.notifications.close = async () => { notificationsClosed++; await closeNotifications() }
  await runtime.start()
  if (!runtime.server.listening) await once(runtime.server, 'listening')
  if (!runtime.internalServer.listening) await once(runtime.internalServer, 'listening')
  assert.ok((await stat(socketPath)).isSocket())
  const firstClose = runtime.close()
  assert.equal(runtime.close(), firstClose)
  await assert.rejects(firstClose, error => {
    failure = error
    assert.equal(error.message, 'APPLICATION_CLOSE_FAILED')
    assert.equal(error.errors[0].message, 'MESSAGE_WATCH_CLOSE_FAILED')
    return error.errors[0].errors[0] === original
  })
  assert.equal(runtime.services.store.listeners.size, 0)
  assert.equal(runtime.server.listening, false)
  assert.equal(runtime.internalServer.listening, false)
  await assert.rejects(stat(socketPath), { code: 'ENOENT' })
  assert.equal(clientClosed, 1)
  assert.equal(notificationsClosed, 1)
  assert.equal(runtime.close(), firstClose)
  await assert.rejects(runtime.close(), error => error === failure)
})

test('runtime factoryのimportだけでは本体起動・台帳作成・CLI接続をしない', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'bellteam-runtime-import-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const root = join(directory, 'not-created')
  const module = new URL('../src/application-runtime.mjs', import.meta.url).href
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { existsSync } from 'node:fs';
    const module = await import(${JSON.stringify(module)});
    assert.equal(typeof module.createApplicationRuntime, 'function');
    assert.equal(existsSync(${JSON.stringify(root)}), false);
    console.log('import-only');
  `], { env: { ...process.env, BELLTEAM_ROOT: root }, timeout: 15000 })
  assert.equal(stdout.trim(), 'import-only')
})

test('隔離した本体を組み立て、公開/内部API・設定通知・終了と保存を一緒に保つ', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-application-'))
  const home = join(root, 'home')
  await mkdir(join(root, 'logs'), { recursive: true })
  const seedPath = join(root, 'seed.json')
  await writeFile(seedPath, JSON.stringify({ schema: 'bellteam.bots.v1', bots: [] }))
  const bots = new BotRegistry({ seedPath, botsRoot: join(root, 'bots') })
  const settings = new FeatureSettings({ root, environment: {} })
  const ownerProfile = new OwnerProfile({ root })
  const userRules = new UserRules({ root })
  for (const value of [bots, settings, ownerProfile, userRules]) await value.initialize()
  const socketPath = join(root, 'calls.sock')
  await settings.update('callBridge', { enabled: true, values: { url: 'http://127.0.0.1:9/mcp' } })
  const calls = [], closed = []
  const runtime = await createApplicationRuntime({ root, appRoot, home,
    environment: { BELLTEAM_WEB_PORT: '0', BELLTEAM_INTERNAL_PORT: '0', BELLTEAM_CALL_BRIDGE_SOCKET: socketPath },
    bootstrap: { createNotificationsProcess: createSyntheticNotificationsProcess, bots, settings, ownerProfile, userRules, aiterm: { command: 'synthetic-aiterm', args: ['/synthetic/native.js', '--execution-interrupt'] } },
    client: { async call(name) {
      calls.push(name)
      return { content: [{ type: 'text', text: '(セッション無し)' }], _meta: { 'aiterm/seat_turns': { schema: 'aiterm.seat-turns.v1', seats: [] } } }
    }, async close() { closed.push('client') } },
  })
  let stopped = false
  t.after(async () => { if (!stopped) await runtime.close(); await rm(root, { recursive: true, force: true }) })
  assert.equal(runtime.server.listening, false)
  assert.equal(runtime.internalServer.listening, false)
  assert.equal(runtime.services.scheduler.timer, null)
  assert.deepEqual(calls, [])
  await assert.rejects(stat(socketPath), { code: 'ENOENT' })
  await runtime.start()
  if (!runtime.server.listening) await once(runtime.server, 'listening')
  if (!runtime.internalServer.listening) await once(runtime.internalServer, 'listening')
  // The started body watches its own loop: a stall writes one line.
  const stderr = [], write = process.stderr.write.bind(process.stderr)
  const block = async () => { for (const until = Date.now() + 700; Date.now() < until;); await new Promise(resolve => setTimeout(resolve, 250)) }
  const stallLines = () => stderr.filter(line => line.startsWith('BellTeam loop stall:') && line.includes('process=body ')).length
  const capture = async () => {
    stderr.length = 0
    process.stderr.write = chunk => { stderr.push(String(chunk)); return true }
    try { await block() } finally { process.stderr.write = write }
    return stallLines()
  }
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.equal(await capture(), 1)
  const base = `http://127.0.0.1:${runtime.gateway.address.port}`
  const internal = `http://127.0.0.1:${runtime.internalServer.address().port}`
  assert.deepEqual(await (await fetch(base + '/healthz')).json(), { status: 'ok' })
  assert.deepEqual(await (await fetch(internal + '/healthz')).json(), { status: 'ok' })
  assert.equal((await (await fetch(base + '/api/setup')).json()).phase, 'select_harness')
  assert.ok((await (await fetch(base + '/api/settings')).json()).settings.every(value => value.enabled === (value.id === 'callBridge')))
  assert.ok((await stat(socketPath)).isSocket())
  const rules = await fetch(base + '/api/user-rules', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'synthetic preserved rule' }) })
  assert.equal(rules.status, 200)
  const response = await fetch(base + '/api/events')
  const reader = response.body.getReader()
  assert.match(new TextDecoder().decode((await reader.read()).value), /event: ready/)
  await settings.update('routing', { enabled: false })
  assert.match(new TextDecoder().decode((await reader.read()).value), /"featureId":"routing"/)
  for (const [value, method, name] of [
    [runtime.services.scheduler, 'stop', 'scheduler'], [runtime.services.idleSessions, 'stop', 'idle'],
    [runtime.services.selfTurns, 'stop', 'self'], [runtime.services.seatTurns, 'stop', 'seat'],
    [runtime.server, 'close', 'web'], [runtime.internalServer, 'close', 'internal'],
    [runtime.features, 'close', 'features'], [runtime.services.notifications, 'close', 'notifications'],
  ]) {
    const original = value[method].bind(value)
    value[method] = (...args) => { closed.push(name); return original(...args) }
  }
  await runtime.close(); stopped = true
  assert.equal(await capture(), 0)
  assert.deepEqual(closed, ['scheduler', 'idle', 'self', 'seat', 'web', 'internal', 'features', 'client', 'notifications'])
  // The stream ends when the body closes it (the gateway still answers until the very last step): a clean end or a reset, never a hang.
  assert.equal(await reader.read().then(({ done }) => done, () => true), true)
  assert.equal(runtime.services.scheduler.timer, null)
  assert.equal(runtime.services.idleSessions.timer, null)
  await assert.rejects(stat(socketPath), { code: 'ENOENT' })
  assert.equal(await userRules.get(), 'synthetic preserved rule\n')
  assert.ok(calls.every(name => name === 'pty_list'))
})

test('追加機能は設定反映と通信資源を所有し、無効化後も設定値とCLIの他項目を保持する', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-runtime-features-'))
  const home = join(root, 'home'), socketPath = join(root, 'calls.sock')
  const settings = new FeatureSettings({ root, environment: {} })
  await settings.initialize()
  const changes = [], errors = [], configurations = []
  const features = createApplicationFeatures({ home, callBridgeHeaders: join(root, 'auth/headers'),
    environment: { BELLTEAM_CALL_BRIDGE_SOCKET: socketPath }, aiterm: { command: 'synthetic-aiterm', args: ['/synthetic/native.js', '--execution-interrupt'] },
    services: { bots: new Map(), messenger: {}, settings, diagnostics: { async record(value) { errors.push(value) } },
      notifications: { async configure(value) { configurations.push(value) } }, transport: { runningBots: async () => new Set() } },
    notify: value => changes.push(value),
  })
  t.after(async () => { await features.close(); await rm(root, { recursive: true, force: true }) })
  await features.initialize()
  const configPath = join(home, '.claude.json')
  const baseline = JSON.parse(await readFile(configPath, 'utf8'))
  await writeFile(configPath, JSON.stringify({ ...baseline, unrelated: 'preserved', mcpServers: { ...baseline.mcpServers, custom: { command: 'synthetic-custom' } } }))
  await settings.update('callBridge', { enabled: true, values: { url: 'http://127.0.0.1:9/mcp' } })
  assert.ok((await stat(socketPath)).isSocket())
  const members = await new Promise((resolve, reject) => {
    const req = request({ socketPath, path: '/v0/directory' }, response => { let body = ''; response.setEncoding('utf8'); response.on('data', text => { body += text }); response.on('end', () => resolve(JSON.parse(body))) })
    req.on('error', reject); req.end()
  })
  assert.deepEqual(members, { schema: 'bellteam.call-directory.v1', members: [] })
  // 2026-11-28: no bearer on disk (it is the auth module's); a file an older version wrote is removed when the bridge is configured
  await assert.rejects(stat(join(root, 'auth/headers')), { code: 'ENOENT' })
  await settings.update('callBridge', { enabled: false })
  await assert.rejects(stat(socketPath), { code: 'ENOENT' })
  assert.deepEqual(settings.configuration('callBridge'), { enabled: false, url: 'http://127.0.0.1:9/mcp' })
  const final = JSON.parse(await readFile(configPath, 'utf8'))
  assert.equal(final.unrelated, 'preserved')
  assert.deepEqual(final.mcpServers.custom, { command: 'synthetic-custom' })
  assert.equal(final.mcpServers['call-bridge'], undefined)
  assert.deepEqual(changes.map(value => value.featureId), ['callBridge', 'callBridge'])
  assert.equal(configurations.length, 1)
  assert.deepEqual(errors, [])
})

test('任意機能の起動失敗を残して他を起動し、設定保存は既存ターンの終了を待たない', { timeout: 3000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-feature-failure-'))
  const settings = new FeatureSettings({ root, environment: {} })
  await settings.initialize()
  const bot = { id: 'bot-synthetic', project: join(root, 'bot') }
  const idle = { id: 'bot-idle', project: join(root, 'idle') }
  const records = [], notifications = [], stopped = [], listed = []
  let rejectStop
  const pendingStop = new Promise((_, reject) => { rejectStop = reject })
  let configuring = 0
  const features = createApplicationFeatures({ home: join(root, 'home'),
    callBridgeHeaders: join(root, 'auth/headers'), environment: {},
    aiterm: { command: 'synthetic-aiterm', args: ['/synthetic/native.js', '--execution-interrupt'] },
    services: { bots: new Map([[bot.id, bot], [idle.id, idle]]), messenger: {}, settings,
      diagnostics: { async record(value) { records.push(value) } },
      notifications: { async configure() { if (configuring++ === 0) throw Object.assign(new Error('synthetic provider failure'), { code: 'SYNTHETIC_PROVIDER_FAILURE' }) } },
      // One pty_list for all members (the per-member read cost ~50 s on production, 2026-11-14).
      transport: { async runningBots(members) { listed.push(members.map(value => value.id)); return new Set([bot.id]) }, stopForConfiguration(value) { stopped.push(value.id); return pendingStop } },
    }, notify: value => notifications.push(value),
  })
  t.after(async () => { await features.close(); await rm(root, { recursive: true, force: true }) })
  await features.initialize()
  assert.equal(records[0].code, 'SERVER_FEATURE_CONFIGURATION_FAILED')
  assert.equal(records[0].diagnostic_log, 'notifications')
  await settings.update('notifications', { enabled: false })
  const saved = await settings.update('callBridge', { enabled: true, values: { url: 'http://127.0.0.1:9/mcp' } })
  assert.equal(saved.enabled, true)
  assert.deepEqual(listed, [[bot.id, idle.id]])
  assert.deepEqual(stopped, [bot.id])
  assert.equal(records.length, 1)
  rejectStop(Object.assign(new Error('synthetic interruption failure'), { code: 'SYNTHETIC_INTERRUPTION' }))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(records.at(-1).code, 'SERVER_CALL_CONFIGURATION_FAILED')
  assert.equal(records.at(-1).diagnostic_log, 'SYNTHETIC_INTERRUPTION')
  assert.equal(settings.configuration('callBridge').enabled, true)
  // A member seat that could not be closed is that seat's state, never a settings error (production 2026-11-14: AITERM_TURN_NOT_TAKEN -> FEATURE_APPLY_FAILED).
  assert.equal(settings.list().find(item => item.id === 'callBridge').error, undefined)
  assert.deepEqual(notifications.map(value => value.featureId), ['notifications', 'callBridge'])
})

test('a relay that is not reachable yet at start is retried and leaves no feature-configuration row; the module reports it', { timeout: 3000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-feature-transient-'))
  const settings = new FeatureSettings({ root, environment: {} })
  await settings.initialize()
  const records = [], tries = []
  const features = createApplicationFeatures({ recoveryDelayMs: 5, home: join(root, 'home'), callBridgeHeaders: join(root, 'auth/headers'), environment: {},
    aiterm: { command: 'synthetic-aiterm', args: ['/synthetic/native.js', '--execution-interrupt'] },
    services: { bots: new Map(), messenger: {}, settings, diagnostics: { async record(value) { records.push(value) } },
      notifications: { async configure() { if (tries.push(1) === 1) throw Object.assign(new Error('relay'), { code: 'PUSH_RELAY_RESPONSE_INVALID' }) } },
      transport: { async runningBots() { return new Set() } } }, notify: () => {} })
  t.after(async () => { await features.close(); await rm(root, { recursive: true, force: true }) })
  await features.initialize()
  while (tries.length < 2) await new Promise(resolve => setTimeout(resolve, 5))
  assert.deepEqual(records, [])
})

test('Z-c起動/停止の接点: listen後・dispatch前に一度、失敗/期限でもdispatch、起動中signalはdrain主張なしで同じclose', { timeout: 10000 }, async t => {
  const runtimes = []
  const build = async () => {
    const root = await mkdtemp(join(tmpdir(), 'bellteam-lifecycle-'))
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
      client: { async call() { return { content: [{ type: 'text', text: '(セッション無し)' }] } }, async close() {} },
    })
    runtimes.push([runtime, root])
    const events = []
    runtime.services.scheduler.start = () => events.push('dispatch')
    const stop = runtime.services.scheduler.stop.bind(runtime.services.scheduler)
    runtime.services.scheduler.stop = () => { events.push('close'); return stop() }
    return { runtime, events }
  }
  t.after(async () => { for (const [runtime, root] of runtimes) { await runtime.close(); await rm(root, { recursive: true, force: true }) } })

  const normal = await build()
  normal.runtime.services.lifecycle = {
    afterListenReady: () => normal.events.push(['ready', normal.runtime.server.listening, normal.runtime.internalServer.listening, normal.runtime.gateway.address.port > 0]),
    onShutdownSignal: input => normal.events.push(['signal', input.phase]),
  }
  await normal.runtime.start()
  await normal.runtime.stop()
  assert.deepEqual(normal.events, [['ready', true, true, true], 'dispatch', ['signal', 'running'], 'close'])
  assert.equal(normal.runtime.server.listening, false)

  const failing = await build()
  failing.runtime.services.lifecycle = { afterListenReady: async () => { failing.events.push('ready'); throw new Error('synthetic seat unavailable') } }
  await failing.runtime.start()
  assert.deepEqual(failing.events, ['ready', 'dispatch'])

  const slow = await build()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  slow.runtime.services.lifecycle = { afterListenReady: () => {
    setImmediate(() => t.mock.timers.tick(60_000))
    return new Promise(() => {})
  } }
  await slow.runtime.start()
  t.mock.timers.reset()
  assert.deepEqual(slow.events, ['dispatch'])

  const early = await build()
  early.runtime.services.lifecycle = {
    afterListenReady: () => { early.events.push('recovery'); stopping = early.runtime.stop(); return new Promise(() => {}) },
    onShutdownSignal: async input => { early.events.push(['signal', input.phase]) },
  }
  let stopping
  await assert.rejects(early.runtime.start(), { code: 'STARTUP_INTERRUPTED' })
  await stopping
  assert.deepEqual(early.events, ['recovery', ['signal', 'starting'], 'close'])
  assert.equal(early.runtime.server.listening, false)
  assert.equal(early.runtime.internalServer.listening, false)
})

test('a relay that answered badly at start is reapplied through the ordinary configure and its own stale error clears; a code that is not transient is not retried', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-feature-recover-'))
  const settings = new FeatureSettings({ root, environment: {} })
  await settings.initialize()
  const calls = [], records = []
  const run = async code => {
    calls.length = 0
    let n = 0
    const features = createApplicationFeatures({ recoveryDelayMs: 5, home: join(root, 'home'), callBridgeHeaders: join(root, 'auth/headers'), environment: {},
      aiterm: { command: 'synthetic-aiterm', args: [] },
      services: { bots: new Map(), messenger: {}, settings, diagnostics: { async record(value) { records.push(value) } }, transport: {},
        notifications: { async configure() { calls.push(++n); if (n === 1) throw Object.assign(new Error('x'), { code }) } } }, notify() {} })
    await features.initialize()
    const early = settings.errors.get('notifications')?.code ?? null
    await new Promise(resolve => setTimeout(resolve, 60))
    const late = settings.errors.get('notifications')?.code ?? null
    await features.close()
    return { early, late, calls: calls.length }
  }
  t.after(() => rm(root, { recursive: true, force: true }))
  assert.deepEqual(await run('PUSH_RELAY_RESPONSE_INVALID'), { early: 'PUSH_RELAY_RESPONSE_INVALID', late: null, calls: 2 })
  assert.deepEqual(await run('PUSH_NOT_CONFIGURED'), { early: 'PUSH_NOT_CONFIGURED', late: 'PUSH_NOT_CONFIGURED', calls: 1 })
})

test('recovery clears only the same error: a newer different error stays', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-feature-newer-'))
  const settings = new FeatureSettings({ root, environment: {} })
  await settings.initialize()
  let n = 0
  const features = createApplicationFeatures({ recoveryDelayMs: 5, home: join(root, 'home'), callBridgeHeaders: join(root, 'auth/headers'), environment: {},
    aiterm: { command: 'synthetic-aiterm', args: [] },
    services: { bots: new Map(), messenger: {}, settings, diagnostics: { async record() {} }, transport: {},
      notifications: { async configure() { if (n++ === 0) throw Object.assign(new Error('x'), { code: 'PUSH_RELAY_CONNECTION_FAILED' }); settings.setError('notifications', { code: 'NEWER_FAILURE' }) } } }, notify() {} })
  t.after(async () => { await features.close(); await rm(root, { recursive: true, force: true }) })
  await features.initialize()
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(settings.errors.get('notifications').code, 'NEWER_FAILURE')
})

test('a usage module that refuses the recovered key is only logged: no unhandled rejection after a successful retry', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-feature-compat-'))
  const settings = new FeatureSettings({ root, environment: {} })
  await settings.initialize()
  const rejected = [], onRejection = reason => rejected.push(reason)
  process.on('unhandledRejection', onRejection)
  const original = settings.setError.bind(settings)
  settings.setError = (id, error) => { if (error?.recovered) throw Object.assign(new Error('USAGE_INPUT_INVALID'), { code: 'USAGE_INPUT_INVALID' }); return original(id, error) }
  let n = 0
  const features = createApplicationFeatures({ recoveryDelayMs: 5, home: join(root, 'home'), callBridgeHeaders: join(root, 'auth/headers'), environment: {},
    aiterm: { command: 'synthetic-aiterm', args: [] },
    services: { bots: new Map(), messenger: {}, settings, diagnostics: { async record() {} }, transport: {},
      notifications: { async configure() { if (n++ === 0) throw Object.assign(new Error('x'), { code: 'PUSH_RELAY_RESPONSE_INVALID' }) } } }, notify() {} })
  t.after(async () => { process.off('unhandledRejection', onRejection); await features.close(); await rm(root, { recursive: true, force: true }) })
  await features.initialize()
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.equal(n, 2)
  assert.deepEqual(rejected, [])
})

test('seats are resumed only once the internal MCP port answers, and before the public socket opens', { timeout: 10000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-resume-order-'))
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
    client: { async call() { return { content: [{ type: 'text', text: '(セッション無し)' }] } }, async close() {} },
  })
  t.after(async () => { await runtime.close(); await rm(root, { recursive: true, force: true }) })
  const seen = []
  runtime.services.execution = { controller: {
    snapshot: () => ({ phase: 'running', available: true }),
    async start() {
      const status = await new Promise((resolve, reject) => request({ host: '127.0.0.1', port: runtime.internalServer.address().port, path: '/mcp', method: 'POST' },
        response => { response.resume(); resolve(response.statusCode) }).on('error', reject).end('{}'))
      seen.push([status > 0, runtime.server.listening])
    },
  } }
  await runtime.start()
  assert.deepEqual(seen, [[true, false]])
})
