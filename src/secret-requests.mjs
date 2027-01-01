import { CardTimelines } from './card-timelines.mjs'
import { message } from './usage/messages.mjs'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { SecretCredentials, normalizeCredentialScope } from './usage/secret-credentials.mjs'
import cardMachine from './secret-request.machine.json' with { type: 'json' }

const LOGIN = 'terminal.login'
// secret-request.machine.json: where an event takes a region of a card, or nothing when it is refused there.
const next = (region, from, type) => cardMachine.states[region].states[from].on?.[type]?.target

// 秘密の値はこのクラスのsubmitだけが受け取り、一覧・通知・イベントへ渡さない。
// Without os (older terminals callers) the card keeps the Mac text.
const LOGIN_MESSAGES = {
  macos: 'このMacのログインパスワード（1回だけ使い、保存しません）',
  windows: 'このPCのログインパスワード（1回だけ使い、保存しません）。Microsoftアカウントでサインインしているときは、そのパスワードです（PINではありません）。',
  linux: 'このLinuxのログインパスワード（1回だけ使い、保存しません）',
}

export class SecretRequests {
  constructor({ root, bots, rooms, notify, onRequest = () => {}, onSave = () => {}, secretProviders, credentialRetryMs }) {
    this.directory = join(root, 'state/secret-requests')
    this.toolsDirectory = join(root, 'state/secret-values')
    this.bots = bots
    this.rooms = rooms
    this.notify = notify
    this.onRequest = onRequest
    this.onSave = onSave
    this.items = new Map()
    this.cardTimelines = new CardTimelines(bots, 'secret_request')
    this.busy = new Set()
    this.events = new EventEmitter()
    this.terminalKeyTail = Promise.resolve()
    // terminal.login and oneTime values live only here and are taken out once (withResolved / resolveValue).
    this.loginValues = new Map()
    const takeOnce = id => { const value = this.loginValues.get(id) ?? null; this.loginValues.delete(id); return value }
    this.credentials = new SecretCredentials({ root, getRequest: id => this.getPrivate(id), providers: secretProviders, retryMs: credentialRetryMs, takeOnce })
    this.credentials.watch(event => this.events.emit('credential', event))
    this.credentials.watchRecovery(event => this.events.emit('recovery', event))
  }

  async initialize({ readOnly = false } = {}) {
    if (!readOnly) await mkdir(this.directory, { recursive: true, mode: 0o700 })
    for (const file of await readdir(this.directory)) {
      if (!file.endsWith('.json')) continue
      const item = JSON.parse(await readFile(join(this.directory, file), 'utf8'))
      // 配送済みの状態は'queued'から'sent'へ改名した。改名前に保存した依頼も同じ意味で読む。
      if (item.notification === 'queued') item.notification = 'sent'
      this.items.set(item.id, item)
      if (item.botId !== null) this.cardTimelines.put(item)
    }
    await this.credentials.initialize({ readOnly })
    for (const item of this.items.values()) if (item.botId !== null) this.cardTimelines.put(this.get(item.id))
  }

  getPrivate(id) {
    const item = this.items.get(id)
    if (!item) throw new Error('SECRET_REQUEST_NOT_FOUND')
    return { ...item }
  }

  get(id) {
    const { terminalSuperseded, ...item } = this.getPrivate(id)
    return { ...item, inputOptions: { preferred: 'stored', onePasswordAvailable: false } }
  }

  async create({ botId, roomId = null, toolId, label, message, oneTime = false, cloneId }) {
    await this.bots.refresh?.()
    if (!this.bots.has(botId)) throw new Error('BOT_NOT_FOUND')
    if (typeof toolId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/u.test(toolId)
      || typeof label !== 'string' || !label.trim() || label.length > 80
      || typeof message !== 'string' || !message.trim() || message.length > 1000 || typeof oneTime !== 'boolean') {
      throw new Error('SECRET_REQUEST_INVALID')
    }
    if (roomId !== null) {
      await this.rooms.refresh()
      if (!this.rooms.get(roomId)?.memberIds.includes(botId)) throw new Error('SECRET_ROOM_INVALID')
    }
    const item = {
      id: randomUUID(), botId, roomId, toolId, label, message,
      at: new Date().toISOString(), status: 'pending', ...(oneTime ? { oneTime } : {}), ...(cloneId ? { cloneId } : {}),
    }
    await this.save(item)
    this.onRequest(this.get(item.id))
    return this.get(item.id)
  }

  terminalKeyOperation(operation) {
    const run = this.terminalKeyTail.then(operation)
    this.terminalKeyTail = run.catch(() => {})
    return run
  }

