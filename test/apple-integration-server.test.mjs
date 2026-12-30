import assert from 'node:assert/strict'
import test from 'node:test'
import { startAppleIntegrationServer } from './helpers/apple-integration-server.mjs'

async function fixture(t) {
  const server = await startAppleIntegrationServer()
  t.after(() => server.close())
  const get = async path => {
    const response = await fetch(server.url + path)
    assert.equal(response.status, 200, `${path}: ${await response.clone().text()}`)
    return response.json()
  }
  async function connect() {
    const abort = new AbortController()
    t.after(() => abort.abort())
    const response = await fetch(server.url + '/api/events', { signal: abort.signal })
    assert.equal(response.status, 200)
    const reader = response.body.getReader(), decoder = new TextDecoder()
    let buffer = ''
    const next = async () => {
      const timeout = setTimeout(() => abort.abort(new Error('FIXTURE_SSE_TIMEOUT')), 2000)
      try {
        while (!buffer.includes('\n\n')) {
          const result = await reader.read()
          if (result.done) return null
          buffer += decoder.decode(result.value, { stream: true })
        }
        const end = buffer.indexOf('\n\n'), raw = buffer.slice(0, end)
        buffer = buffer.slice(end + 2)
        return { event: raw.match(/^event: (.*)/mu)?.[1], text: raw.match(/^data: (.*)/mu)?.[1] }
      } finally { clearTimeout(timeout) }
    }
    assert.deepEqual(await next(), { event: 'ready', text: '{}' })
    const message = async () => JSON.parse((await next()).text)
    // Changes within one 50ms window share a frame and one step can emit several, so wait for the wanted topic.
    const until = async topic => {
      for (;;) {
        const change = await message()
        if (!change.topics.includes(topic)) continue
        assert.equal(change.all, false)
        return change
      }
    }
    return { abort, next, message, until }
  }
  return { ...server, get, connect }
}

test('Apple結合入口は実APIと実監視でBot/peer/過去status/roomを返し、要求と配信を記録する', { timeout: 15000 }, async t => {
  const f = await fixture(t), sse = await f.connect()
  assert.deepEqual((await f.get('/api/bots?avatar=omit')).bots.map(x => x.id), ['bot-one', 'bot-two', 'bot-three'])
  assert.deepEqual((await f.get('/api/rooms?avatar=omit')).rooms.map(x => x.id), ['ideas', 'planning'])
  const added = await f.get('/test/bot?bot=bot-two')
  let change = await sse.message()
  assert.equal(change.all, false); assert.deepEqual(change.botIds, ['bot-two']); assert.deepEqual(change.topics, ['timeline'])
  assert.equal((await f.get('/api/bots/bot-two/messages')).items.at(-1).message, added.text)
  assert.ok(!(await f.get('/api/bots/bot-one/messages')).items.some(x => x.id === added.id))
  const peer = await f.get('/test/peer')
  change = await sse.message()
  assert.deepEqual(new Set(change.botIds), new Set(['bot-one', 'bot-two'])); assert.equal(change.all, false)
  for (const id of ['bot-one', 'bot-two']) assert.ok((await f.get(`/api/bots/${id}/messages`)).items.some(x => x.id === peer.id))
  await f.get('/test/status')
  change = await sse.message(); assert.deepEqual(change.botIds, ['bot-one'])
  assert.equal((await f.get('/api/bots/bot-one/messages')).items.find(x => x.id === 'baseline-bot-one-1').delivery, 'failed')
  const room = await f.get('/test/room')
  change = await sse.message(); assert.equal(change.all, false); assert.deepEqual(change.roomIds, ['planning'])
  assert.equal((await f.get('/api/rooms/planning/messages')).items.at(-1).message, room.text)
  const proof = await f.get('/test/proof')
  assert.match(proof.sourceRevision, /^[a-f0-9]{40}$/u)
  assert.ok(proof.requests.some(x => x.path === '/api/bots/bot-one/messages' && x.status === 200))
  assert.ok(proof.events.some(x => x.event === 'messages' && x.origin === 'product-server' && x.data.roomIds.includes('planning')))
  assert.ok(proof.cli.every(x => x.name === 'pty_list' || x.name === 'pty_read'))
  sse.abort.abort()
})

