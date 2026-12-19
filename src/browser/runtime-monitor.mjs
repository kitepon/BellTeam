// Body's view of the browser-runtime container (browser README "Managed browser runtime", rows rt-*): one state, probed every 15 s through GET /v1/status.
// The launcher owns slot facts; this monitor owns the state, lastRecovery and the Update Center projection. A failed read is Unreachable, never a fabricated Ready.
import { readFile } from 'node:fs/promises'
import { sidecarJsonRequest } from './drivers.mjs'
import { browserError } from './settings.mjs'

const SCHEMA = 'bellteam.browser-runtime.status.v1'
const BAD_SLOT = new Set(['wedged', 'releasing', 'stuck'])
const iso = ms => new Date(ms).toISOString()

// The pin shipped in the Body image (t2s): the one source of the target digest. null when the file is absent or has no digest.
export async function readSidecarPin(path) {
  try { return /@(sha256:[a-f0-9]{64})$/u.exec(JSON.parse(await readFile(path, 'utf8')).image)?.[1] ?? null } catch { return null }
}

// A runtime image older than the managed runtime answers /healthz but has no /v1/status (404 NOT_FOUND): that is "legacy", not unreachable. It is never converged (the pin is newer), so the restart is offered and pulls the pin.
const defaultFetch = async endpoint => {
  try { return await sidecarJsonRequest(endpoint, 'GET', '/v1/status') } catch (err) {
    if (err?.code !== 'NOT_FOUND') throw err
    await sidecarJsonRequest(endpoint, 'GET', '/healthz')
    return { schema: SCHEMA, legacy: true, build: { version: 'legacy', imageDigest: null, chromium: null }, boot: null, slots: [], lastWedge: null }
  }
}

