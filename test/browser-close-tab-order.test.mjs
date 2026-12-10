import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createBrowserService } from '../src/browser/engine.mjs'
import { writeAtomic } from '../src/json-file.mjs'

function setup() {
  const listeners = new Set()
  const closed = []
  let n = 0
  const driver = {
    onTargetEvent: fn => { listeners.add(fn); return () => listeners.delete(fn) },
    createTab: async url => ({ targetId: 't' + ++n, url, title: url }),
    closeTab: async id => { closed.push(id) }, close: async () => {},
    startScreencast: async () => {}, stopScreencast: async () => {},
  }
  const sub = () => { const handlers = {}; return { got: [], closed: false, handlers, send(m) { this.got.push(m) }, close() { this.closed = true }, on(ev, fn) { handlers[ev] = fn } } }
  return { driver, closed, emit: ev => { for (const fn of listeners) fn(ev) }, sub }
}
const until = async fn => { for (let i = 0; i < 100 && !fn(); i++) await new Promise(r => setTimeout(r, 10)); assert.ok(fn(), 'condition not reached') }
async function open(t) {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-close-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const env = setup()
  const bots = new Map([['bot-a', { id: 'bot-a' }]]); bots.refresh = async () => {}
  const browser = createBrowserService({ writeAtomic, root, bots, driverFactory: async () => env.driver })
  await browser.initialize()
  t.after(() => browser.close())
  return { ...env, browser }
}

test('一覧は新しい順で、ハンドオフ待ちが先頭。createdAtを持つ', async t => {
  const e = await open(t)
  const first = await e.browser.openSession({ actorKind: 'bot', botId: 'bot-a', url: 'https://example.org/1' })
  const second = await e.browser.openSession({ actorKind: 'bot', botId: 'bot-a', url: 'https://example.org/2' })
  const third = await e.browser.openSession({ actorKind: 'bot', botId: 'bot-a', url: 'https://example.org/3' })
  assert.deepEqual(e.browser.listSessions().map(s => s.sessionId), [third.sessionId, second.sessionId, first.sessionId])
  assert.match(e.browser.listSessions()[0].createdAt, /^\d{4}-\d\d-\d\dT/u)
  await e.browser.handoffToOwner({ botId: 'bot-a', sessionId: first.sessionId, reason: 'login' })
  assert.deepEqual(e.browser.listSessions().map(s => s.sessionId), [first.sessionId, third.sessionId, second.sessionId])
})

test('closeTabは1枚だけ閉じて開き元へ戻り、最後の1枚ならセッションごと閉じる。知らないtargetは無視', async t => {
  const e = await open(t)
  const { sessionId, activeTargetId } = await e.browser.openSession({ actorKind: 'owner', url: 'https://example.org/' })
  const s = e.sub()
  e.browser.attachLiveSubscriber(sessionId, s)
  const send = msg => s.handlers.message(JSON.stringify(msg))
  e.emit({ type: 'created', targetInfo: { targetId: 'popup', openerId: activeTargetId, url: 'https://example.org/p', title: 'p', type: 'page' } })
  assert.equal(s.got.filter(m => m.type === 'state').at(-1).activeTargetId, 'popup')

  send({ type: 'closeTab', targetId: 'nope' })
  await new Promise(r => setTimeout(r, 20))
  assert.deepEqual(e.closed, [])

  send({ type: 'closeTab', targetId: 'popup' })
  await until(() => s.got.filter(m => m.type === 'state').at(-1).tabs.length === 1)
  const state = s.got.filter(m => m.type === 'state').at(-1)
  assert.deepEqual([state.activeTargetId, state.tabs.map(x => x.targetId)], [activeTargetId, [activeTargetId]])
  assert.equal(e.browser.listSessions().length, 1)

  send({ type: 'closeTab', targetId: activeTargetId })
  await until(() => e.browser.listSessions().length === 0)
  assert.equal(s.closed, true)
  assert.ok(e.closed.includes(activeTargetId))
})
