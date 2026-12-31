// Body side of the seat-clones child (docs/architecture/modules/seat-clones/README.md §1 "Child hosting", SC7).
import { fileURLToPath } from 'node:url'
import * as workspaces from './seat-clones/workspace.mjs'

const WORKSPACE_CLI = fileURLToPath(new URL('./seat-clones/workspace-cli.mjs', import.meta.url))
const CLONE_DIR = /^(.+)\/work\/\.clones\/[0-9a-f]{12}$/u
export const SWEEP_MS = 60_000
const fail = (code, status = 503) => Object.assign(new Error(code), { code, status })

// Workspace operations run as the seat user in the Bot project; without a seat runtime (dev, tests) they run here.
export function createCloneWorkspacePort({ bots, runnerFor = null }) {
  // One operation per clone folder at a time: an effect timeout or child restart does not stop the seat command.
  const tails = new Map()
  const run = async (op, cloneDir, input = {}) => {
    const project = CLONE_DIR.exec(cloneDir ?? '')?.[1]
    // Named protection: wrong target. Only a clone folder of a registered Bot is ever written or removed.
    if (!project || ![...bots.values()].some(bot => bot.project === project)) throw fail('CLONE_WORKSPACE_INVALID', 400)
    if (!runnerFor) {
      return op === 'createWorkspace' ? workspaces.createWorkspace(cloneDir, input.taskText)
        : workspaces[op](cloneDir, input.options)
    }
    const { stdout } = await runnerFor(project)(process.execPath, [WORKSPACE_CLI, op, cloneDir], { input: JSON.stringify(input) })
    const answer = JSON.parse(stdout)
    if (!answer.ok) throw Object.assign(new Error(answer.message), { code: answer.code, status: 503 })
    return answer.value
  }
  return (op, cloneDir, input = {}) => {
    const key = JSON.stringify([op, input]), last = tails.get(cloneDir)
    if (last?.key === key) return last.done // the same call again joins the running one
    const entry = { key, done: (last?.done.catch(() => {}) ?? Promise.resolve()).then(() => run(op, cloneDir, input)) }
    tails.set(cloneDir, entry)
    const drop = () => { if (tails.get(cloneDir) === entry) tails.delete(cloneDir) }
    entry.done.then(drop, drop)
    return entry.done
  }
}