  requestTerminalKey({ terminalId, purpose, label, os }) {
    return this.terminalKeyOperation(async () => {
      const scope = normalizeCredentialScope({ terminalId, purpose })
      if (!['terminal.ssh', 'terminal.sudo', LOGIN].includes(scope.purpose) || typeof label !== 'string' || !label.trim() || label.length > 128
        || os !== undefined && (scope.purpose !== LOGIN || !Object.hasOwn(LOGIN_MESSAGES, os))) throw new Error('SECRET_REQUEST_INVALID')
      await this.cancelTerminalRequests(scope)
      if (scope.purpose === LOGIN) await this.credentials.unbindScope(scope)
      const item = { id: randomUUID(), botId: null, roomId: null, toolId: 'terminal-key', ...scope,
        label, message: scope.purpose === LOGIN ? LOGIN_MESSAGES[os ?? 'macos']
          : `端末「${terminalId}」で使う${scope.purpose === 'terminal.ssh' ? 'SSH鍵' : 'sudoのパスワード'}を登録してください。`,
        at: new Date().toISOString(), status: 'pending' }
      await this.save(item)
      return { secretRequest: this.get(item.id) }
    })
  }

  #valuePath({ toolId, id }) { return join(this.toolsDirectory, toolId, 'secrets', id) }
  // A pending card has registered nothing: a value file on it is what a failed save left behind.
  #discardValue(item) { return rm(this.#valuePath(item), { force: true }) }

  async cancelTerminalRequests(scope) {
    scope = normalizeCredentialScope(scope)
    for (const item of this.items.values()) if (item.botId === null && item.terminalId === scope.terminalId && item.purpose === scope.purpose && !item.terminalSuperseded) {
      this.loginValues.delete(item.id)
      if (item.status === 'pending') await this.#discardValue(item)
      await this.save({ ...item, terminalSuperseded: true, status: next('card', item.status, 'SUPERSEDE'),
        ...(item.status === 'pending' ? { notification: next('notification', 'none', 'SKIP') } : {}) })
    }
  }

  async currentCredential(scope) {
    scope = normalizeCredentialScope(scope)
    const latest = [...this.items.values()].find(item => item.botId === null && item.terminalId === scope.terminalId && item.purpose === scope.purpose && !item.terminalSuperseded && item.status === 'submitted')
    if (latest && !this.credentials.hasRequestBinding(latest.id, scope)) await this.bindCredential(latest.id, scope)
    return this.credentials.current(scope)
  }
  unbindCredential(handle, scope) {
    return this.terminalKeyOperation(async () => {
      const result = await this.credentials.unbind(handle, scope)
      await this.cancelTerminalRequests(scope)
      await this.credentials.unbindScope(scope)
      return result
    })
  }
  revokeTerminalRequests(scope) { return this.terminalKeyOperation(async () => {
    await this.cancelTerminalRequests(scope)
    await this.credentials.unbindScope(scope)
  }) }

  timeline(target) { return this.cardTimelines.timeline(target) }
  timelineView(target) { return this.cardTimelines.view(target) }

  watch(listener) {
    this.events.on('change', listener)
    return () => this.events.off('change', listener)
  }

  // The run guide becomes readable after create's first card invalidation.
  notifyOwnerGuide(id) {
    const item = this.get(id)
    this.events.emit('change', { all: false, topics: ['requests'], botIds: [item.botId], roomIds: item.roomId ? [item.roomId] : [] })
  }

