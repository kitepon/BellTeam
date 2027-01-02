// The body side of the 図面 stream: one SSE per open diagram, whole first, then differences (app-contract.md).
// This handler owns the build state, the version of each stream and what each stream was last sent.
import { json } from '../http-response.mjs'
import { DIAGRAM_VIEW_BATCH, DIAGRAM_VIEW_DIAGRAM_ID, DIAGRAM_VIEW_PROJECT_ID, DIAGRAM_VIEW_TASK_ID } from '../diagram-view-protocol.mjs'

const ROUTE = /^\/api\/lattice\/charts\/([^/]+)\/diagram\/events$/u
const NOT_FOUND = new Set(['DIAGRAM_NOT_FOUND', 'LATTICE_CHART_NOT_FOUND'])
// A build call that ended after this long hit its time limit: the build is still queued or running.
const BUILD_TIMED_OUT_MS = 190_000

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
function changes(before, after) {
  const known = new Map(before.map(item => [item.id, item])), present = new Set(after.map(item => item.id))
  return { changed: after.filter(item => !same(known.get(item.id), item)), removed: before.filter(item => !present.has(item.id)).map(item => item.id) }
}

/** What to send a stream that was last sent `last`: null (nothing), or {event, data} without the version. */
export function difference(last, next) {
  const head = { epoch: next.epoch, at: next.at, degraded: next.degraded }
  const whole = { event: 'snapshot', data: { schema: 'bellteam.diagram-view.v1', ...head, status: next.status, diagram: next.diagram, ...next.path && { path: next.path } } }
  if (!last || last.epoch !== next.epoch || last.status !== next.status || !last.diagram !== !next.diagram || next.diagram && last.diagram.id !== next.diagram.id) return whole
  if (!next.diagram) return same(last.degraded, next.degraded) ? null : { event: 'change', data: { ...head, nodes: [], edges: [], removedEdges: [], removedNodes: [] } }
  const a = last.diagram, b = next.diagram, nodes = changes(a.nodes, b.nodes), edges = changes(a.edges, b.edges)
  const extra = Object.fromEntries(['related', 'tasks'].filter(key => !same(a[key], b[key])).map(key => [key, b[key]]))
  if (!nodes.changed.length && !nodes.removed.length && !edges.changed.length && !edges.removed.length && !Object.keys(extra).length
    && a.width === b.width && a.height === b.height && same(last.degraded, next.degraded)) return null
  // A new layout: the whole diagram is no bigger than the difference.
  if (nodes.changed.length > b.nodes.length / 2 && b.nodes.length > 4) return whole
  return { event: 'change', data: { ...head, nodes: nodes.changed, edges: edges.changed, removedEdges: edges.removed, removedNodes: nodes.removed,
    width: b.width, height: b.height, ...extra } }
}

