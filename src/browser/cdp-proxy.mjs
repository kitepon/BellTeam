// browser-cdp: the filtered CDP of the caller's own slot (README "P-CDP"). One upstream CDP connection per client;
// a connection sees and drives only the targets it created, and their children.
import { resolveBotUploadFile } from './file-transfer.mjs'
import { assertSafeNavigationUrl } from './settings.mjs'
import { acceptWebSocketUpgrade } from './ws-protocol.mjs'
import { createRunner } from '../diagrams/runner.mjs'
import cdpClientMachine from './cdp-client.machine.json' with { type: 'json' }

const MAX_MESSAGE_BYTES = 64 * 1024 * 1024
const INTERNAL_TIMEOUT_MS = 20_000

const names = (domain, list) => list.split(' ').map(name => `${domain}.${name}`)
const ALLOWED = new Set([
  ...names('Browser', 'getVersion close'),
  ...names('Target', 'setDiscoverTargets setAutoAttach attachToBrowserTarget attachToTarget detachFromTarget getTargets getTargetInfo createTarget closeTarget getBrowserContexts'),
  ...names('Performance', 'enable'),
  ...names('Page', 'enable navigate reload getNavigationHistory navigateToHistoryEntry getFrameTree getLayoutMetrics captureScreenshot handleJavaScriptDialog setLifecycleEventsEnabled addScriptToEvaluateOnNewDocument createIsolatedWorld setInterceptFileChooserDialog startScreencast stopScreencast screencastFrameAck'),
  ...names('Runtime', 'enable evaluate callFunctionOn getProperties releaseObject releaseObjectGroup runIfWaitingForDebugger addBinding'),
  ...names('DOM', 'enable disable getDocument getFlattenedDocument querySelector querySelectorAll describeNode resolveNode requestNode requestChildNodes getBoxModel getContentQuads getNodeForLocation getOuterHTML getAttributes getFrameOwner pushNodesByBackendIdsToFrontend performSearch getSearchResults discardSearchResults focus scrollIntoViewIfNeeded setFileInputFiles'),
  ...names('DOMSnapshot', 'enable disable captureSnapshot getSnapshot'),
  ...names('Accessibility', 'enable disable getFullAXTree getPartialAXTree getRootAXNode getChildAXNodes getAXNodeAndAncestors queryAXTree'),
  ...names('Input', 'dispatchKeyEvent dispatchMouseEvent dispatchTouchEvent insertText dispatchDragEvent'),
  ...names('Network', 'enable disable getResponseBody getRequestPostData overrideNetworkState emulateNetworkConditions emulateNetworkConditionsByRule setUserAgentOverride'),
  ...names('Log', 'enable disable'),
  'Audits.enable',
])
const allowed = method => ALLOWED.has(method) || /^Emulation\.(?:set|clear)[A-Z]\w*$/u.test(method)

// Cookie values never cross the port: header maps and raw header text, wherever a Network object carries them.
function withoutCookies(value) {
  if (Array.isArray(value)) return value.map(withoutCookies)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !/^(?:(?:set-)?cookie2?|headersText|requestHeadersText)$/iu.test(key))
    .map(([key, inner]) => [key, withoutCookies(inner)]))
}

