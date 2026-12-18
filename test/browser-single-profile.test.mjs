import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBrowserService, profileSlotKey } from '../src/browser/engine.mjs'
import { BROWSER_DEFAULTS, BrowserSettingsStore } from '../src/browser/settings.mjs'

test('profile modes resolve to dedicated per-seat, shared, and owner slots', async () => {
  assert.equal(BROWSER_DEFAULTS.profileMode, 'per_bot')
  assert.equal(BROWSER_DEFAULTS.maxConcurrentSessions, 8)
  assert.equal(profileSlotKey('per_bot', 'bot-98c5eea7'), 'seat-bot-98c5eea7')
  assert.equal(profileSlotKey('per_bot', null), 'owner')
  assert.equal(profileSlotKey('shared', 'bot-98c5eea7'), 'shared')
  assert.equal(profileSlotKey('owner', 'bot-98c5eea7'), 'owner')
  const store = new BrowserSettingsStore({ root: '/nonexistent' })
  assert.equal(store.resolveForBot('bot-x', { profileMode: 'per_bot' }).profileMode, 'per_bot')
  assert.equal(store.resolveForBot(null, { profileMode: 'per_bot' }).profileMode, 'owner')
  assert.equal(store.resolveForBot('bot-x', { profileMode: 'shared' }).profileMode, 'shared')
  assert.equal(store.resolveForBot('bot-x', { profileMode: 'owner' }).profileMode, 'owner')
  assert.throws(() => store.resolveForBot('bot-x', { profileMode: 'owner_import' }), { code: 'BROWSER_SETTINGS_INPUT_INVALID' })
})

test('drv-slot-reclaim non-owner slot drivers release when their last session closes and auto-login runs on per_bot slots while owner stays resident', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-slot-reclaim-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const bots = new Map([['bot-a', { id: 'bot-a' }], ['bot-b', { id: 'bot-b' }]])
  bots.refresh = async () => {}
  const released = [], launched = []
  let autoLogins = 0, tabSeq = 0
  const browser = createBrowserService({
    root,
    bots,
    googleAutoLogin: async () => { autoLogins++; return { ok: false, outcome: 'none' } },
    driverFactory: async ({ profileSlot }) => {
      launched.push(profileSlot)
      return {
        profileSlot,
        onTargetEvent: () => () => {},
        createTab: async url => ({ targetId: `t-${++tabSeq}`, url, title: url }),
        cdpForTarget: async () => ({ send: async () => ({ result: { value: { href: 'https://accounts.google.com/v3/signin', top: true, ready: true, email: true } } }), dispose() {} }),
        closeTab: async () => {},
        release: async () => { released.push(profileSlot) },
        close: async () => {},
      }
    },
  })
  await browser.initialize()
  t.after(() => browser.close())

  const a1 = await browser.openSession({ actorKind: 'bot', botId: 'bot-a', url: 'https://accounts.google.com/' })
  const a2 = await browser.openSession({ actorKind: 'bot', botId: 'bot-a', url: 'https://example.org/' })
  const b1 = await browser.openSession({ actorKind: 'bot', botId: 'bot-b', url: 'https://example.org/' })
  const ow = await browser.openSession({ actorKind: 'owner', profileMode: 'owner', url: 'https://example.org/' })
  await new Promise(r => setTimeout(r, 30))

  assert.equal(a1.profileSlot, 'seat-bot-a')
  assert.equal(b1.profileSlot, 'seat-bot-b')
  assert.equal(ow.profileSlot, 'owner')
  assert.ok(autoLogins >= 1, 'per_bot builtin slot runs Google auto-login on accounts.google.com')
  assert.deepEqual(launched, ['seat-bot-a', 'seat-bot-b', 'owner'])

  // First session of bot-a closes while second remains: driver stays alive.
  await browser.closeSession({ actorKind: 'bot', botId: 'bot-a', sessionId: a1.sessionId })
  assert.deepEqual(released, [])

  // Last session of bot-a closes: seat-bot-a sidecar process is released; owner session closing leaves owner resident.
  await browser.closeSession({ actorKind: 'bot', botId: 'bot-a', sessionId: a2.sessionId })
  await browser.closeSession({ actorKind: 'owner', sessionId: ow.sessionId })
  assert.deepEqual(released, ['seat-bot-a'])

  // Re-opening bot-a spawns a fresh seat-bot-a driver; owner reuses its resident driver.
  await browser.openSession({ actorKind: 'bot', botId: 'bot-a', url: 'https://example.org/again' })
  await browser.openSession({ actorKind: 'owner', profileMode: 'owner', url: 'https://example.org/owner2' })
  assert.deepEqual(launched, ['seat-bot-a', 'seat-bot-b', 'owner', 'seat-bot-a'])
})
