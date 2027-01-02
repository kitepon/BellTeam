import { dirname, join } from 'node:path'
import engineMachine from './execution-engine.machine.json' with { type: 'json' }
import { createRunner } from './diagrams/runner.mjs'
import { diagnosticFailureDetails } from './diagnostic-report-context.mjs'
import { ModelHandoff } from './model-handoff.mjs'
import { createManagedTransport } from './aiterm-transport.mjs'
import { BotAdministration } from './bot-administration.mjs'
import { ConfigurationIntents } from './configuration-intents.mjs'
import { ConfigurationLock } from './configuration-lock.mjs'
import { ConfigurationRequests } from './configuration-requests.mjs'
import { BotGoals } from './bot-goals.mjs'
import { SeatTurns } from './seat-turns.mjs'
import { SeatActivity } from './seat-activity.mjs'
import { IdleSessions, IDLE_CLOSE_MS, approvalBoxWakeDecisions, approvalBoxVersionAsSeat } from './idle-sessions.mjs'
import { HOLD, SOFT, memoryPressure } from './memory-pressure.mjs'
import { LaunchGate } from './launch-gate.mjs'
import { MemoryBudgetRecord } from './memory-budget-record.mjs'
import { SeatOomBias } from './seat-oom-bias.mjs'
import { CapacityContinuation } from './capacity-continuation.mjs'
import { HarnessAccounts, seatFilesOver } from './harness-accounts.mjs'
import { runtimeHome } from './runtime-home.mjs'
import { RemoteSeats } from './remote-seats.mjs'
import { runWaitProcess } from './aiterm-wait-process.mjs'

export const EXECUTION_STATE_COMPATIBILITY = 'bellteam.execution-state.v1'
// This engine accepts ports.access.assertInput (Z-c update hold); a parent passes it only when this is true.
export const EXECUTION_UPDATE_HOLD_GATE = true
// This engine accepts ports.access.assertBrowserInput (browser-runtime restart hold, gemini-web seats only); a parent passes it only when this is true.
export const EXECUTION_BROWSER_HOLD_GATE = true
// This engine accepts ports.terminals and ports.ingress (remote-seat.md); a parent passes them only when this is true.
export const EXECUTION_REMOTE_SEATS = true
// The parent may mount terminals' read-only registry (ports.terminals.registry.get) when this is exported (audit F59).
export const EXECUTION_TERMINALS_REGISTRY = true
// remote-seat.md "Resume after the route came back": this engine accepts ports.ingress.seatMcp (SM10).
export const EXECUTION_SEAT_MCP_SEEN = true
// remote-user-tools.md U4: the parent may pass ingress.userTools.list(botId) (names/kinds of the seat's user tools).
export const EXECUTION_REMOTE_USER_TOOLS = true
// a451 (cli-not-installed.md): this engine accepts ports.harnessCli ({ installed, watch, recheck }); a parent passes it only when this is true.
export const EXECUTION_HARNESS_CLI = true
// gw05 (gemini-web-seat.md): this engine accepts ports.geminiWebSeat ({ ready, watch, run, stop }); a parent passes it only when this is true.
export const EXECUTION_GEMINI_WEB_SEAT = true
// IT-04 (gemini-web-seat.md "Image tray"): this engine accepts ports.geminiWebImageTray ({ beginTurn, flushTurn, discardTurn, forget }); a parent passes it only when this is true.
export const EXECUTION_GEMINI_WEB_IMAGE_TRAY = true
// gemini-web-seat.md "Steer into a running turn": this engine accepts the optional geminiWebSeat.steer key.
export const EXECUTION_GEMINI_WEB_STEER = true
// a471 (machine-stream.md): this engine accepts ports.seatStream ({ cursor, ingest }) and the dispatch method transport.streamSend; a parent passes the port only when this is true.
export const EXECUTION_SEAT_STREAM = true
// a471-chat-from-stream: this engine reads the port flag seatStream.displayFromStream; a parent passes it only to an engine that declares this.
export const EXECUTION_SEAT_STREAM_DISPLAY = true
export const EXECUTION_SEAT_STREAM_HARNESS_IDENTITY = true
export const EXECUTION_SEAT_STREAM_FENCED_SEND = true
export const EXECUTION_LOCAL_SEAT_MCP = true
// Accepts the optional `localSeatMcp.codeMode` port; the Body passes it only to engines that say so.
export const EXECUTION_LOCAL_SEAT_CODE_MODE = true
export const EXECUTION_RATE_LIMIT_FALLBACK = true
export const EXECUTION_MEMORY_BUDGET = true
// opencode-seat.md: this engine accepts ports.openCode ({ creditEnabled, key }, usage's switch and key).
export const EXECUTION_OPENCODE = true
// and its `language` (the Owner's, for the row of an unknown failure).
export const EXECUTION_OPENCODE_LANGUAGE = true
// and its `pluginFiles` (runtime's plugin texts for a terminal seat's hooks).
export const EXECUTION_OPENCODE_PLUGIN = true
export const EXECUTION_SEAT_CLONES = true
// seat-clones §10: clones of terminal members. The Body reads it from the current generation at every probe.
export const EXECUTION_REMOTE_CLONES = true
const COMPATIBILITY = EXECUTION_STATE_COMPATIBILITY
const failure = code => Object.assign(new Error(code), { code, effect: 'not_started', status: 503 })
const asyncMethods = {
  transport: ['isRunning', 'runningBots', 'screen', 'ensure', 'wake', 'restart', 'reconfigure',
    'reconcileConfiguration', 'stop', 'interrupt', 'interruptMany', 'reconcileLaunch', 'closeLaunch',
    'observe', 'seatCapabilities', 'seatControl', 'seatInspect', 'goalTargets', 'closeIdle', 'stopForConfiguration', 'turn', 'setupTest', 'notify',
    'idle', 'restartIfIdle', 'updateWorkSummary', 'seatTurns', 'watchSeatTurns', 'screenKey', 'screenApproval', 'forkInquiry', 'streamSend', 'streamSendBound', 'readSeatImage',
    'judgeLimitWait', 'reviewCutTurns', 'openCodeCreditChanged', 'runClone', 'sendClone', 'stopClone', 'cloneStatus', 'onCloneTurn', 'onCloneWords'],
  administration: ['configureFromMcp', 'update', 'reconcile', 'readConfigurationOperation', 'stop', 'restart', 'remove'],
  goals: ['list', 'inspect', 'mutate'],
  accounts: ['list', 'prepare', 'resetLimits', 'removeLogin', 'effectiveSlot'],
}
const syncMethods = {
  transport: ['session', 'currentWork', 'currentWorkBinding', 'shownInSelfTurn', 'consumeShownWords',
    'isIdle', 'deliveryBots', 'queueItems', 'currentTurn', 'ownWork', 'runningState', 'lastTurnEndedAt', 'seatAccount', 'seatLaunch', 'limitWait', 'seatFallback', 'forkSeat', 'cloneLoad', 'mainState'],
  administration: ['view'],
}
export const EXECUTION_METHODS = Object.freeze({
  dispatch: Object.freeze(Object.entries(asyncMethods).flatMap(([owner, names]) => names.map(name => `${owner}.${name}`))),
  project: Object.freeze(Object.entries(syncMethods).flatMap(([owner, names]) => names.map(name => `${owner}.${name}`))),
})
const portNames = ['native', 'membersAdmission', 'conversationAdmission', 'moduleOperations', 'bots', 'rooms', 'configurationStorage',
  'access', 'storage', 'seat', 'observer', 'diagnostics', 'continuation', 'terminals', 'ingress', 'harnessCli', 'geminiWebSeat', 'geminiWebImageTray', 'seatStream', 'localSeatMcp', 'memoryBudget', 'seatClones', 'openCode']

