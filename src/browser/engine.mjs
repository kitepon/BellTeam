import { randomUUID } from 'node:crypto'
import { createCdpProxy } from './cdp-proxy.mjs'
import { connectSidecarCdp, createCdpSidecarDriver, createExternalChromeOpsDriver, releaseSidecarProfile, sidecarStageFile } from './drivers.mjs'
import { DOM_SIZE_LIMIT_BYTES, FALLBACK_REASONS, domSplice, sanitizeMirrorHtml } from './dom-mirror.mjs'
import { isAuthUrl, LOGIN_PAGE_REASON } from './login.mjs'
import { isPeerId, webrtcConfig } from './webrtc.mjs'
import { createGoogleLogin } from './google-login.mjs'
import { createRunner } from '../diagrams/runner.mjs'
import renderModeMachine from './render-mode.machine.json' with { type: 'json' }
import domPictureMachine from './dom-picture.machine.json' with { type: 'json' }
import handoverMachine from './handover.machine.json' with { type: 'json' }
import signInMachine from './sign-in.machine.json' with { type: 'json' }
import liveSubscriberMachine from './live-subscriber.machine.json' with { type: 'json' }
import driverMachine from './driver.machine.json' with { type: 'json' }
import { runSiteLogin } from './site-login.mjs'
import { allocateBotDownloadPath, decodeInlineUploadPayload, readBotDownloadChunk, resolveBotUploadFile } from './file-transfer.mjs'
import { assertSafeNavigationUrl, browserError, BrowserSettingsStore } from './settings.mjs'
import { normalizeUxInput, runUxAudit } from './ux-audit.mjs'

const HANDOFF_IDLE_MS = 24 * 60 * 60 * 1000 // an unwatched handover nobody touched for this long is abandoned
const MAX_UX_AUDITS = 2 // concurrent audits per Body: each one is a Chromium tab with its own context
const SIGN_IN_MS = 90_000 // one browser_sign_in call
const SIGN_IN_LOGIN = /^[a-z0-9][a-z0-9._-]{0,63}$/u

// Separate sidecar Xvfb + Chromium process per profile slot: 'seat-<botId>' for per_bot, 'shared', or 'owner' (also used by browser-gemini-tab).
export function profileSlotKey(profileMode = 'owner', botId = null) {
  if (profileMode === 'shared') return 'shared'
  if (profileMode === 'per_bot' && typeof botId === 'string' && botId.trim()) {
    const clean = botId.trim().toLowerCase().replace(/[^a-z0-9_-]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 58)
    if (clean) return `seat-${clean}`
  }
  return 'owner'
}

// Each Gemini seat runs in its own sidecar slot (Xvfb + Chromium), never in 'owner' or 'seat-*': no session owns it, so the idle reclaim below must not touch it.
export function geminiSlotKey(botId) {
  const clean = String(botId ?? '').trim().toLowerCase().replace(/[^a-z0-9_-]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 50)
  if (!clean) throw browserError('GEMINI_TAB_BAD_REQUEST', 400, 'botId is required')
  return `gemini-${clean}`
}

