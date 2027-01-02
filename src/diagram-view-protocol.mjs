// Box seam only (b3): what the parent, the packaging and the update catalog read. diagram-view (b1) adds the message validators here.
export const DIAGRAM_VIEW_PROTOCOL_VERSION = 1
export const DIAGRAM_VIEW_STATE_COMPATIBILITY = Object.freeze({ state: 'none' })
const invalid = code => Object.assign(new Error(code), { code, status: 503, outcome: 'not_accepted' })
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
