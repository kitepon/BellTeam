import { request as httpRequest } from 'node:http'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { seatCommandSpec } from '../seat-command.mjs'
import { DOM_CAPTURE_EXPRESSION, DOM_WATCHER_SOURCE, domFocusExpression, domSetValueExpression, domTargetExpression, domWatchExpression } from './dom-mirror.mjs'
import { CLICK_ERRORS, clickTargetExpression } from './interact.mjs'
import { PASSKEY_SHIM_SOURCE } from './login.mjs'
import { browserError } from './settings.mjs'
import { WEBRTC_BINDING, WEBRTC_HOST_SOURCE, WEBRTC_WORLD, webrtcCall } from './webrtc.mjs'
import { connectWebSocketClient } from './ws-protocol.mjs'

function sidecarJsonRequest(endpoint, method, path, body = null) {
  return new Promise((resolve, reject) => {
    const payload = body ? Buffer.from(JSON.stringify(body), 'utf8') : null
    const opts = endpoint.startsWith('http://') || endpoint.startsWith('https://')
      ? (() => {
          const u = new URL(path, endpoint)
          return { hostname: u.hostname, port: u.port, path: u.pathname + u.search, method }
        })()
      : { socketPath: endpoint, path, method }
    const req = httpRequest({
      ...opts,
      headers: payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {},
    }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.once('end', () => {
        let parsed = null
        try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch {}
        if (res.statusCode >= 200 && res.statusCode < 300) resolve(parsed)
        else reject(browserError(parsed?.error ?? 'BROWSER_SIDECAR_ERROR', res.statusCode || 502, parsed?.message ?? 'Browser sidecar error'))
      })
    })
    req.once('error', () => reject(browserError('BROWSER_SIDECAR_UNAVAILABLE', 503, 'Builtin Chromium sidecar is not reachable')))
    if (payload) req.end(payload)
    else req.end()
  })
}

