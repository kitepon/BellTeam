// Places boxes and lines. Pure and deterministic; a box that was placed keeps its place while it still fits (module README "Layout").
const GAP = 48, PAD = 24, HEADER = 32, PER_ROW = 4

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

const overlaps = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h

// Siblings in rows (function views) or columns (machines), by rank then id.
function fresh(items, rank, sizes, horizontal, between) {
  const lanes = []
  for (const item of [...items].sort((a, b) => rank.get(a.id) - rank.get(b.id) || (a.id < b.id ? -1 : 1))) {
    let lane = lanes.at(-1)
    if (!lane || lane.rank !== rank.get(item.id) || lane.ids.length >= PER_ROW) lanes.push(lane = { rank: rank.get(item.id), ids: [] })
    lane.ids.push(item.id)
  }
  const along = horizontal ? 'h' : 'w', across = horizontal ? 'w' : 'h'
  const length = lane => lane.ids.reduce((sum, id) => sum + sizes.get(id)[along] + GAP, -GAP)
  const widest = Math.max(0, ...lanes.map(length))
  const places = new Map()
  let depth = 0
  for (const lane of lanes) {
    let offset = (widest - length(lane)) / 2
    for (const id of lane.ids) {
      places.set(id, horizontal ? { x: depth, y: Math.round(offset) } : { x: Math.round(offset), y: depth })
      offset += sizes.get(id)[along] + GAP
    }
    depth += Math.max(...lane.ids.map(id => sizes.get(id)[across])) + between
  }
  return places
}

// Kept boxes stay; a new one goes after the last box of its band. Any overlap means the group no longer holds them: null.
function keep(items, places, sizes, previous, horizontal) {
  if (!items.some(item => previous.has(item.id))) return null
  const boxes = items.filter(item => previous.has(item.id)).map(item => ({ id: item.id, ...previous.get(item.id), ...sizes.get(item.id) }))
  for (const item of items) {
    if (previous.has(item.id)) continue
    const box = { id: item.id, ...places.get(item.id), ...sizes.get(item.id) }
    for (let hit; (hit = boxes.find(other => overlaps(box, other)));) {
      if (horizontal) box.y = hit.y + hit.h + GAP
      else box.x = hit.x + hit.w + GAP
    }
    boxes.push(box)
  }
  if (boxes.some((a, i) => boxes.slice(i + 1).some(b => overlaps(a, b)))) return null
  return new Map(boxes.map(box => [box.id, { x: box.x, y: box.y }]))
}

/**
 * nodes: [{ id, parent, title, kind, initial }], edges: [{ from, to }]; previous: Map id -> place inside its parent.
 * between: the space from one rank to the next, wide enough for the line labels.
 * Returns { boxes: Map id -> absolute {x,y,w,h}, places: Map id -> place inside its parent, width, height }.
 */
export function layered(nodes, edges, { horizontal = false, previous = new Map(), between = GAP } = {}) {
  const byId = new Map(nodes.map(node => [node.id, node]))
  const parentOf = node => byId.has(node.parent) ? node.parent : null
  const children = new Map()
  for (const node of nodes) (children.get(parentOf(node)) ?? children.set(parentOf(node), []).get(parentOf(node))).push(node)
  const sizes = new Map(), places = new Map()
  // The ancestor of `id` (or itself) that is a direct child of `group`.
  const under = (id, group) => {
    for (let node = byId.get(id); node; node = byId.get(parentOf(node))) if (parentOf(node) === group) return node.id
    return null
  }
  const arrange = group => {
    const items = children.get(group) ?? []
    for (const item of items) {
      if (!children.has(item.id)) { sizes.set(item.id, boxSize(item.title)); continue }
      const inner = arrange(item.id)
      sizes.set(item.id, { w: Math.max(boxSize(item.title).w, inner.w + 2 * PAD), h: inner.h + HEADER + PAD })
    }
    const lifted = edges.map(edge => [under(edge.from, group), under(edge.to, group)]).filter(([from, to]) => from && to && from !== to)
    const rank = horizontal ? distances(items, lifted) : ranks(items.map(item => item.id), lifted)
    const first = fresh(items, rank, sizes, horizontal, between)
    const chosen = keep(items, first, sizes, previous, horizontal) ?? first
    for (const [id, place] of chosen) places.set(id, place)
    return { w: Math.max(0, ...items.map(item => chosen.get(item.id).x + sizes.get(item.id).w)), h: Math.max(0, ...items.map(item => chosen.get(item.id).y + sizes.get(item.id).h)) }
  }
  const total = arrange(null)
  const boxes = new Map()
  const put = (group, x, y) => {
    for (const item of children.get(group) ?? []) {
      const box = { x: x + places.get(item.id).x, y: y + places.get(item.id).y, ...sizes.get(item.id) }
      boxes.set(item.id, box)
      put(item.id, box.x + PAD, box.y + HEADER)
    }
  }
  put(null, PAD, PAD)
  return { boxes, places, width: total.w + 2 * PAD, height: total.h + 2 * PAD }
}

