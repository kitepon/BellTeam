import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ConversationLifetimes } from '../src/conversation-lifetimes.mjs'
import { createModuleProcess } from '../src/module-process.mjs'
import { validateModuleExchangeDiagnostic } from '../src/module-exchange-diagnostic.mjs'
import { createModuleExchangeMutex } from '../src/module-exchange-mutex.mjs'

const sha = 'a'.repeat(64)
const deferred = () => {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no }); promise.catch(() => {})
  return { promise, resolve, reject }
}
const turn = () => new Promise(resolve => setImmediate(resolve))
// A recovery attempt reads its adoption file from the real disk, so a fixed count of turns can end before it settles (flaked 1 in 3 under load): wait for the observable outcome.
// Recovery reads real files (readAdoption), so a fixed count of loop turns or a fixed sleep races the thread pool; wait on the state instead.
// until() turns the loop instead of sleeping, for tests that mock setTimeout.
const eventually = async (condition, what) => { for (let i = 0; i < 3000; i++) { if (condition()) return; await new Promise(resolve => setTimeout(resolve, 10)) } assert.fail(`timed out waiting for ${what}`) }
const until = async (condition, what) => { for (const end = performance.now() + 30_000; performance.now() < end;) { if (condition()) return; await turn() } assert.fail(`timed out waiting for ${what}`) }
async function fixture(t, options = {}) {
  const component = options.component ?? 'diagnostics'
  const root = await mkdtemp(join(tmpdir(), 'module-controller-'))
  await mkdir(join(root, 'state'))
  const children = [], controls = [], preparations = [], requests = []
  const behavior = { holdExit: false, quiesce: true, failNew: false, request: () => Promise.resolve('result'), ...options }
  const reap = child => {
    if (child.exitCode !== null) return
    child.exitCode = 0; child.connected = false
    child.stdout.closed = child.stderr.closed = true
    child.emit('exit', 0, null); child.emit('close', 0, null)
  }
  const process = createModuleProcess({ component, root, investigationsFile: component === 'diagnostics' ? '/fixture/notes.json' : null,
    exchangeMutex: options.exchangeMutex, admission: options.admission, requestWaitMs: options.requestWaitMs, readOnly: options.readOnly, abandonOnClose: options.abandonOnClose, beforeExchange: options.beforeExchange,
    probeCandidate: channel => behavior.probe ? behavior.probe(channel) : Promise.resolve(),
    exportHandoff: () => behavior.export?.() ?? Promise.resolve(undefined),
    prepareRelease: async (versionId, expected) => {
      preparations.push({ versionId, expected })
      await behavior.prepare?.()
      return { versionId, appRoot: `/run/bellteam-maintenance/${component}/releases/${versionId}/payload` }
    },
    validateReady: ready => assert.equal(ready.protocolVersion, 1),
    spawnProcess: (path, args, spawnOptions) => {
      assert.equal(path, `/usr/local/libexec/bellteam-${component}-start`)
      assert.deepEqual(spawnOptions.env, component === 'diagnostics' ? { BELLTEAM_DIAGNOSTIC_INVESTIGATIONS: '/fixture/notes.json' } : {})
      assert.equal(spawnOptions.serialization, 'advanced')
      const child = new EventEmitter()
      Object.assign(child, { connected: true, exitCode: null, signalCode: null,
        versionId: args[0] === 'builtin' ? null : args[0],
        stdout: Object.assign(new EventEmitter(), { closed: false, resume() {} }),
        stderr: Object.assign(new EventEmitter(), { closed: false, resume() {} }),
        kill: () => { queueMicrotask(() => reap(child)); return true }, disconnect: () => reap(child),
      })
      children.push(child); return child
    },
    createChannel: (child, { generation }) => {
      if (child.versionId && behavior.failChannel) throw new Error('fixture channel construction failed')
      return {
      ready: Promise.resolve({ versionId: child.versionId, protocolVersion: 1 }),
      request: (method, params, requestOptions) => { requests.push({ method, params, requestOptions, generation }); return behavior.request(method, child) },
      callback: () => Promise.resolve('callback'),
      control: (method, params) => {
        const result = (async () => {
        controls.push({ child, method, params })
        if (method === 'initialize') {
          await behavior.initialize?.(child)
          if (child.versionId && behavior.failNew) throw behavior.restoreError ?? new Error('fixture restore failed')
          assert.equal(params.generation, generation)
          return {}
        }
        if (method === 'resume') {
          if (child.versionId && behavior.failCandidateResume || !child.versionId && children.length > 2 && behavior.failRollbackResume)
            throw Object.assign(new Error('private message'), { code: 'DIAGNOSTICS_RESUME_FAILED' })
          return { resumed: true }
        }
        if (method === 'quiesceWriter') {
          if (behavior.writerQuiesceFailures-- > 0) throw Error('temporary writer quiesce failure')
          return { writerQuiesced: true }
        }
        if (method === 'exitWriter') {
          queueMicrotask(() => reap(child))
          if (behavior.writerExitAckLost) throw Error('exit ACK lost')
          return { writerClosed: true }
        }
        if (method === 'quiesce') return behavior.quiesceWait ?? { quiesced: behavior.quiesce }
        if (method === 'exit') { if (!behavior.holdExit) queueMicrotask(() => reap(child)); return { closed: true } }
        })()
        result.completion = result
        return result
      },
      reaped: async () => { await behavior.reaping?.(); child.reaped = true },
      childClosed: () => behavior.childClosed?.(),
      drainIncoming: () => behavior.parentWork?.() ?? Promise.resolve(),
      }
    },
  })
  t.after(async () => { behavior.holdExit = false; behavior.quiesce = true; await process.close().catch(error => { if (component !== 'conversation' || error.code !== 'CONVERSATION_PROTOCOL_UNCONFIRMED') throw error }); await rm(root, { recursive: true, force: true }) })
  return { process, root, children, controls, preparations, requests, behavior, reap }
}

