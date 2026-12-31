// Pure projection of one Lattice display read into a chart (docs/architecture/modules/lattice/README.md, Projection rules). No I/O.
const DISPLAY = ['verified', 'unverified', 'last_verified', 'unavailable']
const STATUS = ['pending', 'in-progress', 'blocked', 'done', 'retired']
const AUDIT_PENDING = new Set(['gate_ready', 'reviewing', 'rejected'])
const text = value => typeof value === 'string' && value !== '' ? value : null
const stamp = value => typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? value : null
const later = (a, b) => !a ? b : !b ? a : Date.parse(b) > Date.parse(a) ? b : a
const list = value => Array.isArray(value) ? value : []
const ref = value => text(value?.plan_key) && text(value?.task_id) ? `${value.plan_key}/${value.task_id}` : null
const finished = card => card.state === 'done' || card.state === 'retired'

// The authored lane names a member by Bot id or by name; anything else stays plain lane text for the screens.
// `owner` is the reserved value for the Owner (指揮官), who has no Bot id; lane `approval-box` (決裁箱, Owner 2026-11-16) is the Owner-wait lane, `owner` / `指揮官` its retired spellings. Shared with the prompt sweep (nudge.mjs).
export function laneResolver(members) {
  const live = members.filter(member => !member.deleting), bots = new Set(live.map(member => member.id))
  const named = new Map(live.map(member => [String(member.name).toLowerCase(), member.id]))
  return lane => !lane ? null : bots.has(lane) ? lane : ['approval-box', '決裁箱', 'owner', '指揮官'].includes(lane.toLowerCase()) ? 'owner' : named.get(lane.toLowerCase()) ?? null
}

