import { createConversationAssetsApi } from './http-conversation-api.mjs'
import { json, readJson } from './http-response.mjs'
import { createOwnerApi } from './members/owner-http.mjs'
import { createUsageApi, localizingModelsResponse } from './usage/http-api.mjs'
import { localizingResponse } from './update-center-messages.mjs'
import { containerMemoryError } from './container-memory-control.mjs'

function reserveRelease(updateCenter, controller, versionId) {
  const release = updateCenter?.reserveExchange?.()
  try {
    const pending = controller.reserve(versionId)
    if (release) {
      if (!pending.completion) { pending.cancel(); throw Object.assign(new Error('UPDATE_COMPLETION_UNAVAILABLE'), { code: 'UPDATE_COMPLETION_UNAVAILABLE', status: 503 }) }
      pending.completion.then(release, release)
    }
    return pending
  } catch (error) { release?.(); throw error }
}

export function createControlApi(options) {
  const { aiControl, diagnostics, models, internal, webGatewayControl, notificationsReleaseControl, updateCenter, containerMemoryControl, captureInstallInspectionOwner } = options
  const usageApi = createUsageApi(options)
  return async (request, response, url) => {
    if (url.pathname === '/api/settings/memoryBudget/container') {
      if (request.method !== 'GET') return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
      if (internal) return json(response, 403, { error: 'MEMORY_BUDGET_OWNER_REQUIRED' })
      if (!containerMemoryControl) throw containerMemoryError('CONTAINER_MEMORY_UNAVAILABLE', 503)
      return json(response, 200, { container: await containerMemoryControl.info() })
    }
    if (url.pathname === '/api/settings/memoryBudget/apply-container') {
      if (request.method !== 'POST') return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
      if (internal) return json(response, 403, { error: 'MEMORY_BUDGET_OWNER_REQUIRED' })
      if (!containerMemoryControl) throw containerMemoryError('CONTAINER_MEMORY_UNAVAILABLE', 503)
      if (!/^application\/json(?:\s*;|$)/iu.test(request.headers['content-type'] ?? '')) {
        throw containerMemoryError('CONTAINER_MEMORY_INPUT_INVALID', 400)
      }
      let input
      try { input = await readJson(request, 4096) }
      catch (error) {
        if (['INVALID_JSON', 'REQUEST_TOO_LARGE'].includes(error.message)) throw containerMemoryError('CONTAINER_MEMORY_INPUT_INVALID', 400)
        throw error
      }
      return json(response, 202, { operation: await containerMemoryControl.apply(input) })
    }
    const containerMemoryOpMatch = url.pathname.match(/^\/api\/settings\/memoryBudget\/apply-container\/([^/]+)$/u)
    if (containerMemoryOpMatch) {
      if (request.method !== 'GET') return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
      if (internal) return json(response, 403, { error: 'MEMORY_BUDGET_OWNER_REQUIRED' })
      if (!containerMemoryControl) throw containerMemoryError('CONTAINER_MEMORY_UNAVAILABLE', 503)
      return json(response, 200, { operation: await containerMemoryControl.operation(containerMemoryOpMatch[1]) })
    }
    if (url.pathname === '/api/updates' || url.pathname.startsWith('/api/updates/')) {
      // Every JSON answer below speaks the caller's Accept-Language (update-center-messages.mjs); ja and absent stay as written.
      response = localizingResponse(response, request.headers?.['accept-language'])
      // Only a reader that opts in sees runtime rows/jobs; released apps reject unknown job kinds.
      const runtime = url.searchParams.get('runtime') === '1'
      if (internal) return json(response, 403, { error: 'UPDATE_OWNER_REQUIRED' })
      if (!updateCenter) return json(response, 503, { error: 'UPDATE_EXECUTOR_UNAVAILABLE' })
      if (url.pathname === '/api/updates/jobs') {
        if (request.method !== 'GET') return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
        return json(response, 200, await updateCenter.jobs({ runtime }))
      }
      const jobMatch = url.pathname.match(/^\/api\/updates\/jobs\/(module|container|companion)\/([^/]+)$/u)
      if (jobMatch) {
        if (request.method !== 'GET') return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
        return json(response, 200, await updateCenter.job(jobMatch[1], jobMatch[2]))
      }
      const reconciliation = url.pathname.match(/^\/api\/updates\/operations\/([^/]+)\/reconciliation\/([^/]+)$/u)
      if (reconciliation) {
        if (url.search || request.method === 'GET' && (request.headers['transfer-encoding']
          || Number(request.headers['content-length'] ?? 0) !== 0)) return json(response, 400, { error: 'UPDATE_RECONCILIATION_INPUT_INVALID' })
        if (request.method === 'GET') return json(response, 200, {
          reconciliation: await updateCenter.installReconciliation(reconciliation[1], reconciliation[2]),
        })
        if (request.method !== 'POST') return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
        if (!captureInstallInspectionOwner) return json(response, 503, { error: 'UPDATE_RECONCILIATION_UNAVAILABLE' })
        return json(response, 200, { reconciliation: await updateCenter.inspectModuleInstall(
          reconciliation[1], reconciliation[2], await readJson(request, 4096), captureInstallInspectionOwner(request),
        ) })
      }
      if (url.pathname === '/api/updates') {
        if (request.method !== 'GET') return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
        return json(response, 200, await updateCenter.snapshot({ runtime }))
      }
      if (url.pathname === '/api/updates/catalog-check') {
        if (request.method !== 'POST') return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
        // No query releases a named tag, so a misspelled one must not read as no query.
        const tag = url.searchParams.get('tag') ?? undefined
        if (url.search && !(url.searchParams.size === 1 && /^updates-\d{8}T\d{6}Z$/u.test(tag ?? ''))) return json(response, 400, { error: 'HOST_UPDATE_ARGUMENTS' })
        return json(response, 200, { publication: await updateCenter.checkCatalog(tag) })
      }
      if (url.pathname === '/api/updates/plans') {
        if (request.method !== 'POST') return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
        return json(response, 200, { plan: await updateCenter.plan(await readJson(request, 4096)) })
      }
      if (url.pathname === '/api/updates/operations') {
        if (request.method !== 'POST') return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
        return json(response, 202, { operation: await updateCenter.start(await readJson(request, 4096)) })
      }
      const operationMatch = url.pathname.match(/^\/api\/updates\/operations\/([^/]+)$/u)
      if (operationMatch) {
        if (request.method !== 'GET') return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
        return json(response, 200, { operation: await updateCenter.operation(operationMatch[1]) })
      }
      return json(response, 404, { error: 'NOT_FOUND' })
    }
    if (url.pathname === '/api/notifications-release') {
      if (internal) return json(response, 403, { error: 'NOTIFICATIONS_OWNER_REQUIRED' })
      if (!notificationsReleaseControl) return json(response, 503, { error: 'NOTIFICATIONS_UNAVAILABLE' })
      if (request.method === 'GET') return json(response, 200, { notificationsRelease: notificationsReleaseControl.snapshot() })
      if (request.method !== 'POST') return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
      const body = await readJson(request, 1024)
      if (!body || Array.isArray(body) || Object.keys(body).join(',') !== 'versionId'
        || typeof body.versionId !== 'string' || body.versionId !== 'builtin' && !/^[a-f0-9]{64}$/.test(body.versionId))
        return json(response, 400, { error: 'NOTIFICATIONS_VERSION_INVALID' })
      const pending = reserveRelease(updateCenter, notificationsReleaseControl, body.versionId)
      response.once('finish', pending.start)
      response.once('close', () => { if (!response.writableFinished) pending.cancel() })
      return json(response, 202, { notificationsRelease: notificationsReleaseControl.snapshot() })
    }
    if (url.pathname === '/api/web-gateway-release') {
      if (internal) return json(response, 403, { error: 'WEB_GATEWAY_OWNER_REQUIRED' })
      if (!webGatewayControl) return json(response, 503, { error: 'WEB_GATEWAY_UNAVAILABLE' })
      if (request.method === 'GET') return json(response, 200, { webGatewayRelease: webGatewayControl.snapshot() })
      if (request.method !== 'POST') return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
      const body = await readJson(request, 1024)
      if (!body || Array.isArray(body) || Object.keys(body).join(',') !== 'versionId')
        return json(response, 400, { error: 'WEB_GATEWAY_VERSION_INVALID' })
      const pending = reserveRelease(updateCenter, webGatewayControl, body.versionId)
      response.once('finish', pending.start)
      response.once('close', () => { if (!response.writableFinished) pending.cancel() })
      return json(response, 202, { webGatewayRelease: webGatewayControl.snapshot() })
    }
    if (url.pathname === '/api/ai-control') {
      if (!aiControl) return json(response, 404, { error: 'NOT_FOUND' })
      if (request.method === 'GET') return json(response, 200, { control: aiControl.snapshot() })
      if (request.method !== 'PATCH') return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
      const body = await readJson(request, 8192)
      if (!body || Array.isArray(body) || Object.keys(body).length !== 1 || typeof body.paused !== 'boolean')
        return json(response, 400, { error: 'AI_CONTROL_INVALID' })
      const result = await aiControl.update(body.paused)
      return json(response, result.status, { control: result.control, ...(result.error ? { error: result.error } : {}) })
    }
    if (await usageApi(request, response, url) !== false) return
    if (request.method === 'POST' && url.pathname === '/api/diagnostics') {
      if (!diagnostics) return json(response, 404, { error: 'NOT_FOUND' })
      const report = await readJson(request, 65536)
      if (typeof report?.code !== 'string' || !report.code.startsWith('IOS_')) return json(response, 400, { error: 'DIAGNOSTIC_INVALID' })
      await diagnostics.record(report)
      return json(response, 202, { accepted: true })
    }
    // Audit F47: seats (internal callers) ask again and again, so they may read the one-minute cache; the Owner's settings screen stays live.
    if (request.method === 'GET' && url.pathname === '/api/models') {
      const harness = url.searchParams.get('harness') || undefined
      response = localizingModelsResponse(response, request.headers?.['accept-language'])
      return json(response, 200, { models: await (internal && typeof models.listCached === 'function' ? models.listCached(harness) : models.list(harness)) })
    }
    return false
  }
}

export function createApplicationApi({ ownerProfile, userRules, events, assets, deliverMessage }) {
  const conversation = createConversationAssetsApi({ events, assets })
  const owner = createOwnerApi({ ownerProfile, userRules, deliverMessage })
  return async (request, response, url, context) => {
    const handled = await owner(request, response, url, context)
    if (handled !== false) return handled
    return conversation(request, response, url)
  }
}
