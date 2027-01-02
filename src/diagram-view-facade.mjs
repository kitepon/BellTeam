// Parent side of the diagram-view child (docs/architecture/modules/integration/diagram-view-wiring.md).
// The HTTP handler (diagram-view's own) sees only this facade. Params pass through untouched: their form is the module's protocol.
const PASS = new Set(['DIAGRAM_NOT_FOUND', 'LATTICE_CHART_NOT_FOUND'])
const unavailable = () => Object.assign(new Error('DIAGRAM_VIEW_UNAVAILABLE'), { code: 'DIAGRAM_VIEW_UNAVAILABLE', status: 503 })
// An older lattice child refuses the diagram methods as LATTICE_INVALID: the tab is unavailable, not a bad request.
const map = error => PASS.has(error?.code) ? error : unavailable()

export function createDiagramViewFacade({ controller, lattice }) {
  // One chain, so a snapshot and a refresh never interleave (DV2).
  let chain = Promise.resolve()
  const call = (method, params) => {
    const result = chain.then(() => controller.request(method, params)).catch(error => { throw map(error) })
    chain = result.catch(() => {})
    return result
  }
  const port = () => lattice()?.diagrams ?? (() => { throw unavailable() })()
  return {
    snapshot: params => call('snapshot', params),
    refresh: params => call('refresh', params),
    build: async projectId => { try { return await port().build({ projectId }) } catch (error) { throw map(error) } },
    onChange: (projectId, listener) => port().onChange(projectId, listener),
  }
}

// The one effect the child may call: the lattice diagram feed.
export function createDiagramViewEffects({ lattice }) {
  return async (method, params) => {
    const port = lattice()?.diagrams
    if (method !== 'diagrams.feed' || !port) throw unavailable()
    return port.feed(params)
  }
}
