import test from 'node:test'
import assert from 'node:assert/strict'
import { createBotApi } from '../src/http-bot-api.mjs'

const action = 'Claude Codeがまだ入っていません。AIの認証から入れてください'
const bot = { id: 'bot-a', name: 'ひな', displayName: 'ひな' }
const api = createBotApi({
  bots: { get: () => bot, has: () => true, values: () => [bot].values() },
  transport: { runningBots: async () => new Set(), seatLaunch: () => ({ code: 'HARNESS_NOT_INSTALLED', action, at: 'x' }) },
  store: {}, sources: async () => [], administration: {}, messagePage: null, messenger: null,
})
async function read(path, language) {
  const response = { headers: {}, writeHead(status) { this.status = status }, setHeader() {}, end(chunk) { this.body = JSON.parse(chunk) } }
  await api({ method: 'GET', headers: language ? { 'accept-language': language } : {} }, response, new URL(path, 'http://x'))
  return response.body
}

test('member list and member read answer the launch notice in the app language; names stay', async () => {
  for (const path of ['/api/bots', '/api/bots/bot-a']) {
    const item = async language => { const body = await read(path, language); return body.bot ?? body.bots[0] }
    assert.match((await item('en-US')).seatLaunch.action, /^Claude Code is not installed yet/)
    assert.equal((await item('en-US')).name, 'ひな')
    assert.equal((await item('ja-JP')).seatLaunch.action, action)
    assert.equal((await item()).seatLaunch.action, action)
  }
})
