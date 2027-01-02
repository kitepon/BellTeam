import { join } from 'node:path'
import { authHttpStream } from './auth-http-stream.mjs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { createHttpGatewayProcess } from './http-gateway-process.mjs'
import { prepareGatewayRelease } from './web-gateway-release.mjs'
import { createWebGatewayControl } from './web-gateway-control.mjs'
import { createApplicationServices } from './application-services.mjs'
import { createRetention, REASONS as RETENTION_REASONS } from './retention/run.mjs'
import { createWorkFolders } from './retention/work-folders.mjs'
import { createProjectsRetention } from './retention/projects.mjs'
import { createTranscriptsRetention } from './retention/transcripts.mjs'
import { createNasDestination } from './retention/nas.mjs'
import { createChatRetention } from './chat-retention.mjs'
import { createLatticeRetention } from './retention/lattice.mjs'
import { createAuditRetention } from './retention/audit.mjs'
import { createThroughlineRetention } from './retention/throughline.mjs'
import { createDriveDestination, readClientSecret } from './retention/drive.mjs'
import { createApplicationFeatures } from './application-features.mjs'
import { createBellTeamServer } from './http-server.mjs'
import { createCliRegistration, createMcpInventory } from './mcp-inventory.mjs'
import { createDeviceRoleApi } from './usage/device-roles.mjs'
import { createMcpBridgeServer, createRemoteSeatIngress, createRemoteSeatServer, createSeatMcp, internalApi, mcpBridgeConfig } from './seat-mcp.mjs'
import { createBugHubSecurity } from './bughub-security.mjs'
import { LiveModelCatalog } from './model-catalog.mjs'
import { runtimeHome } from './runtime-home.mjs'
import { readServerSourceCommit } from './server-source.mjs'
import { remoteSeatPort } from './remote-seat-port.mjs'
import { listenBodyQuiesce } from './body-quiesce.mjs'
import { watchLoopStalls } from './loop-stall-log.mjs'
import lifecycleMachine from './body-lifecycle.machine.json' with { type: 'json' }

// Fixed bounds for the optional lifecycle contacts (Z-c slice 2); the shutdown one leaves most of the 30 s stop grace to close().
// A pipe or TTY handle alone says nothing; name each live child (pid, program) and socket/server (fd, direction) so a holder has an owner.
export const describeHeld = () => {
  const handle = value => value?.constructor?.name === 'ChildProcess' ? `ChildProcess(pid=${value.pid},${value.spawnfile})`
    : `${value?.constructor?.name}(fd=${value?._handle?.fd}${value?.readable ? ',r' : ''}${value?.writable ? ',w' : ''}${value?.remoteAddress ? `,${value.remoteAddress}` : ''})`
  return `${process.getActiveResourcesInfo().join(',')} ${process._getActiveHandles().map(handle).join(' ')}`
}
const AFTER_LISTEN_READY_MS = 60_000, SHUTDOWN_SIGNAL_MS = 10_000, STOP_STEP_MS = 3_000