test('close() returns only after the pending stderr record is written', async t => {
  const f = await fixture(t)
  await f.process.start()
  f.children[0].stderr.emit('data', Buffer.from('late line\n'))
  await f.process.close()
  assert.match(await readFile(join(f.root, 'logs/module-stderr/diagnostics.log'), 'utf8'), /late line/)
})

test('shared exchange mutex retains OS close and rejects another controller before prepare, then releases on failure', async t => {
  const exchangeMutex = createModuleExchangeMutex()
  const first = await fixture(t, { exchangeMutex }), second = await fixture(t, { exchangeMutex })
  await first.process.start(); await second.process.start()
  first.behavior.holdExit = true
  const replacing = first.process.replace(sha)
  await turn()
  assert.ok(first.controls.some(c => c.method === 'exit'))
  await assert.rejects(second.process.replace(sha), { code: 'MODULE_EXCHANGE_BUSY', outcome: 'not_accepted' })
  assert.equal(second.preparations.length, 0)
  assert.equal(second.process.snapshot().available, true)
  assert.equal(second.children.length, 1)
  const reserved = second.process.reserve(sha); reserved.start(); await reserved.completion
  assert.equal(second.process.snapshot().update.status, 'failed')
  assert.equal(second.preparations.length, 0)
  first.reap(first.children[0]); await replacing
  // A refused quiesce no longer vetoes the exchange; the mutex is released afterwards.
  second.behavior.quiesce = false
  await second.process.replace(sha)
  assert.equal(second.process.snapshot().currentVersionId, sha)
  await exchangeMutex.runExclusive(() => {})
})

test('requestWaitMs holds a request past 5 s until the exchange ends', async t => {
  const f = await fixture(t, { requestWaitMs: 60000 })
  await f.process.start()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  f.behavior.holdExit = true
  const exchanging = f.process.replace(sha)
  await turn()
  let settled = false
  const held = f.process.request('record', { report: 'held' }).finally(() => { settled = true })
  t.mock.timers.tick(5000); await turn()
  assert.equal(settled, false)
  f.reap(f.children[0]); await exchanging
  assert.equal(await held, 'result')
})