export async function createCdpSidecarDriver({ sidecarEndpoint, profileSlot, cdpTimeoutMs = 20_000 }) {
  const launched = await sidecarJsonRequest(sidecarEndpoint, 'POST', '/v1/profiles/ensure', { profileSlot })
  if (!launched?.wsEndpoint) throw browserError('BROWSER_SIDECAR_INVALID', 502, 'Sidecar did not return a CDP WebSocket endpoint')
  // The sidecar's Chromium listens on its own loopback only; the parent reaches CDP through the sidecar: its unix socket, or http://host:port on the project network.
  const tcp = /^https?:\/\//u.test(sidecarEndpoint)
  const ws = await connectWebSocketClient(tcp ? new URL(new URL(launched.wsEndpoint).pathname, sidecarEndpoint.replace(/^http/u, 'ws')).href : launched.wsEndpoint, tcp ? {} : { socketPath: sidecarEndpoint })

  let nextId = 1
  const pending = new Map()
  const eventListeners = new Set()

  ws.on('message', text => {
    let msg
    try { msg = JSON.parse(text) } catch { return }
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) reject(new Error(msg.error.message || 'CDP error'))
      else resolve(msg.result)
    } else if (msg.method) {
      // An open JS dialog freezes every CDP call on the tab (Play Console's "leave site?" hung navigate and snapshot for good): answer it.
      if (msg.method === 'Page.javascriptDialogOpening') {
        const accept = ['beforeunload', 'alert'].includes(msg.params?.type)
        void sendCdp('Page.handleJavaScriptDialog', { accept }, msg.sessionId).catch(() => {})
      }
      for (const fn of eventListeners) { try { fn(msg) } catch {} }
    }
  })
  ws.on('close', () => {
    for (const { reject } of pending.values()) reject(new Error('CDP connection closed'))
    pending.clear()
    for (const fn of eventListeners) { try { fn({ method: '__closed' }) } catch {} }
  })

  function sendCdp(method, params = {}, sessionId = undefined) {
    const id = nextId++
    return new Promise((resolve, reject) => {
      // A CDP call that never answers must end in an error the caller can read, not in the tool's own 60s timeout.
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(browserError('BROWSER_CDP_TIMEOUT', 504, `Chromium did not answer ${method} within ${cdpTimeoutMs / 1000}s (page busy or blocked)`))
      }, cdpTimeoutMs)
      timer.unref?.()
      pending.set(id, { resolve: value => { clearTimeout(timer); resolve(value) }, reject: error => { clearTimeout(timer); reject(error) } })
      ws.send({ id, method, params, ...(sessionId ? { sessionId } : {}) })
    })
  }

  const targetSessions = new Map() // targetId -> cdpSessionId
  const isolatedContexts = new Map() // targetId -> browserContextId: tabs of a cookie-less context, disposed with the tab (browser_ux_audit)
  const domWatched = new Set() // targets with the watcher script installed
  const rtcWorlds = new Map() // targetId -> isolated-world execution context holding the WebRTC peers
  await sendCdp('Target.setDiscoverTargets', { discover: true })

  async function ensureAttached(targetId) {
    if (targetSessions.has(targetId)) return targetSessions.get(targetId)
    const { sessionId } = await sendCdp('Target.attachToTarget', { targetId, flatten: true })
    targetSessions.set(targetId, sessionId)
    await sendCdp('Page.enable', {}, sessionId)
    await sendCdp('Runtime.enable', {}, sessionId)
    await sendCdp('Page.addScriptToEvaluateOnNewDocument', { source: PASSKEY_SHIM_SOURCE }, sessionId)
    await sendCdp('Runtime.evaluate', { expression: PASSKEY_SHIM_SOURCE }, sessionId).catch(() => {})
    return sessionId
  }

  return {
    onTargetEvent(handler) {
      const listener = msg => {
        if (msg.method === '__closed') handler({ type: 'closed' })
        else if (msg.method === 'Target.targetCreated') handler({ type: 'created', targetInfo: msg.params?.targetInfo })
        else if (msg.method === 'Target.targetInfoChanged') handler({ type: 'changed', targetInfo: msg.params?.targetInfo })
        else if (msg.method === 'Target.targetDestroyed') handler({ type: 'destroyed', targetId: msg.params?.targetId })
        else if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === WEBRTC_BINDING) {
          const targetId = [...targetSessions.entries()].find(([, s]) => s === msg.sessionId)?.[0]
          if (targetId) handler({ type: 'webrtcIce', targetId, payload: String(msg.params.payload ?? '') })
        } else if (msg.method === 'Page.frameNavigated' && !msg.params?.frame?.parentId) {
          const targetId = [...targetSessions.entries()].find(([, s]) => s === msg.sessionId)?.[0]
          if (targetId && rtcWorlds.delete(targetId)) handler({ type: 'webrtcLost', targetId })
        } else if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === 'btDomChanged') {
          const targetId = [...targetSessions.entries()].find(([, s]) => s === msg.sessionId)?.[0]
          if (targetId) handler({ type: 'domChanged', targetId, payload: String(msg.params.payload ?? '') })
        } else if (msg.method === 'Page.screencastFrame') {
          const cdpSid = msg.sessionId
          const targetId = [...targetSessions.entries()].find(([, s]) => s === cdpSid)?.[0]
          void sendCdp('Page.screencastFrameAck', { sessionId: msg.params.sessionId }, cdpSid).catch(() => {})
          if (targetId) handler({ type: 'frame', targetId, data: msg.params.data, metadata: msg.params.metadata, mime: 'image/jpeg' })
        }
      }
      eventListeners.add(listener)
      return () => eventListeners.delete(listener)
    },

    async createTab(url) {
      // Open blank, install the pre-load shims, then navigate: a first page that loads before the shim would still hang on passkeys.
      const { targetId } = await sendCdp('Target.createTarget', { url: 'about:blank' })
      const sid = await ensureAttached(targetId)
      await sendCdp('Page.navigate', { url }, sid)
      return { targetId, url, title: url }
    },

    // A blank tab in a fresh browser context: no cookies, storage or logins of the shared profile. The caller navigates it over cdpForTarget.
    async createIsolatedTab() {
      const { browserContextId } = await sendCdp('Target.createBrowserContext')
      try {
        const { targetId } = await sendCdp('Target.createTarget', { url: 'about:blank', browserContextId })
        isolatedContexts.set(targetId, browserContextId)
        await ensureAttached(targetId)
        return { targetId }
      } catch (e) {
        await sendCdp('Target.disposeBrowserContext', { browserContextId }).catch(() => {})
        throw e
      }
    },

    async navigate(targetId, url) {
      const sid = await ensureAttached(targetId)
      await sendCdp('Page.navigate', { url }, sid)
      return { targetId, url }
    },

    async history(targetId, delta) {
      const sid = await ensureAttached(targetId)
      const hist = await sendCdp('Page.getNavigationHistory', {}, sid)
      const targetEntry = hist.entries?.[hist.currentIndex + delta]
      if (targetEntry) await sendCdp('Page.navigateToHistoryEntry', { entryId: targetEntry.id }, sid)
    },

    async reload(targetId) {
      const sid = await ensureAttached(targetId)
      await sendCdp('Page.reload', {}, sid)
    },

    async startScreencast(targetId, viewport = { width: 1280, height: 800 }) {
      const sid = await ensureAttached(targetId)
      await sendCdp('Page.startScreencast', { format: 'jpeg', quality: 68, maxWidth: viewport.width, maxHeight: viewport.height, everyNthFrame: 1 }, sid)
    },

    // The panel's real size: the server page lays out at it, so the mirror/screencast has no letterbox or distortion.
    async setViewport(targetId, { width, height }) {
      const sid = await ensureAttached(targetId)
      await sendCdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 600 }, sid)
    },

    // Owner live pane: a background tab of the shared window renders nothing and ignores CDP input, so the tab the Owner is working in is brought to front.
    async bringToFront(targetId) {
      await sendCdp('Page.bringToFront', {}, await ensureAttached(targetId))
    },

    async stopScreencast(targetId) {
      const sid = targetSessions.get(targetId)
      if (sid) await sendCdp('Page.stopScreencast', {}, sid).catch(() => {})
    },

    // Visible elements first, so a heavy SPA's hidden controls do not crowd the real buttons out of the cap.
    async snapshot(targetId, { maxInteractive = 80, maxText = 12000 } = {}) {
      const sid = await ensureAttached(targetId)
      const limit = Math.min(300, Math.max(1, Math.round(Number(maxInteractive) || 80)))
      const textLimit = Math.min(50_000, Math.max(200, Math.round(Number(maxText) || 12000)))
      const evalRes = await sendCdp('Runtime.evaluate', {
        expression: `(() => {
          const shown = el => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden'
          const all = Array.from(document.querySelectorAll('a,button,input,select,textarea,[role="button"],[role="link"],[role="tab"],[role="menuitem"],[role="checkbox"],[onclick]'))
          const picked = all.filter(shown).concat(all.filter(el => !shown(el))).slice(0, ${limit})
          return {
            url: location.href,
            title: document.title,
            text: (document.body?.innerText || '').slice(0, ${textLimit}),
            totalInteractive: all.length,
            interactive: picked.map((el, i) => ({
              index: i,
              tag: el.tagName.toLowerCase(),
              type: el.getAttribute('type') || '',
              text: (el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('placeholder') || '').trim().slice(0, 80),
              id: el.id || '',
              name: el.getAttribute('name') || '',
              visible: shown(el)
            }))
          }
        })()`,
        returnByValue: true,
      }, sid)
      return evalRes?.result?.value ?? { url: '', title: '', text: '', interactive: [] }
    },

    // DOM mirror (Phase 1). The watcher only reports while __btWatch is true, so a stopped mirror costs nothing.
    async startDomWatch(targetId) {
      const sid = await ensureAttached(targetId)
      if (!domWatched.has(targetId)) {
        domWatched.add(targetId)
        await sendCdp('Runtime.addBinding', { name: 'btDomChanged' }, sid)
        await sendCdp('Page.addScriptToEvaluateOnNewDocument', { source: DOM_WATCHER_SOURCE }, sid)
        await sendCdp('Runtime.evaluate', { expression: DOM_WATCHER_SOURCE }, sid)
      }
      await sendCdp('Runtime.evaluate', { expression: domWatchExpression(true) }, sid)
    },

    async stopDomWatch(targetId) {
      const sid = targetSessions.get(targetId)
      if (sid) await sendCdp('Runtime.evaluate', { expression: domWatchExpression(false) }, sid).catch(() => {})
    },

    async domSnapshot(targetId) {
      const sid = await ensureAttached(targetId)
      const res = await sendCdp('Runtime.evaluate', { expression: DOM_CAPTURE_EXPRESSION, returnByValue: true }, sid)
      if (res?.exceptionDetails || typeof res?.result?.value?.html !== 'string') throw new Error('DOM capture failed')
      return res.result.value
    },

    async domInput(targetId, msg) {
      const sid = await ensureAttached(targetId)
      const evaluate = async expression => (await sendCdp('Runtime.evaluate', { expression, returnByValue: true }, sid))?.result?.value
      if (msg.action === 'scroll') {
        await evaluate(`window.scrollTo(${Number(msg.scrollX) || 0}, ${Number(msg.scrollY) || 0})`)
      } else if (msg.action === 'input') {
        if (!await evaluate(domSetValueExpression(msg.btId, String(msg.value ?? '')))) throw browserError('BROWSER_DOM_TARGET_NOT_FOUND', 404, 'Element not found in the live page')
      } else if (msg.action === 'key') {
        if (msg.btId) await evaluate(domFocusExpression(msg.btId))
        await this.dispatchLiveInput(targetId, { type: 'key', key: msg.key })
      } else if (msg.action === 'click') {
        // data-bt-id first (exact element even if layouts differ), then the mirror's x,y.
        const at = (msg.btId && await evaluate(domTargetExpression(msg.btId))) || (Number.isFinite(msg.x) && Number.isFinite(msg.y) ? { x: msg.x, y: msg.y } : null)
        if (!at) throw browserError('BROWSER_DOM_TARGET_NOT_FOUND', 404, 'Element not found in the live page')
        for (const type of ['mousePressed', 'mouseReleased']) await sendCdp('Input.dispatchMouseEvent', { type, x: at.x, y: at.y, button: 'left', clickCount: 1 }, sid)
      }
    },

    // WebRTC video (Phase 2): peers live in an isolated world of the tab, so page scripts cannot see or alter them.
    async webrtcAnswer(targetId, peerId, sdp, iceServers) {
      const sid = await ensureAttached(targetId)
      let contextId = rtcWorlds.get(targetId)
      if (!contextId) {
        const { frameTree } = await sendCdp('Page.getFrameTree', {}, sid)
        await sendCdp('Runtime.addBinding', { name: WEBRTC_BINDING, executionContextName: WEBRTC_WORLD }, sid)
        contextId = (await sendCdp('Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: WEBRTC_WORLD }, sid)).executionContextId
        await sendCdp('Runtime.evaluate', { expression: WEBRTC_HOST_SOURCE, contextId }, sid)
        rtcWorlds.set(targetId, contextId)
      }
      // userGesture: getDisplayMedia needs user activation.
      const res = await sendCdp('Runtime.evaluate', { expression: webrtcCall('offer', peerId, sdp, iceServers), contextId, awaitPromise: true, returnByValue: true, userGesture: true }, sid)
      if (res?.exceptionDetails || typeof res?.result?.value !== 'string') throw browserError('BROWSER_WEBRTC_OFFER_FAILED', 502, 'Chromium could not answer the WebRTC offer')
      return res.result.value
    },

    async webrtcIce(targetId, peerId, candidate) {
      const contextId = rtcWorlds.get(targetId)
      if (contextId) await sendCdp('Runtime.evaluate', { expression: webrtcCall('ice', peerId, candidate), contextId, awaitPromise: true }, targetSessions.get(targetId))
    },

    async webrtcClose(targetId, peerId) {
      const contextId = rtcWorlds.get(targetId)
      if (contextId) await sendCdp('Runtime.evaluate', { expression: webrtcCall('close', peerId), contextId }, targetSessions.get(targetId)).catch(() => {})
    },

    async screenshot(targetId, { quality = 75 } = {}) {
      const sid = await ensureAttached(targetId)
      const { data } = await sendCdp('Page.captureScreenshot', { format: 'jpeg', quality }, sid)
      return { mime: 'image/jpeg', base64: data }
    },

    async interact(targetId, payload) {
      const sid = await ensureAttached(targetId)
      // A page-side exception or a target that matched nothing is an error the Bot must see, never {ok:true}.
      const evaluate = async expression => {
        const res = await sendCdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sid)
        if (res?.exceptionDetails) throw browserError('BROWSER_INTERACT_FAILED', 422, res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? 'Page script failed')
        return res?.result?.value
      }
      const clickAt = async (x, y) => {
        for (const type of ['mousePressed', 'mouseReleased']) await sendCdp('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }, sid)
      }
      if (payload.action === 'click') {
        if ((typeof payload.selector === 'string' && payload.selector) || (typeof payload.text === 'string' && payload.text)) {
          const target = await evaluate(clickTargetExpression(payload))
          if (!target || target.error) throw browserError(`BROWSER_INTERACT_${target?.error ?? 'NOT_FOUND'}`, 404, CLICK_ERRORS[target?.error] ?? CLICK_ERRORS.NOT_FOUND)
          await clickAt(target.x, target.y)
        } else if (typeof payload.x === 'number' && typeof payload.y === 'number') {
          await clickAt(payload.x, payload.y)
        } else throw browserError('BROWSER_INTERACT_NO_TARGET', 400, 'click needs selector, text, or x and y')
      } else if (payload.action === 'type') {
        if (typeof payload.selector === 'string' && payload.selector) {
          const found = await evaluate(`(() => { let el; try { el = document.querySelector(${JSON.stringify(payload.selector)}) } catch { return 'INVALID_SELECTOR' } if (!el) return 'NOT_FOUND'; el.focus(); el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); return 'ok' })()`)
          if (found !== 'ok') throw browserError(`BROWSER_INTERACT_${found}`, 404, CLICK_ERRORS[found] ?? CLICK_ERRORS.NOT_FOUND)
        }
        if (typeof payload.text === 'string') await sendCdp('Input.insertText', { text: payload.text }, sid)
      } else if (payload.action === 'press') {
        const key = String(payload.key || 'Enter')
        await sendCdp('Input.dispatchKeyEvent', { type: 'keyDown', key, windowsVirtualKeyCode: key === 'Enter' ? 13 : 0 }, sid)
        await sendCdp('Input.dispatchKeyEvent', { type: 'keyUp', key, windowsVirtualKeyCode: key === 'Enter' ? 13 : 0 }, sid)
      } else if (payload.action === 'scroll') {
        await sendCdp('Input.dispatchMouseEvent', { type: 'mouseWheel', x: payload.x ?? 400, y: payload.y ?? 300, deltaX: payload.deltaX ?? 0, deltaY: payload.deltaY ?? 300 }, sid)
      }
      return { ok: true }
    },

    async dispatchLiveInput(targetId, msg) {
      const sid = await ensureAttached(targetId)
      if (msg.type === 'insertText' && typeof msg.text === 'string') {
        await sendCdp('Input.insertText', { text: msg.text }, sid)
      } else if (msg.type === 'key' && typeof msg.key === 'string') {
        const code = msg.key === 'Enter' ? 13 : msg.key === 'Backspace' ? 8 : msg.key === 'Tab' ? 9 : 0
        await sendCdp('Input.dispatchKeyEvent', { type: 'keyDown', key: msg.key, windowsVirtualKeyCode: code }, sid)
        await sendCdp('Input.dispatchKeyEvent', { type: 'keyUp', key: msg.key, windowsVirtualKeyCode: code }, sid)
      } else if (msg.type === 'mouse') {
        await sendCdp('Input.dispatchMouseEvent', {
          type: msg.action,
          x: Number(msg.x) || 0,
          y: Number(msg.y) || 0,
          button: msg.button || 'left',
          clickCount: msg.clickCount || 1,
        }, sid)
      } else if (msg.type === 'wheel') {
        await sendCdp('Input.dispatchMouseEvent', {
          type: 'mouseWheel',
          x: Number(msg.x) || 0,
          y: Number(msg.y) || 0,
          deltaX: Number(msg.deltaX) || 0,
          deltaY: Number(msg.deltaY) || 0,
        }, sid)
      }
    },

    // browser-gemini-tab only: raw CDP limited to one tab (its flat session). Target.* is refused so the holder cannot reach other tabs; dispose() only detaches the listeners.
    async cdpForTarget(targetId) {
      const sid = await ensureAttached(targetId)
      const listeners = new Set()
      return {
        send(method, params = {}) {
          if (typeof method !== 'string' || method.startsWith('Target.')) return Promise.reject(browserError('BROWSER_CDP_FORBIDDEN', 403, 'Target.* is not available on a single-tab CDP handle'))
          return sendCdp(method, params, sid)
        },
        onEvent(fn) {
          const listener = msg => { if (msg.sessionId === sid || msg.method === '__closed') fn(msg) }
          eventListeners.add(listener); listeners.add(listener)
          return () => { eventListeners.delete(listener); listeners.delete(listener) }
        },
        dispose() { for (const l of listeners) eventListeners.delete(l); listeners.clear() },
      }
    },

    async closeTab(targetId) {
      targetSessions.delete(targetId)
      await sendCdp('Target.closeTarget', { targetId }).catch(() => {})
      const ctx = isolatedContexts.get(targetId)
      if (ctx) { isolatedContexts.delete(targetId); await sendCdp('Target.disposeBrowserContext', { browserContextId: ctx }).catch(() => {}) }
    },

    // Closes every page tab not in keep: tabs a previous Body process left in this Chromium (nothing else can reach them). Chromium quits with its last window, so if
    // every page is an orphan one is kept and blanked. Returns how many were closed.
    async sweepTabs(keep = []) {
      const { targetInfos = [] } = await sendCdp('Target.getTargets')
      const pages = targetInfos.filter(t => t.type === 'page')
      const orphans = pages.filter(t => !keep.includes(t.targetId))
      const spare = orphans.length === pages.length ? orphans.pop() : null
      for (const t of orphans) await this.closeTab(t.targetId)
      if (spare) await sendCdp('Page.navigate', { url: 'about:blank' }, await ensureAttached(spare.targetId)).catch(() => {})
      return orphans.length
    },

    async release() {
      ws.close()
      await sidecarJsonRequest(sidecarEndpoint, 'POST', '/v1/profiles/release', { profileSlot }).catch(() => {})
    },

    async close() {
      ws.close()
    },
  }
}

