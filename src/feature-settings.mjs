import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { isSupportedServerURL } from './server-address.mjs'
import { writeAtomic } from './json-file.mjs'
import { CLI_IDS } from './usage/harness-cli-notice.mjs'
import { message } from './usage/messages.mjs'
import { antigravityModelId } from './antigravity-model-id.mjs'

const features = [
  { id: 'routing', title: message('feature.routing.title'), fields: [{ key: 'apiKey', label: message('feature.routing.apiKey'), secret: true }] },
  // 2026-11-28: the bridge's bearer lives in the auth module (item http call-bridge-mcp-bellteam); BellTeam keeps the URL only.
  { id: 'callBridge', title: message('feature.callBridge.title'), fields: [{ key: 'url', label: message('feature.callBridge.url'), url: true }] },
  { id: 'cloudflare', title: 'Cloudflare Access', fields: [
    { key: 'teamDomain', label: message('feature.cloudflare.teamDomain'), domain: true }, { key: 'audience', label: 'Audience' },
    { key: 'publicUrl', label: message('feature.cloudflare.publicUrl'), url: true, optional: true },
  ] },
  { id: 'diagnostics', title: message('feature.diagnostics.title'), fields: [{ key: 'key', label: message('feature.diagnostics.key'), secret: true }] },
  { id: 'notifications', title: message('feature.notifications.title'), fields: [{ key: 'relayUrl', label: message('feature.notifications.relayUrl'), url: true }] },
  // a479: a plain switch, no fields; hidden until the Owner turns it on.
  { id: 'thinkingDisplay', title: message('feature.thinkingDisplay.title'), fields: [] },
  // docs/architecture/opencode-seat.md "The key": may an OpenCode seat run on the user's Gemini API key. The key has its own file
  // (keyFile): older versions refuse a settings.json with an unknown field but never open that file.
  { id: 'openCodeCredit', title: message('feature.openCodeCredit.title'), keyFile: 'opencode-key.json',
    fields: [{ key: 'apiKey', label: message('feature.openCodeCredit.apiKey'), secret: true, pattern: /^[\x21-\x7e]{1,512}$/u }],
    guide: { steps: [message('feature.openCodeCredit.guide.1'), message('feature.openCodeCredit.guide.2'), message('feature.openCodeCredit.guide.3'), message('feature.openCodeCredit.guide.4')],
      link: { label: message('feature.openCodeCredit.guide.link'), url: 'https://aistudio.google.com/apikey' } } },
]
// Features added after the first release; a stored file without them gains their disabled default.
const lateFeatures = ['thinkingDisplay', 'openCodeCredit']

export class FeatureSettingsError extends Error {
  constructor(code, status, message, cause) {
    super(message, cause ? { cause } : undefined)
    this.code = code
    this.status = status
  }
}

function definition(id) {
  const feature = features.find(item => item.id === id)
  if (!feature) throw new FeatureSettingsError('FEATURE_NOT_FOUND', 404, message('feature.notFound'))
  return feature
}

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function configured(feature, values) {
  return feature.fields.every(field => field.optional || Boolean(values[field.key].trim()))
}

function validateValues(feature, values) {
  if (!object(values) || Object.keys(values).some(key => !feature.fields.some(field => field.key === key))) {
    throw new FeatureSettingsError('FEATURE_INPUT_INVALID', 400, message('feature.inputMismatch'))
  }
  for (const [key, value] of Object.entries(values)) {
    const field = feature.fields.find(item => item.key === key)
    if (typeof value !== 'string' || value.includes('\0')) {
      throw new FeatureSettingsError('FEATURE_VALUE_INVALID', 400, message('feature.valueNotString'))
    }
    if (!value.trim()) continue
    if (field.pattern && !field.pattern.test(value)) throw new FeatureSettingsError('FEATURE_VALUE_INVALID', 400, message('feature.valueFormat', { label: field.label }))
    if (field.url || field.domain) {
      let url
      try { url = new URL(field.domain ? `https://${value}` : value) }
      catch { throw new FeatureSettingsError('FEATURE_VALUE_INVALID', 400, message('feature.valueFormat', { label: field.label })) }
      if (!['http:', 'https:'].includes(url.protocol) || !url.hostname
        || (feature.id === 'notifications' && !isSupportedServerURL(url))
        || (field.domain && url.hostname !== value.toLowerCase())) {
        throw new FeatureSettingsError('FEATURE_VALUE_INVALID', 400, message('feature.valueFormat', { label: field.label }))
      }
    }
  }
}