test('exchange retains actual request completion and OS/pipe close before the next generation', async t => {
  const f = await fixture(t)
  await f.process.start()
  const done = deferred(), result = Promise.resolve('accepted')
  Object.defineProperty(result, 'completion', { value: done.promise })
  f.behavior.request = () => result
  assert.equal(await f.process.request('record', { report: 'fixture' }), 'accepted')
  const diagnostics = t.mock.method(console, 'error', () => {})
  t.mock.timers.enable({ apis: ['setTimeout'] })
  f.behavior.holdExit = true
  const exchanging = f.process.replace(sha)
  await turn()
  assert.equal(f.children.length, 1)
  const expired = assert.rejects(f.process.request('record', { report: 'expired' }),
    { code: 'DIAGNOSTICS_NOT_ACCEPTING', outcome: 'not_accepted', status: 503 })
  t.mock.timers.tick(5000)
  await expired
  assert.equal(f.requests.length, 1, 'the unadmitted call did not reach the draining generation')
  const waiting = f.process.request('record', { report: 'waiting' })
  done.resolve(); await turn()
  assert.ok(f.controls.some(c => c.method === 'exit'))
  assert.equal(f.children.length, 1)
  f.reap(f.children[0])
  const state = await exchanging
  assert.equal(await waiting, 'accepted')
  assert.deepEqual(f.requests.map(call => [call.params.report, call.generation]), [
    ['fixture', f.requests[0].generation], ['waiting', state.generation],
  ])
  assert.notEqual(f.requests[0].generation, state.generation)
  const timing = diagnostics.mock.calls.map(call => JSON.parse(call.arguments[0])).find(row => row.code === 'MODULE_EXCHANGE_TIMING')
  assert.equal(timing.component, 'diagnostics')
  assert.deepEqual(timing.stages.map(([stage]) => stage).filter(stage => ['parent_drain', 'retire', 'resume'].includes(stage)),
    ['parent_drain', 'retire', 'resume'])
  assert.equal(f.children.length, 2); assert.equal(f.children[0].reaped, true)
  assert.equal(state.currentVersionId, sha)
  const record = JSON.parse(await readFile(join(f.root, 'state/diagnostics-release.json')))
  assert.equal(record.currentVersionId, sha); assert.equal(record.previousVersionId, null)
})

test('a refused quiesce cannot veto: the old child is stopped and the candidate restores without handoff', async t => {
  const f = await fixture(t); await f.process.start()
  f.behavior.quiesce = false
  await f.process.replace(sha)
  assert.equal(f.children.length, 2); assert.notEqual(f.children[0].exitCode, null)
  assert.equal(f.process.snapshot().available, true); assert.equal(f.process.snapshot().currentVersionId, sha)
})

test('a drain stuck on an in-flight call names that call, without params, in one log line', async t => {
  const pending = deferred(); const f = await fixture(t, { request: () => pending.promise }); await f.process.start()
  const lines = []; t.mock.method(console, 'error', line => lines.push(String(line)))
  const call = f.process.request('ownerTask', { secret: 'x' }); await turn()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const replacing = f.process.replace(sha); await turn()
  t.mock.timers.tick(60001); await turn()
  pending.resolve('late'); t.mock.timers.reset(); await replacing; await call
  const line = lines.map(item => JSON.parse(item)).find(item => item.code === 'MODULE_EXCHANGE_DRAIN_FAILED')
  assert.equal(line.component, 'diagnostics'); assert.equal(line.active[0].call, 'request:ownerTask')
  assert.equal(JSON.stringify(line).includes('secret'), false)
})

test('a quiesce past its outer deadline cannot veto: the exchange continues without handoff', async t => {
  const f = await fixture(t); await f.process.start()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const done = deferred(); f.behavior.quiesceWait = done.promise
  const replacing = f.process.replace(sha)
  await turn()
  t.mock.timers.tick(60001)
  f.behavior.quiesceWait = null; done.resolve({ quiesced: true })
  t.mock.timers.reset(); await replacing
  assert.equal(f.children.length, 2); assert.equal(f.process.snapshot().currentVersionId, sha)
  assert.equal(f.process.snapshot().available, true)
})