// Malformed fields drop only the task or edge they belong to. An unverified read has no journal, so producers fall back to the lane.
// elsewhere(projectId, cardId) -> {chartName, title, producer} | null: the other chart's memo, if the child holds one (core.mjs).
// A 接続 (Lattice 0.104.0 `connections`: another chart's task, a schedule, a Bot's 優先接続) is never an edge or a wait: it only rides on its card.
// ready: Map (a Set also works, with no order data) of `plan/task` ids -> {rank, goal} from Lattice's `todo status` `next_ready` (K9), or null when Lattice gave no answer. Whether a task can start is Lattice's fact (a448): this file never works it out from edges.
export function projectChart({ read, ready = null, focus = null, members = [], previous = null, elsewhere = () => null }) {
  const state = DISPLAY.includes(read?.state) ? read.state : 'unavailable'
  const raw = state === 'unverified'
  const assigned = laneResolver(members)
  const cards = new Map(), deps = [], cross = [], phases = [], auditPending = [], parents = new Map()
  // Facts of a task connected on another chart: external_tasks, keyed `<project>:<plan>/<task>`.
  const outside = new Map(list(read?.external_tasks).filter(item => text(item?.project_id) && ref(item)).map(item => [`${item.project_id}:${ref(item)}`, item]))
  let first = null, updatedAt = null
  // Archived plans are not in `members`; their last activity still moves the chart (Lattice 0.138.0).
  updatedAt = stamp(read?.archive?.last_activity_at)
  // The finished trees still in the working store: counted in `closed`, so they are not cards as well (Lattice 0.138.0 no longer filters them).
  const closedIds = new Set(list(read?.closed && read.trees).filter(tree => Number(tree?.total) > 0 && Number(tree.finished) >= Number(tree.total)).flatMap(tree => list(tree.tasks).map(ref)))
  const runningSince = new Map() // card id -> start of the current run (L32); the snapshot's started_at survives a plan revision
  const sessions = new Map() // card id -> Lattice started.session (>= 0.137.0); absent = holder unknown
  const holders = new Map(), diagrams = new Map() // card id -> started.agent; Lattice's per-task `diagrams` row (>= 0.141.0). Both off-wire (diagram gate).
  const addedAt = new Map() // card id -> task creation time, for the sweep's clone grace; never on the wire card
  for (const member of list(read?.store?.members)) {
    const plan = member?.plan, key = text(plan?.plan_key)
    if (!key) continue
    const phaseIds = new Set(), phaseMeta = new Map()
    for (const phase of list(plan.phases)) {
      const id = text(phase?.phase_id)
      if (id && !phaseIds.has(id)) {
        phaseIds.add(id)
        const title = text(phase.title)
        phases.push({ id: `${key}/${id}`, title })
        phaseMeta.set(id, { title, gatePolicy: text(phase.gate_policy) })
      }
    }
    if (!raw && state === 'verified') {
      // activity.first is the first event of the current revision (a worker after a revise), never the plan's creator; K3 `created_by` is the v1 genesis creator.
      const owner = assigned(text(member?.created_by?.agent)) ?? assigned(text(member?.coordination?.declared_by?.agent)) ?? null
      const enforced = member?.coordination?.mode === 'enforced'
      for (const phase of list(member?.phases)) {
        const pid = text(phase?.phase_id), pStatus = text(phase?.status)
        if (!pid || !AUDIT_PENDING.has(pStatus)) continue
        const meta = phaseMeta.get(pid)
        auditPending.push({ plan: key, phaseId: pid, title: meta?.title ?? null, status: pStatus,
          auditRequired: enforced && meta?.gatePolicy === 'heavy', owner })
      }
    }
    const states = new Map(list((raw ? member.snapshot : member)?.tasks).map(task => [task?.task_id, task]))
    // Lattice's compact read (K3): what the journal gives the screens, already reduced. An unverified raw member has none.
    const starts = new Map(), changed = new Map(), added = new Map(), addedTimes = new Map(), activity = raw ? null : member.activity
    // A task with no `added.at` falls back to the plan's genesis time.
    const planCreatedAt = raw ? null : stamp(member.plan_created_at) ?? stamp(member.created_by?.at)
    const firstAt = stamp(activity?.first?.at)
    if (firstAt && (!first || Date.parse(firstAt) < Date.parse(first.at))) first = { at: firstAt, agent: text(activity.first.agent) }
    updatedAt = later(updatedAt, stamp(activity?.last_at))
    for (const item of list(activity?.tasks)) {
      const id = text(item?.task_id), at = stamp(item?.started?.at), agent = text(item?.started?.agent)
      if (!id) continue
      changed.set(id, later(changed.get(id) ?? null, stamp(item.changed_at)))
      if (agent) { starts.set(id, { agent, at }); holders.set(`${key}/${id}`, agent) }
      if (text(item.started?.session)) sessions.set(`${key}/${id}`, item.started.session)
      if (text(item.added?.agent)) added.set(id, item.added.agent)
      if (stamp(item.added?.at)) addedTimes.set(id, item.added.at)
    }
    for (const task of list(plan.tasks)) {
      const taskId = text(task?.task_id), entry = states.get(taskId)
      const status = entry === undefined ? 'pending' : String(entry?.status).replace('_', '-')
      if (!taskId || !STATUS.includes(status) || closedIds.has(`${key}/${taskId}`)) continue
      const lane = task.lane === 'main' ? null : text(task.lane), start = starts.get(taskId), addedBy = added.get(taskId) // `main` is Lattice's default lane, not an owner
      const created = addedTimes.get(taskId) ?? planCreatedAt
      if (created) addedAt.set(`${key}/${taskId}`, created)
      if (status === 'in-progress') runningSince.set(`${key}/${taskId}`, stamp(entry?.started_at) ?? start?.at ?? null)
      cards.set(`${key}/${taskId}`, { id: `${key}/${taskId}`, plan: key, taskId, title: text(task.title) ?? taskId,
        doneCondition: text(task.done_condition), designMemo: text(task.design_memo), state: status, lane,
        producer: (status === 'done' || status === 'retired') && lane ? assigned(lane) : start?.agent ?? assigned(lane), startedAt: start?.at ?? null, changedAt: changed.get(taskId) ?? null,
        blockedReason: status === 'blocked' ? text(entry.blocked_reason) : null, depth: 0,
        phase: phaseIds.has(task.phase_id) ? `${key}/${task.phase_id}` : null, parent: null,
        doneAt: status === 'done' ? stamp(entry?.done_at) ?? changed.get(taskId) ?? null : status === 'retired' ? changed.get(taskId) ?? null : null, archived: false, counted: true, ...addedBy && { addedBy }, ...task.kind === 'bug' && { kind: 'bug' } })
      if (text(task.parent_task_id)) parents.set(`${key}/${taskId}`, `${key}/${task.parent_task_id}`)
    }
    for (const item of list(member?.diagrams)) if (text(item?.task_id)) diagrams.set(`${key}/${item.task_id}`, item)
    for (const dep of list(plan.hard_dependencies)) deps.push([ref(dep?.from), ref(dep?.to)])
    for (const join of list(plan.joins)) for (const after of list(join?.after)) deps.push([ref(after), ref(join?.before)])
    for (const item of list(member.cross_plan_dependencies)) { // live edges only: Lattice drops a removed one
      const from = item?.from, to = item?.to
      if (text(from?.project_id) && text(to?.project_id) && from.project_id !== to.project_id) continue // another chart's task: a 接続, read from `connections`
      cross.push([ref(from), ref(to)])
    }
  }
  // A parent must exist, differ from the card and not close a cycle; otherwise the card hangs from its phase.
  for (const [id, parent] of parents) {
    let up = parent
    while (up && up !== id && cards.has(up)) up = cards.get(up).parent
    if (cards.has(parent) && up !== id) cards.get(id).parent = parent
  }
  deps.push(...cross)

  const next = new Map(), before = new Map(), edges = []
  const reaches = (from, to, seen = new Set()) => from === to || !seen.has(from) && seen.add(from) && (next.get(from) ?? []).some(id => reaches(id, to, seen))
  for (const [from, to] of deps) {
    if (!cards.has(from) || !cards.has(to) || from === to || next.get(from)?.includes(to) || reaches(to, from)) continue
    next.set(from, [...next.get(from) ?? [], to]); before.set(to, [...before.get(to) ?? [], from])
    edges.push({ from, to, waiting: !finished(cards.get(from)) && !finished(cards.get(to)) })
  }
  // Open 接続 per card (Lattice `connections`; only `open` entries count). A task of another chart: ref = its `externals[]` id.
  const externals = new Map(), news = [], links = new Map(list(read?.connections).map(item => [ref(item), item])), waiting = new Map(list(read?.waiters).map(item => [ref(item), item]))
  const validProject = project => /^[a-z0-9][a-z0-9-]{0,62}$/u.test(project)
  for (const card of cards.values()) {
    card.connections = []
    for (const entry of list(links.get(card.id)?.connections)) {
      const kind = entry?.kind, [project, plan, task] = String(entry?.ref).split('/')
      // What the lane is told of (README L26, K11 (a)): every state of a task or schedule entry, for the sweep only, never on the wire.
      if ((kind === 'task' ? validProject(project) && plan && task : kind === 'schedule' && text(entry.ref)) && ['open', 'settled', 'gone'].includes(entry.state ?? 'open')) {
        const known = kind === 'task' ? elsewhere(project, `${plan}/${task}`) : null
        news.push({ cardId: card.id, ref: entry.ref, kind, state: entry.state ?? 'open', reason: text(entry.state_reason), content: kind === 'task' ? text(entry.target_content_digest) : null,
          targetTitle: known?.title ?? null, chartName: known?.chartName ?? null })
      }
      if (!['task', 'schedule', 'priority'].includes(kind) || (entry.state ?? 'open') !== 'open') continue
      const item = { kind, state: 'open', reason: text(entry.reason), since: stamp(entry.since) }
      if (kind === 'priority') item.agent = text(entry.agent)
      else if (kind === 'schedule') { if (!text(entry.ref)) continue; item.ref = entry.ref }
      else {
        if (!validProject(project) || !plan || !task) continue // a malformed ref drops only this entry
        const id = `${project}:${plan}/${task}`, found = outside.get(id), known = elsewhere(project, `${plan}/${task}`), status = String(found?.status).replace('_', '-')
        if (!externals.has(id)) externals.set(id, { id, projectId: project, cardId: `${plan}/${task}`, chartName: known?.chartName ?? null, title: known?.title ?? null,
          state: STATUS.includes(status) && !text(found?.reason) ? status : null, finished: found?.finished === true, producer: known?.producer ?? null })
        item.ref = id
      }
      card.connections.push(item)
    }
    // Who waits on this card (K11 (b), README L27): open task 接続 of other charts, from Lattice's `waiters`; a retired waiter is not a next step.
    const waiters = []
    for (const entry of list(waiting.get(card.id)?.waiters)) {
      const status = String(entry?.status).replace('_', '-')
      if (entry?.kind !== 'task' || (entry.state ?? 'open') !== 'open' || status === 'retired' || !validProject(entry.project_id) || !ref(entry)) continue
      const id = `${entry.project_id}:${ref(entry)}`, known = elsewhere(entry.project_id, ref(entry))
      if (!externals.has(id)) externals.set(id, { id, projectId: entry.project_id, cardId: ref(entry), chartName: known?.chartName ?? null, title: known?.title ?? text(entry.title),
        state: STATUS.includes(status) ? status : null, finished: status === 'done', producer: known?.producer ?? null })
      waiters.push({ ref: id, reason: text(entry.reason), since: stamp(entry.since) })
    }
    if (waiters.length) card.waiters = waiters.sort((a, b) => (a.since ? Date.parse(a.since) : Infinity) - (b.since ? Date.parse(b.since) : Infinity) || a.ref.localeCompare(b.ref))
    if (card.state === 'pending' && ready?.has(card.id)) card.state = 'ready'
  }
  // Trees come from Lattice (display read `trees`, 0.100.0; Owner: BellTeam computes no trees). A card in no tree is a tree of one.
  const treeOf = new Map((read?.store ? read.trees ?? [] : []).flatMap(tree => (tree?.tasks ?? []).map(task => [`${task?.plan_key}/${task?.task_id}`, tree])))
  const treeDone = card => { const tree = treeOf.get(card.id); return tree ? Number(tree.finished) >= Number(tree.total) : finished(card) }
  // Owner 2026-11-14 (README Projection rules): a finished card leaves once all its next cards are finished; one with no next card
  // (single or last) leaves at once (a109). Every task of a tree not fully finished is counted, hidden ones included.
  for (const card of cards.values()) {
    const after = next.get(card.id) ?? []
    card.archived = finished(card) && after.every(id => finished(cards.get(id)))
    card.counted = !treeDone(card)
  }
  const open = new Map([...cards.keys()].map(id => [id, (before.get(id) ?? []).filter(from => cards.has(from)).length]))
  for (const queue = [...open].filter(([, n]) => n === 0).map(([id]) => id); queue.length;) {
    const id = queue.shift()
    for (const to of next.get(id) ?? []) {
      // An archived card adds no column: the leftmost shown card is column 0 (Owner 2026-11-14, a108).
      cards.get(to).depth = Math.max(cards.get(to).depth, cards.get(id).archived ? 0 : cards.get(id).depth + 1)
      open.set(to, open.get(to) - 1)
      if (open.get(to) === 0) queue.push(to)
    }
  }
  const waits = edges.filter(edge => edge.waiting).map(edge => {
    const waiter = cards.get(edge.to), maker = cards.get(edge.from)
    return { waiter: waiter.producer, waitingCard: waiter.id, forCard: maker.id, producer: maker.producer, producerState: maker.state,
      since: later(maker.changedAt, waiter.changedAt) }
  }).sort((a, b) => (a.since ? Date.parse(a.since) : Infinity) - (b.since ? Date.parse(b.since) : Infinity) || (a.waitingCard + a.forCard).localeCompare(b.waitingCard + b.forCard))
  // Fractions count only what the tree shows: the archived flag above, no second rule (Owner 2026-11-14, task a96).
  const all = [...cards.values()], counted = all.filter(card => card.counted), count = state => counted.filter(card => card.state === state).length
  // `closed` (Lattice's open read, a457): the finished tasks of closed trees, which this read does not carry.
  const closedTasks = Number.isInteger(read?.closed?.tasks) && read.closed.tasks >= 0 ? read.closed.tasks : 0
  // Oldest goal (README, Oldest-goal focus): Lattice's focus {planKey, goalCardIds, cardIds}, carried as read; only a verified store has one.
  const oldestGoal = state === 'verified' ? focus : null
  return { state, verifiedAt: stamp(read?.verified_at), closedTasks, oldestGoal, focus: ready instanceof Map ? ready : new Map(), sessions, holders, diagrams, addedAt, runningSince, cards: all, edges, waits, phases, auditPending, externals: [...externals.values()], news,
    memberIds: [...new Set([...all.map(card => card.producer), ...waits.map(wait => wait.waiter), ...[...externals.values()].map(item => item.producer),
      ...all.flatMap(card => card.connections.map(entry => entry.agent))].filter(id => id && id !== 'owner'))].sort(),
    counts: { total: counted.length, done: count('done') + count('retired'), working: count('in-progress'), blocked: count('blocked'),
      waiting: new Set(edges.filter(edge => edge.waiting).map(edge => edge.to)).size, connections: counted.reduce((sum, card) => sum + card.connections.length, 0) },
    createdBy: first?.agent ?? previous?.createdBy ?? null, updatedAt: updatedAt ?? previous?.updatedAt ?? null }
}

