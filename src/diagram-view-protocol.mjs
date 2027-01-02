// Messages between the body and the diagram-view child. The wire format of the apps is docs/architecture/modules/diagram-view/app-contract.md.
export const DIAGRAM_VIEW_PROTOCOL_VERSION = 1
export const DIAGRAM_VIEW_STATE_COMPATIBILITY = Object.freeze({ state: 'none' })
export const DIAGRAM_VIEW_METHODS = Object.freeze(['snapshot', 'refresh'])
export const DIAGRAM_VIEW_EFFECTS = Object.freeze(['diagrams.feed'])
// Views of one chart rendered in one call.
export const DIAGRAM_VIEW_BATCH = 8
export const DIAGRAM_VIEW_PROJECT_ID = /^[a-z0-9][a-z0-9-]{0,62}$/u
export const DIAGRAM_VIEW_DIAGRAM_ID = /^[\w.:-]{1,200}$/u
export const DIAGRAM_VIEW_TASK_ID = /^[\w.-]{1,128}\/[\w.-]{1,128}$/u
export const diagramViewError = (code, status = 400) => Object.assign(new Error(code), { code, status, outcome: 'not_accepted' })
export const diagramViewObject = (value, required, optional = []) => value && typeof value === 'object' && !Array.isArray(value)
  && required.every(key => Object.hasOwn(value, key)) && Object.keys(value).every(key => required.includes(key) || optional.includes(key))
export const validDiagramViewGeneration = value => typeof value === 'string' && value.length > 0 && value.length <= 128 && !/[\s\0]/u.test(value)
const str = value => typeof value === 'string'
const idOrNull = (value, pattern) => value === null || str(value) && pattern.test(value)
const need = condition => { if (!condition) throw diagramViewError('DIAGRAM_VIEW_IPC_INVALID', 503) }
const invalid = code => diagramViewError(code, 503)
export function assertDiagramViewStateCompatibility(value) {
  if (!value || Object.keys(value).join() !== 'state' || value.state !== DIAGRAM_VIEW_STATE_COMPATIBILITY.state)
    throw invalid('DIAGRAM_VIEW_STATE_INCOMPATIBLE')
}
export function validateDiagramViewReady(value) {
  if (!value || Object.keys(value).sort().join() !== 'protocolVersion,stateCompatibility,versionId'
    || value.versionId !== null && !/^[a-f0-9]{64}$/u.test(value.versionId) || value.protocolVersion !== DIAGRAM_VIEW_PROTOCOL_VERSION)
    throw invalid('DIAGRAM_VIEW_READY_INVALID')
  assertDiagramViewStateCompatibility(value.stateCompatibility)
}

export function validateDiagramViewRequest(method, params, context) {
  const check = condition => { if (!condition) throw diagramViewError('DIAGRAM_VIEW_INVALID') }
  check(diagramViewObject(context, ['generation']) && validDiagramViewGeneration(context.generation))
  check(DIAGRAM_VIEW_METHODS.includes(method) && diagramViewObject(params, ['projectId', 'views', 'build'])
    && str(params.projectId) && DIAGRAM_VIEW_PROJECT_ID.test(params.projectId)
    && [null, 'pending', 'placed', 'unchanged', 'none', 'failed', 'interrupted'].includes(params.build)
    && Array.isArray(params.views) && params.views.length >= 1 && params.views.length <= (method === 'snapshot' ? 1 : DIAGRAM_VIEW_BATCH)
    && params.views.every(view => diagramViewObject(view, ['diagram', 'task'])
      && idOrNull(view.diagram, DIAGRAM_VIEW_DIAGRAM_ID) && idOrNull(view.task, DIAGRAM_VIEW_TASK_ID)))
}

export function validateDiagramViewEffect(method, params) {
  if (!DIAGRAM_VIEW_EFFECTS.includes(method) || !diagramViewObject(params, ['projectId']) || !str(params.projectId) || !DIAGRAM_VIEW_PROJECT_ID.test(params.projectId))
    throw diagramViewError('DIAGRAM_VIEW_INVALID')
}

// The lattice facade already validated the whole feed; here only what this child reads first.
export function validateDiagramViewEffectResult(method, value) {
  need(method === 'diagrams.feed' && value?.schema === 'bellteam.lattice-diagram-feed.v1' && Array.isArray(value.tasks) && Array.isArray(value.degraded))
}

export function validateDiagramViewResult(method, value) {
  need(DIAGRAM_VIEW_METHODS.includes(method) && diagramViewObject(value, ['epoch', 'views']) && str(value.epoch) && Array.isArray(value.views)
    && value.views.every(view => diagramViewObject(view, ['request', 'missing', 'status', 'degraded', 'path', 'diagram'])
      && [null, 'unbound', 'gone'].includes(view.missing) && ['ready', 'building', 'empty', 'failed'].includes(view.status)
      && Array.isArray(view.degraded) && Array.isArray(view.path)))
}

const controls = new Set(['initialize', 'quiesce', 'resume', 'exit'])
export function validateDiagramViewControl(method, params) {
  if (!controls.has(method) || (method === 'initialize'
    ? !diagramViewObject(params, ['generation', 'mode']) || !validDiagramViewGeneration(params.generation) || !['bootstrap', 'restore'].includes(params.mode)
    : !diagramViewObject(params, []))) throw diagramViewError('DIAGRAM_VIEW_CONTROL_INVALID')
}

export function validateDiagramViewControlResult(method, value) {
  if (method === 'initialize') {
    need(diagramViewObject(value, ['stateCompatibility']))
    assertDiagramViewStateCompatibility(value.stateCompatibility)
  } else need(method === 'quiesce' ? diagramViewObject(value, ['quiesced']) && typeof value.quiesced === 'boolean'
    : method === 'resume' ? diagramViewObject(value, ['resumed']) && value.resumed === true
      : method === 'exit' && diagramViewObject(value, ['closed']) && value.closed === true)
}

const knownErrors = new Map([
  ['DIAGRAM_VIEW_INVALID', 400], ['DIAGRAM_VIEW_CONTROL_INVALID', 400],
  ['DIAGRAM_VIEW_NOT_ACCEPTED', 503], ['DIAGRAM_VIEW_UNAVAILABLE', 503], ['DIAGRAM_VIEW_NOT_QUIESCED', 503], ['DIAGRAM_VIEW_EFFECT_FAILED', 503],
])
export function diagramViewWireError(error, outcome) {
  const code = knownErrors.has(error?.code) ? error.code : knownErrors.has(error?.message) ? error.message : 'DIAGRAM_VIEW_OPERATION_FAILED'
  return { code, status: knownErrors.get(code) ?? 503, outcome }
}
