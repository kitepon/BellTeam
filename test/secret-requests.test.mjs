import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { SecretRequests, secretCompletionMessage } from '../src/secret-requests.mjs'
import { OwnerQuestions, ownerAnswerMessage } from '../src/owner-questions.mjs'
import { createUsageApi } from '../src/usage/http-api.mjs'
import { Readable } from 'node:stream'
import { Diagnostics } from '../src/diagnostics.mjs'
import { createBellTeamServer } from '../src/http-server.mjs'
import { callBellTeamTool } from '../src/mcp-tools.mjs'
import { usageProjectionRecordValid } from '../src/usage/projection.mjs'

async function fixture(t, notify) {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-secrets-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const bots = new Map([['bot-a', { id: 'bot-a', name: 'テストBot' }], ['bot-b', { id: 'bot-b' }]])
  bots.refresh = async () => {}
  const rooms = new Map([['room-a', { id: 'room-a', memberIds: ['bot-a'] }]])
  rooms.refresh = async () => {}
  rooms.messages = async () => []
  const delivered = []
  const service = new SecretRequests({ root, bots, rooms, notify: notify ?? (item => { delivered.push(secretCompletionMessage(item)) }) })
  await service.initialize()
  return { root, bots, rooms, service, delivered }
}
const input = { botId: 'bot-a', toolId: 'example', label: '接続トークン', message: '接続のために入力してください。' }

test('秘密の値は保護されたファイルだけに保存され、状態・会話・通知・イベントには含まれない', async t => {
  const { service, root, delivered, bots, rooms } = await fixture(t)
  const events = []
  service.watch((...args) => events.push(args))
  const request = await service.create(input)
  const value = '  dummy-secret-\n日本語のパスワード  '
  const result = await service.submit(request.id, value)
  assert.equal(result.status, 'submitted')
  assert.equal(result.path, join(root, 'state/secret-values/example/secrets', request.id))
  assert.equal(result.notification, 'sent')
  assert.equal(await readFile(result.path, 'utf8'), value)
  assert.equal((await stat(result.path)).mode & 0o777, 0o600)
  const visible = JSON.stringify([request, result, delivered, events, service.timeline({ botId: 'bot-a' })])
  assert.ok(!visible.includes('dummy-secret'))
  assert.ok(delivered[0].includes(result.path))
  for (const name of await readdir(join(root, 'state/secret-requests'))) {
    assert.ok(!(await readFile(join(root, 'state/secret-requests', name), 'utf8')).includes('dummy-secret'))
  }
  const restored = new SecretRequests({ root, bots, rooms, notify: () => {} })
  await restored.initialize()
  assert.deepEqual(restored.get(request.id), result)
  await assert.rejects(restored.submit(request.id, 'overwrite'), /SECRET_REQUEST_CLOSED/u)
  assert.equal(await readFile(result.path, 'utf8'), value)
})

test('取消・二重送信・ルームの対象・不正な入力を扱う', async t => {
  const { service, delivered } = await fixture(t)
  await assert.rejects(service.create({ ...input, toolId: '../../escape' }), /SECRET_REQUEST_INVALID/u)
  await assert.rejects(service.create({ ...input, roomId: 'room-a', botId: 'bot-b' }), /SECRET_ROOM_INVALID/u)
  const request = await service.create({ ...input, roomId: 'room-a' })
  assert.equal(service.timeline({ botId: 'bot-a' }).length, 0)
  assert.equal(service.timeline({ roomId: 'room-a' }).length, 1)
  const result = await service.cancel(request.id)
  assert.equal(result.status, 'cancelled')
  assert.equal(result.path, undefined)
  assert.match(delivered[0], /room-a/u)
  const second = await service.create(input)
  await assert.rejects(service.submit(second.id, 'a'.repeat(16385)), /SECRET_VALUE_INVALID/u)
  const outcomes = await Promise.allSettled([service.submit(second.id, 'first'), service.submit(second.id, 'second')])
  assert.equal(outcomes.filter(item => item.status === 'fulfilled').length, 1)
  assert.match(outcomes.find(item => item.status === 'rejected').reason.message, /SECRET_REQUEST_CLOSED/u)
})