  async submit(id, value, _context, locale) {
    if (this.get(id).botId === null && next('card', this.get(id).status, 'BIND_AGAIN')) return this.terminalKeyOperation(async () => {
      const item = this.getPrivate(id)
      if (item.terminalSuperseded) throw new Error('SECRET_REQUEST_CLOSED')
      await this.bindCredential(id, { terminalId: item.terminalId, purpose: item.purpose })
      return this.get(id)
    })
    const login = this.get(id).purpose === LOGIN || this.get(id).oneTime === true
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      // 2026-11-27: no 1Password source; the stored value is the only way in.
      throw new Error('SECRET_VALUE_INVALID')
    }
    if (typeof value !== 'string' || value.length === 0 || Buffer.byteLength(value) > 16384 || value.includes('\0')) {
      throw new Error('SECRET_VALUE_INVALID')
    }
    if (login) return this.finish(id, 'SUBMIT', async item => {
      this.loginValues.set(item.id, value)
      return item
    }, { locale }).catch(failure => { if (this.getPrivate(id).status !== 'submitted') this.loginValues.delete(id); throw failure })
    return this.finish(id, 'SUBMIT', async item => {
      const directory = join(this.toolsDirectory, item.toolId, 'secrets')
      await mkdir(directory, { recursive: true, mode: 0o700 })
      const path = this.#valuePath(item)
      await this.#discardValue(item)
      // 再送や中断後の再操作で、登録済みのファイルを上書きしない。
      await writeFile(path, value, { mode: 0o600, flag: 'wx' })
      return { ...item, path }
    }, { locale })
  }

  // Only a trusted composition can register a fixed provider capability.
  async submitProvider(id, providerId) {
    return this.finish(id, 'SUBMIT', async item => {
      await this.credentials.registerSource(id, { source: 'provider', providerId })
      return item
    })
  }

  resolveValue(id) {
    if (!this.getPrivate(id).oneTime) return this.credentials.resolveRequest(id)
    const value = this.loginValues.get(id)
    this.loginValues.delete(id)
    if (!value) return Promise.reject(new Error('SECRET_REQUEST_CLOSED'))
    return Promise.resolve(value)
  }
  bindCredential(id, scope) { return this.credentials.bind(id, scope) }
  credential(handle, context) { return this.credentials.credential(handle, context) }
  putCredential(scope, value) { return this.credentials.put(scope, value) }
  eraseCredential(scope) { return this.credentials.erase(scope) }
  replaceCredential(handle, id, context) { return this.credentials.replace(handle, id, context) }
  withResolved(handle, context, consume) { return this.credentials.withResolved(handle, context, consume) }
  watchCredentials(listener) { this.events.on('credential', listener); return () => this.events.off('credential', listener) }
  watchRecovery(listener) { this.events.on('recovery', listener); return () => this.events.off('recovery', listener) }
  close() { this.credentials.close() }

  async cancel(id, _context, locale) {
    if (this.#submittedBotRequest(id)) return this.erase(id, {}, { locale })
    return this.finish(id, 'CANCEL', async item => { await this.#discardValue(item); return item }, { locale })
  }

  // 依頼したBotが、未入力の自分の依頼を取り下げる。画面のカードはオーナーの取消と同じ「取消」になる。
  // 取り下げた本人へは通知しない（道具の返りで分かる。通知すると、自分の取り下げで自分の番がもう1回起きる）。
  async withdraw(id, botId) {
    if (this.get(id).botId !== botId) throw new Error('SECRET_REQUEST_NOT_FOUND')
    if (this.#submittedBotRequest(id)) return this.erase(id, { withdrawn: true }, { notify: false })
    return this.finish(id, 'CANCEL', async item => { await this.#discardValue(item); return { ...item, withdrawn: true } }, { notify: false })
  }

  #submittedBotRequest(id) { const item = this.get(id); return item.botId !== null && Boolean(next('card', item.status, 'ERASE')) }

  // A submitted bot request is closed by erasing its value (secret exposure). Terminal-key requests never come here.
  erase(id, extra = {}, options) {
    return this.finishRequest(id, 'ERASE', async ({ path, ...item }) => {
      this.loginValues.delete(id)
      await this.credentials.eraseRequest(item)
      return { ...item, ...extra }
    }, options)
  }

  async finish(id, type, update, { notify = true, locale } = {}) {
    if (this.get(id).botId === null) return this.terminalKeyOperation(() => this.finishRequest(id, type, update, { notify: false }))
    return this.finishRequest(id, type, update, { notify, locale })
  }

  async finishRequest(id, type, update, { notify = true, locale } = {}) {
    const item = this.get(id), status = next('card', item.status, type)
    if (!status || !next('operation', this.busy.has(id) ? 'saving' : 'idle', 'TAKE')) throw new Error('SECRET_REQUEST_CLOSED')
    this.busy.add(id)
    try {
      const result = { ...await update(item), status, ...(locale ? { locale } : {}) }
      if (!notify) {
        await this.save({ ...result, notification: next('notification', 'none', 'SKIP') })
        if (result.botId === null && result.status === 'submitted') await this.bindCredential(id, { terminalId: result.terminalId, purpose: result.purpose })
        return this.get(id)
      }
      const pending = next('notification', 'none', 'NOTIFY')
      await this.save({ ...result, notification: pending })
      // 保存先だけを通常の配送経路へ渡す。秘密の値はコールバックに渡さない。
      let notification
      try {
        await this.notify({ ...result })
        notification = next('notification', pending, 'SENT')
      } catch {
        notification = next('notification', pending, 'SEND_FAILED')
      }
      await this.save({ ...result, notification })
      return this.get(id)
    } finally {
      this.busy.delete(id)
    }
  }

  async save(item) {
    const path = join(this.directory, `${item.id}.json`)
    await writeFile(`${path}.tmp`, JSON.stringify(item), { mode: 0o600 })
    await rename(`${path}.tmp`, path)
    this.items.set(item.id, item)
    if (item.botId !== null) this.cardTimelines.put(this.get(item.id))
    this.onSave(this.get(item.id))
    this.events.emit('change', { all: false, topics: ['requests'], botIds: item.botId === null ? [] : [item.botId], roomIds: item.roomId ? [item.roomId] : [] })
  }
}

export function secretCompletionMessage(item) {
  const text = (key, values) => message(key, values, item.locale)
  const care = () => ({ care: text('secret.completion.care') })
  const result = item.status !== 'submitted' ? text('secret.completion.cancelled')
    : item.path ? text('secret.completion.savedFile', { path: item.path, ...care() }) : text('secret.completion.direct', care())
  return text(item.roomId ? 'secret.completion.room' : 'secret.completion.own', { roomId: item.roomId, label: item.label, id: item.id, result })
}
