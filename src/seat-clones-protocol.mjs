// Private IPC of the seat-clones child (docs/architecture/modules/seat-clones/README.md §1 "Child hosting").
export const SEAT_CLONES_PROTOCOL_VERSION = 1
export const SEAT_CLONES_STATE_COMPATIBILITY = Object.freeze({ state: 'seat-clones-v1' })
export const SEAT_CLONES_METHODS = Object.freeze(['held', 'dispatch', 'launch', 'leaseOf', 'bind', 'confirm', 'unbind', 'tick', 'onCloneTurn',
  'stopAll', 'resumeAll', 'stopBot', 'releaseBot', 'removeBot', 'resolveSession', 'resolveTarget', 'listActive', 'onCloneWords'])
export const SEAT_CLONES_EFFECTS = Object.freeze(['member.bot', 'member.cancelClone', 'lattice.taskStates', 'lattice.taskNote', 'lattice.taskStart', 'lattice.taskRelease',
  'lattice.taskCreateAdhoc', 'lattice.taskArchiveAdhoc', 'execution.runClone', 'execution.sendClone',
  'execution.cloneStatus', 'execution.stopClone', 'conversation.releaseCloneDeliveries', 'conversation.deliverCloneReport', 'conversation.returnOffloadedDm',
  'workspace.createWorkspace', 'workspace.capture', 'workspace.integrate', 'workspace.cleanup', 'workspace.remove', 'workspace.captureReadOnly', 'workspace.recycle', 'workspace.probe', 'workspace.reclaim', 'workspace.list', 'observe.activeCounts', 'conversation.recordCloneTurn'])
export const seatClonesError = (code, status = 400) => Object.assign(new Error(code), { code, status, outcome: 'not_accepted' })
export const seatClonesObject = (value, required, optional = []) => value && typeof value === 'object' && !Array.isArray(value)
  && required.every(key => Object.hasOwn(value, key)) && Object.keys(value).every(key => required.includes(key) || optional.includes(key))
export const validSeatClonesGeneration = value => typeof value === 'string' && value.length > 0 && value.length <= 128 && !/[\s\0]/u.test(value)
const plain = value => value && typeof value === 'object' && !Array.isArray(value)
const need = (condition, code = 'SEAT_CLONES_IPC_INVALID') => { if (!condition) throw seatClonesError(code, 503) }

export function validateSeatClonesRequest(method, params, context) {
  need(seatClonesObject(context, ['generation']) && validSeatClonesGeneration(context.generation), 'SEAT_CLONES_INVALID')
  need(SEAT_CLONES_METHODS.includes(method) && plain(params), 'SEAT_CLONES_INVALID')
}
export function validateSeatClonesEffect(method, params) { need(SEAT_CLONES_EFFECTS.includes(method) && plain(params)) }
export function validateSeatClonesEffectResult(value) {
  need(value?.ok === true ? Object.hasOwn(value, 'value') : value?.ok === false && plain(value.error))
}
export function assertSeatClonesStateCompatibility(value) {
  if (!seatClonesObject(value, Object.keys(SEAT_CLONES_STATE_COMPATIBILITY))
    || Object.entries(SEAT_CLONES_STATE_COMPATIBILITY).some(([key, expected]) => value[key] !== expected))
    throw seatClonesError('SEAT_CLONES_STATE_INCOMPATIBLE', 503)
}
export function validateSeatClonesControl(method, params) {
  need(['initialize', 'resume', 'quiesce', 'exit'].includes(method), 'SEAT_CLONES_CONTROL_INVALID')
  need(method === 'initialize'
    ? seatClonesObject(params, ['generation', 'mode', 'paused']) && validSeatClonesGeneration(params.generation)
      && ['bootstrap', 'restore'].includes(params.mode) && typeof params.paused === 'boolean'
    : seatClonesObject(params, []), 'SEAT_CLONES_CONTROL_INVALID')
}
export function validateSeatClonesControlResult(method, value) {
  if (method === 'initialize') {
    need(seatClonesObject(value, ['stateCompatibility']))
    assertSeatClonesStateCompatibility(value.stateCompatibility)
  } else need(method === 'quiesce' ? seatClonesObject(value, ['quiesced']) && typeof value.quiesced === 'boolean'
    : method === 'resume' ? seatClonesObject(value, ['resumed']) && value.resumed === true
      : method === 'exit' && seatClonesObject(value, ['closed']) && value.closed === true)
}
export function validateSeatClonesReady(value) {
  need(seatClonesObject(value, ['versionId', 'protocolVersion', 'stateCompatibility'])
    && (value.versionId === null || /^[a-f0-9]{64}$/u.test(value.versionId)) && value.protocolVersion === SEAT_CLONES_PROTOCOL_VERSION,
  'SEAT_CLONES_READY_INVALID')
  assertSeatClonesStateCompatibility(value.stateCompatibility)
}
