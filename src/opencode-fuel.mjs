// OpenCode seat fuel (docs/architecture/opencode-seat.md). The provider part of the model id names the fuel;
// the switch "use a Gemini API key" is read before every launch, resume and send, and anything unknown reads as off.
import { message } from './usage/messages.mjs'

export const OPENCODE_MACHINE = 'opencode-machine'
export const OPENCODE_KEY_NAMES = Object.freeze(['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY'])
const KEY_NAME = OPENCODE_KEY_NAMES[0]
const FUELS = new Map([['google-ai-plan', 'trial'], ['google', 'credit']])
const FUEL_NAMES = { trial: 'Ultraお試し', credit: 'APIキー' }

// A running or approval-blocked turn already runs on its fuel and words join it.
export const openCodeTurnUnderWay = seen => seen?.state === 'busy' || seen?.state === 'blocked' || seen?.reason === 'machine_starting'
export const providerOf = model => typeof model === 'string' && model.includes('/') ? model.slice(0, model.indexOf('/')) : null
export const fuelOf = model => FUELS.get(providerOf(model)) ?? null
export const fuelProvider = fuel => [...FUELS].find(([, name]) => name === fuel)?.[0] ?? null

// The quota reason of each provider; a busy Google (rate_limit) and every other failure never move a fallback.
const QUOTA_REASONS = { 'google-ai-plan': 'allowance_used', google: 'quota_used' }
// Aiterm's opencode-machine failure carries `reason` and no vendor boundary, so recoverableTurnFailure refuses it: the same
// bound evidence for a used-up quota of the model the turn ran on, else null.
export function openCodeQuotaFailure(receipt, result, model) {
  const failure = result?.failure
  // A steer that became the next turn (woken or promptRequired) runs that turn like a dispatch.
  const ownTurn = receipt?.mode === 'agent_dispatch' || receipt?.mode === 'agent_steer' && result?.steer?.placement === 'next_turn'
  if (!ownTurn || receipt.harness !== OPENCODE_MACHINE || result.outcome !== 'rate_limited'
    || failure?.category !== 'rate_limited' || failure.terminal !== true
    || result.session_id !== receipt.session_id || !receipt.launch_id || result.launch_id !== receipt.launch_id
    || !Object.hasOwn(QUOTA_REASONS, providerOf(model) ?? '') || failure.reason !== QUOTA_REASONS[providerOf(model)]) return null
  return structuredClone({ category: failure.category, execution: failure.execution, terminal: true, future_effects: 'unknown',
    boundary: failure.boundary, session_id: result.session_id, launch_id: result.launch_id, quotaSource: failure.reason, vendor: 'opencode' })
}

// Apps translate a row by its code and show this text when they do not know it.
const MESSAGES = {
  OPENCODE_PLAN_NOT_ELIGIBLE: 'このGoogleアカウントでは、Ultraお試しのモデルを使えません。Google AI Ultraに入っていないか、お試しの期間が終わっています。APIキーのモデルか、別のAIに切り替えてください。',
  OPENCODE_ALLOWANCE_USED: 'Ultraお試しの今月分を使い切りました。APIキーのモデルか、別のAIに切り替えてください。',
  OPENCODE_SIGN_IN_EXPIRED: 'Googleのログインが切れました。Googleの決まりで、7日ごとにログインが必要です。AIの認証からログインし直してください。',
  OPENCODE_NOT_SIGNED_IN: 'OpenCodeにまだログインしていません。AIの認証からログインしてください。',
  OPENCODE_API_LIMIT_USED: 'Gemini APIの残高か上限を使い切りました。Google AI Studioで確かめるか、別のモデルに切り替えてください。',
  OPENCODE_API_KEY_PROBLEM: 'Gemini APIキーを使えませんでした。設定の「OpenCodeでGemini APIキーを使う」で、キーを確かめてください。',
  OPENCODE_RATE_LIMITED: 'Googleが混み合っていて、今は答えられませんでした。少し待って、もう一度送ってください。',
  OPENCODE_API_KEY_OFF: '「OpenCodeでGemini APIキーを使う」がオフなので、送っていません。オンにするか、別のモデルに切り替えてください。',
  OPENCODE_PROVIDER_REFUSED: 'このモデルはOpenCodeの席で使えません。Ultraお試しかAPIキーのGeminiのモデルを選んでください。',
}
const row = code => ({ text: MESSAGES[code], kind: 'error', code })
// Refused by BellTeam before anything is sent; openCodeRow is the conversation row of the refusal.
const refusal = code => Object.assign(new Error(code), { code, status: 409, effect: 'not_started', publicMessage: MESSAGES[code], openCodeRow: row(code) })

