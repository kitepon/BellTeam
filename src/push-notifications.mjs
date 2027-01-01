import { connect } from 'node:http2'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { connect as netConnect } from 'node:net'
import { isSupportedServerURL } from './server-address.mjs'
import { UpdatePushAttempts, apnsReceipt, jstNow, receiptAfter, updatePushReason } from './update-push-attempts.mjs'
import { createRunner } from './diagrams/runner.mjs'
import relaySendMachine from './relay-send.machine.json' with { type: 'json' }
import providerMachine from './push-provider.machine.json' with { type: 'json' }

// A token another app (bundle id) registered can never receive this topic, like 410; dropped, but reported once since a wrong topic setting also looks like this.
const RELAY_FAILURES_BEFORE_REPORT = 3
const APNS_NOT_FOR_TOPIC = 'APNS_HTTP_400_DEVICETOKENNOTFORTOPIC'

export const APNS_IDLE_TIMEOUT_MS = 5 * 60 * 1000
export const RELAY_RETRY_DELAYS_MS = [5, 10, 20, 40, 60, 60].map(seconds => seconds * 1000)
export const createProviderLink = () => createRunner(providerMachine, { guards: { disabled: ({ enabled }) => !enabled } })

export class PushNotifications {
  constructor({ root, bots, diagnostics, provider = null, fetch: request = fetch }) {
    this.root = root
    this.bots = bots
    this.diagnostics = diagnostics
    this.provider = provider
    this.injected = provider
    this.link = createProviderLink()
    this.request = request
    this.error = null
    this.relayFailures = 0
    this.devices = new Map()
    this.saving = Promise.resolve()
    this.inflight = new Set()
    this.updateAttempts = new UpdatePushAttempts(root)
  }

  async initialize() {
    this.file = join(this.root, 'state/push-devices.json')
    try {
      const devices = JSON.parse(await readFile(this.file, 'utf8'))
      if (!Array.isArray(devices)) throw pushError('PUSH_STATE_INVALID')
      for (const device of devices) {
        try { validatePushDevice(device) } catch { throw pushError('PUSH_STATE_INVALID') }
        this.devices.set(device.token, device)
      }
    } catch (error) { if (error.code !== 'ENOENT') throw error }
    await this.updateAttempts.initialize()
  }

  status(options) {
    return { configured: Boolean(this.provider), environments: this.provider?.environments ?? [],
      ...(this.error ? { error: this.error } : {}), ...this.updateAttempts.status(options) }
  }

  async configure({ enabled, relayUrl }) {
    const previous = this.provider
    this.provider = null
    this.link.send({ type: 'CONFIGURE' })
    previous?.stopRetries?.()
    await Promise.all(this.inflight)
    this.error = null // after the drain: a woken push records its failure while draining
    previous?.close()
    this.link.send({ type: 'DRAINED', enabled })
    if (!enabled) return this.status()
    try {
      // The relay is the only push path (Tronie 2026-11-27): no relay URL means nothing is sent.
      if (!relayUrl?.trim()) {
        // shortcut: a provider a test injects stands in for the relay; production never injects one, so no URL means no send.
        if (!this.injected) throw pushError('PUSH_NOT_CONFIGURED')
        this.provider = this.injected
        this.link.send({ type: 'READY' })
        return this.status()
      }
      const provider = new NotificationRelayProvider({ relayUrl, fetch: this.request })
      await provider.initialize()
      this.provider = provider
      this.link.send({ type: 'READY' })
      this.relayFailures = 0
      return this.status()
    } catch (error) {
      this.link.send({ type: 'START_FAILED' })
      // 通知の機能が動いていない状態。1件の送信の失敗（SERVER_PUSH_SEND_FAILED）とは影響が違うので、分けて記録する。
      // A relay that answered badly or not at all is retried by the Body (30 s to 5 min) and is usually back at once (BugHub 4f3903c8/593f17c0 reopened on every
      // restart while the relay's tunnel was still coming up): the status shows the error at once, the row waits for the third failure in a row. shortcut: a fixed count, not time; upgrade if retries change.
      const transient = ['PUSH_RELAY_RESPONSE_INVALID', 'PUSH_RELAY_CONNECTION_FAILED'].includes(error.code)
      this.relayFailures = transient ? this.relayFailures + 1 : 0
      await this.recordFailure(error, 'SERVER_PUSH_UNAVAILABLE', !transient || this.relayFailures >= RELAY_FAILURES_BEFORE_REPORT)
      throw error
    }
  }

