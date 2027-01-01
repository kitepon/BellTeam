import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import { createRuntimeMonitor } from '../src/browser/runtime-monitor.mjs'
import { callBrowserTool } from '../src/browser/mcp.mjs'

// The Body's runtime-monitor against a scripted /v1/status (browser README rows rt-*). Time is a fake clock; probes are driven by hand.
const status = (over = {}) => ({ schema: 'bellteam.browser-runtime.status.v1', build: { version: 'v1', imageDigest: null, chromium: '156.0.1' },
  boot: { id: 'boot-1', startedAt: '2026-12-19T00:00:00.000Z', previous: { endedAt: null, reason: 'unknown' }, l3Suppressed: false },
  limits: { maxProfiles: 16, idleProfileMs: 600000 }, slots: [{ slot: 'owner', state: 'ready', pid: 1, startedAt: null, clients: 1, lastCdpOkAt: null, lastWedge: null }], lastWedge: null, ...over })
const wedgedSlot = { slot: 'gemini-a', state: 'wedged', pid: 2, startedAt: null, clients: 0, lastCdpOkAt: null, lastWedge: null }
function setup({ pin = null, endpoint = 'http://bellteam-browser:7788' } = {}) {
  let clock = 1_000_000, next = status()
  const monitor = createRuntimeMonitor({ endpoint, pin, now: () => clock, fetchStatus: async () => { if (next instanceof Error) throw next; return next }, probeTimeoutMs: 50 })
  return { monitor, set: v => { next = v }, tick: ms => { clock += ms }, probe: () => monitor.probeNow() }
}
const failTimes = async (c, n) => { c.set(new Error('down')); for (let i = 0; i < n; i++) await c.probe() }

test('rt-absent without a sidecar endpoint the state is absent: no probe, no snapshot, nothing refused', async () => {
  const c = setup({ endpoint: null })
  await c.probe()
  assert.equal(c.monitor.state(), 'absent'); assert.equal(await c.monitor.snapshot(), null)
  assert.doesNotThrow(() => c.monitor.assertUsable()); assert.equal(c.monitor.beginUpdate(), false)
  assert.deepEqual(await callBrowserTool({ name: 'browser_runtime_status', args: {}, from: 'bot-a', browser: { runtime: c.monitor } }), { state: 'absent' })
})

test('rt-unknown-ok rt-unknown-wedge the first answer decides Ready or Degraded', async () => {
  const a = setup(); await a.probe(); assert.equal(a.monitor.state(), 'ready')
  const b = setup(); b.set(status({ slots: [wedgedSlot] })); await b.probe(); assert.equal(b.monitor.state(), 'degraded')
})

test('rt-unknown-fail rt-ready-unreach rt-degraded-unreach rt-unreach-wait 3 failed reads make Unreachable and it stays until a read works (never a fabricated Ready)', async () => {
  const c = setup(); await failTimes(c, 2); assert.equal(c.monitor.state(), 'unknown')
  await failTimes(c, 1); assert.equal(c.monitor.state(), 'unreachable')
  await c.probe(); assert.equal(c.monitor.state(), 'unreachable')
  assert.equal(c.monitor.beginUpdate(), true, 'the restart is admitted from Unreachable'); c.monitor.hint(); assert.equal(c.monitor.state(), 'updating', 'a hint does not count during the restart')
  await c.monitor.endUpdate(); assert.equal(c.monitor.state(), 'unreachable')
  assert.equal((await c.monitor.snapshot()).probe.ok, false)
  assert.equal((await c.monitor.snapshot()).actionRequired, true, 'Unreachable offers the operator at once')
  const r = setup(); await r.probe(); await failTimes(r, 3); assert.equal(r.monitor.state(), 'unreachable')
  const d = setup(); d.set(status({ slots: [wedgedSlot] })); await d.probe(); await failTimes(d, 3); assert.equal(d.monitor.state(), 'unreachable')
  const bad = setup(); bad.set({ schema: 'other' }); await bad.probe(); await bad.probe(); await bad.probe(); assert.equal(bad.monitor.state(), 'unreachable', 'an unknown schema is a failed read')
})