export const EXECUTION_NATIVE_METHODS = new Set(['pty_list', 'pty_read', 'pty_observe', 'pty_send', 'pty_close', 'pty_key',
  'agent_launch', 'agent_configure', 'agent_stop', 'agent_goal', 'stream_read', 'stream_send', 'image_read', 'ensure_forward', 'claude_approval', 'agent_approval', 'agent_wait'])

// This module and every relative engine import belong to the same fixed bundle.
export function createExecutionDispatcher({ generation, ports, handoff = null, backgroundSummary = null, requestRestartSummary = null }) {
  if (typeof generation !== 'string' || !generation || !ports || Object.keys(ports).some(key => !portNames.includes(key))
    || !ports.native || !ports.membersAdmission || !ports.bots || !ports.rooms || !ports.configurationStorage
    || typeof ports.access?.assertWorkAllowed !== 'function') throw failure('EXECUTION_PORTS_INVALID')
  if (Object.hasOwn(ports.continuation ?? {}, 'rateLimitFallback') && typeof ports.continuation.rateLimitFallback !== 'function')
    throw failure('EXECUTION_PORTS_INVALID')
  if (Object.hasOwn(ports, 'memoryBudget') && typeof ports.memoryBudget !== 'function')
    throw failure('EXECUTION_PORTS_INVALID')
  const localSeatMcp = ports.localSeatMcp ?? null
  if (localSeatMcp && (!Number.isInteger(localSeatMcp.internalPort) || localSeatMcp.internalPort < 1
    || localSeatMcp.internalPort > 65535 || typeof localSeatMcp.callBridgeEnabled !== 'function'
    || Object.hasOwn(localSeatMcp, 'codeMode') && typeof localSeatMcp.codeMode !== 'function'))
    throw failure('EXECUTION_PORTS_INVALID')
  if (handoff && (handoff.stateCompatibility !== COMPATIBILITY || handoff.generation === generation
    || typeof handoff.generation !== 'string')) throw failure('EXECUTION_STATE_INCOMPATIBLE')
  const groups = {
    configurationStorage: ['root', 'trustedAnchor', 'ownerUid'],
    access: ['assertWorkAllowed', 'admitWork', 'requireMember', 'requireAccess', 'assertInput', 'assertBrowserInput'],
    storage: ['prepareStartup', 'updateSession', 'updateFastMode', 'deliveryAnchor'],
    seat: ['waitProcess', 'handoffContext', 'seatActivity', 'writeTemporaryImage', 'removeTemporaryImage', 'tempRoot'],
    observer: ['appendInterimWords', 'emitQueue', 'report'], diagnostics: ['record', 'goalError'],
    continuation: ['models', 'harnessAuth', 'messenger', 'rateLimitFallback'],
    terminals: ['connection', 'watch', 'registry'], ingress: ['seatCredential', 'seatMcp', 'userTools'], harnessCli: ['installed', 'watch', 'recheck'], geminiWebSeat: ['ready', 'watch', 'run', 'stop', 'steer'], geminiWebImageTray: ['beginTurn', 'flushTurn', 'discardTurn', 'forget'], seatStream: ['cursor', 'ingest', 'displayFromStream', 'harnessIdentity'],
    localSeatMcp: ['internalPort', 'callBridgeEnabled', 'codeMode'], openCode: ['creditEnabled', 'key', 'language', 'pluginFiles'], seatClones: ['stopBot', 'abortBotRemoval', 'removeBot'],
  }
  for (const [name, allowed] of Object.entries(groups))
    if (ports[name] && Object.keys(ports[name]).some(key => !allowed.includes(key))) throw failure('EXECUTION_PORTS_INVALID')
  // execution-engine.machine.json holds the phase of this engine.
  const life = createRunner(engineMachine), go = type => life.send({ type })
  let initialized = false, initialization = null, draining = null, observerStarted = false, idleStarted = false
  let handedOver = null
  const pending = new Set()
  // Operations whose results land in cloned metadata; they must finish before a handover export.
  const administrative = new Set()
  // Turns and watches the previous engine still follows in a shared registry belong to that engine's drain.
  const inherited = new Set(handoff?.activity ? [...handoff.activity.jobs, ...handoff.activity.watches.values()] : [])
  const own = items => [...items].filter(item => !inherited.has(item))
  const retired = () => ['discarding', 'retired'].includes(life.value)
  const alive = () => { if (retired()) throw failure('EXECUTION_GENERATION_RETIRED') }
  // body-shutdown.md A4: a retired generation drops its report; a throw here would surface in an unawaited promise and skip close().
  const reporter = sink => report => retired() ? Promise.resolve() : track(sink(report))
  const enter = () => { if (life.value !== 'running') throw failure('EXECUTION_NOT_ACCEPTING') }
  // Reads stay available while an exchange drains; the old state is a valid (possibly stale) view.
  const readable = request => request.type === 'project' || ['transport.runningBots', 'transport.seatCapabilities', 'transport.seatInspect', 'accounts.effectiveSlot'].includes(request.method)
  const enterFor = request => { if (!(readable(request) ? ['running', 'quiescing', 'quiesced'].includes(life.value) : life.value === 'running')) throw failure('EXECUTION_NOT_ACCEPTING') }
  const track = value => {
    if (!value || typeof value.then !== 'function') return value
    pending.add(value)
    value.then(() => pending.delete(value), () => pending.delete(value))
    return value
  }
  const trackAdministrative = value => {
    if (!value || typeof value.then !== 'function') return value
    administrative.add(value)
    value.then(() => administrative.delete(value), () => administrative.delete(value))
    return track(value)
  }
  const native = Object.create(ports.native)
  // pty_key: the Owner's screen key (screen-input.md) and the Esc that cancels a limit hold (harness-accounts.md).
  // image_read: the bytes of an image a remote seat saved (remote-seat.md, a521).
  // stream_read / stream_send: the machine seat reader and the Owner's answer (machine-stream.md); without them the reader's first read is refused and nothing is stored.
  // ensure_forward: the remote route's seat forward (remote-route.md); refused here it fell every launch back to `terminal` (a532b2s2f).
  const nativeMethods = EXECUTION_NATIVE_METHODS
  // A list with a cursor waits in Aiterm for a change (seat-feed.mjs) and is open as long as the observer runs: counted as work
  // in flight it would keep every drain waiting, and the drain's observer.stop() is what ends it.
  const trackedCall = (name, args, value) => name === 'pty_list' && typeof args[0]?.cursor === 'string' ? value : track(value)
  native.call = (name, ...args) => {
    alive()
    if (!nativeMethods.has(name)) throw failure('EXECUTION_REQUEST_INVALID')
    return trackedCall(name, args, ports.native.call(name, ...args))
  }
  // remote-route.md "Keeper": the forward keeper's call, outside `pending`.
  native.untracked = (name, ...args) => {
    alive()
    if (!nativeMethods.has(name)) throw failure('EXECUTION_REQUEST_INVALID')
    return ports.native.call(name, ...args)
  }
  native.connect = (...args) => { alive(); return track(ports.native.connect(...args)) }
  // An operation lease keeps the same restrictions on every pinned call (aiterm-generation-pin.md).
  if (typeof ports.native.pin === 'function') native.pin = () => {
    alive()
    const pinned = ports.native.pin()
    // The facade lease is frozen with live getters; define over it instead of assigning or copying.
    return Object.create(pinned, {
      call: { value: (name, ...args) => {
        alive()
        if (!nativeMethods.has(name)) throw failure('EXECUTION_REQUEST_INVALID')
        return trackedCall(name, args, pinned.call(name, ...args))
      } },
      connect: { value: (...args) => { alive(); return track(pinned.connect(...args)) } },
      ...(typeof pinned.readToolSchemas === 'function' ? {
        readToolSchemas: { value: () => { alive(); return track(pinned.readToolSchemas()) } },
      } : {}),
    })
  }
  native.close = async () => {} // The host owns the shared SDK and native PTYs.
  const { root, ...storageOptions } = ports.configurationStorage
  // configuration-lock.md: one key secret beside the other execution state, shared by the requests and the transport.
  const configurationLock = new ConfigurationLock(join(dirname(root), 'execution-configuration-lock.key'))
  const requests = new ConfigurationRequests({ client: native, intents: new ConfigurationIntents(root,
    storageOptions), lock: configurationLock })
  // The engine is not the seat user; seat-owned files go through the parent's seat runner (harness-accounts.md "Identity").
  const accounts = new HarnessAccounts({ home: runtimeHome(), statePath: join(dirname(root), 'harness-accounts.json'),
    ...(typeof ports.seat?.waitProcess === 'function' ? { seat: seatFilesOver(ports.seat.waitProcess) } : {}) })
  // Both remote ports or neither: a half-mounted parent keeps terminal-bound members queued (TERMINALS_UNAVAILABLE).
  const remoteSeats = ports.terminals?.connection && ports.ingress?.seatCredential && typeof ports.bots.launchContext === 'function'
    ? new RemoteSeats({ terminals: ports.terminals, ingress: ports.ingress,
      launchContext: (...args) => ports.bots.launchContext(...args), emitQueue: item => transport.emitQueue(item),
      // No botIds: a change naming the Bot drains it, which would relaunch at once on the same failure.
      notify: () => transport.activity.emitChange({ all: false, topics: ['bots'], botIds: [], roomIds: [] }),
      seatCommand: ports.seat?.waitProcess ?? null,
      pluginFiles: ports.openCode?.pluginFiles ?? null,
      // Terminal clones are read from their own rows (clone-seats), never written into the main launch records.
      recorded: async session => (await transport.readRuntimeLaunches())[session] ?? transport.cloneSeats.record(session) }) : null
  const memoryRecord = new MemoryBudgetRecord({ path: join(dirname(root), 'memory-budget.json') })
  const readMemoryBudget = () => {
    try { return ports.memoryBudget?.() ?? null } catch { return null }
  }
  const pressure = memoryPressure({
    limitBytes: () => {
      const gb = readMemoryBudget()?.limitGb
      return typeof gb === 'number' && Number.isFinite(gb) && gb > 0 ? gb * 2 ** 30 : null
    },
  })
  const holdThreshold = () => {
    const percent = readMemoryBudget()?.holdPercent
    return typeof percent === 'number' && Number.isFinite(percent) && percent > 0 ? percent / 100 : HOLD
  }
  const softThreshold = () => {
    const percent = readMemoryBudget()?.softPercent
    return typeof percent === 'number' && Number.isFinite(percent) && percent > 0 ? percent / 100 : SOFT
  }
  const idleCloseMs = () => {
    const minutes = readMemoryBudget()?.idleMinutes
    return typeof minutes === 'number' && Number.isFinite(minutes) && minutes > 0 ? minutes * 60_000 : IDLE_CLOSE_MS
  }
  const launchGate = new LaunchGate({ pressure, hold: holdThreshold, record: memoryRecord })
  const transport = createManagedTransport({
    launchGate, memoryRecord, ...ports.seat, accounts, rateLimitFallback: ports.continuation?.rateLimitFallback, remoteSeats, harnessCli: ports.harnessCli ?? null, geminiWebSeat: ports.geminiWebSeat ?? null, geminiWebImageTray: ports.geminiWebImageTray ?? null, seatStream: ports.seatStream ?? null, localSeatMcp, openCode: ports.openCode ?? null,
    ...(remoteSeats ? { waitProcess: remoteSeats.waitProcess(ports.seat?.waitProcess ?? runWaitProcess) } : {}), ...Object.fromEntries(Object.entries(ports.storage ?? {}).filter(([key]) => key !== 'deliveryAnchor')), backgroundSummary,
    activityPath: join(dirname(root), 'execution-activity.json'), configurationLock,
    runtimeLaunchesPath: join(dirname(root), 'execution-runtime-launches.json'),
    runningExclusionsPath: join(dirname(root), 'execution-running-exclusions.json'),
    // No SM10 port (older body): no seen fact, so the route rule stays off instead of resuming every seat (Molly 11/13).
    seatMcpSeen: typeof ports.ingress?.seatMcp?.seen === 'function' ? name => { try { return ports.ingress.seatMcp.seen(name) ?? null } catch { return null } } : null,
    trackCompletion: track, client: remoteSeats ? remoteSeats.route(native) : native, membersAdmission: ports.membersAdmission, conversationAdmission: ports.conversationAdmission,
    resolveBot: id => ports.bots.get(id), rulesRevision: typeof ports.bots.rulesRevision === 'function' ? (...args) => ports.bots.rulesRevision(...args) : null, configurationRequests: requests, requireMember: ports.access.requireMember,
    requireAccess: ports.access.requireAccess,
    assertWorkAllowed: () => { alive(); ports.access.assertWorkAllowed() },
    assertInputAllowed: () => ports.access.assertInput?.(),
    assertBrowserInputAllowed: () => ports.access.assertBrowserInput?.(),
    reportError: reporter(report => ports.diagnostics?.record?.(report)),
  })
  const administration = new BotAdministration({ bots: ports.bots, rooms: ports.rooms, transport, moduleOperations: ports.moduleOperations,
    reportError: reporter(report => ports.diagnostics?.record?.(report)), trackCompletion: trackAdministrative,
    seatClones: ports.seatClones ?? null })
  const modelHandoff = new ModelHandoff({ transport, requests, readAnchor: ports.storage?.deliveryAnchor,
    trackCompletion: trackAdministrative, records: administration.automaticConfigurationOperations })
  administration.handoff = modelHandoff; transport.modelHandoff = modelHandoff
  const goals = new BotGoals({ transport, admitWork: ports.access.admitWork,
    reportError: reporter(error => ports.diagnostics?.goalError?.(error)) })
  const continuation = ports.continuation ? new CapacityContinuation({ ...ports.continuation,
    bots: ports.bots, administration, accounts, transport,
    assertEnabled: () => { alive(); ports.access.assertWorkAllowed() },
  }) : null
  const deferredRecovery = []
  const recover = continuation?.failed.bind(continuation)
  if (continuation) continuation.failed = context => {
    alive()
    // After a handover the successor owns capacity recovery for turns that finish here.
    if (handedOver) { handedOver.activity.recoverCapacity?.(context); return }
    if (life.value !== 'running') { deferredRecovery.push(context); return }
    recover(context)
  }
  transport.continuation = continuation
  if (ports.continuation?.messenger) transport.failureNotice = ({ from, message }) => ports.continuation.messenger.sendmessage({ from: 'scheduler', target: from, message })
  transport.accountRecoveryAllowed = () => life.value === 'running'
  const originalWatch = transport.watchSeatTurns.bind(transport)
  transport.watchSeatTurns = (bots, options) => originalWatch(bots, { ...options, allowNew: () => life.value === 'running' })
  const observer = new SeatTurns({ bots: ports.bots, transport,
    appendInterimWords: (...args) => { alive(); return track(ports.observer?.appendInterimWords?.(...args)) },
    // A retired engine drops it, as reportError does (body-shutdown.md A4): a throw here rejects the unawaited poll and observer.stop().
    report: message => { if (!retired()) ports.observer?.report?.(message) },
  })
  // bd03: the Approval Box capability is in the seat user's home; read it as the seat user (lab Z4: uid 1001 got EACCES).
  const idle = new IdleSessions({ bots: ports.bots, transport, pressure, soft: softThreshold, idleMs: idleCloseMs, record: memoryRecord, allowClose: () => life.value === 'running',
    ...(typeof ports.seat?.waitProcess === 'function'
      ? { pendingDecisions: approvalBoxWakeDecisions({ run: approvalBoxVersionAsSeat(ports.seat.waitProcess, runtimeHome()) }) } : {}),
    report: message => { if (!retired()) ports.observer?.report?.(message) },
  })
  const poll = observer.poll.bind(observer)
  observer.poll = () => { alive(); const observing = Promise.all([poll(), modelHandoff.poll()]); return track(observing) }
  const checkIdle = idle.check.bind(idle)
  idle.check = () => { alive(); return track(checkIdle()) }
  if (handoff?.activity) {
    // Same live registry: stop/queue/steer/isIdle keep seeing turns the previous engine still follows.
    const activity = handoff.activity
    // A hot swap keeps the previous release's object and class (host-factory.md "engine handoff adoption"): rebind it in
    // place (the old engine still uses it) and add only the fields it lacks.
    Object.setPrototypeOf(activity, SeatActivity.prototype)
    for (const [key, value] of Object.entries(transport.activity)) if (!(key in activity)) activity[key] = value
    transport.activity = activity
    for (const key of ['active', 'jobs', 'watches', 'followedTurns', 'configurationChanges', 'dispatches', 'waking']) transport[key] = activity[key]
  }
  transport.activity.recoverCapacity = continuation ? context => {
    if (life.value === 'running') recover(context)
    else (transport.activity.deferredCapacity ??= []).push(context)
  } : null
  const recoverDeferred = () => {
    if (!recover) return
    for (const context of [...(transport.activity.deferredCapacity?.splice(0) ?? []), ...deferredRecovery.splice(0)]) recover(context)
  }
  const unsubscribeQueue = transport.watchQueue(change => {
    alive(); track(ports.observer?.emitQueue?.(change))
  })
  // a472m: a working seat is a later memory-pressure victim than quiet seats and seat commands. Needs the parent's seat runner; best effort.
  const stopOomBias = typeof ports.seat?.waitProcess === 'function'
    ? new SeatOomBias({ activity: transport.activity, bots: ports.bots, session: bot => transport.session(bot), run: ports.seat.waitProcess,
      report: message => ports.observer?.report?.(message) }).start() : () => {}
  const unsubscribe = () => { unsubscribeQueue(); stopOomBias() }
  const engines = { transport, administration, goals,
    accounts: { list: () => accounts.list(), prepare: (harness, slot) => accounts.prepare(harness, slot),
      resetLimits: (slot, observedLimits, harness) => accounts.resetLimits(slot, observedLimits, harness),
      removeLogin: (harness, slot) => accounts.removeLogin(harness, slot),
      effectiveSlot: (harness, model) => accounts.effectiveSlot(harness, model) } }
  const deliveryMethods = new Set(['transport.turn', 'transport.notify', 'transport.setupTest', 'transport.forkInquiry', 'transport.runClone', 'transport.sendClone'])
  const invoke = (request, type) => {
    enterFor({ type, method: request?.method }); validateRequest(request, type)
    const [owner, method] = request.method.split('.')
    const callbackKeys = ['onStatus', 'onAnswer', 'onInterim', 'onSummary', 'onStreamReply', 'admissionCheck']
    const args = request.args.map(arg => {
      if (!arg || typeof arg !== 'object' || !callbackKeys.some(key => typeof arg[key] === 'function')) return arg
      const copy = { ...arg }
      for (const key of callbackKeys) if (typeof arg[key] === 'function')
        copy[key] = (...values) => { alive(); return track(arg[key](...values)) }
      return copy
    })
    if (typeof engines[owner][method] !== 'function') throw failure('EXECUTION_METHOD_UNAVAILABLE')
    const result = engines[owner][method](...args)
    return type === 'dispatch' && !deliveryMethods.has(request.method) && !readable({ type, method: request.method })
      ? trackAdministrative(result) : track(result)
  }
  function validateRequest(request, type = 'dispatch') {
    if (!request || Object.keys(request).some(key => !['method', 'args'].includes(key))
      || !Array.isArray(request.args) || !Object.hasOwn(EXECUTION_METHODS, type)
      || !EXECUTION_METHODS[type].includes(request.method)) throw failure('EXECUTION_REQUEST_INVALID')
    return true
  }
  const idleNow = () => !initialization && !pending.size && !own(transport.jobs).length
    && !own(transport.active.values()).length && !own(transport.watches.values()).length
    && !transport.sessionChanges.size && !transport.configurationChanges.size && !transport.dispatches.size
    && !transport.waking.size && !transport.executionStopping && !requests.active.size
    && !transport.workState.activityPending && !transport.workState.pending.size && !transport.runningSnapshot
    && !deferredRecovery.length && !continuation?.pending.size
  const startProducers = () => {
    if (!observerStarted) { observer.start(); observerStarted = true }
    if (!idleStarted) { idle.start(); idleStarted = true }
    remoteSeats?.routes.startKeeper()
    // machine-stream.md: seats already running in machine mode after an engine start get their reader again.
    track(transport.resumeMachineStreams().catch(error => process.stderr.write(`BellTeam machine stream resume: ${error?.message}\n`)))
  }
  async function quiesce(timeoutMs = 60_000, { handover = false } = {}) {
    if (life.value === 'quiesced') return { quiesced: true }
    // Module update (Owner 2026-11-08): never wait for or fail on running work. The old engine keeps finishing what
    // it already started on the shared live state; only the producers stop. Close/dispose keep the full drain.
    const ready = handover ? () => !initialization : idleNow
    if (life.value !== 'running' && life.value !== 'quiescing') throw failure('EXECUTION_NOT_ACCEPTING')
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > 60_000) throw failure('EXECUTION_REQUEST_INVALID')
    go('QUIESCE')
    if (draining) return draining
    draining = (async () => {
      // Keep completion observation, but stop the producer that can close a seat.
      if (idleStarted) { idleStarted = false; track(idle.stop()) }
      transport.machineStreams.stopAll()
      const deadline = performance.now() + timeoutMs
      const leaving = () => transport.leaving.signal.aborted
      while (!leaving() && !ready()) {
        // Close only: deferred continuation can only run after resume; preserve it and end this drain.
        // A handover never refuses for it; exportState passes the intent to the successor.
        if (!handover && deferredRecovery.length) throw failure('EXECUTION_BUSY')
        if (performance.now() >= deadline) throw failure('EXECUTION_BUSY')
        await new Promise(resolve => setTimeout(resolve, Math.min(10, Math.max(1, deadline - performance.now()))))
      }
      // No existing watch requires the observer after actual zero.
      if (observerStarted) { observerStarted = false; await observer.stop() }
      // A shutdown retire took the engine over; this drain must not write 'quiesced' over it.
      if (leaving() || !ready()) throw failure('EXECUTION_BUSY')
      clearTimeout(transport.workState.timer); transport.workState.timer = null
      go('QUIESCED')
      return { quiesced: true }
    })().finally(() => { draining = null })
    return draining
  }
  function exportState({ handover = false } = {}) {
    if (life.value !== 'quiesced' || !(handover ? !initialization : idleNow())) throw failure('EXECUTION_BUSY')
    const state = transport.sessionState
    // Handover passes the live objects, so writes from work the old engine is still finishing reach the successor.
    // Otherwise clone the entire evidence graph once: rejected.original must remain pending's object.
    const metadata = (handover ? value => value : structuredClone)({
      ...(handover ? { sessionChanges: state.sessionChanges } : {}),
      sessions: state.sessions, stopVersions: state.stopVersions, stopSessions: state.stopSessions,
      // Empty legacy fields keep older handoff readers compatible; they are never admission state.
      uncertainty: new Map(), uncertaintyVersions: new Map(),
      requests: { pending: requests.pending, latest: requests.latest },
      applications: administration.applications, automaticConfigurationOperations: administration.automaticConfigurationOperations,
      work: { records: transport.workState.records, seq: transport.workState.seq, restartActivity: transport.workState.restartActivity },
      followedTurns: transport.followedTurns, sentCursors: transport.activity.sentCursors, retainedImages: transport.retainedImages, failedDeliveries: transport.activity.failed,
      idleSeen: idle.seen, continuationStates: continuation?.states ?? new Map(),
      lastTurnEndedAt: transport.lastEndedAt,
    })
    const result = { stateCompatibility: COMPATIBILITY, generation, metadata,
      // Parent observer opaque handles refer to these exact objects; never serialize them.
      shownWords: new Map(transport.activity.shownWords),
      // Live remote seat connections stay with the successor (same Map, never serialized).
      ...(remoteSeats ? { remoteSeats: remoteSeats.seats, remoteNotices: remoteSeats.notices } : {}) }
    if (!handover) return result
    // Own turns finish here; the successor shares the registry and becomes the only activity-file writer.
    const completions = own([...transport.jobs, ...transport.watches.values()]).map(item => item.completion)
    handedOver = { activity: transport.activity }
    // Capacity failures deferred while quiescing are recovered by the successor once it adopts the activity.
    transport.activity.deferredCapacity = [...(transport.activity.deferredCapacity ?? []), ...deferredRecovery.splice(0)]
    unsubscribe(); remoteSeats?.close(); transport.workState.activityPath = null
    const released = (async () => {
      await Promise.allSettled(completions)
      while (pending.size || continuation?.pending.size)
        await Promise.allSettled([...pending, ...(continuation?.pending ?? [])])
    })()
    // The successor queues its activity saves after this engine's in-flight one, so a stale write never lands last.
    return Object.assign(result, { activity: transport.activity, unconfirmedJobs: transport.unconfirmedJobs, released, activityQueue: transport.workState.activityQueue })
  }
  if (handoff) {
    const m = handoff.metadata
    if (handoff.activity) {
      // Same live maps as the old engine (handover); both ends see one state while its last work finishes.
      // A predecessor older than the live-state handover (or one whose own adoption lost a map) exports no
      // sessionChanges; keep this engine's own map then (2026-11-08: undefined broke every wake with a TypeError).
      for (const key of ['sessions', 'stopVersions', 'stopSessions', 'sessionChanges'])
        if (m[key] instanceof Map) transport.sessionState[key] = transport[key] = m[key]
      if (handoff.unconfirmedJobs instanceof Map) transport.unconfirmedJobs = handoff.unconfirmedJobs
      // An older release's turn watch names no session; only now does session() read the adopted pointers.
      for (const watch of handoff.activity.watches.values()) watch.nativeSession ??= transport.session(watch.bot)
    } else for (const key of ['sessions', 'stopVersions', 'stopSessions']) for (const entry of m[key]) transport.sessionState[key].set(...entry)
    Object.assign(requests, m.requests, { restoring: Promise.resolve() })
    administration.applications = m.applications
    administration.automaticConfigurationOperations = m.automaticConfigurationOperations ?? new Map()
    modelHandoff.records = administration.automaticConfigurationOperations
    transport.workState.records = m.work.records; transport.workState.seq = m.work.seq
    transport.workState.restartActivity = m.work.restartActivity ?? new Map()
    if (handoff.activityQueue?.then) transport.workState.activityQueue = handoff.activityQueue.catch(() => {})
    transport.retainedImages = m.retainedImages
    // An older engine exports none: the successor starts empty (null = unknown, the cooldown fails open).
    if (m.lastTurnEndedAt instanceof Map) transport.lastEndedAt = m.lastTurnEndedAt
    if (!handoff.activity) {
      for (const entry of m.followedTurns) transport.followedTurns.set(...entry)
      for (const entry of m.sentCursors ?? []) transport.activity.sentCursors.set(...entry)
      transport.activity.failed = m.failedDeliveries ?? new Map()
      transport.activity.shownWords = handoff.shownWords
    }
    idle.seen = m.idleSeen
    if (continuation) continuation.states = m.continuationStates
    if (remoteSeats && handoff.remoteSeats instanceof Map) remoteSeats.seats = handoff.remoteSeats
    if (remoteSeats && handoff.remoteNotices instanceof Map) remoteSeats.notices = handoff.remoteNotices
  }
  // BugHub d23c7c27 07:53Z sample: Aiterm's AGENT_RESUME_FAILED came as message text only ("aiterm: CODE: ..."), so both codes were null.
  const restartErrorCode = error => {
    const code = error?.aitermErrorCode ?? error?.code ?? /^(?:aiterm: )?([A-Z][A-Z0-9_]{2,96}):/u.exec(String(error?.message ?? ''))?.[1] ?? ''
    return /^[A-Z][A-Z0-9_]{2,96}$/u.test(code) ? code : null
  }
  // shutdown: the parent is closing for good; running work is not waited for (recorded interrupted by update-hold, resumed by the next Body).
  async function retire({ shutdown = false } = {}) {
    if (life.value === 'retired') return { closed: true }
    if (shutdown) transport.endTurnWaits() // first: every wait ends before the parent closes the Aiterm client
    const settled = () => shutdown || (handedOver ? !pending.size && !continuation?.pending.size : idleNow())
    // Shutdown also leaves a running or draining engine; only a handover or cold retire needs it quiesced first.
    if (!['created', 'failed', 'quiesced', ...(shutdown ? ['running', 'quiescing'] : [])].includes(life.value) || !settled()) throw failure('EXECUTION_BUSY')
    go('DISCARD')
    try {
      transport.machineStreams.stopAll()
      await Promise.all([...(observerStarted ? [observer.stop()] : []), ...(idleStarted ? [idle.stop()] : [])])
      observerStarted = false; idleStarted = false
      if (!settled()) throw failure('EXECUTION_BUSY')
      // A shared registry keeps the successor's listeners.
      remoteSeats?.close()
      unsubscribe()
      if (!handedOver && !handoff?.activity) transport.activity.listeners.clear()
      transport.cliUnsubscribe?.(); transport.cliUnsubscribe = null
      transport.accountsUnsubscribe?.(); transport.accountsUnsubscribe = null
      clearTimeout(transport.moveRetryTimer); transport.moveRetryTimer = null
      clearTimeout(transport.workState.timer); transport.workState.timer = null
      // Never call Transport.close(): it closes the shared native client and aborts watches.
      go('RETIRED')
      // harness-accounts.md: a retired engine's reset timer must not write its stale registry at a later reset.
      accounts.close()
      await accounts.writing // a queued registry write (an accepted input) lands before this engine reports closed
      if (continuation) { const closing = continuation.close(); if (!shutdown) await closing }
      return { closed: true }
    } catch (error) {
      go('FAILED') // a retired engine stays retired: its state takes no FAILED
      throw error
    }
  }
  async function control(action, options = {}) {
    alive()
    if (action === 'initialize') {
      if (initialized || life.value !== 'created') throw failure('EXECUTION_NOT_ACCEPTING')
      go('INITIALIZE')
      initialization = (async () => {
        // Re-arm the exact-time reset timers from the registry (restart and engine exchange alike).
        await accounts.load()
        // Fresh body and engine handover: warm() maps every recorded remote session before its first await, so the first
        // seat-turn read sees them (the routes are not exported), and reloads the app-set terminal keys (remote-seat.md R13).
        const launches = remoteSeats ? await transport.readRuntimeLaunches().catch(() => null) : null
        if (launches) track(remoteSeats.warm({ ...launches, ...transport.cloneSeats.records() })).catch(() => {})
        if (!handoff) {
          for (const reference of await transport.workState.takeRestartActivity()) {
            const bot = ports.bots.get(reference.botId)
            if (!bot) continue
            const reconnect = transport.configurationChanges.track(bot.id, (async () => {
              const resumed = await transport.resumePreviouslyActive(bot, reference)
              if (resumed && requestRestartSummary && Date.parse(resumed.resumedAt) > Date.parse(reference.observedAt))
                await requestRestartSummary({ botId: bot.id, from: reference.observedAt, to: resumed.resumedAt })
            })())
            const report = (error, continuation = null) => {
              // BugHub d23c7c27: a stop or Owner pause ending the resume is its own record, not a failed resume.
              if (error?.code === 'BOT_STOPPED' || error?.code === 'AI_GLOBAL_PAUSED') return
              try { Promise.resolve(ports.diagnostics?.record?.({
              code: 'RESTART_RESUME_FAILED', module: 'execution', diagnostic_log: JSON.stringify({
                stage: 'restart_resume', code: 'RESTART_RESUME_UNAVAILABLE', botId: bot.id, sessionId: reference.sessionId,
                cause_code: ['AGENT_RESUME_UNAVAILABLE', 'RESUME_CAPABILITY_UNAVAILABLE', 'RESTART_RESUME_UNCONFIRMED'].includes(error?.code) ? error.code : null,
                // cause_code null named nothing (14 rows): keep the refusal's own symbolic code so the next sample says why.
                error_code: restartErrorCode(error),
                // BugHub d23c7c27: 12-06 06:25 JST both codes were null; the error's type and known-cause tokens say what kind of failure it was (no text).
                failure: diagnosticFailureDetails(error),
                ...(error?.resumeFailure ? { resume_failure: error.resumeFailure } : {}),
                ...(Array.isArray(error?.metaKeys) ? { meta_keys: error.metaKeys } : {}),
                ...(continuation ? { continuation } : {}),
              }),
            })).catch(() => {}) } catch {} }
            track(reconnect).catch(async error => {
              // Owner 2026-11-08: a seat whose resume was refused (not started) comes back fresh and continues
              // from its docs/memory via one ordinary delivery (restart-resume.md). Uncertain failures get no fresh launch.
              if (!['AGENT_RESUME_UNAVAILABLE', 'RESUME_CAPABILITY_UNAVAILABLE'].includes(error?.code) || !requestRestartSummary) return report(error)
              try { await requestRestartSummary({ botId: bot.id, from: reference.observedAt, to: new Date().toISOString(), resumed: false }) }
              catch { report(error, 'failed') }
            })
          }
        }
        initialized = true; go('INITIALIZED'); transport.workState.schedule(); startProducers()
        recoverDeferred()
        // Account moves and recovery send messages through the parent, so they start once this engine accepts work.
        void transport.reviewAccounts()
        // configuration-lock.md (a339): seats running before this engine started get their Aiterm lock again.
        track(transport.relockSeats([...ports.bots.values()]))
        return { stateCompatibility: COMPATIBILITY }
      })()
      try { return await initialization }
      catch (error) { go('FAILED'); throw error }
      finally { initialization = null }
    }
    if (action === 'resume') {
      if (!draining && initialized && life.value === 'running') return { resumed: true }
      if (draining || !initialized || !['quiescing', 'quiesced'].includes(life.value)) throw failure('EXECUTION_BUSY')
      go('RESUME'); transport.workState.schedule(); startProducers()
      recoverDeferred()
      return { resumed: true }
    }
    if (action === 'quiesce') return quiesce(options.timeoutMs, { handover: options.handover === true })
    if (action === 'exit') return retire()
    throw failure('EXECUTION_REQUEST_INVALID')
  }
  return Object.freeze({ validateRequest, dispatch: request => invoke(request, 'dispatch'),
    project: request => invoke(request, 'project'), control, exportState, disconnect: retire })
}