export function createRuntimeMonitor({ endpoint = null, pin = null, fetchStatus = defaultFetch, now = Date.now, intervalMs = 15_000, probeTimeoutMs = 5_000, failLimit = 3, actionAfterMs = 600_000 } = {}) {
  let state = endpoint ? 'unknown' : 'absent' // absent | unknown | ready | degraded | unreachable | recovering | updating
  let since = now(), failures = 0, bootId = null, last = null, probe = null, lastWedge = null, lastRecovery = null
  let hinted = false, seenWedgeAt = null, timer = null, fingerprint = ''
  const watchers = new Set(), updatingWatchers = new Set()
  const go = next => {
    if (next === state) return
    state = next; since = now()
    if (next === 'updating') for (const fn of updatingWatchers) try { fn() } catch {}
  }
  const converged = () => !last?.legacy && (!pin || !last?.build?.imageDigest || last.build.imageDigest === pin)
  // The one contract for offering restart (Trony ruling 2026-12-19): Unreachable, or not converged, or Degraded for actionAfterMs (L1 self-recovery gets its time first). The Update Center row and GET /api/browser/runtime both read this.
  const actionRequired = () => state === 'unreachable' || (state !== 'absent' && !converged()) || (state === 'degraded' && now() - since >= actionAfterMs)
  const publish = () => {
    const next = JSON.stringify([state, converged(), actionRequired(), lastRecovery, (last?.slots ?? []).map(s => [s.slot, s.state])])
    if (next === fingerprint) return
    fingerprint = next
    for (const fn of watchers) try { fn({ all: false, topics: ['browser'], botIds: [], roomIds: [] }) } catch {}
  }

  // One probe result, applied to the state table. status === null is a failed read.
  function apply(status) {
    if (state === 'absent') return
    probe = { at: iso(now()), ok: Boolean(status) }
    if (!status) {
      failures++
      if (failures >= failLimit && ['unknown', 'ready', 'degraded', 'recovering'].includes(state)) go('unreachable') // rt-unknown-fail, rt-ready-unreach, rt-degraded-unreach, rt-recover-fail
      return publish()
    }
    failures = 0
    last = status
    const newWedge = status.lastWedge && status.lastWedge.at !== seenWedgeAt
    if (status.lastWedge) { seenWedgeAt = status.lastWedge.at; lastWedge = status.lastWedge }
    const bad = status.slots.some(s => BAD_SLOT.has(s.state)) || newWedge || hinted
    hinted = false
    const previousBoot = bootId
    bootId = status.boot?.id ?? bootId
    if (state === 'unknown') go(bad ? 'degraded' : 'ready') // rt-unknown-ok, rt-unknown-wedge
    else if (state === 'ready' && bad) go('degraded') // rt-ready-wedge
    else if (state === 'degraded' && !bad) { go('ready'); lastRecovery = { rung: 'L1', at: iso(now()) } } // rt-degraded-heal
    else if (state === 'unreachable') {
      if (previousBoot && bootId !== previousBoot) { // rt-unreach-boot: the rung comes from what the new boot says about the old one
        lastRecovery = { rung: String(status.boot?.previous?.reason ?? '').startsWith('self_exit:') ? 'L3' : 'unknown', at: iso(now()) }
        go('recovering')
      } else go('ready') // rt-unreach-ok
    } else if (state === 'recovering') go('ready') // rt-recover-ok
    publish()
  }

  const read = () => Promise.race([Promise.resolve().then(() => fetchStatus(endpoint)), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), probeTimeoutMs).unref?.())])
    .then(status => status?.schema === SCHEMA && Array.isArray(status.slots) ? status : null, () => null)
  const probeNow = async () => { if (state === 'absent') return; const status = await read(); if (state !== 'updating') apply(status); else { probe = { at: iso(now()), ok: Boolean(status) }; if (status) last = status } }

  const monitor = {
    start() { if (state === 'absent' || timer) return; void probeNow(); timer = setInterval(() => { void probeNow() }, intervalMs); timer.unref?.() },
    stop() { clearInterval(timer); timer = null },
    probeNow,
    state: () => state,
    watch(fn) { watchers.add(fn); return () => watchers.delete(fn) },
    onUpdating(fn) { updatingWatchers.add(fn); return () => updatingWatchers.delete(fn) },
    // A driver met BROWSER_CDP_TIMEOUT or BROWSER_CDP_CLOSED: the next probe decides; Ready becomes Degraded at once (rt-ready-wedge).
    hint() { if (state !== 'ready') return; hinted = true; go('degraded'); publish() },
    // The restart job was admitted (rt-*-update) and ended (rt-update-*): the end is judged by one probe, never assumed.
    beginUpdate() { if (!['ready', 'degraded', 'unreachable'].includes(state)) return false; go('updating'); publish(); return true },
    async endUpdate() {
      if (state !== 'updating') return
      const status = await read()
      failures = 0; hinted = false; state = 'unknown' // a hint of the old Chromium does not count against the new one; judged below through the same table as a first probe
      if (!status) { probe = { at: iso(now()), ok: false }; go('unreachable'); failures = failLimit; return publish() } // rt-update-fail-unreach
      apply(status)
      if (state === 'ready' && !converged()) go('degraded') // rt-update-fail-degraded: the job ended but the digest is not the pin
      publish()
    },
    // Refuses new browser work while the runtime is being replaced (BROWSER_RUNTIME_UPDATING, no side effect).
    assertUsable() { if (state === 'updating') throw browserError('BROWSER_RUNTIME_UPDATING', 503, 'The browser runtime is being restarted; try again in a minute') },
    // Appended to sidecar errors so a seat's text tells a wedged runtime from a Google login problem.
    note: () => ['unreachable', 'degraded', 'recovering', 'updating'].includes(state) ? ' [browser runtime: ' + state + ']' : '',
    // The Update Center row and GET /api/browser/runtime. null = no sidecar in this install.
    async snapshot() {
      if (state === 'absent') return null
      const slots = (last?.slots ?? []).map(s => ({ slot: s.slot, state: s.state, clients: s.clients ?? 0 }))
      return { state, since: iso(since), converged: converged(), installedDigest: last?.build?.imageDigest ?? null, pin,
        build: { version: last?.build?.version ?? 'unknown', chromium: last?.build?.chromium ?? null }, slots, lastWedge: lastWedge && { slot: lastWedge.slot, at: lastWedge.at, reason: lastWedge.reason },
        lastRecovery, probe, actionRequired: actionRequired() }
    },
  }
  return monitor
}