test('parent effects after child OS close hold reaped and the next writer', async t => {
  const f = await fixture(t); await f.process.start()
  const done = deferred(); f.behavior.parentWork = () => done.promise
  const replacing = f.process.replace(sha); await turn()
  assert.equal(f.children[0].exitCode, 0)
  assert.equal(f.children[0].reaped, undefined); assert.equal(f.children.length, 1)
  done.resolve(); await replacing
  assert.equal(f.children[0].reaped, true); assert.equal(f.children.length, 2)
})

test('childClosed waits for every child barrier before releasing callback and draining incoming', async t => {
  const f = await fixture(t); await f.process.start()
  const child = f.children[0], callback = deferred(), incoming = deferred(), events = []
  f.behavior.holdExit = true
  f.behavior.childClosed = async () => { events.push('childClosed'); await callback.promise }
  f.behavior.parentWork = async () => { events.push('incoming'); await incoming.promise }
  const replacing = f.process.replace(sha)
  try {
    await turn()
    child.exitCode = 0; child.connected = false; child.emit('exit', 0, null)
    await turn(); assert.deepEqual(events, [])
    child.stdout.closed = true; child.stdout.emit('close')
    await turn(); assert.deepEqual(events, [])
    child.stderr.closed = true; child.stderr.emit('close'); child.emit('close', 0, null)
    await turn(); assert.deepEqual(events, ['childClosed'])
    assert.equal(child.reaped, undefined); assert.equal(f.children.length, 1)
    callback.resolve(); await turn()
    assert.deepEqual(events, ['childClosed', 'incoming'])
    assert.equal(child.reaped, undefined); assert.equal(f.children.length, 1)
    incoming.resolve(); await replacing
    assert.equal(child.reaped, true); assert.equal(f.children.length, 2)
  } finally {
    callback.resolve(); incoming.resolve(); f.behavior.holdExit = false
    child.stdout.closed = child.stderr.closed = true; child.emit('close', 0, null)
    await replacing
  }
})

test('private handoff metadata alone does not end the old generation before stream completion', async t => {
  const f = await fixture(t); await f.process.start()
  const done = deferred(), exported = Promise.resolve({ private: 'fixture' })
  Object.defineProperty(exported, 'completion', { value: done.promise })
  f.behavior.export = () => exported
  const replacing = f.process.replace(sha); await turn()
  assert.equal(f.children.length, 1)
  assert.equal(f.controls.some(c => c.method === 'exit'), false)
  done.resolve(); await replacing
  assert.equal(f.children.length, 2)
})

test('failed new read-restore reaps the candidate before restoring the old bundle', async t => {
  const f = await fixture(t, { failNew: true }); await f.process.start()
  await assert.rejects(f.process.replace(sha), /REPLACE_ROLLED_BACK/)
  assert.equal(f.children.length, 3)
  assert.equal(f.children[0].reaped, true); assert.equal(f.children[1].reaped, true)
  assert.equal(f.children[2].versionId, null)
  assert.equal(f.process.snapshot().available, true)
})

test('reservation completion covers real replacement or cancellation', async t => {
  const f = await fixture(t); await f.process.start()
  const cancelled = f.process.reserve(sha); cancelled.cancel(); await cancelled.completion
  assert.equal(f.process.snapshot().update.status, 'not_started')
  const done = deferred(); f.behavior.prepare = () => done.promise
  const operation = f.process.reserve(sha)
  await assert.rejects(f.process.replace(sha), /UPDATE_IN_PROGRESS/)
  operation.start()
  let settled = false; operation.completion.then(() => { settled = true })
  await turn(); assert.equal(settled, false)
  done.resolve(); await operation.completion
  assert.equal(f.process.snapshot().update.status, 'succeeded')
})

test('a channel constructor failure still reaps the spawned candidate before rollback', async t => {
  const f = await fixture(t, { failChannel: true }); await f.process.start()
  await assert.rejects(f.process.replace(sha), /REPLACE_ROLLED_BACK/)
  assert.equal(f.children.length, 3); assert.equal(f.children[1].exitCode, 0)
  assert.equal(f.process.snapshot().available, true)
})

test('shutdown during prepare prevents a new child after preparation finishes', async t => {
  const f = await fixture(t); await f.process.start()
  const done = deferred(); f.behavior.prepare = () => done.promise
  const replacing = f.process.replace(sha); await turn()
  const closing = f.process.close(); done.resolve()
  await assert.rejects(replacing, /CLOSED/); await closing
  assert.equal(f.children.length, 1); assert.equal(f.children[0].reaped, true)
})