test('Apple結合入口のqueue/カード/予定/ownerは実GETと対応する通知を照合できる', { timeout: 15000 }, async t => {
  const f = await fixture(t), sse = await f.connect()
  for (const active of ['1', '0']) {
    await f.get(`/test/queue?bot=bot-one&room=planning&active=${active}`)
    const change = await sse.message()
    // 同じ窓の履歴通知も合流する。queueと必要な宛先が消えていないことを確認する。
    assert.equal(change.all, false)
    assert.ok(change.topics.includes('queue'))
    assert.ok(change.botIds.includes('bot-one')); assert.ok(change.roomIds.includes('planning'))
    const proof = await f.get('/test/proof')
    assert.ok(proof.changes.some(x => x.source === 'transport-queue' && x.change.topics.includes('queue') && x.change.botIds.includes('bot-one') && x.change.roomIds.includes('planning')))
    assert.equal((await f.get('/api/rooms/planning/queue')).items.length, active === '1' ? 1 : 0)
  }
  const request = await f.get('/test/request?bot=bot-one&room=planning')
  let change = await sse.until('requests'); assert.ok(change.roomIds.includes('planning'))
  assert.ok((await f.get('/api/rooms/planning/messages')).items.some(x => x.id === request.id && x.secret_request.status === 'pending'))
  await f.get('/test/request-cancel'); await sse.until('requests')
  assert.ok((await f.get('/api/rooms/planning/messages')).items.some(x => x.id === request.id && x.secret_request.status === 'cancelled'))
  const question = await f.get('/test/question')
  change = await sse.until('questions'); assert.ok(change.botIds.includes('bot-three'))
  await f.get('/test/answer'); await sse.until('questions')
  assert.ok((await f.get('/api/bots/bot-three/messages')).items.some(x => x.id === question.id && x.owner_question.status === 'answered'))
  for (const kind of ['bot', 'room']) {
    const item = await f.get(`/test/${kind}-schedule`)
    await sse.until('schedules')
    const path = kind === 'bot' ? '/api/bots/bot-one/schedules' : '/api/rooms/planning/schedules'
    assert.equal(item.enabled, true)
    assert.equal(item.nextRunAt, '2099-01-01T00:00:00.000Z')
    assert.equal(item.name, `結合試験予定 ${kind === 'bot' ? 'bot-one' : 'planning'}`)
    const listed = (await f.get(path)).schedules
    // Room-only schedules are retired (members/schedules.md, #3266): the room HTTP stays as an inert compatibility route and lists nothing.
    if (kind === 'room') assert.deepEqual(listed, [])
    else assert.ok(listed.some(x => x.id === item.id && x.enabled && x.nextRunAt === item.nextRunAt))
    assert.equal((await fetch(f.url + `${path}/${item.id}/run`, { method: 'POST' })).status, 405)
  }
  await f.get('/test/owner?text=人工利用者'); await sse.until('owner')
  assert.equal((await f.get('/api/owner')).owner.name, '人工利用者')
  assert.ok((await f.get('/test/proof')).cli.every(x => ['pty_list', 'pty_read'].includes(x.name)))
  sse.abort.abort()
})

test('旧/不正/未知通知の注入は製品通知と区別し、再接続ready・初期化・誤送信を記録する', { timeout: 15000 }, async t => {
  const f = await fixture(t), first = await f.connect()
  await f.get('/test/legacy'); assert.deepEqual(Object.keys(await first.message()), ['at'])
  await f.get('/test/invalid-scope')
  const invalidScope = await first.message()
  assert.equal(invalidScope.all, false); assert.deepEqual(invalidScope.topics, ['timeline'])
  assert.equal(Object.hasOwn(invalidScope, 'botIds'), false); assert.equal(Object.hasOwn(invalidScope, 'roomIds'), false)
  await f.get('/test/unknown-topic'); assert.deepEqual((await first.message()).topics, ['future-topic'])
  await f.get('/test/unknown'); assert.equal((await first.message()).all, true)
  // Appleでは破損JSONで停止・表示する。この入口のraw確認も最後に行う。
  await f.get('/test/invalid'); assert.equal((await first.next()).text, '{broken')
  let proof = await f.get('/test/proof')
  assert.equal(proof.events.filter(x => x.origin === 'test-injection').length, 4)
  assert.ok(proof.events.some(x => x.origin === 'test-injection' && x.data?.all === false && x.data.topics?.includes('timeline') && !Object.hasOwn(x.data, 'botIds') && !Object.hasOwn(x.data, 'roomIds')))
  await f.get('/test/reconnect'); assert.equal(await first.next(), null)
  const second = await f.connect()
  proof = await f.get('/test/proof'); assert.equal(proof.events.filter(x => x.event === 'ready').length, 2)
  const bad = await fetch(f.url + '/api/bots/bot-one/messages', { method: 'POST', body: '{"message":"should not send"}' })
  assert.equal(bad.status, 405)
  assert.ok((await f.get('/test/proof')).requests.some(x => x.method === 'POST' && x.status === 405))
  await f.get('/test/clear-proof'); proof = await f.get('/test/proof'); assert.equal(proof.events.length, 0); assert.equal(proof.subscribers, 1)
  await f.get('/test/reset'); assert.equal(await second.next(), null)
  const third = await f.connect()
  assert.equal((await f.get('/api/bots/bot-one/messages')).items.length, 2)
  assert.equal((await f.get('/test/proof')).events.length, 1)
  third.abort.abort()
})

test('Apple結合入口はアプリのPOST回答だけを実OwnerQuestionsへ通し、試験用の返事を同じ会話へ残す', { timeout: 15000 }, async t => {
  const f = await fixture(t)
  const question = await f.get('/test/question?bot=bot-three')
  const post = await fetch(f.url + '/api/owner-questions/' + question.id + '/answer', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ choice: 'はい' }) })
  assert.equal(post.status, 200)
  assert.equal((await post.json()).question.status, 'answered')
  const items = (await f.get('/api/bots/bot-three/messages')).items
  assert.ok(items.some(x => x.message?.includes('[fixture reply]') && x.message.includes(question.id)))
  // 他の書込みは従来どおり405。
  assert.equal((await fetch(f.url + '/api/bots/bot-three/messages', { method: 'POST', body: '{}' })).status, 405)
})
