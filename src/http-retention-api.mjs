import { json, readJson } from './http-response.mjs'
import { readPolicy, savePolicy } from './retention/policy.mjs'
import { REASONS } from './retention/run.mjs'

// docs/architecture/modules/runtime/data-retention.md "Settings screen and HTTP": Owner only.
export function createRetentionApi({ root, retention, destinations = {}, internal = false }) {
  return async (request, response, url) => {
    const policyRoute = url.pathname === '/api/retention/policy'
    const destinationRoute = url.pathname === '/api/retention/destination'
    if (url.pathname !== '/api/retention' && !policyRoute && !destinationRoute) return false
    if (internal) return json(response, 403, { error: 'RETENTION_OWNER_ONLY' })
    if (!retention) return json(response, 503, { error: 'RETENTION_UNAVAILABLE' })
    // Only the kinds that act on this server are offered; the others keep their saved period.
    const offered = policy => policy && { ...policy, days: Object.fromEntries(retention.kinds.map(kind => [kind, policy.days[kind]])) }
    if (request.method !== (policyRoute ? 'PUT' : destinationRoute ? 'POST' : 'GET')) return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
    if (destinationRoute) {
      // The NAS body holds a password: it is passed on and never logged or returned.
      let input, destination
      try {
        input = await readJson(request, 4096)
        destination = Object.hasOwn(destinations, input?.kind) ? destinations[input.kind] : null
        if (!destination) return json(response, 400, { error: 'RETENTION_DESTINATION_INVALID' })
        return json(response, 200, { destination: await destination.configure(input) })
      } catch (error) {
        if (error.message === 'INVALID_JSON' || error.code === 'RETENTION_DESTINATION_INVALID') return json(response, 400, { error: 'RETENTION_DESTINATION_INVALID' })
        if (Object.hasOwn(REASONS, error.code)) return json(response, 422, { error: 'RETENTION_DESTINATION_UNREACHABLE', reason: error.code })
        throw error
      }
    }
    if (policyRoute) {
      const usesDrive = policy => policy?.mode === 'move' && policy.destination === 'drive'
      const before = await readPolicy(root).catch(() => null)
      let saved
      try { saved = await savePolicy(root, await readJson(request, 4096)) }
      catch (error) {
        if (error.code !== 'RETENTION_POLICY_INVALID') throw error
        return json(response, 400, { error: error.code, message: '保存期間の設定を確認してください。' })
      }
      if (usesDrive(before) && !usesDrive(saved)) await destinations.drive?.disconnect()
      return json(response, 200, { policy: offered(saved) })
    }
    const policy = await readPolicy(root).catch(() => null)
    const states = Object.fromEntries(await Promise.all(Object.entries(destinations).map(async ([name, destination]) =>
      [name, await destination.state().catch(error => ({ ready: false, reason: error.code ?? 'UNKNOWN' }))])))
    const { told, ...lastRun } = await retention.status() ?? {}
    return json(response, 200, { policy: offered(policy), destinations: states, lastRun: lastRun.lastRunAt ? lastRun : null,
      waiting: await retention.held() ? 'no_choice' : null })
  }
}