test('adoption metadata with an invalid version fails closed before any child starts', async t => {
  const f = await fixture(t)
  await writeFile(join(f.root, 'state/diagnostics-release.json'), JSON.stringify({
    schema: 'bellteam.diagnostics.adoption.v1', currentVersionId: '../escape', previousVersionId: null,
  }), { mode: 0o600 })
  await assert.rejects(f.process.start(), /ADOPTION_INVALID/)
  assert.equal(f.children.length, 0)
})


test('an adopted release with another state format starts the bundled module; other prepare failures still fail', async t => {
  const f = await fixture(t), path = join(f.root, 'state/diagnostics-release.json')
  const adopt = () => writeFile(path, JSON.stringify({ schema: 'bellteam.diagnostics.adoption.v1', currentVersionId: sha, previousVersionId: null }), { mode: 0o600 })
  await adopt()
  f.behavior.prepare = () => { throw Object.assign(new Error('x'), { code: 'DIAGNOSTICS_STATE_INCOMPATIBLE' }) }
  t.mock.method(console, 'error', () => {})
  await f.process.start()
  assert.equal(f.children.length, 1); assert.equal(f.children[0].versionId, null)
  assert.equal(f.process.snapshot().currentVersionId, null)
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { schema: 'bellteam.diagnostics.adoption.v1', currentVersionId: null, previousVersionId: null })
  const g = await fixture(t), other = join(g.root, 'state/diagnostics-release.json')
  await writeFile(other, JSON.stringify({ schema: 'bellteam.diagnostics.adoption.v1', currentVersionId: sha, previousVersionId: null }), { mode: 0o600 })
  g.behavior.prepare = () => { throw Object.assign(new Error('x'), { code: 'GATEWAY_RELEASE_CONTENT_CHANGED' }) }
  await assert.rejects(g.process.start(), { code: 'GATEWAY_RELEASE_CONTENT_CHANGED' })
  assert.equal(g.children.length, 0)
})

test('private exchange diagnostics retain candidate stage and only a closed safe code after old resume',async t=>{
 for(const [options,stage,code] of [
  [{failNew:true,restoreError:Object.assign(new Error('secret-message'),{code:'PRIVATE_SECRET',errors:[{secret:'hidden'}]})},'initialize',null],
  [{failChannel:true},'channel',null],
  [{failCandidateResume:true},'resume','DIAGNOSTICS_RESUME_FAILED'],
 ]) {
  const f=await fixture(t,options);await f.process.start();
  await assert.rejects(f.process.replace(sha),error=>{
   assert.ok(error instanceof AggregateError);assert.equal(error.code,undefined);assert.equal(error.errors.length,1);
   const d=error.moduleDiagnostic;assert.ok(validateModuleExchangeDiagnostic(d));
   assert.deepEqual(d,{schema:'bellteam.module-exchange-diagnostic.v1',component:'diagnostics',stage,code,rollback:'succeeded',rollbackStage:null,rollbackCode:null});
   assert.doesNotMatch(JSON.stringify(d),/secret|private|hidden|message|stack|errors/);return true;
  });
  assert.equal(f.process.snapshot().available,true);assert.equal(f.process.snapshot().currentVersionId,null);
 }
})

test('rollback adoption alone is not success when old resume fails',async t=>{
 const f=await fixture(t,{failNew:true,failRollbackResume:true});await f.process.start();
 await assert.rejects(f.process.replace(sha),error=>{
  assert.ok(error instanceof AggregateError);assert.equal(error.code,undefined);assert.equal(error.errors.length,2);
  const d=error.moduleDiagnostic;assert.ok(validateModuleExchangeDiagnostic(d));
  assert.equal(d.stage,'initialize');assert.equal(d.rollback,'failed');assert.equal(d.rollbackStage,'resume');assert.equal(d.rollbackCode,'DIAGNOSTICS_RESUME_FAILED');return true;
 });
 assert.equal(f.process.snapshot().available,false);
})

