import { createSyntheticNotificationsProcess } from './helpers/notifications-process.mjs'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, request as httpRequest } from 'node:http'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { createHttpGatewayProcess } from '../src/http-gateway-process.mjs'
import { createApplicationRuntime } from '../src/application-runtime.mjs'
import { BotRegistry } from '../src/bot-registry.mjs'
import { FeatureSettings } from '../src/feature-settings.mjs'
import { OwnerProfile } from '../src/owner-profile.mjs'
import { UserRules } from '../src/user-rules.mjs'

const appRoot = fileURLToPath(new URL('../', import.meta.url))
// A test server only closes once every connection ended; keep-alive and SSE sockets would hold backend.close() forever under load.
const closeServer = server => new Promise(resolve => { server.close(resolve); server.closeAllConnections() })
const streamEnded = async open => { try { const reader = await open(); while (!(await reader.read()).done) {} } catch (error) { assert.ok(error instanceof TypeError) } }

test('公開受付の終了・kill・起動失敗から業務実行を止めず、回答を一回保存して再接続する', { timeout: 10000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-gateway-runtime-'))
  const seedPath = join(root, 'seed.json')
  await writeFile(seedPath, JSON.stringify({ schema: 'bellteam.bots.v1', bots: [
    { id: 'bot-synthetic', name: 'Synthetic', harness: 'codex', session: 'bot-synthetic', project: join(root, 'bots/bot-synthetic') },
  ] }))
  const bots = new BotRegistry({ seedPath, botsRoot: join(root, 'bots') })
  const settings = new FeatureSettings({ root, environment: {} })
  const ownerProfile = new OwnerProfile({ root }), userRules = new UserRules({ root })
  for (const value of [bots, settings, ownerProfile, userRules]) await value.initialize()
  let clientClosed = 0, turns = 0, releaseStalled = () => {}
  const extras = [], answer = Promise.withResolvers()
  const runtime = await createApplicationRuntime({ root, appRoot, home: join(root, 'home'),
    environment: { BELLTEAM_WEB_PORT: '0', BELLTEAM_INTERNAL_PORT: '0' },
    bootstrap: { createNotificationsProcess: createSyntheticNotificationsProcess, bots, settings, ownerProfile, userRules, aiterm: { command: 'synthetic', args: ['/synthetic/native.js', '--execution-interrupt'] }, refreshGlobalInstructions: async () => {} },
    client: { async call() { return { content: [{ type: 'text', text: '(セッション無し)' }] } }, async close() { clientClosed++ } },
  })
  // The after hook never depends on the assertions passing: it ends the extra gateways, frees a stalled owner read and bounds the close.
  t.after(async () => {
    releaseStalled()
    // An early assertion failure leaves the synthetic turn unanswered; runtime.close() waits for it and the live handles then outlast the test file.
    answer.resolve('synthetic final answer')
    const bounded = work => Promise.race([work.catch(() => {}), new Promise(resolve => setTimeout(resolve, 3000).unref())])
    for (const extraGateway of extras) await bounded(extraGateway.close())
    await bounded(runtime.close())
    await rm(root, { recursive: true, force: true })
  })
  runtime.services.transport.turn = (_bot, _message, options) => {
    turns++
    assert.equal(options.queue.target, 'bot-synthetic')
    answer.promise.accepted = Promise.resolve({ delivery: 'running' })
    return answer.promise
  }
  await runtime.start()
  const socket = runtime.server.address()
  assert.equal((await stat(join(socket, '..'))).mode & 0o777, 0o700)
  const base = () => `http://127.0.0.1:${runtime.gateway.address.port}`
  const internal = `http://127.0.0.1:${runtime.internalServer.address().port}`
  // A closed gateway never starts again (GATEWAY_CLOSED, 9459087de): the close, kill and refused-start checks run on a second gateway
  // on the same socket, so the body's own public gateway stays up for the answer read and the drain check at the end.
  const extra = createHttpGatewayProcess({ socketPath: socket, port: 0, appRoot })
  extras.push(extra)
  await extra.start()
  const extraBase = () => `http://127.0.0.1:${extra.address.port}`
  const sse = await fetch(extraBase() + '/api/events')
  const reader = sse.body.getReader()
  assert.match(new TextDecoder().decode((await reader.read()).value), /event: ready/)
  const accepted = await (await fetch(base() + '/api/bots/bot-synthetic/messages', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: 'synthetic question' }),
  })).json()
  // The message is saved and answered 'queued'; the drain starts the turn right after (execution assembly).
  assert.equal(accepted.delivery, 'queued')
  for (let waited = 0; turns === 0 && waited < 5000; waited += 20) await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(turns, 1)
  const watchCount = runtime.services.store.listeners.size
  // Closing the gateway ends the stream either with a connection error or, when the close wins the race, a clean end; both mean the stream was ended.
  const closedStream = streamEnded(async () => reader)
  await extra.close()
  await closedStream
  assert.equal(extra.pid, null)
  assert.equal(clientClosed, 0)
  assert.equal(runtime.services.store.listeners.size, watchCount)
  await assert.rejects(extra.start(), /GATEWAY_CLOSED/)
  assert.deepEqual(await (await fetch(internal + '/healthz')).json(), { status: 'ok' })
  answer.resolve('synthetic final answer')
  // The final answer is saved through the conversation dispatcher: read it back from the history.
  const answerRows = async () => (await (await fetch(base() + '/api/bots/bot-synthetic/messages')).json()).items.filter(row => row.message === 'synthetic final answer')
  for (let waited = 0; !(await answerRows()).length && waited < 5000; waited += 50) await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal((await answerRows()).length, 1)
  assert.equal(turns, 1)
  const killed = createHttpGatewayProcess({ socketPath: socket, port: 0, appRoot })
  extras.push(killed)
  await killed.start()
  process.kill(killed.pid, 'SIGKILL')
  await killed.close().catch(() => {})
  assert.equal(killed.pid, null)
  assert.equal(clientClosed, 0)
  assert.deepEqual(await (await fetch(internal + '/healthz')).json(), { status: 'ok' })
  const blocker = createServer()
  blocker.listen(0, '0.0.0.0'); await once(blocker, 'listening')
  t.after(() => closeServer(blocker))
  const conflict = createHttpGatewayProcess({ socketPath: socket, port: blocker.address().port, appRoot })
  await assert.rejects(conflict.start(), /GATEWAY_START_FAILED/)
  assert.equal(conflict.pid, null)
  assert.equal(clientClosed, 0)
  const finalPid = runtime.gateway.pid
  if (process.platform === 'linux') assert.equal((await readFile(`/proc/${finalPid}/environ`)).includes(Buffer.from('BELLTEAM_ROOT=')), false)
  const stalled = Promise.withResolvers(), release = Promise.withResolvers()
  releaseStalled = () => release.resolve(undefined)
  const owner = await ownerProfile.get()
  ownerProfile.get = () => { stalled.resolve(); return release.promise }
  const unanswered = fetch(base() + '/api/owner')
  await stalled.promise
  const closed = runtime.close()
  assert.equal(runtime.close(), closed)
  // The gateway closes last (#3389): the business side ends the stalled read first, the gateway answers it 502, and the close completes without a drain timeout.
  await closed
  assert.equal((await unanswered).status, 502)
  release.resolve(owner)
  assert.equal(clientClosed, 1)
  assert.equal(runtime.gateway.pid, null)
  await assert.rejects(stat(socket), { code: 'ENOENT' })
})

