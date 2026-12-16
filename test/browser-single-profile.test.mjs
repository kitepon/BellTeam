import test from 'node:test'
import assert from 'node:assert/strict'
import { profileSlotKey } from '../src/browser/engine.mjs'
import { BROWSER_DEFAULTS, BrowserSettingsStore } from '../src/browser/settings.mjs'

test('every profile mode resolves to the one owner slot', async () => {
  assert.equal(BROWSER_DEFAULTS.profileMode, 'owner')
  for (const mode of ['owner', 'shared', 'per_bot']) assert.equal(profileSlotKey(mode, 'bot-x'), 'owner')
  const store = new BrowserSettingsStore({ root: '/nonexistent', writeAtomic: async () => {} })
  for (const mode of ['owner', 'shared', 'per_bot']) {
    assert.equal(store.resolveForBot('bot-x', { profileMode: mode }).profileMode, 'owner')
  }
  assert.throws(() => store.resolveForBot('bot-x', { profileMode: 'owner_import' }), { code: 'BROWSER_SETTINGS_INPUT_INVALID' })
})
