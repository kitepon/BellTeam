// Every view and machine as nodes and lines: what the snapshot carries, and what the Mermaid text is made from.
// Schema: docs/architecture/modules/diagrams/README.md, "The snapshot".

/** @param relations the relations of the computed LikeC4 model, by id */
export function viewData(view, relations) {
  const flow = view._type === 'dynamic'
  const label = edge => {
    if (flow) return edge.label ?? ''
    const kinds = [...new Set(edge.relations.map(id => relations[id].kind))].sort().join(', ')
    // LikeC4 writes [...] on a line that stands for connections with different texts.
    return [kinds, edge.label === '[...]' ? '' : edge.label].filter(Boolean).join(': ')
  }
  return {
    kind: flow ? 'flow' : view.viewOf ? 'module' : 'index', module: view.viewOf?.split('.')[0] ?? /\/modules\/([^/]+)\//u.exec(view.sourcePath)?.[1] ?? '', title: view.title ?? '', file: view.sourcePath,
    nodes: view.nodes.map(({ id, parent, title, kind }) => ({ id, parent: parent ?? null, title, kind })),
    edges: view.edges.map(edge => ({ from: edge.source, to: edge.target, label: label(edge), answer: edge.answer ?? false })),
  }
}

const eventText = type => /^xstate\.after\.(\d+)\./u.exec(type)?.[1].concat(' ms') ?? (type.startsWith('xstate.done.state.') ? 'done' : type)

export function machineData(machine, { module, file }) {
  const { root } = machine, nodes = [], edges = []
  const states = parent => {
    for (const node of Object.values(parent.states)) {
      const own = list => list.filter(action => !action.type.startsWith('xstate.')) // XState keeps its timers there
      const does = [...own(node.entry).map(action => `entry / ${action.type}`), ...own(node.exit).map(action => `exit / ${action.type}`)]
      const initial = parent.type === 'parallel' || parent.initial.target.includes(node)
      nodes.push({ id: node.id, parent: parent === root ? null : parent.id, title: [node.key, ...does].join(', '), kind: ['parallel', 'final'].includes(node.type) ? node.type : 'state', ...initial && { initial } })
      states(node)
    }
  }
  // A transition that names the machine itself starts it again.
  const entered = node => node !== root ? [node] : root.type === 'parallel' ? Object.values(root.states) : root.initial.target
  const arrows = node => {
    for (const [event, list] of [...node.transitions, ['', node.always ?? []]]) for (const { target, guard, actions = [] } of list) {
      const label = [eventText(event), guard && `[${guard.type}]`, actions.length && `/ ${actions.map(action => action.type).join(', ')}`].filter(Boolean).join(' ')
      for (const to of (target ?? (node === root ? [] : [node])).flatMap(entered)) edges.push({ from: node === root ? null : node.id, to: to.id, label, answer: false })
    }
  }
  const below = node => Object.values(node.states).forEach(child => { arrows(child); below(child) })
  states(root); below(root); arrows(root)
  return { kind: 'machine', module, title: machine.id, file, nodes, edges }
}
