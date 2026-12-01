import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { isSupportedServerURL } from './server-address.mjs'
import { writeAtomic } from './json-file.mjs'
import { CLI_IDS } from './usage/harness-cli-notice.mjs'

const features = [
  { id: 'routing', title: 'AIによるルーム応答の振り分け', fields: [{ key: 'apiKey', label: 'TypeSafe APIキー', secret: true }] },
  // 2026-11-28: the bridge's bearer lives in the auth module (item http call-bridge-mcp-bellteam); BellTeam keeps the URL only.
  { id: 'callBridge', title: '通話ブリッジ', fields: [{ key: 'url', label: 'MCP接続先URL', url: true }] },
  { id: 'cloudflare', title: 'Cloudflare Access', fields: [
    { key: 'teamDomain', label: 'チームドメイン', domain: true }, { key: 'audience', label: 'Audience' },
    { key: 'publicUrl', label: '公開URL', url: true, optional: true },
  ] },
  { id: 'diagnostics', title: '診断情報の連携', fields: [{ key: 'key', label: 'BugHubの合鍵', secret: true }] },
  { id: 'notifications', title: 'プッシュ通知', fields: [{ key: 'relayUrl', label: '通知中継URL', url: true }] },
  // a479: a plain switch, no fields; hidden until the Owner turns it on.
  { id: 'thinkingDisplay', title: 'AIの考えの表示', fields: [] },
]
// Features added after the first release; a stored file without them gains their disabled default.
const lateFeatures = ['thinkingDisplay']

export class FeatureSettingsError extends Error {
  constructor(code, status, message, cause) {
    super(message, cause ? { cause } : undefined)
    this.code = code
    this.status = status
  }
}

function definition(id) {
  const feature = features.find(item => item.id === id)
  if (!feature) throw new FeatureSettingsError('FEATURE_NOT_FOUND', 404, '設定項目が見つかりません。')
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
    throw new FeatureSettingsError('FEATURE_INPUT_INVALID', 400, '設定の項目が一致しません。')
  }
  for (const [key, value] of Object.entries(values)) {
    const field = feature.fields.find(item => item.key === key)
    if (typeof value !== 'string' || value.includes('\0')) {
      throw new FeatureSettingsError('FEATURE_VALUE_INVALID', 400, '設定値は文字列で入力してください。')
    }
    if (!value.trim()) continue
    if (field.url || field.domain) {
      let url
      try { url = new URL(field.domain ? `https://${value}` : value) }
      catch { throw new FeatureSettingsError('FEATURE_VALUE_INVALID', 400, `${field.label}の形式が正しくありません。`) }
      if (!['http:', 'https:'].includes(url.protocol) || !url.hostname
        || (feature.id === 'notifications' && !isSupportedServerURL(url))
        || (field.domain && url.hostname !== value.toLowerCase())) {
        throw new FeatureSettingsError('FEATURE_VALUE_INVALID', 400, `${field.label}の形式が正しくありません。`)
      }
    }
  }
}

export class FeatureSettings {
  constructor({ root, environment = process.env, onChange = async () => {} }) {
    this.root = root
    this.path = join(root, 'shared/tools/bellteam-settings/settings.json')
    this.environment = environment
    this.onChange = onChange
    this.errors = new Map()
    this.routingEpoch = 0
    this.settings = Object.fromEntries(features.map(feature => [feature.id, {
      enabled: false, ...Object.fromEntries(feature.fields.map(field => [field.key, ''])),
    }]))
    this.pending = Promise.resolve()
  }

