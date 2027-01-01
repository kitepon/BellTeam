import assert from 'node:assert/strict'
import test from 'node:test'
import { WORKSPACE_PANEL_JS } from '../src/workspace/panel-client.mjs'

test('パネルのスクリプトは構文が正しい', () => {
  assert.doesNotThrow(() => new Function(WORKSPACE_PANEL_JS.replace(/^import .*$/gmu, ''))) // a module script
})

test('ルーム右ペインはメンバーとオーナー/共有のセッションだけを並べ、ルーム外は全件', () => {
  const src = /function roomBrowserSessions[\s\S]*?\n\}\n/u.exec(WORKSPACE_PANEL_JS)[0]
  const filter = new Function(src + '; return roomBrowserSessions')()
  const sessions = [{ sessionId: 'a', ownerBotId: 'bot-1' }, { sessionId: 'b', ownerBotId: 'bot-9' }, { sessionId: 'c', ownerBotId: null }]
  assert.deepEqual(filter(sessions, ['bot-1']).map(s => s.sessionId), ['a', 'c'])
  assert.equal(filter(sessions, null).length, 3)
})

test('選択中のタブだけがWSを持つ: 接続の切替は前のWSを閉じてから開く', () => {
  const src = /function connectBrowserSession[\s\S]*?new WebSocket/u.exec(WORKSPACE_PANEL_JS)[0]
  assert.ok(src.indexOf('state.browserWs.close()') < src.indexOf('new WebSocket'))
})
