import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'

// Runs in its own process: the proof is that nothing is left to keep the event loop alive after the release.
const script = (leave, stream) => `
import { createApprovalBoxExtensionCore } from './src/approval-box-extension/core.mjs'
import { createApprovalsDispatcher } from './src/approval-box-extension-dispatcher.mjs'
const hang = signal => new Promise((_, reject) => {
  const timer = setInterval(() => {}, 1000)
  signal.addEventListener('abort', () => { clearInterval(timer); reject(new Error('aborted')) })
})
let opened = 0
const client = {
  call: async (token, method, path) => ({ status: 200, json: path === '/v1/me' ? { plan: 'active', expires_at: '2099-01-01T00:00:00Z', billing: 'store' } : { items: [] } }),
  startPairing: async () => ({ pairing_id: 'p', qr_url: 'https://approval-box.kitepon.dev/pair', poll_secret: 's', expires_at: '2099-01-01T00:00:00Z' }),
  pollPairing: (id, secret, signal) => hang(signal),
  events: async function* ({ signal }) { opened++; ${stream === 'open' ? 'await hang(signal)' : ''} },
}
const effect = async method => method === 'session.get' ? { value: JSON.stringify({ token: 't', expiresAt: null }) } : method === 'members.list' || method === 'lattice.charts' ? [] : { ok: true }
const core = createApprovalBoxExtensionCore({ client, streamBackoffMs: 30_000, files: { read: async () => null, write: async () => {} } })
const dispatcher = createApprovalsDispatcher({ core })
const context = { generation: 'g1' }
await dispatcher.control('initialize', { generation: 'g1', mode: 'bootstrap' })
await dispatcher.control('resume', {})
await dispatcher.dispatch('connect', {}, context, effect)
await dispatcher.dispatch('refresh', { since: 0 }, context, effect)
await new Promise(resolve => setImmediate(resolve))
if (opened !== 1) throw new Error('stream not opened')
${leave}
`

for (const [name, leave] of [
  ['exit', "await dispatcher.control('quiesce', {}); await dispatcher.control('exit', {})"],
  ['parent disconnect', 'await dispatcher.disconnect()'],
]) for (const stream of ['open', 'ended (reconnect backoff)']) {
  test(`${name} releases the event stream and the pairing poll, stream ${stream}`, () => {
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', script(leave, stream)], { cwd: new URL('..', import.meta.url), timeout: 10_000, encoding: 'utf8' })
    assert.equal(run.status, 0, run.stderr || `still alive (${run.signal})`)
  })
}
