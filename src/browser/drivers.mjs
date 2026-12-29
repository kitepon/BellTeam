import { createReadStream, createWriteStream } from 'node:fs'
import { rm } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { pipeline } from 'node:stream/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { seatCommandSpec } from '../seat-command.mjs'
import {
  boxFromQuad,
  extractAxInteractiveCandidates,
  FILL_ELEMENT_FN_SOURCE,
  fillSelectorExpression,
  parseKeyCombo,
  shadowSnapshotExpression,
  waitForConditionExpression,
} from './ax-snapshot.mjs'
import { DOM_CAPTURE_EXPRESSION, DOM_WATCHER_SOURCE, domFocusExpression, domSetValueExpression, domTargetExpression, domWatchExpression } from './dom-mirror.mjs'
import { CLICK_ERRORS, clickTargetExpression } from './interact.mjs'
import { PASSKEY_SHIM_SOURCE } from './login.mjs'
import { browserError } from './settings.mjs'
import { WEBRTC_BINDING, WEBRTC_HOST_SOURCE, WEBRTC_WORLD, webrtcCall } from './webrtc.mjs'
import { connectWebSocketClient } from './ws-protocol.mjs'

function sidecarHttpOpts(endpoint, method, path, headers = {}) {
  return endpoint.startsWith('http://') || endpoint.startsWith('https://')
    ? (() => {
        const u = new URL(path, endpoint)
        return { hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers }
      })()
    : { socketPath: endpoint, path, method, headers }
}

