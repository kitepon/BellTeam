import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { goalFailureCause } from './execution-failure-report.mjs'
import { createDirectReceiptAssembly, directFailureReport } from './direct-receipt-assembly.mjs'
import { createModuleChildExitReporter } from './module-child-exit-reporter.mjs'
import { lstat, mkdir } from 'node:fs/promises'
import { createSeatProcessRunner, createUserPlaceRunner } from './seat-process.mjs'
import { seatCommandSpec } from './seat-command.mjs'
import { createUserToolRelay } from './remote-user-tools.mjs'
import { aitermCallerReplaceSupported } from './aiterm-hooks.mjs'
import { createTeamBackgroundSummary } from './background-summary-assembly.mjs'
import { createModuleExchangeMutex } from './module-exchange-mutex.mjs'
import { createConversationUsage } from './usage/conversation-effects.mjs'
import { loadExecutionFactory } from './execution-loader.mjs'
import { createExecutionAdoptionStore } from './execution-adoption.mjs'
import { prepareExecutionRelease } from './web-gateway-release.mjs'
import { sendSessionStop } from './session-interruption.mjs'
import { createMembersAssembly } from './members-assembly.mjs'
import { MembersAdmission } from './members-admission.mjs'
import { createMembersOwnerAuthorization } from './members-owner-authorization.mjs'
import { basename, dirname, join } from 'node:path'
import { createConversationServices, createConversationRouting } from './conversation-services.mjs'
import { CharacterSheets } from './character-sheets.mjs'
import { BotAdministration } from './bot-administration.mjs'
import { RoomRowFanIn } from './room-row-fan-in.mjs'
import { CapacityContinuation } from './capacity-continuation.mjs'
import { createSecretUse } from './secret-use.mjs'
import { BotGoals } from './bot-goals.mjs'
import { watchGoals } from './goal-notice.mjs'
import { createObserverDue, OBSERVER_TICK_MS } from './observer-timer.mjs'
import { AitermClient } from './aiterm-client.mjs'
import { AitermGenerationClient } from './aiterm-generation-client.mjs'
import { ConfigurationIntents } from './configuration-intents.mjs'
import { acquireConfigurationStateAnchor } from './configuration-state-anchor.mjs'
import { ConfigurationRequests } from './configuration-requests.mjs'
import { createManagedTransport } from './aiterm-transport.mjs'
import { openCodePort } from './opencode-fuel.mjs'
import { opencodePluginFiles } from './harness-entries.mjs'
import { codemodeLaunch } from './codemode.mjs'
import { runtimeHome } from './runtime-home.mjs'
import { runWaitProcess } from './aiterm-wait-process.mjs'
import { completedThroughlineTurns, latestThroughlineHandoffContext, throughlineActivity } from './throughline-context.mjs'
import { AiControl, stopRegisteredWork } from './ai-control.mjs'
import { prepareModuleRelease } from './module-release.mjs'
import { createDiagnosticsFacade } from './diagnostics-facade.mjs'
import { createWorkGraphFacade, createWorkGraphEffects } from './work-graph-facade.mjs'
import { createDiagramViewFacade, createDiagramViewEffects } from './diagram-view-facade.mjs'
import { readSeatFallback } from './http-accounts-api.mjs'
import { createActiveCounts, createCloneWorkspacePort, createSeatClonesEffects, createSeatClonesFacade } from './seat-clones-parent.mjs'
import { createLatticeFacade, createLatticeEffects, lateAnswerText } from './lattice-facade.mjs'
import { createLatticeReminders } from './lattice/reminders.mjs'
import { recordBugLock } from './lattice/bug-lock.mjs'
import { createLatticeDecisions } from './lattice-decisions.mjs'
import { createApprovalBoxClientPort } from './approval-box-client.mjs'
import { createSeatEntryPublisher } from './approval-box-entries.mjs'
import { createSeatApprovals } from './seat-approvals.mjs'
import { createApprovalBoxExtensionEffects } from './approval-box-parent-effects.mjs'
import { createApprovalsFacade } from './approval-box-parent-facade.mjs'
import { createAuthMediationEffects } from './auth-mediation-effects.mjs'
import { createAuthMediationRepoRead, createAuthMediationFacade, createAuthMediationBrowserLogin, createAuthMediationSeatBrowserLogin, createAuthMediationRetention } from './auth-mediation-facade.mjs'
import { createProviderIngress } from './auth-mediation-provider-ingress.mjs'
import { createAuthMediationRelay } from './auth-mediation-relay.mjs'
import { createAuthMediationCallerSockets } from './auth-mediation-caller-sockets.mjs'
import { createRunningExclusions } from './running-exclusions.mjs'
import { createSeatCredentials } from './seat-credentials.mjs'
import { createTerminalKeyHolder } from './terminal-key-holder.mjs'
import { readGoogleLoginItem, readTerminalKeyConfig } from './install-config.mjs'
import { createCredentialRefresh } from './secret-credential-refresh.mjs'
import { REMOTE_SEAT_MCP_PATH, seatCredentialMatches } from './seat-mcp.mjs'
import { TERMINALS_UNAVAILABLE } from './http-terminals-api.mjs'
import { createTerminalKeys } from './terminals-mcp.mjs'
import { createMessageViews } from './http-messages.mjs'
import { Diagnostics, moduleRestartLimitProblems } from './diagnostics.mjs'
import { BellTeamMemory } from './memory-service.mjs'
import { BotScheduler, runShellCommand } from './scheduler.mjs'
import { ProcessWaitHost } from './members/process-waits.mjs'
import { SecretRequests, secretCompletionMessage } from './secret-requests.mjs'
import { OwnerQuestions, ownerAnswerMessage } from './owner-questions.mjs'
import { MachineStream } from './machine-stream.mjs'
import { IdleSessions } from './idle-sessions.mjs'
import { releaseHeldOnSave } from './limit-wait-release.mjs'
import { memoryPressure } from './memory-pressure.mjs'
import { createNotifications } from './usage/notifications.mjs'
import { createNotificationsProcess } from './notifications-process.mjs'
import { createUpdateClients } from './container-update-client.mjs'
import { createContainerMemoryControl } from './container-memory-control.mjs'
import { createHostUpdateAdapter } from './update-host-adapter.mjs'
import { createModuleUpdateCatalog } from './update-module-catalog.mjs'
import { createModuleUpdateExecutor } from './update-module-executor.mjs'
import { createModuleUpdateAdapters } from './update-module-adapters.mjs'
import { createUpdateCenter } from './update-center.mjs'
import { createBrowserRuntimeUpdate } from './browser-runtime-update.mjs'
import { createOwnerRoomPost } from './owner-room-post.mjs'
import { createRuntimeMonitor, readSidecarPin } from './browser/runtime-monitor.mjs'
import { createUpdateJobReader } from './update-job-reader.mjs'
import { captureRuntime } from './runtime-selection.mjs'
import { Subscriptions } from './subscriptions.mjs'
import { Onboarding } from './onboarding.mjs'
import { HarnessAuth } from './harness-auth.mjs'
import { attachOlrwOwnerQuestion } from './olrw-management-caller.mjs'
import { createRemoteSeatListener, remoteSeatPort } from './remote-seat-port.mjs'
import { createWorkspaceService } from './workspace/http-api.mjs'
import { createBrowserService } from './browser/engine.mjs'
import { createGeminiTab } from './browser/gemini-tab.mjs'
import { cookieInboxDir, createCookieExport } from './browser/cookie-export.mjs'
import { createGeminiWebSeat, MODELS_TAB } from './gemini-web/assemble.mjs'
import { geminiLaunchText, geminiSummary, geminiWebPort, geminiWebImageTrayPort, geminiWebReady, geminiResetBeforeRestart } from './gemini-web-mount.mjs'
import { createSeatImageTray } from './seat-image-tray.mjs'
import { MEMBER_HARNESSES } from './members/harnesses.mjs'
import { developerAccessAllowed } from './distribution-profile.mjs'
import { createChromeOpsMcpClientFactory } from './browser/drivers.mjs'
import { prepareOlrwManagement } from './olrw-management-loader.mjs'
import { createHomeFront } from './home-login-front.mjs'
import { readMemberSummary } from './members-facade.mjs'

// Saving a report is observation; a store refusal must not fail the child's call, its quiesce or a module exchange.
export const conversationDiagnosticPort = diagnostics => report => Promise.resolve()
  .then(() => diagnostics.record({ code: report.code, module: 'conversation',
    ...(['MESSAGE_LOG_INVALID', 'CONVERSATION_OBSERVATION_FAILED'].includes(report.code) ? { diagnostic_log: JSON.stringify(report) } : {}) }))
  .catch(error => {
    const candidate = error?.code ?? error?.message
    const reason = /^[A-Z][A-Z0-9_]{0,99}$/u.test(candidate ?? '') ? candidate : 'DIAGNOSTICS_OPERATION_FAILED'
    process.stderr.write(`${JSON.stringify({ code: 'CONVERSATION_DIAGNOSTIC_UNRECORDED', reportCode: report.code, reason })}\n`)
  })

// Construct the application graph without starting HTTP listeners or background loops.
const REMOTE_TERMINAL_STATUS_UNAVAILABLE = () => Object.assign(new Error('Remote terminal status unavailable'), { code: 'REMOTE_TERMINAL_STATUS_UNAVAILABLE' })

// Exit 0 = aiterm.remote-binding-status.v1, exit 2 = aiterm.remote-binding-error.v1; both are returned as-is.
export async function remoteTerminalStatus(project, ref, run = createSeatProcessRunner(project)) {
  let result
  try { result = await run('/usr/bin/env', ['aiterm-remote-terminal', 'status', '--ref', ref], { acceptNonzero: true, maxBuffer: 65536 }) } catch { throw REMOTE_TERMINAL_STATUS_UNAVAILABLE() }
  if (result.signal || (result.code !== 0 && result.code !== 2)) throw REMOTE_TERMINAL_STATUS_UNAVAILABLE()
  let value
  try { value = JSON.parse(result.stdout) } catch { throw REMOTE_TERMINAL_STATUS_UNAVAILABLE() }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw REMOTE_TERMINAL_STATUS_UNAVAILABLE()
  return value
}

const TERMINAL_KEY_LOAD_FAILED = (code = 'TERMINAL_KEY_LOAD_UNAVAILABLE', status = 503) => Object.assign(new Error(code), { code, status })
const uuidText = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(value)

