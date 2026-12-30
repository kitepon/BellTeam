import { EXECUTION_METHODS } from './execution-dispatcher.mjs'
import { updateHoldError } from './update-hold.mjs'
import { watchCurrentTurn } from './current-work.mjs'

const failure = code => Object.assign(new Error(code), { code, status: 503, effect: 'not_started' })

// Only these fixed parent callers cross into the current host engine.
// Input methods are refused while a body update hold exists, also for a selected engine without its own gate.
const INPUT_METHODS = new Set(['transport.turn', 'transport.notify', 'transport.notifyReport', 'transport.forkInquiry', 'transport.runClone', 'transport.sendClone'])

export function createExecutionFacade({ getController, client, membersAdmission, requestStop, watchQueue, hold = null }) {
  if (typeof getController !== 'function' || !client || !membersAdmission
    || typeof requestStop !== 'function' || typeof watchQueue !== 'function') throw failure('EXECUTION_FACADE_OPTIONS_INVALID')
  const current = () => {
    const controller = getController()
    if (!controller || !['dispatch', 'project', 'close'].every(method => typeof controller[method] === 'function'))
      throw failure('EXECUTION_NOT_ACCEPTING')
    return controller
  }
  const result = { transport: { client, membersAdmission, requestStop, watchQueue }, administration: {}, goals: {}, accounts: {} }
  for (const method of EXECUTION_METHODS.project) {
    const [owner, name] = method.split('.')
    result[owner][name] = (...args) => current().project({ method, args })
  }
  for (const method of EXECUTION_METHODS.dispatch) {
    const [owner, name] = method.split('.')
    result[owner][name] = (...args) => {
      if (hold?.held && INPUT_METHODS.has(method)) return Promise.reject(updateHoldError())
      try { return current().dispatch({ method, args }) } catch (error) { return Promise.reject(error) }
    }
  }
  // a71 (current-work.md): a schedule never makes a Bot read working; currentTurn stays native for after_turn.
  // a41: own work (a process its CLI started, a pending subagent result) also reads working. An older engine without
  // transport.ownWork refuses the method: that is "not supplied", never an error for the caller.
  const own = botId => {
    try { const value = current().project({ method: 'transport.ownWork', args: [botId] }); return typeof value?.kind === 'string' ? value : null }
    catch { return null }
  }
  // current-work.md "reason" (a41 PR 3): why a working Bot counts as working, by the fixed order turn, own work.
  const iso = at => typeof at === 'string' && Number.isFinite(Date.parse(at)) ? new Date(at).toISOString() : null
  const turnSince = botId => {
    try { return iso(current().project({ method: 'transport.currentTurn', args: [botId, { startedAt: true }] })?.startedAt) }
    catch { return null }
  }
  const work = result.transport.currentWork
  result.transport.currentWork = bot => {
    const value = work(bot)
    if (!bot || !value) return value
    // The engine's one judgment (runningState) may say working because of own work or a followed turn, not only a native turn: name the first of turn, own work.
    if (value.state === 'working') {
      const native = (() => { try { return current().project({ method: 'transport.currentTurn', args: [bot.id] })?.state } catch { return null } })()
      const owned = native === 'working' ? null : own(bot.id)
      return { ...value, reason: owned ? { kind: owned.kind, detail: owned.detail ?? null, since: iso(owned.since) } : { kind: 'turn', detail: null, since: turnSince(bot.id) } }
    }
    // An older engine (no runningState) leaves own work to this wrapper.
    const owned = value.state === 'idle' ? own(bot.id) : null
    return owned ? { ...value, state: 'working', reason: { kind: owned.kind, detail: owned.detail ?? null, since: iso(owned.since) } } : value
  }
  // a485: a turn BellTeam started or follows is running at once; the native read only shows it a read cycle later (24 s at the worst seen, Mint 11/21).
  // Only `false` counts: an older engine or a failed call says nothing.
  const busy = botId => { try { return current().project({ method: 'transport.isIdle', args: [botId] }) === false } catch { return false } }
  const legacyRunningState = botId => {
    const state = current().project({ method: 'transport.currentTurn', args: [botId] })?.state
    return state === 'working' ? state : state === 'idle' && own(botId) || busy(botId) ? 'working' : state
  }
  // one-running-judgment: the engine decides "is this seat working" (AitermTransport.runningState); this formula stays only for an older engine that does not supply the method.
  result.transport.runningState = botId => {
    let judged = null
    try { judged = current().project({ method: 'transport.runningState', args: [botId] }) } catch { /* older engine: not supplied */ }
    return typeof judged === 'string' ? judged : legacyRunningState(botId)
  }
  // current-work.md "Last turn end": epoch ms of the seat's last transition out of working, or null (older engine, mid-exchange, never ended since start): the nudge cooldown then fails open.
  result.transport.lastTurnEndedAt = botId => {
    try { const at = current().project({ method: 'transport.lastTurnEndedAt', args: [botId] }); return Number.isFinite(at) ? at : null } catch { return null }
  }
  // limit-wait.md: null = not waiting for a limit, or an older engine.
  result.transport.limitWait = botId => {
    try { return current().project({ method: 'transport.limitWait', args: [botId] }) ?? null } catch { return null }
  }
  // current-work.md "Working since": epoch ms the seat entered working, or null (not working, older engine): the clone grace then fails open.
  result.transport.workingSince = botId => {
    try { const at = current().project({ method: 'transport.workingSince', args: [botId] }); return Number.isFinite(at) && at >= 0 ? at : null } catch { return null }
  }
  // after_turn (current-work.md): every currentTurn change per listener, over the exchange-surviving queue stream.
  result.transport.watchCurrentTurn = listener => watchCurrentTurn(watchQueue,
    botId => current().project({ method: 'transport.currentTurn', args: [botId, { startedAt: true }] }), listener)
  // harness-accounts.md: registry changes arrive on the exchange-surviving queue stream as topic 'accounts'.
  result.accounts.watch = listener => watchQueue(change => {
    if (change?.topics?.includes('accounts')) { try { listener() } catch {} }
  })
  result.transport.close = () => {
    try { return current().close() } catch (error) { return Promise.reject(error) }
  }
  for (const part of Object.values(result)) Object.freeze(part)
  return Object.freeze(result)
}
