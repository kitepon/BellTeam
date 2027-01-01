import { existsSync, readFileSync } from 'node:fs'
import { json, readJson } from '../http-response.mjs'
import { requireRoom } from '../room-access.mjs'
import { isRelativeWorkspaceInput, parseWorkspacePathInput } from './path-input.mjs'
import { createWorkspaceBackend } from './fs-backend.mjs'
import { resolveLocale } from './i18n.mjs'
import { WORKSPACE_PANEL_JS } from './panel-client.mjs'
import renderModeMachine from './render-mode.machine.json' with { type: 'json' }
import rtcMachine from './rtc.machine.json' with { type: 'json' }
import viewMachine from './view.machine.json' with { type: 'json' }
import textRowMachine from './text-row.machine.json' with { type: 'json' }
import searchMachine from './search.machine.json' with { type: 'json' }
import touchMachine from './touch.machine.json' with { type: 'json' }
import compositionMachine from './composition.machine.json' with { type: 'json' }
import domPatchMachine from './dom-patch.machine.json' with { type: 'json' }
import { renderWorkspacePanelHtml, WORKSPACE_PANEL_CSS } from './panel-html.mjs'
import { createPanelSessionStore, createPreviewTokenStore, isBlockedPreviewRelPath, isPanelCookieAllowedPath } from './tickets.mjs'

export const PANEL_CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https: http:; img-src 'self' data: blob: https: http:; font-src 'self' data: https: http:; frame-src 'self'; connect-src 'self' ws: wss:; form-action 'none'; base-uri 'self'"
// The panel page runs its state machines with the same runner as the server. It has no import map (script-src 'self'),
// so the one bare specifier is rewritten to the served XState files.
const source = path => readFileSync(new URL(path, import.meta.url), 'utf8')
const XSTATE_DIR = new URL('.', import.meta.resolve('xstate'))
const PANEL_MODULES = new Map([
  ['runner.mjs', source('../diagrams/runner.mjs').replace("'xstate'", "'./xstate/xstate.esm.js'")],
  ['definition.mjs', source('../diagrams/definition.mjs')],
  ['machines/render-mode.mjs', `export default ${JSON.stringify(renderModeMachine)}\n`],
  ['machines/rtc.mjs', `export default ${JSON.stringify(rtcMachine)}\n`],
  ['machines/view.mjs', `export default ${JSON.stringify(viewMachine)}\n`],
  ['machines/text-row.mjs', `export default ${JSON.stringify(textRowMachine)}\n`],
  ['machines/search.mjs', `export default ${JSON.stringify(searchMachine)}\n`],
  ['machines/touch.mjs', `export default ${JSON.stringify(touchMachine)}\n`],
  ['machines/composition.mjs', `export default ${JSON.stringify(compositionMachine)}\n`],
  ['machines/dom-patch.mjs', `export default ${JSON.stringify(domPatchMachine)}\n`],
])

/** The module the panel page imports at /api/workspace/panel/<name>, or null. */
export function panelModule(name) {
  if (PANEL_MODULES.has(name)) return PANEL_MODULES.get(name)
  const file = /^xstate\/([\w-]+\.esm\.js)$/u.exec(name)?.[1]
  const url = file && new URL(file, XSTATE_DIR)
  return url && existsSync(url) ? readFileSync(url, 'utf8') : null
}

const PREVIEW_CSP = "default-src 'self' http: https: data: blob: 'unsafe-inline' 'unsafe-eval'; form-action 'none'; frame-ancestors 'self'"

function sendStatic(response, status, contentType, body, extraHeaders = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8')
  response.writeHead(status, {
    'content-type': contentType,
    'content-length': buf.length,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extraHeaders,
  })
  response.end(buf)
}

function sendPreviewCorsHeaders(extra = {}) {
  return {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, HEAD, OPTIONS',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-store',
    'content-security-policy': PREVIEW_CSP,
    ...extra,
  }
}

