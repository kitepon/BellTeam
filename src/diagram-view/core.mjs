// One diagram of one chart, ready to draw: content, places, marks and the boxes that went away. The wire format is
// docs/architecture/modules/diagram-view/app-contract.md; differences between two renders are the handler's.
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { labelBox, labelWidth, layered, route, sequence } from './layout.mjs'
import { indexModel, marksOf, targetsOf, union } from './marks.mjs'

const SNAPSHOT_LIMIT = 16 * 1024 * 1024, CHARTS_KEPT = 8, TOP = 'index'
const NODE_KINDS = new Set(['module', 'part', 'port', 'store', 'external'])
// Places kept by an older layout are too close for the labels: they are laid out anew.
const LAYOUT = 2
// Between columns of states the longest label fits with its arrow head; between rows of parts labels get two rows.
function spacing(edges, machine) {
  const widths = edges.filter(edge => edge.from !== edge.to && edge.label).map(edge => labelWidth(edge.label))
  if (!widths.length) return undefined
  return machine ? Math.min(360, Math.max(48, Math.round(Math.max(...widths)) + 32)) : 96
}

// Loops and labels may leave the boxes' area: everything moves and the diagram grows so that nothing is cut off.
function fit(area, paths, labels) {
  const points = paths.flat()
  const rects = [...area.boxes.values(), ...labels, ...points.map(([x, y]) => ({ x, y, w: 0, h: 0 }))]
  const dx = Math.ceil(Math.max(0, 8 - Math.min(...rects.map(r => r.x)))), dy = Math.ceil(Math.max(0, 8 - Math.min(...rects.map(r => r.y))))
  const width = Math.ceil(Math.max(area.width, ...rects.map(r => r.x + r.w + 8))) + dx, height = Math.ceil(Math.max(area.height, ...rects.map(r => r.y + r.h + 8))) + dy
  for (const box of area.boxes.values()) { box.x += dx; box.y += dy }
  for (const point of points) { point[0] += dx; point[1] += dy }
  return { width, height }
}
const byIdOrder = (a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0

async function readPlaced({ path, commit }, known) {
  const info = await stat(path)
  // The same commit is placed again when a newer tool rebuilds it, so the file itself is part of the key.
  const key = `${commit}:${info.mtimeMs}:${info.size}`
  if (known?.key === key) return known
  if (info.size > SNAPSHOT_LIMIT) throw new Error('DIAGRAM_SNAPSHOT_TOO_LARGE')
  const snapshot = JSON.parse(await readFile(path, 'utf8'))
  if (snapshot.schema !== 'diagrams.snapshot.v1' || !snapshot.views?.[TOP]) throw new Error('DIAGRAM_SNAPSHOT_UNUSABLE')
  return { key, model: indexModel(snapshot) }
}

/** The view and the wire id of a requested diagram, or null when it is not there. */
function findView(model, id) {
  if (id === TOP) return { id, view: model.views[TOP] }
  const functionView = model.own.get(id)?.functionView
  if (functionView && model.views[functionView]) return { id, view: model.views[functionView] }
  const view = model.views[id]
  return view && (view.kind === 'flow' || view.kind === 'machine') ? { id, view } : null
}
const moduleDiagram = (model, id) => model.modules.has(id) && findView(model, id) ? id : null

const openPlans = tasks => new Set(tasks.map(task => task.plan))
const taskItem = task => ({ id: `${task.plan}/${task.taskId}`, title: task.title, producer: task.producer, lane: task.lane, state: task.state === 'ready' ? 'pending' : task.state })

// Boxes that a new snapshot no longer has stay while an open plan has a task on them.
function goneBoxes(before, after, tasks, targets, gone) {
  for (const [viewId, view] of Object.entries(before.views)) {
    if (view.kind !== 'index' && view.kind !== 'module') continue
    const now = new Set(after.views[viewId]?.nodes.map(node => node.id) ?? [])
    for (const node of view.nodes) {
      const key = `${viewId} ${node.id}`
      if (now.has(node.id)) { delete gone[key]; continue }
      const plans = [...openPlans(tasks.filter(task => { const hit = targets.get(task); return hit.parts.has(node.id) || hit.modules.has(node.id) }))]
      if (plans.length && after.views[viewId]) gone[key] = { view: viewId, node, edges: view.edges.filter(edge => edge.from === node.id || edge.to === node.id), plans }
    }
  }
}

function withGone(viewId, view, gone) {
  const entries = Object.values(gone).filter(entry => entry.view === viewId && !view.nodes.some(node => node.id === entry.node.id))
  if (!entries.length) return { view, removed: new Set() }
  const nodes = [...view.nodes, ...entries.map(entry => entry.node)]
  const ids = new Set(nodes.map(node => node.id))
  const edges = [...view.edges, ...entries.flatMap(entry => entry.edges).filter(edge => ids.has(edge.from) && ids.has(edge.to))]
  return { view: { ...view, nodes, edges }, removed: new Set(entries.map(entry => entry.node.id)) }
}

// Line ids must not depend on the order, except in a flow, where the order is the meaning.
function edgeIds(edges) {
  const seen = new Map()
  return edges.map(edge => {
    const base = `${edge.from ?? 'any'}>${edge.to}>${edge.label}`
    const count = (seen.get(base) ?? 0) + 1
    seen.set(base, count)
    return count === 1 ? base : `${base}#${count}`
  })
}

function draw({ model, id, view, gone, tasks, targets, marked, focus, places }) {
  const flow = view.kind === 'flow', machine = view.kind === 'machine'
  const { view: shown, removed } = withGone(view === model.views[TOP] ? TOP : model.own.get(id)?.functionView, view, gone)
  const raw = [...shown.nodes]
  if (machine && shown.edges.some(edge => edge.from === null)) raw.push({ id: 'any', parent: null, title: '', kind: 'any' })
  const from = edge => edge.from ?? 'any'
  const edges = shown.edges.map(edge => ({ ...edge, from: from(edge) }))
  if (!flow) edges.sort((a, b) => `${a.from}>${a.to}>${a.label}` < `${b.from}>${b.to}>${b.label}` ? -1 : 1)
  raw.sort(byIdOrder)
  const grouped = new Set(raw.map(node => node.parent).filter(Boolean))
  const boxes = flow ? sequence(raw, edges) : layered(raw, edges, { horizontal: machine, previous: new Map(Object.entries(places[id] ?? {})), between: spacing(edges, machine) })
  if (!flow) places[id] = Object.fromEntries(boxes.places)
  const labels = edges.map((edge, k) => flow ? `${k + 1} ${edge.label}`.trim() : edge.label || null)
  const paths = flow ? boxes.steps : route(edges.map((edge, k) => ({ from: edge.from, to: edge.to, label: labels[k] })), boxes.boxes,
    raw.filter(node => !grouped.has(node.id)).map(node => boxes.boxes.get(node.id)))
  // The apps may put a label just above a level line, so its room reaches a little higher.
  const drawn = paths.flatMap((points, k) => {
    if (!labels[k]) return []
    const middle = Math.floor((points.length - 1) / 2), a = points[middle], b = points[middle + 1]
    const box = labelBox([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], labels[k])
    return [{ ...box, y: box.y - 10, h: box.h + 10 }]
  })
  const size = fit(boxes, [...paths, ...flow ? boxes.lifelines.map(life => life.points) : []], drawn)

  const flat = one => ({ working: one.working, marks: [...one.marks].sort() })
  const items = ids => tasks.filter(task => ids(targets.get(task))).map(taskItem).sort(byIdOrder)
  const relatedItem = viewId => {
    const other = model.views[viewId]
    const ids = other.kind === 'machine' ? [viewId] : other.nodes.map(node => node.id)
    return { id: viewId, title: other.title, kind: other.kind, ...flat(union(marked, ids)), ...ids.some(one => focus.has(one)) && { focus: true } }
  }
  const related = new Map(), moduleRelated = []
  if (!machine) {
    for (const [viewId, other] of Object.entries(model.views).sort(([a], [b]) => a < b ? -1 : 1)) {
      if (other.kind !== 'flow' && other.kind !== 'machine') continue
      const parts = other.kind === 'flow' ? other.nodes.filter(node => node.kind === 'part').map(node => node.id)
        : [...model.modules.values()].flatMap(module => module.parts.filter(part => part.source.some(source => source === other.file || source.endsWith('/') && other.file.startsWith(source))).map(part => part.id))
      for (const part of parts) (related.get(part) ?? related.set(part, []).get(part)).push(viewId)
      if (view.kind === 'module' && other.module === id && !parts.some(part => part.startsWith(`${id}.`))) moduleRelated.push(viewId)
    }
  }

  const nodes = raw.map(node => {
    const kind = machine ? node.kind === 'any' ? 'any' : grouped.has(node.id) ? 'group' : node.kind === 'final' ? 'final' : 'state'
      : grouped.has(node.id) ? 'group' : NODE_KINDS.has(node.kind) ? node.kind : 'external'
    const mark = machine ? { working: false, marks: [] } : flat(union(marked, [node.id]))
    if (removed.has(node.id) && !mark.marks.includes('removed')) mark.marks = [...mark.marks, 'removed'].sort()
    // Another product's module is drawn as external and opens its own diagram all the same.
    const opens = kind === 'module' || kind === 'external' ? moduleDiagram(model, node.id) : null
    return { id: node.id, kind, title: node.title, note: null, ...boxes.boxes.get(node.id), parent: machine || !flow ? node.parent ?? null : null, opens,
      related: kind === 'part' ? (related.get(node.id) ?? []).map(relatedItem) : [], ...mark,
      ...focus.has(node.id) && !machine && { focus: true }, ...node.initial && { initial: true },
      ...kind === 'part' && { tasks: items(hit => hit.parts.has(node.id)) } }
  })
  const place = new Map(nodes.map(node => [node.id, node]))
  const ids = flow ? edges.map((_, k) => `f${k}`) : edgeIds(edges)
  const lines = edges.map((edge, k) => ({ id: ids[k], from: edge.from, to: edge.to, label: labels[k],
    points: paths[k],
    working: flow && Boolean(place.get(edge.from)?.working && place.get(edge.to)?.working), marks: [], ...edge.answer && { style: 'answer' } }))
  if (flow) lines.push(...boxes.lifelines.map(({ id: node, points }) => ({ id: `life:${node}`, from: node, to: node, label: null, points, working: false, marks: [], style: 'lifeline' })))

  return { id, kind: view.kind, title: view.kind === 'module' ? model.modules.get(id)?.title ?? view.title : view.title, ...size, nodes, edges: lines,
    ...view.kind === 'module' && { related: moduleRelated.map(relatedItem),
      tasks: items(hit => hit.modules.has(id) && ![...hit.parts].some(part => part.startsWith(`${id}.`))) } }
}

function pathTo(model, id, view) {
  if (id === TOP) return []
  const path = [{ id: TOP, title: model.views[TOP].title }]
  const module = view.kind === 'module' ? null : view.module
  if (module && moduleDiagram(model, module)) path.push({ id: module, title: model.modules.get(module).title })
  return path
}

export function createDiagramViewCore({ stateDir = null, epoch = randomUUID(), log = line => process.stderr.write(`${line}\n`) } = {}) {
  // projectId -> { feed, snapshot, places, gone, saved }; the oldest is dropped, its places are in the file.
  const charts = new Map()

  async function chartOf(projectId) {
    let chart = charts.get(projectId)
    if (chart) { charts.delete(projectId) } else {
      chart = { feed: null, snapshot: null, places: {}, gone: {}, saved: '' }
      if (stateDir) try {
        const kept = JSON.parse(await readFile(`${stateDir}/${projectId}.json`, 'utf8'))
        chart.places = kept.layout === LAYOUT ? kept.places ?? {} : {}; chart.gone = kept.gone ?? {}
      } catch (error) { if (error.code !== 'ENOENT') log(`diagram-view places ${projectId} unreadable`) }
    }
    charts.set(projectId, chart)
    if (charts.size > CHARTS_KEPT) charts.delete(charts.keys().next().value)
    return chart
  }

  async function save(projectId, chart) {
    if (!stateDir) return
    const text = JSON.stringify({ layout: LAYOUT, places: chart.places, gone: chart.gone })
    if (text === chart.saved) return
    try {
      await mkdir(stateDir, { recursive: true })
      await writeFile(`${stateDir}/${projectId}.json.tmp`, text)
      await rename(`${stateDir}/${projectId}.json.tmp`, `${stateDir}/${projectId}.json`)
      chart.saved = text
    } catch { log(`diagram-view places ${projectId} unwritable`) }
  }

  async function render({ projectId, views, build }, effect) {
    const chart = await chartOf(projectId)
    let failed = build === 'failed' || build === 'interrupted'
    try { chart.feed = await effect('diagrams.feed', { projectId }) }
    catch { failed = true; log(`diagram-view feed ${projectId} failed`) }
    const feed = chart.feed
    const answer = (request, fields) => ({ request, missing: null, status: 'ready', degraded: [], path: [], diagram: null, ...fields })
    if (feed && feed.repository === null) return { epoch, views: views.map(request => answer(request, { missing: 'unbound' })) }

    const before = chart.snapshot
    if (feed?.snapshot) try { chart.snapshot = await readPlaced(feed.snapshot, before) }
    catch { failed = true; log(`diagram-view snapshot ${projectId} unusable`) }
    if (!chart.snapshot) {
      const status = build === 'pending' ? 'building' : build === 'none' ? 'empty' : 'failed'
      return { epoch, views: views.map(request => answer(request, { status })) }
    }
    const { model } = chart.snapshot, tasks = feed.tasks
    const targets = new Map(tasks.map(task => [task, targetsOf(model, feed.repository, task)]))
    if (before && before !== chart.snapshot) {
      goneBoxes(before.model, model, tasks, new Map(tasks.map(task => [task, targetsOf(before.model, feed.repository, task)])), chart.gone)
    }
    const open = openPlans(tasks)
    for (const [key, entry] of Object.entries(chart.gone)) if (!entry.plans.some(plan => open.has(plan))) delete chart.gone[key]
    const marked = marksOf(model, tasks, targets)
    const degraded = failed || feed.degraded.length ? ['source'] : []

    const results = views.map(request => {
      const task = request.task && tasks.find(task => `${task.plan}/${task.taskId}` === request.task)
      const hit = task ? targets.get(task) : null
      const own = hit?.modules.size === 1 ? moduleDiagram(model, [...hit.modules][0]) : null
      const found = findView(model, request.diagram ?? own ?? TOP)
      if (!found) return answer(request, { missing: 'gone' })
      const focus = new Set(hit ? [...hit.modules, ...hit.parts, ...hit.machines] : [])
      return answer(request, { degraded, path: request.task ? pathTo(model, found.id, found.view) : [],
        diagram: draw({ model, ...found, gone: chart.gone, tasks, targets, marked, focus, places: chart.places }) })
    })
    await save(projectId, chart)
    return { epoch, views: results }
  }

  return { render }
}
