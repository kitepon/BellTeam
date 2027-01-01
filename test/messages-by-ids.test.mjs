import assert from 'node:assert/strict'
import test from 'node:test'
import { createConversationFacade } from '../src/conversation-facade.mjs'
import { createMessageViews } from '../src/http-messages.mjs'
import { createRoomApi } from '../src/http-room-api.mjs'
import { respondHttpError } from '../src/http-errors.mjs'
import { TimelineIndex, conversationHistoryPage, rowsByIds } from '../src/timeline-index.mjs'
import { validateConversationRequest, PAGE_IDS_MAX } from '../src/conversation/requests.mjs'
import { validateConversationPageRows } from '../src/conversation/results.mjs'

// machine-stream.md "One read by id": GET <conversation>/messages?ids=... answers the held unfinished rows of an app in one read.
const row = (id, n, extra = {}) => ({ id, at: `2027-01-02T01:${String(n).padStart(2, '0')}:00+09:00`, message: id, ...extra })
const task = rows => { const promise = Promise.resolve({ async *[Symbol.asyncIterator]() { yield* rows } }); promise.completion = Promise.resolve(); return promise }
const context = { generation: 'generation-a', operationId: 'operation-a', actor: { kind: 'owner' }, continuation: false }
const base = [row('a', 1, { delivery: 'running' }), row('b', 2, { imageAsset: { owner: 'bot-a', file: 'b.png' } }), row('tool', 3, { kind: 'machine_event' }), row('c', 4, { delivery: 'delivered' })]
const url = query => new URL(`http://fixture/api/bots/bot-a/messages${query}`)
const refused = { code: 'CONVERSATION_REQUEST_INVALID', status: 400 }
// The child as the dispatcher answers it: the request contract first, then the rows from the index.
const child = calls => (method, params) => {
  calls.push(params)
  validateConversationRequest(method, params, context)
  const index = new TimelineIndex(base)
  return task([params.query.ids ? { items: rowsByIds(index, params.query.ids).map(item => ({ source: 0, item })), by_ids: true } : conversationHistoryPage(index, params)])
}
const views = (request, legacy = false) => createMessageViews({ rooms: { messageView: async () => new TimelineIndex(base) }, secretRequests: null, ownerQuestions: null,
  store: legacy ? { timelineView: async () => new TimelineIndex(base) } : createConversationFacade({ context: () => ({}), getController: () => ({ request }) }).store })

test('rows by id come oldest first, once each, without unknown ids and machine rows', () => {
  const index = new TimelineIndex(base)
  assert.deepEqual(rowsByIds(index, ['c', 'missing', 'a', 'tool', 'c']).map(item => item.id), ['a', 'c'])
  assert.deepEqual(rowsByIds(index, ['missing']), [])
})

test('the child request takes 1 to 50 ids with no cursor key and no card sources', () => {
  const page = { kind: 'rooms', id: 'room-a', query: { ids: ['a'] }, cards: [] }
  assert.equal(validateConversationRequest('history.page', page, context), true)
  assert.equal(validateConversationRequest('history.page', { ...page, kind: 'bots', id: 'bot-a', query: { ids: Array.from({ length: PAGE_IDS_MAX }, (_, n) => `row-${n}`), seat: 'main' } }, context), true)
  for (const value of [
    { ...page, query: { ids: [] } }, { ...page, query: { ids: Array.from({ length: PAGE_IDS_MAX + 1 }, (_, n) => `row-${n}`) } },
    { ...page, query: { ids: [''] } }, { ...page, query: { ids: ['x'.repeat(201)] } }, { ...page, query: { ids: [1] } },
    { ...page, query: { ids: ['a'], limit: '10' } }, { ...page, query: { ids: ['a'], before: null } }, { ...page, query: { ids: ['a'], seat: 'main' } },
    { ...page, cards: [[]] }, { ...page, id: 'a'.repeat(65) },
  ]) assert.throws(() => validateConversationRequest('history.page', value, context), refused)
})

test('the decoded ids answer holds history rows and its marker only', () => {
  const answer = { items: [{ source: 0, item: { id: 'a' } }], by_ids: true }
  assert.equal(validateConversationPageRows([answer], [], true), answer)
  for (const value of [{ ...answer, has_more: false }, { items: answer.items }, { ...answer, by_ids: false }, { ...answer, items: [{ source: 1, index: 0 }] },
    { items: [], has_more: false }]) assert.throws(() => validateConversationPageRows([value], [], true), { code: 'CONVERSATION_RESULT_INVALID' })
  assert.throws(() => validateConversationPageRows([answer], [[]]), { code: 'CONVERSATION_RESULT_INVALID' })
})