// The explorer may not walk up past the Bot list: these ancestors of /srv/bellteam/bots (and /) are never listed. Direct file opens by path are unaffected.
// shortcut: fixed path of the container layout; a remote seat with another root layout is only clamped at '/'.
export const ABOVE_BOT_LIST = new Set(['/', '/srv', '/srv/bellteam'])

const BOT_DIR = /^bot-[\w-]+$/u

// Under .../bots, a folder named bot-<id> is shown by the Bot's name. The path is untouched; unknown ids keep the raw name.
export function labelBotFolders(tree, bots) {
  const name = id => BOT_DIR.test(id) ? bots?.get?.(id)?.name : undefined
  const inBots = /\/bots\/?$/u.test(tree.path)
  const items = tree.items.map(it => {
    const label = inBots && it.type !== 'file' ? name(it.name) : undefined
    return label ? { ...it, label } : it
  })
  if (inBots) items.sort((a, b) => (a.type === 'file') - (b.type === 'file') || Boolean(b.label) - Boolean(a.label) || (a.label ?? a.name).localeCompare(b.label ?? b.name, 'ja'))
  const own = name(tree.path.replace(/\/+$/u, '').split('/').pop())
  return { ...tree, items, ...(own && /\/bots\/[^/]+\/?$/u.test(tree.path) ? { label: own } : {}) }
}

export function createWorkspaceService({ bots, rooms = () => null, seatRun = null, terminals = () => null, messenger = null, conversationAssembly = null, now } = {}) {
  const sessions = createPanelSessionStore({ now })
  const previews = createPreviewTokenStore({ now })
  const backend = createWorkspaceBackend({ bots, seatRun, terminals })

  async function sendInstructionToBot({ botId, path, startLine, endLine, snippet, diffHunk, instruction }) {
    if (!messenger?.enqueueUserTurn) {
      throw Object.assign(new Error('Messenger unavailable'), { code: 'WORKSPACE_MESSENGER_UNAVAILABLE', status: 503 })
    }
    const bot = await backend.resolveBot(botId)
    const range = Number.isInteger(startLine) ? `:L${startLine}${Number.isInteger(endLine) && endLine !== startLine ? `-L${endLine}` : ''}` : ''
    const parts = [`[Workspace レビュー指示] \`${path}${range}\``]
    if (typeof diffHunk === 'string' && diffHunk.trim()) parts.push('```diff\n' + diffHunk.trim().slice(0, 8000) + '\n```')
    else if (typeof snippet === 'string' && snippet.trim()) parts.push('```\n' + snippet.slice(0, 8000) + '\n```')
    parts.push(String(instruction).trim())
    const message = parts.join('\n\n')
    const dispatch = () => messenger.enqueueUserTurn({ target: bot.id, message })
    return conversationAssembly ? conversationAssembly.run({ kind: 'owner' }, dispatch) : dispatch()
  }

  return {
    sessions,
    previews,
    backend,
    sendInstructionToBot,
    roomMemberIds(roomId) { return requireRoom(rooms(), roomId).memberIds.filter(id => bots.get?.(id)) },
    isPanelCookieAllowedPath,
    verifyPanelRequest: request => sessions.verifyRequest(request),
  }
}

