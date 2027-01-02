// Places boxes and lines. Pure and deterministic; a box that was placed keeps its slot while it still fits (module README "Layout").
const GAP = 48, PAD = 24, HEADER = 32

// Layout units, about 8 per narrow letter and 16 per wide one; a title takes at most two lines.
export function boxSize(title) {
  const text = [...title ?? ''].reduce((sum, char) => sum + (char.codePointAt(0) > 0x2e7f ? 16 : 8), 0)
  const w = Math.min(280, Math.max(160, text + 32))
  return { w, h: text + 32 > w ? 76 : 56 }
}

// Longest path from the sources; lines that close a cycle (found in id order) are ignored.
function ranks(ids, edges) {
  const next = new Map(ids.map(id => [id, []])), state = new Map(), order = []
  for (const [from, to] of edges) next.get(from).push(to)
  const forward = []
  const visit = id => {
    state.set(id, 'open')
    for (const to of next.get(id).sort()) {
      if (state.get(to) === 'open') continue
      forward.push([id, to])
      if (!state.has(to)) visit(to)
    }
    state.set(id, 'done'); order.push(id)
  }
  for (const id of [...ids].sort()) if (!state.has(id)) visit(id)
  const rank = new Map(ids.map(id => [id, 0]))
  for (const id of order.reverse()) for (const [from, to] of forward) if (from === id) rank.set(to, Math.max(rank.get(to), rank.get(id) + 1))
  return rank
}

// Distance from the initial states.
function distances(items, edges) {
  const rank = new Map(items.filter(item => item.initial || item.kind === 'any').map(item => [item.id, 0]))
  for (const [id, distance] of rank) for (const [from, to] of edges) if (from === id && !rank.has(to)) rank.set(to, distance + 1)
  return new Map(items.map(item => [item.id, rank.get(item.id) ?? 0]))
}

// Line labels are one line of small text; the apps centre them on the middle of the middle segment.
const LABEL_H = 16
export const labelWidth = label => [...label].reduce((sum, char) => sum + (char.codePointAt(0) > 0x2e7f ? 11.5 : 6.5), 8)
export const labelBox = ([x, y], label) => ({ x: x - labelWidth(label) / 2, y: y - LABEL_H / 2, w: labelWidth(label), h: LABEL_H })
// Boxes stand in a grid of equal columns; lines run only in the channels between rows and the gutters between columns,
// where no box is. Every level piece of a line has its own place in a channel, so labels cannot meet a box or each other.
const GUTTER = 48, TRACK = 28, CHANNEL = 40

// Siblings by rank then id, a group expanded in its place: [{ id, chain }], chain = the groups around the box.
function leaves(children, edges, byId, parentOf, machine) {
  const under = (id, group) => {
    for (let node = byId.get(id); node; node = byId.get(parentOf(node))) if (parentOf(node) === group) return node.id
    return null
  }
  const walk = (group, chain) => {
    const items = children.get(group) ?? []
    const lifted = edges.map(edge => [under(edge.from, group), under(edge.to, group)]).filter(([from, to]) => from && to && from !== to)
    const rank = machine ? distances(items, lifted) : ranks(items.map(item => item.id), lifted)
    return [...items].sort((a, b) => rank.get(a.id) - rank.get(b.id) || (a.id < b.id ? -1 : 1))
      .flatMap(item => children.has(item.id) ? walk(item.id, [...chain, item.id]) : [{ id: item.id, chain }])
  }
  return walk(null, [])
}

// id -> [row, column]. A box keeps its slot, a new one takes a free slot of its group; null when that cannot be done.
function keep(all, previous, cols) {
  if (!all.some(one => previous[one.id])) return null
  const slots = new Map(), rows = []
  const put = (one, row, col) => { (rows[row] ??= { key: one.chain.join(' '), used: new Set() }).used.add(col); slots.set(one.id, [row, col]) }
  for (const one of all) if (previous[one.id]) {
    const [row, col] = previous[one.id]
    if (col >= cols || rows[row] && (rows[row].key !== one.chain.join(' ') || rows[row].used.has(col))) return null
    put(one, row, col)
  }
  for (const one of all) if (!previous[one.id]) {
    let row = rows.findIndex(other => other && other.key === one.chain.join(' ') && other.used.size < cols)
    if (row < 0) row = rows.length
    let col = 0
    while (rows[row]?.used.has(col)) col++
    put(one, row, col)
  }
  return slots
}