test('rt-ready-wedge rt-degraded-heal rt-degraded-stuck a wedged slot degrades, a healed one returns with lastRecovery, 10 min degraded asks for the operator', async () => {
  const c = setup(); await c.probe()
  c.set(status({ slots: [wedgedSlot], lastWedge: { slot: 'gemini-a', at: '2026-12-19T00:01:00.000Z', reason: 'cdp_unanswered' } })); await c.probe()
  assert.equal(c.monitor.state(), 'degraded')
  assert.equal((await c.monitor.snapshot()).actionRequired, false)
  c.tick(11 * 60_000); assert.equal((await c.monitor.snapshot()).actionRequired, true)
  c.set(status({ lastWedge: { slot: 'gemini-a', at: '2026-12-19T00:01:00.000Z', reason: 'cdp_unanswered' } })); await c.probe()
  const s = await c.monitor.snapshot()
  assert.equal(s.state, 'ready'); assert.equal(s.lastRecovery.rung, 'L1'); assert.equal(s.lastWedge.reason, 'cdp_unanswered'); assert.equal(s.actionRequired, false)
  // a wedge the launcher already healed between two probes is still seen once (new lastWedge.at)
  c.set(status({ lastWedge: { slot: 'gemini-b', at: '2026-12-19T00:09:00.000Z', reason: 'cdp_unanswered' } })); await c.probe(); assert.equal(c.monitor.state(), 'degraded')
  await c.probe(); assert.equal(c.monitor.state(), 'ready')
})

test('rt-ready-wedge a driver CDP wedge hint degrades Ready at once and the next clean probe heals it', async () => {
  const c = setup(); await c.probe(); c.monitor.hint(); assert.equal(c.monitor.state(), 'degraded')
  await c.probe(); assert.equal(c.monitor.state(), 'degraded', 'the probe that follows the hint still counts it')
  await c.probe(); assert.equal(c.monitor.state(), 'ready')
})

test('rt-unreach-boot rt-unreach-ok rt-recover-ok rt-recover-fail a new boot id after Unreachable is Recovering with the rung from boot.previous; the same boot id is Ready', async () => {
  const c = setup(); await c.probe(); await failTimes(c, 3)
  c.set(status({ boot: { ...status().boot, id: 'boot-2', previous: { endedAt: '2026-12-19T00:00:00.000Z', reason: 'self_exit:ensure_failures' } } })); await c.probe()
  assert.equal(c.monitor.state(), 'recovering'); assert.equal((await c.monitor.snapshot()).lastRecovery.rung, 'L3')
  await c.probe(); assert.equal(c.monitor.state(), 'ready')
  const d = setup(); await d.probe(); await failTimes(d, 3); d.set(status()); await d.probe(); assert.equal(d.monitor.state(), 'ready')
  const e = setup(); await e.probe(); await failTimes(e, 3)
  e.set(status({ boot: { ...status().boot, id: 'boot-3' } })); await e.probe(); assert.equal(e.monitor.state(), 'recovering'); assert.equal((await e.monitor.snapshot()).lastRecovery.rung, 'unknown')
  await failTimes(e, 3); assert.equal(e.monitor.state(), 'unreachable')
})

test('rt-ready-update rt-degraded-update rt-unreach-update rt-update-ok the restart job refuses new browser work and closes drivers; the end is judged by one probe', async () => {
  for (const from of ['ready', 'degraded', 'unreachable']) {
    const c = setup(); let closed = 0; c.monitor.onUpdating(() => closed++)
    await c.probe()
    if (from === 'degraded') c.monitor.hint(); if (from === 'unreachable') await failTimes(c, 3)
    assert.equal(c.monitor.state(), from)
    assert.equal(c.monitor.beginUpdate(), true); assert.equal(c.monitor.state(), 'updating'); assert.equal(closed, 1)
    assert.throws(() => c.monitor.assertUsable(), e => e.code === 'BROWSER_RUNTIME_UPDATING' && e.status === 503)
    await assert.rejects(callBrowserTool({ name: 'browser_open', args: { url: 'https://example.org/' }, from: 'bot-a', browser: { assertRuntimeUsable: () => c.monitor.assertUsable() } }), e => e.code === 'BROWSER_RUNTIME_UPDATING')
    c.set(status({ build: { version: 'v2', imageDigest: null, chromium: '156.0.2' } })); await c.monitor.endUpdate()
    assert.equal(c.monitor.state(), 'ready'); assert.doesNotThrow(() => c.monitor.assertUsable())
  }
})