export const ROUTING_SETTINGS_SCHEMA = 'bellteam.routing-settings.v1'
export const ROUTING_CONFIG_SCHEMA = 'bellteam.routing-config.v1'
export const ROUTING_KEY_PATTERN = /^[\x21-\x7e]{1,512}$/u
export const ROUTING_PROVIDERS = Object.freeze(['typesafe', 'gemini'])
export const ROUTING_FALLBACK_REASONS = Object.freeze(['quota', 'rate_limit', 'auth', 'timeout', 'server_error'])
const ROUTING_STRUCTURED_KEYS = ['revision', 'typesafeApiKey', 'geminiApiKey', 'priority', 'features']
const ROUTING_LEGACY_KEYS = ['enabled', 'values']
const routingMessages = {
  ROUTING_INPUT_INVALID: message('routing.inputInvalid'),
  ROUTING_REVISION_CONFLICT: message('routing.revisionConflict'),
  ROUTING_KEY_REQUIRED: message('routing.keyRequired'),
  ROUTING_CONFIG_UNREADABLE: message('routing.configUnreadable'),
}
export function routingError(code, status = 400, routing = undefined) {
  const error = new FeatureSettingsError(code, status, routingMessages[code] ?? code)
  if (routing !== undefined) error.routing = routing
  return error
}
const routingKeyValueValid = value => typeof value === 'string' && !value.includes('\0')
  && (value.trim() === '' || ROUTING_KEY_PATTERN.test(value.trim()))
const switchesValid = (value, keys) => object(value) && Object.keys(value).length === keys.length
  && keys.every(key => typeof value[key] === 'boolean')
export function routingFeaturesValid(value) {
  return switchesValid(value, ['roomRouting', 'cloneOffload', 'connectionCheck'])
}
// connectionCheck is optional on input: apps that predate it send the two older switches only.
const routingInputFeaturesValid = value => switchesValid(value,
  ['roomRouting', 'cloneOffload', ...(object(value) && Object.hasOwn(value, 'connectionCheck') ? ['connectionCheck'] : [])])
export function routingInputValid(input) {
  if (!object(input)) return false
  const keys = Object.keys(input)
  const hasStructured = keys.some(key => ROUTING_STRUCTURED_KEYS.includes(key))
  const hasLegacy = keys.some(key => ROUTING_LEGACY_KEYS.includes(key) || key === 'secretRequestId')
  if (hasStructured && hasLegacy) return false
  if (hasStructured) {
    if (keys.some(key => !ROUTING_STRUCTURED_KEYS.includes(key))) return false
    if (typeof input.revision !== 'string' || !input.revision || input.revision.includes('\0')) return false
    if (!ROUTING_PROVIDERS.includes(input.priority) || !routingInputFeaturesValid(input.features)) return false
    if (Object.hasOwn(input, 'typesafeApiKey') && !routingKeyValueValid(input.typesafeApiKey)) return false
    if (Object.hasOwn(input, 'geminiApiKey') && !routingKeyValueValid(input.geminiApiKey)) return false
    return true
  }
  if (keys.some(key => !ROUTING_LEGACY_KEYS.includes(key))) return false
  if (Object.hasOwn(input, 'enabled') && typeof input.enabled !== 'boolean') return false
  if (Object.hasOwn(input, 'values')) {
    if (!object(input.values) || Object.keys(input.values).some(key => key !== 'apiKey')) return false
    if (Object.hasOwn(input.values, 'apiKey') && !routingKeyValueValid(input.values.apiKey)) return false
  }
  return true
}
export function routingPublicValid(value) {
  if (!object(value) || value.schema !== ROUTING_SETTINGS_SCHEMA) return false
  if (typeof value.revision !== 'string' || !value.revision) return false
  if (!ROUTING_PROVIDERS.includes(value.priority) || !routingFeaturesValid(value.features)) return false
  if (!object(value.providers) || Object.keys(value.providers).length !== 2) return false
  if (!object(value.providers.typesafe) || typeof value.providers.typesafe.configured !== 'boolean') return false
  if (!object(value.providers.gemini) || typeof value.providers.gemini.configured !== 'boolean') return false
  if (value.error !== null && (!object(value.error) || typeof value.error.code !== 'string' || typeof value.error.message !== 'string')) return false
  return Object.keys(value).every(key => ['schema', 'revision', 'providers', 'priority', 'features', 'runtime', 'error'].includes(key))
}
export function routingRuntimeConfigValid(value) {
  const providerValid = item => object(item) && Object.keys(item).length === 2
    && typeof item.configured === 'boolean'
    && (item.apiKey === null || typeof item.apiKey === 'string' && item.apiKey.length > 0 && !item.apiKey.includes('\0'))
  return object(value)
    && Object.keys(value).length === 5
    && Number.isSafeInteger(value.epoch) && value.epoch >= 0
    && ROUTING_PROVIDERS.includes(value.priority)
    && routingFeaturesValid(value.features)
    && typeof value.enabled === 'boolean'
    && object(value.providers) && Object.keys(value.providers).length === 2
    && providerValid(value.providers.typesafe) && providerValid(value.providers.gemini)
}