test('a stopped module is replaceable: the update is how a broken version gets fixed', async t => {
  const f = await fixture(t); await f.process.start()
  f.reap(f.children[0]); await turn()
  await f.process.replace(sha)
  assert.equal(f.process.snapshot().currentVersionId, sha); assert.equal(f.process.snapshot().available, true)
})


test('automatic recovery waits for asynchronous reaping and does not replay requests', async t => {
  const f = await fixture(t); await f.process.start()
  const done = deferred(), old = f.process.snapshot().generation
  f.behavior.reaping = () => done.promise
  f.reap(f.children[0]); await turn()
  assert.equal(f.children[0].reaped, undefined)
  assert.equal(f.process.snapshot().available, false)
  done.resolve(); await eventually(() => f.children.length === 2 && f.process.snapshot().available, 'recovery after reaping')
  assert.equal(f.children[0].reaped, true)
  assert.equal(f.process.snapshot().available, true)
  assert.notEqual(f.process.snapshot().generation, old)
  assert.equal(f.requests.length, 0)
})

test('automatic recovery cancels pending restart when parent closes', async t => {
  const f = await fixture(t); await f.process.start()
  f.reap(f.children[0]); await turn(); await f.process.close()
  await new Promise(resolve => setTimeout(resolve, 1100))
  assert.equal(f.children.length, 1)
  assert.equal(f.process.snapshot().phase, 'closed')
})


test('automatic recovery uses real generation recovery once then closed candidate adopt', async t => {
  const gate = new ConversationLifetimes('initial')
  const f = await fixture(t, { admission: gate }); await f.process.start()
  const root = gate.enter()
  const delivery = gate.registerDelivery(root, { deliveryId: 'delivery-a', target: 'bot-a', kinds: ['delivery.words'], dispatch: async () => ({ applied: false }) })
  await assert.rejects(gate.callbacks(delivery).onInterim(['old']), { code: 'CONVERSATION_PROTOCOL_UNCONFIRMED' })
  gate.finish(delivery); gate.finish(root); await turn()
  f.behavior.initialize = () => { if (f.children.length === 2) throw new Error('candidate initialization failure') }
  f.reap(f.children[0]); await eventually(() => f.children.length === 3 && f.process.snapshot().available, 'second recovery')
  assert.equal(f.children.length, 3)
  assert.equal(f.process.snapshot().available, true)
  assert.equal(gate.snapshot().unconfirmed, false)
  assert.equal(gate.snapshot().closed, false)
  assert.equal(f.requests.length, 0)
})


test('automatic recovery never replays an accepted request and waits its real completion', async t => {
  const f = await fixture(t); await f.process.start()
  const done = deferred(), result = Promise.resolve('accepted')
  result.completion = done.promise; f.behavior.request = () => result
  assert.equal(await f.process.request('record', {}), 'accepted')
  f.reap(f.children[0]); await new Promise(resolve => setTimeout(resolve, 1100))
  assert.equal(f.children.length, 1)
  done.resolve(); await eventually(() => f.children.length === 2, 'recovery after request completion')
  assert.equal(f.children.length, 2)
  assert.equal(f.requests.length, 1)
})

test('automatic recovery excludes intentional exchange exits', async t => {
  const f = await fixture(t); await f.process.start(); await f.process.replace(sha)
  await new Promise(resolve => setTimeout(resolve, 1100))
  assert.equal(f.children.length, 2)
  assert.equal(f.process.snapshot().currentVersionId, sha)
})


