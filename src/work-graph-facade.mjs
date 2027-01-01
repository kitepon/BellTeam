import { readCurrentWork } from './current-work-contract.mjs'
import watchMachine from './work-graph-facade.machine.json' with { type: 'json' }
// Parent side of the work-graph child (docs/architecture/modules/runtime/work-graph-child.md).
// Provider invalidations become one serialized root 'refresh'; batches go to the body's SSE subscribers.
const unavailable = () => Object.assign(new Error('WORK_GRAPH_UNAVAILABLE'), { code: 'WORK_GRAPH_UNAVAILABLE', status: 503 })

export function createWorkGraphFacade({ controller, bots, rooms, transport, ownWork = () => false, ownWorkMs = 5000, clones = null, coalesceMs = 100, setTimer = setTimeout, clearTimer = clearTimeout }) {
  const subscribers = new Set(), stops = []
  let chain = Promise.resolve(), session = 0, timer = null, nextTimer = null, watch = watchMachine.initial
  // work-graph-facade.machine.json: false when the event has no transition here.
  const step = event => {
    const next = watchMachine.states[watch].on[event]?.target
    if (next) watch = next
    return Boolean(next)
  }

  const call = (method, params) => {
    const result = chain.then(() => controller.request(method, params)).catch(() => { throw unavailable() })
    chain = result.catch(() => {})
    return result
  }

  const refresh = mine => call('refresh', {}).then(value => {
    if (mine !== session) return
    if (value?.batch) for (const send of subscribers) try { send(value.batch) } catch {}
    clearTimer(nextTimer); nextTimer = null
    // a61: no provider signals the end of a member's own work, so re-check while one reads working by it.
    const wait = subscribers.size && ownWork() ? Math.min(value?.nextRefreshMs ?? ownWorkMs, ownWorkMs) : value?.nextRefreshMs
    if (wait != null) nextTimer = setTimer(() => { nextTimer = null; request() }, Math.max(0, wait))
  }, () => {})

  function request() {
    if (!step('INVALIDATE')) return
    const mine = session
    timer = setTimer(() => { timer = null; step('FIRE'); void refresh(mine) }, coalesceMs)
  }

  function start() {
    const mine = ++session
    step('SUBSCRIBE')
    for (const [owner, name] of [[transport, 'watchCurrentTurn'], [transport, 'watchQueue'], [bots, 'watch'], [rooms, 'watch'], [clones, 'watchActiveCounts']]) {
      if (typeof owner?.[name] !== 'function') continue
      void Promise.resolve().then(() => owner[name](() => request())).then(stop => {
        if (typeof stop !== 'function') return
        if (mine === session) stops.push(stop); else stop()
      }, () => {})
    }
  }

  function stop() {
    session++
    step('UNSUBSCRIBE_LAST')
    for (const close of stops.splice(0)) try { close() } catch {}
    clearTimer(timer); clearTimer(nextTimer); timer = nextTimer = null
  }

  return {
    // The child's snapshot returns stored state, so a refresh (published to current subscribers) runs first on the same chain.
    snapshot: () => { void refresh(session); return call('snapshot', {}) },
    subscribe(send) {
      subscribers.add(send)
      if (subscribers.size === 1) start()
      return () => { if (subscribers.delete(send) && !subscribers.size) stop() }
    },
  }
}

// Effects the child may call, inside a root call, over existing public ports. Only the listed fields leave the parent.
export function createWorkGraphEffects({ bots, transport, messagePage, seatClones = () => null }) {
  // Rows carry exactly the agreed keys and types; the child's channel rejects anything else.
  const text = value => value == null ? '' : String(value)
  const textOrNull = value => value == null ? null : String(value)
  const time = value => typeof value === 'number' ? new Date(value).toISOString() : textOrNull(value)
  const turn = value => ({ turnId: textOrNull(value?.turnId), startedAt: time(value?.startedAt) })
  let own = false
  const effect = async (method, params) => {
    if (method === 'members.list') return { members: (await bots.listForClient()).map(item => ({ id: text(item.id), name: text(item.name),
      color: text(item.color), avatarVersion: text(item.avatarVersion), deleting: item.deleting === true })) }
    if (method === 'queue.read') return { items: (await transport.queueItems({})).map(item => ({ status: text(item.status), context: text(item.context),
      contextId: textOrNull(item.contextId), groupId: textOrNull(item.groupId), from: textOrNull(item.from), target: textOrNull(item.target),
      // Kiro's once-per-request Japanese summary; the raw body never leaves the parent.
      requestSummary: textOrNull(item.requestSummary), image: Boolean(item.image), steered: item.steered === true, startedAt: item.startedAt ?? null,
      // Execution's label for a running read-only fork (work-graph W4); absent = main seat.
      ...(item.seat ? { seat: { kind: text(item.seat.kind), forkId: textOrNull(item.seat.forkId) } } : {}) })) }
    // SC6: {} while seat-clones is absent or has published nothing.
    if (method === 'clones.read') return { counts: seatClones()?.activeCounts() ?? {} }
    if (method === 'room.messages') {
      const page = await messagePage('rooms', params.roomId, new URL('http://work-graph.local/?limit=50'))
      return { items: (page?.items ?? []).map(item => ({ id: text(item.id), routing: item.routing && Array.isArray(item.routing.responders)
        ? { responders: item.routing.responders.map(String), status: text(item.routing.status) } : null })) }
    }
    if (method === 'turns.read') {
      if (typeof transport.currentTurn !== 'function') return { unsupported: true }
      try {
        const rows = await Promise.all(params.botIds.map(async id => {
          // The edge label is the receiver's Japanese work summary (GET /api/bots currentWork), never a message body.
          // a61 (Owner 2026-11-13 15:5x): state is the one execution judgement, exactly what GET /api/bots shows.
          const work = readCurrentWork(transport, bots.get?.(id) ?? null)
          const native = turn(await transport.currentTurn(id, { startedAt: true }))
          return [id, { state: work.state, ...native, summary: work.summary, summaryStatus: work.summaryStatus, own: ['background', 'subagent'].includes(work.reason?.kind) }]
        }))
        own = rows.some(([, row]) => row.own)
        return { turns: Object.fromEntries(rows.map(([id, { own: _, ...row }]) => [id, row])) }
      } catch (error) {
        if (error?.code === 'EXECUTION_REQUEST_INVALID' || /EXECUTION_REQUEST_INVALID/u.test(error?.message ?? '')) return { unsupported: true }
        throw error
      }
    }
    throw Object.assign(new Error('WORK_GRAPH_EFFECT_INVALID'), { code: 'WORK_GRAPH_EFFECT_INVALID', status: 400 })
  }
  // The facade's own-work re-check (a61) reads whether the last turns.read saw a member working by own work.
  effect.ownWork = () => own
  return effect
}
