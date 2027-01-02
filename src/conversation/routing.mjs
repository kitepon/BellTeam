import { createRunner } from '../diagrams/runner.mjs'
import providerMachine from './routing-provider.machine.json' with { type: 'json' }

export const TYPESAFE_ENDPOINT = 'https://api.typesafe.ai/v1/systemone'
export const GEMINI_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/decisions'
export const DEFAULT_ROUTING_TIMEOUT_MS = 1500
const ALLOWED_ENDPOINTS = new Set([TYPESAFE_ENDPOINT, GEMINI_ENDPOINT])
const PROVIDERS = ['typesafe', 'gemini']
const COOLDOWN_MS = {
  quota: 30 * 60_000,
  auth: 5 * 60_000,
  rate_limit_default: 60_000,
  rate_limit_min: 10_000,
  rate_limit_max: 10 * 60_000,
}

const failure = code => Object.assign(new Error(code), { code })

function validateLegacyState(value, credential = false) {
  const keys = ['enabled', 'epoch', ...(credential ? ['apiKey'] : [])]
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))
    || typeof value.enabled !== 'boolean' || !Number.isSafeInteger(value.epoch) || value.epoch < 0
    || credential && (!(value.apiKey === null || typeof value.apiKey === 'string' && value.apiKey.length > 0)
      || !value.enabled && value.apiKey !== null))
    throw failure('CONVERSATION_ROUTING_INPUT_INVALID')
}

function validateChangedState(value) {
  const allowed = ['enabled', 'epoch', 'resetCooldown']
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || !Object.hasOwn(value, 'enabled') || !Object.hasOwn(value, 'epoch')
    || Object.keys(value).some(key => !allowed.includes(key))
    || typeof value.enabled !== 'boolean' || !Number.isSafeInteger(value.epoch) || value.epoch < 0
    || (Object.hasOwn(value, 'resetCooldown') && typeof value.resetCooldown !== 'boolean'))
    throw failure('CONVERSATION_ROUTING_INPUT_INVALID')
}

function normalizeRead(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw failure('CONVERSATION_ROUTING_INPUT_INVALID')
  if (!Object.hasOwn(value, 'providers')) {
    validateLegacyState(value, true)
    return {
      enabled: value.enabled,
      epoch: value.epoch,
      priority: 'typesafe',
      features: { roomRouting: value.enabled, cloneOffload: false, connectionCheck: true },
      apiKey: value.apiKey,
      providers: {
        typesafe: { configured: Boolean(value.apiKey), apiKey: value.apiKey },
        gemini: { configured: false, apiKey: null },
      },
    }
  }
  const allowed = ['enabled', 'epoch', 'priority', 'features', 'apiKey', 'providers']
  if (Object.keys(value).some(key => !allowed.includes(key))
    || typeof value.enabled !== 'boolean'
    || !Number.isSafeInteger(value.epoch) || value.epoch < 0
    || !PROVIDERS.includes(value.priority)
    || !value.features || typeof value.features !== 'object'
    || typeof value.features.roomRouting !== 'boolean'
    || typeof value.features.cloneOffload !== 'boolean'
    || Object.hasOwn(value.features, 'connectionCheck') && typeof value.features.connectionCheck !== 'boolean'
    || !value.providers || typeof value.providers !== 'object')
    throw failure('CONVERSATION_ROUTING_INPUT_INVALID')
  const readProvider = name => {
    const entry = value.providers[name]
    if (!entry || typeof entry !== 'object' || typeof entry.configured !== 'boolean')
      throw failure('CONVERSATION_ROUTING_INPUT_INVALID')
    const key = entry.apiKey ?? null
    if (!(key === null || typeof key === 'string' && key.length > 0))
      throw failure('CONVERSATION_ROUTING_INPUT_INVALID')
    if (!value.enabled && key !== null) throw failure('CONVERSATION_ROUTING_INPUT_INVALID')
    return { configured: entry.configured, apiKey: key }
  }
  const typesafe = readProvider('typesafe')
  const gemini = readProvider('gemini')
  const apiKey = value.apiKey ?? typesafe.apiKey
  if (!value.enabled && apiKey !== null) throw failure('CONVERSATION_ROUTING_INPUT_INVALID')
  return {
    enabled: value.enabled,
    epoch: value.epoch,
    priority: value.priority,
    features: { roomRouting: value.features.roomRouting, cloneOffload: value.features.cloneOffload,
      connectionCheck: value.features.connectionCheck ?? true },
    apiKey,
    providers: { typesafe, gemini },
  }
}

