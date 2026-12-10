import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createBrowserService } from '../src/browser/engine.mjs'
import { writeAtomic } from '../src/json-file.mjs'

function setup({ dom = true, resizable = true } = {}) {
  const calls = { viewports: [], screencasts: [], stops: 0, snapshots: 0 }
  let n = 0
  let current = { width: 1280, height: 800 }
  const driver = {
    onTargetEvent: () => () => {},
    createTab: async url => ({ targetId: 't' + ++n, url, title: url }),
    closeTab: async () => {}, close: async () => {},
    startScreencast: async (_t, viewport) => { calls.screencasts.push(viewport) }, stopScreencast: async () => { calls.stops++ },
    ...(resizable ? { setViewport: async (_t, v) => { calls.viewports.push(v); current = v } } : {}),
    ...(dom ? {
      startDomWatch: async () => {}, stopDomWatch: async () => {},
      domSnapshot: async () => { calls.snapshots++; return { html: '<html><head></head><body>x</body></html>', baseUrl: 'https://example.org/', viewport: current, docHeight: 1, scrollX: 0, scrollY: 0, signals: [] } },
    } : {}),
  }
  const sub = () => { const handlers = {}; return { got: [], handlers, send(m) { this.got.push(m) }, close() {}, on(ev, fn) { handlers[ev] = fn } } }
  return { driver, calls, sub }
}
const until = async fn => { for (let i = 0; i < 100 && !fn(); i++) await new Promise(r => setTimeout(r, 10)); assert.ok(fn(), 'condition not reached') }

async function open(t, options) {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-viewport-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const env = setup(options)
  const bots = new Map(); bots.refresh = async () => {}
  const browser = createBrowserService({ writeAtomic, root, bots, driverFactory: async () => env.driver })
  await browser.initialize()
  t.after(() => browser.close())
  const session = await browser.openSession({ actorKind: 'owner', url: 'https://example.org/' })
  const s = env.sub()
  browser.attachLiveSubscriber(session.sessionId, s)
  return { ...env, s, send: msg => s.handlers.message(JSON.stringify(msg)) }
}
const lastState = s => s.got.filter(m => m.type === 'state').at(-1)

test('resizeは範囲に丸め、連続した変更は最後の1回だけ適用し、同じ大きさは再適用しない（DOM: 新しいdom_snapshotのviewport）', async t => {
  const e = await open(t)
  await until(() => e.s.got.some(m => m.type === 'dom_snapshot'))
  assert.deepEqual(lastState(e.s).viewport, { width: 1280, height: 800 })
  e.send({ type: 'resize', width: 500, height: 700 })
  e.send({ type: 'resize', width: 9999.4, height: 10 })
  await until(() => e.calls.viewports.length === 1)
  assert.deepEqual(e.calls.viewports[0], { width: 1920, height: 400 })
  await until(() => e.s.got.filter(m => m.type === 'dom_snapshot').length === 2)
  assert.deepEqual(e.s.got.filter(m => m.type === 'dom_snapshot').at(-1).viewport, { width: 1920, height: 400 })
  assert.deepEqual(lastState(e.s).viewport, { width: 1920, height: 400 })
  e.send({ type: 'resize', width: 1920, height: 400 })
  e.send({ type: 'resize', width: 'wide', height: null })
  await new Promise(r => setTimeout(r, 300))
  assert.equal(e.calls.viewports.length, 1)
  e.send({ type: 'resize', width: 100, height: 5000 })
  await until(() => e.calls.viewports.length === 2)
  assert.deepEqual(e.calls.viewports[1], { width: 360, height: 1600 })
})

test('video中はScreencastを新しい大きさで再開する。setViewportの無いドライバーでは何も変えない', async t => {
  const e = await open(t, { dom: false })
  await until(() => e.calls.screencasts.length === 1)
  assert.deepEqual(e.calls.screencasts[0], { width: 1280, height: 800 })
  e.send({ type: 'resize', width: 800, height: 1000 })
  await until(() => e.calls.screencasts.length === 2)
  assert.deepEqual(e.calls.screencasts[1], { width: 800, height: 1000 })
  assert.equal(e.calls.stops, 1)
  assert.deepEqual(lastState(e.s).viewport, { width: 800, height: 1000 })

  const fixed = await open(t, { dom: false, resizable: false })
  fixed.send({ type: 'resize', width: 800, height: 1000 })
  await new Promise(r => setTimeout(r, 300))
  assert.deepEqual(lastState(fixed.s).viewport, { width: 1280, height: 800 })
})