// RS13: hand a secret-backed SSH key to the terminal's private ssh-agent. Only this parent resolves the value; it crosses
// once, on the bin's stdin (never argv, env, file, PTY or log). Exit 0 = accepted receipt, exit 2 = binding error DTO.
export async function loadTerminalKey({ credentials, terminalId, memberId = null, ref, handle, revision, run, reader = null }) {
  if (typeof terminalId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/u.test(terminalId) || !uuidText(ref) || !uuidText(handle)
    || !Number.isSafeInteger(revision) || revision < 1 || (memberId !== null && typeof memberId !== 'string'))
    throw TERMINAL_KEY_LOAD_FAILED('TERMINAL_KEY_LOAD_INVALID', 400)
  // The 認証仲介 module's ssh agent serves the key: nothing is loaded into Aiterm and the parent never holds it. The receipt only says the agent holds this terminal's key.
  if (reader?.owns(terminalId)) {
    if ((await reader.available(terminalId)).available !== true) throw TERMINAL_KEY_LOAD_FAILED('CREDENTIAL_UNAVAILABLE')
    return { schema: 'aiterm.credential-load.v1', accepted: true, ref, handle, revision, source: 'module-agent' }
  }
  if (typeof credentials?.withResolved !== 'function') throw TERMINAL_KEY_LOAD_FAILED('CREDENTIAL_UNAVAILABLE')
  return credentials.withResolved(handle, { terminalId, memberId, purpose: 'terminal.ssh', expectedRevision: revision }, async value => {
    if (typeof value !== 'string' || !value || Buffer.byteLength(value, 'utf8') > 65536) throw TERMINAL_KEY_LOAD_FAILED('TERMINAL_KEY_INVALID', 400)
    let result
    try {
      result = await run('/usr/bin/env', ['aiterm-remote-terminal', 'credential-load', '--ref', ref, '--terminal-id', terminalId,
        '--handle', handle, '--revision', String(revision), '--purpose', 'ssh-key'], { input: Buffer.from(value, 'utf8'), acceptNonzero: true, maxBuffer: 65536 })
    } catch { throw TERMINAL_KEY_LOAD_FAILED() }
    let dto
    try { dto = JSON.parse(result.stdout) } catch { throw TERMINAL_KEY_LOAD_FAILED() }
    if (!result.signal && result.code === 0 && dto?.schema === 'aiterm.credential-load.v1') return dto
    if (!result.signal && result.code === 2 && dto?.schema === 'aiterm.remote-binding-error.v1')
      throw Object.assign(TERMINAL_KEY_LOAD_FAILED(typeof dto.code === 'string' ? dto.code : 'TERMINAL_KEY_LOAD_REFUSED', 409), { binding: dto })
    throw TERMINAL_KEY_LOAD_FAILED()
  })
}

// Protects the wrong target: an engine without remote seats would start a terminal-bound member in the server folder.
// Exit: selecting an engine that declares EXECUTION_REMOTE_SEATS (no wrap), or the member losing its terminalId.
// fork-inquiry.md "Owed notice" trigger: at most one root fork.sweep in flight, released on its root result
// (its completion lasts as long as the relayed delivery). An older child refuses the method (not_accepted): silent.
export function createForkSweepTick(sweep, report = code => process.stderr.write(`${JSON.stringify({ code: 'FORK_SWEEP_FAILED', reason: code })}\n`)) {
  let work = null, last = null
  return Object.assign(() => {
    work ??= new Promise(resolve => resolve(sweep())).then(() => { last = null }, error => {
      if (error?.outcome === 'not_accepted') return
      const code = /^[A-Z][A-Z0-9_]{0,99}$/u.test(error?.code ?? '') ? error.code : 'FORK_SWEEP_FAILED'
      if (code !== last) { last = code; report(code) }
    }).finally(() => { work = null })
    return work
  }, { inFlight: () => work })
}

export function refuseRemoteSeatLaunch({ native, bots, botsRoot, versionId = null, record = () => {} }) {
  const guard = call => (name, args, ...rest) => {
    const cwd = args?.cwd
    const bot = name === 'agent_launch' && typeof cwd === 'string' && dirname(cwd) === botsRoot ? bots.get(basename(cwd)) : null
    if (typeof bot?.terminalId !== 'string' || bot.terminalId === '') return call(name, args, ...rest)
    void Promise.resolve().then(() => record({ code: 'REMOTE_SEAT_ENGINE_UNSUPPORTED', module: 'execution',
      diagnostic_log: `bot ${bot.id} execution ${versionId ?? 'unknown'}` })).catch(() => {})
    return Promise.reject(Object.assign(new Error('AI実行制御が古く、この席を端末で起こせません'),
      { code: 'REMOTE_SEAT_ENGINE_UNSUPPORTED', effect: 'not_started', status: 503 }))
  }
  const wrapped = Object.create(native)
  wrapped.call = guard((...args) => native.call(...args))
  // The old engine's operation lease launches through native.pin() (aiterm-generation-pin.md). The pin is frozen with
  // live getters and its own release; define call over it instead of copying.
  if (typeof native.pin === 'function') wrapped.pin = (...args) => {
    const pinned = native.pin(...args)
    return Object.create(pinned, { call: { value: guard((...callArgs) => pinned.call(...callArgs)) } })
  }
  return wrapped
}

export function createExecutionSeatStreamPort(factory, receiver) {
  if (factory.supportsSeatStream !== true) return {}
  return { seatStream: {
    cursor: botId => receiver.cursor(botId),
    ingest: envelope => receiver.ingest(envelope),
    ...(factory.supportsSeatStreamDisplay === true ? { displayFromStream: true } : {}),
    ...(factory.supportsSeatStreamHarnessIdentity === true && receiver.constructor.supportsHarnessIdentity === true
      ? { harnessIdentity: true } : {}),
  } }
}

export function createBoundStreamSender({ getExecution, support, bots }) {
  const activeTransport = () => {
    const execution = getExecution()
    const current = execution?.controller.snapshot()
    if (current?.available && support.get(current.currentVersionId) === true
      && typeof execution.transport?.streamSendBound === 'function') return execution.transport
  }
  const unavailable = () => Object.assign(new Error('STREAM_LAUNCH_FENCE_UNAVAILABLE'),
    { code: 'STREAM_LAUNCH_FENCE_UNAVAILABLE', status: 503, effect: 'not_started' })
  const send = async (botId, input) => {
    const bot = bots.get(botId)
    const transport = activeTransport()
    if (!transport) throw unavailable()
    try { return await transport.streamSendBound(bot, input) }
    catch (error) {
      if (error?.code === 'EXECUTION_REQUEST_INVALID') throw unavailable()
      throw error
    }
  }
  return () => activeTransport() ? send : undefined
}

export function createApplicationTerminalKeyHolder({ configuration, bots, report, seatRunner = createSeatProcessRunner, keyConfig = readTerminalKeyConfig() }) {
  const { operator, keys } = keyConfig
  // The caller Bot is looked up at each run, so one created after boot is picked up by the holder's own restart.
  const runAs = (botId, keyMap, path) => createTerminalKeyHolder({
    keys: keyMap, path, report,
    run: (...args) => {
      const project = bots.get(botId)?.project
      if (!project) throw Object.assign(new Error('TERMINAL_KEY_HOLDER_CALLER_UNAVAILABLE'), { code: 'TERMINAL_KEY_HOLDER_CALLER_UNAVAILABLE' })
      return seatRunner(project, { environment: 'base' })(...args)
    },
  })
  if (configuration === undefined) return operator ? runAs(operator, keys) : null
  let selection
  try { selection = JSON.parse(configuration) } catch { /* Report the same safe code for malformed settings. */ }
  const { callerBotId, terminalId, keyName } = selection ?? {}
  if (!selection || Object.keys(selection).sort().join(',') !== 'callerBotId,keyName,terminalId'
    || typeof callerBotId !== 'string' || !/^bot-[0-9a-f]{8}$/u.test(callerBotId) || callerBotId === operator
    || typeof terminalId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/u.test(terminalId) || Object.hasOwn(keys, terminalId)
    || typeof keyName !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/u.test(keyName) || Object.values(keys).includes(keyName)) {
    report({ code: 'TERMINAL_KEY_HOLDER_CONFIG_INVALID', reason: 'invalid isolated holder selection' })
    return null
  }
  return runAs(callerBotId, { [terminalId]: keyName }, '/tmp/bellteam-terminals/agent/isolated.sock')
}