function parseRetryAfterMs(headers) {
  const raw = headers?.get?.('retry-after')
  if (!raw) return null
  const seconds = Number(raw)
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(Math.max(Math.round(seconds * 1000), COOLDOWN_MS.rate_limit_min), COOLDOWN_MS.rate_limit_max)
  }
  const dateMs = Date.parse(raw)
  if (Number.isFinite(dateMs)) {
    return Math.min(Math.max(dateMs - Date.now(), COOLDOWN_MS.rate_limit_min), COOLDOWN_MS.rate_limit_max)
  }
  return null
}

function extractErrorCode(body) {
  const details = Array.isArray(body?.error?.details) ? body.error.details : []
  for (const item of details) {
    if (typeof item?.reason === 'string' && item.reason) return item.reason
  }
  const status = body?.error?.status
  if (typeof status === 'string' && status) return status
  return null
}

function classifyFailure({ provider, status = null, error = null, body = null, headers = null }) {
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
    return { reason: 'timeout', cooldownMs: 0, errorCode: 'TIMEOUT' }
  }
  if (status === 402) {
    return { reason: 'quota', cooldownMs: COOLDOWN_MS.quota, errorCode: 'HTTP_402' }
  }
  if (status === 429) {
    return { reason: 'rate_limit', cooldownMs: parseRetryAfterMs(headers) ?? COOLDOWN_MS.rate_limit_default, errorCode: 'HTTP_429' }
  }
  if (status === 401 || status === 403) {
    return { reason: 'auth', cooldownMs: COOLDOWN_MS.auth, errorCode: extractErrorCode(body) ?? `HTTP_${status}` }
  }
  if (status === 400 && provider === 'gemini') {
    const code = extractErrorCode(body)
    if (code === 'API_KEY_INVALID' || code === 'PERMISSION_DENIED') {
      return { reason: 'auth', cooldownMs: COOLDOWN_MS.auth, errorCode: code }
    }
    return { reason: 'request_invalid', cooldownMs: 0, errorCode: code ?? 'HTTP_400' }
  }
  if (status !== null && status >= 400 && status < 500) {
    return { reason: 'request_invalid', cooldownMs: 0, errorCode: extractErrorCode(body) ?? `HTTP_${status}` }
  }
  return { reason: 'server_error', cooldownMs: 0, errorCode: status ? `HTTP_${status}` : 'NETWORK_ERROR' }
}

function toGeminiQuestions(questions) {
  const mapped = {}
  for (const [id, q] of Object.entries(questions)) {
    if (q.type === 'noul') {
      // Gemini Decisions v1beta noul accepts only { type, instructions }; fold criteria into instructions to avoid HTTP 400 on unknown fields.
      const extra = []
      if (q.criteria?.true) extra.push(`Yes if: ${q.criteria.true}`)
      if (q.criteria?.false) extra.push(`No if: ${q.criteria.false}`)
      mapped[id] = {
        type: 'noul',
        instructions: extra.length ? `${q.instructions} (${extra.join(' / ')})` : q.instructions,
      }
    } else if (q.type === 'choice') {
      mapped[id] = {
        type: 'choice',
        instructions: q.instructions,
        criteria: q.criteria,
      }
    } else {
      throw failure('CONVERSATION_ROUTING_QUESTION_INVALID')
    }
  }
  return mapped
}

function buildRequest(provider, apiKey, state, questions, timeoutMs) {
  if (provider === 'typesafe') {
    return {
      url: TYPESAFE_ENDPOINT,
      options: {
        method: 'POST',
        signal: AbortSignal.timeout(timeoutMs),
        headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'jev-latest', state, questions }),
      },
    }
  }
  return {
    url: GEMINI_ENDPOINT,
    options: {
      method: 'POST',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'x-goog-api-key': apiKey, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gemini-decision-2',
        input: typeof state === 'string' ? state : JSON.stringify(state),
        questions: toGeminiQuestions(questions),
      }),
    },
  }
}

function normalizeAnswers(raw, questions) {
  const answers = raw?.answers
  if (!answers || typeof answers !== 'object') return null
  const out = {}
  for (const [id, q] of Object.entries(questions)) {
    const entry = answers[id]
    if (!entry || typeof entry !== 'object') return null
    if (q.type === 'noul') {
      if (typeof entry.noul !== 'number' || !Number.isFinite(entry.noul)) return null
      out[id] = { noul: entry.noul }
    } else if (q.type === 'choice') {
      if (typeof entry.choice !== 'string') return null
      out[id] = { choice: entry.choice }
    }
  }
  return out
}

