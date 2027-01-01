import test from 'node:test'
import assert from 'node:assert/strict'
import { createUsageAssembly } from '../src/usage-assembly.mjs'
import { developerAccessAllowed } from '../src/distribution-profile.mjs'
import { copyFile, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

test('terminal credentials port reports cancelled terminal cards and answers their status once services are up (k1i)', async () => {
  let fail = false, ports
  const make = () => createUsageAssembly({ root: '/unused', getServices: () => ({ bots: new Map() }), onEffect() {},
    createProcess(value) {
      ports = value
      return { async initialize() { if (fail) throw new Error('INIT_FAILED') }, async activate() {}, close() {},
        request(method, { id }, context) {
          assert.equal(method, 'secrets.get')
          assert.equal(value.authorizeActor(method, context.capturedAuthorization).kind, 'system')
          const result = id === 'missing' ? Promise.reject(new Error('SECRET_REQUEST_NOT_FOUND'))
            : Promise.resolve({ id, botId: id === 'bot-card' ? 'bot-1' : null, status: 'cancelled' })
          Object.defineProperty(result, 'completion', { value: result }); return result
        } }
    } })
  const assembly = make(), seen = []
  const stop = assembly.credentials.watchCancelled(card => seen.push(card))
  const card = (id, botId, status) => ({ type: 'secret', revision: 1, value: { id, botId, roomId: null, toolId: 'terminal-key', label: 'l', message: 'm',
    at: '2027-01-01T00:00:00.000Z', status, ...(botId === null ? { terminalId: 't1', purpose: 'terminal.ssh' } : {}) } })
  ports.onSnapshotStart({ generation: 1 })
  assembly.facade.accept(card('a', null, 'cancelled'), 1)
  assembly.facade.accept(card('b', 'bot-1', 'cancelled'), 1)
  assembly.facade.accept(card('c', null, 'pending'), 1)
  assert.deepEqual(seen, [{ terminalId: 't1', purpose: 'terminal.ssh', requestId: 'a' }])
  stop(); assembly.facade.accept(card('c', null, 'cancelled'), 1); assert.equal(seen.length, 1)
  let answered = false
  const early = assembly.credentials.requestStatus('a').then(value => { answered = true; return value })
  await new Promise(resolve => setImmediate(resolve)); assert.equal(answered, false)
  await assembly.initializeServices()
  assert.equal(await early, 'cancelled')
  assert.equal(await assembly.credentials.requestStatus('bot-card'), null)
  assert.equal(await assembly.credentials.requestStatus('missing'), null)
  const closed = make(), waiting = closed.credentials.requestStatus('a')
  closed.close(); assert.equal(await waiting, null)
  fail = true
  const broken = make(), pending = broken.credentials.requestStatus('a')
  await assert.rejects(broken.initializeServices(), /INIT_FAILED/)
  assert.equal(await pending, null)
})

test('usage assembly retains captured authority and admission until actual completion after caller failure', async () => {
  let ports, options, finish, currentMethod
  const completion = new Promise(resolve => { finish = resolve })
  const attempt = Promise.reject(Object.assign(new Error('CALLER_TIMEOUT'), { code: 'CALLER_TIMEOUT' }))
  attempt.catch(() => {})
  Object.defineProperty(attempt, 'completion', { value: completion })
  const assembly = createUsageAssembly({ root: '/unused', getServices: () => ({ bots: new Map() }), onEffect: () => {},
    createProcess: value => {
      ports = value
      return { request(method, params, context) { currentMethod = method; options = context; return attempt } }
    } })
  const token = assembly.capture('settings.update', { kind: 'owner', botId: null })
  assert.equal(assembly.facade.settings.update('routing', { enabled: false }, { usageContext: token }), attempt)
  await assert.rejects(attempt, /CALLER_TIMEOUT/)
  assert.equal(ports.authorizeActor(currentMethod, options.capturedAuthorization).kind, 'owner')
  ports.admission.assertLease(options.usageLease)
  const ticket = ports.admission.close()
  let drained = false
  const draining = ports.admission.drain(ticket).then(() => { drained = true })
  await Promise.resolve(); assert.equal(drained, false)
  finish(); await draining
  assert.throws(() => ports.authorizeActor(currentMethod, token), /FORBIDDEN/)
  assert.throws(() => ports.admission.assertLease(options.usageLease), /NOT_ACCEPTED/)
  assert.throws(() => assembly.facade.settings.update('routing', {}, { usageContext: {} }), /FORBIDDEN/)
})

test('usage effect callbacks keep the original parent identity and bootstrap exposes only fixed environment values', async () => {
  let ports, assembly, callbackOptions
  const lease = Object.freeze({}), effect = Object.freeze({})
  assembly = createUsageAssembly({ root: '/unused', getServices: () => ({ bots: new Map() }),
    environment: { TYPESAFE_API_KEY: 'fixture', UNRELATED_SECRET: 'never sent', BELLTEAM_SUBSCRIPTION_ACCESS_MODE: 'developer' },
    onEffect: async () => {
      await Promise.resolve()
      return assembly.facade.settings.setError('routing', { code: 'FIXTURE_ERROR' }, { epoch: 2, usageContext: assembly.systemContext('settings.setError') })
    },
    createProcess: value => {
      ports = value
      return { callback(method, params, options) {
        assert.equal(method, 'settings.setError'); assert.equal(params.epoch, 2)
        assert.equal(value.authorizeActor(method, options.capturedAuthorization).kind, 'system')
        callbackOptions = options
        const result = Promise.resolve(null); Object.defineProperty(result, 'completion', { value: result }); return result
      } }
    } })
  assert.deepEqual(ports.bootstrap.environment, { TYPESAFE_API_KEY: 'fixture' })
  // a540: the mode is no gate; the permission still goes to the child because a usage release older than #2431 refuses developer mode without it (Z188 production start failure)
  assert.deepEqual(ports.bootstrap.subscription, { environment: 'Production', accessMode: 'developer', developerAccessAllowed })
  await ports.onEffect('settings.changed', {}, { usageLease: lease, usageEffect: effect })
  assert.equal(callbackOptions.usageLease, lease); assert.equal(callbackOptions.usageEffect, effect)
  assert.throws(() => ports.authorizeActor('settings.setError', callbackOptions.capturedAuthorization), /FORBIDDEN/)
})

test('public parent bootstrap retains the legacy subscription fields and no longer refuses developer mode (a540: no billing gate)', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-public-usage-assembly-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await copyFile(new URL('../src/usage-assembly.mjs', import.meta.url), join(root, 'usage-assembly.mjs'))
  await copyFile(new URL('../distribution/server/distribution-profile.mjs', import.meta.url), join(root, 'distribution-profile.mjs'))
  for (const path of ['members-admission.mjs', 'usage-process.mjs', 'usage']) {
    await symlink(new URL('../src/' + path, import.meta.url), join(root, path))
  }
  const { createUsageAssembly: createPublicAssembly } = await import(pathToFileURL(join(root, 'usage-assembly.mjs')))
  let bootstrap
  const options = { root: '/unused', getServices: () => ({ bots: new Map() }),
    createProcess: value => { bootstrap = value.bootstrap; return {} },
    environment: { BELLTEAM_SUBSCRIPTION_DEVELOPER_ACCESS_ALLOWED: 'true' } }
  createPublicAssembly(options)
  assert.deepEqual(bootstrap.subscription, { environment: 'Production', accessMode: 'subscription' })
  createPublicAssembly({ ...options, environment: { ...options.environment, BELLTEAM_SUBSCRIPTION_ACCESS_MODE: 'developer' } }) // starts: the mode gates nothing
  assert.deepEqual(bootstrap.subscription, { environment: 'Production', accessMode: 'developer', developerAccessAllowed: false }) // the public profile's own value, never the environment's
})