test('通知失敗を登録済みの状態とともに明示する', async t => {
  const { service } = await fixture(t, () => { throw new Error('通知不能') })
  const request = await service.create(input)
  const result = await service.submit(request.id, 'dummy')
  assert.equal(result.status, 'submitted')
  assert.equal(result.notification, 'failed')
})

test('依頼したBotは未入力の自分の依頼を取り下げられ、本人への通知は起こさない', async t => {
  const { service, delivered, bots, rooms, root } = await fixture(t)
  const events = []
  service.watch(() => events.push('change'))
  const request = await service.create(input)
  // ほかのBotの依頼は取り下げられない。依頼は未入力のまま残る。
  await assert.rejects(service.withdraw(request.id, 'bot-b'), /SECRET_REQUEST_NOT_FOUND/u)
  await assert.rejects(service.withdraw(request.id, undefined), /SECRET_REQUEST_NOT_FOUND/u)
  assert.equal(service.get(request.id).status, 'pending')
  const before = events.length
  const result = await service.withdraw(request.id, 'bot-a')
  assert.equal(result.status, 'cancelled')
  assert.equal(result.withdrawn, true)
  assert.equal(result.notification, 'not_needed')
  assert.equal(result.path, undefined)
  assert.deepEqual(delivered, [])
  assert.ok(events.length > before)
  // 画面のカードは、オーナーの取消と同じ「取消」になる。秘密のファイルは作らない。
  assert.equal(service.timeline({ botId: 'bot-a' })[0].secret_request.status, 'cancelled')
  await assert.rejects(readdir(join(root, 'state/secret-values/example/secrets')), /ENOENT/u)
  // 取り下げた後と、入力済みの依頼は、取り下げも入力もできない。
  await assert.rejects(service.withdraw(request.id, 'bot-a'), /SECRET_REQUEST_CLOSED/u)
  await assert.rejects(service.submit(request.id, 'late'), /SECRET_REQUEST_CLOSED/u)
  // 入力済みの依頼は、取り下げると保存値が消え、以後は使えない。ほかの依頼は残る。
  const submitted = await service.create(input)
  const other = await service.create(input)
  const { path } = await service.submit(submitted.id, 'dummy-secret')
  await service.submit(other.id, 'other-secret')
  const deliveredBefore = delivered.length
  await assert.rejects(service.withdraw(submitted.id, 'bot-b'), /SECRET_REQUEST_NOT_FOUND/u)
  const erased = await service.withdraw(submitted.id, 'bot-a')
  assert.equal(erased.status, 'cancelled'); assert.equal(erased.withdrawn, true); assert.equal(erased.path, undefined)
  await assert.rejects(stat(path), /ENOENT/u)
  await assert.rejects(service.resolveValue(submitted.id), /SECRET_REQUEST_CLOSED/u)
  await assert.rejects(service.withdraw(submitted.id, 'bot-a'), /SECRET_REQUEST_CLOSED/u)
  assert.equal(await service.resolveValue(other.id), 'other-secret')
  assert.equal(delivered.length, deliveredBefore)
  const restored = new SecretRequests({ root, bots, rooms, notify: () => {} })
  await restored.initialize()
  assert.equal(restored.get(request.id).status, 'cancelled')
  assert.equal(restored.get(submitted.id).status, 'cancelled')
})

