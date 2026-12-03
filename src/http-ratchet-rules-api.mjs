// Owner HTTP for the prohibition rules in the app Settings screens (ratchet README "ルール窓口"). The internal (Bot) port gets 403.
//   GET  /api/ratchet-rules           -> { builtin: { text, rules }, custom: { text, hash, rules } }
//   POST /api/ratchet-rules/validate  { text }                -> { ok, errors, rules }          (nothing is saved)
//   PUT  /api/ratchet-rules           { text, expect: <hash> } -> 200 { ok, hash, rules } | 409 conflict | 422 invalid
import { json, readJson } from './http-response.mjs'

const MAX_BODY = 128 * 1024 // the port refuses text above 64 KiB; the rest is JSON escaping

export function createRatchetRulesApi({ ratchetRules, internal }) {
  return async (request, response, url) => {
    const validateRoute = url.pathname === '/api/ratchet-rules/validate'
    if (url.pathname !== '/api/ratchet-rules' && !validateRoute) return false
    if (internal) return json(response, 403, { error: 'RATCHET_RULES_OWNER_REQUIRED' })
    if (!ratchetRules) return json(response, 503, { error: 'RATCHET_RULES_UNAVAILABLE' })
    if (!(validateRoute ? ['POST'] : ['GET', 'PUT']).includes(request.method)) return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
    try {
      if (request.method === 'GET') {
        const { builtin, custom } = await ratchetRules.get()
        return json(response, 200, { builtin, custom: { text: custom.text, hash: custom.hash, rules: custom.rules } })
      }
      const body = await readJson(request, MAX_BODY)
      if (typeof body?.text !== 'string') return json(response, 400, { error: 'RATCHET_RULES_INVALID_REQUEST' })
      if (validateRoute) return json(response, 200, await ratchetRules.validate(body.text))
      if (typeof body.expect !== 'string' || !body.expect) return json(response, 400, { error: 'RATCHET_RULES_EXPECT_REQUIRED' })
      const result = await ratchetRules.put(body.text, body.expect)
      if (result.ok) return json(response, 200, result)
      if (result.conflict) return json(response, 409, { error: 'RATCHET_RULES_CONFLICT', hash: result.hash })
      if (!result.errors) throw new Error('RATCHET_RULES_PORT_FAILED')
      return json(response, 422, { error: 'RATCHET_RULES_INVALID', errors: result.errors })
    } catch (error) {
      if (['INVALID_JSON', 'REQUEST_TOO_LARGE'].includes(error?.message)) return json(response, 400, { error: 'RATCHET_RULES_INVALID_REQUEST' })
      if (error?.message === 'RATCHET_RULES_PORT_FAILED' || error?.code === 'ENOENT') return json(response, 503, { error: 'RATCHET_RULES_UNAVAILABLE' })
      throw error
    }
  }
}
