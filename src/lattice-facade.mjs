// Parent side of the lattice child (docs/architecture/modules/runtime/lattice-child.md).
// Reads go at once; writes one at a time per lane (a project, or `shared`), lanes beside each other, seat writes first, background after (doc: Call queue; the child runs reads beside writes).
// While any chart has subscribers, one timer drives a root 'refresh'.
// `cause` names the path that fired (lattice-child.md: LATTICE_UNAVAILABLE causes); it rides on the error, in the message the seat reads, and in one server log line.
const TOKEN = /^[A-Z][A-Z0-9_]{0,47}$/u
const token = value => typeof value === 'string' && TOKEN.test(value) ? value : null
const unavailable = cause => Object.assign(new Error(`LATTICE_UNAVAILABLE (cause ${cause})`), { code: 'LATTICE_UNAVAILABLE', status: 503, cause })
// What the parent can tell of a child or controller error; a child that sends its own `cause` token is believed (shortcut: the wire does not carry one yet, Flora).
const causeOf = error => token(error?.cause) ?? (error?.code === 'LATTICE_NOT_ACCEPTED' ? 'CHILD_NOT_ACCEPTED'
  : error?.code === 'LATTICE_NOT_ACCEPTING' ? 'PARENT_NOT_ACCEPTING'
  : error?.code === 'LATTICE_UNAVAILABLE' ? 'CHILD_UNAVAILABLE'
  : /^LATTICE_/u.test(error?.code) ? token(error.code.replace(/^LATTICE_/u, 'CHILD_')) ?? 'CHILD_UNKNOWN' : token(error?.code && `PARENT_${error.code}`) ?? 'PARENT_UNKNOWN')
// Not an error: the write was accepted and has not finished, running or queued behind others (docs/architecture/modules/runtime/lattice-child.md: Call queue).
// A Gemini Web caller (harness 'gemini-web') is never shown command syntax: the same facts in plain words (Owner 2026-12-17).
const pending = natural => ({ exitCode: null, result: { schema: 'bellteam.lattice-write-pending.v1', code: 'LATTICE_WRITE_PENDING',
  next_action: natural ? 'Your change was accepted; please carry on with your work and do not send it again. A message comes only if it is refused or fails.'
    : 'The write is accepted (running, or waiting behind other writes): go on with your work. Do not resend and do not poll todo show: a message comes only if it is refused or fails.' }, stdout: null, stderr: null })
// Request errors the caller can act on keep their code; anything else means the child is not serving.
// A seat run over the 16 MiB module frame is a size refusal, not an outage: Lattice is up, nothing is filed (BugHub d0a42588 r5, Tronie ruling 2026-12-13).
const TOO_LARGE_NEXT = 'The answer is larger than the 16 MiB limit between the parts (the full display read of a large chart is). Ask for less: add --open to todo display read, or --plan <key> / --task <id>, or use todo status, todo display history --limit, plan list.'
const TOO_LARGE_NATURAL = 'The answer is too large to return. Please ask for a smaller part of the chart, such as one plan or one task.'
// A write that certainly never reached the child keeps that fact through the rewrap; the clone ports need it (refused against unknown).
const keepOutcome = (failed, error) => error?.outcome === 'not_accepted' ? Object.assign(failed, { outcome: 'not_accepted' }) : failed
const tooLarge = natural => { const next = natural ? TOO_LARGE_NATURAL : TOO_LARGE_NEXT; return Object.assign(new Error(`LATTICE_RESULT_TOO_LARGE: ${next}`), { code: 'LATTICE_RESULT_TOO_LARGE', status: 413, next_action: next }) }
const PASS = new Set(['LATTICE_CHART_NOT_FOUND', 'LATTICE_PROJECT_INVALID', 'LATTICE_INPUT_CONFLICT', 'LATTICE_COMMAND_NOT_SEAT_SURFACE', 'LATTICE_INVALID', 'LATTICE_NAME_INVALID', 'LATTICE_OWNER_TASK_REFUSED'])
const SLICE = 50
// Owner 2026-11-12: 「では、1分で。」 (README L13).
export const NUDGE_MS = 60_000
import { latticeRunReads, latticeWriteLane, LATTICE_READ_METHODS } from './lattice-protocol.mjs'
import writeMachine from './lattice-write.machine.json' with { type: 'json' }
import { readSchedules } from './lattice/schedules-read.mjs'