test('MCPの取り下げは呼び出しBotの番号を付けて渡し、内側のHTTPは取り下げだけを受ける', async t => {
  const { root, bots, rooms, service } = await fixture(t)
  const calls = []
  const result = await callBellTeamTool({ name: 'cancel_secret_request', arguments: { requestId: 'r-1' }, from: 'bot-a', registry: bots,
    cancelSecretRequest: async (id, botId) => { calls.push([id, botId]); return { request: { id, status: 'cancelled' } } } })
  assert.deepEqual(calls, [['r-1', 'bot-a']])
  assert.equal(result.request.status, 'cancelled')
  await assert.rejects(callBellTeamTool({ name: 'cancel_secret_request', arguments: { requestId: 'r-1', value: 'secret' }, from: 'bot-a', registry: bots }), /ARGUMENT/u)

  const options = { bots, rooms, secretRequests: service, store: { timeline: async () => [], watch: async () => () => {} }, transport: {},
    authorize: req => req.headers.authorization === 'Bearer test' }
  const publicServer = createBellTeamServer(options)
  const internalServer = createBellTeamServer({ ...options, internal: true })
  for (const server of [publicServer, internalServer]) {
    server.listen(0, '127.0.0.1'); await once(server, 'listening')
    t.after(() => { server.closeAllConnections(); server.close() })
  }
  const base = `http://127.0.0.1:${publicServer.address().port}`
  const internal = `http://127.0.0.1:${internalServer.address().port}`
  const headers = { authorization: 'Bearer test', 'content-type': 'application/json', 'x-forwarded-proto': 'https' }
  const request = await service.create(input)
  const cancel = (origin, body) => fetch(`${origin}/api/secret-requests/${request.id}/cancel`, { method: 'POST', headers, body: JSON.stringify(body) })
  // ほかのBotの番号と、番号なしは断る。値の登録は内側からは受けないまま。
  assert.equal((await cancel(internal, { botId: 'bot-b' })).status, 404)
  assert.equal((await cancel(internal, {})).status, 404)
  assert.equal((await fetch(`${internal}/api/secret-requests/${request.id}/submit`, { method: 'POST', headers, body: JSON.stringify({ value: 'x', botId: 'bot-a' }) })).status, 405)
  assert.equal(service.get(request.id).status, 'pending')
  const withdrawn = await cancel(internal, { botId: 'bot-a' })
  assert.equal(withdrawn.status, 200)
  assert.equal((await withdrawn.json()).request.status, 'cancelled')
  assert.equal((await cancel(internal, { botId: 'bot-a' })).status, 409)
  // オーナーの画面からの取消は今までどおり（依頼したBotへ通知する）。
  const other = await service.create(input)
  const owner = await fetch(`${base}/api/secret-requests/${other.id}/cancel`, { method: 'POST', headers, body: '{}' })
  assert.equal(owner.status, 200)
  const cancelled = (await owner.json()).request
  assert.equal(cancelled.status, 'cancelled')
  assert.equal(cancelled.withdrawn, undefined)
  assert.equal(cancelled.notification, 'sent')
})

test('MCPは呼び出しBotの入力依頼と状態取得だけを提供し、値を受け取らない', async t => {
  const { bots, service } = await fixture(t)
  const args = { ...input }; delete args.botId
  const result = await callBellTeamTool({ name: 'request_secret', arguments: args, from: 'bot-a', registry: bots,
    requestSecret: async value => ({ request: await service.create(value) }) })
  assert.equal(result.request.botId, 'bot-a')
  await assert.rejects(callBellTeamTool({ name: 'request_secret', arguments: { ...args, value: 'secret' }, from: 'bot-a', registry: bots }), /ARGUMENT/u)
  await assert.rejects(callBellTeamTool({ name: 'get_secret_request', arguments: { requestId: result.request.id }, from: 'bot-b', registry: bots,
    getSecretRequest: async id => ({ request: service.get(id) }) }), /SECRET_REQUEST_NOT_FOUND/u)
})