// The old single on/off: off turns every switch off; on turns room routing on, and connectionCheck too when all were off.
function legacyRoutingFeatures(features, enabled) {
  if (enabled === false) return { roomRouting: false, cloneOffload: false, connectionCheck: false }
  if (enabled !== true) return { ...features }
  return { ...features, roomRouting: true, connectionCheck: features.connectionCheck || !Object.values(features).some(Boolean) }
}

export class FeatureSettings {
  constructor({ root, environment = process.env, onChange = async () => {} }) {
    this.root = root
    this.path = join(root, 'shared/tools/bellteam-settings/settings.json')
    this.routingConfigPath = join(dirname(this.path), 'routing-config.json')
    this.routingGeminiKeyPath = join(dirname(this.path), 'routing-gemini-key.json')
    this.environment = environment
    this.onChange = onChange
    this.errors = new Map()
    this.routingEpoch = 0
    this.routingConfig = { revision: '', priority: 'typesafe', features: { roomRouting: false, cloneOffload: false, connectionCheck: false } }
    this.routingGeminiKey = { apiKey: '', revision: '' }
    this.settings = Object.fromEntries(features.map(feature => [feature.id, {
      enabled: false, ...Object.fromEntries(feature.fields.map(field => [field.key, ''])),
    }]))
    this.pending = Promise.resolve()
  }

  async initialize({ readOnly = false } = {}) {
    const openCodeKey = await this.readKey(definition('openCodeCredit'))
    if (openCodeKey.error) this.setError('openCodeCredit', openCodeKey.error)
    // On without a key reads as off (never an unreadable settings file).
    const withKey = settings => ({ ...settings, openCodeCredit: { enabled: settings.openCodeCredit.enabled && Boolean(openCodeKey.apiKey),
      apiKey: openCodeKey.apiKey, revision: openCodeKey.revision } })
    let text
    try { text = await readFile(this.path, 'utf8') }
    catch (error) { if (error.code !== 'ENOENT') throw error }
    if (text !== undefined) {
      try {
        const settings = JSON.parse(text)
        if (!object(settings)) throw new Error('FEATURE_SETTINGS_SHAPE')
        // a487n: Web push is gone (the browser version is abolished); an entry written by an older version is dropped.
        const droppedWebPush = Object.hasOwn(settings, 'webPush')
        delete settings.webPush
        // 2026-11-27: the Settings 1Password feature is gone; an entry written by an older version is dropped.
        const droppedOnePassword = Object.hasOwn(settings, 'onePassword')
        let switchedOffNotifications = false
        delete settings.onePassword
        // 2026-11-28: a bridge token an older version stored is dropped (the file is rewritten without it).
        const droppedBridgeToken = object(settings.callBridge) && Object.hasOwn(settings.callBridge, 'token')
        if (droppedBridgeToken) delete settings.callBridge.token
        const missing = features.filter(feature => !Object.hasOwn(settings, feature.id))
        if (missing.some(feature => !lateFeatures.includes(feature.id))) throw new Error('FEATURE_SETTINGS_SHAPE')
        const expected = features.filter(feature => Object.hasOwn(settings, feature.id))
        if (Object.keys(settings).length !== expected.length) throw new Error('FEATURE_SETTINGS_SHAPE')
        for (const feature of expected) {
          const entry = settings[feature.id]
          if (!object(entry) || typeof entry.enabled !== 'boolean') throw new Error('FEATURE_SETTINGS_SHAPE')
          const { enabled, ...values } = entry
          if (Object.keys(values).length !== (feature.keyFile ? 0 : feature.fields.length)) throw new Error('FEATURE_SETTINGS_SHAPE')
          if (feature.keyFile) continue
          validateValues(feature, values)
          if (enabled && !configured(feature, values)) {
            // 2026-11-27: "on with no relay URL" was the old direct-send state (an apns/config.json beside it); there is no direct send now, so it becomes off instead of a broken settings file.
            if (feature.id !== 'notifications') throw new Error('FEATURE_SETTINGS_UNCONFIGURED')
            entry.enabled = false
            switchedOffNotifications = true
          }
        }
        this.settings = withKey({ ...settings, ...Object.fromEntries(missing.map(feature => [feature.id, {
          enabled: false, ...Object.fromEntries(feature.fields.map(field => [field.key, ''])) }])) })
        if ((missing.some(feature => feature.id !== 'openCodeCredit') || droppedWebPush || droppedOnePassword || droppedBridgeToken || switchedOffNotifications) && !readOnly) await this.save(this.settings)
      } catch (cause) {
        throw new FeatureSettingsError('FEATURE_SETTINGS_INVALID', 500, message('feature.settingsUnreadable'), cause)
      }
      await this.initializeRoutingState()
      return this.list()
    }
    if (readOnly) throw new FeatureSettingsError('FEATURE_SETTINGS_MISSING', 503, message('feature.settingsMissing'))
    const assignments = [
      ['routing', 'apiKey', 'TYPESAFE_API_KEY'], ['callBridge', 'url', 'BELLTEAM_CALL_BRIDGE_MCP_URL'],
      ['cloudflare', 'teamDomain', 'BELLTEAM_CF_TEAM_DOMAIN'], ['cloudflare', 'audience', 'BELLTEAM_CF_AUD'],
      ['diagnostics', 'key', 'BELLTEAM_BUGHUB_KEY'],
    ]
    for (const [id, key, name] of assignments) this.settings[id][key] = this.environment[name] ?? ''
    for (const feature of features) {
      if (feature.keyFile) continue
      const { enabled, ...values } = this.settings[feature.id]
      validateValues(feature, values)
      this.settings[feature.id].enabled = feature.fields.length > 0 && configured(feature, values)
    }
    this.settings = withKey(this.settings)
    await this.initializeRoutingState()
    await this.save(this.settings)
    return this.list()
  }