function fresh(all, cols) {
  const slots = new Map()
  let row = 0, col = 0, key = null
  for (const one of all) {
    const own = one.chain.join(' ')
    if (key !== null && (own !== key || col === cols)) { row++; col = 0 }
    key = own
    slots.set(one.id, [row, col++])
  }
  return slots
}

// Every group holds one unbroken run of rows.
const unbroken = (groups, all, slots) => groups.every(group => {
  const rows = new Set(all.filter(one => one.chain.includes(group)).map(one => slots.get(one.id)[0]))
  return Math.max(...rows) - Math.min(...rows) + 1 === rows.size
})

/**
 * nodes: [{ id, parent, title, kind, initial }], edges: [{ from, to, label }]; previous: what `places` returned last time.
 * Returns { boxes: Map id -> {x,y,w,h}, paths: one list of points per edge, places, width, height }.
 * A line has an even number of points and its label belongs on the level middle segment.
 */
export function grid(nodes, edges, { machine = false, previous = {} } = {}) {
  const byId = new Map(nodes.map(node => [node.id, node]))
  const parentOf = node => byId.has(node.parent) ? node.parent : null
  const children = new Map()
  for (const node of nodes) (children.get(parentOf(node)) ?? children.set(parentOf(node), []).get(parentOf(node))).push(node)
  const all = leaves(children, edges, byId, parentOf, machine), groups = [...children.keys()].filter(Boolean)
  const cols = previous.cols ?? Math.min(8, Math.max(2, Math.ceil(Math.sqrt(all.length * 1.5))))
  let slots = keep(all, previous.slots ?? {}, cols)
  if (!slots || !unbroken(groups, all, slots)) slots = fresh(all, cols)

  const size = new Map(nodes.map(node => [node.id, boxSize(node.title)]))
  const cell = Math.max(160, ...all.map(one => size.get(one.id).w)), pitch = cell + GUTTER
  const count = Math.max(0, ...[...slots.values()].map(([row]) => row + 1))
  // The rows and columns each group covers, and how many groups nest inside it.
  const span = new Map(groups.map(group => {
    const inside = all.filter(one => one.chain.includes(group))
    const rows = inside.map(one => slots.get(one.id)[0]), columns = inside.map(one => slots.get(one.id)[1])
    const depth = Math.max(...inside.map(one => one.chain.length - one.chain.indexOf(group)))
    return [group, { top: Math.min(...rows), bottom: Math.max(...rows), left: Math.min(...columns), right: Math.max(...columns), depth }]
  }))
  const end = id => {
    const group = span.get(id)
    if (group) return { top: group.top, bottom: group.bottom, col: group.left, x: group.left * pitch + GUTTER, w: (group.right - group.left) * pitch + cell }
    const [row, col] = slots.get(id), w = size.get(id).w
    return { top: row, bottom: row, col, x: col * pitch + GUTTER + (cell - w) / 2, w }
  }

  // Where each line leaves and arrives: the channel (the one above row c is c) and the side of the box.
  const plan = edges.map(({ from, to }) => {
    const a = end(from), b = end(to)
    if (b.top > a.bottom) return { a, b, out: a.bottom + 1, in: b.top, down: true, up: false }
    if (b.bottom < a.top) return { a, b, out: a.top, in: b.bottom + 1, down: false, up: true }
    return { a, b, out: Math.min(a.top, b.top), in: Math.min(a.top, b.top), down: false, up: false }
  })
  // Ends on one side of a box are spread along it, in the order of where they go.
  const sides = new Map()
  const port = (id, box, bottom, towards, set) => {
    const key = `${bottom} ${id}`
    ;(sides.get(key) ?? sides.set(key, { box, list: [] }).get(key)).list.push({ towards, set })
  }
  plan.forEach((line, k) => {
    const { from, to } = edges[k]
    port(from, line.a, line.down, from === to ? line.a.x : line.b.x, x => { line.sx = x })
    port(to, line.b, line.up, from === to ? line.b.x + 1 : line.a.x, x => { line.tx = x })
  })
  for (const { box, list } of sides.values()) list.sort((a, b) => a.towards - b.towards).forEach((one, i) => one.set(Math.round(box.x + box.w * (i + 1) / (list.length + 1))))

  // The level pieces of each channel, each on the first track that is free over its line and its label.
  const tracks = Array.from({ length: count + 1 }, () => [])
  const level = (channel, x1, x2, label) => {
    const middle = (x1 + x2) / 2, half = label ? labelWidth(label) / 2 : 0
    const left = Math.min(x1, x2, middle - half), right = Math.max(x1, x2, middle + half)
    let track = tracks[channel].findIndex(taken => taken.every(([l, r]) => right + 8 < l || left > r + 8))
    if (track < 0) track = tracks[channel].push([]) - 1
    tracks[channel][track].push([left, right])
    return { channel, track }
  }
  plan.forEach((line, k) => {
    if (line.out === line.in) { line.first = level(line.out, line.sx, line.tx, edges[k].label); return }
    const col = line.sx < line.b.x + line.b.w / 2 ? line.b.col : line.b.col + 1
    // Beside the column of the target; a group's other columns have no room there, its left gutter has.
    line.gx = col * pitch + GUTTER / 2 + (k % 5 - 2) * 8
    line.first = level(line.out, line.sx, line.gx, edges[k].label)
    line.last = level(line.in, line.gx, line.tx, null)
  })

  // Channel heights only grow, so that a new line moves as little as possible.
  const opens = Array.from({ length: count + 1 }, (_, row) => Math.max(0, ...[...span.values()].filter(group => group.top === row).map(group => group.depth)))
  const heights = tracks.map((used, c) => Math.max(previous.heights?.[c] ?? 0, CHANNEL, used.length * TRACK + 16))
  const channelTop = [], rowTop = [], rowHeight = []
  let y = 0
  for (let c = 0; c <= count; c++) {
    channelTop[c] = y
    y += heights[c] + opens[c] * HEADER
    if (c === count) break
    rowTop[c] = y
    rowHeight[c] = Math.max(56, ...all.filter(one => slots.get(one.id)[0] === c).map(one => size.get(one.id).h))
    y += rowHeight[c]
  }

  const boxes = new Map()
  for (const { id, chain } of all) {
    const [row] = slots.get(id), { x, w } = end(id)
    boxes.set(id, { x: Math.round(x), y: rowTop[row], w, h: size.get(id).h })
  }
  for (const [id, group] of span) {
    const pad = 4 + 4 * group.depth, starts = [...span.values()].filter(other => other.top === group.top && other.depth < group.depth).length
    const top = rowTop[group.top] - (starts + 1) * HEADER, { x, w } = end(id)
    const wide = Math.max(w + 2 * pad, size.get(id).w)
    boxes.set(id, { x: Math.round(x - pad), y: top, w: wide, h: rowTop[group.bottom] + rowHeight[group.bottom] + pad - top })
  }

  const at = ({ channel, track }) => channelTop[channel] + 22 + track * TRACK
  const paths = plan.map((line, k) => {
    const { from, to } = edges[k], a = boxes.get(from), b = boxes.get(to), y1 = at(line.first)
    const start = [line.sx, line.down ? a.y + a.h : a.y], finish = [line.tx, line.up ? b.y + b.h : b.y]
    if (!line.last) return [start, [line.sx, y1], [line.tx, y1], finish]
    // Two points on the first stub make the level piece with the label the middle segment.
    const step = t => [line.sx, Math.round(start[1] + (y1 - start[1]) * t)]
    return [start, step(1 / 3), step(2 / 3), [line.sx, y1], [line.gx, y1], [line.gx, at(line.last)], [line.tx, at(line.last)], finish]
  })
  return {
    boxes, paths, places: { cols, slots: Object.fromEntries(slots), heights },
    width: cols * pitch + GUTTER, height: y,
  }
}