export class ConversationRouting {
  #known = false
  #state = { enabled: false, epoch: 0 }
  #active = new Set()
  #providers = new Map()
  #runtime = {
    state: 'inactive',
    activeProvider: null,
    fallbackFrom: null,
    fallbackReason: null,
    cooldownUntil: null,
    lastErrorCode: null,
  }

  constructor({ read, fetcher = fetch, now = () => Date.now() }) {
    this.read = read
    this.fetcher = fetcher
    this.now = now
    for (const name of PROVIDERS) {
      this.#providers.set(name, { machine: createRunner(providerMachine), cooldownUntilMs: 0, timer: null })
    }
  }

  #resetProvider(name) {
    const entry = this.#providers.get(name)
    if (entry.timer) { clearTimeout(entry.timer); entry.timer = null }
    entry.cooldownUntilMs = 0
    entry.machine.send({ type: 'RESET' })
  }

  resetCooldown() {
    for (const name of PROVIDERS) this.#resetProvider(name)
    this.#runtime = {
      state: this.#state.enabled ? 'normal' : 'inactive',
      activeProvider: null,
      fallbackFrom: null,
      fallbackReason: null,
      cooldownUntil: null,
      lastErrorCode: null,
    }
  }

  #enterCooldown(name, cooldownMs) {
    if (cooldownMs <= 0) return
    const entry = this.#providers.get(name)
    if (entry.timer) clearTimeout(entry.timer)
    entry.cooldownUntilMs = this.now() + cooldownMs
    entry.machine.send({ type: 'COOLDOWN' })
    entry.timer = setTimeout(() => {
      if (this.#providers.get(name)?.cooldownUntilMs > 0 && this.now() >= entry.cooldownUntilMs) {
        entry.timer = null
        entry.machine.send({ type: 'TIMER_EXPIRED' })
      }
    }, cooldownMs)
    entry.timer.unref?.()
  }

  #availableForCall(name) {
    const entry = this.#providers.get(name)
    if (entry.machine.value === 'coolingDown' && this.now() >= entry.cooldownUntilMs) {
      if (entry.timer) { clearTimeout(entry.timer); entry.timer = null }
      entry.machine.send({ type: 'TIMER_EXPIRED' })
    }
    return entry.machine.value !== 'coolingDown'
  }

  #earliestCooldownIso(candidates) {
    let min = Infinity
    for (const name of candidates) {
      const entry = this.#providers.get(name)
      if (entry.machine.value === 'coolingDown' && entry.cooldownUntilMs > 0 && entry.cooldownUntilMs < min) {
        min = entry.cooldownUntilMs
      }
    }
    return Number.isFinite(min) ? new Date(min).toISOString() : null
  }

  changed(value) {
    validateChangedState(value)
    if (this.#known && (value.epoch < this.#state.epoch
      || value.epoch === this.#state.epoch && value.enabled !== this.#state.enabled))
      throw failure('CONVERSATION_ROUTING_STALE')
    const epochChanged = !this.#known || value.epoch !== this.#state.epoch
    if (epochChanged) {
      for (const reference of this.#active) {
        reference.valid = false
        reference.apiKey = null
        if (reference.providers) {
          reference.providers.typesafe.apiKey = null
          reference.providers.gemini.apiKey = null
        }
      }
      this.#state = { enabled: value.enabled, epoch: value.epoch }
      this.#known = true
    }
    if (epochChanged || value.resetCooldown === true) this.resetCooldown()
    return { applied: true, epoch: value.epoch }
  }

  snapshot() { return { ...this.#state } }

  readRoutingRuntime() {
    return { ...this.#runtime }
  }

  async withRouting(context, operation) {
    let raw = await this.read(context)
    let value = normalizeRead(raw)
    raw = null
    if (this.#known && (value.epoch < this.#state.epoch
      || value.epoch === this.#state.epoch && value.enabled !== this.#state.enabled)) {
      value = null
      throw failure('CONVERSATION_ROUTING_STALE')
    }
    if (!this.#known || value.epoch !== this.#state.epoch) {
      this.changed({ enabled: value.enabled, epoch: value.epoch })
    }
    const reference = { ...value, valid: true }
    value = null
    this.#active.add(reference)
    const check = () => {
      if (!reference.valid || reference.epoch !== this.#state.epoch || reference.enabled !== this.#state.enabled)
        throw failure('CONVERSATION_ROUTING_STALE')
    }
    const configuration = {
      enabled: reference.enabled,
      epoch: reference.epoch,
      priority: reference.priority,
      features: Object.freeze({ ...reference.features }),
      fetcher: (url, options) => {
        check()
        if (!reference.enabled || (!reference.apiKey && !reference.providers.gemini.apiKey && !reference.providers.typesafe.apiKey))
          throw failure('JEV_API_KEY_MISSING')
        if (!ALLOWED_ENDPOINTS.has(String(url))) throw failure('CONVERSATION_ROUTING_ENDPOINT_INVALID')
        return this.fetcher(url, options)
      },
    }
    Object.defineProperty(configuration, 'apiKey', { get: () => { check(); return reference.apiKey } })
    Object.defineProperty(configuration, 'providers', {
      get: () => {
        check()
        return {
          typesafe: { configured: reference.providers.typesafe.configured, apiKey: reference.providers.typesafe.apiKey },
          gemini: { configured: reference.providers.gemini.configured, apiKey: reference.providers.gemini.apiKey },
        }
      },
    })
    Object.freeze(configuration)
    try { return await operation(configuration) }
    finally {
      reference.apiKey = null
      reference.providers.typesafe.apiKey = null
      reference.providers.gemini.apiKey = null
      reference.valid = false
      this.#active.delete(reference)
    }
  }

  async roomEnabled(context) {
    return this.withRouting(context, config => Boolean(config.enabled && config.features.roomRouting))
  }

  async cloneOffloadEnabled(context) {
    return this.withRouting(context, config => Boolean(config.enabled && config.features.cloneOffload))
  }

  async decide(context, { state, questions, timeoutMs = DEFAULT_ROUTING_TIMEOUT_MS, feature = null }) {
    return this.withRouting(context, async config => {
      // A switched-off feature must not overwrite the status of the features in use.
      if (config.enabled && feature && !config.features[feature]) return { unavailable: true, reason: null, lastErrorCode: null }
      if (!config.enabled) {
        this.#runtime = { state: 'inactive', activeProvider: null, fallbackFrom: null, fallbackReason: null, cooldownUntil: null, lastErrorCode: null }
        return { unavailable: true, reason: null, lastErrorCode: null }
      }
      const order = [config.priority, ...PROVIDERS.filter(name => name !== config.priority)]
        .filter(name => config.providers[name].configured && config.providers[name].apiKey)
      if (!order.length) {
        this.#runtime = { state: 'inactive', activeProvider: null, fallbackFrom: null, fallbackReason: null, cooldownUntil: null, lastErrorCode: null }
        return { unavailable: true, reason: null, lastErrorCode: null }
      }
      const primary = order[0]
      let lastFailure = null
      let failedFrom = null
      for (const name of order) {
        if (!this.#availableForCall(name)) {
          failedFrom ??= name
          continue
        }
        const apiKey = config.providers[name].apiKey
        const { url, options } = buildRequest(name, apiKey, state, questions, timeoutMs)
        let response
        try {
          response = await config.fetcher(url, options)
        } catch (error) {
          if (error?.code === 'CONVERSATION_ROUTING_STALE') throw error
          lastFailure = classifyFailure({ provider: name, error })
          failedFrom ??= name
          continue
        }
        if (!response?.ok) {
          let body = null
          try { body = await response.json() } catch {}
          lastFailure = classifyFailure({ provider: name, status: response?.status ?? 500, body, headers: response?.headers })
          if (lastFailure.cooldownMs > 0) this.#enterCooldown(name, lastFailure.cooldownMs)
          failedFrom ??= name
          continue
        }
        let body = null
        try { body = await response.json() } catch {
          lastFailure = classifyFailure({ provider: name, status: 502 })
          failedFrom ??= name
          continue
        }
        const answers = normalizeAnswers(body, questions)
        if (!answers) {
          lastFailure = classifyFailure({ provider: name, status: 502 })
          failedFrom ??= name
          continue
        }
        const entry = this.#providers.get(name)
        entry.machine.send({ type: 'PROBE_OK' })
        // A late success of an earlier request must not end a cooldown that started meanwhile.
        if (entry.machine.value !== 'coolingDown') entry.cooldownUntilMs = 0
        const isFallback = name !== primary
        const cooldownUntil = isFallback ? this.#earliestCooldownIso([primary]) : null
        this.#runtime = {
          state: isFallback ? 'fallback' : 'normal',
          activeProvider: name,
          fallbackFrom: isFallback ? primary : null,
          fallbackReason: isFallback ? (lastFailure?.reason ?? this.#runtime.fallbackReason ?? null) : null,
          cooldownUntil,
          lastErrorCode: isFallback ? (lastFailure?.errorCode ?? this.#runtime.lastErrorCode ?? null) : null,
        }
        return { answers, provider: name, fallback: isFallback }
      }
      const cooldownUntil = this.#earliestCooldownIso(order)
      this.#runtime = {
        state: 'unavailable',
        activeProvider: null,
        fallbackFrom: failedFrom ?? primary,
        fallbackReason: lastFailure?.reason ?? this.#runtime.fallbackReason ?? null,
        cooldownUntil,
        lastErrorCode: lastFailure?.errorCode ?? this.#runtime.lastErrorCode ?? null,
      }
      return { unavailable: true, reason: lastFailure?.reason ?? this.#runtime.fallbackReason ?? null, lastErrorCode: lastFailure?.errorCode ?? null }
    })
  }
}
