import { normalizeMembersError } from './members/errors.mjs'
import { join } from 'node:path'
import { createMembersProcess } from './members-process.mjs'
import { createMembersFacade } from './members-facade.mjs'
import { createMembersProjection } from './members-projection.mjs'
import { createMembersRuntimeEffects, MEMBERS_RUNTIME_EFFECT_METHODS } from './members-runtime-effects.mjs'
import { validateMembersEffect, validateMembersEffectResult } from './members/protocol.mjs'
import { MEMBER_HARNESSES } from './members/harnesses.mjs'
import { TERMINALS_UNAVAILABLE } from './http-terminals-api.mjs'

export async function syncMembersDocs(terminals, { botId, from, to }) {
  if (typeof terminals?.docs?.sync !== 'function') throw TERMINALS_UNAVAILABLE()
  const receipt = await terminals.docs.sync({ botId, from, to })
  const result = {
    botId: receipt.botId, from: receipt.from, to: receipt.to,
    observedAt: receipt.observedAt, reason: receipt.reason,
  }
  for (const field of ['action', 'sourceExists', 'sourceFiles', 'skipped', 'written', 'same', 'conflicts'])
    if (Object.hasOwn(receipt, field)) result[field] = receipt[field]
  return result
}

export async function writeMembersProjectInstructions(terminals, { terminalId, botId, body }) {
  if (typeof terminals?.project?.writeInstructions !== 'function') throw TERMINALS_UNAVAILABLE()
  const receipt = await terminals.project.writeInstructions({ terminalId, botId, body })
  const result = { terminalId: receipt.terminalId, botId: receipt.botId, observedAt: receipt.observedAt, reason: receipt.reason }
  for (const field of ['action', 'bytes']) if (Object.hasOwn(receipt, field)) result[field] = receipt[field]
  return result
}