test('unavailable enters shared backoff and relaunches without replay after termination and startup failures', async t => {
  const settled = async () => { for (let i = 0; i < 8; i++) await turn() }
  const logs = []
  t.mock.method(console, 'error', line => logs.push(JSON.parse(line)))
  const f = await fixture(t)
  await f.process.start()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let reaping = 0, incoming = 0
  f.behavior.parentWork = async () => { incoming++ }
  f.behavior.reaping = async () => { if (++reaping < 3) throw Error('temporary termination failure') }
  f.behavior.initialize = async () => { if (f.children.length === 2) throw Error('temporary startup failure') }
  f.reap(f.children[0]); await settled()
  assert.equal(f.process.snapshot().available, false)
  assert.equal(logs.filter(x => x.code === 'MODULE_LIFECYCLE_STATE' && x.state === 'backoff').length, 1)
  t.mock.timers.tick(999); await settled(); assert.equal(f.children.length, 1)
  const failedRestarts = () => logs.filter(x => x.code === 'MODULE_RESTART_FAILED').length
  t.mock.timers.tick(1); await until(() => failedRestarts() === 1, 'first recovery attempt to fail'); await settled()
  assert.equal(reaping, 2); assert.equal(f.children.length, 1)
  t.mock.timers.tick(2000); await until(() => failedRestarts() === 2, 'second recovery attempt to fail'); await settled()
  assert.equal(f.children.length, 2); assert.equal(f.process.snapshot().available, false)
  t.mock.timers.tick(4000); await until(() => f.process.snapshot().available, 'third recovery attempt to succeed'); await settled()
  assert.equal(f.children.length, 3); assert.equal(f.process.snapshot().available, true)
  assert.equal(f.children[0].reaped, true)
  assert.equal(f.requests.length, 0, 'lifecycle recovery never replays a business request')
  assert.equal(incoming, 2, 'completed incoming work is not retried when the next termination stage fails')
  assert.deepEqual(logs.filter(x => x.code === 'MODULE_LIFECYCLE_STATE').map(x => x.state), ['available', 'backoff', 'available'])
  let firstStart = true
  const boot = await fixture(t, { initialize: async () => { if (firstStart) { firstStart = false; throw Error('transient bootstrap failure') } } })
  let booted = false
  const startup = boot.process.start().then(() => { booted = true })
  // The failed bootstrap reads the adoption file first; tick only after its backoff timer exists, or the tick is lost and startup never ends.
  await until(() => logs.filter(x => x.code === 'MODULE_LIFECYCLE_STATE' && x.state === 'backoff').length === 2, 'bootstrap backoff'); assert.equal(booted, false)
  t.mock.timers.tick(1000); await startup
  assert.equal(booted, true); assert.equal(boot.process.snapshot().available, true)
  assert.equal(boot.children.length, 2, 'bootstrap waits for the same lifecycle instead of restarting the container')

})


test('conversation restarts after observed death without admission ceremonies or old operation drain', async t => {
  const admission = new ConversationLifetimes()
  for (const method of ['close', 'drain', 'drainForClose', 'adopt', 'recover', 'recoverFailedGeneration', 'resume'])
    admission[method] = () => assert.fail(`obsolete admission call: ${method}`)
  const pending = deferred()
  const f = await fixture(t, { component: 'conversation', admission, request: () => pending.promise, parentWork: () => pending.promise })
  await f.process.start()
  const generation = f.process.snapshot().generation
  const old = f.process.request('fixture', {}, {})
  t.mock.timers.enable({ apis: ['setTimeout'] })
  f.reap(f.children[0])
  for (let n = 0; n < 10; n++) await turn()
  t.mock.timers.tick(1000)
  await until(() => f.children.length === 2 && f.process.snapshot().available, 'conversation restart')
  assert.notEqual(f.process.snapshot().generation, generation)
  assert.equal(f.requests.length, 1, 'the lost business request is never replayed')
  pending.resolve('old operation terminal'); await old
})

// Only this new candidate probe contact is run for the durable-job change.
test('candidate public probe failure preserves requested selection and recovers without rollback', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const value = await fixture(t)
  await value.process.start()
  let probes = 0
  value.behavior.probe = async channel => {
    probes++
    await channel.request('list', { status: 'all', limit: 1 })
    if (probes === 1) throw new Error('read rejected')
  }
  await assert.rejects(value.process.replace(sha), error => error.code === 'READY_PROBE_FAILED')
  assert.equal(value.process.snapshot().currentVersionId, sha)
  assert.equal(value.process.snapshot().available, false)
  // The restart timer is re-armed only after an in-flight attempt ends, so keep ticking until the observable recovery.
  await until(() => { t.mock.timers.tick(1000); return value.process.snapshot().available }, 'candidate probe recovery')
  assert.equal(value.process.snapshot().available, true)
  assert.equal(value.children.length, 3)
  assert.equal(value.children[2].versionId, sha)
  assert.equal(probes, 2)
  assert.equal(value.requests.length, 2)
})

