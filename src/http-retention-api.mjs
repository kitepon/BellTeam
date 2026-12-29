import { json, readJson } from './http-response.mjs'
import { readPolicy, savePolicy } from './retention/policy.mjs'

// docs/architecture/modules/runtime/data-retention.md "Settings screen and HTTP": Owner only.
export function createRetentionApi({ root, retention, destinations = {}, internal = false }) {
  return async (request, response, url) => {
    const policyRoute = url.pathname === '/api/retention/policy'
    if (url.pathname !== '/api/retention' && !policyRoute) return false
    if (internal) return json(response, 403, { error: 'RETENTION_OWNER_ONLY' })
    if (!retention) return json(response, 503, { error: 'RETENTION_UNAVAILABLE' })
    if (request.method !== (policyRoute ? 'PUT' : 'GET')) return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
    if (policyRoute) {
      try { return json(response, 200, { policy: await savePolicy(root, await readJson(request, 4096)) }) }
      catch (error) {
        if (error.code !== 'RETENTION_POLICY_INVALID') throw error
        return json(response, 400, { error: error.code, message: '保存期間の設定を確認してください。' })
      }
    }
    const policy = await readPolicy(root).catch(() => null)
    const states = Object.fromEntries(await Promise.all(Object.entries(destinations).map(async ([name, destination]) =>
      [name, await destination.state().catch(error => ({ ready: false, reason: error.code ?? 'UNKNOWN' }))])))
    return json(response, 200, { policy, destinations: states, lastRun: await retention.status() })
  }
}