function parseMcpToolJson(result, method) {
  const text = result?.content?.find?.(item => item?.type === 'text')?.text
  if (result?.isError) {
    throw browserError('EXTERNAL_BROWSER_CALL_FAILED', 502, text || `chrome-ops-mcp ${method} failed`)
  }
  if (typeof text !== 'string') return result?.structuredContent ?? {}
  try { return JSON.parse(text) }
  catch { throw browserError('EXTERNAL_BROWSER_INVALID_RESPONSE', 502, `Invalid JSON from chrome-ops-mcp ${method}`) }
}

export function wrapChromeOpsToolCaller({ callTool, close = async () => {} }) {
  return {
    async checkConnected() {
      const status = await callTool('chrome_status', {})
      if (!status?.connected) {
        throw browserError('EXTERNAL_BROWSER_OFFLINE', 503, status?.ambiguousProfiles
          ? 'Multiple Chrome Ops Bridge profiles are connected'
          : 'Chrome Ops Host or Bridge extension is offline')
      }
      return status
    },
    openTab: url => callTool('tab_open', { url, active: false }),
    closeTab: tabId => callTool('tab_close', { tabId }),
    navigate: (tabId, url) => callTool('page_navigate', { tabId, url }),
    reload: tabId => callTool('page_reload', { tabId }),
    snapshot: tabId => callTool('page_snapshot', { tabId }),
    interact: (tabId, payload) => callTool('page_interact', {
      tabId,
      action: payload.action,
      ...(typeof payload.selector === 'string' && payload.selector ? { selector: payload.selector } : {}),
      ...(typeof payload.text === 'string' ? { text: payload.text } : {}),
      ...(typeof payload.key === 'string' && payload.key ? { key: payload.key } : {}),
      ...(typeof payload.x === 'number' ? { x: payload.x } : {}),
      ...(typeof payload.y === 'number' ? { y: payload.y } : {}),
      ...(typeof payload.deltaX === 'number' ? { deltaX: payload.deltaX } : {}),
      ...(typeof payload.deltaY === 'number' ? { deltaY: payload.deltaY } : {}),
      ...(payload.action === 'type' && payload.selector ? { clear: true } : {}),
    }),
    screenshot: tabId => callTool('page_screenshot', { tabId, format: 'jpeg', quality: 75 }),
    close,
  }
}