test('developer parent bootstrap keeps the key set every older usage archive accepts (2026-12-13 Body-first swap backoff)', () => {
  let bootstrap
  createUsageAssembly({ root: '/unused', environment: { BELLTEAM_SUBSCRIPTION_ACCESS_MODE: 'developer' }, getServices: () => ({ bots: new Map() }), createProcess: value => { bootstrap = value.bootstrap; return {} } })
  assert.deepEqual(Object.keys(bootstrap).sort(), ['environment', 'seatRuntime', 'subscription'])
  assert.deepEqual(Object.keys(bootstrap.subscription).sort(), ['accessMode', 'developerAccessAllowed', 'environment'])
})

test('C5 credentials facade captures system authority and routes native capabilities without exposing their source', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-credential-assembly-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  let ports
  const calls = []
  const childDto = { handle: 'child-handle', revision: 1, available: true }
  const assembly = createUsageAssembly({ root, getServices: () => ({ bots: new Map() }), onEffect() {},
    createProcess(value) {
      ports = value
      return { request(method, params, context) {
        assert.deepEqual(value.authorizeActor(method, context.capturedAuthorization), { kind: 'system', botId: null })
        calls.push({ method, params })
        const result = Promise.resolve(method === 'secrets.resolve' ? 'synthetic-value' : method === 'secrets.refresh' ? null : childDto)
        Object.defineProperty(result, 'completion', { value: result }); return result
      }, close() {} }
    } })
  t.after(() => assembly.close())
  const scope = { terminalId: 'owner-macbook', purpose: 'terminal.ssh' }, context = { ...scope, memberId: null }
  assert.deepEqual(await assembly.credentials.bind('request-a', scope), childDto)
  await assembly.credentials.withResolved(childDto.handle, context, value => assert.equal(value, 'synthetic-value'))
  assert.equal(calls.at(-1).method, 'secrets.resolve')
  const ref = '1f046271-3e79-4549-8f0b-79f2d6f729ae', revision = 'sha256:' + 'a'.repeat(64)
  const target = { host: '192.0.2.2', user: 'synthetic', port: 22 }
  assembly.credentials.setNativeProvider({ status: async current => ({ ref: current, target, credential: { provider: 'aiterm.native-ssh-key.v1', revision, available: true } }) })
  const dto = await assembly.credentials.registerNative({ ref, target }, scope)
  const count = calls.length
  await assembly.credentials.withResolved(dto.handle, context, capability => assert.deepEqual(capability, { nativeKeyRef: ref, revision }))
  assert.equal(calls.length, count)
  assert.equal(JSON.stringify(dto).includes(ref), false)
  assert.equal((await assembly.credentials.credential(dto.handle, context)).revision, 1)
  await assembly.credentials.refresh()
  assert.equal(calls.at(-1).method, 'secrets.refresh')
})

