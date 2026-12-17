import test from 'node:test'
import assert from 'node:assert/strict'
import { callBrowserTool } from '../src/browser/mcp.mjs'

const snap = { url: 'https://x.test/', interactive: [] }
const mk = (snapshot) => ({
  openSession: async () => ({ sessionId: 's1' }),
  navigate: async ({ sessionId }) => ({ sessionId, currentUrl: 'https://x.test/' }),
  interact: async () => ({ ok: true }),
  snapshot,
})

test('open/navigate/interact carry the default snapshot as page', async () => {
  const b = mk(async () => snap)
  for (const [name, args] of [['browser_open', { url: 'https://x.test/' }], ['browser_navigate', { sessionId: 's1', url: 'https://x.test/' }], ['browser_interact', { sessionId: 's1', action: 'click' }]]) {
    const r = await callBrowserTool({ name, args, from: 'bot-1', browser: b })
    assert.equal(r.sessionId, 's1')
    assert.deepEqual(r.page, snap)
  }
})

test('secret entry or timeout gives page: null, action result kept', async () => {
  const b = mk(async () => { throw Object.assign(new Error('x'), { code: 'BROWSER_TARGET_SECRET_ENTRY' }) })
  const r = await callBrowserTool({ name: 'browser_interact', args: { sessionId: 's1', action: 'click' }, from: 'bot-1', browser: b })
  assert.equal(r.page, null)
  assert.equal(r.ok, true)
})
