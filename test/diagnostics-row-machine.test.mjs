import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Diagnostics } from '../src/diagnostics.mjs'

const temporary = async t => {
  const root = await mkdtemp(join(tmpdir(), 'diag-row-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return join(root, 'diagnostics.json')
}
const report = { code: 'SERVER_HTTP_503', module: 'server' }

test('rows of an existing file continue from their status', async t => {
  const file = await temporary(t)
  const first = new Diagnostics(file)
  await first.initialize()
  const open = await first.record(report)
  const resolved = await first.record({ code: 'IOS_HANG', module: 'app' })
  await first.setStatus(resolved.fingerprint, 'resolved')

  const second = new Diagnostics(file)
  await second.initialize({ mode: 'restore' })
  assert.equal((await second.record(report)).status, 'open')
  assert.equal((await second.setStatus(open.fingerprint, 'resolved')).status, 'resolved')
  assert.equal((await second.setStatus(open.fingerprint, 'resolved')).status, 'resolved')
  assert.equal((await second.record(report)).status, 'open')
  assert.equal((await second.setStatus(resolved.fingerprint, 'open')).status, 'open')
})

test('an info report with its grounds never opens a row', async t => {
  const diagnostics = new Diagnostics(await temporary(t))
  const info = { code: 'IOS_NETWORK_FAILURE', module: 'app', severity: 'info', diagnostic_log: 'user_impact=none\napp_handling=retried' }
  assert.equal((await diagnostics.record(info)).status, 'resolved')
  assert.equal((await diagnostics.record(info)).status, 'resolved')
})

test('a restart-limit clear without an open row saves nothing', async t => {
  const diagnostics = new Diagnostics(await temporary(t))
  assert.equal(await diagnostics.recordModuleRestartLimit({ kind: 'module_restart_limit', moduleId: 'usage', cleared: true }), null)
  assert.deepEqual(diagnostics.list(), [])
})