export function createMembersAssembly({ root, seatRuntime, aiterm, settings, models, membersAdmission,
  membersAuthorization, diagnostics, dependencies, exchangeMutex, onModuleChildExit, onModuleRestartLimit, onState = () => {}, createProcess = createMembersProcess }) {
  const listeners = new Set()
  const emit = change => { for (const listener of listeners) listener(change) }
  const notify = () => emit({ all: true, topics: ['bots', 'owner', 'schedules'], botIds: [], roomIds: [] })
  const projection = createMembersProjection({ onChange: notify })
  let facade, unwatchWorkspaceRoot, workspaceRefreshAfterReady = false
  const onEffect = async (method, params, context) => {
    if (context.membersReadPin) {
      const pin = membersAdmission.assertReadPin(context.membersReadPin, { generation: context.generation })
      const roomRead = pin.method === 'schedules.list' && method === 'room.schedules.list'
      const workspaceRead = (pin.method === 'profiles.read' || pin.method === 'profile.read') && method === 'terminals.workspaceRoot'
      if (!roomRead && !workspaceRead) throw Object.assign(new Error('MEMBERS_EFFECT_UNSUPPORTED'), { code: 'MEMBERS_EFFECT_UNSUPPORTED', status: 503 })
    } else membersAdmission.assertLease(context.membersLease, { generation: context.generation })
    const { generation, leaseId, rootId, ownerWrite, continuation } = context
    validateMembersEffect(method, params, { generation, leaseId, rootId, ownerWrite, continuation })
    let value
    if (MEMBERS_RUNTIME_EFFECT_METHODS.includes(method)) value = await createMembersRuntimeEffects({ seatRuntime, aiterm,
      readCurrentBotIds: captured => facade.readCurrentBotIds(captured), callBridge: () => settings.configuration('callBridge') })(method, params, context)
    else {
      const { rooms, assets } = dependencies()
      switch (method) {
        case 'schedules.currentTurn': value = dependencies().scheduleTurns.currentTurn(params.botId); break
        // a164: the child removed a connected schedule; only the parent calls Lattice (lattice README L21). Idempotent in Lattice.
        case 'schedules.connectionRemoved': await dependencies().scheduler.releaseConnection(params.botId, params.schedule, context.operationContext, params.removedBy); break
        case 'models.read': value = await models.forHarness(params.harness); break
        // gw10a: a published members child cannot see this Body's developer profile; it asks only for a gemini-web input.
        case 'harnesses.read': value = { harnesses: [...MEMBER_HARNESSES] }; break
        // S5 (remote-seat.md): no terminals core, or a core without folder, answers null = not checked.
        // os only when not macos: an older members child still reads macOS terminals; Windows/Linux need the members OS rule LIVE first.
        case 'terminals.read': { const terminal = await dependencies().terminals?.registry.get(params.terminalId); value = terminal ? { user: terminal.user, ...(terminal.os && terminal.os !== 'macos' ? { os: terminal.os } : {}) } : null; break }
        case 'terminals.workspaceRoot': {
          const terminal = await dependencies().terminals?.registry.get(params.terminalId)
          value = terminal?.workspaceRoot ?? null
          break
        }
        case 'terminals.workspace': {
          const terminals = dependencies().terminals
          if (typeof terminals?.workspace !== 'function') throw TERMINALS_UNAVAILABLE()
          const { terminalId, observedAt, workspaceRoot, reason, action, botDir } = await terminals.workspace(params)
          value = { terminalId, observedAt, workspaceRoot, reason,
            ...(action === undefined ? {} : { action }), ...(botDir === undefined ? {} : { botDir }) }
          break
        }
        case 'terminals.project.writeInstructions': value = await writeMembersProjectInstructions(dependencies().terminals, params); break
        case 'terminals.docs.sync': value = await syncMembersDocs(dependencies().terminals, params); break
        case 'terminals.folder': {
          const core = dependencies().terminals
          if (typeof core?.folder !== 'function') { value = null; break }
          try { value = await core.folder(params) } catch (error) {
            if (error?.code === 'INVALID_PATH') throw Object.assign(new Error('BOT_PROJECT_ROOT_INVALID'), { code: 'BOT_PROJECT_ROOT_INVALID', status: 400 })
            throw error
          }
          break
        }
        case 'assets.prepareBotAssetRemoval': value = await assets.prepareBotAssetRemoval(params.botId, context.operationContext); break
        case 'assets.cancelBotAssetRemoval': value = assets.cancelBotAssetRemoval(params.botId, params.lease, params.state, context.operationContext); break
        case 'room.schedules.list': value = await rooms.listSchedules(params.roomId, context.operationContext); break
        case 'room.schedules.set': value = await rooms.setSchedule(params.roomId, params.input, context.operationContext); break
        case 'room.schedules.remove': value = await rooms.removeSchedule(params.roomId, params.scheduleId, context.operationContext); break
        case 'room.schedules.claimDue': case 'room.schedules.skipDue': {
          const { roomId, ...input } = params
          value = await rooms[method.endsWith('claimDue') ? 'claimDue' : 'skipDue']({ roomId, ...input }, context.operationContext); break
        }
        default: throw Object.assign(new Error('MEMBERS_EFFECT_UNSUPPORTED'), { code: 'MEMBERS_EFFECT_UNSUPPORTED', status: 503 })
      }
    }
    validateMembersEffectResult(method, value)
    return value
  }
  const controller = createProcess({ root, membersAdmission, exchangeMutex, onModuleChildExit, onModuleRestartLimit, onEffect: async (...args) => {
    try {
      const conversation = dependencies().conversationAssembly
      const [method, params, context] = args
      if (!conversation || !(method.startsWith('assets.') || method.startsWith('room.') || method === 'schedules.connectionRemoved')) return await onEffect(...args)
      const run = operationContext => onEffect(method, params, { ...context, operationContext })
      // The release's failure notice is sent from "scheduler"; in the removing Bot's own actor scope it is refused and lost.
      return await conversation.memberEffect(context, method !== 'schedules.connectionRemoved' ? run
        : operationContext => conversation.run({ kind: 'scheduler' }, () => run(operationContext), { operationContext }))
    } catch (error) { throw normalizeMembersError(error) }
  },
    onGeneration: generation => { projection.begin(generation); workspaceRefreshAfterReady = true },
    onProjection: (record, context) => projection.accept(record, context),
    onDiagnostic: report => diagnostics.record(report),
    // a153: a planned quiesce keeps the old child's roster and any snapshot it is still sending (quiesce lets in-flight work finish);
    // clearing `pending` there made that read fail 503 MEMBERS_PROJECTION_INVALID. `begin()` resets the view for the next child.
    onState: state => {
      if (!state.available && state.phase !== 'quiescing') { projection.unavailable(); notify() }
      if (state.available && unwatchWorkspaceRoot && workspaceRefreshAfterReady) {
        workspaceRefreshAfterReady = false
        void refreshTerminalWorkspace()
      }
      onState(state)
    },
    authorizeOwner: (method, authorization) => membersAuthorization.authorizeOwner(method, authorization),
  })
  facade = createMembersFacade({ request: (method, params, options) => dependencies().conversationAssembly?.memberRequest(method, params, options, (...args) => controller.request(...args)) ?? controller.request(method, params, options), callback: (...args) => controller.callback(...args), admission: membersAdmission, projection, notify: emit })
  Object.defineProperty(facade.bots, 'size', { get: () => [...facade.bots.keys()].length })
  facade.bots.projectPath = id => {
    if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(id)) throw new Error('BOT_ID_INVALID')
    return join(root, 'bots', id)
  }
  // a164: members saves a schedule with `connect`; the parent adds the Lattice 接続 (lattice README L21, integration/routing-decide-wiring.md).
  // Lattice can refuse the add (connection check), and a saved `connect` cannot be taken off again: an update adds BEFORE it saves,
  // a new schedule saves first (the id comes from the save) and is removed on a refusal. A connected one is never added again
  // (Lattice REOPENS a settled 接続; the registry refuses a changed `connect`). No scheduler yet (startup window): refuse BEFORE the save.
  const saveSchedule = facade.bots.setSchedule
  const connectFailed = (reason, next) => Object.assign(new Error(`SCHEDULE_CONNECT_FAILED: ${reason}${next ? `. ${next}` : ''}`),
    { code: 'SCHEDULE_CONNECT_FAILED', status: 502, ...(next && { next_action: next }) })
  facade.bots.setSchedule = async (botId, input, context) => {
    if (!input?.connect) return saveSchedule(botId, input, context)
    const scheduler = dependencies().scheduler
    if (!scheduler) throw connectFailed('LATTICE_UNAVAILABLE')
    const stored = input.id ? (await facade.bots.listSchedules(botId, context)).find(item => item.id === input.id) : null
    // Unknown id: the save refuses it. Already connected: the save keeps or refuses the `connect`.
    if (input.id && (!stored || stored.connect != null)) return saveSchedule(botId, input, context)
    const lattice = (scheduleId, { project, plan, task }, verb, reason) => scheduler.runLattice(botId, project,
      ['todo', 'connect', 'condition', verb, '--plan', plan, '--task', task, '--to', `schedule:${scheduleId}`, '--reason', reason])
    // Never the command: Lattice records the reason and sends it to the decision provider.
    const add = (scheduleId, connect, name) => lattice(scheduleId, connect, 'add', name?.trim() || 'command schedule')
    const refusal = added => connectFailed(added.reason, added.value?.result?.next_action ?? added.value?.result?.detail?.next_action)
    const unknown = (added, scheduleId) => connectFailed(`${added.reason} (connection unknown, schedule:${scheduleId} retained)`)
    if (input.id) {
      const added = await add(input.id, input.connect, typeof input.name === 'string' && input.name.trim() ? input.name : stored.name)
      if (!added.ok && added.outcome === 'not_accepted') throw refusal(added)
      let schedule
      try { schedule = await saveSchedule(botId, input, context) } catch (error) {
        await lattice(input.id, input.connect, 'remove', 'schedule not saved')
        throw error
      }
      if (!added.ok) throw unknown(added, input.id)
      return schedule
    }
    const schedule = await saveSchedule(botId, input, context)
    if (!schedule?.connect) return schedule
    const added = await add(schedule.id, schedule.connect, schedule.name)
    if (added.ok) return schedule
    if (added.outcome !== 'not_accepted') throw unknown(added, schedule.id)
    await facade.bots.removeSchedule(botId, schedule.id, context)
    throw refusal(added)
  }
  facade.bots.watch = listener => { listeners.add(listener); return () => listeners.delete(listener) }
  function refreshTerminalWorkspace(terminalId) {
    const affected = [...projection.values()].some(bot => bot.terminalId && (terminalId === undefined || terminalId === bot.terminalId))
    if (!affected) return
    projection.invalidate()
    return facade.bots.refresh().catch(() => {})
  }
  function watchTerminalWorkspaces(terminals) {
    unwatchWorkspaceRoot?.()
    unwatchWorkspaceRoot = terminals?.watchWorkspaceRoot?.(({ terminalId }) => refreshTerminalWorkspace(terminalId))
    if (!unwatchWorkspaceRoot) return
    workspaceRefreshAfterReady = false
    return refreshTerminalWorkspace()
  }
  function close() {
    unwatchWorkspaceRoot?.()
    unwatchWorkspaceRoot = undefined
    return controller.close()
  }
  return { ...facade, controller, projection, watchTerminalWorkspaces, close }
}
