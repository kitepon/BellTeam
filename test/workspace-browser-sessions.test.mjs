import assert from 'node:assert/strict'
import test from 'node:test'
import { WORKSPACE_PANEL_JS as JS } from '../src/workspace/panel-client.mjs'

const grab = name => new RegExp('(?:async )?function ' + name + '\\b[\\s\\S]*?\\n\\}\\n', 'u').exec(JS)[0]
const SRC = ['roomBrowserSessions', 'scopedBrowserSessions', 'refreshBrowserSessions', 'renderBrowserSessionStrip', 'closeChipButton', 'closeBrowserSession'].map(grab).join('\n')

// Minimal DOM/state fakes: enough to run the session-list code of the real panel script.
function harness({ sessions, roomId = '', botId = 'bot-r', browserSessionId = '', failDelete = false }) {
  const els = new Map()
  const el = () => ({ style: {}, children: [], disabled: false, value: '', appendChild(c) { this.children.push(c) }, setAttribute() {}, blur() {}, set innerHTML(v) { this.children = [] }, get innerHTML() { return '' } })
  const $ = id => { if (!els.has(id)) els.set(id, el()); return els.get(id) }
  const calls = { api: [], connect: [], toast: [] }
  const state = { roomId, botId, bots: [], browserSessionId, lastSessions: [] }
  const env = {
    $, state, calls,
    t: (k, p) => k + (p ? JSON.stringify(p) : ''),
    takeKeys: () => {},
    document: { createElement: () => el(), querySelectorAll: () => [] },
    toast: m => calls.toast.push(m),
    api: async (path, opts = {}) => {
      calls.api.push([opts.method || 'GET', path])
      if (opts.method === 'DELETE') { if (failDelete) throw new Error('boom'); sessions = sessions.filter(s => !path.endsWith('/' + s.sessionId)); return { ok: true } }
      return { sessions }
    },
    connectBrowserSession: id => { calls.connect.push(id); state.browserSessionId = id },
  }
  const names = Object.keys(env)
  const api = new Function(...names, SRC + '; return { refreshBrowserSessions, closeBrowserSession, renderBrowserSessionStrip }')(...names.map(n => env[n]))
  return { ...api, els, $, state, calls }
}
const S = (id, owner = 'bot-r') => ({ sessionId: id, ownerBotId: owner, profileMode: 'shared', title: id })

test('a session a Bot opens later is picked up outside a room: the poll is not room-only', () => {
  assert.match(JS, /setInterval\(\(\) => \{ if \(state\.mode === 'browser'\) void refreshBrowserSessions\(\) \}, 5000\)/)
  assert.doesNotMatch(JS, /state\.mode === 'browser' && state\.roomId\) void refreshBrowserSessions/)
})

test('nothing connected -> the first listed (newest) session is connected; a connected one stays', async () => {
  const h = harness({ sessions: [S('new'), S('old')] })
  await h.refreshBrowserSessions()
  assert.deepEqual(h.calls.connect, ['new'])
  await h.refreshBrowserSessions() // already connected and still listed: no reconnect
  assert.deepEqual(h.calls.connect, ['new'])
  assert.equal(h.$('closeBrowserSessionBtn').disabled, false)
})

test('the session strip shows with 2+ sessions even outside a room, and carries a close x per session', async () => {
  const two = harness({ sessions: [S('a'), S('b')] })
  await two.refreshBrowserSessions()
  assert.equal(two.$('browserSessionStrip').style.display, 'flex')
  assert.equal(two.$('browserSessionStrip').children.length, 4) // chip + x, chip + x
  const one = harness({ sessions: [S('a')] })
  await one.refreshBrowserSessions()
  assert.equal(one.$('browserSessionStrip').style.display, 'none')
  const room = harness({ sessions: [S('a')], roomId: 'r' })
  await room.refreshBrowserSessions()
  assert.equal(room.$('browserSessionStrip').style.display, 'flex')
})

test('close = DELETE then refresh; the next session is connected, and the last close shows the empty hint', async () => {
  const h = harness({ sessions: [S('a'), S('b')], browserSessionId: 'a' })
  await h.closeBrowserSession('a')
  assert.deepEqual(h.calls.api.slice(0, 2), [['DELETE', '/api/browser/sessions/a'], ['GET', '/api/browser/sessions']])
  assert.deepEqual(h.calls.connect, ['b'])
  await h.closeBrowserSession('b')
  assert.deepEqual(h.calls.connect, ['b', ''])
  assert.equal(h.$('browserEmptyHint').style.display, '')
  assert.equal(h.$('closeBrowserSessionBtn').disabled, true)
  await h.refreshBrowserSessions() // idle poll with no session and none connected: no reconnect churn
  assert.deepEqual(h.calls.connect, ['b', ''])
})

test('close failure is a toast, the list is untouched', async () => {
  const h = harness({ sessions: [S('a')], browserSessionId: 'a', failDelete: true })
  await h.closeBrowserSession('a')
  assert.equal(h.calls.toast.length, 1)
  assert.match(h.calls.toast[0], /toast\.browserCloseFailed.*boom/)
  assert.equal(h.calls.api.length, 1)
})

test('tab chips send closeTab only when the session has 2+ tabs, and never shadow the translator', () => {
  assert.match(JS, /for \(const tab of \(msg\.tabs\?\.length > 1 \? msg\.tabs : \[\]\)\)/) // one page shows no chip
  assert.match(JS, /strip\.appendChild\(closeChipButton\(t\('browser\.closeTab'\), \(\) => sendBrowserWs\(\{ type: 'closeTab', targetId: tab\.targetId \}\)\)\)/)
  assert.doesNotMatch(JS, /for \(const t of /)
})

test('hand back: a refused notice is a failure toast, never "sent"', async () => {
  const src = /\$\('handoffDoneBtn'\)\.onclick = [\s\S]*?\n  \}\n/u.exec(JS)[0]
  for (const [fail, want] of [[false, /^toast\.handoffDone$/], [true, /^toast\.handoffFailed.*boom/]]) {
    const button = {}
    const toasts = []
    new Function('$', 'state', 't', 'toast', 'api', src)(() => button, { browserSessionId: 'a' }, (k, p) => k + (p ? JSON.stringify(p) : ''), m => toasts.push(m),
      async () => { if (fail) throw new Error('boom') })
    await button.onclick()
    assert.equal(toasts.length, 1)
    assert.match(toasts[0], want)
  }
})