test('HTTP認証・HTTPS・専用入力経路・SSE・一覧・診断に秘密が漏れない', async t => {
  const { root, bots, rooms, service, delivered } = await fixture(t)
  const reports = []
  const diagnostics = new Diagnostics(join(root, 'diagnostics.json'))
  await diagnostics.initialize()
  const options = { bots, rooms, secretRequests: service, store: { timeline: async () => [], watch: async () => () => {} }, transport: {},
    diagnostics: { record: async report => { reports.push(report); return diagnostics.record(report) } }, authorize: req => req.headers.authorization === 'Bearer test' }
  const publicServer = createBellTeamServer(options)
  const internalServer = createBellTeamServer({ ...options, internal: true })
  for (const server of [publicServer, internalServer]) {
    server.listen(0, '127.0.0.1'); await once(server, 'listening')
    t.after(() => { server.closeAllConnections(); server.close() })
  }
  await publicServer.startMessageWatch()
  const base = `http://127.0.0.1:${publicServer.address().port}`
  const internal = `http://127.0.0.1:${internalServer.address().port}`
  const headers = { authorization: 'Bearer test', 'content-type': 'application/json', 'x-forwarded-proto': 'https' }
  const controller = new AbortController()
  t.after(() => controller.abort())
  const stream = await fetch(`${base}/api/events`, { headers, signal: controller.signal })
  const reader = stream.body.getReader()
  const ready = await reader.read()
  assert.match(new TextDecoder().decode(ready.value), /ready/u)
  const created = await fetch(`${internal}/api/secret-requests`, { method: 'POST', headers, body: JSON.stringify(input) })
  assert.equal(created.status, 201)
  const { request } = await created.json()
  const path = `/api/secret-requests/${request.id}/submit`
  const value = 'dummy-HTTP-secret'
  const body = JSON.stringify({ value })
  assert.equal((await fetch(`${base}${path}`, { method: 'POST', body })).status, 401)
  assert.equal((await fetch(`${base}${path}`, { method: 'POST', headers: { ...headers, 'x-forwarded-proto': 'http' }, body })).status, 426)
  assert.equal((await fetch(`${base}${path}`, { method: 'POST', headers: { ...headers, 'sec-fetch-site': 'cross-site' }, body })).status, 403)
  assert.equal((await fetch(`${internal}${path}`, { method: 'POST', headers, body })).status, 405)
  const registered = await fetch(`${base}${path}`, { method: 'POST', headers, body })
  assert.equal(registered.status, 200)
  assert.ok(!(await registered.text()).includes(value))
  const timeline = await (await fetch(`${base}/api/bots/bot-a/messages`, { headers })).json()
  assert.equal(timeline.items[0].secret_request.status, 'submitted')
  assert.ok(!JSON.stringify(timeline).includes(value))
  const event = new TextDecoder().decode((await reader.read()).value)
  assert.match(event, /messages/u)
  assert.ok(!event.includes(value))
  controller.abort()
  assert.ok(!JSON.stringify([reports, delivered]).includes(value))
  const pending = await service.create(input)
  const submit = service.submit.bind(service)
  service.submit = async () => { throw new Error(value) }
  const failed = await fetch(`${base}/api/secret-requests/${pending.id}/submit`, { method: 'POST', headers, body })
  assert.equal(failed.status, 500)
  assert.ok(!(await failed.text()).includes(value))
  assert.equal(reports[0].code, 'SERVER_SECRET_FAILED')
  assert.ok(!JSON.stringify(reports).includes(value))
  assert.ok(!(await readFile(join(root, 'diagnostics.json'), 'utf8')).includes(value))
  service.submit = submit
})

// SEC014では共有ツールの親は本体の書込み対象ではない。
test('共有ツールの親が利用不能でも秘密入力を保存し、旧保存先は保持する', async t => {
  const { service, root, bots, rooms } = await fixture(t)
  const legacyPath = join(root, 'shared/tools')
  const { writeFile, mkdir } = await import('node:fs/promises')
  await mkdir(join(root, 'shared'))
  await writeFile(legacyPath, 'legacy-sentinel')
  const request = await service.create(input)
  const result = await service.submit(request.id, 'dummy-private')
  assert.equal(await readFile(legacyPath, 'utf8'), 'legacy-sentinel')
  assert.equal(await readFile(result.path, 'utf8'), 'dummy-private')
  assert.equal((await stat(join(root, 'state/secret-values/example/secrets'))).mode & 0o777, 0o700)
  const old = { ...result, path: '/legacy/unchanged', id: 'old-submitted' }
  await service.save(old)
  const restored = new SecretRequests({ root, bots, rooms, notify: () => {} })
  await restored.initialize()
  assert.equal(restored.get(old.id).path, old.path)
})