// One page of Lattice's closed-tree history (K10, README L24) as snapshot-shaped cards. Pure; a malformed task drops only itself.
// Only a verified or last_verified store has history: any other state gives no cards and no next page.
export function projectHistory({ result, members = [] }) {
  const state = DISPLAY.includes(result?.state) ? result.state : 'unavailable'
  const assigned = laneResolver(members), has = state === 'verified' || state === 'last_verified'
  const cards = []
  for (const task of has ? list(result.tasks) : []) {
    const plan = text(task?.plan_key), taskId = text(task?.task_id), status = String(task?.status).replace('_', '-')
    if (!plan || !taskId || (status !== 'done' && status !== 'retired')) continue
    const lane = task.lane === 'main' ? null : text(task.lane), started = task.activity?.started
    // A finished card with a lane shows the lane's member, else the Bot that started it (the same rule as projectChart).
    cards.push({ id: `${plan}/${taskId}`, plan, taskId, title: text(task.title) ?? taskId, doneCondition: text(task.done_condition), designMemo: text(task.design_memo),
      state: status, lane, producer: lane ? assigned(lane) : text(started?.agent), startedAt: stamp(started?.at), changedAt: stamp(task.activity?.changed_at), blockedReason: null, depth: 0,
      phase: null, parent: null, doneAt: stamp(task.finished_at) ?? stamp(task.done_at), archived: true, counted: false, connections: [], ...task.kind === 'bug' && { kind: 'bug' },
      ...['elsewhere', 'deleted'].includes(task.stored) && { stored: task.stored } })
  }
  return { state, closed: Number.isInteger(result?.closed?.tasks) && result.closed.tasks >= 0 ? result.closed.tasks : 0, cards,
    memberIds: [...new Set(cards.map(card => card.producer).filter(id => id && id !== 'owner'))].sort(), next: has ? text(result.next_cursor) : null }
}
