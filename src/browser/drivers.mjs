import { request as httpRequest } from 'node:http'
import { browserError } from './settings.mjs'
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

export async function createCdpSidecarDriver({ sidecarEndpoint, profileSlot }) {
  const launched = await sidecarJsonRequest(sidecarEndpoint, 'POST', '/v1/profiles/ensure', { profileSlot })
  if (!launched?.wsEndpoint) throw browserError('BROWSER_SIDECAR_INVALID', 502, 'Sidecar did not return a CDP WebSocket endpoint')
  const viaSocket = !/^https?:\/\//u.test(sidecarEndpoint)
  // The sidecar's Chromium listens on its own loopback only; the parent reaches CDP through the sidecar's unix socket.
  const ws = await connectWebSocketClient(launched.wsEndpoint, viaSocket ? { socketPath: sidecarEndpoint } : {})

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
      for (const fn of eventListeners) { try { fn(msg) } catch {} }
    }
  })
  ws.on('close', () => {
    for (const { reject } of pending.values()) reject(new Error('CDP connection closed'))
    pending.clear()
  })

  function sendCdp(method, params = {}, sessionId = undefined) {
    const id = nextId++
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject })
      ws.send({ id, method, params, ...(sessionId ? { sessionId } : {}) })
    })
  }

  const targetSessions = new Map() // targetId -> cdpSessionId
  await sendCdp('Target.setDiscoverTargets', { discover: true })

  async function ensureAttached(targetId) {
    if (targetSessions.has(targetId)) return targetSessions.get(targetId)
    const { sessionId } = await sendCdp('Target.attachToTarget', { targetId, flatten: true })
    targetSessions.set(targetId, sessionId)
    await sendCdp('Page.enable', {}, sessionId)
    await sendCdp('Runtime.enable', {}, sessionId)
    return sessionId
  }

  return {
    onTargetEvent(handler) {
      const listener = msg => {
        if (msg.method === 'Target.targetCreated') handler({ type: 'created', targetInfo: msg.params?.targetInfo })
        else if (msg.method === 'Target.targetInfoChanged') handler({ type: 'changed', targetInfo: msg.params?.targetInfo })
        else if (msg.method === 'Target.targetDestroyed') handler({ type: 'destroyed', targetId: msg.params?.targetId })
        else if (msg.method === 'Page.screencastFrame') {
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
      const { targetId } = await sendCdp('Target.createTarget', { url })
      await ensureAttached(targetId)
      return { targetId, url, title: url }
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

    async startScreencast(targetId) {
      const sid = await ensureAttached(targetId)
      await sendCdp('Page.startScreencast', { format: 'jpeg', quality: 68, maxWidth: 1280, maxHeight: 800, everyNthFrame: 1 }, sid)
    },

    async stopScreencast(targetId) {
      const sid = targetSessions.get(targetId)
      if (sid) await sendCdp('Page.stopScreencast', {}, sid).catch(() => {})
    },

    async snapshot(targetId) {
      const sid = await ensureAttached(targetId)
      const evalRes = await sendCdp('Runtime.evaluate', {
        expression: `(() => ({
          url: location.href,
          title: document.title,
          text: (document.body?.innerText || '').slice(0, 12000),
          interactive: Array.from(document.querySelectorAll('a,button,input,select,textarea,[role="button"]')).slice(0, 80).map((el, i) => ({
            index: i,
            tag: el.tagName.toLowerCase(),
            type: el.getAttribute('type') || '',
            text: (el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('placeholder') || '').trim().slice(0, 80),
            id: el.id || '',
            name: el.getAttribute('name') || ''
          }))
        }))()`,
        returnByValue: true,
      }, sid)
      return evalRes?.result?.value ?? { url: '', title: '', text: '', interactive: [] }
    },

    async screenshot(targetId) {
      const sid = await ensureAttached(targetId)
      const { data } = await sendCdp('Page.captureScreenshot', { format: 'jpeg', quality: 75 }, sid)
      return { mime: 'image/jpeg', base64: data }
    },

    async interact(targetId, payload) {
      const sid = await ensureAttached(targetId)
      if (payload.action === 'click') {
        if (typeof payload.selector === 'string' && payload.selector) {
          await sendCdp('Runtime.evaluate', {
            expression: `(() => { const el = document.querySelector(${JSON.stringify(payload.selector)}); if (!el) throw new Error('Selector not found'); el.focus?.(); el.click(); return true })()`,
            awaitPromise: true,
          }, sid)
        } else if (typeof payload.x === 'number' && typeof payload.y === 'number') {
          await sendCdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: payload.x, y: payload.y, button: 'left', clickCount: 1 }, sid)
          await sendCdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: payload.x, y: payload.y, button: 'left', clickCount: 1 }, sid)
        }
      } else if (payload.action === 'type') {
        if (typeof payload.selector === 'string' && payload.selector) {
          await sendCdp('Runtime.evaluate', {
            expression: `(() => { const el = document.querySelector(${JSON.stringify(payload.selector)}); if (!el) throw new Error('Selector not found'); el.focus(); el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); })()`,
          }, sid)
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

    async closeTab(targetId) {
      targetSessions.delete(targetId)
      await sendCdp('Target.closeTarget', { targetId }).catch(() => {})
    },

    async close() {
      ws.close()
    },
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
    async close() {},
  }
}