  async initialize({ readOnly = false } = {}) {
    let text
    try { text = await readFile(this.path, 'utf8') }
    catch (error) { if (error.code !== 'ENOENT') throw error }
    if (text !== undefined) {
      try {
        const settings = JSON.parse(text)
        if (!object(settings)) throw new Error('設定項目が一致しません。')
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
        if (missing.some(feature => !lateFeatures.includes(feature.id))) throw new Error('設定項目が一致しません。')
        const expected = features.filter(feature => Object.hasOwn(settings, feature.id))
        if (Object.keys(settings).length !== expected.length) throw new Error('設定項目が一致しません。')
        for (const feature of expected) {
          const entry = settings[feature.id]
          if (!object(entry) || typeof entry.enabled !== 'boolean') throw new Error('設定の形式が一致しません。')
          const { enabled, ...values } = entry
          if (Object.keys(values).length !== feature.fields.length) throw new Error('設定項目が一致しません。')
          validateValues(feature, values)
          if (enabled && !configured(feature, values)) {
            // 2026-11-27: "on with no relay URL" was the old direct-send state (an apns/config.json beside it); there is no direct send now, so it becomes off instead of a broken settings file.
            if (feature.id !== 'notifications') throw new Error('有効な設定に必要な値がありません。')
            entry.enabled = false
            switchedOffNotifications = true
          }
        }
        this.settings = { ...settings, ...Object.fromEntries(missing.map(feature => [feature.id, {
          enabled: false, ...Object.fromEntries(feature.fields.map(field => [field.key, ''])) }])) }
        if ((missing.length || droppedWebPush || droppedOnePassword || droppedBridgeToken || switchedOffNotifications) && !readOnly) await this.save(this.settings)
      } catch (cause) {
        throw new FeatureSettingsError('FEATURE_SETTINGS_INVALID', 500, '保存済みの設定を読み取れません。', cause)
      }
      return this.list()
    }
    if (readOnly) throw new FeatureSettingsError('FEATURE_SETTINGS_MISSING', 503, '保存済みの設定がありません。')
    const assignments = [
      ['routing', 'apiKey', 'TYPESAFE_API_KEY'], ['callBridge', 'url', 'BELLTEAM_CALL_BRIDGE_MCP_URL'],
      ['cloudflare', 'teamDomain', 'BELLTEAM_CF_TEAM_DOMAIN'], ['cloudflare', 'audience', 'BELLTEAM_CF_AUD'],
      ['diagnostics', 'key', 'BELLTEAM_BUGHUB_KEY'],
    ]
    for (const [id, key, name] of assignments) this.settings[id][key] = this.environment[name] ?? ''
    for (const feature of features) {
      const { enabled, ...values } = this.settings[feature.id]
      validateValues(feature, values)
      this.settings[feature.id].enabled = feature.fields.length > 0 && configured(feature, values)
    }
    await this.save(this.settings)
    return this.list()
  }

  list() {
    return features.map(feature => {
      const values = this.settings[feature.id]
      return {
        id: feature.id, title: feature.title, enabled: values.enabled,
        status: !configured(feature, values) ? 'unconfigured' : values.enabled ? 'enabled' : 'disabled',
        ...(this.errors.has(feature.id) ? { error: this.errors.get(feature.id) } : {}),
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
    return { ...this.settings[id] }
  }

  routingState() {
    return { enabled: this.settings.routing.enabled, epoch: this.routingEpoch }
  }

  setError(id, error) {
    definition(id)
    // recovered: the apply that failed worked on a retry; drop only that same error, a newer or different one stays.
    if (error?.recovered) { if (this.errors.get(id)?.code === error.code) this.errors.delete(id) }
    else if (!error) this.errors.delete(id)
    else this.errors.set(id, { code: /^[A-Z_0-9]+$/u.test(error.code ?? '') ? error.code : 'FEATURE_APPLY_FAILED', message: '設定を保存しましたが、反映できませんでした。設定を確認して再度保存してください。' })
  }

  update(id, input, { secretRequests, botId, allowSecretValues = false } = {}) {
    const run = async () => {
      const feature = definition(id)
      if (!object(input) || Object.keys(input).some(key => !['enabled', 'values', 'secretRequestId'].includes(key))
        || (input.enabled !== undefined && typeof input.enabled !== 'boolean')) {
        throw new FeatureSettingsError('FEATURE_INPUT_INVALID', 400, '設定変更の形式が正しくありません。')
      }
      const values = input.values === undefined ? {} : { ...input.values }
      if (input.values !== undefined && !object(input.values)) throw new FeatureSettingsError('FEATURE_INPUT_INVALID', 400, '設定値の形式が正しくありません。')
      validateValues(feature, values)
      const secret = feature.fields.find(field => field.secret)
      if (!allowSecretValues && feature.fields.some(field => field.secret && Object.hasOwn(values, field.key))) {
        throw new FeatureSettingsError('FEATURE_SECRET_VALUE_FORBIDDEN', 400, '秘密情報は専用の入力画面から登録してください。')
      }
      if (input.secretRequestId !== undefined) {
        if (!secret || Object.hasOwn(values, secret.key) || typeof input.secretRequestId !== 'string'
          || !input.secretRequestId || typeof botId !== 'string' || !botId || !secretRequests?.get) {
          throw new FeatureSettingsError('FEATURE_SECRET_REQUEST_INVALID', 400, '提出済みの秘密入力依頼が必要です。')
        }
        try {
          const request = secretRequests.get(input.secretRequestId)
          if (request.toolId !== 'bellteam-settings' || request.botId !== botId || request.status !== 'submitted'
            || !secretRequests.resolveValue && (typeof request.path !== 'string' || !request.path)) throw new Error('提出済みの対象依頼ではありません。')
          values[secret.key] = secretRequests.resolveValue ? await secretRequests.resolveValue(request.id) : await readFile(request.path, 'utf8')
          if (!values[secret.key].trim()) throw new Error('提出値が空です。')
          validateValues(feature, values)
        } catch (cause) {
          throw new FeatureSettingsError('FEATURE_SECRET_REQUEST_INVALID', 400, '提出済みの秘密入力依頼を読み取れません。', cause)
        }
      }
      const next = { ...this.settings[id], ...values, enabled: input.enabled ?? this.settings[id].enabled }
      if (next.enabled && !configured(feature, next)) {
        throw new FeatureSettingsError('FEATURE_UNCONFIGURED', 400, '有効にするには必要な項目を登録してください。')
      }
      const settings = { ...this.settings, [id]: next }
      await this.save(settings)
      this.settings = settings
      if (id === 'routing') this.routingEpoch += 1
      this.setError(id, null)
      try { await this.onChange(id, this.configuration(id)) }
      catch (cause) {
        this.setError(id, cause)
        throw new FeatureSettingsError('FEATURE_APPLY_FAILED', 500, '設定を保存しましたが、反映できませんでした。', cause)
      }
      return this.list().find(item => item.id === id)
    }
    const result = this.pending.then(run, run)
    this.pending = result
    return result
  }

  async save(settings) {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 })
    await writeFile(`${this.path}.tmp`, JSON.stringify(settings) + '\n', { mode: 0o600 })
    await chmod(`${this.path}.tmp`, 0o600)
    await rename(`${this.path}.tmp`, this.path)
  }
}


const fallbackSchema = 'bellteam.rate-limit-fallback.v1'
const fallbackMessages = {
  RATE_LIMIT_FALLBACK_INPUT_INVALID: 'フォールバック設定の入力形式を確認してください。',
  RATE_LIMIT_FALLBACK_DUPLICATE_HOME: '同じハーネスとモデルに一致する通常設定が重複しています。',
  RATE_LIMIT_FALLBACK_REVISION_CONFLICT: 'フォールバック設定が変更されました。読み直してから保存してください。',
  RATE_LIMIT_FALLBACK_UNAVAILABLE: 'この版ではフォールバック設定を利用できません。',
  RATE_LIMIT_FALLBACK_OWNER_REQUIRED: 'オーナーの設定画面から操作してください。',
  RATE_LIMIT_FALLBACK_STATE_INVALID: '保存済みのフォールバック設定を読み取れません。',
  RATE_LIMIT_FALLBACK_STATE_FAILED: 'フォールバック設定の読み書きに失敗しました。',
}
export const rateLimitFallbackError = (code, status = 400) => new FeatureSettingsError(code, status, fallbackMessages[code] ?? code)

const fallbackRevision = value => value === null || typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value)
const fallbackText = (value, max) => typeof value === 'string' && value.length > 0 && [...value].length <= max
  && value.trim() === value && !/\p{Cc}/u.test(value)