// Where the line from one centre to the other leaves a box.
function border(box, towards) {
  const cx = box.x + box.w / 2, cy = box.y + box.h / 2, dx = towards.x + towards.w / 2 - cx, dy = towards.y + towards.h / 2 - cy
  const scale = Math.min(1, dx ? box.w / 2 / Math.abs(dx) : 1, dy ? box.h / 2 / Math.abs(dy) : 1)
  return [Math.round(cx + dx * scale), Math.round(cy + dy * scale)]
}

// Line labels are one line of small text; the apps centre them on the middle of the middle segment.
const LABEL_H = 16
export const labelWidth = label => [...label].reduce((sum, char) => sum + (char.codePointAt(0) > 0x2e7f ? 11.5 : 6.5), 8)
export const labelBox = ([x, y], label) => ({ x: x - labelWidth(label) / 2, y: y - LABEL_H / 2, w: labelWidth(label), h: LABEL_H })
const covered = (a, b) => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y))
const ALONG = [.5, .38, .62, .26, .74, .14, .86], ASIDE = [0, -18, 18, -36, 36, -54, 54]

/**
 * The points of each line ([{ from, to, label }]), so that a label covers no box and no other label where there is room:
 * a label leaves the middle by two extra points around its place. A line to itself goes over its box.
 */
export function route(edges, boxes, obstacles) {
  const taken = [...obstacles], loops = new Map()
  return edges.map(({ from, to, label }) => {
    const a = boxes.get(from), b = boxes.get(to)
    if (from === to) {
      const k = loops.get(from) ?? 0, x = Math.round(a.x + a.w / 2), half = 32 + 4 * k, top = a.y - 24 - 20 * k
      loops.set(from, k + 1)
      if (label) taken.push(labelBox([x, top], label))
      return [[x + half, a.y], [x + half, top], [x - half, top], [x - half, a.y]]
    }
    const start = border(a, b), end = border(b, a)
    if (!label) return [start, end]
    const dx = end[0] - start[0], dy = end[1] - start[1], length = Math.hypot(dx, dy) || 1, ux = dx / length, uy = dy / length
    // Apps may lift a label off a level line, so there it takes the room of both places.
    const roomAt = at => { const box = labelBox(at, label); return start[1] === end[1] ? { ...box, y: box.y - 9, h: box.h + 9 } : box }
    let best = null
    for (const aside of ASIDE) for (const t of ALONG) {
      if (best?.cost === 0) break
      const at = [Math.round(start[0] + dx * t - uy * aside), Math.round(start[1] + dy * t + ux * aside)]
      const box = roomAt(at), cost = taken.reduce((sum, other) => sum + covered(box, other), 0)
      if (!best || cost < best.cost) best = { at, box, cost, straight: t === .5 && !aside }
    }
    taken.push(best.box)
    if (best.straight) return [start, end]
    const step = [Math.round(ux * 2), Math.round(uy * 2)]
    return [start, [best.at[0] - step[0], best.at[1] - step[1]], [best.at[0] + step[0], best.at[1] + step[1]], end]
  })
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
