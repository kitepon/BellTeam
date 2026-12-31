// OpenCode seat fuel (docs/architecture/opencode-seat.md). The provider part of the model id names the fuel;
// the switch "use the $100 credit" is read before every launch, resume and send, and anything unknown reads as off.
export const OPENCODE_MACHINE = 'opencode-machine'
export const OPENCODE_KEY_NAMES = Object.freeze(['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY'])
const KEY_NAME = OPENCODE_KEY_NAMES[0]
const FUELS = new Map([['google-ai-plan', 'trial'], ['google', 'credit']])
const FUEL_NAMES = { trial: 'お試し', credit: '100ドル枠' }

export const providerOf = model => typeof model === 'string' && model.includes('/') ? model.slice(0, model.indexOf('/')) : null
export const fuelOf = model => FUELS.get(providerOf(model)) ?? null

// Apps translate a row by its code and show this text when they do not know it.
const MESSAGES = {
  OPENCODE_TRIAL_ENDED: 'お試しの期間が終わりました。別のAIかモデルに切り替えてください。',
  OPENCODE_ALLOWANCE_USED: 'お試しの今月分を使い切りました。別のAIかモデルに切り替えてください。',
  OPENCODE_SIGN_IN_EXPIRED: 'Googleのログインが切れました。AIの認証からログインし直してください。',
  OPENCODE_NOT_SIGNED_IN: 'OpenCodeにまだログインしていません。AIの認証からログインしてください。',
  OPENCODE_CREDIT_USED: '100ドル枠を使い切りました。別のモデルに切り替えてください。',
  OPENCODE_KEY_PROBLEM: '100ドル枠の鍵を使えませんでした。鍵の設定を確かめてください。',
  OPENCODE_RATE_LIMITED: 'Googleが混み合っていて、今は答えられませんでした。少し待って、もう一度送ってください。',
  OPENCODE_CREDIT_OFF: '「OpenCodeで100ドル枠を使う」がオフなので、送っていません。オンにするか、お試しのモデルに切り替えてください。',
  OPENCODE_PROVIDER_REFUSED: 'このモデルはOpenCodeの席で使えません。お試しか100ドル枠のGeminiのモデルを選んでください。',
}
const row = code => ({ text: MESSAGES[code], kind: 'error', code })
// Refused by BellTeam before anything is sent; openCodeRow is the conversation row of the refusal.
const refusal = code => Object.assign(new Error(code), { code, status: 409, effect: 'not_started', publicMessage: MESSAGES[code], openCodeRow: row(code) })

const TURN_CODES = {
  'google-ai-plan': { plan_not_eligible: 'OPENCODE_TRIAL_ENDED', allowance_used: 'OPENCODE_ALLOWANCE_USED', sign_in_required: 'OPENCODE_SIGN_IN_EXPIRED',
    provider_unavailable: 'OPENCODE_NOT_SIGNED_IN', rate_limit: 'OPENCODE_RATE_LIMITED' },
  google: { quota_used: 'OPENCODE_CREDIT_USED', sign_in_required: 'OPENCODE_KEY_PROBLEM', provider_unavailable: 'OPENCODE_KEY_PROBLEM', rate_limit: 'OPENCODE_RATE_LIMITED' },
}
// null = no plain message: the provider's own words stay.
export function openCodeFailureRow(model, reason) {
  const code = TURN_CODES[providerOf(model)]?.[reason]
  return code ? row(code) : null
}
// A launch, resume or model-list read that could not open its session names the reason only in Aiterm's refusal text,
// directly after the error code; OpenCode's own message later in the text can contain anything.
const OPEN_REFUSAL = /^.*?\b(?:AGENT_(?:MACHINE_UNAVAILABLE|RESUME_FAILED)|MODEL_CATALOG_UNAVAILABLE: Cannot get the model list of OpenCode)\b(?:: reason=(provider_unavailable|sign_in_required)\b)?/su
export const openCodeLaunchRow = (model, error) => openCodeFailureRow(model, OPEN_REFUSAL.exec(String(error?.message ?? ''))?.[1])

export async function openCodeCreditOn(openCode) {
  try { return await openCode?.creditEnabled() === true } catch { return false }
}

// The key is asked for only after the switch read on, and only when a launch or a model-list read needs it.
export const openCodeKeyEnv = openCode => ({ names: [KEY_NAME], resolve: async () => {
  let answer = null
  try { answer = await openCode.key() } catch { /* The same refusal; the cause may name the key, so it is not kept. */ }
  if (answer?.ok !== true || typeof answer.key !== 'string' || !answer.key) throw refusal('OPENCODE_KEY_PROBLEM')
  return { [KEY_NAME]: answer.key }
} })

export async function openCodeFuel(model, openCode) {
  const provider = providerOf(model), fuel = fuelOf(model)
  if (!fuel) throw refusal('OPENCODE_PROVIDER_REFUSED')
  if (fuel === 'credit' && !await openCodeCreditOn(openCode)) throw refusal('OPENCODE_CREDIT_OFF')
  return { provider, fuel, privateEnv: fuel === 'credit' ? openCodeKeyEnv(openCode) : null }
}

// usage's /api/models edge puts the suffix in the caller's language from `fuel`.
export const openCodeModelName = model => fuelOf(model.id) ? `${model.display_name ?? model.id}（${FUEL_NAMES[fuelOf(model.id)]}）` : model.display_name

// The parent's side of the switch port; usage owns the setting. The key port is runtime's openCodeKey.
export const openCodePort = ({ settings }) => ({
  creditEnabled: async () => {
    try { return settings().configuration('openCodeCredit')?.enabled === true } catch { return false }
  },
})