  // Load sidecar files for unified routing AI; memoize the initial revision once when routing-config.json is ENOENT (C6).
  async initializeRoutingState() {
    const geminiKey = await this.readRoutingKeyFile(this.routingGeminiKeyPath)
    if (geminiKey.error) this.setError('routing', geminiKey.error)
    this.routingGeminiKey = { apiKey: geminiKey.apiKey, revision: geminiKey.revision }
    const migrated = {
      revision: this.routingConfig.revision || randomUUID(),
      priority: 'typesafe',
      features: { roomRouting: Boolean(this.settings.routing.enabled), cloneOffload: false, connectionCheck: Boolean(this.settings.routing.enabled) },
    }
    try {
      const saved = JSON.parse(await readFile(this.routingConfigPath, 'utf8'))
      if (saved?.schema !== ROUTING_CONFIG_SCHEMA || typeof saved.revision !== 'string' || !saved.revision
        || !ROUTING_PROVIDERS.includes(saved.priority) || !switchesValid(saved.features, ['roomRouting', 'cloneOffload'])
        || saved.connectionCheck !== undefined && typeof saved.connectionCheck !== 'boolean') {
        throw new Error('ROUTING_CONFIG_SHAPE')
      }
      const { roomRouting, cloneOffload } = saved.features
      this.routingConfig = { revision: saved.revision, priority: saved.priority,
        features: { roomRouting, cloneOffload, connectionCheck: saved.connectionCheck ?? (roomRouting || cloneOffload) } }
    } catch (error) {
      this.routingConfig = migrated
      if (error.code !== 'ENOENT') this.setError('routing', { code: 'ROUTING_CONFIG_UNREADABLE' })
    }
  }

  async readRoutingKeyFile(path) {
    const none = { apiKey: '', revision: '' }
    try {
      const saved = JSON.parse(await readFile(path, 'utf8'))
      if (!ROUTING_KEY_PATTERN.test(saved?.apiKey) || typeof saved.revision !== 'string' || !saved.revision) throw new Error('FEATURE_KEY_SHAPE')
      return { apiKey: saved.apiKey, revision: saved.revision }
    } catch (error) {
      return error.code === 'ENOENT' ? none : { ...none, error: { code: 'FEATURE_KEY_UNREADABLE' } }
    }
  }

  routingHasAnyKey(settings = this.settings, geminiKey = this.routingGeminiKey) {
    return Boolean(settings.routing.apiKey.trim() || geminiKey.apiKey.trim())
  }

  routingEffectiveEnabled(settings = this.settings, config = this.routingConfig, geminiKey = this.routingGeminiKey) {
    return this.routingHasAnyKey(settings, geminiKey) && Object.values(config.features).some(Boolean)
  }

  routingPublic() {
    if (!this.routingConfig.revision) this.routingConfig.revision = randomUUID()
    return {
      schema: ROUTING_SETTINGS_SCHEMA,
      revision: this.routingConfig.revision,
      providers: {
        typesafe: { configured: Boolean(this.settings.routing.apiKey.trim()) },
        gemini: { configured: Boolean(this.routingGeminiKey.apiKey.trim()) },
      },
      priority: this.routingConfig.priority,
      features: { ...this.routingConfig.features },
      error: this.errors.get('routing') ?? null,
    }
  }

  routingRuntimeConfig() {
    const enabled = this.routingEffectiveEnabled()
    const typesafeKey = this.settings.routing.apiKey.trim()
    const geminiKey = this.routingGeminiKey.apiKey.trim()
    return {
      enabled,
      epoch: this.routingEpoch,
      priority: this.routingConfig.priority,
      features: { ...this.routingConfig.features },
      providers: {
        typesafe: { configured: Boolean(typesafeKey), apiKey: enabled && typesafeKey ? typesafeKey : null },
        gemini: { configured: Boolean(geminiKey), apiKey: enabled && geminiKey ? geminiKey : null },
      },
    }
  }