export function createCdpProxy({ bots, hold, connect, stageFile, allowInternalPreviewOrigin = null }) {
  const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)

  function refuseUpgrade(socket, err) {
    const body = JSON.stringify({ error: err?.code ?? 'BROWSER_CDP_FAILED' })
    socket.end(`HTTP/1.1 ${err?.status ?? err?.statusCode ?? 502} Refused\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
  }

  function serve({ botId, client, upstream, conn, link }) {
    const owned = conn.owned // target ids this connection created, and their children; never removed (ids are unique)
    const foreignTabs = new Set()
    const sessions = new Map() // own CDP session id -> { browser }: a browser-level session confers no ownership
    const hidden = new Set() // auto-attached foreign sessions, detached at once
    const probes = new Map() // probe session id -> child target infos
    const pending = new Map() // upstream id -> callback
    const held = []
    let nextId = 0, creating = 0, probeBrowser = null, idleTimer = null, ended = null
    let events = Promise.resolve() // what the client gets, in Chromium's order
    let commands = Promise.resolve() // what Chromium gets, in the client's order

    const send = message => { if (!client.closed) client.send(message) }
    const enqueue = step => { events = events.then(() => ended ? undefined : step()).catch(err => console.warn('[browser] cdp filter:', err?.code ?? err?.message)) }
    function forward(method, params, sessionId, callback) {
      const id = ++nextId
      pending.set(id, callback)
      upstream.send({ id, method, params, ...(sessionId ? { sessionId } : {}) })
      return id
    }
    // The proxy's own commands: their replies never reach the client and do not wait in the event queue.
    const call = (method, params = {}, sessionId = undefined) => new Promise(resolve => {
      let timer = null
      const done = message => { clearTimeout(timer); resolve(message.error ? null : message.result ?? {}) }
      done.internal = true
      const id = forward(method, params, sessionId, done)
      timer = setTimeout(() => { pending.delete(id); resolve(null) }, INTERNAL_TIMEOUT_MS)
      timer.unref?.()
    })

    const isOwn = info => owned.has(info.targetId) || Boolean(info.openerId && owned.has(info.openerId))

    // Puppeteer attaches the "tab" target that wraps a page first, and its id is not the page's: ask it for its children.
    async function judge(info, inherited) {
      if (info.type === 'browser') return true
      if (inherited || isOwn(info)) { owned.add(info.targetId); return true }
      if (info.type !== 'tab' || foreignTabs.has(info.targetId)) return false
      foreignTabs.add(info.targetId) // first: the probe itself raises events about this target
      probeBrowser ??= (await call('Target.attachToBrowserTarget'))?.sessionId ?? null
      const attached = probeBrowser && await call('Target.attachToTarget', { targetId: info.targetId, flatten: true }, probeBrowser)
      if (!attached?.sessionId) return false
      const children = []
      probes.set(attached.sessionId, children)
      await call('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, attached.sessionId)
      probes.delete(attached.sessionId)
      await call('Target.detachFromTarget', { sessionId: attached.sessionId }, probeBrowser)
      if (!children.some(isOwn)) return false
      foreignTabs.delete(info.targetId)
      owned.add(info.targetId)
      return true
    }

    async function onTargetEvent(message) {
      const { method, params, sessionId } = message
      if (method === 'Target.detachedFromTarget') {
        if (hidden.delete(params.sessionId) || !sessions.delete(params.sessionId)) return
        return send(message)
      }
      if (method === 'Target.targetDestroyed' || method === 'Target.targetCrashed') {
        if (creating && !owned.has(params.targetId)) return void held.push(message)
        return owned.has(params.targetId) ? send(message) : undefined
      }
      const info = params.targetInfo
      if (!info) return
      const attach = method === 'Target.attachedToTarget'
      const inherited = attach && sessions.get(sessionId)?.browser === false
      // Chromium announces a new target before the createTarget reply names it.
      if (creating && !inherited && info.type !== 'browser' && !isOwn(info)) return void held.push(message)
      if (!await judge(info, inherited)) {
        if (!attach) return
        hidden.add(params.sessionId)
        // Always: Chromium holds a popup for every auto-attached client until it resumes, also with waitingForDebugger false.
        void call('Runtime.runIfWaitingForDebugger', {}, params.sessionId)
        void call('Target.detachFromTarget', { sessionId: params.sessionId }, sessionId)
        return
      }
      if (attach) sessions.set(params.sessionId, { browser: info.type === 'browser' })
      send(message)
    }

    function onUpstream(text) {
      let message
      try { message = JSON.parse(text) } catch { return }
      if (message.id !== undefined) {
        const callback = pending.get(message.id)
        pending.delete(message.id)
        if (!callback) return
        if (callback.internal) return callback(message)
        return enqueue(() => callback(message))
      }
      const { method, params = {}, sessionId } = message
      if (probes.has(sessionId)) {
        if (method === 'Target.attachedToTarget') probes.get(sessionId).push(params.targetInfo)
        return
      }
      if (sessionId && sessionId === probeBrowser) return
      enqueue(() => {
        if (sessionId && !sessions.has(sessionId)) return
        if (/^Target\.(targetCreated|targetInfoChanged|targetDestroyed|targetCrashed|attachedToTarget|detachedFromTarget)$/u.test(method)) return onTargetEvent(message)
        if (!sessionId || method.startsWith('Target.')) return
        if (!method.startsWith('Network.')) return send(message)
        if (method.endsWith('ExtraInfo')) return
        // Puppeteer holds a response until the ExtraInfo these flags promise: say none is coming.
        const flags = Object.fromEntries(['hasExtraInfo', 'redirectHasExtraInfo'].filter(flag => flag in params).map(flag => [flag, false]))
        send({ method, params: { ...withoutCookies(params), ...flags }, sessionId })
      })
    }

    async function closeOwned() {
      if (upstream.closed) return
      const { targetInfos = [] } = await call('Target.getTargets') ?? {}
      // A popup nobody has been told about (no discovery) still belongs to its opener.
      for (let grew = true; grew;) {
        grew = false
        for (const info of targetInfos) if (!owned.has(info.targetId) && isOwn(info)) { owned.add(info.targetId); grew = true }
      }
      await Promise.all(targetInfos.filter(info => info.type === 'page' && owned.has(info.targetId)).map(info => call('Target.closeTarget', { targetId: info.targetId })))
    }

    const teardown = ({ reason, closeTargets }) => {
      ended = (async () => {
        clearTimeout(idleTimer)
        if (closeTargets) await closeOwned()
        client.close(reason ? 1011 : 1000, reason)
        upstream.close()
        await conn.release()
      })().catch(err => console.warn('[browser] cdp close:', err?.code ?? err?.message))
    }
    function end(reason = '', { closeTargets = true } = {}) {
      link.send({ type: 'END', reason, closeTargets })
      return ended
    }

    function armIdle() {
      clearTimeout(idleTimer)
      idleTimer = setTimeout(() => void end('BROWSER_CDP_IDLE'), conn.idleMs)
      idleTimer.unref?.()
    }

    async function run({ id, method, params, sessionId }) {
      const reply = body => send({ id, ...(sessionId ? { sessionId } : {}), ...body })
      const refuse = message => reply({ error: { code: -32000, message: `${message} (BellTeam browser-cdp)` } })
      if (sessionId && !sessions.has(sessionId)) return refuse(`${method}: unknown session`)
      if (!allowed(method)) return refuse(`${method} is not allowed`)
      if (params.targetId !== undefined && !owned.has(params.targetId)) return refuse(`${method}: not a target of this connection`)
      if (method.startsWith('Target.') && params.sessionId !== undefined && !sessions.has(params.sessionId)) return refuse(`${method}: unknown session`)
      // chrome-devtools-mcp `emulate` sends one global rule (empty pattern); a rule naming URLs is not allowed.
      if (method === 'Network.emulateNetworkConditionsByRule' && ![].concat(params.matchedNetworkConditions ?? []).every(rule => !rule?.urlPattern)) return refuse(`${method}: urlPattern is not allowed`)
      if (method === 'Audits.enable') return reply({ result: {} })
      if (method === 'Target.getBrowserContexts') return reply({ result: { browserContextIds: [] } })
      if (method === 'Browser.close') {
        await closeOwned()
        reply({ result: {} })
        return void end('', { closeTargets: false })
      }
      try {
        if (method === 'Page.navigate') params = { ...params, url: assertSafeNavigationUrl(params.url, { allowInternalPreviewOrigin }) }
        if (method === 'Target.createTarget') {
          if (params.browserContextId !== undefined) return refuse(`${method}: browserContextId is not allowed`)
          params = { ...params, url: assertSafeNavigationUrl(params.url || 'about:blank', { allowInternalPreviewOrigin }) }
        }
        if (method === 'Target.attachToTarget') params = { ...params, flatten: true }
        if (method === 'Target.setAutoAttach') {
          const browserLevel = !sessionId || sessions.get(sessionId).browser
          params = { ...params, flatten: true, ...(browserLevel ? { waitForDebuggerOnStart: false } : {}) }
        }
        if (method === 'Input.dispatchDragEvent' && params.data?.files?.length) return refuse(`${method}: data.files is not allowed`)
        if (method === 'DOM.setFileInputFiles') {
          if (!Array.isArray(params.files)) return refuse(`${method}: files must be a list`)
          const files = []
          for (const path of params.files) {
            const checked = await resolveBotUploadFile(bots, botId, path)
            files.push((await stageFile(conn.slot, { localPath: checked.realPath, fileName: checked.fileName, bytes: checked.bytes })).stagedPath)
          }
          params = { ...params, files }
        }
      } catch (err) {
        return refuse(`${method}: ${err?.code ?? 'failed'}`)
      }
      if (link.value !== 'open') return
      const create = method === 'Target.createTarget'
      if (create) creating++
      forward(method, params, sessionId, async ({ result, error }) => {
        if (error) reply({ error })
        else if (method === 'Target.getTargets') {
          const targetInfos = []
          for (const info of result.targetInfos) if (info.type !== 'browser' && await judge(info, false)) targetInfos.push(info)
          reply({ result: { ...result, targetInfos } })
        } else {
          if (create) owned.add(result.targetId)
          if (method === 'Target.attachToTarget') sessions.set(result.sessionId, { browser: false })
          if (method === 'Target.attachToBrowserTarget') sessions.set(result.sessionId, { browser: true })
          reply({ result: method.startsWith('Network.') ? withoutCookies(result) : result })
        }
        if (create && --creating === 0) for (const message of held.splice(0)) await onTargetEvent(message)
      })
    }

    client.on('message', text => {
      let message
      try { message = JSON.parse(text) } catch { return }
      if (!isRecord(message) || typeof message.method !== 'string' || (message.params !== undefined && !isRecord(message.params))) return
      if (message.method !== 'Page.screencastFrameAck') { conn.lastActiveAt = conn.now(); armIdle() }
      commands = commands.then(() => link.value !== 'open' ? undefined : run({ ...message, params: message.params ?? {} }))
        .catch(err => console.warn('[browser] cdp command:', err?.code ?? err?.message))
    })
    client.on('close', () => void end())
    upstream.on('message', onUpstream)
    upstream.on('close', () => void end('BROWSER_CDP_CLOSED', { closeTargets: false }))
    conn.end = end
    armIdle()
    return teardown
  }

  return async function upgrade(request, socket, head, { botId = null } = {}) {
    socket.on('error', () => socket.destroy())
    let conn = null, upstream = null
    // Where this connection stands is cdp-client.machine.json; serve() starts it and hands back how it is torn down.
    let teardown = null
    const link = createRunner(cdpClientMachine, { actions: { serve: event => { teardown = serve(event) }, teardown: event => teardown(event) } })
    try {
      if (typeof botId !== 'string' || !botId.trim()) throw Object.assign(new Error('no seat'), { code: 'BELLTEAM_SEAT_UNRESOLVED', status: 403 })
      conn = await hold(botId)
      upstream = await connect(conn.slot)
      if (conn.cancelled) throw conn.cancelled
      if (socket.destroyed) throw new Error('client gone')
      const client = acceptWebSocketUpgrade(request, socket, head, { maxPayload: MAX_MESSAGE_BYTES })
      if (!client) throw new Error('not a WebSocket upgrade')
      link.send({ type: 'SERVING', botId, client, upstream, conn, link })
    } catch (err) {
      link.send({ type: 'END' })
      upstream?.close()
      await conn?.release()
      if (!socket.destroyed && socket.writable) refuseUpgrade(socket, err)
    }
  }
}