test('改名前の配送済み状態queuedで保存された依頼を、sentとして読み込む', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-secrets-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const directory = join(root, 'state/secret-requests')
  await mkdir(directory, { recursive: true })
  const stored = { id: 'legacy', botId: 'bot-a', roomId: null, toolId: 'example', label: '接続トークン', message: '入力してください。',
    at: '2026-09-27T00:22:34.650Z', status: 'submitted', path: join(root, 'state/secret-values/example/secrets/legacy'), notification: 'queued' }
  await writeFile(join(directory, 'legacy.json'), JSON.stringify(stored))
  const bots = new Map([['bot-a', { id: 'bot-a' }]]), rooms = new Map()
  const service = new SecretRequests({ root, bots, rooms, notify: () => {} })
  await service.initialize()
  const item = service.items.get('legacy')
  assert.equal(item.notification, 'sent')
  assert.ok(usageProjectionRecordValid({ type: 'secret', value: item, revision: 0 }))
})

test('oneTime request keeps the value in memory only, offers no 1Password, and resolves exactly once', async t => {
  const { service, root, delivered } = await fixture(t)
  await assert.rejects(service.create({ ...input, oneTime: 'yes' }), /SECRET_REQUEST_INVALID/u)
  const request = await service.create({ ...input, oneTime: true })
  assert.equal(request.oneTime, true)
  assert.deepEqual(request.inputOptions, { preferred: 'stored', onePasswordAvailable: false })
  assert.ok(usageProjectionRecordValid({ type: 'secret', value: request, revision: 0 }))
  assert.equal((await service.create(input)).oneTime, undefined)
  await assert.rejects(service.submit(request.id, { source: 'onepassword', reference: 'op://v/i/f' }), /SECRET_VALUE_INVALID/u)
  const result = await service.submit(request.id, 'one-time-code')
  assert.equal(result.status, 'submitted')
  assert.equal(result.path, undefined)
  await assert.rejects(readdir(join(root, 'state/secret-values')), { code: 'ENOENT' })
  assert.ok(!delivered.join('').includes('one-time-code'))
  const [first, second] = await Promise.allSettled([service.resolveValue(request.id), service.resolveValue(request.id)])
  assert.equal(first.value, 'one-time-code')
  assert.match(second.reason.message, /SECRET_REQUEST_CLOSED/u)
})

test('the Owner app language travels from the answer header to the message the Bot gets; ja and no header stay Japanese', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-secret-locale-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const sent = []
  const members = new Map([['bot-a', { id: 'bot-a' }]])
  const secrets = new SecretRequests({ root, bots: members, rooms: new Map(), notify: async item => sent.push(secretCompletionMessage(item)) })
  const questions = new OwnerQuestions({ root, bots: members, notify: async item => sent.push(ownerAnswerMessage(item)) })
  await secrets.initialize(); await questions.initialize()
  t.after(() => secrets.close())
  const api = createUsageApi({ secretRequests: secrets, ownerQuestions: questions, authMode: () => 'local' })
  const post = async (path, language, body) => {
    const request = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { method: 'POST', socket: {},
      headers: { 'content-type': 'application/json', ...(language ? { 'accept-language': language } : {}) } })
    await api(request, { writeHead() {}, setHeader() {}, end() {} }, new URL(path, 'http://localhost'))
  }
  for (const language of ['en-US', undefined]) {
    const secret = await secrets.create({ botId: 'bot-a', toolId: 'github', label: 'token', message: 'm' })
    await post(`/api/secret-requests/${secret.id}/cancel`, language, {})
    const question = await questions.create({ botId: 'bot-a', question: 'q', options: ['a', 'b'] })
    await post(`/api/owner-questions/${question.id}/answer`, language, { choice: 'a', locale: 'fr' })
  }
  assert.match(sent[0], /^About the secret input "token" \(.+\) that you requested: The input was cancelled\.$/u)
  assert.equal(sent[1], 'This is the answer to your choice question "q".\n\na')
  assert.match(sent[2], /^あなたが依頼した「token」の秘密情報入力（.+）について、入力は取り消されました。$/u)
  assert.equal(sent[3], 'あなたが選択肢で尋ねた「q」への回答です。\n\na')
})