  list() {
    return features.map(feature => {
      const values = this.settings[feature.id]
      if (feature.id === 'routing') {
        const hasAnyKey = this.routingHasAnyKey()
        const enabled = this.routingEffectiveEnabled()
        return {
          id: feature.id, title: feature.title, enabled,
          status: !hasAnyKey ? 'unconfigured' : enabled ? 'enabled' : 'disabled',
          ...(this.errors.has(feature.id) ? { error: this.errors.get(feature.id) } : {}),
          fields: feature.fields.map(field => ({
            key: field.key, label: field.label, secret: field.secret === true,
            value: '', configured: Boolean(values[field.key].trim()),
            required: false,
          })),
        }
      }
      return {
        id: feature.id, title: feature.title, enabled: values.enabled,
        status: !configured(feature, values) ? 'unconfigured' : values.enabled ? 'enabled' : 'disabled',
        ...(this.errors.has(feature.id) ? { error: this.errors.get(feature.id) } : {}),
        ...(feature.guide ? { guide: feature.guide } : {}),
        fields: feature.fields.map(field => ({
          key: field.key, label: field.label, secret: field.secret === true,
          value: field.secret ? '' : values[field.key], configured: Boolean(values[field.key].trim()),
          required: !field.optional,
        })),
      }
    })
  }

  configuration(id) {
    definition(id)
    // settings.routing.enabled is the on-disk rollback value; readers get the effective one.
    return id === 'routing' ? { ...this.settings[id], enabled: this.routingEffectiveEnabled() } : { ...this.settings[id] }
  }

  routingState() {
    return { enabled: this.routingEffectiveEnabled(), epoch: this.routingEpoch }
  }

  setError(id, error) {
    definition(id)
    // recovered: the apply that failed worked on a retry; drop only that same error, a newer or different one stays.
    if (error?.recovered) { if (this.errors.get(id)?.code === error.code) this.errors.delete(id) }
    else if (!error) this.errors.delete(id)
    else this.errors.set(id, { code: /^[A-Z_0-9]+$/u.test(error.code ?? '') ? error.code : 'FEATURE_APPLY_FAILED', message: message('feature.applyFailed') })
  }

  update(id, input, { secretRequests, botId, allowSecretValues = false } = {}) {
    const run = async () => {
      const feature = definition(id)
      if (!object(input) || Object.keys(input).some(key => !['enabled', 'values', 'secretRequestId'].includes(key))
        || (input.enabled !== undefined && typeof input.enabled !== 'boolean')) {
        throw new FeatureSettingsError('FEATURE_INPUT_INVALID', 400, message('feature.changeFormat'))
      }
      const values = input.values === undefined ? {} : { ...input.values }
      if (input.values !== undefined && !object(input.values)) throw new FeatureSettingsError('FEATURE_INPUT_INVALID', 400, message('feature.valuesFormat'))
      // Spaces and line ends around a pasted key are removed first.
      if (feature.keyFile && typeof values.apiKey === 'string') values.apiKey = values.apiKey.trim()
      validateValues(feature, values)
      const secret = feature.fields.find(field => field.secret)
      if (!allowSecretValues && feature.fields.some(field => field.secret && Object.hasOwn(values, field.key))) {
        throw new FeatureSettingsError('FEATURE_SECRET_VALUE_FORBIDDEN', 400, message('feature.secretForbidden'))
      }
      if (input.secretRequestId !== undefined) {
        if (!secret || Object.hasOwn(values, secret.key) || typeof input.secretRequestId !== 'string'
          || !input.secretRequestId || typeof botId !== 'string' || !botId || !secretRequests?.get) {
          throw new FeatureSettingsError('FEATURE_SECRET_REQUEST_INVALID', 400, message('feature.secretRequestRequired'))
        }
        try {
          const request = secretRequests.get(input.secretRequestId)
          if (request.toolId !== 'bellteam-settings' || request.botId !== botId || request.status !== 'submitted'
            || !secretRequests.resolveValue && (typeof request.path !== 'string' || !request.path)) throw new Error('FEATURE_SECRET_REQUEST_NOT_SUBMITTED')
          values[secret.key] = secretRequests.resolveValue ? await secretRequests.resolveValue(request.id) : await readFile(request.path, 'utf8')
          if (!values[secret.key].trim()) throw new Error('FEATURE_SECRET_VALUE_EMPTY')
          validateValues(feature, values)
        } catch (cause) {
          throw new FeatureSettingsError('FEATURE_SECRET_REQUEST_INVALID', 400, message('feature.secretRequestUnreadable'), cause)
        }
      }
      const next = { ...this.settings[id], ...values, enabled: input.enabled ?? this.settings[id].enabled }
      if (next.enabled && !configured(feature, next)) {
        throw new FeatureSettingsError('FEATURE_UNCONFIGURED', 400, message('feature.unconfigured'))
      }
      const settings = { ...this.settings, [id]: next }
      if (feature.keyFile && Object.hasOwn(values, 'apiKey')) {
        next.revision = next.apiKey ? randomUUID() : ''
        await this.saveKey(feature, next, () => this.save(settings))
      } else await this.save(settings)
      this.settings = settings
      if (id === 'routing') {
        const nextFeatures = legacyRoutingFeatures(this.routingConfig.features, input.enabled)
        this.routingConfig = { ...this.routingConfig, revision: this.routingConfig.revision || randomUUID(), features: nextFeatures }
        this.routingEpoch += 1
      }
      this.setError(id, null)
      try { await this.onChange(id, this.configuration(id)) }
      catch (cause) {
        this.setError(id, cause)
        throw new FeatureSettingsError('FEATURE_APPLY_FAILED', 500, message('feature.applyFailedShort'), cause)
      }
      return this.list().find(item => item.id === id)
    }
    const result = this.pending.then(run, run)
    this.pending = result
    return result
  }

