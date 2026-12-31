// Mermaid text of a view or machine, made when asked for and never committed.
const clean = text => String(text ?? '').replace(/["\n;#]/gu, ' ').replace(/\s+/gu, ' ').trim()
const names = () => { const known = new Map(); return id => known.get(id) ?? known.set(id, `n${known.size}`).get(id) }

export function viewToMermaid(view) {
  const name = names(), nodes = new Map(view.nodes.map(node => [node.id, node]))
  if (view._type === 'dynamic') {
    const used = [...new Set(view.edges.flatMap(edge => [edge.source, edge.target]))]
    return ['sequenceDiagram', ...used.map(id => {
      const parent = nodes.get(id.slice(0, id.lastIndexOf('.')))?.title ?? id.split('.').slice(0, -1).join('.')
      return `  participant ${name(id)} as ${clean(parent ? `${parent}: ${nodes.get(id)?.title ?? id}` : nodes.get(id)?.title ?? id)}`
    }), ...view.edges.map(edge => `  ${name(edge.source)}${edge.answer ? '-->>' : '->>'}${name(edge.target)}: ${clean(edge.label) || '-'}`), ''].join('\n')
  }
  const lines = ['flowchart LR']
  const draw = (node, indent) => {
    const label = `["${clean(node.title)}"]`
    if (!node.children.length) return lines.push(node.kind === 'store' ? `${indent}${name(node.id)}[("${clean(node.title)}")]` : `${indent}${name(node.id)}${label}`)
    lines.push(`${indent}subgraph ${name(node.id)}${label}`)
    for (const child of node.children) draw(nodes.get(child), `${indent}  `)
    lines.push(`${indent}end`)
  }
  for (const node of view.nodes) if (!node.parent) draw(node, '  ')
  for (const edge of view.edges) lines.push(`  ${name(edge.source)} -->|"${clean([edge.kind, edge.label].filter(Boolean).join(': '))}"| ${name(edge.target)}`)
  return `${lines.join('\n')}\n`
}

export function machineToMermaid(machine) {
  const name = names(), lines = ['stateDiagram-v2']
  const eventText = type => /^xstate\.after\.(\d+)\./u.exec(type)?.[1].concat(' ms') ?? (type.startsWith('xstate.done.state.') ? 'done' : type)
  const arrow = (node, event, { target, guard, actions = [] }, indent) => {
    const label = clean([event, guard && `[${guard.type}]`, actions.length && `/ ${actions.map(action => action.type).join(', ')}`].filter(Boolean).join(' ')).replaceAll(':', ' ')
    for (const to of target ?? [node]) lines.push(`${indent}${name(node.id)} --> ${name(to.id)}${label ? `: ${label}` : ''}`)
  }
  const inside = (node, indent) => {
    if (node.type === 'compound') for (const first of node.initial.target) lines.push(`${indent}[*] --> ${name(first.id)}`)
    Object.values(node.states).forEach((child, index) => {
      if (node.type === 'parallel' && index) lines.push(`${indent}--`)
      const own = list => list.filter(action => !action.type.startsWith('xstate.')) // XState keeps its timers there
      const does = [...own(child.entry).map(action => `entry / ${action.type}`), ...own(child.exit).map(action => `exit / ${action.type}`)]
      lines.push(`${indent}state "${clean([child.key, ...does].join(', '))}" as ${name(child.id)}`)
      if (Object.keys(child.states).length) { lines.push(`${indent}state ${name(child.id)} {`); inside(child, `${indent}  `); lines.push(`${indent}}`) }
      if (child.type === 'final') lines.push(`${indent}${name(child.id)} --> [*]`)
    })
  }
  inside(machine.root, '  ')
  const arrows = node => {
    for (const [event, list] of node.transitions) for (const one of list) arrow(node, eventText(event), one, '  ')
    for (const one of node.always ?? []) arrow(node, '', one, '  ')
    Object.values(node.states).forEach(arrows)
  }
  Object.values(machine.root.states).forEach(arrows)
  if (machine.root.transitions.size) lines.push(...[...machine.root.transitions].flatMap(([event, list]) => list.flatMap(one => (one.target ?? []).map(to => `  note right of ${name(to.id)}: from any state on ${clean(eventText(event))}`))))
  return `${lines.join('\n')}\n`
}