export function createBrowserService({
  root,
  bots,
  seatRunFor = undefined, // project -> seat-process runner (uid 1000): the Body never writes a seat workspace itself
  settingsStore = new BrowserSettingsStore({ root }),
  sidecarEndpoint = process.env.BELLTEAM_BROWSER_SIDECAR ?? '/run/bellteam-browser/sidecar.sock',
  externalClientFactory = null,
  driverFactory = null,
  onHandoff = null,
  onSessionOpened = null,
  runtime = null, // runtime-monitor (browser README "Managed browser runtime"); null in tests and installs without a sidecar
  googleAutoLogin = null, // parent-injected, internal only: () => {ok:true, username, password, totpCode} | {ok:false, outcome}
  seatLogin = null, // parent-injected, internal only: ({botId, item, origin}) => the same answer, for that Bot's own grant
  siteLogin = runSiteLogin, // tests replace it to serve the site
  webrtc = webrtcConfig(),
  allowInternalPreviewOrigin = null,
  now = () => Date.now(),
} = {}) {
  const drivers = new Map() // driverKey -> { state: driver.machine.json runner, attempt, released, closing }
  const openingCounts = new Map() // driverKey -> in-flight openSession count (guards against premature slot reclaim)
  const pcdp = new Map() // driverKey -> { slot, conns: Set, keeper: Promise<targetId> | null }: slots held by browser-cdp connections
  let uxAudits = 0
  const sessions = new Map() // sessionId -> session
  let reaperTimer = null
  const signInTabs = new Map() // targetId of a sign-in tab (in no session) -> targetIds of the popups it opened
  const secretTargets = new Set() // tabs while credentials are typed: no DOM capture, screenshot or snapshot of them
  const googleLogin = createGoogleLogin({ googleAutoLogin, onFail: stage => console.warn('[browser] google auto-login stage:', stage) })
  const noSecretCapture = targetId => {
    if (secretTargets.has(targetId)) throw browserError('BROWSER_TARGET_SECRET_ENTRY', 409, 'Credentials are being entered in this tab')
  }

  // The restart job was admitted: close every cached driver so no session keeps talking to the Chromium that is about to go (new work is refused by assertUsable).
  runtime?.onUpdating(() => { void endCdp('BROWSER_RUNTIME_UPDATING'); for (const link of drivers.values()) link.state.send({ type: 'UPDATING' }) })

  function driverLink(key) {
    let link = drivers.get(key)
    if (link) return link
    link = { attempt: null, released: null, closing: null, state: null } // attempt: Promise<driver> while connecting or ready
    link.state = createRunner(driverMachine, {
      guards: { current: event => link.attempt === event.attempt, latest: event => link.released === event.done },
      actions: {
        connect: event => { link.attempt = event.connect() },
        drop: () => { link.attempt = null },
        close: () => { link.closing = Promise.resolve(link.attempt).then(d => d.close?.()).catch(() => {}); link.attempt = null },
        release: event => { link.attempt = null; link.released = event.release() },
      },
    })
    drivers.set(key, link)
    return link
  }

  async function getDriver(engine, slot, externalTerminalId) {
    const key = engine === 'external' ? `external:${externalTerminalId || 'local'}` : `builtin:${slot}`
    if (engine !== 'external') runtime?.assertUsable()
    const link = driverLink(key)
    while (link.state.value === 'releasing') await link.released
    const connect = () => {
      const creating = (async () => {
        const driver = driverFactory
          ? await driverFactory({ engine, profileSlot: slot, externalTerminalId })
          : engine === 'external'
            ? createExternalChromeOpsDriver({ externalClient: await externalClientFactory?.(externalTerminalId) })
            : await createCdpSidecarDriver({ sidecarEndpoint, profileSlot: slot })
        driver.onTargetEvent?.(event => event.type === 'closed' ? evictDriver(key, creating, driver) : handleDriverEvent(key, event))
        // Nobody holds this driver yet, so every page it lists that no session owns is a leftover of a previous process (browser README: browser-gemini-tab).
        const owned = [...sessions.values()].filter(s => s.driverKey === key).flatMap(s => [...s.allowedTargets.keys()])
        // Open browser-cdp connections keep their tabs and the blank page.
        for (const conn of pcdp.get(key)?.conns ?? []) owned.push(...conn.owned)
        const keeper = await pcdp.get(key)?.sweepKeep
        if (keeper) owned.push(keeper)
        await driver.sweepTabs?.(owned).catch(err => {
          if (err?.code === 'BROWSER_CDP_TIMEOUT' || err?.code === 'BROWSER_CDP_CLOSED') { driver.close?.(); throw err }
        })
        return driver
      })()
      creating.then(() => link.state.send({ type: 'CONNECTED', attempt: creating }), err => {
        link.state.send({ type: 'CONNECT_FAILED', attempt: creating }) // a release or update may already have made a newer one
        // The seat's error text names the runtime state, so a wedged runtime reads differently from a Google login problem.
        if (/^BROWSER_(SIDECAR|CDP)_/u.test(err?.code ?? '') && runtime?.note()) err.message += runtime.note()
        if (err?.code === 'BROWSER_CDP_TIMEOUT' || err?.code === 'BROWSER_CDP_CLOSED') runtime?.hint()
      })
      return creating
    }
    if (link.state.value === 'absent') link.state.send({ type: 'GET', connect })
    return link.attempt
  }

  function statePayload(session) {
    return {
      type: 'state',
      sessionId: session.sessionId,
      profileMode: session.profileMode,
      engine: session.engine,
      activeTargetId: session.activeTargetId,
      currentUrl: session.allowedTargets.get(session.activeTargetId)?.url ?? session.currentUrl,
      handoffReason: session.handoffReason,
      viewport: session.viewport,
      tabs: [...session.allowedTargets.values()],
      ...rtcFields(session),
    }
  }
  function broadcastState(session) {
    const payload = statePayload(session)
    for (const sub of session.subscribers) sub.send(payload)
  }

  // --- Per-subscriber view (browser README "Live view flow control"): paused, what it already has, and the one picture held while it is congested. ---
  const views = new WeakMap() // wsConn -> { paused, patch, asked, base, pending }
  const activeSubscribers = session => [...session.subscribers].filter(sub => !views.get(sub).paused)
  function sendPicture(sub, picture) {
    const view = views.get(sub)
    if (view.paused) return
    if (sub.congested) { view.pending = picture; return } // latest wins; written on drain
    view.pending = null
    if (picture.type !== 'dom_snapshot') return void sub.send(picture)
    const { targetId, seq, html, viewport, scrollX, scrollY } = picture
    const base = view.base
    if (base?.targetId === targetId && base.html === html && base.viewport?.width === viewport?.width && base.viewport?.height === viewport?.height) {
      if (base.scrollX !== scrollX || base.scrollY !== scrollY) sendScroll(sub, targetId, scrollX, scrollY)
      return
    }
    view.base = { targetId, seq, html, viewport, scrollX, scrollY }
    if (view.patch && base?.targetId === targetId) sub.send({ ...picture, type: 'dom_patch', html: undefined, baseSeq: base.seq, ...domSplice(base.html, html) })
    else sub.send(picture)
  }
  function sendScroll(sub, targetId, scrollX, scrollY) {
    const base = views.get(sub).base
    if (base) Object.assign(base, { scrollX, scrollY })
    sub.send({ type: 'dom_scroll', targetId, scrollX, scrollY })
  }
  // The cached picture of the active tab in the current mode, if there is one.
  function cachedPicture(session) {
    const cached = session.renderMode === 'dom' ? session.lastSnapshot : session.lastFrame
    return cached?.targetId === session.activeTargetId ? cached : null
  }
  // Nobody is watching: the page is about to change, so the cache would show an old one on return.
  function dropStalePictures(session) {
    if (activeSubscribers(session).length) return
    session.lastFrame = null
    session.lastSnapshot = null
  }
  // Every subscriber is paused: stop the page work but keep the last picture.
  function haltStreams(session) {
    const id = session.activeTargetId
    session.screencasting = false
    session.picture.send({ type: 'STREAMS_STOPPED' })
    if (!id) return
    void quiet(session.driver.stopScreencast(id))
    void quiet(session.driver.stopDomWatch?.(id))
  }

  // Whether a viewer gets pictures is live-subscriber.machine.json (one per socket). Only its actions set paused.
  function liveSubscriberRunner(session, sub) {
    return createRunner(liveSubscriberMachine, {
      actions: {
        holdBack: () => { views.get(sub).paused = true },
        pause: () => {
          const view = views.get(sub)
          view.paused = true
          view.pending = null
          for (const [id, peer] of [...session.peers]) if (peer.sub === sub) closePeer(session, id)
          if (activeSubscribers(session).length) syncScreencast(session)
          else haltStreams(session)
        },
        resume: () => {
          views.get(sub).paused = false
          void front(session)
          const cached = cachedPicture(session)
          if (cached) sendPicture(sub, cached)
          if (activeSubscribers(session).length === 1) startStream(session)
          else {
            syncScreencast(session)
            if (!cached && session.renderMode === 'dom') requestSnapshot(session, 0)
          }
        },
      },
    })
  }


  // --- Render mode (docs: browser README "DOM ミラー"). dom = sanitised DOM snapshots; video = CDP screencast. Never both at once. ---
  const supportsDom = session => typeof session.driver.domSnapshot === 'function'
  const webrtcOk = session => webrtc.enabled && typeof session.driver.webrtcAnswer === 'function'
  const rtcFields = session => ({ webrtcAvailable: webrtcOk(session), iceServers: webrtcOk(session) ? webrtc.iceServers : [] })
  const modeMessage = session => ({ type: 'renderMode', mode: session.renderMode, reason: session.renderReason, pinned: session.pinned, ...rtcFields(session) })

  // WebRTC peers (one per subscriber). A subscriber with a peer gets no JPEG frames; JPEG screencast runs only while someone still needs it.
  function closePeer(session, peerId, { notify = false, reason = 'closed' } = {}) {
    const peer = session.peers.get(peerId)
    if (!peer) return
    session.peers.delete(peerId)
    void quiet(session.driver.webrtcClose?.(peer.targetId, peerId))
    if (notify) { try { peer.sub.send({ type: 'webrtc_close', peerId, reason }) } catch {} }
  }
  const closeAllPeers = (session, reason) => { for (const id of [...session.peers.keys()]) closePeer(session, id, { notify: true, reason }) }
  const subscriberHasPeer = (session, sub) => [...session.peers.values()].some(p => p.sub === sub)
  function syncScreencast(session) {
    const id = session.activeTargetId
    const watching = activeSubscribers(session)
    if (session.renderMode !== 'video' || !id || watching.length === 0) return
    const needed = watching.some(sub => !subscriberHasPeer(session, sub))
    if (needed && !session.screencasting) { beginScreencast(session) }
    else if (!needed && session.screencasting) { session.screencasting = false; session.lastFrame = null; void quiet(session.driver.stopScreencast(id)) }
  }
  const quiet = promise => Promise.resolve(promise).catch(() => {})
  // Owner live pane (README "ライブ画面のタブを前面に出す"): best effort, never blocks the input; external Chrome has no bringToFront.
  const front = (session, targetId = session.activeTargetId) => targetId && typeof session.driver.bringToFront === 'function' ? quiet(session.driver.bringToFront(targetId)) : Promise.resolve()

  function startStream(session) {
    const id = session.activeTargetId
    if (!id || activeSubscribers(session).length === 0) return
    if (session.viewportSet) void quiet(session.driver.setViewport(id, session.viewport))
    if (session.renderMode === 'dom') {
      void session.driver.startDomWatch(id).catch(() => session.screen.send({ type: 'FALLBACK', reason: 'dom_render_error' }))
      requestSnapshot(session, 0)
    } else beginScreencast(session)
  }

  // Page.startScreencast only emits after Chromium repaints, so a static page stays blank: take one screenshot right away.
  function beginScreencast(session) {
    session.screencasting = true
    void quiet(session.driver.startScreencast(session.activeTargetId, session.viewport))
    void sendFirstFrame(session)
  }

  async function sendFirstFrame(session) {
    const id = session.activeTargetId
    const seq = session.frameSeq
    if (!id || typeof session.driver.screenshot !== 'function' || secretTargets.has(id)) return
    try {
      const shot = await session.driver.screenshot(id, { quality: 80 })
      // Stale guard: mode/tab/screencast changed, or a real screencast frame already arrived.
      if (!shot?.base64 || session.renderMode !== 'video' || session.activeTargetId !== id || !session.screencasting || session.frameSeq !== seq) return
      publishFrame(session, { type: 'frame', targetId: id, mime: shot.mime || 'image/jpeg', data: shot.base64 })
    } catch {}
  }

  function publishFrame(session, frame) {
    session.frameSeq++
    session.lastFrame = frame
    for (const sub of session.subscribers) if (!subscriberHasPeer(session, sub)) sendPicture(sub, frame)
  }

  function stopStreams(session, targetId) {
    closeAllPeers(session, 'stream_stopped')
    session.screencasting = false
    session.picture.send({ type: 'STREAMS_STOPPED' })
    session.lastFrame = null
    session.lastSnapshot = null
    for (const sub of session.subscribers) Object.assign(views.get(sub), { base: null, pending: null })
    if (!targetId) return
    void quiet(session.driver.stopScreencast(targetId))
    void quiet(session.driver.stopDomWatch?.(targetId))
  }

  function switchStream(session, previous) {
    stopStreams(session, previous)
    startStream(session)
  }

  function setMode(session, mode, reason) {
    const changed = session.renderMode !== mode
    session.renderMode = mode
    session.renderReason = reason
    for (const sub of session.subscribers) sub.send(modeMessage(session))
    if (changed) switchStream(session, session.activeTargetId)
  }

  // Which mode a session is in, and what changes it, is render-mode.machine.json. Only its actions set pinned and renderMode.
  function renderModeRunner(session) {
    return createRunner(renderModeMachine, {
      guards: {
        // Automatic fallback is per navigation: a new URL gets another DOM try.
        anotherPage: () => supportsDom(session) && Boolean(session.fallbackUrl) && session.currentUrl !== session.fallbackUrl && !isAuthUrl(session.currentUrl),
      },
      actions: {
        show: (_, { pinned, mode, reason }) => { session.pinned = pinned; setMode(session, mode, reason) },
        rememberPage: () => { session.fallbackUrl = session.currentUrl },
        forgetFallback: () => { session.fallbackUrl = null },
        fellBack: event => setMode(session, 'video', event.reason),
      },
    })
  }

  // Whether the Owner is asked to operate a session is handover.machine.json. Only its actions set handoffReason.
  function handoverRunner(session) {
    return createRunner(handoverMachine, {
      guards: {
        // A notice answers the request it was sent for: a newer one stays open.
        sameReason: event => event.reason === session.handoffReason,
      },
      actions: {
        ask: event => { session.handoffReason = String(event.reason || 'ログインまたは認証操作が必要です').slice(0, 500); broadcastState(session) },
        handedBack: () => {
          session.handoffReason = null
          broadcastState(session)
          // The Owner may have signed in from another tab of the same profile; a page still showing the sign-in form needs a reload to see the cookies.
          if (session.activeTargetId && isAuthUrl(session.currentUrl)) void quiet(session.driver.reload(session.activeTargetId))
        },
      },
    })
  }

  // Debounced and deduplicated resize: the last size wins when several panels are attached.
  function requestResize(session, rawWidth, rawHeight) {
    if (typeof session.driver.setViewport !== 'function' || !Number.isFinite(rawWidth) || !Number.isFinite(rawHeight)) return
    const clamp = (value, min, max) => Math.min(max, Math.max(min, Math.round(value)))
    session.viewportWanted = { width: clamp(rawWidth, 360, 1920), height: clamp(rawHeight, 400, 1600) }
    clearTimeout(session.viewportTimer)
    session.viewportTimer = setTimeout(() => { session.viewportTimer = null; void applyResize(session) }, 200)
  }

  async function applyResize(session) {
    const next = session.viewportWanted
    const id = session.activeTargetId
    if (!next || !id || (session.viewportSet && next.width === session.viewport.width && next.height === session.viewport.height)) return
    try { await session.driver.setViewport(id, next) } catch { return }
    session.viewport = next
    session.viewportSet = true
    dropStalePictures(session)
    broadcastState(session)
    if (session.renderMode === 'dom') requestSnapshot(session, 0)
    else if (session.screencasting) { await quiet(session.driver.stopScreencast(id)); session.lastFrame = null; beginScreencast(session) }
  }

  function requestSnapshot(session, delay = 150) {
    session.picture.send({ type: 'REQUEST', delay })
  }

  // When the DOM picture is taken is dom-picture.machine.json; the debounce length comes with the event, so the timer lives here.
  function domPictureRunner(session) {
    return createRunner(domPictureMachine, {
      guards: {
        canPicture: () => session.renderMode === 'dom' && activeSubscribers(session).length > 0 && Boolean(session.activeTargetId),
        // Sign-in pages never go through the DOM mirror (no password form in a mirror); the user can still pin dom.
        autoOnLoginPage: () => session.pinned === 'auto' && isAuthUrl(session.currentUrl),
        secretTab: () => secretTargets.has(session.activeTargetId),
      },
      actions: {
        arm: (event, params) => { session.domTimer = setTimeout(() => session.picture.send({ type: 'TIMER' }), params?.delay ?? event.delay) },
        disarm: () => clearTimeout(session.domTimer),
        fallBackToVideo: () => session.screen.send({ type: 'FALLBACK', reason: LOGIN_PAGE_REASON }),
        capture: () => void sendSnapshot(session),
      },
    })
  }

  async function sendSnapshot(session) {
    const targetId = session.activeTargetId
    try {
      const raw = await session.driver.domSnapshot(targetId)
      if (session.renderMode !== 'dom' || session.activeTargetId !== targetId || activeSubscribers(session).length === 0) return
      const html = sanitizeMirrorHtml(raw.html, raw.baseUrl)
      const signal = raw.signals?.[0] ?? (Buffer.byteLength(html) > DOM_SIZE_LIMIT_BYTES ? 'dom_size_limit' : null)
      if (signal && session.pinned === 'auto') return session.screen.send({ type: 'FALLBACK', reason: signal })
      session.lastSnapshot = { type: 'dom_snapshot', targetId, seq: ++session.domSeq, baseUrl: raw.baseUrl, viewport: raw.viewport,
        docHeight: raw.docHeight, scrollX: raw.scrollX, scrollY: raw.scrollY, html }
      for (const sub of session.subscribers) sendPicture(sub, session.lastSnapshot)
    } catch {
      session.screen.send({ type: 'FALLBACK', reason: 'dom_render_error' })
    } finally {
      session.picture.send({ type: 'CAPTURED' })
    }
  }

  // A tab is gone (closed by Chromium or by the Owner): fall back to its opener, else the first tab. Idempotent.
  function dropTarget(session, targetId) {
    if (!session.allowedTargets.has(targetId)) return
    const removed = session.allowedTargets.get(targetId)
    session.allowedTargets.delete(targetId)
    session.inputOrder.delete(targetId)
    if (session.activeTargetId === targetId) {
      const fallback = (removed?.openerId && session.allowedTargets.has(removed.openerId))
        ? removed.openerId
        : session.allowedTargets.keys().next().value ?? null
      session.activeTargetId = fallback
      session.lastFrame = null
      if (fallback) {
        session.currentUrl = session.allowedTargets.get(fallback)?.url ?? session.currentUrl
        if (session.subscribers.size > 0) switchStream(session, targetId)
      }
    }
    broadcastState(session)
  }

  // Built-in session landing on accounts.google.com: one auto-relogin attempt per visit on any builtin slot (owner, shared, or seat-<botId>), re-armed when the tab leaves.
  const autoLoginTried = new Set()
  async function ensureGoogleLogin({ targetId, cdp }) {
    secretTargets.add(targetId)
    try {
      const res = await googleLogin({ cdp })
      if (!res?.ok) console.warn('[browser] google auto-login:', res?.reason ?? 'failed') // the enum only: no URL, text or credential
      return res
    } finally { secretTargets.delete(targetId) }
  }
  function maybeAutoLogin(session, targetId, url) {
    if (!googleAutoLogin || session.engine !== 'builtin' || session.handoffReason || typeof session.driver.cdpForTarget !== 'function') return
    const loginKey = `${session.driverKey}:${targetId}`
    let onAccounts = false
    try { onAccounts = new URL(url).origin === 'https://accounts.google.com' } catch {}
    if (!onAccounts) { autoLoginTried.delete(loginKey); return }
    if (autoLoginTried.has(loginKey) || secretTargets.has(targetId)) return
    autoLoginTried.add(loginKey)
    void (async () => {
      const cdp = await session.driver.cdpForTarget(targetId)
      try {
        await ensureGoogleLogin({ targetId, cdp })
      } finally { cdp.dispose() }
    })().catch(() => {})
  }

  // The CDP socket is gone: its sessions are dead. Match the instance, so a late close cannot take a replacement driver with it.
  function evictDriver(driverKey, creating, driver) {
    drivers.get(driverKey)?.state.send({ type: 'CLOSED', attempt: creating })
    void Promise.resolve(driver.close?.()).catch(() => {})
    for (const session of [...sessions.values()]) {
      if (session.driver !== driver) continue
      sessions.delete(session.sessionId)
      session.picture.send({ type: 'STREAMS_STOPPED' })
      clearTimeout(session.viewportTimer)
      session.activeTargetId = null // no CDP call for a dead tab
      session.peers.clear()
      const subscribers = [...session.subscribers]
      session.subscribers.clear()
      for (const sub of subscribers) sub.close()
    }
  }

  function handleDriverEvent(driverKey, event) {
    if (event.type === 'created' && event.targetInfo) {
      const { targetId, openerId, url, title, type } = event.targetInfo
      if (type && type !== 'page') return
      if (!openerId) return
      for (const [tab, popups] of signInTabs) if (openerId === tab || popups.has(openerId)) popups.add(targetId)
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
          if (session.subscribers.size > 0) switchStream(session, previous)
          broadcastState(session)
          break
        }
      }
    } else if (event.type === 'changed' && event.targetInfo) {
      const { targetId, url, title } = event.targetInfo
      for (const session of sessions.values()) {
        if (session.driverKey === driverKey && session.allowedTargets.has(targetId)) {
          const entry = session.allowedTargets.get(targetId)
          if (url && url !== entry.url && session.activeTargetId === targetId) dropStalePictures(session)
          if (url) entry.url = url
          if (title) entry.title = title
          if (session.activeTargetId === targetId && url) { session.currentUrl = url; session.screen.send({ type: 'NAVIGATED' }); maybeAutoLogin(session, targetId, url) }
          broadcastState(session)
        }
      }
    } else if (event.type === 'destroyed' && event.targetId) {
      for (const session of sessions.values()) {
        if (session.driverKey === driverKey) dropTarget(session, event.targetId)
      }
    } else if (event.type === 'webrtcIce' && event.targetId) {
      let data
      try { data = JSON.parse(event.payload) } catch { return }
      for (const session of sessions.values()) {
        const peer = session.driverKey === driverKey ? session.peers.get(data?.peerId) : null
        if (peer) { try { peer.sub.send({ type: 'webrtc_ice', peerId: data.peerId, candidate: data.candidate }) } catch {} }
      }
    } else if (event.type === 'webrtcLost' && event.targetId) {
      for (const session of sessions.values()) {
        if (session.driverKey !== driverKey) continue
        for (const [id, peer] of [...session.peers]) if (peer.targetId === event.targetId) closePeer(session, id, { notify: true, reason: 'navigated' })
        syncScreencast(session)
      }
    } else if (event.type === 'domChanged' && event.targetId) {
      for (const session of sessions.values()) {
        if (session.driverKey !== driverKey || session.activeTargetId !== event.targetId || session.renderMode !== 'dom') continue
        const scroll = /^s:(-?\d+),(-?\d+)$/u.exec(event.payload ?? '')
        if (!scroll) { requestSnapshot(session); continue }
        const [scrollX, scrollY] = [Number(scroll[1]), Number(scroll[2])]
        if (session.lastSnapshot) Object.assign(session.lastSnapshot, { scrollX, scrollY })
        for (const sub of activeSubscribers(session)) sendScroll(sub, event.targetId, scrollX, scrollY)
      }
    } else if (event.type === 'frame' && event.targetId) {
      for (const session of sessions.values()) {
        if (session.driverKey === driverKey && session.activeTargetId === event.targetId && session.renderMode === 'video' && !secretTargets.has(event.targetId)) {
          // Kept so a device attaching later to a static page sees the page at once instead of a blank until it changes.
          publishFrame(session, { type: 'frame', targetId: event.targetId, mime: event.mime || 'image/jpeg', data: event.data })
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
    stopStreams(session, null)
    for (const sub of session.subscribers) sub.close()
    session.subscribers.clear()
    for (const targetId of session.allowedTargets.keys()) {
      await session.driver.closeTab(targetId).catch(() => {})
    }
    // Reclaim non-owner sidecar Xvfb + Chromium processes once their last session closes (owner stays resident for gemini-web and uxAudit).
    if (session.engine === 'builtin' && session.profileSlot !== 'owner' && !session.profileSlot.startsWith('gemini-')
      && !slotInUse(session.driverKey) && !pcdp.has(session.driverKey)) {
      await releaseSlot(session.driverKey, session.driver)
    }
    return true
  }

  const slotInUse = key => (openingCounts.get(key) ?? 0) > 0 || [...sessions.values()].some(s => s.driverKey === key)

  async function releaseSlot(key, driver) {
    const link = driverLink(key)
    let done = null
    const release = () => (done = (async () => typeof driver.release === 'function' ? driver.release() : driver.close?.())().catch(() => {}))
    link.state.send({ type: 'RELEASE', release })
    await done
    link.state.send({ type: 'RELEASED', done })
  }

  // Slots only browser-cdp holds: each is one unit of maxConcurrentSessions, like a session.
  const cdpOnly = except => [...pcdp].filter(([key]) => key !== except && ![...sessions.values()].some(s => s.driverKey === key))
  const lastUsed = entry => Math.max(...[...entry.conns].map(c => c.lastActiveAt))
  const endCdp = (reason, entries = [...pcdp.values()]) => Promise.all(entries.flatMap(entry => [...entry.conns]).map(conn => conn.end(reason)))

  // browser-cdp admission: the slot comes from the saved setting only. The hold is reserved before the slot starts, so parallel connects are counted.
  async function holdCdpSlot(botId) {
    const resolved = settingsStore.resolveForBot(botId)
    if (resolved.engine === 'external') throw browserError('BELLTEAM_CDP_ENGINE_EXTERNAL', 409, 'P-CDP needs the built-in browser')
    const slot = profileSlotKey(resolved.profileMode, botId)
    if (slot === 'owner') throw browserError('BELLTEAM_CDP_OWNER_PROFILE', 403, 'The owner profile is not available over P-CDP')
    runtime?.assertUsable()
    for (const s of expiredSessions()) await closeSessionInternal(s.sessionId)
    const key = `builtin:${slot}`
    if (!pcdp.has(key) && !slotInUse(key) && sessions.size + cdpOnly(key).length >= resolved.maxConcurrentSessions) {
      throw browserError('BROWSER_CAPACITY_REACHED', 429, `Maximum concurrent browser sessions (${resolved.maxConcurrentSessions}) reached`)
    }
    const entry = pcdp.get(key) ?? { conns: new Set(), keeper: null, sweepKeep: null }
    pcdp.set(key, entry)
    let released = null
    const conn = {
      slot, idleMs: resolved.idleTimeoutSec * 1000, owned: new Set(), now, lastActiveAt: now(), cancelled: null,
      // The proxy replaces this once serving; until then an eviction or restart fails the connect.
      end: reason => { conn.cancelled = browserError(reason, 503, reason); return conn.release() },
      release: () => released ??= (async () => {
        entry.conns.delete(conn)
        if (entry.conns.size) return
        pcdp.delete(key)
        const keeper = await entry.keeper?.catch(() => null)
        const driver = await drivers.get(key)?.attempt?.catch(() => null)
        if (!driver) return
        if (!slotInUse(key) && !pcdp.has(key)) await releaseSlot(key, driver)
        else if (keeper) await driver.closeTab(keeper).catch(() => {})
      })(),
    }
    entry.conns.add(conn)
    try {
      const driver = await getDriver('builtin', slot)
      // Chromium quits with its last window: one blank page stays while any connection is open.
      if (!entry.keeper) {
        entry.keeper = driver.createTab('about:blank').then(({ targetId }) => targetId)
        entry.sweepKeep = entry.keeper
      }
      await entry.keeper
    } catch (err) {
      entry.keeper = entry.sweepKeep = null
      await conn.release()
      throw err
    }
    return conn
  }

  const upgradeCdp = createCdpProxy({
    bots,
    hold: holdCdpSlot,
    connect: async slot => (await connectSidecarCdp(sidecarEndpoint, slot)).ws,
    stageFile: (slot, file) => sidecarStageFile(sidecarEndpoint, slot, file),
    allowInternalPreviewOrigin,
  })

  // Shared by openSession and adoptOwnerSession (browser-gemini-tab login handoff): builds, registers and announces one session for a driver tab.
  function registerSession({ ownerBotId, engine, profileMode, slot, driverKey, driver, created, safeUrl, handoffReason = null }) {
    const sessionId = randomUUID()
    const session = {
      sessionId,
      ownerBotId,
      engine,
      inputOrder: new Map(), // targetId -> promise of the last live input's turn
      profileMode,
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
      createdAt: now(),
      pinned: 'video',
      viewport: { width: 1280, height: 800 },
      viewportSet: false, viewportTimer: null, viewportWanted: null,
      peers: new Map(),
      screencasting: false,
      frameSeq: 0,
      renderMode: 'video',
      renderReason: typeof driver.domSnapshot === 'function' ? 'default' : 'dom_unsupported',
      lastSnapshot: null, domSeq: 0, domTimer: null, fallbackUrl: null,
      lastActiveAt: now(),
    }
    session.screen = renderModeRunner(session)
    session.picture = domPictureRunner(session)
    session.handover = handoverRunner(session)
    if (handoffReason !== null) session.handover.send({ type: 'HAND_OVER', reason: handoffReason })
    const countFor = id => [...sessions.values()].filter(s => s.ownerBotId === id).length
    const previousCountForBot = countFor(session.ownerBotId)
    const previousTotalCount = sessions.size
    sessions.set(sessionId, session)
    // Additive owner-stream hint (0 -> 1 per Bot lets clients auto-open once); a listener failure must not fail the open.
    try {
      onSessionOpened?.({ sessionId, ownerBotId: session.ownerBotId, currentUrl: session.currentUrl,
        previousCountForBot, activeCountForBot: previousCountForBot + 1, previousTotalCount, activeTotalCount: previousTotalCount + 1 })
    } catch {}
    return session
  }

  function expiredSessions() {
    const idleTimeoutMs = settingsStore.configuration().settings.idleTimeoutSec * 1000
    const current = now()
    return [...sessions.values()].filter(s => s.subscribers.size === 0 && current - s.lastActiveAt >= (s.handoffReason ? HANDOFF_IDLE_MS : idleTimeoutMs))
  }

  async function enforceCapacity(maxConcurrentSessions, targetKey) {
    for (const s of expiredSessions()) await closeSessionInternal(s.sessionId)
    while (sessions.size + cdpOnly(targetKey).length >= maxConcurrentSessions) {
      const candidate = [...sessions.values()]
        .filter(s => !s.handoffReason && s.subscribers.size === 0)
        .sort((a, b) => a.lastActiveAt - b.lastActiveAt)[0]
      const held = cdpOnly(targetKey).map(([, entry]) => entry).sort((a, b) => lastUsed(a) - lastUsed(b))[0]
      if (held && (!candidate || lastUsed(held) < candidate.lastActiveAt)) await endCdp('BROWSER_CAPACITY_REACHED', [held])
      else if (candidate) await closeSessionInternal(candidate.sessionId)
      else throw browserError('BROWSER_CAPACITY_REACHED', 429, `Maximum concurrent browser sessions (${maxConcurrentSessions}) reached`)
    }
  }

  async function handOver(session, botId, reason) {
    session.handover.send({ type: 'HAND_OVER', reason })
    await onHandoff?.({ sessionId: session.sessionId, botId, reason: session.handoffReason, url: session.currentUrl })
  }

  // browser_sign_in (sign-in.md): the values are typed in a new tab no session owns; only a passed form makes it the session's tab.
  async function signIn({ botId, sessionId, login }) {
    if (typeof login !== 'string' || !SIGN_IN_LOGIN.test(login)) throw browserError('BROWSER_SIGN_IN_INVALID', 400, 'login is the short name of the login item')
    const session = requireSessionForActor(sessionId, { actorKind: 'bot', botId })
    const sourceId = session.activeTargetId
    const url = session.allowedTargets.get(sourceId)?.url ?? session.currentUrl
    if (session.engine !== 'builtin' || session.profileMode !== 'per_bot' || typeof session.driver.cdpForTarget !== 'function' || !String(url).startsWith('https://')) {
      throw browserError('BROWSER_SIGN_IN_UNSUPPORTED', 409, 'Sign-in needs an https page in your own per_bot built-in session')
    }
    if (session.handoffReason) return { sessionId, status: 'waiting_for_owner' }
    if (session.signingIn) return { sessionId, status: 'busy' }
    const handoff = async (reason, { status = 'handoff', submitted = false } = {}) => {
      // After a timeout or failure with the password sent, the account may be signed in: show the Owner the current state.
      const mayBeSignedIn = submitted && (reason === 'timeout' || reason === 'failed')
      console.warn('[browser] sign-in:', reason)
      session.signingIn.send({ type: 'HANDOFF' })
      if (mayBeSignedIn) await quiet(session.driver.reload(session.activeTargetId))
      await handOver(session, botId, `「${login}」のサインインを手で操作してください（${reason}${mayBeSignedIn ? '。すでにサインインできている可能性があります' : ''}）`)
      return { sessionId, status, ...(status === 'handoff' ? { reason } : {}), ...(mayBeSignedIn ? { mayBeSignedIn } : {}) }
    }

    session.signingIn = createRunner(signInMachine) // one call at a time: set while it runs
    const deadline = now() + SIGN_IN_MS
    const alive = () => sessions.get(sessionId) === session && !session.handoffReason && now() < deadline
    let tab = null, cdp = null, adopted = false
    const closePopups = async () => { for (const id of signInTabs.get(tab) ?? []) await quiet(session.driver.closeTab(id)) }
    try {
      if (!seatLogin) return await handoff('unavailable', { status: 'unavailable' })
      const acquire = async origin => {
        let timer = null
        try {
          return await Promise.race([
            seatLogin({ botId, item: `browser-login ${login}`, origin }),
            new Promise(resolve => { timer = setTimeout(resolve, Math.max(0, deadline - now()), null) }),
          ])
        } catch { return null } finally { clearTimeout(timer) } // no module, or one without the method
      }
      let out
      try {
        ;({ targetId: tab } = await session.driver.createTab('about:blank'))
        signInTabs.set(tab, new Set())
        cdp = await session.driver.cdpForTarget(tab)
        await cdp.send('Network.enable')
        await cdp.send('Network.setBypassServiceWorker', { bypass: true })
        await cdp.send('Network.setCacheDisabled', { cacheDisabled: true })
        out = await siteLogin({ cdp, url, acquire, alive, send: event => session.signingIn.send(event) })
      } catch { out = { end: 'handoff', reason: 'failed' } }

      if (sessions.get(sessionId) !== session) throw browserError('BROWSER_SESSION_NOT_FOUND', 404, `Browser session not found: ${sessionId}`)
      if (session.handoffReason) return { sessionId, status: 'waiting_for_owner' }
      // The time limit also ends a late module answer (which reads as no answer).
      if (now() >= deadline && out.end !== 'passed') return await handoff('timeout', { submitted: out.submitted })
      if (out.end === 'handoff') return await handoff(out.reason, { submitted: out.submitted })
      if (out.end === 'unavailable') return await handoff('unavailable', { status: 'unavailable' })
      if (out.end === 'module') return { sessionId, status: out.status }
      if (out.end === 'no_login_form') return { sessionId, status: 'no_login_form' }
      if (out.end !== 'passed') return await handoff('timeout', { submitted: out.submitted })

      // Adoption: restore, close popups, add the new tab, make it active, then drop the old one (so no fallback to a third tab).
      await cdp.send('Network.setBypassServiceWorker', { bypass: false })
      await cdp.send('Network.setCacheDisabled', { cacheDisabled: false })
      await cdp.send('Network.disable')
      await closePopups()
      if (sessions.get(sessionId) !== session) throw browserError('BROWSER_SESSION_NOT_FOUND', 404, `Browser session not found: ${sessionId}`)
      if (session.handoffReason) return { sessionId, status: 'waiting_for_owner' }
      session.allowedTargets.set(tab, { targetId: tab, openerId: null, url: out.url, title: out.url, isPopup: false })
      const previous = session.activeTargetId
      session.activeTargetId = tab
      session.currentUrl = out.url
      session.lastFrame = null
      adopted = true
      if (session.subscribers.size > 0) { switchStream(session, previous); void front(session) }
      session.allowedTargets.delete(sourceId)
      session.inputOrder.delete(sourceId)
      await quiet(session.driver.closeTab(sourceId))
      broadcastState(session)
      return { sessionId, status: 'form_passed' }
    } finally {
      cdp?.dispose()
      if (tab && !adopted) { await closePopups(); await quiet(session.driver.closeTab(tab)) }
      signInTabs.delete(tab)
      session.signingIn.send({ type: 'END' })
      session.signingIn = null
      touch(session)
    }
  }

  return {
    signIn,
    settingsStore,
    runtime,
    upgradeCdp, // browser-cdp: upgradeCdp(request, socket, head, { botId })
    runtimeHint: () => runtime?.hint(),
    assertRuntimeUsable: () => runtime?.assertUsable(),

    async initialize() {
      await settingsStore.initialize()
      runtime?.start()
      reaperTimer = setInterval(() => { for (const s of expiredSessions()) void closeSessionInternal(s.sessionId) }, 30_000)
      reaperTimer.unref?.()
    },

    // Sessions waiting for the Owner come first (the panel connects to the first one), then newest first.
    listSessions() {
      return [...sessions.values()].reverse().sort((a, b) => Boolean(b.handoffReason) - Boolean(a.handoffReason)).map(s => ({
        sessionId: s.sessionId,
        ownerBotId: s.ownerBotId,
        engine: s.engine,
        profileMode: s.profileMode,
        profileSlot: s.profileSlot,
        currentUrl: s.allowedTargets.get(s.activeTargetId)?.url ?? s.currentUrl,
        title: s.allowedTargets.get(s.activeTargetId)?.title ?? '',
        handoffReason: s.handoffReason,
        tabCount: s.allowedTargets.size,
        createdAt: new Date(s.createdAt).toISOString(),
        lastActiveAt: new Date(s.lastActiveAt).toISOString(),
      }))
    },

    async openSession({ actorKind, botId = null, url = 'https://accounts.google.com/', engine = undefined, profileMode = undefined }) {
      const resolved = settingsStore.resolveForBot(botId, { engine, profileMode })
      const safeUrl = assertSafeNavigationUrl(url, { allowInternalPreviewOrigin })
      const slot = profileSlotKey(resolved.profileMode, botId)
      const driverKey = resolved.engine === 'external' ? `external:${resolved.externalTerminalId || 'local'}` : `builtin:${slot}`
      await enforceCapacity(resolved.maxConcurrentSessions, driverKey)
      openingCounts.set(driverKey, (openingCounts.get(driverKey) ?? 0) + 1)
      let driver, created
      try {
        driver = await getDriver(resolved.engine, slot, resolved.externalTerminalId)
        created = await driver.createTab(safeUrl)
      } finally {
        const left = (openingCounts.get(driverKey) ?? 1) - 1
        if (left <= 0) openingCounts.delete(driverKey)
        else openingCounts.set(driverKey, left)
      }
      const session = registerSession({ ownerBotId: actorKind === 'bot' ? botId : null, engine: resolved.engine, profileMode: resolved.profileMode, slot, driverKey, driver, created, safeUrl })
      maybeAutoLogin(session, created.targetId, session.currentUrl)
      const { sessionId } = session
      return {
        sessionId,
        engine: session.engine,
        profileMode: session.profileMode,
        profileSlot: session.profileSlot,
        currentUrl: session.currentUrl,
        activeTargetId: session.activeTargetId,
      }
    },

    // browser-gemini-tab only (src/browser/gemini-tab.mjs): the owner-profile driver, and a Gemini tab shown to the Owner as an Owner session (ownerBotId null, so no Bot can name it).
    ownerProfileDriver: () => getDriver('builtin', 'owner'),
    geminiProfileDriver: botId => getDriver('builtin', geminiSlotKey(botId)),
    // The seat's Gemini slot goes away (seat deleted, idle, or wedged): drop the cached driver and stop its Xvfb + Chromium.
    async releaseGeminiSlot(botId) {
      const slot = geminiSlotKey(botId)
      const key = `builtin:${slot}`
      const link = drivers.get(key)
      const pending = link?.attempt
      link?.state.send({ type: 'SLOT_DROPPED' })
      const driver = pending ? await pending.catch(() => null) : null
      if (typeof driver?.release === 'function') await driver.release().catch(() => {})
      else {
        await driver?.close?.().catch(() => {})
        if (!driverFactory) await releaseSidecarProfile(sidecarEndpoint, slot).catch(() => {})
      }
    },

    // Internal only (browser README "Google 自動再ログイン"): never on browser-mcp or the HTTP API. cdp is the tab-scoped handle.
    ensureGoogleLogin,

    // Every call is a login request: a repeat for the same tab re-raises the handoff (new reason, state broadcast, owner notification) instead of returning silently.
    hasOwnerSession: targetId => [...sessions.values()].some(s => s.ownerBotId === null && s.allowedTargets.has(targetId)),

    async adoptOwnerSession({ targetId, url, reason, botId = null }) {
      const slot = botId ? geminiSlotKey(botId) : 'owner'
      const driver = await getDriver('builtin', slot)
      let session = [...sessions.values()].find(s => s.ownerBotId === null && s.driver === driver && s.allowedTargets.has(targetId))
      const handoffReason = String(reason || 'ログインまたは認証操作が必要です').slice(0, 500)
      if (session) {
        touch(session)
        session.handover.send({ type: 'HAND_OVER', reason: handoffReason })
      } else {
        session = registerSession({ ownerBotId: null, engine: 'builtin', profileMode: 'owner', slot, driverKey: `builtin:${slot}`, driver, created: { targetId, url, title: url }, safeUrl: url, handoffReason })
      }
      await onHandoff?.({ sessionId: session.sessionId, botId, reason: handoffReason, url: session.currentUrl })
      return { sessionId: session.sessionId }
    },

    async navigate({ actorKind, botId = null, sessionId, url }) {
      const session = requireSessionForActor(sessionId, { actorKind, botId })
      if (!session.activeTargetId) throw browserError('BROWSER_NO_ACTIVE_TAB', 409, 'No active tab in this browser session')
      const safeUrl = assertSafeNavigationUrl(url, { allowInternalPreviewOrigin })
      await session.driver.navigate(session.activeTargetId, safeUrl)
      dropStalePictures(session)
      session.currentUrl = safeUrl
      const tab = session.allowedTargets.get(session.activeTargetId)
      if (tab) tab.url = safeUrl
      maybeAutoLogin(session, session.activeTargetId, safeUrl)
      broadcastState(session)
      return { sessionId, currentUrl: safeUrl }
    },

    async snapshot({ actorKind, botId = null, sessionId, maxInteractive, maxText, includeBoxes }) {
      const session = requireSessionForActor(sessionId, { actorKind, botId })
      if (!session.activeTargetId) throw browserError('BROWSER_NO_ACTIVE_TAB', 409, 'No active tab in this browser session')
      noSecretCapture(session.activeTargetId)
      return session.driver.snapshot(session.activeTargetId, {
        maxInteractive,
        maxText,
        ...(includeBoxes !== undefined ? { includeBoxes: Boolean(includeBoxes) } : {}),
      })
    },

    async interact({ actorKind, botId = null, sessionId, ...payload }) {
      const session = requireSessionForActor(sessionId, { actorKind, botId })
      if (!session.activeTargetId) throw browserError('BROWSER_NO_ACTIVE_TAB', 409, 'No active tab in this browser session')
      return session.driver.interact(session.activeTargetId, payload)
    },

    async waitFor({ actorKind, botId = null, sessionId, text, selector, state = 'visible', timeoutMs = 15_000 }) {
      const session = requireSessionForActor(sessionId, { actorKind, botId })
      if (!session.activeTargetId) throw browserError('BROWSER_NO_ACTIVE_TAB', 409, 'No active tab in this browser session')
      noSecretCapture(session.activeTargetId)
      if (typeof session.driver.waitFor !== 'function') throw browserError('BROWSER_WAIT_UNSUPPORTED', 501, 'waitFor requires the built-in browser')
      const texts = Array.isArray(text) ? text.map(String).filter(Boolean) : (typeof text === 'string' && text ? [text] : [])
      if (!texts.length && !(typeof selector === 'string' && selector.trim())) {
        throw browserError('BROWSER_WAIT_INVALID', 400, 'browser_wait_for requires text or selector')
      }
      return session.driver.waitFor(session.activeTargetId, { texts, selector: typeof selector === 'string' ? selector.trim() : '', state, timeoutMs })
    },

    async upload({ actorKind, botId = null, sessionId, filePath, contentBase64, fileName, uid, selector, text }) {
      const session = requireSessionForActor(sessionId, { actorKind, botId })
      if (!session.activeTargetId) throw browserError('BROWSER_NO_ACTIVE_TAB', 409, 'No active tab in this browser session')
      noSecretCapture(session.activeTargetId)
      if (typeof session.driver.uploadFile !== 'function') throw browserError('BROWSER_UPLOAD_UNSUPPORTED', 501, 'File upload requires the built-in browser')
      if (!uid && !selector && !text) throw browserError('BROWSER_INTERACT_NO_TARGET', 400, 'browser_upload requires uid, selector, or text of the file input or upload button')
      if (typeof contentBase64 === 'string' && contentBase64.trim()) {
        const inline = decodeInlineUploadPayload(contentBase64, fileName || filePath || 'upload.bin')
        return session.driver.uploadFile(session.activeTargetId, {
          uid, selector, text, buffer: inline.buffer, fileName: inline.fileName, bytes: inline.bytes,
        })
      }
      const checked = await resolveBotUploadFile(bots, botId, filePath)
      return session.driver.uploadFile(session.activeTargetId, {
        uid,
        selector,
        text,
        localPath: checked.realPath,
        fileName: checked.fileName,
        bytes: checked.bytes,
      })
    },

    async download({ actorKind, botId = null, sessionId, uid, selector, text, x, y, guid, saveDir, fileName, timeoutMs = 60_000 }) {
      const session = requireSessionForActor(sessionId, { actorKind, botId })
      if (!session.activeTargetId) throw browserError('BROWSER_NO_ACTIVE_TAB', 409, 'No active tab in this browser session')
      noSecretCapture(session.activeTargetId)
      if (typeof session.driver.downloadFile !== 'function') throw browserError('BROWSER_DOWNLOAD_UNSUPPORTED', 501, 'Download collection requires the built-in browser')
      const hasTrigger = Boolean((typeof uid === 'string' && uid) || (typeof selector === 'string' && selector) || (typeof text === 'string' && text) || (typeof x === 'number' && typeof y === 'number'))
      return session.driver.downloadFile(session.activeTargetId, {
        trigger: hasTrigger ? { uid, selector, text, x, y } : null,
        guid: typeof guid === 'string' && guid ? guid : null,
        timeoutMs,
        allowedTargets: [...session.allowedTargets.keys()],
        allocateDest: suggested => allocateBotDownloadPath(bots, botId, { saveDir, fileName: fileName || suggested }, seatRunFor),
      })
    },

    async readDownload({ botId = null, relativePath, offset = 0, maxBytes }) {
      return readBotDownloadChunk(bots, botId, { relativePath, offset, maxBytes }, seatRunFor)
    },

    // browser_ux_audit (README "UX 監査"): measures one page in a cookie-less tab of the builtin Chromium. Not a session: nothing reaches the Owner panel, and the tab is closed before this returns.
    async uxAudit({ botId, url, viewports, zoomPercent, reducedMotion, ...timeouts }) {
      const input = normalizeUxInput({ url, viewports, zoomPercent, reducedMotion })
      const assertSafe = u => assertSafeNavigationUrl(u, { allowInternalPreviewOrigin })
      assertSafe(input.url) // refused before any tab exists
      const resolved = settingsStore.resolveForBot(botId, {})
      if (resolved.engine === 'external') throw browserError('BROWSER_UX_AUDIT_UNSUPPORTED', 501, 'UX audit needs the built-in browser')
      if (uxAudits >= MAX_UX_AUDITS) throw browserError('BROWSER_CAPACITY_REACHED', 429, 'Too many UX audits are running')
      uxAudits++
      let driver, targetId
      try {
        driver = await getDriver('builtin', 'owner')
        if (typeof driver.createIsolatedTab !== 'function' || typeof driver.cdpForTarget !== 'function') throw browserError('BROWSER_UX_AUDIT_UNSUPPORTED', 501, 'UX audit needs the built-in browser')
        ;({ targetId } = await driver.createIsolatedTab())
        const cdp = await driver.cdpForTarget(targetId)
        try { return await runUxAudit({ cdp, input, assertSafe, guard: () => noSecretCapture(targetId), ...timeouts }) } finally { cdp.dispose() }
      } finally {
        uxAudits--
        if (targetId) await driver.closeTab(targetId).catch(() => {})
      }
    },

    async screenshot({ actorKind, botId = null, sessionId }) {
      const session = requireSessionForActor(sessionId, { actorKind, botId })
      if (!session.activeTargetId) throw browserError('BROWSER_NO_ACTIVE_TAB', 409, 'No active tab in this browser session')
      noSecretCapture(session.activeTargetId)
      return session.driver.screenshot(session.activeTargetId)
    },

    async handoffToOwner({ botId, sessionId, reason }) {
      const session = requireSessionForActor(sessionId, { actorKind: 'bot', botId })
      await handOver(session, botId, reason)
      return {
        sessionId,
        status: 'waiting_for_owner',
        reason: session.handoffReason,
        panelPath: `/api/workspace/panel/?botId=${encodeURIComponent(botId)}`,
      }
    },

    async completeHandoff(sessionId, notify = null) {
      const session = requireSessionForActor(sessionId, { actorKind: 'owner' })
      const ownerBotId = session.ownerBotId
      const reason = session.handoffReason
      // A throw leaves handoffReason set, so the Owner can hand back again.
      if (ownerBotId && notify) await notify(ownerBotId)
      // Closed while notifying, or the Bot already asked for another handoff: nothing of ours left to clear.
      if (sessions.get(sessionId) === session) session.handover.send({ type: 'COMPLETE', reason })
      return { ok: true, sessionId, ownerBotId }
    },

    async closeSession({ actorKind, botId = null, sessionId }) {
      requireSessionForActor(sessionId, { actorKind, botId })
      await closeSessionInternal(sessionId)
      return { ok: true, sessionId }
    },

    attachLiveSubscriber(sessionId, wsConn, { visible = true, domPatch = false } = {}) {
      const session = requireSessionForActor(sessionId, { actorKind: 'owner' })
      views.set(wsConn, { paused: false, patch: domPatch, asked: false, base: null, pending: null, live: liveSubscriberRunner(session, wsConn) })
      if (!visible) views.get(wsConn).live.send({ type: 'ATTACHED_HIDDEN' })
      session.subscribers.add(wsConn)
      if (visible) {
        void front(session)
        if (activeSubscribers(session).length === 1) startStream(session)
      }
      // Only the newcomer: nothing changed for the others, and a `state` would clear their static picture.
      wsConn.send(statePayload(session))
      wsConn.send(modeMessage(session))
      if (visible) {
        const cached = cachedPicture(session)
        if (cached) sendPicture(wsConn, cached)
        else if (session.renderMode === 'dom') requestSnapshot(session, 0)
      }
      wsConn.on('drain', () => {
        const view = views.get(wsConn)
        const held = view.pending
        view.pending = null
        if (held) sendPicture(wsConn, held)
      })

      wsConn.on('message', raw => {
        let msg
        try { msg = JSON.parse(raw) } catch { return }
        touch(session)
        void (async () => {
          if (msg.type === 'navigate' && typeof msg.url === 'string') {
            const safeUrl = assertSafeNavigationUrl(msg.url, { allowInternalPreviewOrigin })
            await session.driver.navigate(session.activeTargetId, safeUrl)
            dropStalePictures(session)
            session.currentUrl = safeUrl
            const tab = session.allowedTargets.get(session.activeTargetId)
            if (tab) tab.url = safeUrl
            broadcastState(session)
          } else if (msg.type === 'activateTab' && typeof msg.targetId === 'string') {
            if (!session.allowedTargets.has(msg.targetId)) return
            const prev = session.activeTargetId
            session.activeTargetId = msg.targetId
            session.currentUrl = session.allowedTargets.get(msg.targetId)?.url ?? session.currentUrl
            switchStream(session, prev)
            void front(session)
            broadcastState(session)
          } else if (msg.type === 'history' && Number.isInteger(msg.delta)) {
            await session.driver.history(session.activeTargetId, msg.delta)
          } else if (msg.type === 'reload') {
            await session.driver.reload(session.activeTargetId)
          } else if (msg.type === 'setRenderMode' && ['auto', 'dom', 'video'].includes(msg.pinned)) {
            if (msg.pinned !== 'video' && !supportsDom(session)) throw browserError('BROWSER_DOM_UNSUPPORTED', 409, 'This browser engine cannot mirror the DOM; use video')
            session.screen.send({ type: `SET_${msg.pinned.toUpperCase()}` })
          } else if (msg.type === 'webrtc_offer') {
            const refuse = reason => wsConn.send({ type: 'webrtc_close', peerId: isPeerId(msg.peerId) ? msg.peerId : null, reason })
            if (session.renderMode !== 'video' || !webrtcOk(session) || views.get(wsConn).paused) return refuse('unavailable')
            if (!isPeerId(msg.peerId) || typeof msg.sdp !== 'string' || msg.sdp.length > 100_000 || session.peers.has(msg.peerId) || session.peers.size >= 4 || !session.activeTargetId) return refuse('invalid_offer')
            for (const [id, peer] of [...session.peers]) if (peer.sub === wsConn) closePeer(session, id)
            session.peers.set(msg.peerId, { sub: wsConn, targetId: session.activeTargetId })
            try {
              const sdp = await session.driver.webrtcAnswer(session.activeTargetId, msg.peerId, msg.sdp, webrtc.iceServers)
              if (!session.peers.has(msg.peerId)) return
              views.get(wsConn).pending = null
              wsConn.send({ type: 'webrtc_answer', peerId: msg.peerId, sdp })
              syncScreencast(session)
            } catch {
              closePeer(session, msg.peerId, { notify: true, reason: 'offer_failed' })
              syncScreencast(session)
            }
          } else if (msg.type === 'webrtc_ice') {
            const peer = session.peers.get(msg.peerId)
            if (peer?.sub === wsConn && msg.candidate && typeof msg.candidate === 'object') await session.driver.webrtcIce(peer.targetId, msg.peerId, msg.candidate)
          } else if (msg.type === 'webrtc_fallback' || msg.type === 'webrtc_close') {
            if (session.peers.get(msg.peerId)?.sub !== wsConn) return
            closePeer(session, msg.peerId)
            syncScreencast(session)
            if (msg.type === 'webrtc_fallback' && session.lastFrame?.targetId === session.activeTargetId) sendPicture(wsConn, session.lastFrame)
          } else if (msg.type === 'closeTab' && typeof msg.targetId === 'string') {
            if (!session.allowedTargets.has(msg.targetId)) return
            // The last tab takes the session with it; otherwise the usual fallback picks the next tab.
            if (session.allowedTargets.size === 1) return void await closeSessionInternal(session.sessionId)
            await quiet(session.driver.closeTab(msg.targetId))
            dropTarget(session, msg.targetId)
          } else if (msg.type === 'resize') {
            requestResize(session, msg.width, msg.height)
          } else if (msg.type === 'domFallback') {
            if (FALLBACK_REASONS.includes(msg.reason)) session.screen.send({ type: 'FALLBACK', reason: msg.reason })
          } else if (msg.type === 'domInput' && ['click', 'input', 'key', 'scroll'].includes(msg.action)) {
            if (session.renderMode !== 'dom' || !supportsDom(session)) return
            const targetId = session.activeTargetId
            if (!targetId) return
            await front(session, targetId)
            if (!session.allowedTargets.has(targetId)) return
            const num = value => Number.isFinite(value) ? value : undefined
            await session.driver.domInput(targetId, { action: msg.action,
              btId: typeof msg.btId === 'string' ? msg.btId : undefined, x: num(msg.x), y: num(msg.y),
              value: typeof msg.value === 'string' ? msg.value : '', key: typeof msg.key === 'string' ? msg.key : '',
              scrollX: num(msg.scrollX), scrollY: num(msg.scrollY) })
            requestSnapshot(session, 250)
          } else if (msg.type === 'visibility' && typeof msg.visible === 'boolean') {
            views.get(wsConn).live.send({ type: msg.visible ? 'VISIBLE' : 'HIDDEN' })
          } else if (msg.type === 'domPatch') {
            // The first one on a socket only opts in; a repeat (or a wrong baseSeq) means the client lost its base.
            const view = views.get(wsConn)
            const repeat = view.asked
            view.asked = view.patch = true
            // null = "I have no base". A first numeric baseSeq may lag one still in flight, so it never resends.
            if (msg.baseSeq !== null && (!repeat || msg.baseSeq === view.base?.seq)) return
            view.base = view.pending = null
            if (view.paused || session.renderMode !== 'dom') return
            const cached = cachedPicture(session)
            if (cached) sendPicture(wsConn, cached)
            else requestSnapshot(session, 0)
          } else if (msg.type === 'ping') {
            wsConn.send({ type: 'pong' }) // client heartbeat: keeps idle proxies/gateways from dropping the WS (touch() above already counted it)
          } else if (['insertText', 'key', 'mouse', 'wheel'].includes(msg.type)) {
            // Receipt order per tab: a release must not overtake its press while the tab is brought to front. The reply is not part of the turn.
            const targetId = session.activeTargetId
            if (!targetId) return
            const raise = msg.type !== 'wheel' && !(msg.type === 'mouse' && msg.action !== 'mousePressed') ? front(session, targetId) : undefined
            const turn = (session.inputOrder.get(targetId) ?? Promise.resolve()).then(() => raise)
            session.inputOrder.set(targetId, turn)
            await turn
            if (!session.allowedTargets.has(targetId)) return
            await session.driver.dispatchLiveInput(targetId, msg)
          }
        })().catch(err => {
          wsConn.send({ type: 'error', code: err?.code ?? 'BROWSER_LIVE_ACTION_FAILED', message: err?.message ?? 'Action failed' })
        })
      })

      wsConn.on('close', () => {
        touch(session) // a panel just looked: do not expire on the next tick
        session.subscribers.delete(wsConn)
        for (const [id, peer] of [...session.peers]) if (peer.sub === wsConn) closePeer(session, id)
        syncScreencast(session)
        if (session.subscribers.size === 0) stopStreams(session, session.activeTargetId)
        else if (activeSubscribers(session).length === 0) haltStreams(session)
      })
    },

    async close() {
      runtime?.stop()
      if (reaperTimer) { clearInterval(reaperTimer); reaperTimer = null }
      await endCdp('BROWSER_SHUTTING_DOWN')
      for (const sid of [...sessions.keys()]) await closeSessionInternal(sid)
      for (const link of drivers.values()) {
        link.state.send({ type: 'UPDATING' })
        await link.closing
      }
    },
  }
}
