import { SEAT_CLONES_STATE_COMPATIBILITY, seatClonesError } from './seat-clones-protocol.mjs'

const STATUS = { CLONE_NOT_FOUND: 404, CLONE_NOT_OWNED: 403, CLONE_ACK_STATE_INVALID: 409, TASK_LEASED_TO_CLONE: 409, CLONE_NOT_RUNNING: 409, CLONE_RECURSION_REFUSED: 403, CLONE_LAUNCH_INVALID: 400, BOT_NOT_FOUND: 404, TASK_NOT_STARTABLE: 409 }
const CALLS = {
  held: (m, p) => m.held(p), dispatch: (m, p) => m.dispatch(p), launch: (m, p) => m.launch(p), leaseOf: (m, p) => m.leaseOf(p), bind: (m, p) => m.bind(p),
  confirm: (m, p) => m.confirm(p), unbind: (m, p) => m.unbind(p), tick: m => m.tick(), onCloneTurn: (m, p) => m.onCloneTurn(p), onCloneWords: (m, p) => m.onCloneWords(p),
  stopAll: m => m.stopAll(), resumeAll: m => m.resumeAll(),
  stopBot: (m, p) => m.stopBot(p.botId, { forRemoval: p.forRemoval === true }), releaseBot: (m, p) => m.releaseBot(p.botId),
  removeBot: (m, p) => m.removeBot(p.botId), resolveSession: (m, p) => m.resolveSession(p),
  resolveTarget: (m, p) => m.resolveTarget(p.botId, p.cloneId), listActive: (m, p) => m.listActive(p.botId),
}

// createManager({paused, effect}) builds the single state owner at initialize, with AiControl's pause value.
export function createSeatClonesDispatcher({ createManager }) {
  let manager = null, exiting = false, quiesced = false
  const active = new Set()
  const drain = async () => {
    while (active.size) await Promise.allSettled([...active])
    await manager?.settled()
  }
  const dispatch = (method, params) => {
    if (!manager || exiting) return Promise.reject(seatClonesError('SEAT_CLONES_UNAVAILABLE', 503))
    quiesced = false
    const task = (async () => {
      try { return await CALLS[method](manager, params) ?? null }
      catch (error) {
        // Only the code crosses the IPC.
        const code = /^[A-Z][A-Z0-9_]{0,99}$/u.test(error?.code ?? '') ? error.code : 'SEAT_CLONES_OPERATION_FAILED'
        throw Object.assign(new Error(code), { code, status: STATUS[code] ?? 503 })
      }
    })()
    active.add(task)
    void task.then(() => active.delete(task), () => active.delete(task))
    return task
  }
  const control = async (method, params, effect) => {
    if (exiting) throw seatClonesError('SEAT_CLONES_CONTROL_INVALID')
    if (method === 'initialize') {
      if (manager) throw seatClonesError('SEAT_CLONES_CONTROL_INVALID')
      manager = await createManager({ paused: params.paused, effect })
      return { stateCompatibility: SEAT_CLONES_STATE_COMPATIBILITY }
    }
    if (!manager) throw seatClonesError('SEAT_CLONES_CONTROL_INVALID')
    if (method === 'resume') { quiesced = false; manager.startObserving(); return { resumed: true } }
    if (method === 'quiesce') { manager.stopTimers?.(); await drain(); quiesced = true; return { quiesced: true } }
    if (!quiesced || active.size) throw seatClonesError('SEAT_CLONES_NOT_QUIESCED', 503)
    exiting = true
    return { closed: true }
  }
  const disconnect = async () => { exiting = true; manager?.stopTimers?.(); await drain().catch(() => {}) }
  return { dispatch, control, disconnect }
}