export function createChromeOpsMcpClientFactory({ project, terminals = () => null, command = 'chrome-ops-mcp' } = {}) {
  return async externalTerminalId => {
    let transportSpec
    if (externalTerminalId) {
      const termService = typeof terminals === 'function' ? terminals() : terminals
      const target = await termService?.connection?.target?.({ terminalId: externalTerminalId }).catch(() => null)
      if (!target?.ssh?.known_hosts_file || !target?.ssh?.identity_agent) {
        throw browserError('EXTERNAL_BROWSER_OFFLINE', 503, `External terminal ${externalTerminalId} is offline or unconfigured`)
      }
      const sshArgs = [
        '-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
        '-o', `UserKnownHostsFile=${target.ssh.known_hosts_file}`,
        ...(target.ssh.host_key_alias ? ['-o', `HostKeyAlias=${target.ssh.host_key_alias}`] : []),
        '-o', `IdentityAgent=${target.ssh.identity_agent}`,
        '-o', 'ForwardAgent=no', '-o', 'ClearAllForwardings=yes',
        '-p', String(target.port ?? 22),
        `${target.user}@${target.host}`, '--', command,
      ]
      transportSpec = seatCommandSpec('/usr/bin/env', ['ssh', ...sshArgs], { project, environment: 'base' })
    } else {
      transportSpec = seatCommandSpec('/usr/bin/env', [command], { project, environment: 'base' })
    }

    const mcpClient = new Client({ name: 'bellteam-browser-external', version: '0.1.0' }, { capabilities: {} })
    try {
      await mcpClient.connect(new StdioClientTransport({ ...transportSpec, stderr: 'ignore' }))
    } catch {
      throw browserError('EXTERNAL_BROWSER_OFFLINE', 503, 'Failed to launch external chrome-ops-mcp')
    }
    const wrapped = wrapChromeOpsToolCaller({
      callTool: async (name, args = {}) => parseMcpToolJson(await mcpClient.callTool({ name, arguments: args }), name),
      close: () => mcpClient.close().catch(() => {}),
    })
    try {
      await wrapped.checkConnected()
    } catch (err) {
      await wrapped.close()
      throw err
    }
    return wrapped
  }
}

export function createExternalChromeOpsDriver({ externalClient }) {
  if (!externalClient) {
    throw browserError('EXTERNAL_BROWSER_OFFLINE', 503, 'External Chrome Ops MCP is not configured or reachable')
  }
  return {
    onTargetEvent() { return () => {} },
    async createTab(url) {
      const res = await externalClient.openTab(url)
      return { targetId: String(res.tabId), url: res.url ?? url, title: res.title ?? url }
    },
    async navigate(targetId, url) {
      await externalClient.navigate(Number(targetId), url)
      return { targetId, url }
    },
    async history() {},
    async reload(targetId) { await externalClient.reload(Number(targetId)) },
    async startScreencast() {},
    async stopScreencast() {},
    async snapshot(targetId) { return externalClient.snapshot(Number(targetId)) },
    async screenshot(targetId) { return externalClient.screenshot(Number(targetId)) },
    async interact(targetId, payload) { return externalClient.interact(Number(targetId), payload) },
    async dispatchLiveInput() {},
    async closeTab(targetId) { await externalClient.closeTab?.(Number(targetId)) },
    async close() { await externalClient.close?.() },
  }
}