// Importing this factory does not bootstrap the installation or bind any ports.
export async function createApplicationRuntime({ root, appRoot, bootstrap, environment = process.env, home = runtimeHome(), client, quiesceSocket = null }) {
  let socketDirectory = null, gateway = null, quiesceEndpoint = null, server
  const builtinSourceCommit = await readServerSourceCommit()
  const models = bootstrap.models ?? new LiveModelCatalog({ cwd: root, harnessCli: () => bootstrap.usageAssembly?.harnessCli ?? null })
  const services = await createApplicationServices({ root, ...bootstrap, models, environment, client, gateway: () => gateway, builtinSourceCommit, notify: change => server?.notify(change), hasViewer: () => server?.hasSubscribers?.() ?? false })
  const {
    aiControl, subscriptions, settings, onboarding, harnessAuth, notifications,
    secretRequests, ownerQuestions, machineStream, bots, rooms, roomMessenger, messenger,
    store, transport, memory, ownerProfile, userRules, characterSheets,
    assets, scheduler, diagnostics,
    idleSessions, selfTurns, seatTurns, administration, beforeRestart, goals, olrwAuthCaller,
  } = services
  const { aiterm } = bootstrap
  // MCP inventory (runtime/mcp-inventory.md): applying means configureHarnesses with the stored personal MCPs; idle seats restart on their own so the next start reads the new registration.
  const mcpInventory = bootstrap.seatRuntime && bootstrap.personalMcpStore ? createMcpInventory({
    store: bootstrap.personalMcpStore,
    userToolNames: () => bootstrap.seatRuntime.userToolNames(),
    callBridgeEnabled: () => settings.configuration('callBridge').enabled === true,
    approvalBoxFailure: () => services.seatEntries?.failure() ?? null,
    watchRegistration: listener => bootstrap.seatRuntime.watchRegistration?.(listener),
    apply: async () => {
      await services.seatEntries?.publish({ wait: true }) // a resync rewrites the Approval Box entry file first, instead of waiting for the minute timer
      return services.members
        ? transport.membersAdmission.withLease(membersLease => bootstrap.seatRuntime.configureMembersHarnesses(() => services.members.readCurrentBotIds({ membersLease }), aiterm, () => settings.configuration('callBridge')))
        : bootstrap.seatRuntime.configureHarnesses(bots, aiterm, settings.configuration('callBridge'))
    },
    restartIdleSeats: async () => {
      const running = await transport.runningBots([...bots.values()], { liveOnly: true })
      for (const bot of bots.values()) if (running.has(bot.id)) transport.stopForConfiguration(bot).catch(() => process.stderr.write('BellTeam: MCP設定をメンバーへ反映できませんでした (' + bot.id + ')\n'))
    },
  }) : null
  const harnessCli = services.usageAssembly?.harnessCli
  const cliRegistration = mcpInventory && harnessCli ? createCliRegistration({ harnessCli, resync: () => mcpInventory.resync(), stopped: () => stopRequested() }) : null
  if (cliRegistration) services.usageServices.cliRegistration = cliRegistration
  const webGatewayControl = createWebGatewayControl({ gateway: () => gateway, notify: () => services.updateCenter.notify() })
  // seat-clones SC3: the live clone registry; null when the module is absent.
  const cloneSeat = services.seatClones ? sessionName => services.seatClones.resolveSession({ sessionName }) : null
  // data-retention.md: data owners and destinations plug in here.
  // A build without the Google client secret does not offer Drive.
  const driveSecret = readClientSecret()
  const retentionDestinations = { nas: createNasDestination({ root }), ...(driveSecret ? { drive: createDriveDestination({ root, clientSecret: driveSecret }) } : {}) }
  const workFolders = createWorkFolders({ root, bots: () => [...bots.values()].map(({ id, project }) => ({ id, project })),
    commands: async () => Object.fromEntries(await Promise.all([...bots.keys()].map(async id =>
      [id, (await bots.listSchedules(id)).filter(schedule => schedule.enabled && schedule.command).map(schedule => schedule.command)]))) })
  const retention = { root, destinations: retentionDestinations, retention: createRetention({ root, destinations: retentionDestinations, owners: [workFolders.owner, createChatRetention({ root, machineStream }),
    createProjectsRetention({ bots: () => [...bots.values()].map(({ id, project }) => ({ id, project })) }), createTranscriptsRetention({ root, home, aiterm: { call: (...args) => transport.client.call(...args) } }),
    ...services.lattice ? [createLatticeRetention({ root, port: services.lattice.retention })] : [],
    ...services.authMediationRetention ? [createAuditRetention({ port: services.authMediationRetention })] : [],
    // Last: its first call can take long and must delay no other kind.
    createThroughlineRetention({ root })],
    notify: reason => {
      // The Owner reads Bot conversations only, so the notice goes out as the first Bot's (as a failed schedule's does), inside the scheduler context.
      const from = [...bots.values()][0]?.id
      if (!from) throw Object.assign(new Error('RETENTION_NOTICE_NO_BOT'), { code: 'RETENTION_NOTICE_NO_BOT' })
      return services.noticeMessenger.sendmessage({ from, target: 'user', message: `BellTeamからのお知らせ: 古いデータの整理が止まっています。何も消していません。理由: ${RETENTION_REASONS[reason]}。ただし認証の監査記録は90日で消えます。` })
    } }) }
  retention.restoreWorkFolder = (botId, name) => workFolders.restore(botId, name, retentionDestinations)
  const serverOptions = {
    retention,
    cloneSeat,
    seatClones: services.seatClones,
    webGatewayControl,
    notificationsReleaseControl: notifications.controller,
    updateCenter: services.updateCenter,
    containerMemoryControl: services.containerMemoryControl,
    workGraph: services.workGraph,
    diagramView: services.diagramView,
    mcpInventory,
    lattice: services.lattice,
    approvals: services.approvals,
    providerIngress: services.providerIngress,
    accounts: services.accounts,
    membersAuthorization: services.membersAuthorization,
    usageAssembly: services.usageAssembly,
    readRoutingRuntime: () => services.conversationRouting?.readRoutingRuntime() ?? null,
    backgroundSummary: services.backgroundSummary,
    homeFront: services.homeFront,
    conversationAssembly: services.conversationAssembly,
    ownerSecretGuide: input => olrwAuthCaller?.ownerSecretGuide(input) ?? null,
    aiControl,
    subscriptions,
    settings,
    onboarding,
    harnessAuth,
    notifications,
    secretRequests,
    ownerQuestions,
    machineStream,
    bots, rooms, roomMessenger,
    messenger,
    store,
    transport,
    memory,
    ownerProfile,
    userRules,
    characterSheets,
    assets,
    models,
    scheduler,
    diagnostics,
    administration,
    beforeRestart,
    goals,
    rosterRuntime: () => ({
      bodySourceCommit: builtinSourceCommit,
      execution: services.execution?.controller.snapshot(),
      members: services.members?.controller.snapshot(),
    }),
    terminals: () => services.terminals,
    runningExclusions: () => services.runningExclusions,
    seatApprovals: services.seatApprovals,
    workspace: services.workspace,
    browser: services.browser,
  }
  const internalPort = Number(environment.BELLTEAM_INTERNAL_PORT ?? 4181)
  const callBridgeHeaders = bootstrap.callBridgeHeaders ?? join(root, 'state/call-bridge/headers') // only to remove a leftover file: the bearer is the auth module's
  // The bridge's bearer is added inside the auth module (item http call-bridge-mcp-bellteam); this body only holds the URL.
  const callBridgeOpen = bootstrap.callBridgeOpen ?? authHttpStream({ name: 'call-bridge-mcp-bellteam' })
  const features = createApplicationFeatures({ services: services.conversationAssembly ? { ...services, messenger: { ...messenger, receiveCallBridge: (...args) => services.conversationAssembly.run({ kind: 'bridge' }, () => messenger.receiveCallBridge(...args)) } } : services, aiterm, home, callBridgeHeaders, environment, notify: data => server.notify(data),
    ...(services.usageAssembly ? { usageContext: method => services.usageAssembly.systemContext(method) } : {}),
    ...(bootstrap.seatRuntime ? { configureHarnessConfig: (bots, _home, { callBridge }) =>
      services.members ? transport.membersAdmission.withLease(membersLease =>
        bootstrap.seatRuntime.configureMembersHarnesses(() => services.members.readCurrentBotIds({ membersLease }), aiterm,
          () => settings.configuration('callBridge'))) : bootstrap.seatRuntime.writeHarnessConfig(bots, aiterm, callBridge) } : {}) })
  const deviceRoles = createDeviceRoleApi({ root, publicUrl: () => settings.configuration('cloudflare')?.publicUrl })
  server = createBellTeamServer({ ...serverOptions, authMode: features.authMode, authorize: features.authorize, deviceRoles })
  // Remote seats reach this only through Aiterm's SSH reverse forward (remote-seat-ingress.md RS05); never via 4180/18891.
  const remoteSeatServer = createRemoteSeatServer(createRemoteSeatIngress({ credentials: services.seatCredentials, bots, seatMcp: () => seatMcp, userTools: services.userToolRelay ?? null, cloneSeat }))
  const seatMcp = createSeatMcp({
    bots,
    runTool: (from, operation) => services.conversationAssembly ? services.conversationAssembly.run({ kind: 'bot', botId: from }, operation) : operation(),
    runOwner: operation => services.conversationAssembly ? services.conversationAssembly.run({ kind: 'owner' }, operation) : operation(),
    toolsForSource: (executionSource, { signal } = {}) => {
      const generation = services.modelHandoffGeneration()
      return { ...internalApi(internalPort, fetch, { executionSource, signal }),
        ...(generation ? { configureFromMcp: (botId, changes, context) => {
          if (services.modelHandoffGeneration() !== generation)
            throw Object.assign(new Error('EXECUTION_NOT_ACCEPTING'), { code: 'EXECUTION_NOT_ACCEPTING', status: 503, effect: 'not_started' })
          return administration.configureFromMcp(botId, changes, context)
        } } : {}),
        currentWork: bot => transport.currentWork(bot),
        currentWorkBinding: bot => transport.currentWorkBinding(bot, executionSource),
        updateWorkSummary: (bot, input) => transport.updateWorkSummary(bot, input, executionSource),
      }
    },
    admitWork: () => aiControl.admit(),
    // SK01: engines without the registry have no fork seats.
    forkSeat: name => typeof transport.forkSeat === 'function' ? transport.forkSeat(name) : null,
    cloneSeat,
    assertWorkAllowed: () => aiControl.assertEnabled(),
    tools: { retention, seatClones: () => services.seatClones, processWaits: () => services.processWaits, imageTray: () => services.imageTray, registry: bots,
      // show_image's follow-up is the scheduler's message to the calling seat; the seat's own bot actor scope may only send as itself (conversation-assembly captureReceipt).
      scheduledMessage: input => services.conversationAssembly ? services.conversationAssembly.run({ kind: 'scheduler' }, () => messenger.sendmessage(input)) : messenger.sendmessage(input),
      botView: bot => administration.view(bot), sharedToolsRoot: join(root, 'shared/tools'), messenger, store, rooms, roomMessenger, memory, ownerProfile, userRules, bugHubSecurity: createBugHubSecurity({ root }), terminals: () => services.terminals, terminalKeys: () => services.terminalKeys, runningExclusions: () => services.runningExclusions, authMediation: () => services.authMediation, browser: () => services.browser, internalUrl: `http://127.0.0.1:${internalPort}`, lattice: services.lattice, ...internalApi(internalPort) },
    callBridge: () => {
      const config = settings.configuration('callBridge')
      return config.enabled ? { url: config.url, open: callBridgeOpen } : null
    },
  })
  services.bindSeatMcpSeen?.(seatMcp.seen)
  services.bindSeatMcpCallCount?.(seatMcp.callCount)
  // Opt-in Bearer bridge for the standalone BellTeamMCP container; an invalid setting leaves it off (never open) and is logged.
  const bridgeConfig = mcpBridgeConfig(environment)
  const mcpBridgeServer = bridgeConfig?.tokenSha256 ? createMcpBridgeServer({
    tokenSha256: bridgeConfig.tokenSha256, seatMcp: () => seatMcp, userTools: services.userToolRelay ?? null,
    bots, forkSeat: name => typeof transport.forkSeat === 'function' ? transport.forkSeat(name) : null, cloneSeat,
  }) : null
  if (bridgeConfig?.invalid) process.stderr.write('MCP_BRIDGE_CONFIG_INVALID\n')
  const internalServer = createBellTeamServer({ ...serverOptions, internal: true, seatMcp, authorize: async () => true })
  const listen = (server, ...args) => new Promise((resolve, reject) => {
    const failed = error => reject(error)
    server.once('error', failed)
    server.listen(...args, () => { server.removeListener('error', failed); resolve() })
  })
  let phase = lifecycleMachine.initial, starting = null, interrupt
  const advance = event => { phase = lifecycleMachine.states[phase].on?.[event]?.target ?? phase }
  const stopRequested = () => phase.startsWith('stopping')
  // RS05: one bind at a time; a failure is recorded and leaves it unbound, so the next issue (or start) binds again.
  let remoteSeatBinding = null, remoteSeatBound = false
  const ensureRemoteSeatListener = () => remoteSeatBound ? Promise.resolve() : remoteSeatBinding ??= (stopRequested()
    ? Promise.reject(Object.assign(new Error('STARTUP_INTERRUPTED'), { code: 'STARTUP_INTERRUPTED' }))
    : listen(remoteSeatServer, remoteSeatPort(environment), '127.0.0.1')).then(async () => {
      // A bind that lands after close() began is undone, never left serving a disposed body.
      if (stopRequested()) { await closeServer(remoteSeatServer).catch(() => {}); throw Object.assign(new Error('STARTUP_INTERRUPTED'), { code: 'STARTUP_INTERRUPTED' }) }
      remoteSeatBound = true
    }, error => {
      process.stderr.write(`REMOTE_SEAT_LISTEN_FAILED ${error.code ?? ''}\n`)
      // record() answers a promise: a refused report must be contained here, never an unhandled rejection.
      Promise.resolve().then(() => diagnostics?.record({ code: 'REMOTE_SEAT_LISTEN_FAILED', module: 'integration', diagnostic_log: String(error?.code ?? 'UNKNOWN') })).catch(() => {})
      throw Object.assign(new Error('REMOTE_SEAT_INGRESS_UNAVAILABLE'), { code: 'REMOTE_SEAT_INGRESS_UNAVAILABLE', status: 503, cause: error })
    }).finally(() => { remoteSeatBinding = null })
  services.remoteSeatListener?.bind(ensureRemoteSeatListener)
  const interrupted = new Promise(resolve => { interrupt = resolve })
  const proceed = () => {
    if (stopRequested()) throw Object.assign(new Error('STARTUP_INTERRUPTED'), { code: 'STARTUP_INTERRUPTED' })
  }
  // An optional contact supplied by the execution assembly; its failure or timeout is logged and never stops the body.
  const contact = async (name, bound, input) => {
    const handler = services.lifecycle?.[name]
    if (!handler) return
    let timer
    try {
      const outcome = await Promise.race([Promise.resolve().then(() => handler(input)).then(() => 'done'),
        new Promise(resolve => { timer = setTimeout(resolve, bound, 'timeout') }),
        ...(name === 'afterListenReady' ? [interrupted.then(() => 'interrupted')] : [])])
      if (outcome !== 'done') process.stderr.write(`LIFECYCLE_CONTACT_${outcome.toUpperCase()} ${name}\n`)
    } catch (error) {
      process.stderr.write(`LIFECYCLE_CONTACT_FAILED ${name} ${error?.code ?? ''}\n`)
    } finally { clearTimeout(timer) }
  }
  let stopStallWatch = null
  const run = async () => {
    stopStallWatch = watchLoopStalls({ processName: 'body' }) // first, so a stall during startup is seen
    try {
      await features.initialize(); proceed()
      await server.startMessageWatch(); proceed()
      socketDirectory = await mkdtemp(join(tmpdir(), 'bellteam-http-')); proceed()
      const socketPath = join(socketDirectory, 'public.sock')
      await listen(internalServer, internalPort, '127.0.0.1'); proceed()
      // A failed remote-seat listener does not stop the body; each remote launch retries it and fails visibly while it is down.
      await ensureRemoteSeatListener().catch(() => {}); proceed()
      if (mcpBridgeServer) await listen(mcpBridgeServer, bridgeConfig.port, '0.0.0.0').catch(error => process.stderr.write(`MCP_BRIDGE_LISTEN_FAILED ${error.code ?? ''}\n`)); proceed()
      // Resumes seats: a Claude seat drops an MCP server that refuses its start, for its whole life. The public socket opens only after.
      await services.execution?.controller.start(); proceed()
      if (aiControl.paused) void aiControl.enforce()
      await listen(server, socketPath); proceed()
      // Without this endpoint the installer records quiesce=unconfirmed and still stops; serving matters more.
      if (quiesceSocket) quiesceEndpoint = await listenBodyQuiesce({ path: quiesceSocket, ...(services.lifecycle?.quiesce ? { quiesce: services.lifecycle.quiesce } : {}) }).catch(error => {
        process.stderr.write(`BODY_QUIESCE_UNAVAILABLE ${error.code ?? ''}\n`)
        return null
      })
      proceed()
      gateway = createHttpGatewayProcess({ onModuleChildExit: services.moduleChildExitReporter.observe, onModuleRestartLimit: services.moduleChildExitReporter.observeRestartLimit, socketPath, port: Number(environment.BELLTEAM_WEB_PORT ?? 4180), appRoot,
        prepareRelease: bootstrap.prepareGatewayRelease ?? prepareGatewayRelease,
        adoptionPath: join(root, 'state/web-gateway-release.json') })
      await gateway.start(); proceed()
      // Recovery is admitted before ordinary dispatch; one slow seat must not keep dispatch or the listeners down.
      await contact('afterListenReady', AFTER_LISTEN_READY_MS); proceed()
      services.updateCenter.startNotifications()
      await services.processWaits.reconcileBoot(); services.processWaits.start()
      scheduler.start()
      retention.retention.start()
      selfTurns.start()
      seatTurns?.start()
      idleSessions?.start()
      services.runningExclusions?.start()
      services.seatApprovals?.start()
      services.seatEntries?.start()
      advance('STARTED')
    } catch (error) {
      if (error?.code === 'STARTUP_INTERRUPTED') throw error // stop() closes after its shutdown contact
      try { await close() }
      catch (cleanupError) { throw new AggregateError([error, cleanupError], 'APPLICATION_START_FAILED') }
      throw error
    }
  }
  // close() alone waits for open streams (the gateway's /api/events upstream) until the gateway ends them; the gateway now closes last, so end them here.
  const closeServer = server => new Promise((resolve, reject) => {
    server.close(error => {
      if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') reject(error)
      else resolve()
    })
    server.closeAllConnections?.()
  })
  let closing = null
  const close = () => {
    closing ??= (async () => {
      // Both close paths: no further startup step or remote seat bind/retry once disposal begins.
      advance('STOP'); services.remoteSeatListener?.close(); cliRegistration?.close()
      const errors = []
      const step = async stop => {
        const began = performance.now()
        const label = String(stop).replace(/^\(\) => /, '').slice(0, 60)
        // A step is never cut (stores, ledgers and receipts close inside them): one that is still running after 3 s only names itself.
        const timer = setTimeout(() => process.stderr.write(`BODY_STOP_PENDING ${label} ${describeHeld()}\n`), STOP_STEP_MS)
        try { await stop() } catch (error) { errors.push(error) } finally { clearTimeout(timer) }
        // The 30s docker stop grace once hid which step hangs; a slow step names itself in the log.
        const took = Math.round(performance.now() - began)
        if (took >= 200) process.stderr.write(`BODY_STOP_SLOW ${took}ms ${label}\n`)
      }
      for (const stop of [
        // No new chart sweep, deliver or refresh starts while the other steps run (body-shutdown.md C).
        () => services.lattice?.stop(),
        // First: live wait and schedule commands keep the event loop alive until SIGKILL (body-shutdown.md A1).
        () => scheduler.shutdownCommands(),
        () => quiesceEndpoint?.close(),
        () => services.directMessages?.stop(),
        () => services.backgroundSummary?.close(),
        () => services.moduleChildExitReporter.close(),
        () => olrwAuthCaller?.close(),
        () => services.updateCenter.close(),
        () => webGatewayControl.close(),
        () => retention.retention.close(), () => retentionDestinations.drive?.close(),
        () => scheduler.stop(), () => services.processWaits.stop(), () => services.runningExclusions?.stop(), () => services.seatClones?.close(), () => services.seatClonesModule?.close(), () => services.seatApprovals?.stop(), () => services.seatEntries?.close(), () => idleSessions?.stop(), () => selfTurns.stop(), () => seatTurns?.stop(),
        () => closeServer(server), () => closeServer(internalServer), () => closeServer(remoteSeatServer), () => services.userToolRelay?.closeAll(), () => mcpBridgeServer && closeServer(mcpBridgeServer), () => features.close(),
        // Before the providers they call (usage, diagnostics, native client) close.
        () => services.cookieExport?.stop(), () => services.browser?.close(),
        () => services.terminalKeyLoader?.stop(), () => services.credentialRefresh?.stop(), () => services.terminals?.close?.(),
        () => bootstrap.seatRuntime?.memoryModule?.close(),
        // body-shutdown.md A2: approval-box-extension and lattice call each other, so they close in this order; work-graph is independent.
        [[() => services.workGraphModule?.close()], [() => services.diagramViewModule?.close()], [() => services.approvals?.close(), () => services.approvalsModule?.close(), () => services.lattice?.close(), () => services.latticeModule?.close()]],
        // Writers stay open until here, so a turn that ended meanwhile is saved (message-receipt.md).
        () => services.directMessages?.close(), () => services.conversationAssembly?.close(), () => transport.close(), () => services.execution && transport.client.close(),
        // After transport, before the members and usage its calls need: its sockets answer as long as they did before.
        () => services.authMediationRelay?.close(), () => services.authMediationCallerSockets?.close(), () => services.authMediationModule?.close(),
        () => services.members?.close(), () => notifications.close(), () => services.homeFront?.stop(), () => services.usageAssembly?.close(), () => services.diagnosticsModule?.close(),
        // The public port (docker 18891 -> the gateway) answers until every other step is done: a swap's outage starts at the kill, not at SIGTERM.
        () => gateway?.close(),
        () => socketDirectory && rm(socketDirectory, { recursive: true, force: true }),
        // Last: a stall during shutdown is still written.
        () => stopStallWatch?.(),
      ]) {
        // An array is chains that run side by side, each in its own order.
        if (Array.isArray(stop)) await Promise.all(stop.map(async chain => { for (const item of chain) await step(item) }))
        else await step(stop)
      }
      if (errors.length) throw new AggregateError(errors, 'APPLICATION_CLOSE_FAILED')
    })()
    return closing
  }
  const start = () => (starting = run())
  // Signal path: no further startup step or dispatch, the execution contact persists its markers, then the same close.
  let stopping = null
  const stop = () => {
    stopping ??= (async () => {
      const interruptedPhase = phase === 'running' || phase === 'stopping' ? 'running' : 'starting'
      advance('STOP'); services.remoteSeatListener?.close(); cliRegistration?.close()
      interrupt()
      await contact('onShutdownSignal', SHUTDOWN_SIGNAL_MS, { phase: interruptedPhase })
      await starting?.catch(() => {})
      await close()
    })()
    return stopping
  }
  return { services, features, server, internalServer, remoteSeatServer, mcpBridgeServer, get gateway() { return gateway }, start, stop, close }
}
