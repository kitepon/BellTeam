import { json, readJson } from '../http-response.mjs'
import { acceptWebSocketUpgrade } from './ws-protocol.mjs'

export function createBrowserApi({ browser, bots, messenger = null, internal = false }) {
  return async (request, response, url) => {
    const botBrowserMatch = /^\/api\/bots\/([a-z0-9-]+)\/browser$/u.exec(url.pathname)
    const isSettingsRoute = url.pathname === '/api/settings/browser'
    const isSessionsRoute = url.pathname === '/api/browser/sessions' || url.pathname.startsWith('/api/browser/sessions/')
    const isRuntimeRoute = url.pathname === '/api/browser/runtime'
    if (!botBrowserMatch && !isSettingsRoute && !isSessionsRoute && !isRuntimeRoute) return false

    if (internal) return json(response, 403, { error: 'BROWSER_OWNER_REQUIRED' })
    if (!browser) return json(response, 503, { error: 'BROWSER_UNAVAILABLE' })

    try {
      if (isRuntimeRoute) {
        if (request.method !== 'GET') return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
        return json(response, 200, (await browser.runtime?.snapshot()) ?? { state: 'absent' })
      }
      if (isSettingsRoute) {
        if (request.method === 'GET') return json(response, 200, { browser: browser.settingsStore.configuration() })
        if (request.method === 'PATCH') {
          const body = await readJson(request, 8192)
          return json(response, 200, { browser: await browser.settingsStore.update(body) })
        }
        return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
      }

      if (botBrowserMatch) {
        const botId = botBrowserMatch[1]
        await bots?.refresh?.()
        if (bots && !bots.get(botId)) return json(response, 404, { error: 'BOT_NOT_FOUND' })
        if (request.method === 'GET') {
          return json(response, 200, {
            botId,
            override: browser.settingsStore.botOverride(botId),
            effective: browser.settingsStore.resolveForBot(botId),
          })
        }
        if (request.method === 'PATCH') {
          const body = await readJson(request, 8192)
          return json(response, 200, await browser.settingsStore.updateBotOverride(botId, body))
        }
        return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
      }

      if (url.pathname === '/api/browser/sessions') {
        if (request.method === 'GET') return json(response, 200, { sessions: browser.listSessions() })
        if (request.method === 'POST') {
          const body = Number(request.headers['content-length'] ?? 0) > 0 ? await readJson(request, 16384) : {}
          const session = await browser.openSession({
            actorKind: 'owner',
            botId: typeof body?.botId === 'string' ? body.botId : null,
            url: typeof body?.url === 'string' && body.url.trim() ? body.url.trim() : 'https://accounts.google.com/',
            profileMode: body?.profileMode ?? 'owner',
            engine: body?.engine ?? 'builtin',
          })
          return json(response, 201, { session })
        }
        return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
      }

      const handoffDoneMatch = /^\/api\/browser\/sessions\/([^/]+)\/handoff-complete$/u.exec(url.pathname)
      if (handoffDoneMatch) {
        if (request.method !== 'POST') return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
        const sessionId = decodeURIComponent(handoffDoneMatch[1])
        const result = await browser.completeHandoff(sessionId)
        if (result.ownerBotId && messenger?.enqueueUserTurn) {
          void messenger.enqueueUserTurn({
            target: result.ownerBotId,
            message: `[Browser 引き継ぎ完了] セッション ${sessionId} のオーナー手動操作（ログイン・認証等）が完了しました。作業を続行してください。`,
          }).catch(() => {})
        }
        return json(response, 200, result)
      }

      const singleSessionMatch = /^\/api\/browser\/sessions\/([^/]+)$/u.exec(url.pathname)
      if (singleSessionMatch) {
        if (request.method !== 'DELETE') return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
        const sessionId = decodeURIComponent(singleSessionMatch[1])
        return json(response, 200, await browser.closeSession({ actorKind: 'owner', sessionId }))
      }

      return json(response, 404, { error: 'NOT_FOUND' })
    } catch (error) {
      if (['INVALID_JSON', 'REQUEST_TOO_LARGE'].includes(error?.message)) {
        return json(response, 400, { error: error.message })
      }
      if (error?.code && Number.isInteger(error?.status)) {
        return json(response, error.status, { error: error.code, message: error.message })
      }
      throw error
    }
  }
}

export function handleBrowserWebSocketUpgrade({ browser, request, socket, head, url }) {
  const wsMatch = /^\/api\/browser\/sessions\/([^/]+)\/ws$/u.exec(url.pathname)
  if (!wsMatch || !browser) {
    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
    socket.destroy()
    return
  }
  const sessionId = decodeURIComponent(wsMatch[1])
  const wsConn = acceptWebSocketUpgrade(request, socket, head)
  if (!wsConn) return
  try {
    browser.attachLiveSubscriber(sessionId, wsConn)
  } catch (error) {
    wsConn.send({ type: 'error', code: error?.code ?? 'BROWSER_SESSION_NOT_FOUND', message: error?.message ?? 'Session unavailable' })
    wsConn.close()
  }
}
