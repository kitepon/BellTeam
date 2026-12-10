import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createBrowserService } from '../src/browser/engine.mjs'
import { writeAtomic } from '../src/json-file.mjs'

function setup() {
  const listeners = new Set()
  let n = 0
  const driver = {
    onTargetEvent: fn => { listeners.add(fn); return () => listeners.delete(fn) },
    createTab: async url => ({ targetId: 't' + ++n, url, title: url }),
    closeTab: async () => {}, close: async () => {}, startScreencast: async () => {}, stopScreencast: async () => {},
  }
  const emit = ev => { for (const fn of listeners) fn(ev) }
  const sub = () => {
    const handlers = {}
    return { got: [], handlers, send(m) { this.got.push(m) }, close() { handlers.close?.() }, on(ev, fn) { handlers[ev] = fn } }
  }
  return { driver, emit, sub }
}

test('2台目以降の接続へ直近フレームを即送り、タブ切替・全員切断・セッション終了で破棄する', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-lastframe-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const { driver, emit, sub } = setup()
  const bots = new Map(); bots.refresh = async () => {}
  const browser = createBrowserService({ writeAtomic, root, bots, driverFactory: async () => driver })
  await browser.initialize()
  t.after(() => browser.close())
  const { sessionId, activeTargetId } = await browser.openSession({ actorKind: 'owner', url: 'https://example.org/' })
  const frames = s => s.got.filter(m => m.type === 'frame')

  const first = sub(); browser.attachLiveSubscriber(sessionId, first)
  assert.equal(frames(first).length, 0)
  emit({ type: 'frame', targetId: activeTargetId, data: 'AAA', mime: 'image/jpeg' })
  const second = sub(); browser.attachLiveSubscriber(sessionId, second)
  assert.deepEqual(second.got.map(m => m.type), ['state', 'renderMode', 'frame'])
  assert.equal(frames(second)[0].data, 'AAA')

  // 別タブへ切り替えると古いフレームは使わない
  emit({ type: 'created', targetInfo: { targetId: 'popup', openerId: activeTargetId, url: 'https://example.org/p', title: 'p', type: 'page' } })
  const third = sub(); browser.attachLiveSubscriber(sessionId, third)
  assert.equal(frames(third).length, 0)

  // 全員が切断したら捨てる（次の接続は新しいフレームを待つ）
  emit({ type: 'frame', targetId: 'popup', data: 'BBB', mime: 'image/jpeg' })
  for (const s of [first, second, third]) s.handlers.close()
  const fourth = sub(); browser.attachLiveSubscriber(sessionId, fourth)
  assert.equal(frames(fourth).length, 0)

  emit({ type: 'frame', targetId: 'popup', data: 'CCC', mime: 'image/jpeg' })
  await browser.closeSession({ actorKind: 'owner', sessionId })
  assert.equal(browser.listSessions().length, 0)
})