// lattice-write.machine.json: one queued write. An event without a transition changes nothing.
const step = (job, event) => { job.state = writeMachine.states[job.state].on?.[event]?.target ?? job.state }
const toldPending = job => job.state === 'pending' || job.state === 'late'
const READS = new Set(LATTICE_READ_METHODS)
const BACKGROUND = new Set(['nudge', 'deliver'])
// Writes in flight at once; the child takes 8 root calls, reads included.
export const MAX_WRITES = 4
// Background writes and unblock: a write queued longer is never sent (nobody can read its answer late).
export const QUEUE_WAIT_MS = 50_000
// Extension writes keep their place in the lane until sent, however long the lane was busy (L20: a queued ownerTask is not discarded by age).
const NO_AGE_EXPIRY = new Set(['ownerTask', 'link', 'unlink', 'repoBinding.set', 'repoBinding.delete'])
// Seat-clone writes: nobody reads their error and they are asked again, so a queue expiry is not an outage.
const CLONE_WRITES = new Set(['tasks.note', 'tasks.start', 'tasks.release', 'tasks.createAdhoc', 'tasks.archiveAdhoc'])
// A tasks.note still unanswered this long after its IPC deadline is a hung child: above the child chain (120 s + 60 s), below seat-clones' 600 s effect budget.
export const NOTE_HUNG_MS = 150_000
// Writes after which a chart's diagrams may differ (notes and reads change nothing they show).
const CHANGES = new Set(['run', 'ownerTask', 'unblock', 'tasks.start', 'tasks.release', 'tasks.createAdhoc', 'tasks.archiveAdhoc', 'repoBinding.set', 'repoBinding.delete'])
// Seat writes: Claude Code aborts the MCP call at 60 s ("The operation timed out."), so the seat gets a definite answer first (a162).
export const SEAT_ANSWER_MS = 40_000

// Late answer: the one-line refusal or failure of a write that was answered PENDING (never `input`; the first 8 args only).
export function lateAnswerText({ projectId, args, value, error, natural = false }) {
  if (natural) {
    const result = error ? 'did not finish normally and may not have been saved; please look at the chart once to confirm'
      : `was refused (${value.result?.code ?? `exit ${value.exitCode}`})`
    return `Lattice: your earlier change to chart ${projectId} ${result}. Please do not send it again.`.slice(0, 1500)
  }
  const what = `${args.slice(0, 8).join(' ')} (chart ${projectId})`
  const refused = value?.result ?? {}
  const outcome = error ? `failed with ${error.code ?? 'an error'}; it may not have landed, check once with todo show`
    : `refused: ${refused.code ?? `exit ${value.exitCode}`} ${refused.message ?? refused.detail?.reason ?? ''} ${refused.next_action ?? refused.detail?.next_action ?? ''}`.trim()
  return `Lattice: your write that was answered LATTICE_WRITE_PENDING has finished: ${what} -> ${outcome}. Do not resend and do not poll todo show.`.slice(0, 1500)
}

// The most close() waits for seat writes; the child's own drain budget, so a hung child cannot hold the Body close here.
export const CLOSE_WAIT_MS = 60_000