// The Owner's Approval Box answer reaches usage as the Owner actor; usage requires botId: null for it (validateUsageActor), else every submit is refused after the secret was taken.
export function approvalBoxSecrets(usageAssembly, usage) {
  return usageAssembly && usage?.secretRequests?.watchLifecycle ? { requests: usage.secretRequests, capture: operation => usageAssembly.capture(operation, { kind: 'owner', botId: null }) } : null
}
// A Body swap never runs install.sh's state transfer, so an updated install keeps shared/tools 0711 and the Body user cannot list it.
export async function makeSharedToolsListable(root, run) {
  const shared = join(root, 'shared'), tools = join(shared, 'tools')
  try {
    // chmod follows symlinks, so both levels must be real directories.
    for (const path of [shared, tools]) if (!(await lstat(path)).isDirectory()) throw new Error(`not a directory: ${path}`)
    await run('/usr/bin/chmod', ['0755', '--', tools])
  } catch (error) { console.warn('shared/tools mode repair failed; listing its root stays refused until the next start:', error.message) }
}
export async function createApplicationServices({ root, moduleChildExitReporter = createModuleChildExitReporter(), exchangeMutex = createModuleExchangeMutex(), aiterm, bots, ownerProfile, settings, userRules, environment = process.env, client, seatRuntime = null, seatRunner = createSeatProcessRunner, botEnvironments = null, olrwManagement = undefined, createNotificationsProcess: createProcess = createNotificationsProcess, gateway = () => null, models = null, notify = null, hasViewer = () => true, createMembersProcess: membersFactory, createDiagnosticsProcess: diagnosticsFactory, createWorkGraphProcess: workGraphFactory, prepareWorkGraphRelease: prepareWorkGraph = (versionId, options) => prepareModuleRelease('work-graph', versionId, options), createDiagramViewProcess: diagramViewFactory, prepareDiagramViewRelease: prepareDiagramView = (versionId, options) => prepareModuleRelease('diagram-view', versionId, options), createLatticeProcess: latticeFactory, createApprovalBoxExtensionProcess: approvalsFactory, createAuthMediationProcess: authMediationFactory, createSeatClonesProcess: seatClonesFactory, prepareSeatClonesRelease: prepareSeatClones = (versionId, options) => prepareModuleRelease('seat-clones', versionId, options), prepareAuthMediationRelease: prepareAuthMediation = (versionId, options) => prepareModuleRelease('auth-mediation', versionId, options), prepareLatticeRelease: prepareLattice = (versionId, options) => prepareModuleRelease('lattice', versionId, options), prepareApprovalBoxExtensionRelease: prepareApprovals = (versionId, options) => prepareModuleRelease('approval-box-extension', versionId, options), hostUpdateClient: hostClient, prepareDiagnosticsRelease: prepareDiagnostics = (versionId, options) => prepareModuleRelease('diagnostics', versionId, options), builtinSourceCommit = null, usageAssembly = null, attachUsageServices = () => {}, prepareUsageRelease: prepareUsage = (versionId, options) => prepareModuleRelease('usage', versionId, options), createConversationAssembly: conversationFactory, createExecutionAssembly: executionFactory, loadExecutionFactory: loadExecution = loadExecutionFactory, createExecutionAdoptionStore: adoptionFactory = createExecutionAdoptionStore, prepareExecutionRelease: prepareExecution = prepareExecutionRelease, createTerminalsCore = null, terminalKeyReader = null }) {
  let authMediationBrowserLogin = null, authMediationSeatBrowserLogin = null, authMediationRetention = null, authMediationRepoRead = null, providerIngress = null, terminals = null, credentialRefresh = null, members = null, diagnosticsModule = null, workGraphModule = null, workGraph = null, diagramViewModule = null, diagramView = null, latticeModule = null, lattice = null, approvalsModule = null, approvals = null, authMediationModule = null, authMediation = null, authMediationRelay = null, authMediationCallerSockets = null, terminalKeyLoader = null, conversationAssembly = null, execution = null, executionClient, memory, rooms, assets, updateCenter, backgroundSummary, directMessages = null
  let scheduleTurns = null, browser = null, cookieExport = null // declared here: the catch below closes it, and a const inside the try is out of its scope
  // a164: the members assembly reads the scheduler lazily; it is built after the members child starts.
  let scheduler = null, processWaits = null // processWaits: the members process-wait host (L30), built beside the scheduler
  const membersAdmission = new MembersAdmission()
  // seat-clones SC7: null facade = module absent. Neighbors hold these ports from the start; the child is built further down.
  let seatClones = null, seatClonesModule = null, reportCloneError = () => {}
  let goalWatch = null
  // The selected execution engine that can run clones (its generation), or null. An older release rejects the clone methods.
  const cloneEngine = () => {
    if (!execution) return 'builtin'
    const current = execution.controller.snapshot()
    return current.available && executionCloneSupport.get(current.currentVersionId) === true ? current.generation : null
  }
  const cloneRoute = seatClonesFactory ? { resolveTarget: async (botId, cloneId) => seatClones.resolveTarget(botId, cloneId),
    listActive: async botId => seatClones.listActive(botId) } : null
  const cloneLifecycle = seatClonesFactory ? { stopBot: async (botId, options) => seatClones.stopBot(botId, options),
    abortBotRemoval: async botId => seatClones.abortBotRemoval(botId), removeBot: async botId => seatClones.removeBot(botId) } : null
  const executionHandoffSupport = new Map()
  const executionBoundStreamSupport = new Map()
  const executionCloneSupport = new Map()
  const executionRemoteCloneSupport = new Map()
  // Terminal members get clones only from an engine that declares it; asked again at every probe.
  const supportsRemoteClones = () => {
    const current = execution?.controller.snapshot()
    return Boolean(current?.available && executionRemoteCloneSupport.get(current.currentVersionId) === true)
  }
  const modelHandoffGeneration = () => {
    const current = execution?.controller.snapshot()
    return current?.available && executionHandoffSupport.get(current.currentVersionId) === true ? current.generation : null
  }
  try {
  const trustedAnchor = acquireConfigurationStateAnchor(root)
  const membersAuthorization = createMembersOwnerAuthorization()
  const usage = usageAssembly?.facade
  // memory-budget.md: the live settings projection, read synchronously; unavailable (no usage, older module, state error) = null = today's defaults.
  const readMemoryBudget = () => { try { return usage?.settings?.memoryBudgetSync?.()?.settings ?? null } catch { return null } }
  const positive = (value, factor) => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value * factor : null
  const usageServices = { bots, settings, models, notify }
  attachUsageServices(usageServices)
  const subscriptions = usage?.subscriptions ?? new Subscriptions({
    path: join(root, seatRuntime ? 'state/subscription.json' : 'shared/subscription.json'),
    environment: environment.BELLTEAM_SUBSCRIPTION_ENVIRONMENT ?? 'Production',
    accessMode: environment.BELLTEAM_SUBSCRIPTION_ACCESS_MODE ?? 'subscription',
  })
  if (usageAssembly) await usageAssembly.initializeSubscriptions()
  else await subscriptions.initialize()
  const investigationsFile = environment.BELLTEAM_DIAGNOSTIC_INVESTIGATIONS ?? null
  if (diagnosticsFactory) diagnosticsModule = diagnosticsFactory({ root, investigationsFile, prepareRelease: prepareDiagnostics, onModuleChildExit: moduleChildExitReporter.observe, onModuleRestartLimit: moduleChildExitReporter.observeRestartLimit, onState: state => { moduleChildExitReporter.ready(Boolean(state.available)); updateCenter?.notify() } })
  const diagnostics = diagnosticsModule ? createDiagnosticsFacade(diagnosticsModule)
    : new Diagnostics(join(root, 'logs/diagnostics.json'), { investigationsFile })
  await diagnostics.initialize()
  moduleChildExitReporter.attach({ record: report => diagnostics.record(report), recordModuleRestartLimit: async dto => {
    const row = await diagnostics.recordModuleRestartLimit(dto)
    updateCenter?.notify()
    return row
  } }, !diagnosticsModule || Boolean(diagnosticsModule.snapshot().available))
  if (seatRuntime || membersFactory) {
    members = createMembersAssembly({ root, seatRuntime, aiterm, settings, models, membersAdmission, exchangeMutex,
      membersAuthorization, diagnostics, onModuleChildExit: moduleChildExitReporter.observe, onModuleRestartLimit: moduleChildExitReporter.observeRestartLimit, dependencies: () => ({ memory, rooms, assets, conversationAssembly, scheduleTurns, terminals, scheduler }), onState: () => updateCenter?.notify(),
      ...(membersFactory ? { createProcess: membersFactory } : {}),
    })
    await members.controller.start()
    bots = members.bots; ownerProfile = members.ownerProfile; userRules = members.userRules
  }
  const notifications = createNotifications({ root, bots, diagnostics, onModuleChildExit: moduleChildExitReporter.observe, onModuleRestartLimit: moduleChildExitReporter.observeRestartLimit,
    configuration: () => ({ apns: settings.configuration('notifications') }), createProcess,
    onState: state => {
      // Usage applies errors through its captured settings.changed epoch, never a later snapshot.
      if (!usageAssembly) for (const [provider, feature] of [['apns', 'notifications']]) {
        if (state.applyError?.[provider]) settings.setError(feature, { code: state.applyError[provider] })
      }
      updateCenter?.notify()
    },
  })
  await notifications.initialize()
  memory = seatRuntime ? seatRuntime.memory(bots) : new BellTeamMemory({ registry: bots, root })
  await memory.initialize()
  const aiControl = new AiControl({
    path: join(root, seatRuntime ? 'state/ai-control.json' : 'shared/ai-control.json'),
    stopAll: async () => {
      // Both barriers are set before the first await; execution stops clone sessions itself, the child only records it.
      const [result, clones] = await Promise.all([stopRegisteredWork({ bots, transport, scheduler }),
        seatClones?.stopAll().catch(error => { reportCloneError(error); return null })])
      return clones?.commandsConfirmed === false ? { ...result, commandsConfirmed: false } : result
    },
    beforeResume: async at => {
      // lattice README "AI stop" S3: before the first drain; a failed settle never keeps AI stopped.
      await directMessages?.receipts.settleRepeatable().catch(error => console.error(`chart prompt settle failed: ${error?.code ?? error?.message}`))
      return scheduler.prepareResume(new Date(at))
    },
  })
  await aiControl.initialize()
  const summaryProject = join(root, 'shared/tools/bellteam-background-agent')
  if (seatRuntime) {
    const run = seatRunner(root, { environment: 'base' })
    await run('/usr/bin/mkdir', ['-p', '-m', '700', '--', summaryProject])
    await makeSharedToolsListable(root, run)
  } else await mkdir(summaryProject, { recursive: true, mode: 0o700 })
  // a451 (cli-not-installed.md): usage's harnessCli window, read lazily; absent (older usage module) reads every CLI as installed.
  const harnessCli = () => usageAssembly?.harnessCli ?? null
  backgroundSummary = createTeamBackgroundSummary({ project: summaryProject, settings, models, harnessCli,
    openCode: openCodePort({ settings: () => settings }),
    userLanguage: async () => (await ownerProfile.get()).language,
    claudeSlot: async model => {
      try { return await execution?.accounts?.effectiveSlot('claude', model) } catch (error) {
        if (error.code !== 'EXECUTION_REQUEST_INVALID') throw error // an older engine has no such port: the 1st, as before
        return '1st'
      }
    },
    conversation: () => conversationAssembly, enabled: () => !aiControl.paused,
    // a room row's subtitle is its members' newest summary (http-room-api roomSummary), so rooms refresh with the member list.
    // No `type`: the apps read the two lists, not everything (change-notices.md).
    notify: botId => notify?.({ all: false, topics: ['bots', 'rooms'], botIds: botId ? [botId] : [], roomIds: [] }) })
  // Stable native port: one generation until the updater publishes an activated candidate.
  const initialClient = client ?? new AitermClient({ ...aiterm, ...(seatRuntime ? { seatProject: root } : {}), environmentReady: botEnvironments?.ready })
  executionClient = new AitermGenerationClient({ client: initialClient, runtimeCapture: null })
  const seatPorts = seatRuntime ? {
    writeTemporaryImage: (path, bytes) => seatRuntime.writeTemporaryImage(path, bytes),
    removeTemporaryImage: path => seatRuntime.removeTemporaryImage(path),
    handoffContext: project => latestThroughlineHandoffContext(project, { root, seatCommands: true }),
    seatActivity: project => throughlineActivity(project, { root, seatCommands: true }),
    waitProcess: (process, signal) => runWaitProcess(process, signal, { seatProject: root }),
  } : {}
  const requireMember = async (bot, context) => {
    if (typeof bots.readMember === 'function') { await readMemberSummary(bots, bot.id, context); return }
    await bots.refresh(context)
    if (!bots.get(bot.id)) throw Object.assign(new Error('BOT_NOT_FOUND'), { code: 'BOT_NOT_FOUND', status: 404, effect: 'not_started' })
  }
  const storagePorts = {
    deliveryAnchor: (input, options) => conversationAssembly.run(options.actor,
      () => conversationAssembly.facade.store.deliveryAnchor(input, options)),
    prepareStartup: async (bot, shortTermMemory, context) => {
      const rules = await bots.prepareStartupContext(bot.id, shortTermMemory, context)
      await onboarding.prepareStartup(bot, usageAssembly ? usageAssembly.systemContext('onboarding.prepareStartup', context) : context)
      return rules
    },
    updateSession: (botId, session, context) => bots.updateSession(botId, session, context),
    updateFastMode: (botId, fastMode, context) => members ? bots.updateFastMode(botId, fastMode, context) : bots.update(botId, { fastMode }, context),
  }
  const goalError = async error => {
    const frames = String(error.stack ?? '').split('\n').slice(1).filter(line => /^\s*at\s/u.test(line)).slice(0, 12)
    await diagnostics.record({ code: 'GOAL_OPERATION_UNCONFIRMED', module: 'goals', diagnostic_log: `${error.constructor.name}\n${JSON.stringify(goalFailureCause(error))}\n${frames.join('\n')}` })
  }
  // room-v2 (rooms.md): the body writes machine rows and Owner cards into the unified log of the rooms the Bot is in.
  const roomRows = new RoomRowFanIn({ roomsRoot: join(root, 'rooms'), bots, notify: change => machineStream.events.emit('change', change),
    report: error => diagnostics.record({ code: 'CONVERSATION_ROOM_FANIN_FAILED', module: 'conversation', diagnostic_log: String(error?.code ?? error?.message ?? 'ROOM_ROW_FANIN_FAILED').slice(0, 200) }).catch(() => {}) })
  // conversation/machine-stream.md: ingest/cursor and the legacy and launch-bound answer ports.
  const machineStream = new MachineStream({
    root, bots, onRequest: item => notifications.question(item), onRows: (botId, rows) => roomRows.rows(botId, rows),
    showThinking: () => settings.configuration('thinkingDisplay').enabled,
    getStreamSendBound: createBoundStreamSender({ getExecution: () => execution, support: executionBoundStreamSupport, bots }),
    streamSend: (botId, input) => typeof transport.streamSend === 'function' ? transport.streamSend(bots.get(botId), input)
      : Promise.reject(Object.assign(new Error('EXECUTION_REQUEST_INVALID'), { code: 'EXECUTION_REQUEST_INVALID' })),
  })
  await machineStream.initialize()
  // Single canonical Body-parent ConversationRouting owner (C1): no API keys enter the conversation child.
  const conversationRouting = createConversationRouting({
    read: async () => {
      if (usageAssembly?.facade?.settings?.routingRuntimeConfig) {
        return usageAssembly.facade.settings.routingRuntimeConfig({ usageContext: usageAssembly.systemContext('settings.routingRuntimeConfig') })
      }
      const config = settings.configuration('routing')
      if (config && Object.hasOwn(config, 'providers')) return config
      const enabled = Boolean(config?.enabled)
      return { enabled, epoch: Number.isSafeInteger(config?.epoch) ? config.epoch : 0, apiKey: enabled && config?.apiKey ? config.apiKey : null }
    },
  })
  const conversationPorts = { bots, settings, seatRuntime, aiControl, seatStream: machineStream, conversationRouting, conversationUsage: createConversationUsage({ settings, notifications }) }
  if (conversationFactory) conversationAssembly = conversationFactory({ root, membersAdmission, exchangeMutex, onModuleChildExit: moduleChildExitReporter.observe, onModuleRestartLimit: moduleChildExitReporter.observeRestartLimit, getServices: () => conversationPorts,
    onDiagnostic: conversationDiagnosticPort(diagnostics), onState: state => { updateCenter?.notify(); if (state.phase === 'running' && state.available) directMessages?.requestDrain() } })
  // Remote seats (remote-seat-ingress.md): terminals core is an in-parent injectable; seat credentials are parent state.
  // The holder starts after the broker is assembled and uses its registered caller project.
  if (!terminalKeyReader) terminalKeyLoader = createApplicationTerminalKeyHolder({
    configuration: environment.BELLTEAM_TERMINAL_KEY_HOLDER, bots, keyConfig: readTerminalKeyConfig(root),
    report: ({ code, reason }) => void Promise.resolve(diagnostics.record({ code, module: 'terminals', diagnostic_log: JSON.stringify({ reason }) })).catch(() => process.stderr.write(`BellTeam terminal key holder: ${code}: ${reason}\n`)),
  })
  const keyReader = terminalKeyReader ?? terminalKeyLoader
  const seatCredentials = createSeatCredentials({ path: join(root, 'state/seat-credentials.json') })
  // remote-user-tools.md U1: names/kinds of the user-global MCP servers for a Bot's harness, read as the seat user.
  const listUserToolsFor = async botId => {
    const bot = bots.get(botId)
    if (!bot) throw Object.assign(new Error('BOT_NOT_FOUND'), { code: 'BOT_NOT_FOUND' })
    const { stdout } = await createSeatProcessRunner(bot.project)(process.execPath, [fileURLToPath(new URL('./user-tools.mjs', import.meta.url)), 'list', bot.harness])
    const value = JSON.parse(stdout)
    if (value?.schema !== 'bellteam.user-tools.v1' || !Array.isArray(value.tools)) throw Object.assign(new Error('USER_TOOL_LIST_FAILED'), { code: 'USER_TOOL_LIST_FAILED' })
    return value.tools.filter(tool => typeof tool?.name === 'string' && /^[A-Za-z0-9_-]{1,64}$/u.test(tool.name)).map(tool => ({ name: tool.name, kind: tool.kind, ...(tool.codemode === false ? { codemode: false } : {}) }))
  }
  // remote-user-tools.md U3: one host per (terminal seat, user tool), run as the seat user in the Bot's container folder.
  const userToolRelay = createUserToolRelay({ spawnHost: (binding, name) => {
    const bot = bots.get(binding.botId)
    if (!bot) throw Object.assign(new Error('BOT_NOT_FOUND'), { code: 'BOT_NOT_FOUND', status: 404 })
    const spec = seatCommandSpec(process.execPath, [fileURLToPath(new URL('./run-user-tool.mjs', import.meta.url)), bot.harness, name], { project: bot.project })
    return spawn(spec.command, spec.args, { env: spec.env, stdio: ['pipe', 'pipe', 'pipe'] })
  } })
  terminals = createTerminalsCore ? createTerminalsCore({ stateRoot: join(root, 'state'), botsRoot: join(root, 'bots'), credentials: usageAssembly?.credentials ?? null,
    keyReader, memberTerminal: async botId => { await bots.refresh?.(); const bot = bots.get(botId); return bot?.terminalId ? { terminalId: bot.terminalId, projectRoot: bot.projectRoot } : null },
    report: report => diagnostics.record(report) }) : null
  await members?.watchTerminalWorkspaces(terminals)
  // RS11: native SSH credential status comes from Elegg's one-shot UID 1000 bin; usage validates the DTO.
  if (terminals && usageAssembly?.credentials?.setNativeProvider) usageAssembly.credentials.setNativeProvider({ status: ref => remoteTerminalStatus(root, ref) })
  // RS12: bind an Aiterm-held key ref to a registered terminal; the target comes from the record, never the caller.
  const terminalKeys = terminals && usageAssembly?.credentials?.registerNative ? createTerminalKeys({ terminals, credentials: usageAssembly.credentials }) : null
  // Usage has no timer of its own; the parent drives refresh while a credential is unavailable (Mika C5).
  credentialRefresh = usageAssembly?.credentials?.refresh && usageAssembly.credentials.watch ? createCredentialRefresh({
    refresh: () => usageAssembly.credentials.refresh(), watch: listener => usageAssembly.credentials.watch(listener),
    ...(usageAssembly.credentials.watchRecovery ? { watchRecovery: listener => usageAssembly.credentials.watchRecovery(listener) } : {}),
    report: error => diagnostics.record({ code: 'SECRET_CREDENTIAL_REFRESH_FAILED', module: 'integration', diagnostic_log: String(error?.code ?? 'UNKNOWN') }) }) : null
  // a485: the login-billing home part's body side. Always built when usage exists (an Enforced marker must outlive any configuration);
  // answers 404 on /api/home until an operator is configured and the owner has bound the server.
  const homeFront = usageAssembly?.home ? createHomeFront({ enabled: Boolean(environment.BELLTEAM_HOME_OPERATOR), markerPath: join(root, 'state/login-enforced'),
    call: (name, params) => usageAssembly.home[name.slice('home.'.length)](params) }) : null
  if (credentialRefresh && terminals) terminals.watch(event => { if (event?.reachable === true) void credentialRefresh.refreshNow() })
  // The runtime owns the listener (it holds seat MCP); it binds its ensure here before any launch can run.
  const remoteSeatListener = createRemoteSeatListener()
  // SM10: the seat MCP is created after the services; the runtime binds its seen read here.
  let seatMcpSeen = () => null
  const bindSeatMcpSeen = read => { seatMcpSeen = read }
  // t1m: the seat MCP is built after the services; the gemini-web driver reads its per-seat tool-call count through this late-bound closure.
  let seatMcpCallCount = () => 0
  const bindSeatMcpCallCount = read => { seatMcpCallCount = read }
  const seatCredential = Object.freeze({
    async issue({ botId, sessionName, terminalId, kind = 'main' }) {
      if (!await seatCredentialMatches({ botId, sessionName, kind }, name => transport.forkSeat?.(name), name => seatClones?.resolveSession({ sessionName: name })))
        throw Object.assign(new Error('SEAT_CREDENTIAL_INVALID'), { code: 'SEAT_CREDENTIAL_INVALID', status: 400 })
      if (!terminals) throw TERMINALS_UNAVAILABLE()
      const terminal = await terminals.registry.get(terminalId)
      if (!terminal) throw Object.assign(new Error('TERMINAL_NOT_FOUND'), { code: 'TERMINAL_NOT_FOUND', status: 404 })
      // The container target; Aiterm rewrites this origin to the terminal's reverse-forward end (RS05). ingressUrl is not read.
      // RS05: the listener is retried here while it is down, so a seat is never launched toward a dead MCP.
      await remoteSeatListener.ensureFor(terminalId)
      const origin = `http://127.0.0.1:${remoteSeatPort(environment)}`
      return { url: `${origin}${REMOTE_SEAT_MCP_PATH}`, credentialRef: await seatCredentials.issue({ botId, sessionName, terminalId, kind }) }
    },
    activate: ({ sessionName, ref }) => { userToolRelay.closeSeat(sessionName); return seatCredentials.activate({ sessionName, ref }) },
    revoke: ({ sessionName, ref }) => { if (ref === undefined) userToolRelay.closeSeat(sessionName); return seatCredentials.revoke({ sessionName, ...(ref !== undefined ? { ref } : {}) }) },
    // RS03: only execution's seat launch call uses this, to put the value into the launcher's stdin privateEnv.
    reveal: credentialRef => seatCredentials.reveal(credentialRef),
    // RS13: execution calls this before launching on a secret-backed terminal (target.credential {handle, revision}).
    loadTerminalKey: ({ terminalId, memberId = null, ref, handle, revision }) => loadTerminalKey({ credentials: usageAssembly?.credentials ?? null,
      terminalId, memberId, ref, handle, revision, run: createSeatProcessRunner(root), reader: keyReader }),
  })
  const internalPort = Number(environment.BELLTEAM_INTERNAL_PORT ?? 4181)
  const localSeatMcp = Number.isInteger(internalPort) && internalPort > 0 && internalPort <= 65535
    ? { internalPort, callBridgeEnabled: () => settings.configuration('callBridge').enabled === true }
    : null
  // gw05b: one gemini-web seat for every execution generation, built on first mount. The browser service is created later in this function, so its two calls go through the variable.
  let geminiWebSeat = null, geminiWebMounted = false
  // IT-01: one tray for every seat; its sender is the scheduler message that show_image used (messenger is assigned below, read on the first call).
  const imageTray = createSeatImageTray({ spoolDir: join(root, 'state/image-tray'),
    deliver: input => conversationAssembly ? conversationAssembly.run({ kind: 'scheduler' }, () => messenger.sendmessage(input)) : messenger.sendmessage(input) })
  // One tab port for the Gemini seat and the cookie export: fork-slot accounting is shared.
  const geminiTab = createGeminiTab({ developerAccessAllowed, seatExists: botId => botId === MODELS_TAB || bots.has(botId), browser: { geminiProfileDriver: botId => browser.geminiProfileDriver(botId), releaseGeminiSlot: botId => browser.releaseGeminiSlot(botId), adoptOwnerSession: input => browser.adoptOwnerSession(input), ensureGoogleLogin: input => browser.ensureGoogleLogin(input) } })
  const geminiSeat = () => geminiWebSeat ??= createGeminiWebSeat({
    geminiTab,
    root,
    launchContext: botId => geminiLaunchText(bots)(botId),
    // The conversation store is built below; the closure reads it on the first new thread, long after that.
    summary: geminiSummary({ timeline: botId => conversationAssembly ? conversationAssembly.run({ kind: 'observer' }, () => (store.timelineView ?? store.timeline).call(store, botId)) : (store.timelineView ?? store.timeline).call(store, botId) }),
    projectRoot: botId => join(root, 'bots', botId), internalPort, callBridgeEnabled: settings.configuration('callBridge').enabled === true,
    callCount: botId => seatMcpCallCount(botId) })
  models.attachOpenCode?.(openCodePort({ settings: () => settings }))
  models.attachGeminiWeb?.(() => geminiSeat()) // the catalog lists Gemini Web's live picker; MEMBER_HARNESSES (the developer gate) still decides whether it is served
  if (executionFactory) {
    const selection = adoptionFactory({ root }), selected = await selection.read()
    const queueListeners = new Set()
    execution = executionFactory({ onModuleRestartLimit: moduleChildExitReporter.observeRestartLimit, backgroundSummary, requestRestartSummary: ({ botId, from, to, resumed = true }) => {
      if (![from, to].every(value => typeof value === 'string' && Number.isFinite(Date.parse(value))) || Date.parse(from) >= Date.parse(to))
        throw new Error('RESTART_SUMMARY_INTERVAL_INVALID')
      const [start, end] = [from, to].map(value => new Date(Date.parse(value) + 9 * 3600000).toISOString().slice(0, 19).replace('T', ' '))
      // resumed:false = the previous conversation could not be resumed; this delivery wakes the seat fresh (restart-resume.md).
      const send = () => messenger.sendmessage({ from: 'scheduler', target: botId, message: resumed === false
        ? `BellTeam was updated while you were working (last seen working ${start} JST, restarted ${end} JST), and your previous conversation could not be resumed. You have been started fresh. Continue the interrupted work from your docs/ and memory. Do not redo external actions that already completed.`
        : `BellTeam restarted and cut your turn. Continue that work from where it stopped. Do not report on the interruption, and do not repeat external actions that are already done.` })
      return conversationAssembly ? conversationAssembly.run({ kind: 'scheduler' }, send) : send()
    }, ports: {
      native: executionClient, membersAdmission, bots,
      ...(conversationAssembly ? { conversationAdmission: conversationAssembly.admission, moduleOperations: conversationAssembly.moduleOperations } : {}), rooms: { removeBot: (...args) => rooms.removeBot(...args) },
      configurationStorage: { root: join(root, 'state/configuration-intents'), trustedAnchor },
      access: { assertWorkAllowed: () => aiControl.assertEnabled(), admitWork: () => aiControl.admit(), requireMember },
      storage: storagePorts, seat: seatPorts,
      diagnostics: { record: report => diagnostics.record(report), goalError },
      observer: { appendInterimWords: (...args) => conversationAssembly ? conversationAssembly.run({ kind: 'observer' }, () => messenger.appendInterimWords(...args)) : messenger.appendInterimWords(...args),
        emitQueue: async change => { await Promise.all([...queueListeners].map(listener => listener(change))) },
        // host-factory.md observer port: seat-turn and idle-close reports (closes, EACCES) go to the body log.
        report: message => process.stderr.write(`${message}\n`) },
      continuation: { models, harnessAuth: { status: harness => harnessAuth.status(harness, usageAssembly?.systemContext('auth.status')) },
        // The engine sends as the scheduler; without its own scope a send ran in whatever request triggered the review and was
        // refused (CONVERSATION_SENDER_FORBIDDEN / CONTEXT_REQUIRED, 2026-11-25 every minute for every limit-ended member).
        messenger: { sendmessage: (...args) => conversationAssembly ? conversationAssembly.run({ kind: 'scheduler' }, () => messenger.sendmessage(...args)) : messenger.sendmessage(...args) } },
    }, loadFactory: async (...args) => {
      const factory = await loadExecution(...args)
      const clonePort = factory.supportsSeatClones === true && cloneLifecycle ? { seatClones: cloneLifecycle } : {}
      const supported = factory.supportsModelHandoff === true
      executionHandoffSupport.set(factory.versionId, supported)
      executionBoundStreamSupport.set(factory.versionId, factory.supportsSeatStreamFencedSend === true)
      executionCloneSupport.set(factory.versionId, factory.supportsSeatClones === true)
      executionRemoteCloneSupport.set(factory.versionId, factory.supportsRemoteClones === true)
      // Older engines reject unknown port keys; remote-seat ports go only to engines that declare them.
      const cli = usageAssembly?.harnessCli
      const harnessPort = factory.supportsHarnessCli === true && cli && typeof cli.installed === 'function' && typeof cli.watch === 'function'
        ? { harnessCli: { installed: () => cli.installed(), watch: listener => cli.watch(listener), ...(typeof cli.recheck === 'function' ? { recheck: harness => cli.recheck(harness) } : {}) } } : {}
      const streamPort = createExecutionSeatStreamPort(factory, machineStream)
      const geminiWebMount = geminiWebPort({ factory, harnesses: MEMBER_HARNESSES, seat: geminiSeat })
      geminiWebMounted = 'geminiWebSeat' in geminiWebMount
      const imageTrayMount = geminiWebImageTrayPort({ factory, harnesses: MEMBER_HARNESSES, tray: imageTray })
      // codeMode(bot, harness) -> the gateway entry runtime prepared, or null; only engines that declare it get the key.
      const localMcpPort = factory.supportsLocalSeatMcp === true && localSeatMcp ? { localSeatMcp: factory.supportsLocalSeatCodeMode === true
        ? { ...localSeatMcp, codeMode: (bot, harness) => codemodeLaunch(runtimeHome(environment), harness, environment) } : localSeatMcp } : {}
      const fallbackSettings = usage?.settings
      // memory-budget.md: execution reads this on every check; unavailable settings (older usage module, state error) read as null = today's defaults.
      const memoryBudget = factory.supportsMemoryBudget === true && typeof usage?.settings?.memoryBudgetSync === 'function' ? readMemoryBudget : null
      const rateLimitFallback = factory.supportsRateLimitFallback === true && typeof fallbackSettings?.rateLimitFallback === 'function'
        ? async () => {
          try {
            return await fallbackSettings.rateLimitFallback({ usageContext: usageAssembly.systemContext('settings.rateLimitFallback') })
          } catch (error) {
            if (error?.code === 'RATE_LIMIT_FALLBACK_UNAVAILABLE') return null
            throw error
          }
        } : null
      const remote = factory.supportsRemoteSeats === true && terminals
        ? { terminals: { connection: terminals.connection, ...(factory.supportsTerminalsRegistry === true ? { registry: { get: id => terminals.registry.get(id) } } : {}), watch: listener => {
          const off = [terminals.watch(listener), remoteSeatListener.watch(listener)]
          return () => { for (const stop of off) stop?.() }
        } }, ingress: { seatCredential,
          ...(factory.supportsSeatMcpSeen === true ? { seatMcp: { seen: name => seatMcpSeen(name) } } : {}),
          ...(factory.supportsRemoteUserTools === true ? { userTools: { list: listUserToolsFor, callerReplace: aitermCallerReplaceSupported() } } : {}) } } : {}
      return Object.freeze({ ...factory, createExecutionDispatcher: input => {
        input = { ...input, ports: { ...input.ports, ...remote, ...harnessPort, ...geminiWebMount, ...imageTrayMount, ...streamPort, ...localMcpPort, ...clonePort, ...(factory.supportsOpenCode === true ? { openCode: openCodePort({ settings: () => settings, ...(factory.supportsOpenCodeLanguage === true ? { userLanguage: async () => (await ownerProfile.get()).language } : {}), ...(factory.supportsOpenCodePlugin === true ? { pluginFiles: opencodePluginFiles } : {}) }) } : {}), ...(memoryBudget ? { memoryBudget } : {}) } }
        if (rateLimitFallback) input.ports.continuation = { ...input.ports.continuation, rateLimitFallback }
        if (factory.supportsRemoteSeats !== true) input.ports.native = refuseRemoteSeatLaunch({ native: input.ports.native, bots,
          botsRoot: join(root, 'bots'), versionId: factory.versionId, record: report => diagnostics.record(report) })
        if (supported) return factory.createExecutionDispatcher(input)
        const { deliveryAnchor, ...storage } = input.ports.storage
        return factory.createExecutionDispatcher({ ...input, ports: { ...input.ports, storage } })
      } })
    }, onAdopt: selection.save,
      currentVersionId: selected?.currentVersionId ?? null, previousVersionId: selected?.previousVersionId ?? null,
      requestStop: (sessions, options) => sendSessionStop(executionClient, sessions, options),
      watchQueue: listener => { queueListeners.add(listener); return () => queueListeners.delete(listener) },
      onState: state => { updateCenter?.notify(); if (state.phase === 'running' && state.available) directMessages?.requestDrain() } })
  }
  const transport = execution?.transport ?? createManagedTransport({ backgroundSummary, membersAdmission, client: executionClient, harnessCli: usageAssembly?.harnessCli ?? null,
    configurationRequests: new ConfigurationRequests({ client: executionClient, intents: new ConfigurationIntents(join(root, 'state/configuration-intents'),
      { trustedAnchor }) }),
    reportError: report => diagnostics.record(report), localSeatMcp, openCode: openCodePort({ settings: () => settings, userLanguage: async () => (await ownerProfile.get()).language }), ...seatPorts, ...storagePorts,
    assertWorkAllowed: () => aiControl.assertEnabled(), requireMember })
  scheduleTurns = transport
  if (!members) bots.currentTurn = botId => transport.currentTurn(botId)
  const idleSessions = execution ? null : new IdleSessions({ bots, transport, pressure: memoryPressure({ limitBytes: () => positive(readMemoryBudget()?.limitGb, 2 ** 30) }),
    soft: () => positive(readMemoryBudget()?.softPercent, 0.01), idleMs: () => positive(readMemoryBudget()?.idleMinutes, 60_000) })
  goalWatch = watchGoals({ goals: execution?.goals ?? new BotGoals({ transport, admitWork: () => aiControl.admit(), reportError: goalError }),
    transport, bots, notify: change => notify?.(change), reportError: goalError })
  const goals = goalWatch
  conversationPorts.transport = transport
  // profiles.md "Model pill display label": a changed label redraws only the Bots that show that harness.
  models.watchLabels?.(harness => {
    const botIds = [...bots.values()].filter(bot => bot.harness === harness || readSeatFallback(transport, bot.id)?.harness === harness).map(bot => bot.id)
    if (botIds.length) notify?.({ all: false, topics: ['bots'], botIds, roomIds: [] })
  })
  const conversation = conversationAssembly ? { ...conversationAssembly.facade, assets: conversationAssembly.assets }
    : createConversationServices({ root, bots, transport, notifications, aiControl, settings, seatRuntime, seatObservation: !execution, routing: conversationRouting,
      onLogCorruption: report => diagnostics.record({ code: report.code, module: 'conversation', diagnostic_log: JSON.stringify(report) }) })
  const { store } = conversation
  directMessages = createDirectReceiptAssembly({ root, bots, assets: conversationAssembly?.directAssets ?? conversation.assets,
    legacy: conversation.messenger, conversation: conversationAssembly, transport, aiControl, exchangeMutex, environmentReady: botEnvironments?.ready,
    routing: conversationRouting, seatClones: () => seatClones,
    // forward.md: a forward's original is read from the direct log or the room's saved messages (rooms is assigned below).
    forwardSource: async ({ kind, id, messageId }) => kind === 'bot' ? directMessages.receipts.store.forwardSource(id, messageId)
      : store.messagePage ? (await store.messagePage({ kind: 'room-source', id, query: { id: messageId }, cards: [] })).items[0]?.item ?? null : rooms.forwardSource(id, messageId),
    executionReady: () => !execution || execution.controller.snapshot().phase === 'running' && execution.controller.snapshot().available && !execution.hold?.held,
    machineRow: async (botId, rowId) => machineStream.rowSource(botId, rowId),
    // room-v2: a row the body saved (the Owner's direct message, statuses of turns it runs) goes to the Bot's rooms; a failed room write never fails the save.
    onMessage: record => { roomRows.records(record, saved => directMessages.receipts.store.rowsOf(saved)).catch(error => roomRows.report(error)); return notifications.direct(record) },
    onError: (error, context) => diagnostics.record(directFailureReport(error, context)),
    ...(cloneRoute ? { cloneRoute } : {}),
    onLogCorruption: conversationDiagnosticPort(diagnostics) })
  conversationPorts.directReceipts = directMessages.receipts
  const messenger = directMessages.messenger
  // 認証仲介 (runtime/auth-mediation-child.md): optional like work-graph; the sockets, the MCP tool and the admin route answer "not running" until the child serves. Starts without waiting, and above both conversation initialize paths so the caller sockets are back early (body-shutdown.md B).
  if (authMediationFactory) {
    providerIngress = createProviderIngress({ facade: () => authMediation })
    authMediationModule = authMediationFactory({ root, exchangeMutex, prepareRelease: prepareAuthMediation, beforeExchange: () => providerIngress.closeAll(),
      onEffect: createAuthMediationEffects({ bots, credentials: usageAssembly?.credentials ?? null, providerFrame: params => providerIngress.frame(params) }),
      onModuleChildExit: moduleChildExitReporter.observe, onModuleRestartLimit: moduleChildExitReporter.observeRestartLimit, onState: () => updateCenter?.notify() })
    authMediation = createAuthMediationFacade({ controller: authMediationModule, bots })
    authMediationBrowserLogin = createAuthMediationBrowserLogin({ controller: authMediationModule }) // parent-only: handed to the browser service below, never to a seat path
    authMediationSeatBrowserLogin = createAuthMediationSeatBrowserLogin({ controller: authMediationModule }) // parent-only, as above
    authMediationRetention = createAuthMediationRetention({ controller: authMediationModule })
    authMediationRepoRead = createAuthMediationRepoRead({ controller: authMediationModule }) // parent-only, handed to the Lattice effects alone
    void authMediationModule.start().catch(() => {})
    // The sockets (container.sock, host.sock) are the relay's, run as the seat uid; this is the body's endpoint and its supervision. No seat runtime (dev, tests): no relay.
    if (seatRuntime) {
      // Callers whose folder the host gave to the body's uid are served by the body itself (a seat shares the relay's uid and cannot be kept out of the relay's sockets); the rest stay on the relay.
      const callerSockets = createAuthMediationCallerSockets({ facade: authMediation, streamDir: join(root, 'state', 'auth-mediation-streams') })
      authMediationCallerSockets = callerSockets
      void callerSockets.start().catch(() => {})
      authMediationRelay = createAuthMediationRelay({ root, facade: authMediation, hostedUnits: callerSockets.units, onModuleRestartLimit: moduleChildExitReporter.observeRestartLimit })
      void authMediationRelay.start().catch(() => {})
    }
  }
  if (conversationAssembly) await conversationAssembly.initialize()
  if (conversationAssembly) {
    const reader = directMessages.receipts.store
    store.timeline = id => reader.timeline(id)
    store.timelineView = id => reader.timelineView(id)
    store.timelineViews = ids => reader.timelineViews(ids)
    store.recentViews = ids => reader.timelineViews(ids)
    store.watch = listener => reader.watch(listener)
    conversation.rooms.watch = listener => conversationAssembly.watch(listener)
  }
  assets = conversation.assets
  const onboarding = usage?.onboarding ?? new Onboarding({
    root, bots, client: transport.client, subscriptions,
    ...(seatRuntime ? { path: join(root, 'state/onboarding.json'), projectFiles: {
      appendInstructions: (bot, text) => seatRuntime.membersProject('project.appendInstructions', { botId: bot.id, text }),
    } } : {}),
    startConversation: (bot, message) => conversationAssembly ? conversationAssembly.run({ kind: 'onboarding', botId: bot.id }, () => messenger.enqueueUserTurn({ target: bot.id, message, recordUser: false })) : messenger.enqueueUserTurn({ target: bot.id, message, recordUser: false }),
  })
  await assets.initialize()
  if (!usageAssembly) await onboarding.initialize()
  // Claude 1st/2nd accounts (harness-accounts.md); an engine without them leaves this null.
  const accounts = execution?.accounts ?? null
  // durable-receipt.md "Rate-limit wait": a limit ending early (slot freed, Owner reset, login) re-asks the held deliveries once; a still-limited one answers the wait again.
  accounts?.watch?.(() => directMessages.receipts.releaseRateLimitWait())
  // limit-wait.md: so does a member's saved harness, model or effort (that member) and a saved fallback list (everyone).
  releaseHeldOnSave({ bots, settings: usage?.settings, receipts: directMessages.receipts, reviewCutTurns: botIds => transport.reviewCutTurns?.(botIds) })
  const harnessAuth = usage?.harnessAuth ?? new HarnessAuth({ bots, client: transport.client, accounts })
  let pollTimer = null, pollWork = null, observer = null
  const pollConversation = () => {
    if (!pollWork) {
      const result = conversationAssembly.run({ kind: 'observer' }, () => conversationAssembly.facade.selfTurns.poll())
      pollWork = result.completion ?? result
      void pollWork.finally(() => { pollWork = null }).catch(() => {})
    }
    return pollWork
  }
  const sweepForks = conversationAssembly ? createForkSweepTick(() => conversationAssembly.run({ kind: 'observer' }, () => conversationAssembly.facade.sweepForks())) : null
  const tick = () => { if (observer.due()) void pollConversation().catch(() => {}); void sweepForks() }
  const conversationServices = conversationAssembly ? { rooms: conversation.rooms, roomMessenger: conversation.roomMessenger,
    seatTurns: null, selfTurns: { start() { if (!pollTimer) { observer = createObserverDue({ transport }); tick(); pollTimer = setInterval(tick, OBSERVER_TICK_MS) } },
      async stop() { clearInterval(pollTimer); pollTimer = null; observer?.close(); observer = null; await Promise.all([pollWork, sweepForks.inFlight()]) } } } : await conversation.initialize()
  rooms = conversationServices.rooms
  const { selfTurns, seatTurns } = conversationServices
  // Eternity RP-01: the Owner's room posts are saved by the durable direct messenger, not the child's user.post.
  const roomMessenger = conversationAssembly ? createOwnerRoomPost({ roomMessenger: conversationServices.roomMessenger, messenger, bots,
    appendRoomEntry: (roomId, entry) => roomRows.entry(roomId, entry) }) : conversationServices.roomMessenger
  // A clone's process wait runs in its clone folder with the Bot project's environment.
  const commandRunner = seatRuntime ? request => runShellCommand(request, { seatProject: request.project ?? request.cwd }) : runShellCommand
  // Notices use the scheduler conversation context like BotScheduler's: members' sendmessage refuses a call without it (CONVERSATION_CONTEXT_REQUIRED).
  const waitMessenger = conversationAssembly ? { sendmessage: input => conversationAssembly.run({ kind: 'scheduler' }, () => conversationAssembly.moduleOperations.withContext(options => messenger.sendmessage(input, options))) } : messenger
  processWaits = new ProcessWaitHost({ file: join(root, 'state/process-waits.json'), registry: bots, messenger: waitMessenger, runCommand: commandRunner,
    runLattice: (...args) => scheduler.runLattice(...args), paused: () => aiControl.paused })
  // shortcut: wraps the public remove(); upgrade to a registry onBotRemoved hook when members adds one (the registry is Belorta's).
  const removeBot = bots.remove?.bind(bots)
  // Also here: the Bot's KiteTab relay and its folder (runtime/kitetab-launcher.md), after its sessions were stopped.
  const removeKitetab = id => seatRuntime ? createUserPlaceRunner(environment)('/usr/local/bin/bellteam-kitetab', ['remove', id]).catch(error => process.stderr.write(`BellTeam KiteTab remove error: ${error.message}\n`)) : null
  if (removeBot) bots.remove = async id => { const result = await removeBot(id); await processWaits.cancelOwner(id).catch(error => process.stderr.write(`BellTeam process-wait cancel error: ${error.message}\n`)); await removeKitetab(id); return result }
  scheduler = new BotScheduler({ registry: bots, messenger, transport, processWaits: () => processWaits,
    membersAdmission: transport.membersAdmission,
    ...(conversationAssembly ? { moduleOperations: { withContext: (operation, context) => conversationAssembly.run({ kind: 'scheduler' }, () => conversationAssembly.moduleOperations.withContext(operation, context)) } } : {}),
    admitWork: () => aiControl.admit(),
    ...(seatRuntime ? { completedTurns: project => completedThroughlineTurns(project, { root, seatCommands: true }),
      runCommand: request => runShellCommand(request, { seatProject: request.cwd }) } : {}),
    paused: () => aiControl.paused,
    assertWorkAllowed: () => aiControl.assertEnabled(),
    lattice: () => lattice,
  })
  if (!members) bots.onScheduleRemoved = (botId, schedule, removedBy) => scheduler.releaseConnection(botId, schedule, undefined, removedBy)
  aiControl.watch(control => { if (!control.paused && transport.currentTurn) scheduler.requestAfterTurn() })
  const characterSheets = seatRuntime ? seatRuntime.characterSheets(id => bots.projectPath(id))
    : new CharacterSheets({ projectPath: id => bots.projectPath(id) })
  // Bot設定変更・停止・削除の業務判断。公開APIと席MCPが同じ判断を使う。
  const beforeRestart = geminiResetBeforeRestart({ seat: geminiSeat, mounted: () => geminiWebMounted })
  const administration = execution?.administration ?? new BotAdministration({ bots, rooms, transport, seatClones: cloneLifecycle, ...(conversationAssembly ? { moduleOperations: conversationAssembly.moduleOperations } : {}),
    reportError: report => diagnostics.record(report) })
  if (!execution) transport.continuation = new CapacityContinuation({ bots, administration, messenger, models, harnessAuth,
    assertEnabled: () => aiControl.assertEnabled() })
  const secretRequests = usage ? { ...usage.secretRequests,
    notifyOwnerGuide: id => usage.secretRequests.notifyOwnerGuide(id, usageAssembly.systemContext('secrets.notifyOwnerGuide')),
    resolveValue: id => usage.secretRequests.resolveValue(id, usageAssembly.systemContext('secrets.resolveRequest')),
  } : new SecretRequests({
    root, bots, rooms,
    onRequest: item => notifications.secret(item),
    notify: item => messenger.enqueueUserTurn({ target: item.botId, message: secretCompletionMessage(item), ...(item.cloneId ? { cloneId: item.cloneId } : {}) }),
  })
  if (!usageAssembly) await secretRequests.initialize()
  if (seatRuntime) secretRequests.useValue = createSecretUse({ projectPath: id => bots.projectPath(id),
    secretRequests: usage?.secretRequests ?? secretRequests, systemContext: usageAssembly?.systemContext ?? null,
    terminals: terminals?.connection ?? null, memberTerminal: async botId => { await bots.refresh?.(); const bot = bots.get(botId); return bot?.terminalId ? { terminalId: bot.terminalId, projectRoot: bot.projectRoot } : null } })
  const ownerQuestions = usage?.ownerQuestions ?? new OwnerQuestions({
    root, bots,
    onRequest: item => notifications.question(item),
    notify: item => messenger.enqueueUserTurn({ target: item.botId, message: ownerAnswerMessage(item), ...(item.cloneId ? { cloneId: item.cloneId } : {}) }),
  })
  if (!usageAssembly) await ownerQuestions.initialize()
  for (const source of [usage?.secretRequests ?? secretRequests, ownerQuestions]) if (typeof source?.watch === 'function' && typeof source.timelineView === 'function') roomRows.watchCards(source)
  if (workGraphFactory) {
    // Optional module: the body never waits for it; the route answers 503 until the child is available.
    const { messagePage } = createMessageViews({ rooms, store, secretRequests, ownerQuestions, machineStream })
    const workGraphEffects = createWorkGraphEffects({ bots, transport, messagePage, seatClones: () => seatClones })
    workGraphModule = workGraphFactory({ root, exchangeMutex, prepareRelease: prepareWorkGraph, onEffect: workGraphEffects,
      onModuleChildExit: moduleChildExitReporter.observe, onModuleRestartLimit: moduleChildExitReporter.observeRestartLimit, onState: () => updateCenter?.notify() })
    workGraph = createWorkGraphFacade({ controller: workGraphModule, bots, rooms, transport, ownWork: workGraphEffects.ownWork,
      // seat-clones is composed below; the facade subscribes only with its first app, after composition.
      clones: { watchActiveCounts: listener => seatClones?.watchActiveCounts(listener) } })
    void workGraphModule.start().catch(() => {})
  }
  // The seats' Approval Box binary is the seat user's (the body is uid 1001, ~/.approval-box is 0700): run it as the seat user (seat-process.mjs). No seat runtime (dev, tests): no runner.
  const seatRun = seatRuntime ? seatRunner(root, { environment: 'base' }) : null
  const approvalBoxPort = createApprovalBoxClientPort({ seatRun })
  // P5 (decision-port.md): the seat entry file Molly's registration reads; started and closed with the body, independent of any connector (the connector's start used to carry it).
  const seatEntries = seatRun ? createSeatEntryPublisher({ file: join(root, 'state', 'approval-box-entries', 'harness-entries.json'), run: seatRun }) : null
  if (latticeFactory) {
    // Optional module like work-graph: the routes and the seat tool answer LATTICE_UNAVAILABLE until the child is available.
    // Each new child generation (start, restart, exchange) re-delivers unacked startable notices; the call waits until the child is ready.
    const reminders = createLatticeReminders(join(root, 'state/lattice-reminders.json'))
    const latticeEffects = createLatticeEffects({ bots, messenger, transport, reminders, aiControl, repoRead: authMediationRepoRead,
      decisions: createLatticeDecisions({ port: () => approvals?.decisions }),
      openCards: () => approvals?.openCards, // built after the Lattice one, like decisions
      processWaits: () => processWaits, // the members process-wait host (L30); null until it exists
      selfRemoved: () => scheduler?.selfRemovedIds() ?? [], // L26: connected schedules their own Bot removed
      seatClones: () => seatClones, cloneLoad: () => cloneEngine() ? transport.cloneLoad?.() ?? [] : [],
      runAs: (actor, send) => conversationAssembly ? conversationAssembly.run(actor, send) : send() })
    latticeModule = latticeFactory({ root, exchangeMutex, prepareRelease: prepareLattice, onEffect: latticeEffects,
      onGeneration: () => { void lattice?.deliver() },
      onModuleChildExit: moduleChildExitReporter.observe, onModuleRestartLimit: moduleChildExitReporter.observeRestartLimit, onState: () => updateCenter?.notify() })
    // Late answer (lattice-child.md): a refused or failed write that was answered PENDING is sent to its seat, through the notice send path.
    // One diagnostics row per cause and method a minute: a refused burst (all charts in 2 s) is one line, not nine.
    const refusedAt = new Map()
    lattice = createLatticeFacade({ offerDiagrams: Boolean(diagramViewFactory), controller: latticeModule, reminders, harnessOf: id => bots.get(id)?.harness,
      onUnavailable: ({ cause, method }) => {
        const key = `${cause} ${method}`, at = Date.now()
        if (at - (refusedAt.get(key) ?? 0) < 60_000) return
        refusedAt.set(key, at)
        void Promise.resolve().then(() => diagnostics.record({ code: 'LATTICE_UNAVAILABLE', module: 'integration', diagnostic_log: key })).catch(() => {})
      },
      onLate: late => {
        // A write answered LATTICE_WRITE_PENDING skipped the bug-lock ledger at accept time (exitCode null); record it when it really lands.
        if (late.value) recordBugLock({ from: late.from, project: late.projectId, args: late.args, result: late.value })
        // Success is silent: a message would wake an idle AI for a paid turn with nothing to do (Owner 2027-01-01).
        if (!late.error && late.value.exitCode === 0) return
        return latticeEffects('messages.send', { from: 'scheduler', target: late.to, message: lateAnswerText(late) }, { late: true })
      } })
    void latticeModule.start().catch(() => {})
  }
  if (diagramViewFactory) {
    // Optional like work-graph; it reads only through the lattice feed (integration/diagram-view-wiring.md).
    diagramViewModule = diagramViewFactory({ root, exchangeMutex, prepareRelease: prepareDiagramView, onEffect: createDiagramViewEffects({ lattice: () => lattice }),
      onModuleChildExit: moduleChildExitReporter.observe, onModuleRestartLimit: moduleChildExitReporter.observeRestartLimit, onState: () => updateCenter?.notify() })
    diagramView = createDiagramViewFacade({ controller: diagramViewModule, lattice: () => lattice })
    void diagramViewModule.start().catch(() => {})
  }
  // R5: Approval Box extension child (runtime/approval-box-extension-child.md). Optional like lattice; its routes answer APPROVALS_UNAVAILABLE until the child serves.
  if (approvalsFactory && lattice) {
    approvalsModule = approvalsFactory({ root, exchangeMutex, prepareRelease: prepareApprovals,
      onEffect: createApprovalBoxExtensionEffects({ lattice, bots, credentials: usageAssembly?.credentials ?? null, decisions: approvalBoxPort, messenger,
        secrets: approvalBoxSecrets(usageAssembly, usage),
        runAs: (actor, send) => conversationAssembly ? conversationAssembly.run(actor, send) : send() }),
      onModuleChildExit: moduleChildExitReporter.observe, onModuleRestartLimit: moduleChildExitReporter.observeRestartLimit, onState: () => updateCenter?.notify() })
    approvals = createApprovalsFacade({ controller: approvalsModule, decisions: approvalBoxPort })
    void approvalsModule.start().catch(() => {})
    approvals.start()
  }
  // Start after authMediationRelay is wired so the first `auth ssh` does not race container.sock creation on boot.
  void terminalKeyLoader?.start()
  // a41 (execution current-work.md "Own work"): the only writer of the running exclusion list, on its own connector (Flora 2026-11-13).
  const runningExclusions = createRunningExclusions({ path: join(root, 'state', 'execution-running-exclusions.json'), decisions: approvalBoxPort })
  // seat-approval-to-abx (execution/seat-approvals.md): a seat stopped on a tool approval reaches the Owner as a card through P1 and as an entry.
  const seatApprovals = createSeatApprovals({ path: join(root, 'state', 'seat-approvals.json'), bots, transport, machineStream, hasViewer,
    // The push is the existing owner_question one (title = the Bot's name); tapping it opens the Bot, where the entry is.
    push: { seatApproval: item => notifications.question({ id: item.id, botId: item.botId }) },
    // Until the Owner has linked the one connection (or after he removes it) P1 answers UNAVAILABLE: nothing is filed and the entry stays in-app only.
    decisions: approvalBoxPort })
  const workspace = createWorkspaceService({ bots, rooms: () => rooms, seatRun, terminals: () => terminals, messenger, conversationAssembly })
  // browser-runtime: absent (no BELLTEAM_BROWSER_SIDECAR) is a normal install; the pin is the one the Body image ships (t2s).
  const browserRuntime = createRuntimeMonitor({ endpoint: environment.BELLTEAM_BROWSER_SIDECAR ?? null, pin: await readSidecarPin(environment.BELLTEAM_BROWSER_SIDECAR_PIN ?? '/app/scripts/browser-sidecar-service.json') })
  browser = createBrowserService({
    root,
    runtime: browserRuntime,
    bots,
    seatRunFor: seatRuntime ? project => seatRunner(project, { environment: 'base' }) : undefined,
    sidecarEndpoint: environment.BELLTEAM_BROWSER_SIDECAR ?? '/run/bellteam-browser/sidecar.sock',
    externalClientFactory: seatRuntime ? createChromeOpsMcpClientFactory({ project: root, terminals: () => terminals }) : null,
    onHandoff: item => notifications.question({ id: item.sessionId, botId: item.botId }),
    onSessionOpened: payload => notify?.({ type: 'browser_session_opened', ...payload }),
    // browser_sign_in: absent without the module, and the tool then answers unavailable.
    seatLogin: authMediationSeatBrowserLogin?.seatBrowserLogin ?? null,
    // Built-in browser Google auto-login (integration README "Built-in browser auto-login wiring"): the item and origin are fixed here; the browser module cannot name another.
    googleAutoLogin: () => authMediationBrowserLogin ? authMediationBrowserLogin.browserLogin({ item: readGoogleLoginItem(root), origin: 'https://accounts.google.com' }) : Promise.reject(Object.assign(new Error('the authentication module is not running'), { code: 'AUTH_MEDIATION_UNAVAILABLE' })),
  })
  await browser.initialize()
  // browser-cookie-export (developer builds only): the Body never touches the inbox; uid 1000 does, through the user-place runner.
  if (developerAccessAllowed) { cookieExport = createCookieExport({ geminiTab, sourceBotId: MODELS_TAB, developerAccessAllowed, seatRun: createUserPlaceRunner(environment), inboxDir: environment.BELLTEAM_COOKIE_EXPORT_INBOX ?? cookieInboxDir(root) }); cookieExport.start() }
  // 席分身 (seat-clones README): optional child; the single owner of clone state. Sweeps and turn reports start after listen.
  if (seatClonesFactory) {
    reportCloneError = error => { void Promise.resolve(diagnostics.record({ code: 'SEAT_CLONES_FAILED', module: 'integration',
      diagnostic_log: String(error?.code ?? error?.message ?? 'UNKNOWN').slice(0, 200) })).catch(() => {}) }
    const asScheduler = send => conversationAssembly ? conversationAssembly.run({ kind: 'scheduler' }, send) : send()
    // One object: the effect writes what the child publishes, the facade reads and watches it.
    const activeCounts = createActiveCounts({ report: reportCloneError })
    const effects = createSeatClonesEffects({ bots, transport, lattice: () => lattice, processWaits: () => processWaits, activeCounts,
      conversation: { recordCloneTurn: (botId, input) => asScheduler(() => directMessages.recordCloneTurn(botId, input)),
        releaseCloneDeliveries: (botId, cloneId) => directMessages.releaseCloneDeliveries(botId, cloneId),
        deliverCloneReport: input => asScheduler(() => directMessages.receipts.deliverCloneReport(input)),
        returnOffloadedDm: input => asScheduler(() => directMessages.receipts.returnOffloadedDm(input)) },
      workspace: createCloneWorkspacePort({ bots, runnerFor: seatRuntime ? project => seatRunner(project, { environment: 'base' }) : null,
        connection: () => terminals?.connection ?? null, supportsRemoteClones }) })
    seatClonesModule = seatClonesFactory({ root, exchangeMutex, prepareRelease: prepareSeatClones, onEffect: effects,
      startValues: () => ({ paused: aiControl.paused }),
      onModuleChildExit: moduleChildExitReporter.observe, onModuleRestartLimit: moduleChildExitReporter.observeRestartLimit, onState: () => updateCenter?.notify() })
    seatClones = createSeatClonesFacade({ controller: seatClonesModule, transport, engine: cloneEngine, paused: () => aiControl.paused, report: reportCloneError, activeCounts })
    // The Bot list carries the addressable clones, so a change of them redraws those Bots.
    seatClones.watchActiveCounts(botIds => notify?.({ all: false, topics: ['bots'], botIds, roomIds: [] }))
    aiControl.watch(control => { if (!control.paused) void seatClones.resumeAll().catch(reportCloneError) })
    void seatClonesModule.start().catch(() => {})
  }
  const updateClients = hostClient ? { container: hostClient, module: hostClient } : await createUpdateClients()
  const containerMemoryControl = createContainerMemoryControl({ client: updateClients.container })
  const hostUpdate = createHostUpdateAdapter({ root, client: updateClients.container })
  const moduleCatalog = createModuleUpdateCatalog({ client: updateClients.module })
  const moduleExecutor = await createModuleUpdateExecutor({ root, catalog: moduleCatalog, host: hostUpdate, moduleHost: updateClients.module,
    adapters: createModuleUpdateAdapters({ gateway, builtinSourceCommit, notifications, members, memory: seatRuntime?.memoryModule, diagnostics: diagnosticsModule,
      prepareDiagnostics, workGraph: workGraphModule, prepareWorkGraph, diagramView: diagramViewModule, prepareDiagramView, lattice: latticeModule, prepareLattice, approvals: approvalsModule, prepareApprovals, authMediation: authMediationModule, prepareAuthMediation, seatClones: seatClonesModule, prepareSeatClones, usage: usageAssembly?.controller, prepareUsage, conversation: conversationAssembly?.controller, prepareConversation: (versionId, options) => prepareModuleRelease('conversation', versionId, options), execution: execution?.controller, prepareExecution }), notify: change => updateCenter?.notify(change) })
  // Restart job: the scoped browser hold first (execution H7-H10), then the monitor refuses new browser work; both end when the job ends (the monitor then judges by one probe).
  const browserHold = { jobId: null,
    async acquire() { const jobId = randomUUID(); await execution?.lifecycle?.holdBrowser?.({ jobId }); this.jobId = jobId; browserRuntime.beginUpdate() },
    async release() { const jobId = this.jobId; this.jobId = null; try { if (jobId) await execution?.lifecycle?.releaseBrowser?.(jobId) } finally { await browserRuntime.endUpdate() } } }
  updateCenter = createUpdateCenter({ browserRuntime: createBrowserRuntimeUpdate({ monitor: browserRuntime, client: updateClients.container, hold: browserHold }), gateway, builtinSourceCommit, notifications, members, host: hostUpdate, moduleCatalog, moduleExecutor,
    onCatalogCheckError: error => { void Promise.resolve(diagnostics.record({ code: 'UPDATE_CATALOG_CHECK_FAILED', module: 'update', diagnostic_log: /^[A-Z][A-Z0-9_]{0,99}$/.test(error?.code ?? '') ? error.code : 'UNKNOWN' })).catch(() => {}) }, jobReader: createUpdateJobReader(updateClients), problemReader: async () => moduleRestartLimitProblems(await diagnostics.list('all', 1000)), memory: seatRuntime?.memoryModule, diagnostics: diagnosticsModule, workGraph: workGraphModule, diagramView: diagramViewModule, lattice: latticeModule, approvals: approvalsModule, authMediation: authMediationModule, seatClones: seatClonesModule, usage: usageAssembly?.controller, conversation: conversationAssembly?.controller, execution: execution?.controller, captureRuntime })
  Object.assign(usageServices, { bots, rooms, transport, messenger, notifications, settings, updateCenter, conversationAssembly, backgroundSummary, accounts, terminals,
    conversationUsageChanged: async state => conversationRouting.changed({ ...state, resetCooldown: true }),
    geminiWebReady: geminiWebReady({ bots, seat: geminiSeat, mounted: () => geminiWebMounted, harnesses: MEMBER_HARNESSES }) })
  if (usageAssembly) await usageAssembly.initializeServices()
  // Missing or corrupt summary settings must not prevent the main application from starting.
  try { backgroundSummary.configure(await settings.backgroundAgentConfiguration()) } catch {}
  // Z-c: a hold saved by the replaced box is restored before the engine starts; release redrains saved input.
  // The engine itself starts in run(): it resumes seats, and their MCP port has to answer first.
  if (execution?.hold) { await execution.hold.initialize(); execution.hold.watch(() => directMessages?.requestDrain()) }
  let olrwAuthCaller = null
  try {
    if (olrwManagement === undefined) olrwManagement = await prepareOlrwManagement({ root, ownerQuestions, aiControl })
    if (olrwManagement) {
      olrwAuthCaller = attachOlrwOwnerQuestion({
        plan: olrwManagement.plan, ownerQuestions, aiControl, assertAuthorized: olrwManagement.assertAuthorized,
        createConsumer: ({ assertAuthorized }) => {
          const consumer = olrwManagement.createConsumer({ secretRequests, runDirectory: join(root, 'state/olrw-auth'),
            context: olrwManagement.context, assertAuthorized, auth: olrwManagement.auth })
          return { ownerSecretGuide: input => consumer.ownerSecretGuide(input),
            // A failed close must not replace the receipt of the run.
            execute: async options => { try { return await consumer.execute(options) } finally { try { await olrwManagement.auth?.close?.() } catch {} } },
            close: async () => { await consumer.close(); await olrwManagement.auth?.close?.() } }
        },
        reportFailure: (code, diagnostic_log) => diagnostics.record({ code, module: 'integration', diagnostic_log }),
      })
      if (olrwAuthCaller.status === 'already_answered') await olrwManagement.auth?.close?.()
    }
  } catch {
    try { await olrwManagement?.auth?.close?.() } catch {}
    olrwAuthCaller = { status: 'unavailable', ownerSecretGuide: async () => null, async close() {} }
    try { await diagnostics.record({ code: 'OLRW_MANAGEMENT_UNAVAILABLE', module: 'integration' }) } catch {}
  }
  return {
    homeFront, aiControl, subscriptions, settings, onboarding, harnessAuth, updateCenter, containerMemoryControl, moduleChildExitReporter, membersAuthorization, members, usageAssembly, conversationAssembly, conversationRouting, execution, modelHandoffGeneration, backgroundSummary, directMessages,
    notifications, secretRequests, ownerQuestions, machineStream, bots, rooms,
    // limit-wait.md: a save that can end a member's wait (the OpenCode key or switch) asks the held messages again.
    releaseRateLimitWait: () => directMessages.receipts.releaseRateLimitWait(),
    roomMessenger, messenger, store, transport, memory,
    ownerProfile, userRules, characterSheets, assets,
    cookieExport, bindSeatMcpCallCount, imageTray, scheduler, processWaits, noticeMessenger: waitMessenger, diagnostics, diagnosticsModule, workGraph, workGraphModule, diagramView, diagramViewModule, lattice, latticeModule, approvals, approvalsModule, authMediation, authMediationModule, authMediationRetention, providerIngress, authMediationRelay, authMediationCallerSockets, seatClones, seatClonesModule, accounts, terminals, terminalKeys, terminalKeyLoader, runningExclusions, seatApprovals, workspace, browser, seatEntries, seatCredentials, userToolRelay, remoteSeatListener, bindSeatMcpSeen, credentialRefresh, idleSessions, selfTurns, seatTurns, administration, beforeRestart, goals, olrwAuthCaller, usageServices,
    // Saved direct input drains after listen (Z-c). Starting before the hold release is safe and needs no bound:
    // executionReady is false while held, and the release's hold.watch → requestDrain drains it.
    lifecycle: { ...execution?.lifecycle,
      afterListenReady: async () => { directMessages.start(); seatClones?.start(); void credentialRefresh?.refreshNow(); void homeFront?.start(environment.BELLTEAM_CONSOLE_SOCKET ?? '/run/bellteam-server/console.sock').catch(() => {}); await execution?.lifecycle?.afterListenReady?.() } },
  }
  } catch (error) {
    const failures = []
    for (const close of [() => seatClones?.close(), () => seatClonesModule?.close(), () => cookieExport?.stop(), () => browser?.close(), () => terminalKeyLoader?.stop(), () => credentialRefresh?.stop(), () => terminals?.close?.(), () => directMessages?.close(), () => backgroundSummary?.close(), () => goalWatch?.close(), () => moduleChildExitReporter.close(), () => updateCenter?.close(), () => seatRuntime?.memoryModule?.close(),
      () => conversationAssembly?.close(), () => execution?.controller.close(), () => execution && executionClient?.close(),
      () => members?.close(), () => usageAssembly?.close(), () => diagnosticsModule?.close(), () => workGraphModule?.close(), () => diagramViewModule?.close(), () => approvals?.close(), () => approvalsModule?.close(), () => authMediationRelay?.close(), () => authMediationCallerSockets?.close(), () => authMediationModule?.close(), () => latticeModule?.close()]) {
      try { await close() } catch (cleanupError) { failures.push(cleanupError) }
    }
    if (failures.length) throw new AggregateError([error, ...failures], 'APPLICATION_SERVICES_FAILED')
    throw error
  }
}