test('a one-shot terminal.login value reaches the consumer although the child revoked its handle during resolve', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-login-assembly-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const login = { terminalId: 'owner-macbook', purpose: 'terminal.login' }
  let assembly
  assembly = createUsageAssembly({ root, getServices: () => ({ bots: new Map() }), onEffect() {},
    createProcess() {
      return { request(method, params) {
        const result = (async () => {
          if (method !== 'secrets.resolve') return null
          await assembly.credentials.unbind(null, login) // the revoke lands before the value, as the child's unbound projection does
          return 'synthetic-login'
        })()
        Object.defineProperty(result, 'completion', { value: result }); return result
      }, close() {} }
    } })
  t.after(() => assembly.close())
  let got
  await assembly.credentials.withResolved('child-handle', { ...login, memberId: null }, value => { got = value })
  assert.equal(got, 'synthetic-login')
})

test('a non-callback system call made from an effect scope is a fresh root, also after the effect ended (a132)', async () => {
  let ports, assembly, later
  const requests = []
  assembly = createUsageAssembly({ root: '/unused', getServices: () => ({ bots: new Map() }),
    // The effect starts long-lived work (like the call-bridge listener) that calls usage after the effect returned.
    onEffect: async () => {
      // Scheduled inside the effect, run after it returned: the AsyncLocalStorage scope travels with it.
      later = new Promise(resolve => setImmediate(() =>
        resolve(assembly.facade.onboarding.prepareStartup({ id: 'bot-a' }, assembly.systemContext('onboarding.prepareStartup')))))
    },
    createProcess: value => {
      ports = value
      return {
        request(method, params, options) {
          requests.push(method); ports.admission.assertLease(options.usageLease)
          assert.equal(Object.hasOwn(options, 'usageEffect'), false)
          const result = Promise.resolve(null); Object.defineProperty(result, 'completion', { value: result }); return result
        },
        callback() { throw new Error('a non-callback method must not be sent as an effect callback') },
      }
    } })
  // A control-rooted effect carries no lease (usageLease null), as at startup activation.
  await ports.onEffect('settings.changed', {}, { usageLease: null, usageEffect: Object.freeze({}) })
  await later
  assert.deepEqual(requests, ['onboarding.prepareStartup'])
})

test('a fresh usage call during a usage exchange enters after resume instead of a refusal; authority is checked at once (a133)', async () => {
  let ports
  const calls = []
  const assembly = createUsageAssembly({ root: '/unused', getServices: () => ({ bots: new Map() }), onEffect: () => {},
    createProcess: value => {
      ports = value
      return { request(method, params, options) {
        ports.admission.assertLease(options.usageLease); calls.push(method)
        const result = Promise.resolve('ok'); Object.defineProperty(result, 'completion', { value: result }); return result
      } }
    } })
  const ticket = ports.admission.close()
  assert.throws(() => assembly.facade.settings.update('routing', {}, { usageContext: {} }), /FORBIDDEN/)
  const held = assembly.facade.settings.update('routing', { enabled: false }, { usageContext: assembly.capture('settings.update', { kind: 'owner', botId: null }) })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls, []) // held, not refused
  ports.admission.adopt(ticket, 'next-generation'); ports.admission.resume(ticket)
  assert.equal(await held, 'ok')
  assert.equal(await held.completion, 'ok')
  assert.deepEqual(calls, ['settings.update'])
})

test('credentials.put / erase reach the child as system-only secrets.put / secrets.erase and erase clears the selection', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-module-secret-assembly-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const calls = [], dto = { handle: 'module-handle', revision: 1, available: true }
  const assembly = createUsageAssembly({ root, getServices: () => ({ bots: new Map() }), onEffect() {},
    createProcess(value) {
      return { request(method, params, context) {
        assert.deepEqual(value.authorizeActor(method, context.capturedAuthorization), { kind: 'system', botId: null })
        calls.push({ method, params })
        const result = Promise.resolve(method === 'secrets.put' ? dto : null)
        Object.defineProperty(result, 'completion', { value: result }); return result
      }, close() {} }
    } })
  t.after(() => assembly.close())
  const scope = { terminalId: 'approval-box-extension', purpose: 'approval-box.session' }
  assert.deepEqual(await assembly.credentials.put(scope, '{"token":"t"}'), dto)
  assert.deepEqual(calls.at(-1), { method: 'secrets.put', params: { scope, value: '{"token":"t"}' } })
  assert.equal(await assembly.credentials.erase(scope), null)
  assert.deepEqual(calls.at(-1), { method: 'secrets.erase', params: { scope } })
})