test('rt-update-fail-degraded rt-update-fail-unreach a job that ends with the old digest or an unanswering runtime does not claim Ready', async () => {
  const pin = 'sha256:' + 'a'.repeat(64)
  const c = setup({ pin }); c.set(status({ build: { version: 'v1', imageDigest: pin, chromium: null } })); await c.probe(); assert.equal((await c.monitor.snapshot()).converged, true)
  c.monitor.beginUpdate(); c.set(status({ build: { version: 'v1', imageDigest: 'sha256:' + 'b'.repeat(64), chromium: null } })); await c.monitor.endUpdate()
  assert.equal(c.monitor.state(), 'degraded'); assert.equal((await c.monitor.snapshot()).converged, false); assert.equal((await c.monitor.snapshot()).actionRequired, true)
  const d = setup(); await d.probe(); d.monitor.beginUpdate(); d.set(new Error('down')); await d.monitor.endUpdate()
  assert.equal(d.monitor.state(), 'unreachable')
})

test('rt-api the projection carries closed fields only, the runtime state is appended to sidecar error text, unconverged Ready asks for the operator, and a state change is published once', async () => {
  const pin = 'sha256:' + 'a'.repeat(64)
  const c = setup({ pin }); const seen = []; c.monitor.watch(change => seen.push(change))
  c.set(status({ build: { version: 'v1', imageDigest: 'sha256:' + 'c'.repeat(64), chromium: '156.0.1' } })); await c.probe()
  const s = await c.monitor.snapshot()
  assert.deepEqual(Object.keys(s).sort(), ['actionRequired', 'build', 'converged', 'installedDigest', 'lastRecovery', 'lastWedge', 'pin', 'probe', 'since', 'slots', 'state'])
  assert.deepEqual(s.slots, [{ slot: 'owner', state: 'ready', clients: 1 }])
  assert.equal(s.state, 'ready'); assert.equal(s.converged, false); assert.equal(s.actionRequired, true, 'BR-N1: not converged is an operator action')
  assert.equal(c.monitor.note(), '')
  await c.probe(); assert.equal(seen.length, 1); assert.deepEqual(seen[0], { all: false, topics: ['browser'], botIds: [], roomIds: [] })
  await failTimes(c, 3); assert.equal(c.monitor.note(), ' [browser runtime: unreachable]'); assert.equal(seen.length, 2)
  assert.equal((await callBrowserTool({ name: 'browser_runtime_status', args: {}, from: 'bot-a', browser: { runtime: c.monitor } })).state, 'unreachable')
})

test('rt-legacy a runtime image without /v1/status but with /healthz is Ready, never converged, and offers the restart; one that answers neither is a failed read', async t => {
  let healthy = true
  const server = createServer((req, res) => { const ok = req.url === '/healthz' && healthy; res.writeHead(ok ? 200 : 404, { 'content-type': 'application/json' }); res.end(JSON.stringify(ok ? { ok: true } : { error: 'NOT_FOUND' })) })
  await new Promise(r => server.listen(0, '127.0.0.1', r)); t.after(() => server.close())
  const monitor = createRuntimeMonitor({ endpoint: 'http://127.0.0.1:' + server.address().port, pin: 'sha256:' + 'a'.repeat(64), probeTimeoutMs: 500 })
  await monitor.probeNow()
  const s = await monitor.snapshot()
  assert.equal(s.state, 'ready'); assert.equal(s.build.version, 'legacy'); assert.equal(s.converged, false); assert.equal(s.actionRequired, true)
  healthy = false
  await monitor.probeNow(); await monitor.probeNow(); await monitor.probeNow()
  assert.equal(monitor.state(), 'unreachable')
})

test('rt-degraded-stuck the browser topic fires again when an unchanged Degraded crosses 10 min (actionRequired flips)', async () => {
  const c = setup(); const seen = []; c.monitor.watch(change => seen.push(change))
  c.set(status({ slots: [wedgedSlot] })); await c.probe(); const before = seen.length
  await c.probe(); assert.equal(seen.length, before, 'nothing changed: no event')
  c.tick(11 * 60_000); await c.probe(); assert.equal(seen.length, before + 1)
})