test('gatewayは認証・Host・日本語bytes・応答headerを保ち、画面は返さず終了のお知らせだけを返す', { timeout: 5000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-gateway-wire-'))
  const socketPath = join(root, 'backend.sock')
  const seen = []
  let mutations = 0
  const backend = createServer(async (request, response) => {
    seen.push({ url: request.url, host: request.headers.host, auth: request.headers.authorization, method: request.method })
    if (request.url === '/healthz') return response.end()
    if (request.url === '/api/session') {
      response.writeHead(503, { 'content-type': 'application/json' })
      return response.end(JSON.stringify({ error: 'SESSION_STORE_UNAVAILABLE' }))
    }
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    if (request.url === '/api/disconnect') { mutations++; return response.destroy() }
    response.writeHead(202, { 'content-type': 'application/octet-stream', 'x-synthetic-result': 'accepted' })
    response.end(Buffer.concat(chunks))
  })
  backend.listen(socketPath); await once(backend, 'listening')
  const gateway = createHttpGatewayProcess({ socketPath, port: 0, appRoot })
  t.after(async () => { await gateway.close(); await closeServer(backend); await rm(root, { recursive: true, force: true }) })
  await gateway.start()
  const base = `http://127.0.0.1:${gateway.address.port}`
  assert.deepEqual(seen.map(({ url }) => url), ['/healthz'])
  assert.equal((await fetch(base + '/api/session')).status, 503)
  // a487: the browser UI has ended. Any page that is not /api/* or /healthz is the one notice: no session read, no file, whatever the method or credentials.
  const before = seen.length
  const JA = ['<html lang="ja">', '<title>BellTeamのブラウザ版は終了しました</title>', '（iPhone・iPad・Mac・Windows・Linux・Android）', '<a href="https://bellteam.kitepon.dev/">']
  const EN = ['<html lang="en">', '<title>The BellTeam browser version has ended</title>', '(iPhone, iPad, Mac, Windows, Linux and Android)', '<a href="https://bellteam.kitepon.dev/">']
  const notice = async (path, language, parts) => {
    const page = await fetch(base + path, { headers: language === undefined ? {} : { 'accept-language': language } })
    assert.equal(page.status, 410)
    const html = await page.text()
    for (const part of parts) assert.ok(html.includes(part), `${language}: ${part}`)
    assert.match(page.headers.get('content-type'), /^text\/html; charset=utf-8$/u); assert.ok(page.headers.get('x-bellteam-gateway-version'))
  }
  for (const path of ['/', '/index.html', '/app.js?v=x', '/missing', '/sw.js']) await notice(path, 'ja', JA)
  // fetch sends `accept-language: *` when none is given.
  await notice('/', undefined, EN)
  for (const language of ['ja-JP,ja;q=0.9,en;q=0.8', 'JA-jp', 'en;q=0.5, ja', 'ja;q=0.8,en;q=0.8', 'en;q=x, ja;q=0.1']) await notice('/', language, JA)
  for (const language of ['*', '', 'en-US,ja;q=0.9', 'fr', 'ja;q=0', 'en;q=0.8,ja;q=0.8', 'ja;q=x', 'jav']) await notice('/', language, EN)
  // No header at all, and HEAD: same headers as GET, no body.
  const raw = (method, language) => new Promise((resolve, reject) => {
    httpRequest(base + '/', { method, headers: language ? { 'accept-language': language } : {} }, incoming => {
      let text = ''
      incoming.setEncoding('utf8').on('data', chunk => { text += chunk })
      incoming.once('end', () => resolve({ status: incoming.statusCode, length: Number(incoming.headers['content-length']), text }))
    }).once('error', reject).end()
  })
  assert.ok((await raw('GET')).text.includes('<html lang="en">'))
  for (const language of [undefined, 'ja']) {
    const get = await raw('GET', language), head = await raw('HEAD', language)
    assert.deepEqual(head, { status: 410, length: get.length, text: '' })
    assert.equal(get.length, Buffer.byteLength(get.text))
  }
  assert.equal((await fetch(base + '/', { headers: { authorization: 'synthetic' } })).status, 410)
  assert.equal((await fetch(base + '/', { method: 'POST', body: 'x' })).status, 410)
  assert.equal((await fetch(base + '/', { method: 'HEAD' })).status, 410)
  assert.equal(seen.length, before, 'the notice never reaches the business process')
  const headers = { authorization: 'synthetic', host: 'synthetic.example', 'content-type': 'application/octet-stream' }
  const bytes = Buffer.from('日本語\u0000test')
  const response = await new Promise((resolve, reject) => {
    const outgoing = httpRequest(base + '/api/synthetic?x=1', { method: 'PATCH', headers }, incoming => {
      const chunks = []
      incoming.on('data', chunk => chunks.push(chunk))
      incoming.once('end', () => resolve({ status: incoming.statusCode, headers: incoming.headers, body: Buffer.concat(chunks) }))
      incoming.once('error', reject)
    })
    outgoing.once('error', reject)
    outgoing.end(bytes)
  })
  assert.equal(response.status, 202)
  assert.equal(response.headers['x-synthetic-result'], 'accepted')
  assert.deepEqual(response.body, bytes)
  assert.deepEqual(seen.at(-1), { url: '/api/synthetic?x=1', host: 'synthetic.example', auth: 'synthetic', method: 'PATCH' })
  assert.equal(seen.at(-1).url, '/api/synthetic?x=1')
  const unknown = await fetch(base + '/api/disconnect', { method: 'POST', body: 'once' })
  assert.equal(unknown.status, 502)
  assert.equal((await unknown.json()).error, 'GATEWAY_RESPONSE_UNKNOWN')
  assert.equal(mutations, 1)
  await closeServer(backend)
  const unavailable = await fetch(base + '/api/disconnect', { method: 'POST', body: 'new' })
  assert.equal(unavailable.status, 503)
  assert.equal((await unavailable.json()).error, 'GATEWAY_UPSTREAM_UNAVAILABLE')
  assert.equal(mutations, 1)
})