  async register({ token, environment, server, previousToken }) {
    const device = validatePushDevice({ token, environment, server })
    if (previousToken) validateToken(previousToken)
    if (!this.provider) throw pushError('PUSH_NOT_CONFIGURED')
    if (!this.provider.environments.includes(environment)) throw pushError('PUSH_ENVIRONMENT_UNAVAILABLE')
    if (previousToken && previousToken !== token) this.devices.delete(previousToken)
    this.devices.set(token, device)
    await this.save()
    return { registered: true }
  }

  async unregister({ token }) {
    validateToken(token)
    this.devices.delete(token)
    await this.save()
    return { registered: false }
  }

  direct(record) {
    if (record.schema !== 'bellteam.direct-message.v1' || record.target !== 'user' || ['user', 'scheduler'].includes(record.from)) return
    const name = this.bots.get(record.from)?.name ?? 'メンバー'
    this.publish({ id: record.delivery_id, kind: 'reply', botId: record.from,
      sender: { id: record.from, name }, title: name, body: '返信が届きました。' })
  }

  room(record) {
    if (['user', 'scheduler'].includes(record.sender.id)) return
    this.publish({ id: record.id, kind: 'reply', botId: record.sender.id, roomId: record.room.id,
      sender: { id: record.sender.id, name: record.sender.name }, roomName: record.room.name,
      title: `${record.sender.name} · ${record.room.name}`, body: 'ルームに新しいメッセージが届きました。' })
  }

  secret(item) {
    const name = this.bots.get(item.botId)?.name ?? 'メンバー'
    this.publish({ id: item.id, kind: 'secret_request', botId: item.botId, roomId: item.roomId,
      sender: { id: item.botId, name }, title: name, body: '秘密情報の入力が必要です。' })
  }

  question(item) {
    const name = this.bots.get(item.botId)?.name ?? 'メンバー'
    this.publish({ id: item.id, kind: 'owner_question', botId: item.botId,
      sender: { id: item.botId, name }, title: name, body: '選んでほしいことがあります。' })
  }

  publish(event) {
    if (event.kind === 'update') {
      const task = this.publishUpdate(event).catch(() => process.stderr.write('BellTeam: 更新通知の記録を完了できませんでした (PUSH_ATTEMPT_SAVE_FAILED)\n'))
      this.inflight.add(task)
      void task.finally(() => this.inflight.delete(task))
      return
    }
    if (!this.provider) return
    const provider = this.provider
    let failed = false
    const task = Promise.all([...this.devices.values()].map(async device => {
      try {
        await provider.send(device, notificationPayload(event, device.server), event.id)
      } catch (error) {
        if (error.code === 'APNS_UNREGISTERED') {
          await this.unregister(device)
          return
        }
        failed = true
        if (error.code === APNS_NOT_FOR_TOPIC) await this.unregister(device)
        await this.recordFailure(error)
      }
    })).then(() => { if (!failed) this.error = null })
      .catch(error => process.stderr.write(`BellTeam: 通知の診断または登録の更新に失敗しました (${error.code ?? 'PUSH_STATE_FAILED'})\n`))
    this.inflight.add(task)
    void task.finally(() => this.inflight.delete(task))
  }