export function sidecarJsonRequest(endpoint, method, path, body = null) {
  return new Promise((resolve, reject) => {
    const payload = body ? Buffer.from(JSON.stringify(body), 'utf8') : null
    const headers = payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}
    const req = httpRequest(sidecarHttpOpts(endpoint, method, path, headers), res => {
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

export const releaseSidecarProfile = (endpoint, profileSlot) =>
  sidecarJsonRequest(endpoint, 'POST', '/v1/profiles/release', { profileSlot })

export function sidecarStageFile(endpoint, slot, { localPath = null, buffer = null, fileName, bytes }) {
  return new Promise((resolve, reject) => {
    const path = `/v1/files/stage?slot=${encodeURIComponent(slot)}&name=${encodeURIComponent(fileName)}`
    const req = httpRequest(sidecarHttpOpts(endpoint, 'POST', path, { 'content-type': 'application/octet-stream', 'content-length': bytes }), res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.once('end', () => {
        let parsed = null
        try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch {}
        if (res.statusCode >= 200 && res.statusCode < 300 && parsed?.stagedPath) resolve(parsed)
        else reject(browserError(parsed?.error ?? 'BROWSER_UPLOAD_STAGE_FAILED', res.statusCode || 502, 'Sidecar could not stage upload file'))
      })
    })
    req.once('error', () => reject(browserError('BROWSER_UPLOAD_STAGE_FAILED', 502, 'Sidecar upload stream failed')))
    if (Buffer.isBuffer(buffer)) {
      req.end(buffer)
    } else {
      const stream = createReadStream(localPath)
      stream.once('error', err => { req.destroy(); reject(browserError('BROWSER_UPLOAD_STAGE_FAILED', 500, err.message)) })
      stream.pipe(req)
    }
  })
}

// Named protection: the bytes are held in Body memory on their way to the seat runner's stdin; one download must not exhaust it.
const MAX_TAKE_DOWNLOAD_BYTES = 128 * 1024 * 1024
function sidecarTakeDownload(endpoint, slot, guid) {
  return new Promise((resolve, reject) => {
    const path = `/v1/downloads/take?slot=${encodeURIComponent(slot)}&guid=${encodeURIComponent(guid)}`
    const req = httpRequest(sidecarHttpOpts(endpoint, 'GET', path), res => {
      if (res.statusCode !== 200) {
        res.resume()
        reject(browserError('BROWSER_DOWNLOAD_TRANSFER_FAILED', res.statusCode || 502, `Sidecar download transfer failed (${res.statusCode})`))
        return
      }
      const chunks = []
      let size = 0
      res.on('data', chunk => {
        size += chunk.length
        if (size > MAX_TAKE_DOWNLOAD_BYTES) { res.destroy(); reject(browserError('BROWSER_FILE_TOO_LARGE', 413, `Download exceeds ${MAX_TAKE_DOWNLOAD_BYTES} bytes`)) } else chunks.push(chunk)
      })
      res.once('error', err => reject(browserError('BROWSER_DOWNLOAD_TRANSFER_FAILED', 502, err.message || 'Download stream failed')))
      res.once('end', () => resolve(Buffer.concat(chunks)))
    })
    req.once('error', () => reject(browserError('BROWSER_DOWNLOAD_TRANSFER_FAILED', 502, 'Sidecar download stream unreachable')))
    req.end()
  })
}

// Replies from our own sidecar (accessibility tree, DOM capture, screenshots) easily pass the 2 MiB app-facing cap.
const MAX_CDP_MESSAGE_BYTES = 64 * 1024 * 1024
const INPUT_AX_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton'])

// Ensures the slot's Chromium and opens one CDP connection to it (the driver, and each browser-cdp client).
export async function connectSidecarCdp(sidecarEndpoint, profileSlot) {
  const launched = await sidecarJsonRequest(sidecarEndpoint, 'POST', '/v1/profiles/ensure', { profileSlot })
  if (!launched?.wsEndpoint) throw browserError('BROWSER_SIDECAR_INVALID', 502, 'Sidecar did not return a CDP WebSocket endpoint')
  // The sidecar's Chromium listens on its own loopback only; the parent reaches CDP through the sidecar: its unix socket, or http://host:port on the project network.
  const tcp = /^https?:\/\//u.test(sidecarEndpoint)
  const ws = await connectWebSocketClient(tcp ? new URL(new URL(launched.wsEndpoint).pathname, sidecarEndpoint.replace(/^http/u, 'ws')).href : launched.wsEndpoint, { maxPayload: MAX_CDP_MESSAGE_BYTES, ...(tcp ? {} : { socketPath: sidecarEndpoint }) })
  return { ws, launched }
}

// Visits by Bots must not count as customers: the kitepon.dev counters load nothing while this cookie is set (README "Analytics opt-out").
const optOutCookies = () => [{ name: 'kitepon_analytics_optout', value: '1', domain: '.kitepon.dev', path: '/', secure: true, sameSite: 'Lax', expires: Math.floor(Date.now() / 1000) + 365 * 86_400 }]

export async function createCdpSidecarDriver({ sidecarEndpoint, profileSlot, cdpTimeoutMs = 20_000 }) {
  const { ws, launched } = await connectSidecarCdp(sidecarEndpoint, profileSlot)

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
    for (const { reject } of pending.values()) reject(browserError('BROWSER_CDP_CLOSED', 502, `CDP connection to ${profileSlot} closed`))
    pending.clear()
    for (const fn of eventListeners) { try { fn({ method: '__closed' }) } catch {} }
  })

  function sendCdp(method, params = {}, sessionId = undefined) {
    if (ws.closed) return Promise.reject(browserError('BROWSER_CDP_CLOSED', 502, `CDP connection to ${profileSlot} is closed`))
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
  const targetUidMaps = new Map() // targetId -> Map<uid, { backendNodeId?, centerX?, centerY?, index? }>
  const targetUidNumbers = new Map() // targetId -> { next, byNode: Map<backendNodeId, uid> }: a uid names one element for the life of the tab, so a removed element's uid is never handed to another
  let lastStaged = null // the sidecar path of the last upload that was attached on this driver's slot
  const downloads = new Map() // guid -> { guid, frameId, suggestedFilename, url, state, totalBytes, receivedBytes, updatedAt }; frameId attributes it to a tab (shared/owner slots hold several seats' tabs)
  const downloadWaiters = new Set()
  const isolatedContexts = new Map() // targetId -> browserContextId: tabs of a cookie-less context, disposed with the tab (browser_ux_audit)
  const domWatched = new Set() // targets with the watcher script installed
  const rtcWorlds = new Map() // targetId -> isolated-world execution context holding the WebRTC peers
  const downloadDir = launched.downloadDir ?? `/tmp/bellteam-downloads/${profileSlot}`
  try {
    await sendCdp('Target.setDiscoverTargets', { discover: true })
    await sendCdp('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: downloadDir, eventsEnabled: true }).catch(() => {})
  } catch (err) {
    ws.close()
    throw err
  }
  // A failure is logged, not thrown: it costs one counted visit, not the Bot's browser.
  const setOptOut = browserContextId => sendCdp('Storage.setCookies', { cookies: optOutCookies(), ...(browserContextId ? { browserContextId } : {}) })
    .catch(err => console.warn('[browser] analytics opt-out cookie not set:', err?.code ?? err?.message))
  // Bot profiles only: the owner profile is the Owner's own browsing.
  if (profileSlot === 'shared' || profileSlot.startsWith('seat-')) await setOptOut()

  eventListeners.add(msg => {
    if (msg.method === 'Browser.downloadWillBegin' && msg.params?.guid) {
      const { guid, suggestedFilename = 'download.bin', url = '', frameId = null } = msg.params
      const prev = downloads.get(guid)
      downloads.set(guid, {
        guid,
        frameId,
        suggestedFilename: suggestedFilename || prev?.suggestedFilename || 'download.bin',
        url,
        state: prev?.state ?? 'inProgress',
        totalBytes: prev?.totalBytes ?? 0,
        receivedBytes: prev?.receivedBytes ?? 0,
        updatedAt: Date.now(),
      })
      if (downloads.size > 64) downloads.delete(downloads.keys().next().value)
      for (const wake of downloadWaiters) wake()
    } else if (msg.method === 'Browser.downloadProgress' && msg.params?.guid) {
      const { guid, state = 'inProgress', totalBytes = 0, receivedBytes = 0 } = msg.params
      const prev = downloads.get(guid) ?? { guid, suggestedFilename: 'download.bin', url: '' }
      downloads.set(guid, { ...prev, state, totalBytes, receivedBytes, updatedAt: Date.now() })
      for (const wake of downloadWaiters) wake()
    }
  })

  // Concurrent callers share one attach: a later input must not be sent while the tab is still being set up.
  const attaching = new Map() // targetId -> promise of the attach in flight
  function ensureAttached(targetId) {
    if (attaching.has(targetId)) return attaching.get(targetId)
    if (targetSessions.has(targetId)) return Promise.resolve(targetSessions.get(targetId))
    const attach = attachTarget(targetId).finally(() => attaching.delete(targetId))
    attaching.set(targetId, attach)
    return attach
  }
  async function attachTarget(targetId) {
    const { sessionId } = await sendCdp('Target.attachToTarget', { targetId, flatten: true })
    targetSessions.set(targetId, sessionId)
    await sendCdp('Page.enable', {}, sessionId)
    await sendCdp('Runtime.enable', {}, sessionId)
    await sendCdp('Emulation.setFocusEmulationEnabled', { enabled: true }, sessionId).catch(() => {})
    await sendCdp('Page.addScriptToEvaluateOnNewDocument', { source: PASSKEY_SHIM_SOURCE }, sessionId)
    await sendCdp('Runtime.evaluate', { expression: PASSKEY_SHIM_SOURCE }, sessionId).catch(() => {})
    return sessionId
  }

  async function resolveUidEntry(sid, targetId, uid) {
    const table = targetUidMaps.get(targetId)
    const entry = table?.get(uid)
    if (!entry) {
      throw browserError('BROWSER_UID_STALE', 409, `Element uid "${uid}" is unknown or stale; call browser_snapshot to refresh uids`)
    }
    if (Number.isInteger(entry.backendNodeId)) {
      await sendCdp('DOM.scrollIntoViewIfNeeded', { backendNodeId: entry.backendNodeId }, sid).catch(() => {})
      const boxRes = await sendCdp('DOM.getBoxModel', { backendNodeId: entry.backendNodeId }, sid).catch(() => null)
      const box = boxFromQuad(boxRes?.model?.content)
      if (!box) {
        throw browserError('BROWSER_UID_STALE', 409, `Element uid "${uid}" is no longer visible; call browser_snapshot to refresh uids`)
      }
      return { backendNodeId: entry.backendNodeId, x: box.centerX, y: box.centerY, box }
    }
    if (Number.isFinite(entry.centerX) && Number.isFinite(entry.centerY)) {
      return { backendNodeId: null, x: entry.centerX, y: entry.centerY, box: entry.box ?? null }
    }
    throw browserError('BROWSER_UID_STALE', 409, `Element uid "${uid}" has no visible box; call browser_snapshot to refresh uids`)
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
        await setOptOut(browserContextId)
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

    // Accessibility-tree + open-Shadow-DOM snapshot with stable per-snapshot uids and optional viewport boxes.
    async snapshot(targetId, { maxInteractive = 80, maxText = 12000, includeBoxes = false } = {}) {
      const sid = await ensureAttached(targetId)
      const limit = Math.min(300, Math.max(1, Math.round(Number(maxInteractive) || 80)))
      const textLimit = Math.min(50_000, Math.max(200, Math.round(Number(maxText) || 12000)))
      const evalRes = await sendCdp('Runtime.evaluate', {
        expression: shadowSnapshotExpression({ limit, textLimit }),
        returnByValue: true,
      }, sid)
      const domSnap = evalRes?.result?.value ?? { url: '', title: '', text: '', interactive: [] }
      const uidMap = new Map()

      const axTree = await sendCdp('Accessibility.getFullAXTree', {}, sid).catch(() => null)
      const axCandidates = Array.isArray(axTree?.nodes) ? extractAxInteractiveCandidates(axTree.nodes) : []
      if (axCandidates.length > 0) {
        // Sent together on the one CDP link: a round trip per element took 120 ms for 600 of them.
        const enriched = await Promise.all(axCandidates.slice(0, limit * 2).map(async cand => {
          const boxRes = await sendCdp('DOM.getBoxModel', { backendNodeId: cand.backendNodeId }, sid).catch(() => null)
          const box = boxFromQuad(boxRes?.model?.content)
          // The AX tree exposes no input type: ask the backing DOM node, and never let a password's value reach the snapshot (text falls back to value when unnamed).
          let secret = false
          if (INPUT_AX_ROLES.has(cand.role.toLowerCase())) {
            const desc = await sendCdp('DOM.describeNode', { backendNodeId: cand.backendNodeId }, sid).catch(() => null)
            const attrs = desc?.node?.attributes ?? []
            secret = String(desc?.node?.nodeName ?? '').toLowerCase() === 'input'
              && attrs.some((a, idx) => idx % 2 === 0 && a.toLowerCase() === 'type' && String(attrs[idx + 1] ?? '').toLowerCase() === 'password')
          }
          return { ...(secret ? { ...cand, value: '', text: cand.name, type: 'password' } : cand), visible: Boolean(box), box }
        }))
        const ordered = enriched.filter(e => e.visible).concat(enriched.filter(e => !e.visible)).slice(0, limit)
        const numbers = targetUidNumbers.get(targetId) ?? { next: 1, byNode: new Map() }
        const interactive = ordered.map((item, i) => {
          const uid = numbers.byNode.get(item.backendNodeId) ?? `e${numbers.next++}`
          uidMap.set(uid, {
            backendNodeId: item.backendNodeId,
            centerX: item.box?.centerX,
            centerY: item.box?.centerY,
            box: item.box,
          })
          return {
            index: i,
            uid,
            tag: item.role,
            role: item.role,
            type: item.type,
            text: item.text.slice(0, 80),
            ...(item.value ? { value: item.value.slice(0, 80) } : {}),
            id: '',
            name: '',
            visible: item.visible,
            ...(item.disabled ? { disabled: true } : {}),
            ...(item.checked !== undefined ? { checked: item.checked } : {}),
            ...(item.expanded !== undefined ? { expanded: item.expanded } : {}),
            ...(includeBoxes && item.box ? { box: { x: item.box.x, y: item.box.y, width: item.box.width, height: item.box.height } } : {}),
          }
        })
        targetUidMaps.set(targetId, uidMap)
        numbers.byNode = new Map([...uidMap].map(([uid, e]) => [e.backendNodeId, uid]))
        targetUidNumbers.set(targetId, numbers)
        return {
          url: domSnap.url ?? '',
          title: domSnap.title ?? '',
          text: domSnap.text ?? '',
          totalInteractive: axCandidates.length,
          interactive,
        }
      }

      const fallbackItems = Array.isArray(domSnap.interactive) ? domSnap.interactive.map((item, i) => {
        const uid = item.uid || `dom-${i}`
        if (item.box) {
          uidMap.set(uid, {
            backendNodeId: null,
            centerX: Math.round(item.box.x + item.box.width / 2),
            centerY: Math.round(item.box.y + item.box.height / 2),
            box: item.box,
          })
        }
        const out = { ...item, uid }
        if (!includeBoxes) delete out.box
        return out
      }) : []
      targetUidMaps.set(targetId, uidMap)
      return { ...domSnap, interactive: fallbackItems }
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
      const resolvePoint = async ({ uid, selector, text, x, y }, label = 'action') => {
        if (typeof uid === 'string' && uid.trim()) return resolveUidEntry(sid, targetId, uid.trim())
        if ((typeof selector === 'string' && selector) || (typeof text === 'string' && text)) {
          const target = await evaluate(clickTargetExpression({ selector, text }))
          if (!target || target.error) throw browserError(`BROWSER_INTERACT_${target?.error ?? 'NOT_FOUND'}`, 404, CLICK_ERRORS[target?.error] ?? CLICK_ERRORS.NOT_FOUND)
          return { backendNodeId: null, x: target.x, y: target.y }
        }
        if (typeof x === 'number' && typeof y === 'number') return { backendNodeId: null, x, y }
        throw browserError('BROWSER_INTERACT_NO_TARGET', 400, `${label} needs uid, selector, text, or x and y`)
      }
      const pressKeyCombo = async rawKey => {
        const parsed = parseKeyCombo(rawKey)
        const base = {
          key: parsed.key,
          ...(parsed.code ? { code: parsed.code } : {}),
          windowsVirtualKeyCode: parsed.windowsVirtualKeyCode,
          ...(parsed.modifiers ? { modifiers: parsed.modifiers } : {}),
        }
        await sendCdp('Input.dispatchKeyEvent', { type: 'keyDown', ...base, ...(parsed.text ? { text: parsed.text } : {}) }, sid)
        await sendCdp('Input.dispatchKeyEvent', { type: 'keyUp', ...base }, sid)
      }
      const clickAt = async (x, y, { button = 'left', dblClick = false } = {}) => {
        const clicks = dblClick ? [1, 2] : [1]
        for (const clickCount of clicks) {
          for (const type of ['mousePressed', 'mouseReleased']) {
            await sendCdp('Input.dispatchMouseEvent', { type, x, y, button, clickCount }, sid)
          }
        }
      }
      if (payload.action === 'click') {
        const pt = await resolvePoint(payload, 'click')
        await clickAt(pt.x, pt.y, { button: payload.button || 'left', dblClick: Boolean(payload.dblClick) })
      } else if (payload.action === 'hover') {
        const pt = await resolvePoint(payload, 'hover')
        await sendCdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y, button: 'none' }, sid)
      } else if (payload.action === 'drag') {
        const fromPt = await resolvePoint(payload, 'drag source')
        const toPt = await resolvePoint({ uid: payload.toUid, selector: payload.toSelector, text: payload.toText, x: payload.toX, y: payload.toY }, 'drag destination')
        const steps = 8
        await sendCdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: fromPt.x, y: fromPt.y, button: 'none' }, sid)
        await sendCdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: fromPt.x, y: fromPt.y, button: 'left', clickCount: 1 }, sid)
        for (let i = 1; i <= steps; i++) {
          const x = Math.round(fromPt.x + ((toPt.x - fromPt.x) * i) / steps)
          const y = Math.round(fromPt.y + ((toPt.y - fromPt.y) * i) / steps)
          await sendCdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'left', buttons: 1 }, sid)
        }
        await sendCdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: toPt.x, y: toPt.y, button: 'left', clickCount: 1 }, sid)
      } else if (payload.action === 'fill') {
        const val = String(payload.value ?? payload.text ?? '')
        if (typeof payload.uid === 'string' && payload.uid.trim()) {
          const entry = await resolveUidEntry(sid, targetId, payload.uid.trim())
          if (Number.isInteger(entry.backendNodeId)) {
            const resolved = await sendCdp('DOM.resolveNode', { backendNodeId: entry.backendNodeId }, sid).catch(() => null)
            const objectId = resolved?.object?.objectId
            if (!objectId) throw browserError('BROWSER_UID_STALE', 409, `Element uid "${payload.uid}" could not be resolved; call browser_snapshot`)
            const callRes = await sendCdp('Runtime.callFunctionOn', {
              objectId,
              functionDeclaration: FILL_ELEMENT_FN_SOURCE,
              arguments: [{ value: val }],
              returnByValue: true,
            }, sid)
            const out = callRes?.result?.value
            if (out?.error) throw browserError(`BROWSER_INTERACT_${out.error}`, 404, out.error)
          } else {
            await clickAt(entry.x, entry.y)
            await pressKeyCombo('Control+A')
            await pressKeyCombo('Backspace')
            if (val) await sendCdp('Input.insertText', { text: val }, sid)
          }
        } else if (typeof payload.selector === 'string' && payload.selector) {
          const out = await evaluate(fillSelectorExpression(payload.selector, val))
          if (!out || out.error) throw browserError(`BROWSER_INTERACT_${out?.error ?? 'NOT_FOUND'}`, 404, CLICK_ERRORS[out?.error] ?? out?.error ?? CLICK_ERRORS.NOT_FOUND)
        } else {
          throw browserError('BROWSER_INTERACT_NO_TARGET', 400, 'fill needs uid or selector')
        }
      } else if (payload.action === 'type') {
        if (typeof payload.uid === 'string' && payload.uid.trim()) {
          const pt = await resolveUidEntry(sid, targetId, payload.uid.trim())
          if (Number.isInteger(pt.backendNodeId)) await sendCdp('DOM.focus', { backendNodeId: pt.backendNodeId }, sid).catch(() => clickAt(pt.x, pt.y))
          else await clickAt(pt.x, pt.y)
        } else if (typeof payload.selector === 'string' && payload.selector) {
          const found = await evaluate(`(() => { let el; try { el = document.querySelector(${JSON.stringify(payload.selector)}) } catch { return 'INVALID_SELECTOR' } if (!el) return 'NOT_FOUND'; el.focus(); el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); return 'ok' })()`)
          if (found !== 'ok') throw browserError(`BROWSER_INTERACT_${found}`, 404, CLICK_ERRORS[found] ?? CLICK_ERRORS.NOT_FOUND)
        }
        if (typeof payload.text === 'string') await sendCdp('Input.insertText', { text: payload.text }, sid)
        if (typeof payload.submitKey === 'string' && payload.submitKey) await pressKeyCombo(payload.submitKey)
      } else if (payload.action === 'press') {
        await pressKeyCombo(payload.key || 'Enter')
      } else if (payload.action === 'scroll') {
        let sx = payload.x ?? 400, sy = payload.y ?? 300
        if (typeof payload.uid === 'string' && payload.uid.trim()) {
          const pt = await resolveUidEntry(sid, targetId, payload.uid.trim())
          sx = pt.x; sy = pt.y
        }
        await sendCdp('Input.dispatchMouseEvent', { type: 'mouseWheel', x: sx, y: sy, deltaX: payload.deltaX ?? 0, deltaY: payload.deltaY ?? 300 }, sid)
      }
      return { ok: true }
    },

    async waitFor(targetId, { texts = [], selector = '', state = 'visible', timeoutMs = 15_000 } = {}) {
      const sid = await ensureAttached(targetId)
      const cap = Math.min(120_000, Math.max(200, Number(timeoutMs) || 15_000))
      const deadline = Date.now() + cap
      const expr = waitForConditionExpression({ texts, selector, state })
      while (Date.now() <= deadline) {
        const res = await sendCdp('Runtime.evaluate', { expression: expr, returnByValue: true }, sid).catch(() => null)
        const val = res?.result?.value
        if (val?.error === 'INVALID_SELECTOR') throw browserError('BROWSER_INTERACT_INVALID_SELECTOR', 400, CLICK_ERRORS.INVALID_SELECTOR)
        if (val?.satisfied) return { ok: true, state, matchedBy: val.matchedBy ?? null }
        if (Date.now() + 200 > deadline) break
        await new Promise(r => setTimeout(r, 200))
      }
      throw browserError('BROWSER_WAIT_TIMEOUT', 504, `Timed out after ${cap}ms waiting for ${state}: ${selector || texts.join(', ')}`)
    },

    async uploadFile(targetId, { uid, selector, text, localPath = null, buffer = null, fileName, bytes }) {
      const sid = await ensureAttached(targetId)
      const staged = await sidecarStageFile(sidecarEndpoint, profileSlot, { localPath, buffer, fileName, bytes })
      // Chromium reads the file when the form is submitted, long after setFileInputFiles: an attached file stays until the next upload on this slot or the sidecar's age sweep.
      if (lastStaged) await sidecarJsonRequest(sidecarEndpoint, 'POST', '/v1/files/unstage', { stagedPath: lastStaged }).catch(() => {})
      lastStaged = null
      let attached = false
      try {
        if (typeof uid === 'string' && uid.trim()) {
          const entry = await resolveUidEntry(sid, targetId, uid.trim())
          if (Number.isInteger(entry.backendNodeId)) {
            const desc = await sendCdp('DOM.describeNode', { backendNodeId: entry.backendNodeId }, sid).catch(() => null)
            const attrs = desc?.node?.attributes ?? []
            const isFileInput = String(desc?.node?.nodeName ?? '').toLowerCase() === 'input'
              && attrs.some((a, idx) => idx % 2 === 0 && a.toLowerCase() === 'type' && String(attrs[idx + 1] ?? '').toLowerCase() === 'file')
            if (isFileInput) {
              await sendCdp('DOM.setFileInputFiles', { files: [staged.stagedPath], backendNodeId: entry.backendNodeId }, sid)
              attached = true
              return { ok: true, mode: 'direct_input', fileName, bytes }
            }
          }
        } else if (typeof selector === 'string' && selector && !text) {
          await sendCdp('DOM.enable', {}, sid).catch(() => {})
          const doc = await sendCdp('DOM.getDocument', { depth: 1 }, sid).catch(() => null)
          const q = doc?.root?.nodeId ? await sendCdp('DOM.querySelector', { nodeId: doc.root.nodeId, selector }, sid).catch(() => null) : null
          if (q?.nodeId) {
            const desc = await sendCdp('DOM.describeNode', { nodeId: q.nodeId }, sid).catch(() => null)
            const attrs = desc?.node?.attributes ?? []
            const isFileInput = String(desc?.node?.nodeName ?? '').toLowerCase() === 'input'
              && attrs.some((a, idx) => idx % 2 === 0 && a.toLowerCase() === 'type' && String(attrs[idx + 1] ?? '').toLowerCase() === 'file')
            if (isFileInput) {
              await sendCdp('DOM.setFileInputFiles', { files: [staged.stagedPath], nodeId: q.nodeId }, sid)
              attached = true
              return { ok: true, mode: 'direct_input', fileName, bytes }
            }
          }
        }

        // Non-input button or hidden file input: intercept the opened FileChooser dialog and inject the staged file.
        await sendCdp('Page.setInterceptFileChooserDialog', { enabled: true }, sid)
        let cancelChooser = () => {}
        try {
          const chooserPromise = new Promise((resolveChooser, rejectChooser) => {
            const timer = setTimeout(() => {
              eventListeners.delete(onChooser)
              rejectChooser(browserError('BROWSER_UPLOAD_CHOOSER_TIMEOUT', 504, 'Target did not open a file chooser within 5s; pass the file input or upload button uid/selector'))
            }, 5_000)
            timer.unref?.()
            function onChooser(msg) {
              if (msg.method === 'Page.fileChooserOpened' && msg.sessionId === sid) {
                clearTimeout(timer)
                eventListeners.delete(onChooser)
                resolveChooser(msg.params ?? {})
              }
            }
            eventListeners.add(onChooser)
            cancelChooser = () => { clearTimeout(timer); eventListeners.delete(onChooser) }
          })
          // The click may throw or outlast the 5 s timer before the await below: an unhandled rejection would end the whole Body process.
          chooserPromise.catch(() => {})
          await this.interact(targetId, { action: 'click', uid, selector, text })
          const chooser = await chooserPromise
          if (!Number.isInteger(chooser.backendNodeId)) {
            throw browserError('BROWSER_UPLOAD_CHOOSER_UNSUPPORTED', 422, 'File chooser opened without a backing DOM input node')
          }
          await sendCdp('DOM.setFileInputFiles', { files: [staged.stagedPath], backendNodeId: chooser.backendNodeId }, sid)
          attached = true
          return { ok: true, mode: 'file_chooser', fileName, bytes }
        } finally {
          cancelChooser()
          await sendCdp('Page.setInterceptFileChooserDialog', { enabled: false }, sid).catch(() => {})
        }
      } finally {
        if (attached) lastStaged = staged.stagedPath
        else await sidecarJsonRequest(sidecarEndpoint, 'POST', '/v1/files/unstage', { stagedPath: staged.stagedPath }).catch(() => {})
      }
    },

    async downloadFile(targetId, { trigger = null, guid = null, allocateDest, timeoutMs = 60_000, allowedTargets = [targetId] }) {
      await ensureAttached(targetId)
      const cap = Math.min(300_000, Math.max(500, Number(timeoutMs) || 60_000))
      // A download belongs to the caller only when its frame is a frame of one of the caller's own tabs (main frame id == targetId; subframes via the frame tree). Unattributed downloads are never takeable.
      const ownFrames = new Set()
      const refreshOwnFrames = async () => {
        const walk = node => { if (node?.frame?.id) ownFrames.add(node.frame.id); for (const child of node?.childFrames ?? []) walk(child) }
        for (const id of allowedTargets) {
          ownFrames.add(id)
          try { walk((await sendCdp('Page.getFrameTree', {}, await ensureAttached(id))).frameTree) } catch { /* tab gone: main frame id already counted */ }
        }
      }
      const mine = () => [...downloads.values()].filter(d => d.frameId && ownFrames.has(d.frameId))
      await refreshOwnFrames()
      const knownCompletedBefore = new Set(mine().filter(d => d.state === 'completed').map(d => d.guid))
      if (trigger) await this.interact(targetId, { action: 'click', ...trigger })

      const deadline = Date.now() + cap
      const pick = async () => {
        if (downloads.size) await refreshOwnFrames()
        const items = mine()
        if (guid) return items.find(d => d.guid === guid) ?? null
        if (trigger) return items.reverse().find(d => !knownCompletedBefore.has(d.guid)) ?? null
        return items.at(-1) ?? null
      }

      let found = await pick()
      while (!found || found.state === 'inProgress') {
        const remaining = deadline - Date.now()
        if (remaining <= 0) {
          throw browserError('BROWSER_DOWNLOAD_TIMEOUT', 504, `Download did not complete within ${cap}ms`)
        }
        await new Promise(resolveWait => {
          const timer = setTimeout(() => { downloadWaiters.delete(wake); resolveWait() }, Math.min(250, remaining))
          timer.unref?.()
          function wake() { clearTimeout(timer); downloadWaiters.delete(wake); resolveWait() }
          downloadWaiters.add(wake)
        })
        found = await pick()
      }
      if (found.state !== 'completed') {
        throw browserError('BROWSER_DOWNLOAD_CANCELED', 409, `Browser download ${found.guid} ended in state: ${found.state}`)
      }
      downloads.delete(found.guid)
      const allocated = await allocateDest(found.suggestedFilename || 'download.bin')
      await allocated.write(await sidecarTakeDownload(sidecarEndpoint, profileSlot, found.guid))
      return {
        ok: true,
        guid: found.guid,
        suggestedFilename: found.suggestedFilename,
        fileName: allocated.fileName,
        savedPath: allocated.destPath,
        relativePath: allocated.relativePath,
        remoteSeat: Boolean(allocated.remoteSeat),
        bytes: found.totalBytes || found.receivedBytes || 0,
      }
    },

    async dispatchLiveInput(targetId, msg) {
      const sid = await ensureAttached(targetId)
      if (msg.type === 'insertText' && typeof msg.text === 'string') {
        await sendCdp('Input.insertText', { text: msg.text }, sid)
      } else if (msg.type === 'key' && typeof msg.key === 'string') {
        const code = msg.key === 'Enter' ? 13 : msg.key === 'Backspace' ? 8 : msg.key === 'Tab' ? 9 : 0
        // Both frames go out at once, so no later input slips between them.
        await Promise.all(['keyDown', 'keyUp'].map(type => sendCdp('Input.dispatchKeyEvent', { type, key: msg.key, windowsVirtualKeyCode: code }, sid)))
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
      targetUidMaps.delete(targetId)
      targetUidNumbers.delete(targetId)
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
      await releaseSidecarProfile(sidecarEndpoint, profileSlot).catch(() => {})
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

export function wrapChromeOpsToolCaller({ callTool, close = async () => {}, closed = undefined }) {
  return {
    closed,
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
        '-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=3', // a dead network ends ssh, which closes the transport
        '-p', String(target.port ?? 22),
        `${target.user}@${target.host}`, '--', command,
      ]
      transportSpec = seatCommandSpec('/usr/bin/env', ['ssh', ...sshArgs], { project, environment: 'base' })
    } else {
      transportSpec = seatCommandSpec('/usr/bin/env', [command], { project, environment: 'base' })
    }

    const mcpClient = new Client({ name: 'bellteam-browser-external', version: '0.1.0' }, { capabilities: {} })
    const closed = new Promise(resolve => { mcpClient.onclose = resolve }) // child exit or close(); a promise so a late listener still hears it
    try {
      await mcpClient.connect(new StdioClientTransport({ ...transportSpec, stderr: 'ignore' }))
    } catch {
      throw browserError('EXTERNAL_BROWSER_OFFLINE', 503, 'Failed to launch external chrome-ops-mcp')
    }
    const wrapped = wrapChromeOpsToolCaller({
      callTool: async (name, args = {}) => parseMcpToolJson(await mcpClient.callTool({ name, arguments: args }), name),
      close: () => mcpClient.close().catch(() => {}),
      closed,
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
    onTargetEvent(handler) { void externalClient.closed?.then(() => handler({ type: 'closed' })); return () => {} },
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