// SC6: the last counts the child published, display only. A child restart keeps them until the new child publishes.
export function createActiveCounts({ report = () => {} } = {}) {
  let counts = {}, addressable = {}
  const listeners = new Set()
  return {
    replace({ counts: next = {}, addressable: listed = {} }) {
      const changed = [...new Set([...Object.keys(counts), ...Object.keys(next), ...Object.keys(addressable), ...Object.keys(listed)])]
        .filter(botId => counts[botId] !== next[botId] || JSON.stringify(addressable[botId]) !== JSON.stringify(listed[botId]))
      counts = { ...next }
      addressable = { ...listed }
      if (!changed.length) return
      for (const listener of listeners) {
        try { listener(changed) } catch (error) { report(error) }
      }
    },
    read: () => ({ ...counts }),
    addressable: () => ({ ...addressable }),
    watch(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
  }
}

export function createSeatClonesEffects({ bots, transport, lattice, processWaits, conversation, workspace, activeCounts = null }) {
  const botOf = async id => {
    await (bots.readCached ?? bots.refresh)?.call(bots)
    return bots.get(id) ?? null
  }
  // The child keeps only a few Bot fields; execution gets the registry's current record.
  const current = async target => ({ ...target, bot: await botOf(target.bot.id) ?? target.bot })
  const need = port => { if (!port) throw fail('SEAT_CLONES_NEIGHBOR_UNAVAILABLE'); return port }
  const effects = {
    'member.bot': ({ botId }) => botOf(botId),
    'observe.activeCounts': published => need(activeCounts).replace(published),
    'conversation.recordCloneTurn': ({ botId, input }) => need(conversation.recordCloneTurn && conversation).recordCloneTurn(botId, input),
    'member.cancelClone': input => need(processWaits()).cancelClone(input),
    'lattice.taskStates': input => need(lattice()).tasksState(input),
    'lattice.taskNote': input => need(lattice()).tasksNote(input),
    'lattice.taskStart': input => need(lattice()).tasksStart(input),
    'lattice.taskRelease': input => need(lattice()).tasksRelease(input),
    'execution.runClone': async ({ input }) => transport.runClone(await current(input)),
    'execution.sendClone': ({ sessionName, message, options }) => transport.sendClone(sessionName, message, options),
    'execution.cloneStatus': async ({ target }) => transport.cloneStatus(await current(target)),
    'execution.stopClone': async ({ target, options }) => transport.stopClone(await current(target), options),
    'conversation.releaseCloneDeliveries': ({ botId, cloneId }) => conversation.releaseCloneDeliveries(botId, cloneId),
    'workspace.createWorkspace': ({ cloneDir, taskText }) => workspace('createWorkspace', cloneDir, { taskText }),
    'workspace.capture': ({ cloneDir }) => workspace('capture', cloneDir),
    'workspace.integrate': ({ cloneDir, options }) => workspace('integrate', cloneDir, { options }),
    'workspace.cleanup': ({ cloneDir, options }) => workspace('cleanup', cloneDir, { options }),
    'workspace.remove': ({ cloneDir }) => workspace('remove', cloneDir),
    'workspace.captureReadOnly': ({ cloneDir }) => workspace('captureReadOnly', cloneDir),
    'workspace.recycle': ({ cloneDir, options }) => workspace('recycle', cloneDir, { options }),
  }
  return async (method, params) => effects[method](params)
}

// The port every neighbor uses. A child that is starting or restarting rejects; it never reads as absent.
export function createSeatClonesFacade({ controller, transport, engine = () => 'builtin', paused = () => false, report = () => {}, setTimer = setInterval, clearTimer = clearInterval, activeCounts = createActiveCounts({ report }) }) {
  const call = async (method, params = {}) => {
    try { return await controller.request(method, params) }
    catch (error) {
      // Not reached the child: the one code the lattice and seat entrances know.
      if (!/^SEAT_CLONES_(NOT_ACCEPTING|NOT_ACCEPTED|IPC_DISCONNECTED)$/u.test(error?.code)) throw error
      throw fail('SEAT_CLONES_UNAVAILABLE')
    }
  }
  // AiControl owns the pause; a failed resumeAll is retried while it stays enabled.
  let resumeOwed = false, watched = null, heard = null, timer = null, sweeping = false
  const resumeAll = async () => {
    try { await call('resumeAll'); resumeOwed = false }
    catch (error) { resumeOwed = true; throw error }
  }
  const watchTurns = async () => {
    // A listener lives in one engine generation, so a swapped engine is watched again.
    const current = engine()
    if (current === null || current === watched) return
    watched = current
    try { await transport.onCloneTurn(turn => { void call('onCloneTurn', turn).catch(report) }) }
    catch (error) { watched = null; throw error }
  }
  // An engine without clone words yet records answers only.
  const watchWords = async () => {
    const current = engine()
    if (current === null || current === heard) return
    heard = current
    try { await transport.onCloneWords?.(words => { void call('onCloneWords', words).catch(report) }) }
    catch (error) { heard = null; throw error }
  }
  const sweep = async () => {
    if (sweeping) return
    sweeping = true
    try {
      if (engine() === null) return
      await watchTurns().catch(report)
      await watchWords().catch(report)
      if (resumeOwed && !paused()) await resumeAll()
      await call('tick')
    } catch (error) { report(error) }
    finally { sweeping = false }
  }
  const facade = {
    // Without a clone-capable engine the leases still hold; nothing new is offered or started.
    held: async input => { const value = await call('held', input); return engine() === null ? { ...value, openKeys: [] } : value },
    dispatch: async input => engine() === null ? { spawnedCloneId: null } : call('dispatch', input),
    leaseOf: input => call('leaseOf', input),
    bind: input => call('bind', input),
    confirm: input => call('confirm', input),
    unbind: input => call('unbind', input),
    resolveSession: input => call('resolveSession', input),
    resolveTarget: (botId, cloneId) => call('resolveTarget', { botId, cloneId }),
    listActive: botId => call('listActive', { botId }),
    stopAll: () => { resumeOwed = false; return call('stopAll') },
    resumeAll,
    async stopBot(botId, { removal = false } = {}) {
      const { unconfirmedBotIds, commandsConfirmed } = await call('stopBot', { botId, forRemoval: removal })
      return { unconfirmedCloneSessions: unconfirmedBotIds.includes(botId) ? [botId] : [], commandsConfirmed }
    },
    abortBotRemoval: botId => call('releaseBot', { botId }),
    removeBot: botId => call('removeBot', { botId }),
    sweep,
    activeCounts: () => activeCounts.read(),
    addressableClones: () => activeCounts.addressable(),
    watchActiveCounts: listener => activeCounts.watch(listener),
    start() {
      if (timer) return
      void watchTurns().catch(report)
      void watchWords().catch(report)
      timer = setTimer(() => { void sweep() }, SWEEP_MS)
      timer?.unref?.()
    },
    close() { clearTimer(timer); timer = null },
  }
  return facade
}