const TURN_CODES = {
  'google-ai-plan': { plan_not_eligible: 'OPENCODE_PLAN_NOT_ELIGIBLE', allowance_used: 'OPENCODE_ALLOWANCE_USED', sign_in_required: 'OPENCODE_SIGN_IN_EXPIRED',
    provider_unavailable: 'OPENCODE_NOT_SIGNED_IN', rate_limit: 'OPENCODE_RATE_LIMITED' },
  google: { quota_used: 'OPENCODE_API_LIMIT_USED', sign_in_required: 'OPENCODE_API_KEY_PROBLEM', provider_unavailable: 'OPENCODE_API_KEY_PROBLEM', rate_limit: 'OPENCODE_RATE_LIMITED' },
}
// null = no plain message: the provider's own words stay.
export function openCodeFailureRow(model, reason) {
  const code = TURN_CODES[providerOf(model)]?.[reason]
  return code ? row(code) : null
}
// A failed turn with no known reason (e.g. a model Google no longer gives new users): say what to do, then Google's own words.
// No code: apps translate by code and would replace the text, so the sentence is written here in the Owner's language.
export async function openCodeUnknownRow(model, error, openCode) {
  const words = fuelOf(model) && /^AITERM_TURN_(?:ERROR|RATE_LIMITED): (.+)$/su.exec(String(error?.message))?.[1]?.trim()
  if (!words) return null
  let language
  try { language = await openCode?.language?.() } catch { /* unread reads as Japanese */ }
  return { text: `${message('opencode.noAnswer', {}, language)}\n${words}`, kind: 'error' }
}
// A launch, resume or model-list read that could not open its session names the reason only in Aiterm's refusal text,
// directly after the error code; OpenCode's own message later in the text can contain anything.
const OPEN_REFUSAL = /^.*?\b(?:AGENT_(?:MACHINE_UNAVAILABLE|RESUME_FAILED)|MODEL_CATALOG_UNAVAILABLE: Cannot get the model list of OpenCode)\b(?:: reason=(provider_unavailable|sign_in_required)\b)?/su
export const openCodeLaunchRow = (model, error) => openCodeFailureRow(model, OPEN_REFUSAL.exec(String(error?.message ?? ''))?.[1])

export async function openCodeCreditOn(openCode) {
  try { return await openCode?.creditEnabled() === true } catch { return false }
}

// {key, revision} or null. The key is read at each use and never kept; the cause of a failure may name it, so it is dropped.
async function readKey(openCode) {
  try {
    const answer = await openCode.key()
    return answer?.ok === true && typeof answer.key === 'string' && answer.key && typeof answer.revision === 'string' && answer.revision ? answer : null
  } catch { return null }
}
export const openCodeKeyRevision = async openCode => (await readKey(openCode))?.revision ?? null

// The key is asked for only after the switch read on, and only when a launch or a model-list read needs it.
// `used.revision` names the key that actually went out, for the launch record.
export const openCodeKeyEnv = (openCode, used = {}) => ({ names: [KEY_NAME], resolve: async () => {
  const answer = await readKey(openCode)
  if (!answer) throw refusal('OPENCODE_API_KEY_PROBLEM')
  used.revision = answer.revision
  return { [KEY_NAME]: answer.key }
} })

// A terminal launch carries the seat's own private values and the key on the same line.
export const joinPrivateEnv = (seat, fuel) => ({ names: [...seat.names, ...fuel.names],
  resolve: async () => ({ ...await seat.resolve(), ...await fuel.resolve() }) })

export async function openCodeFuel(model, openCode) {
  const provider = providerOf(model), fuel = fuelOf(model)
  if (!fuel) throw refusal('OPENCODE_PROVIDER_REFUSED')
  if (fuel === 'credit' && !await openCodeCreditOn(openCode)) throw refusal('OPENCODE_API_KEY_OFF')
  const used = {}
  return { provider, fuel, used, privateEnv: fuel === 'credit' ? openCodeKeyEnv(openCode, used) : null }
}

// usage's /api/models edge puts the suffix in the caller's language from `fuel`.
export const openCodeModelName = model => fuelOf(model.id) ? `${model.display_name ?? model.id}（${FUEL_NAMES[fuelOf(model.id)]}）` : model.display_name

// The parent's side of the port; usage owns the setting and the key, and its projection is the only source.
// `language` and `pluginFiles` are keys only for an engine that exports EXECUTION_OPENCODE_LANGUAGE / EXECUTION_OPENCODE_PLUGIN:
// an older one refuses unknown port keys.
export const openCodePort = ({ settings, userLanguage, pluginFiles }) => ({
  ...(pluginFiles ? { pluginFiles } : {}),
  ...(userLanguage ? { language: async () => userLanguage() } : {}),
  creditEnabled: async () => {
    try { return settings().configuration('openCodeCredit')?.enabled === true } catch { return false }
  },
  key: async () => {
    try {
      const { enabled, apiKey, revision } = settings().configuration('openCodeCredit') ?? {}
      return enabled === true && apiKey && revision ? { ok: true, key: apiKey, revision } : { ok: false }
    } catch { return { ok: false } }
  },
})