export function createWorkspacePublicRoutes({ workspace, internal = false }) {
  return async (request, response, url) => {
    if (!workspace) return false

    if (url.pathname === '/api/workspace/panel/open') {
      if (internal) return json(response, 403, { error: 'WORKSPACE_OWNER_REQUIRED' })
      if (request.method !== 'GET') return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
      const ticket = url.searchParams.get('ticket') ?? ''
      const secure = request.headers['x-forwarded-proto'] === 'https' || Boolean(request.socket?.encrypted)
      const exchanged = workspace.sessions.exchangeTicket(ticket, { secure })
      if (!exchanged) return json(response, 401, { error: 'WORKSPACE_TICKET_INVALID' })
      const params = new URLSearchParams()
      if (exchanged.botId) params.set('botId', exchanged.botId)
      if (exchanged.path) params.set('path', exchanged.path)
      if (exchanged.line) params.set('line', String(exchanged.line))
      if (exchanged.roomId) params.set('roomId', exchanged.roomId)
      if (url.searchParams.get('rail') === 'right') params.set('rail', 'right')
      if (url.searchParams.get('tab') === 'browser') params.set('tab', 'browser')
      if (url.searchParams.get('close') === '1') params.set('close', '1')
      const location = '/api/workspace/panel/' + (params.toString() ? `?${params.toString()}` : '')
      response.writeHead(303, { 'set-cookie': exchanged.cookie, location, 'cache-control': 'no-store' })
      response.end()
      return true
    }

    // The panel's × (close=1). Apps cancel this navigation and close their frame; a request that does arrive leaves the page as it is.
    if (url.pathname === '/api/workspace/panel/close') {
      response.writeHead(204, { 'cache-control': 'no-store' })
      response.end()
      return true
    }

    const previewMatch = /^\/api\/workspace\/preview\/([^/]+)\/(.+)$/u.exec(url.pathname)
    if (previewMatch) {
      if (internal) return json(response, 403, { error: 'WORKSPACE_OWNER_REQUIRED' })
      if (request.method === 'OPTIONS') {
        response.writeHead(204, sendPreviewCorsHeaders())
        response.end()
        return true
      }
      if (!['GET', 'HEAD'].includes(request.method)) return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
      const [, token, encodedRel] = previewMatch
      let relPath
      try { relPath = encodedRel.split('/').map(decodeURIComponent).join('/') }
      catch { return json(response, 400, { error: 'WORKSPACE_PATH_INVALID' }) }
      if (isBlockedPreviewRelPath(relPath)) return json(response, 403, { error: 'WORKSPACE_PREVIEW_FORBIDDEN_FILE' })
      const scope = workspace.previews.resolve(token)
      if (!scope) return json(response, 401, { error: 'WORKSPACE_PREVIEW_TOKEN_EXPIRED' })
      try {
        const bot = await workspace.backend.resolveBot(scope.botId)
        const asset = await workspace.backend.execute(bot, 'previewFile', { rootDir: scope.rootDir, relPath })
        const bytes = Buffer.from(asset.base64, 'base64')
        response.writeHead(200, sendPreviewCorsHeaders({ 'content-type': asset.mime, 'content-length': bytes.length }))
        response.end(request.method === 'HEAD' ? undefined : bytes)
        return true
      } catch (error) {
        return json(response, error?.status ?? 500, { error: error?.code ?? 'WORKSPACE_PREVIEW_FAILED' })
      }
    }

    return false
  }
}