function fallbackPatternsValid(patterns) {
  return Array.isArray(patterns) && patterns.length <= 10 && patterns.every(pattern => object(pattern)
    && Object.keys(pattern).length === 1 && Object.hasOwn(pattern, 'steps')
    && Array.isArray(pattern.steps) && pattern.steps.length >= 1 && pattern.steps.length <= 5
    && pattern.steps.every(step => object(step) && Object.hasOwn(step, 'harness') && Object.hasOwn(step, 'model')
      && Object.keys(step).every(key => ['harness', 'model', 'reasoningEffort'].includes(key))
      && CLI_IDS.includes(step.harness) && fallbackText(step.model, 200)
      && (!Object.hasOwn(step, 'reasoningEffort') || fallbackText(step.reasoningEffort, 50))))
}

function overlappingFallbackHome(patterns) {
  return patterns.some(({ steps: [home] }, index) => patterns.slice(0, index).some(({ steps: [previous] }) =>
    previous.harness === home.harness && previous.model === home.model
    && (previous.reasoningEffort === undefined || home.reasoningEffort === undefined || previous.reasoningEffort === home.reasoningEffort)))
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
    this.record = record
  }

  configuration() {
    if (this.error) throw this.error
    return structuredClone(this.record)
  }

  update(input) {
    const run = async () => {
      if (!rateLimitFallbackInputValid(input)) throw rateLimitFallbackError('RATE_LIMIT_FALLBACK_INPUT_INVALID')
      if (overlappingFallbackHome(input.patterns)) throw rateLimitFallbackError('RATE_LIMIT_FALLBACK_DUPLICATE_HOME')
      const current = this.configuration()
      if (input.expectedRevision !== current.revision) throw rateLimitFallbackError('RATE_LIMIT_FALLBACK_REVISION_CONFLICT', 409)
      if (isDeepStrictEqual(input.patterns, current.patterns)) return current
      const record = { revision: randomUUID(), patterns: structuredClone(input.patterns) }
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