  async publishUpdate(event) {
    const provider = this.provider, devices = [...this.devices.values()]
    const attempt = this.updateAttempts.create(event.id, devices, Boolean(provider))
    const save = async () => {
      if (!await this.updateAttempts.save(attempt)) {
        try { await this.recordFailure({ code: 'PUSH_ATTEMPT_SAVE_FAILED' }) }
        catch { process.stderr.write('BellTeam: 更新通知の保存失敗を診断できませんでした (PUSH_DIAGNOSTIC_FAILED)\n') }
      }
    }
    await save()
    if (provider) await Promise.all(devices.map(async (device, index) => {
      const result = attempt.devices[index]
      try {
        Object.assign(result, apnsReceipt(await provider.send(device, notificationPayload(event, device.server), event.id)))
        result.outcome = result.apnsStatus === 200 ? 'accepted' : 'unknown'
        if (result.apnsStatus === null) result.errorReason = 'APNS_RECEIPT_UNAVAILABLE'
      } catch (error) {
        Object.assign(result, apnsReceipt(error))
        result.errorReason = updatePushReason(error.code)
        result.outcome = result.apnsStatus !== null && result.apnsStatus !== 200 ? 'rejected'
          : ['PUSH_ENVIRONMENT_UNAVAILABLE', 'PUSH_NOT_CONFIGURED'].includes(error.code) ? 'not_sent' : 'unknown'
        try {
          if (error.code === 'APNS_UNREGISTERED') await this.unregister(device)
          else {
            if (error.code === APNS_NOT_FOR_TOPIC) await this.unregister(device)
            await this.recordFailure(error)
          }
        } catch { process.stderr.write('BellTeam: 更新通知の診断または登録を保存できませんでした (PUSH_STATE_FAILED)\n') }
      }
      if (result.sentAt && (!attempt.sentAt || result.sentAt < attempt.sentAt)) attempt.sentAt = result.sentAt
    }))
    attempt.state = receiptAfter(attempt.state, 'ALL_ANSWERED')
    attempt.completedAt = jstNow()
    await save()
    if (provider && !attempt.devices.some(row => row.errorReason) && !this.updateAttempts.writeError) this.error = null
  }

  async recordFailure(error, report = 'SERVER_PUSH_SEND_FAILED', record = true) {
    // 接続URL・端末トークン・署名付き取引・秘密鍵は診断へ含めない。
    const code = /^[A-Z_0-9]+$/u.test(error.code ?? '') ? error.code : 'PUSH_SEND_FAILED'
    // A relay answer's HTTP status and a fixed class (never the body, URL, credential or content) go to the diagnostic only; this.error and the apply error keep the bare code.
    const log = /^[A-Z_0-9]{1,100}$/u.test(error.diagnostic ?? '') ? error.diagnostic : code
    // a495b: Apple rejecting the key is the one send failure that drops the kept key; the next load reads 1Password again.
    this.error = { code, message: '通知の設定・送信を確認できませんでした。設定と診断情報を確認してください。' }
    if (record) await this.diagnostics.record({ code: report, module: 'notifications', diagnostic_log: log })
  }

  save() {
    const task = this.saving.then(async () => {
      await mkdir(join(this.root, 'state'), { recursive: true })
      await writeFile(`${this.file}.tmp`, JSON.stringify([...this.devices.values()]), { mode: 0o600 })
      await rename(`${this.file}.tmp`, this.file)
    })
    this.saving = task.catch(() => {})
    return task
  }

  // A drain (module exchange, close) never waits for a backoff.
  stopRetries() { this.provider?.stopRetries?.() }

  resumeRetries() { this.provider?.resumeRetries?.() }

  async close() {
    this.stopRetries()
    await Promise.all(this.inflight)
    this.provider?.close()
  }
}

// mutable-content で、アプリの通知拡張が送り主（sender）のアバター付きの通知へ書き換える。拡張が無い端末では title と body のまま出る。
export function notificationPayload(event, server) {
  if (event.kind === 'update') return {
    aps: { alert: { title: 'BellTeam', body: '更新があります。Updateで確認してください。' }, sound: 'default', 'thread-id': `${server}/updates` },
    bellteam: { server, kind: 'update', messageId: event.id },
  }
  return {
    aps: { alert: { title: event.title, body: event.body }, sound: 'default', 'mutable-content': 1,
      'thread-id': `${server}/${event.roomId ? `rooms/${event.roomId}` : `bots/${event.botId}`}` },
    bellteam: { server, kind: event.kind, botId: event.botId, roomId: event.roomId ?? null,
      sender: event.sender ?? null, roomName: event.roomName ?? null,
      messageId: event.id, requestId: event.kind === 'secret_request' ? event.id : null },
  }
}

function validateToken(token) {
  if (typeof token !== 'string' || !/^[a-f0-9]{32,512}$/u.test(token)) throw pushError('PUSH_DEVICE_INVALID')
}

