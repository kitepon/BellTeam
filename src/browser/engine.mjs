import { randomUUID } from 'node:crypto'
import { createCdpSidecarDriver, createExternalChromeOpsDriver } from './drivers.mjs'
import { assertSafeNavigationUrl, browserError, BrowserSettingsStore } from './settings.mjs'

export function profileSlotKey(profileMode, botId) {
  if (profileMode === 'owner') return 'owner'
  if (profileMode === 'per_bot') return `bot-${botId || 'owner'}`
  return 'shared'
}

export function createBrowserService({
  root,
  bots,
  settingsStore = new BrowserSettingsStore({ root }),
  sidecarEndpoint = process.env.BELLTEAM_BROWSER_SIDECAR ?? '/run/bellteam-browser/sidecar.sock',
  externalClientFactory = null,
  driverFactory = null,
  onHandoff = null,
  onSessionOpened = null,
  allowInternalPreviewOrigin = null,
  now = () => Date.now(),
} = {}) {
  const drivers = new Map() // driverKey -> Promise<driver>
  const sessions = new Map() // sessionId -> session
  let reaperTimer = null

  async function getDriver(engine, slot, externalTerminalId) {
    const key = engine === 'external' ? `external:${externalTerminalId || 'local'}` : `builtin:${slot}`
    if (!drivers.has(key)) {
      const creating = (async () => {
        const driver = driverFactory
          ? await driverFactory({ engine, profileSlot: slot, externalTerminalId })
          : engine === 'external'
            ? createExternalChromeOpsDriver({ externalClient: await externalClientFactory?.(externalTerminalId) })
            : await createCdpSidecarDriver({ sidecarEndpoint, profileSlot: slot })
        driver.onTargetEvent?.(event => handleDriverEvent(key, event))
        return driver
      })()
      creating.catch(() => drivers.delete(key))
      drivers.set(key, creating)
    }
    return drivers.get(key)
  }

  function broadcastState(session) {
    const payload = {
      type: 'state',
      sessionId: session.sessionId,
      profileMode: session.profileMode,
      engine: session.engine,
      activeTargetId: session.activeTargetId,
      currentUrl: session.allowedTargets.get(session.activeTargetId)?.url ?? session.currentUrl,
      handoffReason: session.handoffReason,
      viewport: { width: 1280, height: 800 },
      tabs: [...session.allowedTargets.values()],
    }
    for (const sub of session.subscribers) sub.send(payload)
  }

  function handleDriverEvent(driverKey, event) {
    if (event.type === 'closed') {
      drivers.delete(driverKey)
      return
    }
    if (event.type === 'created' && event.targetInfo) {
      const { targetId, openerId, url, title, type } = event.targetInfo
      if (type && type !== 'page') return
      if (!openerId) return
      // Option A OAuth popup follow: bind child popup strictly to the session that owns openerId!
      for (const session of sessions.values()) {
        if (session.driverKey === driverKey && session.allowedTargets.has(openerId)) {
          session.allowedTargets.set(targetId, {
            targetId,
            openerId,
            url: url || 'about:blank',
            title: title || url || 'Popup',
            isPopup: true,
          })
          const previous = session.activeTargetId
          session.activeTargetId = targetId
          session.lastFrame = null
          session.currentUrl = url || session.currentUrl
          if (session.subscribers.size > 0) {
            void session.driver.stopScreencast(previous).catch(() => {})
            void session.driver.startScreencast(targetId).catch(() => {})
          }
          broadcastState(session)
          break
        }
      }
    } else if (event.type === 'changed' && event.targetInfo) {
      const { targetId, url, title } = event.targetInfo
      for (const session of sessions.values()) {
        if (session.driverKey === driverKey && session.allowedTargets.has(targetId)) {
          const entry = session.allowedTargets.get(targetId)
          if (url) entry.url = url
          if (title) entry.title = title
          if (session.activeTargetId === targetId && url) session.currentUrl = url
          broadcastState(session)
        }
      }
    } else if (event.type === 'destroyed' && event.targetId) {
      for (const session of sessions.values()) {
        if (session.driverKey === driverKey && session.allowedTargets.has(event.targetId)) {
          const removed = session.allowedTargets.get(event.targetId)
          session.allowedTargets.delete(event.targetId)
          if (session.activeTargetId === event.targetId) {
            const fallback = (removed?.openerId && session.allowedTargets.has(removed.openerId))
              ? removed.openerId
              : session.allowedTargets.keys().next().value ?? null
            session.activeTargetId = fallback
            session.lastFrame = null
            if (fallback) {
              session.currentUrl = session.allowedTargets.get(fallback)?.url ?? session.currentUrl
              if (session.subscribers.size > 0) void session.driver.startScreencast(fallback).catch(() => {})
            }
          }
          broadcastState(session)
        }
      }
    } else if (event.type === 'frame' && event.targetId) {
      for (const session of sessions.values()) {
        if (session.driverKey === driverKey && session.activeTargetId === event.targetId) {
          // Kept so a device attaching later to a static page sees the page at once instead of a blank until it changes.
          session.lastFrame = { type: 'frame', targetId: event.targetId, mime: event.mime || 'image/jpeg', data: event.data }
          for (const sub of session.subscribers) sub.send(session.lastFrame)
        }
      }
    }
  }

  function touch(session) {
    session.lastActiveAt = now()
  }

  function requireSessionForActor(sessionId, { actorKind, botId = null }) {
    const session = sessions.get(sessionId)
    if (!session) throw browserError('BROWSER_SESSION_NOT_FOUND', 404, `Browser session not found: ${sessionId}`)
    if (actorKind === 'bot' && session.ownerBotId !== botId) {
      throw browserError('BROWSER_TAB_FORBIDDEN', 403, 'This browser session belongs to another Bot or the Owner')
    }
    touch(session)
    return session
  }

  async function closeSessionInternal(sessionId) {
    const session = sessions.get(sessionId)
    if (!session) return false
    sessions.delete(sessionId)
    session.lastFrame = null
    for (const sub of session.subscribers) sub.close()
    session.subscribers.clear()
    for (const targetId of session.allowedTargets.keys()) {
      await session.driver.closeTab(targetId).catch(() => {})
    }
    return true
  }

  async function enforceCapacity(maxConcurrentSessions) {
    const idleTimeoutMs = settingsStore.configuration().settings.idleTimeoutSec * 1000
    const current = now()
    for (const s of [...sessions.values()]) {
      if (!s.handoffReason && s.subscribers.size === 0 && current - s.lastActiveAt >= idleTimeoutMs) {
        await closeSessionInternal(s.sessionId)
      }
    }
    while (sessions.size >= maxConcurrentSessions) {
      const candidate = [...sessions.values()]
        .filter(s => !s.handoffReason && s.subscribers.size === 0)
        .sort((a, b) => a.lastActiveAt - b.lastActiveAt)[0]
      if (!candidate) throw browserError('BROWSER_CAPACITY_REACHED', 429, `Maximum concurrent browser sessions (${maxConcurrentSessions}) reached`)
      await closeSessionInternal(candidate.sessionId)
    }
  }

  return {
    settingsStore,

    async initialize() {
      await settingsStore.initialize()
      reaperTimer = setInterval(() => {
        const idleTimeoutMs = settingsStore.configuration().settings.idleTimeoutSec * 1000
        const current = now()
        for (const s of [...sessions.values()]) {
          if (!s.handoffReason && s.subscribers.size === 0 && current - s.lastActiveAt >= idleTimeoutMs) {
            void closeSessionInternal(s.sessionId)
          }
        }
      }, 30_000)
      reaperTimer.unref?.()
    },

    listSessions() {
      return [...sessions.values()].map(s => ({
        sessionId: s.sessionId,
        ownerBotId: s.ownerBotId,
        engine: s.engine,
        profileMode: s.profileMode,
        profileSlot: s.profileSlot,
        currentUrl: s.allowedTargets.get(s.activeTargetId)?.url ?? s.currentUrl,
        title: s.allowedTargets.get(s.activeTargetId)?.title ?? '',
        handoffReason: s.handoffReason,
        tabCount: s.allowedTargets.size,
        lastActiveAt: new Date(s.lastActiveAt).toISOString(),
      }))
    },

    async openSession({ actorKind, botId = null, url = 'https://accounts.google.com/', engine = undefined, profileMode = undefined }) {
      const resolved = settingsStore.resolveForBot(botId, { engine, profileMode })
      const safeUrl = assertSafeNavigationUrl(url, { allowInternalPreviewOrigin })
      await enforceCapacity(resolved.maxConcurrentSessions)

      const slot = profileSlotKey(resolved.profileMode, botId)
      const driverKey = resolved.engine === 'external' ? `external:${resolved.externalTerminalId || 'local'}` : `builtin:${slot}`
      const driver = await getDriver(resolved.engine, slot, resolved.externalTerminalId)
      const created = await driver.createTab(safeUrl)
      const sessionId = randomUUID()
      const session = {
        sessionId,
        ownerBotId: actorKind === 'bot' ? botId : null,
        engine: resolved.engine,
        profileMode: resolved.profileMode,
        profileSlot: slot,
        driverKey,
        driver,
        activeTargetId: created.targetId,
        currentUrl: created.url || safeUrl,
        handoffReason: null,
        allowedTargets: new Map([[created.targetId, {
          targetId: created.targetId,
          openerId: null,
          url: created.url || safeUrl,
          title: created.title || safeUrl,
          isPopup: false,
        }]]),
        subscribers: new Set(),
        lastFrame: null,
        lastActiveAt: now(),
      }
      const countFor = id => [...sessions.values()].filter(s => s.ownerBotId === id).length
      const previousCountForBot = countFor(session.ownerBotId)
      const previousTotalCount = sessions.size
      sessions.set(sessionId, session)
      // Additive owner-stream hint (0 -> 1 per Bot lets clients auto-open once); a listener failure must not fail the open.
      try {
        onSessionOpened?.({ sessionId, ownerBotId: session.ownerBotId, currentUrl: session.currentUrl,
          previousCountForBot, activeCountForBot: previousCountForBot + 1, previousTotalCount, activeTotalCount: previousTotalCount + 1 })
      } catch {}
      return {
        sessionId,
        engine: session.engine,
        profileMode: session.profileMode,
        profileSlot: session.profileSlot,
        currentUrl: session.currentUrl,
        activeTargetId: session.activeTargetId,
      }
    },

    async navigate({ actorKind, botId = null, sessionId, url }) {
      const session = requireSessionForActor(sessionId, { actorKind, botId })
      if (!session.activeTargetId) throw browserError('BROWSER_NO_ACTIVE_TAB', 409, 'No active tab in this browser session')
      const safeUrl = assertSafeNavigationUrl(url, { allowInternalPreviewOrigin })
      await session.driver.navigate(session.activeTargetId, safeUrl)
      session.currentUrl = safeUrl
      const tab = session.allowedTargets.get(session.activeTargetId)
      if (tab) tab.url = safeUrl
      broadcastState(session)
      return { sessionId, currentUrl: safeUrl }
    },

    async snapshot({ actorKind, botId = null, sessionId }) {
      const session = requireSessionForActor(sessionId, { actorKind, botId })
      if (!session.activeTargetId) throw browserError('BROWSER_NO_ACTIVE_TAB', 409, 'No active tab in this browser session')
      return session.driver.snapshot(session.activeTargetId)
    },

    async interact({ actorKind, botId = null, sessionId, ...payload }) {
      const session = requireSessionForActor(sessionId, { actorKind, botId })
      if (!session.activeTargetId) throw browserError('BROWSER_NO_ACTIVE_TAB', 409, 'No active tab in this browser session')
      return session.driver.interact(session.activeTargetId, payload)
    },

    async screenshot({ actorKind, botId = null, sessionId }) {
      const session = requireSessionForActor(sessionId, { actorKind, botId })
      if (!session.activeTargetId) throw browserError('BROWSER_NO_ACTIVE_TAB', 409, 'No active tab in this browser session')
      return session.driver.screenshot(session.activeTargetId)
    },

    async handoffToOwner({ botId, sessionId, reason }) {
      const session = requireSessionForActor(sessionId, { actorKind: 'bot', botId })
      session.handoffReason = String(reason || 'ログインまたは認証操作が必要です').slice(0, 500)
      broadcastState(session)
      await onHandoff?.({ sessionId, botId, reason: session.handoffReason, url: session.currentUrl })
      return {
        sessionId,
        status: 'waiting_for_owner',
        reason: session.handoffReason,
        panelPath: `/api/workspace/panel/?botId=${encodeURIComponent(botId)}`,
      }
    },

    async completeHandoff(sessionId) {
      const session = requireSessionForActor(sessionId, { actorKind: 'owner' })
      const ownerBotId = session.ownerBotId
      session.handoffReason = null
      broadcastState(session)
      return { ok: true, sessionId, ownerBotId }
    },

    async closeSession({ actorKind, botId = null, sessionId }) {
      requireSessionForActor(sessionId, { actorKind, botId })
      await closeSessionInternal(sessionId)
      return { ok: true, sessionId }
    },

    attachLiveSubscriber(sessionId, wsConn) {
      const session = requireSessionForActor(sessionId, { actorKind: 'owner' })
      session.subscribers.add(wsConn)
      if (session.subscribers.size === 1 && session.activeTargetId) {
        void session.driver.startScreencast(session.activeTargetId).catch(() => {})
      }
      broadcastState(session)
      if (session.lastFrame?.targetId === session.activeTargetId) wsConn.send(session.lastFrame)

      wsConn.on('message', raw => {
        let msg
        try { msg = JSON.parse(raw) } catch { return }
        touch(session)
        void (async () => {
          if (msg.type === 'navigate' && typeof msg.url === 'string') {
            const safeUrl = assertSafeNavigationUrl(msg.url, { allowInternalPreviewOrigin })
            await session.driver.navigate(session.activeTargetId, safeUrl)
            session.currentUrl = safeUrl
            const tab = session.allowedTargets.get(session.activeTargetId)
            if (tab) tab.url = safeUrl
            broadcastState(session)
          } else if (msg.type === 'activateTab' && typeof msg.targetId === 'string') {
            if (!session.allowedTargets.has(msg.targetId)) return
            const prev = session.activeTargetId
            if (prev && prev !== msg.targetId) await session.driver.stopScreencast(prev).catch(() => {})
            session.activeTargetId = msg.targetId
            session.lastFrame = null
            session.currentUrl = session.allowedTargets.get(msg.targetId)?.url ?? session.currentUrl
            await session.driver.startScreencast(msg.targetId).catch(() => {})
            broadcastState(session)
          } else if (msg.type === 'history' && Number.isInteger(msg.delta)) {
            await session.driver.history(session.activeTargetId, msg.delta)
          } else if (msg.type === 'reload') {
            await session.driver.reload(session.activeTargetId)
          } else if (['insertText', 'key', 'mouse', 'wheel'].includes(msg.type)) {
            await session.driver.dispatchLiveInput(session.activeTargetId, msg)
          }
        })().catch(err => {
          wsConn.send({ type: 'error', code: err?.code ?? 'BROWSER_LIVE_ACTION_FAILED', message: err?.message ?? 'Action failed' })
        })
      })

      wsConn.on('close', () => {
        session.subscribers.delete(wsConn)
        if (session.subscribers.size === 0) session.lastFrame = null
        if (session.subscribers.size === 0 && session.activeTargetId) {
          void session.driver.stopScreencast(session.activeTargetId).catch(() => {})
        }
      })
    },

    async close() {
      if (reaperTimer) { clearInterval(reaperTimer); reaperTimer = null }
      for (const sid of [...sessions.keys()]) await closeSessionInternal(sid)
      for (const drv of drivers.values()) await Promise.resolve(drv).then(d => d.close()).catch(() => {})
      drivers.clear()
    },
  }
}
