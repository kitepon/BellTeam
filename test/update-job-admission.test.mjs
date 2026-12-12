import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createModuleUpdateExecutor } from '../src/update-module-executor.mjs'

async function fixture(t, { ids = ['web-gateway', 'notifications'], container = false, failApply = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'job-admission-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const jobs = new Map(), calls = [], changes = [], applied = [], current = new Map()
  let admitGate = null, failSecond = false, failReady = 0, jobsDown = false
  const host = {
    async admitJob(input) {
      calls.push(input)
      if (admitGate) await admitGate
      if (failSecond && jobs.size === 1) throw Object.assign(new Error('UNREADABLE'), { code: 'UNREADABLE', status: 503 })
      const previous = [...jobs.values()].find(job => job.idempotencyKey === input.idempotencyKey)
      if (previous) return structuredClone(previous)
      const record = { schema: 'bellteam.update-job.v1', ...input, state: 'queued', reason: null,
        transitions: [{ state: 'queued', atNs: '1' }], updatedAtNs: '1' }
      jobs.set(input.jobId, record)
      return structuredClone(record)
    },
    async job(id) { if (jobsDown) throw Object.assign(new Error('UNREADABLE'), { code: 'UNREADABLE', status: 503, path: '/run/bellteam-updater/update.sock', reason: 'ECONNREFUSED' }); return structuredClone(jobs.get(id)) },
    async updateJob({ jobId, state, reason }) {
      if (state === 'ready' && failReady) { failReady--; throw Object.assign(new Error('UNREADABLE'), { code: 'UNREADABLE', status: 503 }) }
      const record = jobs.get(jobId)
      changes.push([record.target.moduleId, state]); record.state = state; record.reason = reason
      record.updatedAtNs = String(BigInt(record.updatedAtNs) + 1n)
      record.transitions.push({ state, atNs: record.updatedAtNs })
      return structuredClone(record)
    },
  }
  const adapters = Object.fromEntries(ids.map(id => [id, {
    current: () => current.get(id) ?? { version: 'a'.repeat(40), sourceCommit: 'a'.repeat(40), origin: 'builtin', digest: null },
    available: () => true, prepare: async () => {}, canRollback: () => true,
    apply: async step => { applied.push(id); if (failApply) throw Object.assign(new Error('READY_PROBE_FAILED'), { code: 'READY_PROBE_FAILED' }); current.set(id, { ...step.target, origin: 'release' }) },
  }]))
  const catalog = { select: async id => ({ catalogSha256: 'c'.repeat(64), expiresAt: '2099-01-01T00:00:00Z',
    release: { componentId: id, versionId: 'b'.repeat(64), sourceCommit: 'b'.repeat(40), compatibility: {
      nodeMajor: 26, containerUpdate: null, parentProtocol: id === 'notifications' ? 2 : 1, stateSchema: id === 'notifications' ? 2 : 1,
    } } }) }
  let containerStarts = 0
  const containerPlan = { planId: randomUUID(), scope: 'component', componentId: 'container', expiresAt: '2099-01-01T00:00:00Z',
    targets: [{ componentId: 'container', current: null, published: { version: 'sha256:' + 'b'.repeat(64), digest: 'sha256:' + 'b'.repeat(64), sourceCommit: 'b'.repeat(40), origin: 'published' } }],
    compatibility: { compatible: true, reason: null }, impact: { containerRestart: true, description: 'Restart' }, capability: { supported: true, reason: null } }
  const containerHost = { plan: async () => containerPlan, job: host.job, updateJob: host.updateJob,
    admitJob: ({ jobId, idempotencyKey }) => host.admitJob({ jobId, idempotencyKey, kind: 'container',
      target: { catalogSha256: 'c'.repeat(64), moduleId: 'container', versionId: containerPlan.targets[0].published.version } }),
    start: async () => { containerStarts++; throw Error('container must not start') } }
  const executor = await createModuleUpdateExecutor({ root, adapters, catalog, moduleHost: host, ...(container ? { host: containerHost } : {}) })
  t.after(() => executor.close())
  const plan = await executor.plan({ scope: 'all' }, container ? { components: [{ id: 'container',
    publication: { catalog: { sha256: 'c'.repeat(64) } }, comparison: { state: 'update_available' }, capability: { supported: true } }] } : null)
  const input = { planId: plan.planId, requestId: randomUUID(), confirmContainerRestart: container, idempotencyKey: 'one-operation' }
  const reload = () => createModuleUpdateExecutor({ root, adapters, catalog, moduleHost: host, ...(container ? { host: containerHost } : {}) })
  return { root, host, executor, reload, jobs, calls, changes, applied, input, containerStarts: () => containerStarts, failReady: (times = Infinity) => { failReady = times }, allowReady: () => { failReady = 0 }, gate: value => { admitGate = value }, fail: value => { failSecond = value }, jobsDown: value => { jobsDown = value } }
}

test('all durable step receipts precede acceptance; same key/new request UUID reuses jobs and actual ready transitions', async t => {
  const f = await fixture(t)
  let release
  f.gate(new Promise(resolve => { release = resolve }))
  let accepted = false
  const started = f.executor.start(f.input).then(value => { accepted = true; return value })
  while (!f.calls.length) await new Promise(resolve => setImmediate(resolve))
  assert.equal(accepted, false); assert.equal(f.jobs.size, 0)
  release()
  const first = await started
  assert.equal(first.jobs.length, 2); assert.equal(f.jobs.size, 2)
  const saved = JSON.parse(await readFile(join(f.root, 'state/update-ledger/ledger.json')))
  assert.equal(saved.operations[0].admissionComplete, true)
  assert.ok(saved.operations[0].jobBindings.every(binding => binding.admitted))
  const again = await f.executor.start({ ...f.input, requestId: randomUUID() })
  assert.equal(again.requestId, f.input.requestId); assert.equal(f.calls.length, 2)
  await f.executor.close()
  const complete = await f.executor.operation(f.input.requestId)
  assert.deepEqual(complete.jobs.map(job => job.state), ['ready', 'ready'])
  assert.deepEqual(f.changes.map(([, state]) => state), ['downloading', 'verifying', 'swapping', 'ready', 'downloading', 'verifying', 'swapping', 'ready'])
})

test('partial admission returns an error and retry reuses persisted UUIDs/keys without a second first job', async t => {
  const f = await fixture(t); f.fail(true)
  await assert.rejects(f.executor.start(f.input), { code: 'UNREADABLE' })
  const saved = JSON.parse(await readFile(join(f.root, 'state/update-ledger/ledger.json')))
  assert.equal(saved.operations[0].admissionComplete, false)
  assert.deepEqual(saved.operations[0].jobBindings.map(value => value.admitted), [true, false])
  assert.equal(f.jobs.size, 1); assert.equal(f.changes.length, 0)
  f.fail(false)
  const accepted = await f.executor.start(f.input)
  assert.deepEqual(accepted.jobs.map(job => job.jobId), saved.operations[0].jobBindings.map(value => value.jobId))
  assert.equal(f.calls.length, 3); assert.equal(f.jobs.size, 2)
  await f.executor.close()
})


test('a body restart after a partial admission ends the operation as failed and fails its admitted job; the same key replays that result', async t => {
  const f = await fixture(t); f.fail(true)
  await assert.rejects(f.executor.start(f.input), { code: 'UNREADABLE' })
  assert.equal(f.jobs.size, 1); f.fail(false)
  const restarted = await f.reload(); t.after(() => restarted.close())
  const result = await restarted.operation(f.input.requestId)
  assert.equal(result.admission, 'rejected'); assert.equal(result.phase, 'failed'); assert.equal(result.error.code, 'UPDATE_PARENT_INTERRUPTED')
  assert.deepEqual(result.jobs.map(job => job.state), ['failed']); assert.equal(result.jobs[0].reason.code, 'UPDATE_PARENT_INTERRUPTED')
  const calls = f.calls.length
  const again = await restarted.start(f.input)
  assert.equal(again.phase, 'failed'); assert.equal(f.calls.length, calls); assert.deepEqual(f.applied, [])
  const fresh = await restarted.start({ ...f.input, requestId: randomUUID(), idempotencyKey: 'second-try' })
  assert.equal(fresh.admission, 'accepted'); assert.equal(fresh.jobs.length, 2); await restarted.close()
})

test('a host job queued by admitJob but never saved as admitted is failed too when the restarted body reads the interrupted operation', async t => {
  const f = await fixture(t); f.fail(true)
  await assert.rejects(f.executor.start(f.input), { code: 'UNREADABLE' })
  const saved = JSON.parse(await readFile(join(f.root, 'state/update-ledger/ledger.json')))
  const orphan = saved.operations[0].jobBindings.find(binding => !binding.admitted)
  const [first] = [...f.jobs.values()]
  f.jobs.set(orphan.jobId, { ...structuredClone(first), jobId: orphan.jobId, idempotencyKey: orphan.idempotencyKey, state: 'queued', reason: null })
  f.fail(false)
  const restarted = await f.reload(); t.after(() => restarted.close())
  await restarted.operation(f.input.requestId)
  assert.equal(f.jobs.get(orphan.jobId).state, 'failed'); assert.equal(f.jobs.get(orphan.jobId).reason.code, 'UPDATE_PARENT_INTERRUPTED')
  assert.equal(f.jobs.get(first.jobId).state, 'failed')
  const again = await restarted.operation(f.input.requestId)
  assert.equal(again.phase, 'failed'); assert.deepEqual(again.jobs.map(job => job.jobId), [first.jobId])
})

test('a saved ready report resumes after a reader failure without replaying the completed module exchange', async t => {
  const f = await fixture(t, { ids: ['web-gateway'] }); f.failReady()
  await f.executor.start(f.input)
  await f.executor.close()
  assert.deepEqual(f.applied, ['web-gateway'])
  const saved = JSON.parse(await readFile(join(f.root, 'state/update-ledger/ledger.json')))
  assert.equal(saved.operations[0].steps[0].jobReport.state, 'ready')
  f.allowReady()
  // A closed executor no longer writes (publicJobs); the restarted body resumes the saved report.
  const restarted = await f.reload(); t.after(() => restarted.close())
  const result = await restarted.operation(f.input.requestId)
  assert.equal(result.jobs[0].state, 'ready'); assert.equal(result.phase, 'completed')
  assert.deepEqual(f.applied, ['web-gateway'])
})


test('a one-time ready receipt error completes after the saved report is acknowledged', async t => {
  const f = await fixture(t, { ids: ['web-gateway'] }); f.failReady(1)
  await f.executor.start(f.input); await f.executor.close()
  const result = await f.executor.operation(f.input.requestId)
  assert.equal(result.phase, 'completed'); assert.equal(result.jobs[0].state, 'ready')
  assert.deepEqual(f.applied, ['web-gateway'])
})


test('an earlier failed module closes its preadmitted unclaimed container job without starting the container', async t => {
  const f = await fixture(t, { ids: ['web-gateway'], container: true, failApply: true })
  const accepted = await f.executor.start(f.input)
  assert.deepEqual(accepted.jobs.map(job => job.kind), ['module', 'container'])
  await f.executor.close()
  const result = await f.executor.operation(f.input.requestId)
  assert.deepEqual(result.jobs.map(job => job.state), ['failed', 'failed'])
  assert.equal(result.jobs[1].reason.code, 'READY_PROBE_FAILED')
  assert.equal(f.containerStarts(), 0)
})

test('an unreachable Host hides only the job rows: the inventory still answers with an attention notice (t20 f6c057c6)', async t => {
  const f = await fixture(t, { ids: ['web-gateway'] })
  await f.executor.start(f.input); await f.executor.close()
  const inventory = () => ({ components: [], notice: { state: 'ready', code: null, message: '' } })
  f.jobsDown(true)
  const down = await f.executor.snapshot(inventory())
  assert.equal(down.operation.requestId, f.input.requestId); assert.equal(down.operation.jobs, undefined)
  assert.equal(down.notice.code, 'UPDATE_RESULT_UNAVAILABLE')
  const read = await f.executor.operation(f.input.requestId) // the single-operation read answers too, without jobs
  assert.equal(read.requestId, f.input.requestId); assert.equal(read.jobs, undefined)
  f.jobsDown(false)
  const up = await f.executor.snapshot(inventory())
  assert.equal(up.operation.jobs[0].state, 'ready'); assert.notEqual(up.notice.code, 'UPDATE_RESULT_UNAVAILABLE')
})

test('swapping needs a matching ACK before apply intent and preserves only sanitized job evidence', async t => {
  for (const [mode, code] of [
    ['lost', 'UNREADABLE_SWAPPING_SOCKET_ETIMEDOUT'],
    ['rejected', 'UNREADABLE_SWAPPING_JOB_UNKNOWN'],
    ['mismatch', 'UPDATE_JOB_BINDING_INVALID'],
    ['accepted', undefined],
  ]) {
    const f = await fixture(t)
    const step = async () => JSON.parse(await readFile(join(f.root, 'state/update-ledger/ledger.json'))).operations[0].steps[0]
    const update = f.host.updateJob
    let intentAtRpc
    f.host.updateJob = async input => {
      if (input.state !== 'swapping' || intentAtRpc !== undefined) return update(input)
      intentAtRpc = (await step()).applyIssued
      if (mode === 'rejected') throw Object.assign(new Error(), { code: 'UNREADABLE', path: '/private/jobs/id.json', reason: 'PRIVATE_DATA' })
      const ack = await update(input)
      if (mode === 'lost') throw Object.assign(new Error(), { code: 'UNREADABLE', path: '/run/updater/update.sock', reason: 'ETIMEDOUT' })
      return mode === 'mismatch' ? { ...ack, jobId: randomUUID() } : ack
    }
    await f.executor.start(f.input)
    await f.executor.close()
    assert.equal(intentAtRpc, false)
    assert.equal((await step()).applyIssued, mode === 'accepted')
    const result = await f.executor.operation(f.input.requestId)
    assert.equal(result.jobs[0].reason?.code, code)
    assert.equal(f.applied.length, mode === 'accepted' ? 2 : 0)
    if (mode === 'lost') {
      assert.equal(result.jobs[1].reason.code, 'UPDATE_MODULE_ABORTED')
      assert.equal(result.error.code, 'UNREADABLE')
    }
  }
})