test('受付の正常終了は受信中の更新をdrainし、遅れて開くSSEを回収する', { timeout: 5000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-gateway-drain-'))
  const socketPath = join(root, 'backend.sock')
  const received = Promise.withResolvers(), finish = Promise.withResolvers()
  const receivedSse = Promise.withResolvers(), sendSse = Promise.withResolvers()
  const backend = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    if (request.url === '/healthz') return response.end()
    if (request.url === '/api/events') {
      receivedSse.resolve()
      await sendSse.promise
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write('event: ready\ndata: {}\n\n')
    } else {
      received.resolve()
      await finish.promise
      response.end(Buffer.concat(chunks))
    }
  })
  backend.listen(socketPath); await once(backend, 'listening')
  const gateway = createHttpGatewayProcess({ socketPath, port: 0, appRoot })
  let lateGateway = null
  t.after(async () => { finish.resolve(); sendSse.resolve(); await gateway.close(); await lateGateway?.close(); await closeServer(backend); await rm(root, { recursive: true, force: true }) })
  await gateway.start()
  const response = fetch(`http://127.0.0.1:${gateway.address.port}/api/write`, { method: 'POST', body: 'one mutation' })
  await received.promise
  const closing = gateway.close()
  finish.resolve()
  assert.equal(await (await response).text(), 'one mutation')
  await closing
  assert.equal(gateway.pid, null)
  // A closed gateway never starts again (GATEWAY_CLOSED, 9459087de): the late SSE goes to a new gateway process.
  await assert.rejects(gateway.start(), /GATEWAY_CLOSED/)
  const late = createHttpGatewayProcess({ socketPath, port: 0, appRoot })
  lateGateway = late
  await late.start()
  const stream = fetch(`http://127.0.0.1:${late.address.port}/api/events`)
  const failedStream = streamEnded(async () => (await stream).body.getReader())
  await receivedSse.promise
  const closeSse = late.close()
  sendSse.resolve()
  await closeSse
  await failedStream
  assert.equal(late.pid, null)
})