// a540: an installed app may still send a signedTransaction; it is neither checked nor kept.
export function validatePushDevice({ token, environment, server } = {}) {
  validateToken(token)
  let url
  try { url = new URL(server) } catch { throw pushError('PUSH_DEVICE_INVALID') }
  if (!['development', 'production'].includes(environment) || !isSupportedServerURL(url)) throw pushError('PUSH_DEVICE_INVALID')
  return { token, environment, server: url.origin }
}

export class NotificationRelayProvider {
  constructor({ relayUrl, fetch: request = fetch }) {
    let url
    try { url = new URL(relayUrl) } catch { throw pushError('PUSH_RELAY_URL_INVALID') }
    if (!isSupportedServerURL(url)) throw pushError('PUSH_RELAY_URL_INVALID')
    this.url = url
    this.request = request
    this.environments = []
    this.delays = RELAY_RETRY_DELAYS_MS
    this.stopped = new AbortController()
  }

  async initialize() {
    const result = await this.call('/v1/notifications/status', { method: 'GET' })
    if (result?.configured !== true || !Array.isArray(result.environments) || !result.environments.length
      || result.environments.some(item => !['development', 'production'].includes(item))) throw pushError('PUSH_RELAY_RESPONSE_INVALID', 'HTTP_200_STATUS_SHAPE')
    this.environments = result.environments
  }

  async send(device, payload, id) {
    // a540: no proof of payment goes to the relay; a record that an older server stored with a signedTransaction loses it here.
    const { signedTransaction, ...destination } = device
    return this.post('/v1/notifications/send', { device: destination, payload, id })
  }

  // One push to the relay (APNs and FCM): sent again only while the relay cannot have taken it (notification-process.md "Repeating a push").
  async post(path, body) {
    const options = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
    let attempt = 0
    const push = createRunner(relaySendMachine, { guards: { retry: ({ error }) => Boolean(error.repeatable) && attempt < this.delays.length } })
    for (;;) {
      try {
        const result = await this.call(path, options)
        // The class (never the body) tells a wrong-shaped answer from a refusal: NOT_OBJECT, ACCEPTED_MISSING, ACCEPTED_FALSE or ACCEPTED_OTHER.
        if (result?.accepted !== true) throw pushError('PUSH_RELAY_RESPONSE_INVALID', `HTTP_200_NOT_ACCEPTED_${!result || typeof result !== 'object' || Array.isArray(result) ? 'NOT_OBJECT' : !('accepted' in result) ? 'ACCEPTED_MISSING' : result.accepted === false ? 'ACCEPTED_FALSE' : 'ACCEPTED_OTHER'}`)
        push.send({ type: 'ACCEPTED' })
        return result
      } catch (error) {
        push.send({ type: 'FAILED', error })
        if (push.value === 'failed') throw error
        // An aborted signal rejects at once, so a stopped provider fails with the last error.
        await sleep(this.delays[attempt++], undefined, { signal: this.stopped.signal })
          .then(() => push.send({ type: 'ELAPSED' }), () => push.send({ type: 'STOP' }))
        if (push.value === 'failed') throw error
      }
    }
  }

  stopRetries() { this.stopped.abort() }

  resumeRetries() { if (this.stopped.signal.aborted) this.stopped = new AbortController() }

  async call(path, options) {
    let response
    try { response = await this.request(new URL(path, this.url), { ...options, signal: AbortSignal.timeout(30000) }) }
    // Only a fixed class of the transport failure (a Node error code or name such as ECONNRESET, UND_ERR_CONNECT_TIMEOUT, TIMEOUTERROR) goes to the diagnostic; never the URL or message.
    catch (error) {
      const kind = String(error?.cause?.code ?? error?.code ?? error?.name ?? '').toUpperCase()
      // Failed while looking up or connecting (every address of a dual-stack AggregateError): the relay got nothing.
      const repeatable = (error?.cause?.errors ?? [error?.cause]).every(cause => ['connect', 'getaddrinfo'].includes(cause?.syscall) || cause?.code === 'UND_ERR_CONNECT_TIMEOUT')
      throw Object.assign(pushError('PUSH_RELAY_CONNECTION_FAILED', /^[A-Z_0-9]{1,60}$/u.test(kind) ? kind : 'UNKNOWN'), { repeatable })
    }
    let result
    // 530: Cloudflare has no tunnel to the relay. 502: a gateway got no answer; the device merges a repeat by id.
    try { result = await response.json() } catch { throw Object.assign(pushError('PUSH_RELAY_RESPONSE_INVALID', `HTTP_${response.status}_NOT_JSON`), { repeatable: [502, 530].includes(response.status) }) }
    if (!response.ok) {
      if (!/^[A-Z_0-9]+$/u.test(result?.error?.code ?? '')) throw pushError('PUSH_RELAY_RESPONSE_INVALID', `HTTP_${response.status}_NO_ERROR_CODE`)
      throw pushError(result.error.code)
    }
    return result
  }