test('GET messages?ids= answers the found rows in the page item shape with one child call', async () => {
  for (const legacy of [false, true]) {
    const calls = [], v = views(child(calls), legacy)
    const page = await v.messagePage('bots', 'bot-a', url('?limit=1000'))
    const answer = await v.messagePage('bots', 'bot-a', url('?ids=c&ids=gone&ids=b&ids=tool&ids=a&seat=main'))
    assert.deepEqual(answer, { items: ['a', 'b', 'c'].map(id => page.items.find(item => item.id === id)), by_ids: true }, String(legacy))
    assert.equal(answer.items[1].image_url, '/api/message-images/bot-a/b.png')
    assert.deepEqual(await v.messagePage('rooms', 'room-a', url('?ids=gone')), { items: [], by_ids: true })
    if (!legacy) assert.deepEqual(calls.slice(1), [{ kind: 'bots', id: 'bot-a', query: { ids: ['c', 'gone', 'b', 'tool', 'a'], seat: 'main' }, cards: [] },
      { kind: 'rooms', id: 'room-a', query: { ids: ['gone'] }, cards: [] }])
  }
})

test('more than 50 ids, an empty id and ids beside a cursor are refused with 400 before any child call', async () => {
  const calls = [], v = views(child(calls))
  for (const query of [`?${Array.from({ length: PAGE_IDS_MAX + 1 }, (_, n) => `ids=row-${n}`).join('&')}`, '?ids=', '?ids=a&ids=', `?ids=${'x'.repeat(201)}`,
    '?ids=a&limit=10', '?ids=a&before=b', '?ids=a&after=b', '?ids=a&before_at=x', '?ids=a&after_at=x'])
    await assert.rejects(v.messagePage('bots', 'bot-a', url(query)), refused, query)
  assert.equal(calls.length, 0)
  assert.equal((await v.messagePage('bots', 'bot-a', url(`?${Array.from({ length: PAGE_IDS_MAX }, (_, n) => `ids=row-${n}`).join('&')}`))).by_ids, true)
})

test('a conversation child from before this read refuses ids: the Body answers the newest page without the marker', async () => {
  const calls = [], answer = child(calls)
  const old = (method, params) => {
    if (params.query.ids) { calls.push(params); const failed = Promise.reject(Object.assign(new Error('CONVERSATION_REQUEST_INVALID'), { code: 'CONVERSATION_REQUEST_INVALID', status: 400 })); failed.completion = Promise.resolve(); return failed }
    return answer(method, params)
  }
  const v = views(old)
  assert.deepEqual(await v.messagePage('bots', 'bot-a', url('?ids=a&seat=main')), await v.messagePage('bots', 'bot-a', url('?seat=main')))
  assert.equal(Object.hasOwn(await v.messagePage('bots', 'bot-a', url('?ids=a')), 'by_ids'), false)
  // Any other failure of the read stays a failure.
  const broken = views(() => { const failed = Promise.reject(new Error('ROOM_NOT_FOUND: room-a')); failed.completion = Promise.resolve(); return failed })
  await assert.rejects(broken.messagePage('rooms', 'room-a', url('?ids=a')), /ROOM_NOT_FOUND/)
})

test('the room route answers 200 with the marker, and 400 CONVERSATION_REQUEST_INVALID for a refused ids read', async () => {
  let status, body
  const response = { writeHead(code) { status = code }, end(text) { body = JSON.parse(text) }, setHeader() {} }
  const api = createRoomApi({ rooms: { async refresh() {}, has: () => true }, messagePage: views(child([])).messagePage })
  const get = async query => {
    const request = { method: 'GET', url: `/api/rooms/room-a/messages${query}`, headers: {} }
    try { await api(request, response, new URL(`http://x${request.url}`)) } catch (error) { await respondHttpError(request, response, error) }
    return [status, body]
  }
  assert.deepEqual(await get('?ids=c&ids=a'), [200, { items: [base[0], base[3]], by_ids: true }])
  const [code, refusal] = await get('?ids=a&limit=10')
  assert.deepEqual([code, refusal.error], [400, 'CONVERSATION_REQUEST_INVALID'])
})