  updateRouting(input) {
    const run = async () => {
      if (!routingInputValid(input)) throw routingError('ROUTING_INPUT_INVALID', 400)
      if (!this.routingConfig.revision) this.routingConfig.revision = randomUUID()
      const structured = Object.hasOwn(input, 'revision')
      if (structured && input.revision !== this.routingConfig.revision) {
        throw routingError('ROUTING_REVISION_CONFLICT', 409, this.routingPublic())
      }
      let nextTypesafeKey = this.settings.routing.apiKey.trim()
      let nextGeminiKey = this.routingGeminiKey.apiKey.trim()
      let nextPriority = this.routingConfig.priority
      let nextFeatures = { ...this.routingConfig.features }
      if (structured) {
        if (Object.hasOwn(input, 'typesafeApiKey')) nextTypesafeKey = input.typesafeApiKey.trim()
        if (Object.hasOwn(input, 'geminiApiKey')) nextGeminiKey = input.geminiApiKey.trim()
        nextPriority = input.priority
        nextFeatures = { ...nextFeatures, ...input.features }
      } else {
        if (input.values && Object.hasOwn(input.values, 'apiKey')) nextTypesafeKey = input.values.apiKey.trim()
        nextFeatures = legacyRoutingFeatures(nextFeatures, input.enabled)
      }
      const hasAnyKey = Boolean(nextTypesafeKey || nextGeminiKey)
      const firstKey = !this.routingHasAnyKey() && hasAnyKey
      if (!Object.hasOwn(input.features ?? {}, 'connectionCheck')) {
        if (structured && !nextFeatures.roomRouting && !nextFeatures.cloneOffload) nextFeatures.connectionCheck = false
        else if (firstKey && nextFeatures.roomRouting) nextFeatures.connectionCheck = true
      }
      if ((nextFeatures.roomRouting || nextFeatures.cloneOffload) && !hasAnyKey) {
        throw routingError('ROUTING_KEY_REQUIRED', 400)
      }
      const nextGeminiRecord = nextGeminiKey === this.routingGeminiKey.apiKey.trim()
        ? this.routingGeminiKey
        : { apiKey: nextGeminiKey, revision: nextGeminiKey ? randomUUID() : '' }
      const nextConfig = { revision: randomUUID(), priority: nextPriority, features: nextFeatures }
      const { connectionCheck, ...diskFeatures } = nextFeatures
      // connectionCheck stays out of both older shapes: an older reader rejects a third feature and must not see it as room routing.
      const diskEnabled = Boolean(nextTypesafeKey) && (nextFeatures.roomRouting || nextFeatures.cloneOffload)
      const nextSettings = { ...this.settings, routing: { enabled: diskEnabled, apiKey: nextTypesafeKey } }
      const geminiChanged = nextGeminiRecord !== this.routingGeminiKey
      const readPrev = async file => {
        try { return await readFile(file, 'utf8') }
        catch (error) { return error.code === 'ENOENT' ? null : undefined }
      }
      const restorePrev = async (file, previous) => {
        if (previous === null) await rm(file, { force: true })
        else if (previous !== undefined) await writeFile(file, previous, { mode: 0o600 })
      }
      const prevGemini = geminiChanged ? await readPrev(this.routingGeminiKeyPath) : undefined
      const prevConfig = await readPrev(this.routingConfigPath)
      await mkdir(dirname(this.path), { recursive: true, mode: 0o700 })
      if (geminiChanged) {
        if (nextGeminiRecord.apiKey) await writeAtomic(this.routingGeminiKeyPath, nextGeminiRecord)
        else await rm(this.routingGeminiKeyPath, { force: true })
      }
      try {
        await writeAtomic(this.routingConfigPath, { schema: ROUTING_CONFIG_SCHEMA, ...nextConfig, features: diskFeatures, connectionCheck })
        try {
          await this.save(nextSettings)
        } catch (error) {
          await restorePrev(this.routingConfigPath, prevConfig)
          throw error
        }
      } catch (error) {
        if (geminiChanged) await restorePrev(this.routingGeminiKeyPath, prevGemini)
        throw error
      }
      this.routingGeminiKey = nextGeminiRecord
      this.routingConfig = nextConfig
      this.settings = nextSettings
      this.routingEpoch += 1
      this.setError('routing', null)
      try { await this.onChange('routing', this.configuration('routing')) }
      catch (cause) {
        this.setError('routing', cause)
        throw new FeatureSettingsError('FEATURE_APPLY_FAILED', 500, message('feature.applyFailedShort'), cause)
      }
      return { routing: this.routingPublic(), setting: this.list().find(item => item.id === 'routing') }
    }
    const result = this.pending.then(run, run)
    this.pending = result
    return result
  }

