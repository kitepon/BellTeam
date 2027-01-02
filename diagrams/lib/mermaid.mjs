// Mermaid text of a view or machine (the data of views.mjs), made when asked for and never committed.
const clean = text => String(text ?? '').replace(/["\n;#]/gu, ' ').replace(/\s+/gu, ' ').trim()

export function toMermaid({ kind, nodes, edges }) {
  const names = new Map(), name = id => names.get(id) ?? names.set(id, `n${names.size}`).get(id)
  const inside = id => nodes.filter(node => node.parent === id)
  if (kind === 'flow') {
    const title = id => nodes.find(node => node.id === id)?.title
    return ['sequenceDiagram', ...[...new Set(edges.flatMap(edge => [edge.from, edge.to]))].map(id => {
      const parent = id.split('.').slice(0, -1).join('.')
      return `  participant ${name(id)} as ${clean(`${parent && `${title(parent) ?? parent}: `}${title(id) ?? id}`)}`
    }), ...edges.map(edge => `  ${name(edge.from)}${edge.answer ? '-->>' : '->>'}${name(edge.to)}: ${clean(edge.label) || '-'}`), ''].join('\n')
  }
  if (kind === 'machine') {
    const lines = ['stateDiagram-v2'], text = edge => clean(edge.label).replaceAll(':', ' ')
    const draw = (parent, indent) => {
      const states = inside(parent), parallel = states.length > 1 && states.every(node => node.initial)
      if (!parallel) for (const first of states.filter(node => node.initial)) lines.push(`${indent}[*] --> ${name(first.id)}`)
      states.forEach((node, index) => {
        if (parallel && index) lines.push(`${indent}--`)
        lines.push(`${indent}state "${clean(node.title)}" as ${name(node.id)}`)
        if (inside(node.id).length) { lines.push(`${indent}state ${name(node.id)} {`); draw(node.id, `${indent}  `); lines.push(`${indent}}`) }
        if (node.kind === 'final') lines.push(`${indent}${name(node.id)} --> [*]`)
      })
    }
    draw(null, '  ')
    for (const edge of edges) lines.push(edge.from === null ? `  note right of ${name(edge.to)}: from any state on ${text(edge)}` : `  ${name(edge.from)} --> ${name(edge.to)}${text(edge) && `: ${text(edge)}`}`)
    return `${lines.join('\n')}\n`
  }
  const lines = ['flowchart LR']
  const draw = (node, indent) => {
    const label = `["${clean(node.title)}"]`, children = inside(node.id)
    if (!children.length) return lines.push(node.kind === 'store' ? `${indent}${name(node.id)}[("${clean(node.title)}")]` : `${indent}${name(node.id)}${label}`)
    lines.push(`${indent}subgraph ${name(node.id)}${label}`)
    for (const child of children) draw(child, `${indent}  `)
    lines.push(`${indent}end`)
  }
  for (const node of inside(null)) draw(node, '  ')
  for (const edge of edges) lines.push(`  ${name(edge.from)} -->|"${clean(edge.label)}"| ${name(edge.to)}`)
  return `${lines.join('\n')}\n`
}