  close() {}
}

const base64url = value => Buffer.from(value).toString('base64url')

// The auth-mediation module signs; the relay never holds the key (2026-11-28). It speaks the module's caller-socket line protocol itself:
// {"op":"sign","name":<item>,"data":<base64 bytes>} -> {"outcome":"granted","data":<base64 raw r||s>}. "denied" / "unknown-caller" / "not-registered" = refused,
// any other answer, no answer within the timeout, or a signature that is not 64 bytes = failed.
// FCM (RS256, 2026-12-02) uses the same door: lengths [256, 384, 512] (RSA 2048/3072/4096) and prefix 'FCM' give FCM_SIGN_REFUSED / FCM_SIGN_FAILED.
// The caller socket path is deployment-specific (a host path for the relay service), so no default is shipped: BELLTEAM_AUTH_CALLER_SOCKET must name it.
// A missing value fails the first sign with a fixed code, which stops the start like a missing grant (systemd retries once the unit sets it).
export function authSign({ socket = process.env.BELLTEAM_AUTH_CALLER_SOCKET, timeoutMs = 10000, lengths = [64], prefix = 'APNS' } = {}) {
  return (name, bytes) => new Promise((resolve, reject) => {
    if (typeof socket !== 'string' || !socket.startsWith('/')) return reject(pushError(`${prefix}_SIGN_SOCKET_UNSET`))
    const done = (error, value) => { clearTimeout(timer); connection.destroy(); error ? reject(pushError(`${prefix}_${error}`)) : resolve(value) }
    const connection = netConnect(socket)
    const timer = setTimeout(() => done('SIGN_FAILED'), timeoutMs)
    let line = ''
    connection.setEncoding('utf8')
    connection.on('error', () => done('SIGN_FAILED'))
    connection.on('close', () => done('SIGN_FAILED'))
    connection.on('connect', () => connection.write(JSON.stringify({ op: 'sign', name, data: Buffer.from(bytes).toString('base64') }) + '\n'))
    connection.on('data', chunk => {
      line += chunk
      if (line.length > 4096) return done('SIGN_FAILED')
      if (!line.includes('\n')) return
      let answer
      try { answer = JSON.parse(line.split('\n')[0]) } catch { return done('SIGN_FAILED') }
      if (['denied', 'unknown-caller', 'not-registered'].includes(answer?.outcome)) return done('SIGN_REFUSED')
      const signature = answer?.outcome === 'granted' && typeof answer.data === 'string' ? Buffer.from(answer.data, 'base64') : null
      if (!lengths.includes(signature?.length)) return done('SIGN_FAILED')
      done(null, signature)
    })
  })
}

export class APNsProvider {
  // Only the operator relay builds this (services/notifications): keys.<env> is {keyId, sign}, the name of the auth-mediation item whose key signs the JWT.
  static async create(config, { sign = authSign(), now = () => Math.floor(Date.now() / 1000) } = {}) {
    if (!/^[A-Z0-9]{10}$/u.test(config.teamId ?? '') || !/^[\w.-]+$/u.test(config.topic ?? ''))
      throw new Error('APNS_CONFIG_INVALID')
    const entries = ['development', 'production'].filter(environment => config.keys?.[environment]).map(environment => [environment, config.keys[environment]])
    for (const [, item] of entries) {
      if (!/^[A-Z0-9]{10}$/u.test(item.keyId ?? '') || Object.keys(item).sort().join() !== 'keyId,sign' || !/^\w[\w. -]{0,99}$/u.test(item.sign ?? '')) throw new Error('APNS_CONFIG_INVALID')
    }
    if (!entries.length) throw new Error('APNS_CONFIG_INVALID')
    const provider = new APNsProvider(config, new Map(entries.map(([environment, item]) => [environment, { keyId: item.keyId, name: item.sign }])), { sign, now })
    // The first token proves the grant at start; a refusal stops the start (the unit retries).
    for (const environment of provider.keys.keys()) await provider.token(environment)
    return provider
  }