const LANE = 240, STEP = 56

/** A flow: participants left to right by first appearance, one step per line downward, each with a lifeline. */
export function sequence(nodes, edges) {
  const order = [...new Set([...edges.flatMap(edge => [edge.from, edge.to]), ...nodes.map(node => node.id)])].filter(id => nodes.some(node => node.id === id))
  const byId = new Map(nodes.map(node => [node.id, node]))
  const boxes = new Map(order.map((id, i) => [id, { x: PAD + i * LANE, y: PAD, w: LANE - GAP, h: boxSize(byId.get(id).title).h }]))
  const top = PAD + 76 + STEP, bottom = top + edges.length * STEP
  const centre = id => boxes.get(id).x + boxes.get(id).w / 2
  const steps = edges.map((edge, k) => {
    const y = top + k * STEP, x = centre(edge.from), to = centre(edge.to)
    return edge.from === edge.to ? [[x, y], [x + 32, y], [x + 32, y + 24], [x, y + 24]] : [[x, y], [to, y]]
  })
  const lifelines = order.map(id => ({ id, points: [[centre(id), PAD + boxes.get(id).h], [centre(id), bottom]] }))
  return { boxes, steps, lifelines, width: 2 * PAD + order.length * LANE - GAP, height: bottom + PAD }
}