export function createDiagramViewApi({ facade, internal, heartbeatMs = 15000, now = Date.now }) {
  const charts = new Map()
  const viewKey = view => `${view.diagram ?? ''} ${view.task ?? ''}`

  const chartOf = projectId => {
    let chart = charts.get(projectId)
    if (chart) return chart
    chart = { projectId, streams: new Set(), opening: 0, build: null, building: false, again: false, queued: false, chain: Promise.resolve(), unsubscribe: null }
    chart.unsubscribe = facade.onChange(projectId, () => { refresh(chart); void build(chart) })
    charts.set(projectId, chart)
    return chart
  }
  const release = chart => {
    if (chart.streams.size || chart.opening || charts.get(chart.projectId) !== chart) return
    chart.unsubscribe()
    charts.delete(chart.projectId)
  }
  const watched = chart => charts.get(chart.projectId) === chart
  // One render at a time per chart, so a stream never gets an older diagram after a newer one.
  const serial = (chart, task) => {
    const result = chart.chain.then(task)
    chart.chain = result.catch(() => {})
    return result
  }
  const end = stream => { stream.close(); stream.response.end() }
  const deliver = (stream, view, epoch) => {
    if (stream.closed) return
    if (view.missing) {
      if (view.missing === 'gone') stream.response.write('event: gone\ndata: {}\n\n')
      return end(stream)
    }
    const next = { epoch, at: new Date(now()).toISOString(), status: view.status, degraded: view.degraded, diagram: view.diagram, ...stream.view.task && { path: view.path } }
    const message = difference(stream.last, next)
    if (!message) return
    stream.last = next
    const version = ++stream.version
    stream.response.write(`event: ${message.event}\nid: ${epoch}:${version}\ndata: ${JSON.stringify({ ...message.data, version })}\n\n`)
  }

  function refresh(chart) {
    if (chart.queued) return
    chart.queued = true
    serial(chart, async () => {
      chart.queued = false
      const streams = [...chart.streams]
      const views = [...new Map(streams.map(stream => [viewKey(stream.view), stream.view])).values()]
      for (let i = 0; i < views.length; i += DIAGRAM_VIEW_BATCH) {
        const result = await facade.refresh({ projectId: chart.projectId, views: views.slice(i, i + DIAGRAM_VIEW_BATCH), build: chart.build })
        for (const view of result.views) for (const stream of streams) if (viewKey(stream.view) === viewKey(view.request)) deliver(stream, view, result.epoch)
      }
    // The child is gone or exchanging: the apps reconnect.
    }).catch(() => { for (const stream of [...chart.streams]) end(stream) })
  }

  // A build that ran out of time is joined again; one that was interrupted or did not answer is asked once more,
  // which waits for the next lattice child. No timer.
  async function build(chart) {
    if (chart.building) { chart.again = true; return }
    chart.building = true
    do {
      chart.again = false
      chart.build = 'pending'
      let result = null
      for (let retried = false; watched(chart);) {
        const start = now()
        try { result = await facade.build(chart.projectId) } catch { result = null }
        if (result && result.result !== 'interrupted') break
        if (!result && now() - start >= BUILD_TIMED_OUT_MS) continue
        if (retried) break
        retried = true
      }
      chart.build = result?.result ?? 'failed'
      if (watched(chart)) refresh(chart)
    } while (chart.again && watched(chart))
    chart.building = false
  }

  return async (request, response, url) => {
    const match = ROUTE.exec(url.pathname)
    if (!match) return false
    if (internal) return json(response, 403, { error: 'DIAGRAM_VIEW_OWNER_REQUIRED' })
    if (request.method !== 'GET') return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
    if (!facade) return json(response, 503, { error: 'DIAGRAM_VIEW_UNAVAILABLE' })
    const projectId = match[1], view = { diagram: url.searchParams.get('diagram') || null, task: url.searchParams.get('task') || null }
    if (!DIAGRAM_VIEW_PROJECT_ID.test(projectId)) return json(response, 404, { error: 'LATTICE_CHART_NOT_FOUND' })
    if (view.diagram && !DIAGRAM_VIEW_DIAGRAM_ID.test(view.diagram) || view.task && !DIAGRAM_VIEW_TASK_ID.test(view.task))
      return json(response, 404, { error: 'DIAGRAM_NOT_FOUND' })
    if (request.destroyed || response.destroyed) return true

    const chart = chartOf(projectId)
    const stream = { view, response, version: 0, last: null, closed: false, heartbeat: null }
    stream.close = () => {
      if (stream.closed) return
      stream.closed = true
      clearInterval(stream.heartbeat)
      chart.streams.delete(stream)
      release(chart)
    }
    chart.opening++
    response.on('close', stream.close)
    try {
      // Opening the top diagram is what may start a build; another diagram asks only when nothing has yet.
      if (!view.diagram || view.diagram === 'index' || chart.build === null) void build(chart)
      await serial(chart, async () => {
        const result = await facade.snapshot({ projectId, views: [view], build: chart.build })
        const first = result.views[0]
        if (stream.closed) return
        if (first.missing) { stream.close(); return json(response, 404, { error: 'DIAGRAM_NOT_FOUND' }) }
        response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive' })
        deliver(stream, first, result.epoch)
        chart.streams.add(stream)
        stream.heartbeat = setInterval(() => response.write(': hb\n\n'), heartbeatMs)
      })
    } catch (error) {
      stream.close()
      if (response.headersSent) response.end()
      else if (NOT_FOUND.has(error?.code)) json(response, 404, { error: error.code })
      else json(response, 503, { error: 'DIAGRAM_VIEW_UNAVAILABLE' })
    } finally {
      chart.opening--
      release(chart)
    }
    return true
  }
}