test('conversation planned exchange seals only the writer: quiesceWriter then exitWriter, never quiesce or exit', async t => {
  const f = await fixture(t, { component: 'conversation' })
  await f.process.start()
  await f.process.replace(sha)
  const methods = f.controls.map(c => c.method)
  assert.ok(methods.includes('quiesceWriter') && methods.includes('exitWriter'))
  assert.equal(methods.includes('quiesce'), false)
  assert.equal(methods.includes('exit'), false)
  assert.equal(f.children.length, 2)
})

test('conversation recheck failure after the writer seal restores the old version without resuming the sealed writer', async t => {
  let calls = 0
  const f = await fixture(t, { component: 'conversation', prepare: async () => { if (++calls === 2) throw Object.assign(new Error('release changed'), { code: 'RELEASE_CHANGED' }) } })
  await f.process.start()
  calls = 0
  await assert.rejects(f.process.replace(sha), { code: 'RELEASE_CHANGED' })
  assert.equal(f.controls.filter(c => c.child === f.children[0] && c.method === 'resume').length, 1, 'only the initial resume reached the sealed child')
  assert.equal(f.children.length, 2)
  assert.equal(f.children[1].versionId, null)
  assert.equal(f.process.snapshot().available, true)
})

test('reads stay on the old child while writes drain, and a read cut off by the retirement is answered by the new child', async t => {
  const write = deferred(), slow = deferred()
  const fx = await fixture(t, { component: 'lattice', readOnly: method => method !== 'write', requestWaitMs: 60000,
    request: (method, child) => method === 'write' ? write.promise : !child.versionId && method === 'slow' ? slow.promise : Promise.resolve(method + ':' + (child.versionId ? 'new' : 'old')) })
  fx.behavior.reaping = () => slow.reject(new Error('child gone'))
  await fx.process.start()
  const writing = fx.process.request('write', {}), reading = fx.process.request('slow', {})
  const replacing = fx.process.replace(sha)
  await eventually(() => !fx.process.snapshot().available, 'admission closed')
  assert.equal(await fx.process.request('poll', {}), 'poll:old')
  assert.ok(!fx.controls.some(c => c.method === 'quiesce'), 'the write is still draining')
  write.resolve('written')
  assert.equal(await writing, 'written')
  await replacing
  assert.equal(await reading, 'slow:new')
  assert.ok(!fx.controls.some(c => c.method === 'quiesce' || c.method === 'exit'), 'the old child is retired without waiting for its read')
})

test('close waits for writes, not for reads or an abandonable call, and ends the child that still runs them', async t => {
  const write = deferred(), never = deferred()
  const fx = await fixture(t, { component: 'lattice', readOnly: method => method === 'read', abandonOnClose: method => method === 'nudge',
    request: method => method === 'write' ? write.promise : never.promise })
  await fx.process.start()
  for (const method of ['read', 'nudge']) fx.process.request(method, {}).catch(() => {})
  const writing = fx.process.request('write', {})
  let closed = false
  const closing = fx.process.close().then(() => { closed = true })
  for (let i = 0; i < 20; i++) await turn()
  assert.equal(closed, false, 'the write is still draining')
  write.resolve('written')
  assert.equal(await writing, 'written')
  await closing
  assert.ok(!fx.controls.some(c => c.method === 'quiesce' || c.method === 'exit'))
  assert.equal(fx.children[0].exitCode, 0)
})

test('close without reads or abandonable calls still quiesces and exits the child', async t => {
  const fx = await fixture(t, { component: 'lattice', readOnly: method => method === 'read' })
  await fx.process.start()
  await fx.process.close()
  assert.deepEqual(fx.controls.map(c => c.method).filter(method => method === 'quiesce' || method === 'exit'), ['quiesce', 'exit'])
})

test('close runs beforeExchange while the child still accepts its requests', async t => {
  let fx
  const seen = []
  fx = await fixture(t, { component: 'auth-mediation', beforeExchange: async () => { seen.push(await fx.process.request('provider-close', {})) } })
  await fx.process.start()
  await fx.process.close()
  assert.deepEqual(seen, ['result'])
})