  keyPath(feature) { return join(dirname(this.path), feature.keyFile) }

  // A missing file means no key; an unreadable one means no key plus the setting's error.
  async readKey(feature) {
    const none = { apiKey: '', revision: '' }
    try {
      const saved = JSON.parse(await readFile(this.keyPath(feature), 'utf8'))
      if (!feature.fields[0].pattern.test(saved?.apiKey) || typeof saved.revision !== 'string' || !saved.revision) throw new Error('FEATURE_KEY_SHAPE')
      return { apiKey: saved.apiKey, revision: saved.revision }
    } catch (error) {
      return error.code === 'ENOENT' ? none : { ...none, error: { code: 'FEATURE_KEY_UNREADABLE' } }
    }
  }

  // The key file is written before settings.json; if that second write fails, the old key file is put back.
  async saveKey(feature, { apiKey, revision }, save) {
    const path = this.keyPath(feature)
    let previous
    try { previous = await readFile(path, 'utf8') }
    catch (error) { previous = error.code === 'ENOENT' ? null : undefined }
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    if (apiKey) await writeAtomic(path, { apiKey, revision })
    else await rm(path, { force: true })
    try { await save() }
    catch (error) {
      if (previous === null) await rm(path, { force: true })
      else if (previous !== undefined) await writeFile(path, previous, { mode: 0o600 })
      throw error
    }
  }

  async save(settings) {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 })
    // An older server refuses a stored id it does not know, so the switch is on disk only while it is on: turning it off is the rollback step.
    // On disk, routing.enabled stays false when the TypeSafe key is empty so a rolled-back server never throws FEATURE_SETTINGS_UNCONFIGURED.
    const { openCodeCredit, routing, ...rest } = settings
    const safeRouting = routing ? { ...routing, enabled: Boolean(routing.apiKey.trim()) && routing.enabled } : routing
    const payload = { ...rest, ...(routing ? { routing: safeRouting } : {}), ...(openCodeCredit?.enabled ? { openCodeCredit: { enabled: true } } : {}) }
    await writeFile(`${this.path}.tmp`, JSON.stringify(payload) + '\n', { mode: 0o600 })
    await chmod(`${this.path}.tmp`, 0o600)
    await rename(`${this.path}.tmp`, this.path)
  }
}


const fallbackSchema = 'bellteam.rate-limit-fallback.v1'
const fallbackMessages = {
  RATE_LIMIT_FALLBACK_INPUT_INVALID: message('fallback.inputInvalid'),
  RATE_LIMIT_FALLBACK_DUPLICATE_HOME: message('fallback.duplicateHome'),
  RATE_LIMIT_FALLBACK_REVISION_CONFLICT: message('fallback.revisionConflict'),
  RATE_LIMIT_FALLBACK_UNAVAILABLE: message('fallback.unavailable'),
  RATE_LIMIT_FALLBACK_OWNER_REQUIRED: message('settings.ownerRequired'),
  RATE_LIMIT_FALLBACK_STATE_INVALID: message('fallback.stateInvalid'),
  RATE_LIMIT_FALLBACK_STATE_FAILED: message('fallback.stateFailed'),
}
export const rateLimitFallbackError = (code, status = 400) => new FeatureSettingsError(code, status, fallbackMessages[code] ?? code)

const fallbackRevision = value => value === null || typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value)
const fallbackText = (value, max) => typeof value === 'string' && value.length > 0 && [...value].length <= max
  && value.trim() === value && !/\p{Cc}/u.test(value)