export function createLatticeFacade({ controller, reminders = null, harnessOf = null, onLate = null, onUnavailable = null, retryMs = 2000, nudgeMs = NUDGE_MS, waitMs = QUEUE_WAIT_MS, answerMs = SEAT_ANSWER_MS, closeMs = CLOSE_WAIT_MS, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, offerDiagrams = false }) {
  const subscribers = new Map()
  // The diagram feed port (lattice README "Diagram feed and triggers"): body-side change listeners, which charts are bound to a repository, and the last chart version seen.
  const changeListeners = new Map(), bound = new Map(), seenVersions = new Map(), announced = new Set()
  const queues = { seat: [], background: [] }
  const busyLanes = new Set()
  let session = 0, timer = null, nudgeTimer = null
  // Body close (body-shutdown.md C): stopped = no background work starts; sealed = no new write either.
  let stopped = false, sealed = false, drained = null
  const sent = new Set()
  // close() waits for every write already accepted, except the sweep and what is queued behind its lane.
  const settled = () => {
    if (!drained) return
    const sweeping = [...sent].find(job => job.method === 'nudge')?.lane
    if ([...sent].every(job => job.method === 'nudge') && queues.seat.every(job => job.state === 'done' || job.lane === sweeping)) drained()
  }

  // The seat was told PENDING: its real outcome goes to the body once (the body messages the seat only on a refusal or failure), swallowed on failure (the seat's own todo show still tells the truth).
  // The caller's harness read at the moment of the answer; an unreadable lookup reads as the ordinary text.
  const naturalFor = params => { try { return harnessOf?.(params?.from) === 'gemini-web' } catch { return false } }
  const late = (job, outcome) => { if (toldPending(job) && onLate) try { Promise.resolve(onLate({ from: job.params.from, to: job.params.session ? `${job.params.from}#${job.params.session.slice(-12)}` : job.params.from, projectId: job.params.projectId, args: job.params.args, natural: naturalFor(job.params), ...outcome })).catch(() => {}) } catch {} }
  // One server log line per refusal, swallowed on failure; the caller of the facade never waits on it.
  // Nobody is refused by the facade's own timers (nudge, deliver, the refresh loop): their errors carry the cause but are not filed; the next tick tries again (BugHub d0a42588).
  // Once the Body close has begun, its own close cuts reads and seals writes: the caller gets the error, nothing is filed (body-shutdown.md C).
  const refuse = (cause, method) => { if (!stopped && !BACKGROUND.has(method) && method !== 'refresh' && !(cause === 'QUEUE_WAIT_EXPIRED' && CLONE_WRITES.has(method))) try { onUnavailable?.({ cause, method }) } catch {} return unavailable(cause) }
  const fail = (error, method, params) => method === 'run' && error?.code === 'LATTICE_IPC_MESSAGE_LIMIT' ? tooLarge(naturalFor(params))
    : PASS.has(error?.code) || /^DIAGRAM_[A-Z0-9_]+$/u.test(error?.code ?? '') ? Object.assign(new Error(error.message || error.code), { code: error.code, status: error.status ?? 400 })
      : keepOutcome(refuse(causeOf(error), method), error)
  // A cancelled read is not an outage: it is rethrown as it is and nothing is filed.
  const send = (method, params, signal) => Promise.resolve().then(() => controller.request(method, params, ...(signal ? [{ signal }] : [])))
    .catch(error => { throw signal?.aborted ? error : fail(error, method, params) })

  // A lane is busy until the child releases it (the call's laneFree: the write CLI is done) or finishes the write (completion), not at the parent's
  // IPC deadline: sent order stays child order. MAX_WRITES counts unfinished calls, so released ones still bound the child's root slots.
  // Seat writes are taken first; a background write goes when no seat write could be sent now.
  const pump = () => {
    for (const queue of [queues.seat, queues.background]) {
      for (let i = 0; i < queue.length && sent.size < MAX_WRITES;) {
        const job = queue[i]
        if (job.state === 'done') { queue.splice(i, 1); continue }
        if (busyLanes.has(job.lane)) { i++; continue }
        queue.splice(i, 1)
        if (!job.waitForCompletion && job.state !== 'pending' && !NO_AGE_EXPIRY.has(job.method) && now() - job.queuedAt > waitMs) { job.reject(refuse('QUEUE_WAIT_EXPIRED', job.method)); continue }
        busyLanes.add(job.lane); step(job, 'SEND'); sent.add(job)
        let freed = false
        const free = () => { if (!freed) { freed = true; busyLanes.delete(job.lane); pump() } }
        // The child's real completion, not the PENDING answer: a write that lands after 40 s still reaches the listeners (a1 H2).
        const finish = () => {
          sent.delete(job); free(); pump(); settled()
          const projectId = job.lane.startsWith('project:') ? job.lane.slice('project:'.length) : null
          if (CHANGES.has(job.method)) changed(job.method, projectId, job.landed)
          else if (job.method === 'tasks.note' && job.landed && projectId) {
            if (subscribers.has(projectId)) { if (seenVersions.has(projectId)) announced.add(projectId) }
            else seenVersions.delete(projectId)
          }
        }
        // refused: an older child's LATTICE_INVALID goes there, and the lane stays held for it.
        const sendJob = (params, refused = null) => {
          let request
          try { request = controller.request(job.method, params) } catch (error) { request = Promise.reject(error) }
          const release = () => {
            request.laneFree?.then(free, free)
            Promise.resolve(request.completion ?? request).then(() => {}, () => {}).finally(finish)
          }
          // A write answered PENDING that outlives its IPC deadline still lands in the child: its real answer, not the deadline, is the outcome (lattice-child.md, Late answer).
          const settle = error => job.reject(fail(error, job.method, job.params))
          if (refused) request.then(value => { job.resolve(value); release() }, error => {
            if (error?.code === 'LATTICE_INVALID') return refused()
            settle(error); release()
          })
          else {
            // tasks.note waits for the child too: its caller retries, and a retry of a write that lands would write the note twice.
            request.then(job.resolve, error => {
              if (!(toldPending(job) || job.method === 'tasks.note') || error?.code !== 'LATTICE_IPC_TIMEOUT' || !request.completion) return settle(error)
              // Filed once if the child never answers; the lane stays with the child until it does or exits.
              const hung = job.method === 'tasks.note' ? setTimer(() => { refuse('CHILD_IPC_TIMEOUT', job.method) }, NOTE_HUNG_MS) : null
              Promise.resolve(request.completion).finally(() => clearTimer(hung)).then(job.resolve, settle)
            })
            release()
          }
        }
        // Mixed versions: a child older than the self-applied switches needs the list. Every chart it knows, minus the ones switched OFF (a default ON covers charts with no setting).
        const listed = () => void Promise.resolve(controller.request('charts', {})).then(({ charts }) => reminders.enabledOf(charts.map(chart => chart.projectId))).then(projectIds => sendJob({ projectIds }), () => {
          job.reject(refuse('NUDGE_CHARTS_FAILED', 'nudge'))
          finish()
        })
        // The child reads the switches itself (reminders.read) when the sweep runs.
        if (job.method === 'nudge' && reminders) sendJob({}, listed)
        else sendJob(job.params)
      }
    }
  }

  const didLand = value => !(value?.refused || value?.unknown || (typeof value?.exitCode === 'number' && value.exitCode !== 0) || value?.outcome === 'refused' || value?.outcome === 'already-gone')
  // A seat run that writes nothing (Flora's classifier, shared with the child) is a read too.
  const call = (method, params, waitForCompletion = false, signal) => READS.has(method) || method === 'run' && latticeRunReads(params) ? send(method, params, signal) : new Promise((resolve, reject) => {
    if (sealed) return reject(refuse('FACADE_CLOSING', method))
    const queue = queues[BACKGROUND.has(method) ? 'background' : 'seat']
    const job = { method, params, waitForCompletion, lane: latticeWriteLane(method, params), queuedAt: now(), state: writeMachine.initial, timer: null, landed: false,
      resolve: value => { job.landed = didLand(value); late(job, { value }); step(job, 'ANSWER'); clearTimer(job.timer); resolve(value) },
      reject: error => { job.landed = false; late(job, { error }); step(job, 'ANSWER'); clearTimer(job.timer); reject(error) } }
    if (method === 'run' && !waitForCompletion) job.timer = setTimer(() => {
      if (job.state === 'done') return
      // A queued seat write is answered PENDING and stays queued: dropping it made the caller redo it by hand (a292); the answer is the caller's, the write still lands.
      step(job, 'ANSWER_TIMER')
      resolve(pending(naturalFor(job.params)))
    }, answerMs)
    queue.push(job)
    pump()
  })

  // "diagrams": true on the chart snapshot offers the 図面 tab (app-contract.md); added here, the child never sends it.
  const isBound = projectId => bound.get(projectId) ?? bound.set(projectId, send('repoBinding.get', { projectId })
    .then(value => Boolean(value?.repo), () => { bound.delete(projectId); return false })).get(projectId)
  const marked = async snapshot => await isBound(snapshot.projectId) ? { ...snapshot, diagrams: true } : snapshot
  const notifyChange = projectId => { for (const listener of changeListeners.get(projectId) ?? []) try { listener() } catch {} }
  // A chart version advance that no write here already announced (e.g. an external predecessor chart, roster change, declaration read, or CLI write) notifies diagram listeners too.
  const observeVersion = (snapshot, suppress = false) => {
    const id = snapshot?.projectId
    const next = id && typeof snapshot.epoch === 'string' && Number.isInteger(snapshot.version) ? `${snapshot.epoch}:${snapshot.version}` : null
    if (!next) return
    const prev = seenVersions.get(id)
    seenVersions.set(id, next)
    if (prev !== undefined && prev !== next && !suppress) notifyChange(id)
  }
  const deliverSnapshot = snapshot => { for (const send of subscribers.get(snapshot.projectId) ?? []) try { send(snapshot) } catch {} }
  const publish = (snapshots, { asked = null, suppress = false } = {}) => {
    for (const snapshot of snapshots ?? []) {
      observeVersion(snapshot, suppress || announced.delete(snapshot?.projectId))
      if (offerDiagrams) void marked(snapshot).then(deliverSnapshot); else deliverSnapshot(snapshot)
    }
    if (asked) for (const id of asked) announced.delete(id)
  }

  function changed(method, projectId, landed = true) {
    if (method.startsWith('repoBinding.')) {
      bound.delete(projectId)
      // The binding moves no chart version, so the child's refresh would send nothing: read the chart and push it (a1 L1).
      if (offerDiagrams && !stopped && subscribers.has(projectId)) void send('chart', { projectId }).then(value => publish([value], { suppress: true }), () => {})
    } else if (subscribers.has(projectId)) {
      if (landed && seenVersions.has(projectId)) announced.add(projectId)
    } else {
      seenVersions.delete(projectId)
    }
    notifyChange(projectId)
  }
  const onChange = (projectId, listener) => {
    if (!changeListeners.has(projectId)) changeListeners.set(projectId, new Set())
    changeListeners.get(projectId).add(listener)
    return () => { const set = changeListeners.get(projectId); if (set?.delete(listener) && !set.size) changeListeners.delete(projectId) }
  }

  const arm = (mine, ms) => {
    if (stopped || mine !== session || !subscribers.size) return
    clearTimer(timer)
    timer = setTimer(() => { timer = null; void refresh(mine) }, Math.max(0, ms))
  }

  async function refresh(mine) {
    const ids = [...subscribers.keys()].sort()
    let next = retryMs
    try {
      for (let i = 0; i < ids.length; i += SLICE) {
        const slice = ids.slice(i, i + SLICE)
        const value = await call('refresh', { projectIds: slice })
        if (mine !== session) return
        publish(value?.snapshots, { asked: slice })
        if (Number.isInteger(value?.nextRefreshMs)) next = value.nextRefreshMs
      }
    } catch {}
    arm(mine, next)
  }

  // A null interval disables the timer while leaving nudge() callable.
  const nudge = () => stopped ? Promise.resolve(null) : call('nudge', { projectIds: [] }).catch(() => null)
  const armNudge = () => {
    if (stopped) return
    nudgeTimer = setTimer(() => { void nudge().then(armNudge) }, nudgeMs)
    nudgeTimer?.unref?.()
  }
  if (nudgeMs !== null) armNudge()
  // The new snapshot for a chart's subscribers after a write.
  const pushChart = projectId => { if (!stopped && subscribers.has(projectId)) void call('refresh', { projectIds: [projectId] }).then(result => publish(result?.snapshots, { asked: [projectId] }), () => { announced.delete(projectId) }) }

  const stop = () => {
    stopped = true; session++
    clearTimer(nudgeTimer); clearTimer(timer); timer = null
    // Unsent background writes have no caller.
    for (const job of queues.background.splice(0)) job.resolve(null)
  }
  let closing = null
  const close = () => closing ??= new Promise(resolve => {
    stop(); sealed = true
    const bound = setTimer(() => drained(), closeMs)
    bound?.unref?.()
    drained = () => { drained = null; clearTimer(bound); resolve() }
    settled()
  })

  // Clone prestart ports: `refused` = certainly not done, `unknown` = it may have landed. LATTICE_INVALID (a child without the port) is passed on.
  const cloneWrite = async (method, params, done) => {
    let value
    try { value = await call(method, params) } catch (error) {
      if (error.code === 'LATTICE_INVALID') throw error
      // Every other passed code is a request refusal; of the unavailable ones only those never sent or never accepted are certain.
      const notDone = error.code !== 'LATTICE_UNAVAILABLE' || error.outcome === 'not_accepted' || ['QUEUE_WAIT_EXPIRED', 'FACADE_CLOSING'].includes(error.cause)
      return notDone ? { refused: error.code } : { unknown: true }
    }
    if (value[done]) pushChart(params.taskKey.split('/')[0])
    return value
  }
  // README L31, port `lattice-retention`: straight to the child, outside the project write lanes (a removal holds its chart for seconds; an export runs for minutes).
  const retention = async (method, params) => {
    if (sealed && method === 'retention.remove') throw refuse('FACADE_CLOSING', method)
    const value = await send(method, params)
    if (value.refused) throw Object.assign(new Error(value.refused), { code: value.refused })
    if (method === 'retention.remove') { const projectId = params.item_id.split('#')[0]; changed(method, projectId); pushChart(projectId) }
    return value
  }

  return {
    repoBinding: {
      get: projectId => call('repoBinding.get', { projectId }),
      set: (projectId, spec) => call('repoBinding.set', { projectId, ...spec }),
      delete: projectId => call('repoBinding.delete', { projectId }),
    },
    retention: {
      charts: () => retention('retention.charts', {}),
      list: ({ project_id, before }) => retention('retention.list', { project_id, before }),
      export: ({ item_id, to }) => retention('retention.export', { item_id, to }),
      remove: ({ item_id, digest, before, in_git }) => retention('retention.remove', { item_id, in_git, ...digest !== undefined && { digest }, ...before !== undefined && { before } }),
    },
    // The 催促 switch is the body's (README L25): the list carries it per chart so an app can badge the charts the sweep covers. An unreadable setting leaves the field out.
    charts: async () => {
      const value = await call('charts', {})
      const store = reminders ? await reminders.read().catch(() => null) : null
      return store ? { ...value, charts: value.charts.map(chart => ({ ...chart, reminders: reminders.effective(store, chart.projectId) })) } : value
    },
    nudge,
    stop,
    close,
    async reminderSettings(projectId, enabled) {
      if (!reminders) throw refuse('REMINDERS_NOT_CONFIGURED', 'reminders')
      await call('chart', { projectId })
      try {
        const saved = enabled === undefined ? reminders.effective(await reminders.read(), projectId) : await reminders.set(projectId, enabled)
        return { schema: 'bellteam.lattice-reminders.v1', projectId, enabled: saved }
      } catch { throw refuse('REMINDERS_IO_FAILED', 'reminders') }
    },
    // The default every chart without its own switch follows (Owner 2026-12-05, R4); the Owner's global setting.
    async reminderDefault(enabled) {
      if (!reminders) throw refuse('REMINDERS_NOT_CONFIGURED', 'reminders')
      try { return { schema: 'bellteam.lattice-reminders-default.v1', enabled: enabled === undefined ? (await reminders.read()).default : await reminders.setDefault(enabled) } } catch { throw refuse('REMINDERS_IO_FAILED', 'reminders') }
    },
    blockers: () => call('blockers', {}),
    async unblock({ projectId, stopId }) {
      const value = await call('unblock', { projectId, stopId })
      pushChart(projectId)
      return value
    },
    // Once per child generation (onGeneration; held until the child is ready). An old child refuses the method: swallowed, like refresh errors.
    deliver: () => stopped ? Promise.resolve(null) : call('deliver', {}).catch(() => null),
    chart: projectId => {
      const read = call('chart', { projectId }).then(snapshot => { observeVersion(snapshot); return snapshot })
      return offerDiagrams ? read.then(marked) : read
    },
    // README port lattice-diagram-feed, for diagram-view. Both are read lane: sent at once, beside writes.
    diagrams: { feed: params => send('diagrams.feed', params), build: params => send('diagrams.build', params), onChange },
    // SC1b: the tasks seat-clones leases.
    tasksState: ({ taskKeys }) => call('tasks.state', { taskKeys }),
    // SC1c: seat-clones writes a fold result on the task. A refusal is permanent; any other failure is retried by the child.
    async tasksNote({ botId, taskKey, text }) {
      const value = await call('tasks.note', { botId, taskKey, text })
      if (value.refused) throw Object.assign(new Error(value.refused), { code: value.refused, permanent: true })
      pushChart(taskKey.split('/')[0])
      return value
    },
    // One page of the closed trees' finished cards (README L24, a457); before = a previous page's `next` or null, limit 1-100.
    // Seat clones: the task is started under the clone's session before the clone exists, and taken back when its launch certainly failed.
    tasksStart: ({ botId, sessionName, taskKey }) => cloneWrite('tasks.start', { botId, sessionName, taskKey }, 'started'),
    tasksRelease: ({ botId, sessionName, taskKey, reason }) => cloneWrite('tasks.release', { botId, sessionName, taskKey, reason }, 'released'),
    tasksCreateAdhoc: ({ botId, planKey, title, prompt, sessionName }) => cloneWrite('tasks.createAdhoc', { botId, planKey, title, prompt, sessionName }, 'started'),
    async tasksArchiveAdhoc({ botId, planKey }) {
      const value = await call('tasks.archiveAdhoc', { botId, planKey })
      if (value?.archived) pushChart(botId)
      return value
    },
    history: ({ projectId, before = null, limit = 50 }) => call('history', { projectId, before, limit }),
    readDiagrams: (params, { signal } = {}) => send('diagrams.read', params, signal),
    async run({ from, projectId, args, input = null, name, session }, { waitForCompletion = false, signal } = {}) {
      const value = await call('run', { from, projectId, args, input, ...(name !== undefined && { name }), ...(session !== undefined && { session }) }, waitForCompletion, signal)
      // The run may have written the chart; its subscribers get the new snapshot now, not at the next tick.
      if (!latticeRunReads({ args, input, name })) pushChart(projectId)
      return value
    },
    // a156 (Flora R3, Approval Box extension): Owner-task writes for the extension's module child only. Neither is on the HTTP API or the seat MCP
    // (a seat must never reach the Owner actor). Both queue as seat writes through `call`; an old child answers LATTICE_INVALID (-> 503).
    // L20 (0.126.0 child): operationId and invocationId travel as a pair; one alone reaches the child validator and is refused LATTICE_INVALID.
    async ownerTask({ projectId, args, input = null, operationId, invocationId }) {
      const value = await call('ownerTask', { projectId, args, input, ...(operationId !== undefined && { operationId }), ...(invocationId !== undefined && { invocationId }) })
      pushChart(projectId)
      return value
    },
    link: ({ projectId, plan, taskId }) => call('link', { projectId, plan, taskId }),
    // Orphan-wait fix: the extension clears a stale link (same shared lane as link; lattice-child.md row 17).
    unlink: ({ projectId, plan, taskId }) => call('unlink', { projectId, plan, taskId }),
    // L20 reads for the extension: no write lane, so they run beside a queued or running ownerTask.
    ownerTaskReceipt: ({ projectId, operationId }) => call('ownerTaskReceipt', { projectId, operationId }),
    ownerLinkState: ({ projectId, plan, taskId }) => call('ownerLinkState', { projectId, plan, taskId }),
    subscribe(projectId, send) {
      const first = !subscribers.size
      if (!subscribers.has(projectId)) subscribers.set(projectId, new Set())
      subscribers.get(projectId).add(send)
      if (first && !stopped) void refresh(++session)
      return () => {
        const set = subscribers.get(projectId)
        if (!set?.delete(send) || set.size) return
        subscribers.delete(projectId); announced.delete(projectId)
        if (!subscribers.size) { session++; clearTimer(timer); timer = null }
      }
    },
  }
}

