import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createSeatApprovalsApi } from '../src/http-seat-approvals-api.mjs'
import { catalogs } from '../src/usage/messages.mjs'
import locales from '../config/i18n-locales.json' with { type: 'json' }

const kana = /[\u3040-\u30ff]/u, japanese = /[\u3040-\u30ff\u4e00-\u9fff]/u
const source = readFileSync(new URL('../src/seat-approvals.mjs', import.meta.url), 'utf8')
const KEY = '[秘密鍵を伏せました]', CUT = '（以下省略）'
const row = (id, harness, reason) => ({ id, botId: 'b', botName: 'Bot', harness, tool: 'Bash', command: `ls ${CUT} ${KEY}`, reason, since: '2026-12-09T00:00:00.000Z',
  choices: [{ decision: 'approve_once', label: '1回だけ許可する' }, { decision: 'deny', label: '許可しない' }], card: 'none' })
const approvals = [
  row('sa-1', 'claude', 'Claude Code は、この操作を自動では許可しません（権限の確認）。'),
  row('sa-2', 'claude', 'Claude Code は、この操作を自動では許可しません（権限の確認）。\n理由: needs approval'),
  row('sa-3', 'claude', 'Claude Code は、この操作を自動では許可しません（権限の確認）。\nClaude Code の理由: needs approval'),
  row('sa-4', 'codex', 'Codex が、この操作の許可を求めています。'),
  row('sa-5', 'cursor', 'Cursor が、この操作の許可を求めています。\n理由: needs approval'),
]
async function listIn(language) {
  let body
  const handler = createSeatApprovalsApi({ seatApprovals: { list: async () => structuredClone(approvals) }, internal: false })
  const response = { writeHead() {}, end: text => { body = JSON.parse(text) }, setHeader() {} }
  await handler({ method: 'GET', headers: language ? { 'accept-language': language } : {} }, response, new URL('http://x/api/seat-approvals'))
  return body.approvals
}

test('the ja seat.* catalog texts are the very texts seat-approvals.mjs stores', () => {
  const ja = catalogs.get('ja')
  for (const [key, text] of Object.entries(ja).filter(([key]) => key.startsWith('seat.')))
    for (const part of text.split(/\{\w+\}|\n/u).filter(part => part.replace(/[\s:：]/gu, '')))
      assert.ok(source.includes(part.replace(/ $/u, '')) || /Detail$/u.test(key) && source.includes(part.split('：')[0]), `${key}: "${part}" is not in seat-approvals.mjs`)
})

test('Accept-Language: en returns no Japanese in the seat-approval list', async () => {
  const text = JSON.stringify(await listIn('en'))
  assert.doesNotMatch(text, japanese)
  assert.match(text, /Allow once/u); assert.match(text, /Codex is asking/u); assert.match(text, /Reason: needs approval/u)
})

test('every locale of config/i18n-locales.json answers its own language, ja stays the source', async () => {
  const ja = JSON.stringify(await listIn('ja'))
  assert.equal(ja, JSON.stringify(await listIn(undefined)))
  assert.match(ja, /1回だけ許可する/u)
  for (const { id } of locales.locales.filter(locale => locale.id !== 'ja')) {
    const list = await listIn(id), text = JSON.stringify(list)
    assert.notEqual(text, ja, id)
    if (!id.startsWith('zh-')) assert.doesNotMatch(text, japanese, id)
    else assert.doesNotMatch(text, kana, id)
    assert.notEqual(list[0].choices[0].label, '1回だけ許可する', id)
    assert.equal(list[3].reason.includes('Codex'), true, id) // the harness name stays; {name} is carried over
    assert.equal(list[4].reason.includes('needs approval'), true, id) // the seat's own text is never translated
  }
})