function fallbackPatternsValid(patterns) {
  return Array.isArray(patterns) && patterns.length <= 10 && patterns.every(pattern => object(pattern)
    && Object.keys(pattern).length === 1 && Object.hasOwn(pattern, 'steps')
    && Array.isArray(pattern.steps) && pattern.steps.length >= 1 && pattern.steps.length <= 5
    && pattern.steps.every((step, index) => object(step) && Object.hasOwn(step, 'harness') && Object.hasOwn(step, 'model')
      && Object.keys(step).every(key => ['harness', 'model', 'reasoningEffort'].includes(key))
      // gemini-web is a home only; the Owner HTTP entrance also gates it to the developer distribution.
      && (CLI_IDS.includes(step.harness) || step.harness === 'opencode' || index === 0 && step.harness === 'gemini-web') && fallbackText(step.model, 200)
      && (!Object.hasOwn(step, 'reasoningEffort') || fallbackText(step.reasoningEffort, 50))))
}

const sameFallbackHome = (previous, home) => previous.harness === home.harness && previous.model === home.model
  && (previous.reasoningEffort === undefined || home.reasoningEffort === undefined || previous.reasoningEffort === home.reasoningEffort)

function overlappingFallbackHome(patterns) {
  return patterns.some(({ steps: [home] }, index) => patterns.slice(0, index).some(({ steps: [previous] }) => sameFallbackHome(previous, home)))
}

// limit-wait.md "Part 1": an old Antigravity `<family>-<effort>` name is read as that pair.
export function canonicalFallbackPatterns(patterns) {
  return patterns.map(({ steps }) => ({ steps: steps.map(step => {
    if (step.harness !== 'antigravity') return step
    const { model, reasoningEffort } = antigravityModelId(step.model, step.reasoningEffort)
    return { harness: step.harness, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) }
  }) }))
}

export function rateLimitFallbackInputValid(input) {
  return object(input) && Object.keys(input).length === 2 && Object.hasOwn(input, 'expectedRevision') && Object.hasOwn(input, 'patterns')
    && fallbackRevision(input.expectedRevision) && fallbackPatternsValid(input.patterns)
}

export function rateLimitFallbackRecordValid(record) {
  return object(record) && Object.keys(record).length === 2 && Object.hasOwn(record, 'revision') && Object.hasOwn(record, 'patterns')
    && fallbackRevision(record.revision) && fallbackPatternsValid(record.patterns)
    && (record.revision !== null || record.patterns.length === 0) && !overlappingFallbackHome(record.patterns)
}

export class RateLimitFallbackSettings {
  constructor({ root }) {
    this.path = join(root, 'shared/tools/bellteam-settings/rate-limit-fallback.json')
    this.record = { revision: null, patterns: [] }
    this.error = null
    this.pending = Promise.resolve()
  }

  async initialize() {
    let saved
    try { saved = JSON.parse(await readFile(this.path, 'utf8')) }
    catch (error) {
      if (error.code !== 'ENOENT') this.error = rateLimitFallbackError(error instanceof SyntaxError
        ? 'RATE_LIMIT_FALLBACK_STATE_INVALID' : 'RATE_LIMIT_FALLBACK_STATE_FAILED', 500)
      return
    }
    const { schema, ...record } = saved ?? {}
    if (schema !== fallbackSchema || !rateLimitFallbackRecordValid(record) || record.revision === null) {
      this.error = rateLimitFallbackError('RATE_LIMIT_FALLBACK_STATE_INVALID', 500)
      return
    }
    // A file saved with both spellings of one home still loads: the first of the two lists wins.
    const patterns = canonicalFallbackPatterns(record.patterns)
    const kept = []
    for (const pattern of patterns) if (!kept.some(({ steps: [previous] }) => sameFallbackHome(previous, pattern.steps[0]))) kept.push(pattern)
    this.record = { ...record, patterns: kept }
  }

  configuration() {
    if (this.error) throw this.error
    return structuredClone(this.record)
  }

  update(input) {
    const run = async () => {
      if (!rateLimitFallbackInputValid(input)) throw rateLimitFallbackError('RATE_LIMIT_FALLBACK_INPUT_INVALID')
      const patterns = canonicalFallbackPatterns(input.patterns)
      if (overlappingFallbackHome(patterns)) throw rateLimitFallbackError('RATE_LIMIT_FALLBACK_DUPLICATE_HOME')
      const current = this.configuration()
      if (input.expectedRevision !== current.revision) throw rateLimitFallbackError('RATE_LIMIT_FALLBACK_REVISION_CONFLICT', 409)
      if (isDeepStrictEqual(patterns, current.patterns)) return current
      const record = { revision: randomUUID(), patterns: structuredClone(patterns) }
      try {
        await mkdir(dirname(this.path), { recursive: true, mode: 0o700 })
        await writeAtomic(this.path, { schema: fallbackSchema, ...record })
      } catch { throw rateLimitFallbackError('RATE_LIMIT_FALLBACK_STATE_FAILED', 500) }
      this.record = record
      return this.configuration()
    }
    const result = this.pending.then(run, run)
    this.pending = result
    return result
  }
}
