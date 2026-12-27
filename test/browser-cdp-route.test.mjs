import assert from 'node:assert/strict'
import { once } from 'node:events'
import { request } from 'node:http'
import test from 'node:test'
import { createBellTeamServer } from '../src/http-server.mjs'

// integration README "P-CDP upgrade route": only the internal listener's exact path reaches browser.upgradeCdp, with the seat's Bot.
test('the internal listener routes /api/browser/cdp to browser.upgradeCdp with the resolved seat', async t => {
  const calls = []
  const browser = { upgradeCdp(req, socket, _head, { botId }) { calls.push(botId); socket.end(`HTTP/1.1 ${botId ? 418 : 403} x\r\nConnection: close\r\n\r\n`) } }
  const serve = async internal => {
    const server = createBellTeamServer({ internal, bots: new Map([['bot-quincy', { id: 'bot-quincy' }]]), rooms: new Map(), store: {}, transport: {}, authorize: async () => false, browser, writeLog() {} })
    server.listen(0, '127.0.0.1'); await once(server, 'listening')
    t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)) })
    return server.address().port
  }
  const upgrade = (port, path, headers = {}) => new Promise((resolve, reject) => {
    const req = request({ port, host: '127.0.0.1', path, headers: { connection: 'Upgrade', upgrade: 'websocket', ...headers } })
    req.on('response', res => { res.resume(); resolve(res.statusCode) })
    req.on('error', reject); req.end()
  })
  const inner = await serve(true), outer = await serve(false), seat = { 'X-Bellteam-Seat': 'bot-quincy' }
  assert.equal(await upgrade(inner, '/api/browser/cdp', seat), 418)
  assert.equal(await upgrade(inner, '/api/browser/cdp'), 403)
  assert.equal(await upgrade(inner, '/api/browser/cdp?x=1', seat), 403)
  assert.equal(await upgrade(inner, '/api/browser/sessions', seat), 403)
  assert.equal(await upgrade(outer, '/api/browser/cdp', seat), 401)
  assert.deepEqual(calls, ['bot-quincy', null])
})