const failNextSave = service => {
  const save = service.save
  service.save = async () => { service.save = save; throw new Error('ENOSPC') }
}

test('保存に失敗した入力は、もう一度入力でき、取消と取り下げで値を残さない', async t => {
  const { service, root } = await fixture(t)
  const values = () => readdir(join(root, 'state/secret-values/example/secrets'))
  const leftover = async () => {
    const request = await service.create(input)
    failNextSave(service)
    await assert.rejects(service.submit(request.id, 'first'), /ENOSPC/u)
    assert.equal(service.get(request.id).status, 'pending')
    assert.ok((await values()).includes(request.id))
    return request.id
  }
  const retried = await leftover()
  assert.equal(await readFile((await service.submit(retried, 'second')).path, 'utf8'), 'second')
  const cancelled = await leftover()
  await service.cancel(cancelled)
  const withdrawn = await leftover()
  await service.withdraw(withdrawn, input.botId)
  assert.deepEqual(await values(), [retried])
})

test('端末の鍵の保存に失敗した値は、依頼を取り消すと残らない', async t => {
  const { service, root } = await fixture(t)
  const scope = { terminalId: 'owner-macbook', purpose: 'terminal.ssh' }
  const { secretRequest } = await service.requestTerminalKey({ ...scope, label: 'key' })
  failNextSave(service)
  await assert.rejects(service.submit(secretRequest.id, 'dummy'), /ENOSPC/u)
  await service.revokeTerminalRequests(scope)
  assert.deepEqual(await readdir(join(root, 'state/secret-values/terminal-key/secrets')), [])
})

test('secret-request: every row of the machine, seen through what the cards answer', async t => {
  const { service } = await fixture(t)
  const closed = run => assert.rejects(run, /SECRET_REQUEST_CLOSED/)
  const a = await service.create(input)
  const both = await Promise.allSettled([service.submit(a.id, 'v'), service.cancel(a.id)]) // saving: a second operation is refused
  assert.deepEqual(both.map(item => item.status), ['fulfilled', 'rejected'])
  assert.deepEqual([service.get(a.id).status, service.get(a.id).notification], ['submitted', 'sent'])
  await closed(service.submit(a.id, 'w'))
  assert.equal((await service.cancel(a.id)).status, 'cancelled') // submitted bot card: erased
  await closed(service.cancel(a.id)); await closed(service.submit(a.id, 'w'))
  const b = await service.create(input)
  assert.deepEqual([(await service.cancel(b.id)).status, service.get(b.id).notification], ['cancelled', 'sent'])
  const c = await service.create(input)
  assert.deepEqual([(await service.withdraw(c.id, 'bot-a')).status, service.get(c.id).notification], ['cancelled', 'not_needed'])
  const d = await service.create(input)
  await assert.rejects(service.finish(d.id, 'SUBMIT', async () => { throw new Error('disk') }), /disk/)
  assert.equal((await service.submit(d.id, 'v')).status, 'submitted') // a failed update leaves pending
  const card = async () => (await service.requestTerminalKey({ terminalId: 'mac', purpose: 'terminal.login', label: 'login' })).secretRequest
  const e = await card(), f = await card() // pending, superseded
  assert.deepEqual([service.get(e.id).status, service.get(e.id).notification], ['cancelled', 'not_needed'])
  await service.submit(f.id, 'pw')
  assert.equal((await service.submit(f.id, 'pw')).status, 'submitted') // bound again
  await card() // submitted, then superseded; cancelled stays cancelled
  assert.equal(service.get(f.id).status, 'submitted'); await closed(service.submit(f.id, 'pw'))
  assert.equal(service.get(e.id).status, 'cancelled')
})