  constructor(config, keys, { sign, now = () => Math.floor(Date.now() / 1000), open = host => connect(`https://${host}`), idleTimeout = APNS_IDLE_TIMEOUT_MS } = {}) {
    this.config = config
    this.keys = keys
    this.sign = sign
    this.now = now
    this.environments = [...keys.keys()]
    this.connections = new Map()
    this.open = open
    this.idleTimeout = idleTimeout
  }

  token(environment) {
    const key = this.keys.get(environment)
    const now = this.now()
    // 端末の数だけ同時に呼ばれる。署名を待つ間に別の呼び出しがトークンを作り直すと、同じ接続へ違うトークンが続けて届き、
    // APNsが TooManyProviderTokenUpdates（429）で拒む。作るのは一度だけにして、同時の送信は同じトークンを待つ。
    if (!key.token || now - key.issuedAt > 3000) {
      key.issuedAt = now
      const input = `${base64url(JSON.stringify({ alg: 'ES256', kid: key.keyId }))}.${base64url(JSON.stringify({ iss: this.config.teamId, iat: now }))}`
      key.token = this.sign(key.name, Buffer.from(input)).then(signature => `${input}.${base64url(signature)}`)
      key.token.catch(() => { key.token = null })
    }
    return key.token
  }

  async send(device, payload, id) {
    const key = this.keys.get(device.environment)
    if (!key) throw pushError('PUSH_ENVIRONMENT_UNAVAILABLE')
    const now = this.now()
    const token = await this.token(device.environment)
    let connection = this.connections.get(device.environment)
    if (!connection || connection.closed || connection.destroyed) {
      const host = device.environment === 'production' ? 'api.push.apple.com' : 'api.sandbox.push.apple.com'
      const opened = this.open(host)
      opened.on('error', () => opened.destroy())
      // 長く使わなかった接続は途中の経路で切れていて、次の送信が APNS_CONNECTION_FAILED になる。
      // 送信を繰り返す代わりに、しばらく使わなかった接続は閉じ、次の送信は新しい接続で送る。
      opened.setTimeout(this.idleTimeout, () => opened.close())
      opened.on('close', () => { if (this.connections.get(device.environment) === opened) this.connections.delete(device.environment) })
      this.connections.set(device.environment, opened)
      connection = opened
    }
    return new Promise((resolve, reject) => {
      const request = connection.request({ ':method': 'POST', ':path': `/3/device/${device.token}`,
        authorization: `bearer ${token}`, 'apns-topic': this.config.topic,
        'apns-push-type': 'alert', 'apns-priority': '10', 'apns-collapse-id': id,
        'apns-expiration': String(now + 86400) })
      const sentAt = jstNow()
      let status, apnsId, response = ''
      const receipt = () => apnsReceipt({ sentAt, apnsStatus: status, apnsId })
      const fail = code => reject(Object.assign(pushError(code), receipt()))
      request.on('response', headers => { status = headers[':status']; apnsId = headers['apns-id'] })
      request.setEncoding('utf8')
      request.on('data', chunk => { response += chunk })
      request.on('error', () => fail('APNS_CONNECTION_FAILED'))
      request.setTimeout(15000, () => { request.close(); fail('APNS_TIMEOUT') })
      request.on('end', () => {
        if (status === 200) return resolve(receipt())
        if (status === 410) return fail('APNS_UNREGISTERED')
        let reason
        try { reason = JSON.parse(response).reason } catch { /* HTTPステータスを診断へ残す。 */ }
        const detail = typeof reason === 'string' && /^[A-Za-z]+$/u.test(reason) ? `_${reason.toUpperCase()}` : ''
        fail(`APNS_HTTP_${status ?? 'UNKNOWN'}${detail}`)
      })
      request.end(JSON.stringify(payload))
    })
  }

  close() { for (const connection of this.connections.values()) connection.close() }
}

function pushError(code, diagnostic) { return Object.assign(new Error(code), { code, ...(diagnostic ? { diagnostic: `${code}_${diagnostic}` } : {}) }) }