export function createWorkspaceApi({ workspace, internal = false }) {
  return async (request, response, url) => {
    if (url.pathname !== '/api/workspace' && !url.pathname.startsWith('/api/workspace/')) return false
    if (internal) return json(response, 403, { error: 'WORKSPACE_OWNER_REQUIRED' })
    if (!workspace) return json(response, 503, { error: 'WORKSPACE_UNAVAILABLE' })

    try {
      if (url.pathname === '/api/workspace/panel-ticket') {
        if (request.method !== 'POST') return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
        // The .NET apps send JSON chunked, without Content-Length.
        const body = request.headers['transfer-encoding'] || Number(request.headers['content-length'] ?? 0) > 0 ? await readJson(request, 8192) : {}
        const roomId = typeof body?.roomId === 'string' && body.roomId ? body.roomId : null
        let botId = typeof body?.botId === 'string' ? body.botId : null
        if (roomId) {
          let members
          try { members = workspace.roomMemberIds(roomId) } catch { return json(response, 404, { error: 'ROOM_NOT_FOUND' }) }
          if (!botId || !members.includes(botId)) botId = members[0] ?? null
        }
        // A chat link may carry file:///..., a relative path (resolved in the Bot's project root) and a #L10-L20 fragment.
        const raw = typeof body?.path === 'string' ? body.path : null
        let root = null
        if (raw && isRelativeWorkspaceInput(raw)) {
          const bot = await workspace.backend.resolveBot(botId)
          root = workspace.backend.botDefaultRoot(bot)
          botId ??= bot.id
        }
        const target = parseWorkspacePathInput(raw, root)
        // The app sends its own language here; the web view that loads the page sends the OS language.
        const language = request.headers['accept-language']
        const issued = workspace.sessions.issueTicket({ botId, path: target.path, line: target.line, roomId, locale: language ? resolveLocale(language) : null })
        return json(response, 200, { ...issued, hostClose: true, openPath: `/api/workspace/panel/open?ticket=${encodeURIComponent(issued.ticket)}` })
      }

      if (url.pathname === '/api/workspace/panel' || url.pathname === '/api/workspace/panel/') {
        if (request.method !== 'GET') return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
        const html = renderWorkspacePanelHtml({
          initialBotId: url.searchParams.get('botId') ?? '',
          initialPath: url.searchParams.get('path') ?? '',
          initialLine: Number(url.searchParams.get('line')) || 0,
          initialRoomId: url.searchParams.get('roomId') ?? '',
          rail: url.searchParams.get('rail') === 'right' ? 'right' : '',
          tab: url.searchParams.get('tab') === 'browser' ? 'browser' : '',
          hostClose: url.searchParams.get('close') === '1',
          acceptLanguage: workspace.sessions.localeOf(request) ?? request.headers['accept-language'],
        })
        return sendStatic(response, 200, 'text/html; charset=utf-8', html, { 'content-security-policy': PANEL_CSP })
      }
      if (url.pathname === '/api/workspace/panel/styles.css') {
        if (request.method !== 'GET') return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
        return sendStatic(response, 200, 'text/css; charset=utf-8', WORKSPACE_PANEL_CSS, { 'content-security-policy': PANEL_CSP })
      }
      if (url.pathname === '/api/workspace/panel/app.js') {
        if (request.method !== 'GET') return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
        return sendStatic(response, 200, 'text/javascript; charset=utf-8', WORKSPACE_PANEL_JS, { 'content-security-policy': PANEL_CSP })
      }

      const panelScript = url.pathname.startsWith('/api/workspace/panel/') ? panelModule(url.pathname.slice('/api/workspace/panel/'.length)) : null
      if (panelScript !== null) {
        if (request.method !== 'GET') return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
        return sendStatic(response, 200, 'text/javascript; charset=utf-8', panelScript, { 'content-security-policy': PANEL_CSP })
      }

      if (url.pathname === '/api/workspace/room-members') {
        if (request.method !== 'GET') return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
        let ids
        try { ids = workspace.roomMemberIds(url.searchParams.get('roomId') ?? '') } catch { return json(response, 404, { error: 'ROOM_NOT_FOUND' }) }
        const members = ids.map(id => workspace.bots.get(id)).map(b => ({ id: b.id, name: b.name, position: b.position ?? '', projectRoot: workspace.backend.botDefaultRoot(b) }))
        return json(response, 200, { roomId: url.searchParams.get('roomId'), members })
      }

      if (url.pathname === '/api/workspace/bots') {
        if (request.method !== 'GET') return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
        await workspace.backend.resolveBot(null).catch(() => null)
        const list = [...(workspace.bots?.values?.() ?? [])].map(b => ({
          id: b.id,
          name: b.name,
          position: b.position ?? '',
          projectRoot: workspace.backend.botDefaultRoot(b),
          terminalId: b.terminalId ?? null,
        }))
        return json(response, 200, { bots: list })
      }

      if (url.pathname === '/api/workspace/tree') {
        if (request.method !== 'GET') return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
        const bot = await workspace.backend.resolveBot(url.searchParams.get('botId'))
        const defaultRoot = workspace.backend.botDefaultRoot(bot)
        const targetPath = parseWorkspacePathInput(url.searchParams.get('path'), defaultRoot).path || defaultRoot
        if (ABOVE_BOT_LIST.has(targetPath.replace(/\/+$/u, '') || '/')) return json(response, 403, { error: 'WORKSPACE_PATH_ABOVE_ROOT', message: 'The explorer stops at /srv/bellteam/bots' })
        const depth = Number(url.searchParams.get('depth') || 1)
        const showHidden = url.searchParams.get('showHidden') !== 'false'
        const tree = await workspace.backend.execute(bot, 'tree', { path: targetPath, depth, showHidden })
        const quickRoots = [
          { label: 'Bot Root', path: defaultRoot },
          { label: 'shared', path: '/srv/bellteam/shared' },
          { label: 'home', path: '/home/bell' },
          { label: 'Bots', path: '/srv/bellteam/bots' },
        ]
        return json(response, 200, { ...labelBotFolders(tree, workspace.bots), botId: bot.id, quickRoots })
      }

      if (url.pathname === '/api/workspace/content') {
        if (request.method === 'GET') {
          const bot = await workspace.backend.resolveBot(url.searchParams.get('botId'))
          const targetPath = parseWorkspacePathInput(url.searchParams.get('path'), workspace.backend.botDefaultRoot(bot)).path
          if (!targetPath) return json(response, 400, { error: 'WORKSPACE_PATH_INVALID' })
          return json(response, 200, await workspace.backend.execute(bot, 'read', { path: targetPath }))
        }
        if (request.method === 'PUT') {
          const body = await readJson(request, 12 * 1024 * 1024)
          const bot = await workspace.backend.resolveBot(body?.botId)
          const result = await workspace.backend.execute(bot, 'write', {
            path: body?.path,
            content: body?.content,
            expectedEtag: Object.hasOwn(body ?? {}, 'expectedEtag') ? body.expectedEtag : undefined,
            force: body?.force === true,
          })
          return json(response, 200, result)
        }
        return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
      }

      // Raw bytes for the panel's PDF viewer. Only .pdf with a %PDF- header, served inline + nosniff, so nothing else can be rendered in the panel origin through here.
      if (url.pathname === '/api/workspace/raw') {
        if (request.method !== 'GET') return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
        const bot = await workspace.backend.resolveBot(url.searchParams.get('botId'))
        // shortcut: remote SSH seats have no binary read op yet; add base64 to the remote helper to lift this.
        if (bot.terminalId) return json(response, 501, { error: 'WORKSPACE_RAW_REMOTE_UNSUPPORTED' })
        const target = parseWorkspacePathInput(url.searchParams.get('path'), workspace.backend.botDefaultRoot(bot)).path
        if (!target || !/\.pdf$/iu.test(target)) return json(response, 415, { error: 'WORKSPACE_RAW_TYPE_UNSUPPORTED' })
        const data = await workspace.backend.execute(bot, 'read', { path: target, rawBase64: true })
        const bytes = Buffer.from(data.base64, 'base64')
        if (bytes.subarray(0, 5).toString('latin1') !== '%PDF-') return json(response, 415, { error: 'WORKSPACE_RAW_TYPE_UNSUPPORTED' })
        return sendStatic(response, 200, 'application/pdf', bytes, { 'content-disposition': 'inline' })
      }

      if (url.pathname === '/api/workspace/entry') {
        if (request.method === 'POST') {
          const body = await readJson(request, 8 * 1024 * 1024)
          const bot = await workspace.backend.resolveBot(body?.botId)
          if (!['touch', 'mkdir', 'rename'].includes(body?.action)) return json(response, 400, { error: 'WORKSPACE_ACTION_INVALID' })
          const result = await workspace.backend.execute(bot, 'entry', {
            action: body.action,
            path: body.path,
            newPath: body.newPath,
            content: body.content ?? '',
            projectRoot: workspace.backend.botDefaultRoot(bot),
          })
          return json(response, body.action === 'rename' ? 200 : 201, result)
        }
        if (request.method === 'DELETE') {
          const body = await readJson(request, 65536)
          const bot = await workspace.backend.resolveBot(body?.botId)
          const result = await workspace.backend.execute(bot, 'entry', {
            action: 'delete',
            path: body?.path,
            recursive: body?.recursive === true,
            projectRoot: workspace.backend.botDefaultRoot(bot),
          })
          return json(response, 200, result)
        }
        return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
      }

      // Quick open and full-text search: the panel drops a request it no longer wants, and the work behind it stops too.
      if (url.pathname === '/api/workspace/files' || url.pathname === '/api/workspace/search') {
        if (request.method !== 'GET') return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
        const controller = new AbortController()
        response.on('close', () => { if (!response.writableEnded) controller.abort() })
        try {
          const bot = await workspace.backend.resolveBot(url.searchParams.get('botId'))
          const root = url.searchParams.get('root') || workspace.backend.botDefaultRoot(bot)
          const [op, payload] = url.pathname === '/api/workspace/files'
            ? ['files', { root, query: url.searchParams.get('query') ?? '', limit: Number(url.searchParams.get('limit') || 150), all: url.searchParams.get('all') === '1' }]
            : ['search', { root, query: url.searchParams.get('q') ?? '', glob: url.searchParams.get('glob') ?? '', caseSensitive: url.searchParams.get('caseSensitive') === 'true' }]
          return json(response, 200, await workspace.backend.execute(bot, op, payload, { signal: controller.signal }))
        } catch (error) {
          if (controller.signal.aborted) return true // nobody is waiting: not a server error
          throw error
        }
      }

      if (url.pathname === '/api/workspace/diff') {
        if (request.method !== 'GET') return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
        const bot = await workspace.backend.resolveBot(url.searchParams.get('botId'))
        const targetPath = url.searchParams.get('path') || workspace.backend.botDefaultRoot(bot)
        return json(response, 200, await workspace.backend.execute(bot, 'diff', {
          path: targetPath,
          file: url.searchParams.get('file') ?? '',
        }))
      }

      if (url.pathname === '/api/workspace/git-discard') {
        if (request.method !== 'POST') return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
        const body = await readJson(request, 1024 * 1024)
        const bot = await workspace.backend.resolveBot(body?.botId)
        return json(response, 200, await workspace.backend.execute(bot, 'gitDiscard', {
          root: body?.root || workspace.backend.botDefaultRoot(bot),
          relPath: body?.relPath ?? '',
          patch: body?.patch ?? null,
          untracked: body?.untracked === true,
        }))
      }

      if (url.pathname === '/api/workspace/preview-token') {
        if (request.method !== 'POST') return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
        const body = await readJson(request, 65536)
        const bot = await workspace.backend.resolveBot(body?.botId)
        if (typeof body?.entryPath !== 'string' || !body.entryPath) return json(response, 400, { error: 'WORKSPACE_PATH_INVALID' })
        const resolved = await workspace.backend.execute(bot, 'resolvePreviewRoot', { entryPath: body.entryPath })
        const issued = workspace.previews.issue({ botId: bot.id, rootDir: resolved.rootDir, entryRelPath: resolved.entryRelPath })
        return json(response, 200, issued)
      }

      if (url.pathname === '/api/workspace/instruct') {
        if (request.method !== 'POST') return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
        const body = await readJson(request, 256 * 1024)
        if (typeof body?.path !== 'string' || !body.path || typeof body?.instruction !== 'string' || !body.instruction.trim()) {
          return json(response, 400, { error: 'WORKSPACE_INSTRUCT_INVALID' })
        }
        const queued = await workspace.sendInstructionToBot(body)
        return json(response, 202, { ok: true, delivery: queued })
      }

      return json(response, 404, { error: 'NOT_FOUND' })
    } catch (error) {
      if (['INVALID_JSON', 'REQUEST_TOO_LARGE'].includes(error?.message)) {
        return json(response, error.message === 'REQUEST_TOO_LARGE' ? 413 : 400, { error: error.message })
      }
      if (error?.code && Number.isInteger(error?.status)) {
        return json(response, error.status, {
          error: error.code,
          message: error.message,
          ...(error.currentEtag !== undefined ? { currentEtag: error.currentEtag } : {}),
          ...(error.currentContent !== undefined ? { currentContent: error.currentContent } : {}),
        })
      }
      throw error
    }
  }
}
