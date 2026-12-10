import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createBrowserService } from '../src/browser/engine.mjs'
import { writeAtomic } from '../src/json-file.mjs'
import { createMessageEvents } from '../src/http-events.mjs'

const driver = { onTargetEvent: () => () => {}, createTab: async url => ({ targetId: 't' + Math.random(), url, title: url }), closeTab: async () => {}, close: async () => {}, stopScreencast: async () => {} }

test('Botごとの0->1と全体の件数がbrowser_session_openedとして鳴り、通知の失敗は開く処理を壊さない', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-browser-opened-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const seen = []
  let throwOnce = false
  const bots = new Map([['bot-a', { id: 'bot-a' }], ['bot-b', { id: 'bot-b' }]])
  bots.refresh = async () => {}
  const browser = createBrowserService({ writeAtomic, root, bots, driverFactory: async () => driver,
    onSessionOpened: p => { seen.push(p); if (throwOnce) throw new Error('listener down') } })
  await browser.initialize()
  t.after(() => browser.close())

  const open = botId => browser.openSession({ actorKind: 'bot', botId, url: 'https://example.org/' })
  const a1 = await open('bot-a'); await open('bot-a'); await open('bot-b')
  throwOnce = true
  await open('bot-b')
  assert.deepEqual(seen.map(p => [p.ownerBotId, p.previousCountForBot, p.activeCountForBot, p.previousTotalCount, p.activeTotalCount]),
    [['bot-a', 0, 1, 0, 1], ['bot-a', 1, 2, 1, 2], ['bot-b', 0, 1, 2, 3], ['bot-b', 1, 2, 3, 4]])
  assert.equal(seen[0].sessionId, a1.sessionId)
  assert.equal(seen[0].currentUrl, 'https://example.org/')
})

test('owner stream上は event: messages の type: browser_session_opened として流れる', () => {
  const written = []
  const events = createMessageEvents({ store: {}, eventKeepalive: 60000, messageEventWindow: 0 })
  const response = { writeHead() {}, write: s => written.push(s), writableEnded: false, destroyed: false }
  let close
  const request = { destroyed: false, on: (_, fn) => { close = fn } }
  events.connect(request, response)
  events.notify({ type: 'browser_session_opened', sessionId: 's', ownerBotId: 'bot-a', currentUrl: 'https://example.org/', previousCountForBot: 0, activeCountForBot: 1 })
  const frame = written.at(-1)
  assert.match(frame, /^event: messages\ndata: /u)
  const data = JSON.parse(frame.split('data: ')[1])
  assert.equal(data.type, 'browser_session_opened')
  assert.equal(data.activeCountForBot, 1)
  close()
})