// Refusals that repeat for the same notice whatever happens later (deleted Bot, bad text): the child acks them instead of retrying forever.
const PERMANENT = /^(SENDER_NOT_FOUND|BOT_NOT_FOUND|MESSAGE_REQUIRED)\b/u

// The effects the child may call, inside a root call. Rows carry exactly the agreed keys and types.
// runAs(actor, send): the conversation actor scope for a send; deliver and the nudge timer run outside any request scope.
// decisions: createLatticeDecisions (lattice-decisions.mjs over P1, README L18-L19); absent -> LATTICE_DECISIONS_UNAVAILABLE, the child retries next tick.
export function createLatticeEffects({ bots, repoRead = null, messenger, transport, reminders = null, decisions = null, openCards = null, processWaits = () => null, routing = null, seatClones = () => null, cloneLoad = () => [], runAs = (actor, send) => send(), aiControl = null }) {
  const text = value => value == null ? '' : String(value)
  // late: the Body's own late answer (onLate); the child's calls arrive without it.
  return async (method, params, { late = false } = {}) => {
    // README "AI stop" S1.
    if (method === 'aiControl.read') return { paused: aiControl?.paused === true, epoch: aiControl?.pauseEpoch ?? 0 }
    // README "Private repositories": no authentication module answers like a failed read, so a later sweep asks again.
    if (method === 'diagrams.credential') return repoRead ? repoRead.repoRead({ repository: params.repository }) : { ok: false, outcome: 'error' }
    // Startable notices go through the public send path, the same as the sendmessage tool (Trony 2026-11-12).
    if (method === 'messages.send') {
      // 'user' would make the messenger an Owner turn (from) or an Owner-screen post (target); a notice is neither.
      if (params.from === 'user' || params.target === 'user') return { delivery: 'refused', deliveryId: null, code: 'LATTICE_SEND_USER_NOT_ALLOWED' }
      // README "AI stop" S2: a chart prompt is re-made after the resume, so nothing is saved for a stopped AI.
      if (!late && aiControl?.paused) return { delivery: 'stopped', deliveryId: null }
      // Execution issues this code exclusively for scheduler sweeps. A queued receipt says nothing about later dispatch.
      const sweepRefusal = result => params.from === 'scheduler' && result?.code === 'BOT_MEMORY_PRESSURE'
      try {
        const actor = params.from === 'scheduler' ? { kind: 'scheduler' } : { kind: 'bot', botId: params.from }
        const value = await runAs(actor, () => messenger.sendmessage({ from: params.from, target: params.target, message: params.message, ...(params.repeatable ? { repeatable: true } : {}) }))
        if (value?.delivery === 'failed' && sweepRefusal(value)) return { delivery: 'failed', deliveryId: value.delivery_id ?? null, code: value.code }
        return { delivery: text(value?.delivery) || 'delivered', deliveryId: value?.delivery_id ?? null }
      } catch (error) {
        if (sweepRefusal(error)) return { delivery: 'failed', deliveryId: null, code: error.code }
        const code = PERMANENT.exec(error?.message ?? '')?.[1]
        if (code) return { delivery: 'refused', deliveryId: null, code }
        throw error
      }
    }
    if (method === 'members.list') return { members: (await bots.listForClient()).map(item => ({ id: text(item.id), name: text(item.name),
      color: text(item.color), avatarVersion: text(item.avatarVersion), deleting: item.deleting === true,
      // Asked for only by a newer lattice child (older ones reject unknown keys).
      ...(params.jobTitle === true && typeof item.jobTitleId === 'string' ? { jobTitleId: item.jobTitleId } : {}),
      // The main seat's current session name (diagram gate): the transport knows a move before the profile is re-read.
      ...(params.sessions === true ? { session: text(transport?.session?.(item) ?? item.session ?? item.id) } : {}) })) }
    // Nudge (README L15): only 'working' means running; anything else, or no turn port, reads 'unknown'.
    // runningState = turn or own CLI work, never a schedule (Owner 2026-11-14, a72); older bodies fall back to currentTurn.
    const turnOf = async id => {
      const state = await Promise.resolve().then(() => transport?.runningState ? transport.runningState(id)
        : Promise.resolve(transport?.currentTurn?.(id)).then(turn => turn?.state)).then(state => state, () => null)
      return ['working', 'idle'].includes(state) ? state : 'unknown'
    }
    if (method === 'turns.read') return { turns: Object.fromEntries(await Promise.all(params.botIds.map(async id => [id, await turnOf(id)]))) }
    // Nudge cooldown (NC-01): when each seat's last turn ended (epoch ms), null when the port is missing, throws or answers a non-finite or negative value.
    if (method === 'turns.lastEndedAt') {
      const endedAtOf = async id => {
        const value = await Promise.resolve().then(() => transport?.lastTurnEndedAt?.(id)).catch(() => null)
        return Number.isFinite(value) && value >= 0 ? value : null
      }
      return { endedAt: Object.fromEntries(await Promise.all(params.botIds.map(async id => [id, await endedAtOf(id)]))) }
    }
    // Claude cap (README L15, Owner 2026-11-28): the Claude seats and how many work now, from BellTeam's own facts; the cap is LATTICE_CLAUDE_CAP (default 5).
    if (method === 'claude.load') {
      const roster = (await bots.listForClient()).filter(item => item.deleting !== true)
      const claude = roster.filter(item => item.harness === 'claude').map(item => text(item.id))
      const geminiWeb = roster.filter(item => item.harness === 'gemini-web').map(item => text(item.id))
      const states = await Promise.all(claude.map(turnOf))
      const cap = Number.parseInt(process.env.LATTICE_CLAUDE_CAP ?? '', 10)
      return { cap: cap >= 1 ? cap : 5, claude, geminiWeb, working: [...claude.filter((id, i) => states[i] === 'working'), ...(await cloneLoad()).filter(item => item.harness === 'claude' && item.turn === 'working').map(item => item.sessionName)] }
    }
    // Seat clones (lattice README "Seat clones"): an absent or disabled module holds nothing; available:false means temporarily unreachable only.
    if (method.startsWith('clones.')) {
      const port = await seatClones()
      if (method === 'clones.held') {
        const none = { available: true, heldTaskKeys: [], leasedTaskKeys: [], openKeys: [] }
        if (!port) return none
        try { const { heldTaskKeys, leasedTaskKeys, openKeys } = await port.held(params); return { available: true, heldTaskKeys, leasedTaskKeys, openKeys } } catch { return { available: false } }
      }
      if (method === 'clones.dispatch') return { spawnedCloneId: port && !aiControl?.paused ? (await port.dispatch(params)).spawnedCloneId ?? null : null }
      if (method === 'clones.leaseOf') {
        const lease = port ? await port.leaseOf(params) : null
        return { lease: lease ? { cloneId: lease.cloneId, sessionName: lease.sessionName, state: lease.state } : null }
      }
      if (method === 'clones.bind') {
        if (!port) return { refused: 'SEAT_CLONES_UNAVAILABLE' }
        try { await port.bind(params); return { bound: true } } catch (error) {
          if (['TASK_LEASED_TO_CLONE', 'CLONE_NOT_RUNNING', 'SEAT_CLONES_UNAVAILABLE'].includes(error?.code)) return { refused: error.code }
          throw error
        }
      }
      await port?.[method.slice('clones.'.length)](params)
      return { ok: true }
    }
    if (method === 'reminders.read') {
      if (!reminders) throw Object.assign(new Error('LATTICE_UNAVAILABLE'), { code: 'LATTICE_UNAVAILABLE', status: 503 })
      const { default: on, charts } = await reminders.read()
      return { default: on, charts }
    }
    // processWaits: getter of the members process-waits service (null before it exists); its readSchedules() rows join the schedules (README L30).
    if (method === 'schedules.read') return readSchedules(bots, await processWaits()?.readSchedules())
    // integration/routing-decide-wiring.md: the protocol checks both shapes; every case without an answer is unavailable, never an error.
    if (method === 'routing.decide') {
      try {
        const { answers } = await routing.decide(null, { state: params.state, questions: params.questions, timeoutMs: params.timeoutMs, feature: 'connectionCheck' })
        return answers ? { answers } : { unavailable: true }
      } catch { return { unavailable: true } }
    }
    if (method === 'processWaits.taskEnded') {
      const service = processWaits()
      if (!service) throw Object.assign(new Error('LATTICE_EFFECT_FAILED'), { code: 'LATTICE_EFFECT_FAILED', status: 503 })
      return { accepted: [...(await service.taskEnded(params.ids)).accepted].filter(id => params.ids.includes(id)) }
    }
    if (method === 'decisions.file' || method === 'decisions.read' || method === 'decisions.cancel') {
      if (!decisions) throw Object.assign(new Error('LATTICE_DECISIONS_UNAVAILABLE'), { code: 'LATTICE_DECISIONS_UNAVAILABLE', status: 503 })
      return decisions[method.slice('decisions.'.length)](params)
    }
    // Orphan-wait fix (lattice-child.md row 16): which of these tasks have an open Approval Box card. Anything that is not a clear answer is 'unknown', never a failure of the child's call.
    if (method === 'approvals.openCards') {
      const key = task => `${task.projectId}/${task.plan}/${task.taskId}`
      const answer = await Promise.resolve().then(() => (typeof openCards === 'function' ? openCards() : openCards)?.({ tasks: params.tasks })).catch(() => null)
      return { results: Object.fromEntries(params.tasks.map(task => [key(task), ['open', 'deferred', 'none'].includes(answer?.results?.[key(task)]) ? answer.results[key(task)] : 'unknown'])) }
    }
    throw Object.assign(new Error('LATTICE_EFFECT_INVALID'), { code: 'LATTICE_EFFECT_INVALID', status: 400 })
  }
}
