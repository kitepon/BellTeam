export const LATTICE_PROTOCOL_VERSION = 1
export const LATTICE_STATE_COMPATIBILITY = Object.freeze({ state: 'none' })
export const LATTICE_METHODS = Object.freeze(['charts', 'chart', 'history', 'refresh', 'run', 'deliver', 'nudge', 'blockers', 'unblock', 'link', 'unlink', 'ownerTask', 'ownerTaskReceipt', 'ownerLinkState', 'tasks.state', 'tasks.note', 'tasks.start', 'tasks.release', 'tasks.createAdhoc', 'tasks.archiveAdhoc', 'retention.charts', 'retention.list', 'retention.export', 'retention.remove', 'repoBinding.get', 'repoBinding.set', 'repoBinding.delete', 'diagrams.read', 'diagrams.feed', 'diagrams.build'])
// Roots that never wait behind a write lane (README L3, L20): chart reads and the extension's L20 observations, so a receipt is readable while its write is queued or running.
export const LATTICE_READ_METHODS = Object.freeze(['charts', 'chart', 'history', 'refresh', 'blockers', 'ownerTaskReceipt', 'ownerLinkState', 'tasks.state', 'retention.charts', 'retention.list', 'retention.export', 'repoBinding.get', 'diagrams.read', 'diagrams.feed', 'diagrams.build'])
export const LATTICE_EFFECTS = Object.freeze(['members.list', 'messages.send', 'turns.read', 'turns.lastEndedAt', 'claude.load', 'reminders.read', 'schedules.read', 'decisions.file', 'decisions.read', 'decisions.cancel', 'approvals.openCards', 'processWaits.taskEnded', 'schedules.selfRemoved', 'clones.held', 'clones.dispatch', 'clones.leaseOf', 'clones.bind', 'clones.confirm', 'clones.unbind', 'aiControl.read', 'diagrams.credential', 'routing.decide', 'lane.release'])
// A seat clone's session (seat-clones README §3): any name of at most 64 characters ending -clone-<12 hex>.
export const CLONE_SESSION = /^.{0,45}-clone-[0-9a-f]{12}$/u
// Lease states that keep the main seat off a task (SC3 lease).
export const CLONE_HELD_STATES = new Set(['spawning', 'reserving', 'releasing', 'running', 'resuming', 'folding_prepare'])
const BIND_REFUSALS = ['TASK_LEASED_TO_CLONE', 'CLONE_NOT_RUNNING', 'SEAT_CLONES_UNAVAILABLE']
// SC1c: Lattice's definite "no such chart, plan or task"; a retry cannot succeed.
export const NOTE_REFUSALS = ['CHART_NOT_FOUND', 'STORE_UNINITIALIZED', 'PLAN_NOT_FOUND', 'NOTE_TASK_NOT_FOUND']
// An Approval Box decision id (README L18-L19).
export const LATTICE_DECISION_ID = /^K-[A-Z0-9]{4,16}$/u
export const LATTICE_PROJECT_ID = /^[a-z0-9][a-z0-9-]{0,62}$/u
// A stop's id in the Owner's stop list (README Stops): 24 hex of sha256(projectId, plan, task, blockedAt).
export const LATTICE_STOP_ID = /^[a-f0-9]{24}$/u
// A chart's display name: 1-40 characters of plain text, no control characters, no surrounding spaces.
export const validLatticeName = value => typeof value === 'string' && value === value.trim() && [...value].length >= 1 && [...value].length <= 40 && !/\p{Cc}/u.test(value)
// A seat run that only reads (README L3): it runs beside writes. Lattice guards its own store; this list only says the command writes nothing.
export const isPlanList = args => args[0] === 'plan' && args[1] === 'list' && (args.length === 2 || (args.length === 3 && args[2] === '--json'))
const READ_VERBS = new Set(['--version', '--help', 'help', 'status', 'session-context'])
const READ_TODO = new Set(['show', 'status', 'blockers', 'display'])
// Takes the run params whole: a `name` renames the chart (a write) and an `input` always writes, whatever the command.
export const latticeRunReads = ({ args, input = null, name } = {}) => name === undefined && input === null && Array.isArray(args) && (READ_VERBS.has(args[0])
  || args[1] === '--help' || args[2] === '--help' // only these positions: a later "--help" can be a --message text of a write
  || (args[0] === 'plan' && (args[1] === 'create' || args[1] === 'backchain') && args.includes('--template'))
  || (args[0] === 'todo' && args[1] === 'independence' && (args.length === 2 || String(args[2]).startsWith('--') || (args[2] === 'witness' && args[3] === 'list'))) // independence without a subcommand and its witness list only read
  || isPlanList(args) || (args[0] === 'plan' && args[1] === 'show')
  // The host's fetch of diagram stores writes no chart, so it takes no lane; `diagrams show` reads.
  || (args[0] === 'diagrams' && args[1] === 'fetch') || (args[0] === 'todo' && args[1] === 'diagrams' && args[2] === 'show') || (args[0] === 'todo' && (READ_TODO.has(args[1]) || (['note', 'notice'].includes(args[1]) && args[2] === 'list'))))
// Writes of one lane run one at a time, lanes beside each other (lattice-child.md: Call queue). `link` and the sweeps share the one Owner record file.
// Read-only runs a caller may abort (README, Read-only cancel). `plan list` is a chart sync shared with other callers.
export const latticeRunCancels = params => latticeRunReads(params) && !isPlanList(params.args)
// An aborted read settles as this result: nothing failed, so no caller files an outage for it.
export const latticeCancelled = () => ({ exitCode: null, result: null, stdout: null, stderr: 'LATTICE_CANCELLED' })
// Ad-hoc clone plan key on a seat personal chart (d5-flora-lattice-design, routing-ai-and-clone-offload-20270102).
export const ADHOC_PLAN_KEY = /^(dm|manual)-[a-z0-9][a-z0-9-]{0,56}$/u
export const latticeWriteLane = (method, params) => ['nudge', 'deliver', 'link', 'unlink'].includes(method) ? 'shared'
  : ['tasks.createAdhoc', 'tasks.archiveAdhoc'].includes(method) ? `project:${params.botId}`
  : `project:${method.startsWith('tasks.') ? params.taskKey.split('/')[0] : params.projectId}`
export const latticeError = (code, status = 400) => Object.assign(new Error(code), { code, status, outcome: 'not_accepted' })
export const latticeObject = (value, required, optional = []) => value && typeof value === 'object' && !Array.isArray(value)
  && required.every(key => Object.hasOwn(value, key)) && Object.keys(value).every(key => required.includes(key) || optional.includes(key))
export const validLatticeGeneration = value => typeof value === 'string' && value.length > 0 && value.length <= 128 && !/[\s\0]/u.test(value)

const str = value => typeof value === 'string'
const strOrNull = value => value === null || str(value)
const list = (value, each) => Array.isArray(value) && value.every(each)
const count = value => Number.isInteger(value) && value >= 0
const validId = value => str(value) && LATTICE_PROJECT_ID.test(value)
// Per-chart repo binding validation shared by HTTP API, IPC protocol, and code-chart.mjs (C2c).
export const VALID_NO_CODE_LANE = /^[0-9A-Za-z][0-9A-Za-z._-]*$/u
export function validRepoUrl(value) {
  if (typeof value !== 'string' || !value.length || value.length > 512 || value.startsWith('-') || /[\s\x00-\x1f\x7f]/u.test(value)) return false
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'https:' && parsed.username === '' && parsed.password === '' && Boolean(parsed.hostname) && parsed.pathname.length > 1
  } catch { return false }
}
export function validRepoBranch(value) {
  return typeof value === 'string' && value.length >= 1 && value.length <= 200 && !value.startsWith('-')
    && !/[\s\x00-\x1f\x7f~^:?*[\\]/u.test(value) && !value.includes('..') && !value.includes('@{') && !value.endsWith('.') && !value.endsWith('.lock') && !value.endsWith('/')
}
export function validRepoSpec(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  if (!validRepoUrl(value.url) || !validRepoBranch(value.branch)) return false
  if (value.noCodeLanes !== undefined && (!Array.isArray(value.noCodeLanes) || !value.noCodeLanes.every(lane => typeof lane === 'string' && VALID_NO_CODE_LANE.test(lane)))) return false
  return true
}
const repoBindingValue = value => latticeObject(value, ['projectId', 'repo']) && validId(value.projectId)
  && (value.repo === null || (latticeObject(value.repo, ['url', 'branch', 'noCodeLanes']) && validRepoSpec(value.repo) && Array.isArray(value.repo.noCodeLanes)))
// read_diagrams contract (d2a-flora-design, C1/C6).
export const READ_DIAGRAMS_SCHEMA = 'bellteam.read-diagrams.v1'
export const READ_DIAGRAMS_ACTIONS = Object.freeze(['summary', 'show', 'file', 'check'])
export function validDiagramRepo(value) {
  if (typeof value !== 'string' || value.length < 3 || value.length > 200) return false
  const parts = value.split('/')
  return parts.length === 2 && parts.every(p => /^[A-Za-z0-9_.-]+$/u.test(p) && !p.startsWith('.') && !p.includes('..'))
}
export function validDiagramRef(value) {
  return typeof value === 'string' && (/^[0-9a-f]{40}$/iu.test(value) || validRepoBranch(value))
}
export function validDiagramPath(value) {
  return typeof value === 'string' && value.length >= 1 && value.length <= 512 && !value.startsWith('/')
    && !/[\x00-\x1f\x7f\\]/u.test(value) && !value.split('/').includes('..')
}
const readDiagramsParams = params => latticeObject(params, ['action'], ['project', 'repo', 'ref', 'baseRef', 'modules', 'views', 'path', 'all', 'module'])
  && READ_DIAGRAMS_ACTIONS.includes(params.action)
  && (Object.hasOwn(params, 'project') !== Object.hasOwn(params, 'repo'))
  && (params.project === undefined || validId(params.project))
  && (params.repo === undefined || validDiagramRepo(params.repo))
  && (params.ref === undefined || validDiagramRef(params.ref))
  && (params.baseRef === undefined || validDiagramRef(params.baseRef))
  && (params.modules === undefined || (list(params.modules, validRef) && params.modules.length <= 200))
  && (params.views === undefined || (list(params.views, validRef) && params.views.length <= 200))
  && (params.path === undefined || validDiagramPath(params.path))
  && (params.all === undefined || typeof params.all === 'boolean')
  && (params.module === undefined || validRef(params.module))
const isCancelledValue = value => latticeObject(value, ['exitCode', 'result', 'stdout', 'stderr']) && value.exitCode === null && value.result === null && value.stdout === null && value.stderr === 'LATTICE_CANCELLED'
const readDiagramsResult = value => isCancelledValue(value) || (plain(value) && value.schema === READ_DIAGRAMS_SCHEMA
  && (value.ok === false
    ? latticeObject(value, ['schema', 'ok', 'error']) && latticeObject(value.error, ['code', 'message']) && str(value.error.code) && str(value.error.message)
    : value.ok === true && ['snapshot', 'git'].includes(value.source)))
// A Lattice plan key or task id as the Owner-task port takes it (README L20).
const validRef = value => str(value) && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(value)
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value)
// L20 identity (README L20 mutation evidence): an opaque UUID operation and a nonempty invocation, always as a pair.
export const LATTICE_OPERATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu
const validInvocation = value => str(value) && /^[\x21-\x7e]{1,128}$/u.test(value)
const validTaskKey = value => str(value) && value.split('/').length === 3 && validId(value.split('/')[0]) && value.split('/').slice(1).every(validRef)
const cloneTask = value => latticeObject(value, ['taskKey', 'sessionName']) && validTaskKey(value.taskKey) && str(value.sessionName) && CLONE_SESSION.test(value.sessionName)
const conflictValue = value => value === 'clear' || value === 'unjudged' || latticeObject(value, ['conflictsWith']) && list(value.conflictsWith, validTaskKey)
// L31: an item is one archived plan, `<project_id>#<plan_key>`.
export const latticeItem = value => {
  const parts = str(value) ? value.split('#') : []
  return parts.length === 2 && validId(parts[0]) && validRef(parts[1]) ? { projectId: parts[0], plan: parts[1] } : null
}
const absolute = value => str(value) && value.startsWith('/') && value.length <= 4096 && !value.includes('\0')
function retentionParams(method, params) {
  if (method === 'retention.charts') return latticeObject(params, [])
  if (method === 'retention.list') return latticeObject(params, ['project_id', 'before']) && validId(params.project_id) && str(params.before)
  if (method === 'retention.export') return latticeObject(params, ['item_id', 'to']) && latticeItem(params.item_id) !== null && absolute(params.to)
  return latticeObject(params, ['item_id', 'in_git'], ['digest', 'before']) && latticeItem(params.item_id) !== null && typeof params.in_git === 'boolean'
    && Object.hasOwn(params, 'digest') !== Object.hasOwn(params, 'before') && str(params.digest ?? params.before)
}
function retentionResult(method, value) {
  if (latticeObject(value, ['refused'])) return str(value.refused) && TOKEN_CODE.test(value.refused)
  if (method === 'retention.charts') return latticeObject(value, ['project_ids']) && list(value.project_ids, validId)
  if (method === 'retention.list') return latticeObject(value, ['items']) && list(value.items, item => latticeObject(item, ['item_id', 'bytes', 'in_git']) && latticeItem(item.item_id) !== null && count(item.bytes) && typeof item.in_git === 'boolean')
  if (method === 'retention.export') return latticeObject(value, ['digest']) && str(value.digest)
  return latticeObject(value, ['outcome'], ['state', 'digest']) && ['removed', 'gone', 'changed'].includes(value.outcome)
    && (value.state === undefined || ['offloaded', 'deleted'].includes(value.state)) && (value.digest === undefined || strOrNull(value.digest))
}
const TOKEN_CODE = /^[A-Z][A-Z0-9_]{0,63}$/u
function cloneParams(method, params) {
  if (method === 'clones.held') return latticeObject(params, ['botId', 'readyKeys', 'inProgressCloneTasks'], ['drawingKeys']) && sendText(params.botId, 128) && list(params.readyKeys, validTaskKey) && list(params.inProgressCloneTasks, cloneTask)
    && (params.drawingKeys === undefined || list(params.drawingKeys, validTaskKey))
  if (method === 'clones.dispatch') return latticeObject(params, ['botId', 'mainRunning', 'allowSpawn', 'nudgePrompt', 'readyTasks', 'inProgressCloneTasks']) && sendText(params.botId, 128)
    && typeof params.mainRunning === 'boolean' && typeof params.allowSpawn === 'boolean' && sendText(params.nudgePrompt, 8000) && list(params.inProgressCloneTasks, cloneTask)
    && list(params.readyTasks, task => latticeObject(task, ['taskKey', 'projectId', 'planKey', 'taskId', 'title', 'conflict']) && validTaskKey(task.taskKey) && str(task.title) && conflictValue(task.conflict))
  if (method === 'clones.leaseOf') return latticeObject(params, ['taskKey']) && validTaskKey(params.taskKey)
  return latticeObject(params, ['sessionName', 'taskKey'], method === 'clones.bind' ? ['unjudged'] : method === 'clones.confirm' ? ['verified'] : []) && str(params.sessionName) && CLONE_SESSION.test(params.sessionName)
    && validTaskKey(params.taskKey) && (params.unjudged === undefined || typeof params.unjudged === 'boolean')
    && (params.verified === undefined || params.verified === true)
}
function cloneResult(method, value) {
  if (method === 'clones.held') return latticeObject(value, ['available']) && value.available === false
    || latticeObject(value, ['available', 'heldTaskKeys', 'leasedTaskKeys', 'openKeys']) && value.available === true && [value.heldTaskKeys, value.leasedTaskKeys, value.openKeys].every(keys => list(keys, str))
  if (method === 'clones.dispatch') return latticeObject(value, ['spawnedCloneId']) && strOrNull(value.spawnedCloneId)
  if (method === 'clones.leaseOf') return latticeObject(value, ['lease']) && (value.lease === null || latticeObject(value.lease, ['cloneId', 'sessionName', 'state']) && Object.values(value.lease).every(str))
  if (method === 'clones.bind') return latticeObject(value, ['bound']) && value.bound === true || latticeObject(value, ['refused']) && BIND_REFUSALS.includes(value.refused)
  return latticeObject(value, ['ok']) && value.ok === true
}
const invalid = () => { throw latticeError('LATTICE_IPC_INVALID', 503) }
const need = condition => { if (!condition) invalid() }

export function validateLatticeRequest(method, params, context) {
  const check = condition => { if (!condition) throw latticeError('LATTICE_INVALID') }
  const project = id => { if (!validId(id)) throw latticeError('LATTICE_PROJECT_INVALID') }
  check(latticeObject(context, ['generation']) && validLatticeGeneration(context.generation))
  check(LATTICE_METHODS.includes(method))
  if (['charts', 'deliver', 'blockers'].includes(method)) check(latticeObject(params, []))
  else if (method.startsWith('retention.')) check(retentionParams(method, params))
  else if (method === 'nudge') {
    // {} = the child applies the reminder switches itself (README L13).
    check(latticeObject(params, [], ['projectIds']) && (!('projectIds' in params) || list(params.projectIds, validId) && new Set(params.projectIds).size === params.projectIds.length))
  } else if (method === 'diagrams.read') check(readDiagramsParams(params))
  else if (method === 'diagrams.feed' || method === 'diagrams.build') { check(latticeObject(params, ['projectId'])); project(params.projectId) }
  else if (method === 'repoBinding.get' || method === 'repoBinding.delete') { check(latticeObject(params, ['projectId'])); project(params.projectId) }
  else if (method === 'repoBinding.set') {
    check(latticeObject(params, ['projectId', 'url', 'branch'], ['noCodeLanes']) && validRepoSpec(params))
    project(params.projectId)
  } else if (method === 'unblock') { check(latticeObject(params, ['projectId', 'stopId']) && str(params.stopId) && LATTICE_STOP_ID.test(params.stopId)); project(params.projectId) }
  else if (method === 'chart') { check(latticeObject(params, ['projectId'])); project(params.projectId) }
  // A history page (README L24): `before` is a previous page's opaque `next` or null; a page holds at most 100 cards.
  else if (method === 'history') {
    check(latticeObject(params, ['projectId', 'before', 'limit']) && (params.before === null || (str(params.before) && params.before.length >= 1 && params.before.length <= 512))
      && Number.isInteger(params.limit) && params.limit >= 1 && params.limit <= 100)
    project(params.projectId)
  }
  else if (method === 'refresh') {
    check(latticeObject(params, ['projectIds']) && Array.isArray(params.projectIds) && params.projectIds.length >= 1 && params.projectIds.length <= 50
      && new Set(params.projectIds).size === params.projectIds.length)
    params.projectIds.forEach(project)
  } else if (method === 'tasks.state') {
    check(latticeObject(params, ['taskKeys']) && list(params.taskKeys, validTaskKey) && params.taskKeys.length <= 200)
  } else if (method === 'tasks.note') {
    check(latticeObject(params, ['botId', 'taskKey', 'text']) && sendText(params.botId, 128) && validTaskKey(params.taskKey) && sendText(params.text, 8000))
  } else if (method === 'tasks.createAdhoc') {
    check(latticeObject(params, ['botId', 'planKey', 'title', 'prompt', 'sessionName']) && validId(params.botId)
      && str(params.planKey) && ADHOC_PLAN_KEY.test(params.planKey)
      && str(params.title) && params.title === params.title.trim() && [...params.title].length >= 1 && [...params.title].length <= 120 && !/\p{Cc}/u.test(params.title)
      && sendText(params.prompt, 16000)
      && str(params.sessionName) && CLONE_SESSION.test(params.sessionName))
  } else if (method === 'tasks.archiveAdhoc') {
    check(latticeObject(params, ['botId', 'planKey']) && validId(params.botId) && str(params.planKey) && ADHOC_PLAN_KEY.test(params.planKey))
  } else if (method === 'tasks.start' || method === 'tasks.release') {
    check(latticeObject(params, method === 'tasks.start' ? ['botId', 'sessionName', 'taskKey'] : ['botId', 'sessionName', 'taskKey', 'reason']) && sendText(params.botId, 128)
      && str(params.sessionName) && CLONE_SESSION.test(params.sessionName) && validTaskKey(params.taskKey) && (method === 'tasks.start' || sendText(params.reason, 2000)))
  } else if (method === 'link' || method === 'unlink') { check(latticeObject(params, ['projectId', 'plan', 'taskId']) && validRef(params.plan) && validRef(params.taskId)); project(params.projectId)
  } else if (method === 'ownerTaskReceipt') {
    check(latticeObject(params, ['projectId', 'operationId']) && str(params.operationId) && LATTICE_OPERATION_ID.test(params.operationId)); project(params.projectId)
  } else if (method === 'ownerLinkState') {
    check(latticeObject(params, ['projectId', 'plan', 'taskId']) && validRef(params.plan) && validRef(params.taskId)); project(params.projectId)
  } else {
    // ownerTask has no `from`: the child sets the actor (README L20). operationId and invocationId come together or not at all (a caller without L20 identity keeps the old call).
    if (method === 'ownerTask') check(Object.hasOwn(params ?? {}, 'operationId') === Object.hasOwn(params ?? {}, 'invocationId') && (!Object.hasOwn(params ?? {}, 'operationId')
      || (str(params.operationId) && LATTICE_OPERATION_ID.test(params.operationId) && validInvocation(params.invocationId))))
    check(method === 'ownerTask' ? latticeObject(params, ['projectId', 'args', 'input'], ['operationId', 'invocationId'])
      : latticeObject(params, ['from', 'projectId', 'args', 'input'], ['name', 'session']) && (params.session === undefined || str(params.session) && CLONE_SESSION.test(params.session)) && str(params.from) && params.from.length >= 1 && params.from.length <= 128)
    if (Object.hasOwn(params, 'name') && !validLatticeName(params.name)) throw latticeError('LATTICE_NAME_INVALID')
    project(params.projectId)
    check(Array.isArray(params.args) && params.args.length <= 200 && params.args.every(arg => str(arg) && arg.length <= 8192)
      && (params.input === null || plain(params.input)))
  }
}

const sendText = (value, max) => str(value) && value.length >= 1 && value.length <= max
const PROCESS_WAIT_ROW_KEYS = Object.freeze(['source', 'waitState', 'ownerId', 'leaseCount', 'startedAt', 'connect'])
// What a connection check may say about a schedule (README "Connection checks"): never its command or template params.
const SCHEDULE_ROW_KEYS = Object.freeze(['kind', 'at', 'until', 'templateKind'])
const processWaitRow = item => item.source === 'process_wait' && ['connecting', 'running', 'needs_decision', 'settling'].includes(item.waitState)
  && item.id.startsWith('pw-') && item.enabled === true && str(item.nextRunAt) && sendText(item.ownerId, 128) && Number.isInteger(item.leaseCount) && item.leaseCount >= 1
  && str(item.startedAt) && (item.cloneId === undefined || sendText(item.cloneId, 128)) && latticeObject(item.connect, ['project', 'plan', 'task']) && ['project', 'plan', 'task'].every(key => sendText(item.connect[key], 128))
// The limits of the Body's decision port (integration/routing-decide-wiring.md); the parent handler does not check them again.
const routingParams = params => latticeObject(params, ['state', 'questions', 'timeoutMs', 'feature']) && params.feature === 'connectionCheck'
  && Number.isInteger(params.timeoutMs) && params.timeoutMs >= 100 && params.timeoutMs <= 5000
  && plain(params.state) && new TextEncoder().encode(JSON.stringify(params.state)).length <= 16384
  && plain(params.questions) && Object.keys(params.questions).length >= 1 && Object.keys(params.questions).length <= 3
  && Object.values(params.questions).every(question => latticeObject(question, ['type', 'instructions', 'criteria']) && question.type === 'noul' && str(question.instructions)
    && latticeObject(question.criteria, ['true', 'false']) && str(question.criteria.true) && str(question.criteria.false))
export function validateLatticeEffect(method, params) {
  if (!LATTICE_EFFECTS.includes(method)) throw latticeError('LATTICE_INVALID')
  if (method.startsWith('clones.') ? !cloneParams(method, params)
    : method === 'diagrams.credential' ? !latticeObject(params, ['repository']) || !sendText(params.repository, 200)
    : method === 'members.list' ? !latticeObject(params, [], ['jobTitle', 'sessions']) || !['jobTitle', 'sessions'].every(key => params[key] === undefined || typeof params[key] === 'boolean')
    : method === 'claude.load' || method === 'reminders.read' || method === 'schedules.read' || method === 'schedules.selfRemoved' || method === 'aiControl.read' || method === 'lane.release' ? !latticeObject(params, [])
    : method === 'routing.decide' ? !routingParams(params)
    : method === 'decisions.file' ? !latticeObject(params, ['title', 'context', 'options', 'requester', 'session_label']) || !sendText(params.title, 120)
      || !sendText(params.context, 20000) || !sendText(params.requester, 60) || !sendText(params.session_label, 200)
      || !Array.isArray(params.options) || params.options.length < 2 || params.options.length > 6
      || !params.options.every(option => latticeObject(option, ['id', 'label']) && sendText(option.id, 40) && sendText(option.label, 60))
    : method === 'decisions.read' ? !latticeObject(params, ['decisionId']) || !str(params.decisionId) || !LATTICE_DECISION_ID.test(params.decisionId)
    : method === 'decisions.cancel' ? !latticeObject(params, ['decisionId', 'reason']) || !str(params.decisionId) || !LATTICE_DECISION_ID.test(params.decisionId)
      || !sendText(params.reason, 500)
    : method === 'approvals.openCards' ? !latticeObject(params, ['tasks']) || !Array.isArray(params.tasks) || params.tasks.length < 1 || params.tasks.length > 200
      || !params.tasks.every(task => latticeObject(task, ['projectId', 'plan', 'taskId']) && validId(task.projectId) && validRef(task.plan) && validRef(task.taskId))
    : method === 'processWaits.taskEnded' ? !latticeObject(params, ['ids']) || !Array.isArray(params.ids) || params.ids.length < 1 || params.ids.length > 200
      || new Set(params.ids).size !== params.ids.length || !params.ids.every(id => sendText(id, 128) && id.startsWith('pw-'))
    : method === 'turns.read' || method === 'turns.lastEndedAt' ? !latticeObject(params, ['botIds']) || !Array.isArray(params.botIds) || params.botIds.length < 1 || params.botIds.length > 200
      || new Set(params.botIds).size !== params.botIds.length || !params.botIds.every(id => sendText(id, 128))
    : !latticeObject(params, ['from', 'target', 'message'], ['repeatable']) || params.repeatable !== undefined && params.repeatable !== true || !sendText(params.from, 128) || !sendText(params.target, 128) || !sendText(params.message, 4000))
    throw latticeError('LATTICE_INVALID')
}

export function validateLatticeEffectResult(method, value) {
  // The child's chart write is done and only its follow-up remains: the parent may send the next write of the lane.
  if (method === 'lane.release') return need(latticeObject(value, []))
  if (method.startsWith('clones.')) need(LATTICE_EFFECTS.includes(method) && cloneResult(method, value))
  // README "Private repositories": the token of one account, or why there is none.
  else if (method === 'diagrams.credential') need(value?.ok === true ? latticeObject(value, ['ok', 'token']) && sendText(value.token, 1000)
    : latticeObject(value, ['ok', 'outcome']) && value.ok === false && ['denied', 'stopped', 'not-registered', 'error'].includes(value.outcome))
  else if (method === 'members.list') need(latticeObject(value, ['members']) && list(value.members, member =>
    latticeObject(member, ['id', 'name', 'color', 'avatarVersion', 'deleting'], ['jobTitleId', 'session']) && str(member.id) && str(member.name)
    && (member.session === undefined || str(member.session))
    && str(member.color) && str(member.avatarVersion) && typeof member.deleting === 'boolean' && (member.jobTitleId === undefined || str(member.jobTitleId))))
  // delivery = the messenger's word (running, queued, steered, delivered, failed, ...) or 'refused' for a permanent refusal.
  else if (method === 'messages.send') need(latticeObject(value, ['delivery', 'deliveryId'], ['code']) && sendText(value.delivery, 64)
    && strOrNull(value.deliveryId) && (value.code === undefined || sendText(value.code, 128)))
  // README "AI stop" S1: epoch counts the stops of this Body process.
  else if (method === 'aiControl.read') need(latticeObject(value, ['paused', 'epoch']) && typeof value.paused === 'boolean' && Number.isInteger(value.epoch) && value.epoch >= 0)
  else if (method === 'turns.read') need(latticeObject(value, ['turns']) && plain(value.turns)
    && Object.values(value.turns).every(state => ['working', 'idle', 'unknown'].includes(state)))
  // Epoch ms a Bot's last turn ended in this body process; null = unknown (README L15 post-turn cooldown).
  else if (method === 'turns.lastEndedAt') need(latticeObject(value, ['endedAt']) && plain(value.endedAt)
    && Object.values(value.endedAt).every(at => at === null || (typeof at === 'number' && Number.isFinite(at) && at >= 0)))
  // The body's reminder switches (README L25): the global default and the explicit per-chart values; a chart with no value follows the default.
  else if (method === 'reminders.read') need(latticeObject(value, ['default', 'charts']) && typeof value.default === 'boolean' && plain(value.charts)
    && Object.values(value.charts).every(on => typeof on === 'boolean'))
  // Every Bot's schedules (README L28, dead schedule 接続): id, display name, switch, next run and kind; never the command.
  // A process-wait row (L30) carries all six optional keys or none: a half row would be neither a schedule nor a wait. A clone's wait also carries cloneId.
  else if (method === 'schedules.read') need(latticeObject(value, ['schedules']) && list(value.schedules, item => latticeObject(item, ['id', 'name', 'enabled', 'nextRunAt'], [...PROCESS_WAIT_ROW_KEYS, 'cloneId', ...SCHEDULE_ROW_KEYS])
    && SCHEDULE_ROW_KEYS.every(key => item[key] === undefined || strOrNull(item[key]))
    && sendText(item.id, 128) && typeof item.name === 'string' && typeof item.enabled === 'boolean' && strOrNull(item.nextRunAt)
    && (PROCESS_WAIT_ROW_KEYS.every(key => item[key] === undefined) && item.cloneId === undefined || processWaitRow(item))))
  // Connected schedules their own Bot removed (README L26): the child advances their schedule_removed news silently.
  // README "Connection checks": the Body's answer to one decision request.
  else if (method === 'routing.decide') need(value?.unavailable === true ? latticeObject(value, ['unavailable']) : latticeObject(value, ['answers']) && plain(value.answers)
    && Object.values(value.answers).every(answer => latticeObject(answer, ['noul']) && Number.isFinite(answer.noul)))
  else if (method === 'schedules.selfRemoved') need(latticeObject(value, ['ids']) && list(value.ids, id => sendText(id, 128)))
  else if (method === 'processWaits.taskEnded') need(latticeObject(value, ['accepted']) && list(value.accepted, id => sendText(id, 128) && id.startsWith('pw-')))
  else if (method === 'claude.load') need(latticeObject(value, ['cap', 'claude', 'working'], ['geminiWeb']) && Number.isInteger(value.cap) && value.cap >= 1
    && list(value.claude, id => sendText(id, 128)) && list(value.working, id => sendText(id, 128)) && (value.geminiWeb === undefined || list(value.geminiWeb, id => sendText(id, 128))))
  else if (method === 'approvals.openCards') need(latticeObject(value, ['results']) && plain(value.results) && Object.values(value.results).every(state => ['open', 'deferred', 'none', 'unknown'].includes(state)))
  else if (method === 'decisions.file') need(latticeObject(value, ['decisionId', 'existing']) && str(value.decisionId)
    && LATTICE_DECISION_ID.test(value.decisionId) && typeof value.existing === 'boolean')
  else if (method === 'decisions.read') need(latticeObject(value, ['status'], ['answer']) && ['pending', 'held', 'answered', 'cancelled'].includes(value.status)
    && (value.answer === undefined || latticeObject(value.answer, [], ['optionId', 'text']) && (value.answer.optionId === undefined || str(value.answer.optionId))
      && (value.answer.text === undefined || str(value.answer.text))))
  else if (method === 'decisions.cancel') need(latticeObject(value, ['status']) && value.status === 'cancelled')
  else invalid()
}

const controls = new Set(['initialize', 'quiesce', 'resume', 'exit', 'cancel'])
export function assertLatticeStateCompatibility(value) {
  if (!latticeObject(value, Object.keys(LATTICE_STATE_COMPATIBILITY))
    || Object.entries(LATTICE_STATE_COMPATIBILITY).some(([key, expected]) => value[key] !== expected))
    throw latticeError('LATTICE_STATE_INCOMPATIBLE', 503)
}

export function validateLatticeControl(method, params) {
  if (!controls.has(method) || (method === 'initialize'
    ? !latticeObject(params, ['generation', 'mode']) || !validLatticeGeneration(params.generation) || !['bootstrap', 'restore'].includes(params.mode)
    : method === 'cancel' ? !latticeObject(params, ['id']) || !Number.isSafeInteger(params.id) || params.id <= 0
    : !latticeObject(params, []))) throw latticeError('LATTICE_CONTROL_INVALID')
}

export function validateLatticeControlResult(method, value) {
  if (method === 'initialize') {
    need(latticeObject(value, ['stateCompatibility']))
    assertLatticeStateCompatibility(value.stateCompatibility)
  } else if (method === 'cancel') need(latticeObject(value, ['cancelled']) && typeof value.cancelled === 'boolean')
  else need(method === 'quiesce' ? latticeObject(value, ['quiesced']) && typeof value.quiesced === 'boolean'
    : method === 'resume' ? latticeObject(value, ['resumed']) && value.resumed === true
      : method === 'exit' && latticeObject(value, ['closed']) && value.closed === true)
}

export function validateLatticeReady(value) {
  if (!latticeObject(value, ['versionId', 'protocolVersion', 'stateCompatibility'])
    || value.versionId !== null && (!str(value.versionId) || !/^[a-f0-9]{64}$/u.test(value.versionId))
    || value.protocolVersion !== LATTICE_PROTOCOL_VERSION) throw latticeError('LATTICE_READY_INVALID', 503)
  assertLatticeStateCompatibility(value.stateCompatibility)
}

const DISPLAY_STATES = ['verified', 'unverified', 'last_verified', 'unavailable']
const CARD_STATES = ['pending', 'ready', 'in-progress', 'blocked', 'done', 'retired']
// An open 接続 of a card (Lattice 0.104.0): `ref` for a task of another chart (its externals[] id) or a schedule, `agent` for a 優先接続.
const connection = value => latticeObject(value, ['kind', 'state', 'reason', 'since'], ['ref', 'agent']) && ['task', 'schedule', 'priority'].includes(value.kind) && value.state === 'open'
  && strOrNull(value.reason) && strOrNull(value.since) && (value.ref === undefined || str(value.ref)) && (value.agent === undefined || strOrNull(value.agent))
// A card the others wait on (README L27): `ref` names an externals[] entry.
const waiter = value => latticeObject(value, ['ref', 'reason', 'since']) && str(value.ref) && strOrNull(value.reason) && strOrNull(value.since)
const card = value => latticeObject(value, ['id', 'plan', 'taskId', 'title', 'doneCondition', 'designMemo', 'state', 'lane', 'producer',
  'startedAt', 'changedAt', 'blockedReason', 'depth'], ['phase', 'parent', 'doneAt', 'archived', 'counted', 'connections', 'waiters', 'addedBy', 'kind', 'stored', 'diagram']) && (value.diagram === undefined || value.diagram === true) && (value.stored === undefined || ['elsewhere', 'deleted'].includes(value.stored)) && (value.connections === undefined || list(value.connections, connection))
  && (value.waiters === undefined || list(value.waiters, waiter)) && (value.addedBy === undefined || str(value.addedBy))
  && (value.kind === undefined || ['task', 'bug'].includes(value.kind)) && ['id', 'plan', 'taskId', 'title'].every(key => str(value[key]))
  && [value.phase, value.parent, value.doneAt].every(item => item === undefined || strOrNull(item))
  && [value.archived, value.counted].every(item => item === undefined || typeof item === 'boolean')
  && ['doneCondition', 'designMemo', 'lane', 'producer', 'startedAt', 'changedAt', 'blockedReason'].every(key => strOrNull(value[key]))
  && CARD_STATES.includes(value.state) && count(value.depth)
const edge = value => latticeObject(value, ['from', 'to', 'waiting'], ['external']) && str(value.from) && str(value.to) && typeof value.waiting === 'boolean'
  && (value.external === undefined || value.external === true)
const wait = value => latticeObject(value, ['waiter', 'waitingCard', 'forCard', 'producer', 'producerState', 'since'])
  && strOrNull(value.waiter) && str(value.waitingCard) && str(value.forCard) && strOrNull(value.producer)
  && (CARD_STATES.includes(value.producerState) || value.producerState === null) && strOrNull(value.since)
// A predecessor on another chart (task a60); state null = Lattice could not read it.
const external = value => latticeObject(value, ['id', 'projectId', 'cardId', 'chartName', 'title', 'state', 'finished', 'producer'])
  && str(value.id) && validId(value.projectId) && str(value.cardId) && ['chartName', 'title', 'producer'].every(key => strOrNull(value[key]))
  && (CARD_STATES.includes(value.state) || value.state === null) && typeof value.finished === 'boolean'
const phase = value => latticeObject(value, ['id', 'title']) && str(value.id) && strOrNull(value.title)
const member = value => latticeObject(value, ['botId', 'name', 'color', 'avatarVersion']) && Object.values(value).every(str)
const counts = value => latticeObject(value, ['total', 'done', 'working', 'waiting', 'blocked'], ['connections']) && Object.values(value).every(count)
const snapshot = value => latticeObject(value, ['schema', 'epoch', 'version', 'at', 'projectId', 'name', 'createdBy', 'coordinator', 'state', 'verifiedAt', 'degraded',
  'members', 'cards', 'edges', 'waits'], ['phases', 'externals', 'history', 'focus', 'diagrams']) && (value.diagrams === undefined || value.diagrams === true) && value.schema === 'bellteam.lattice-chart.v1' && str(value.epoch) && value.epoch.length > 0
  && Number.isInteger(value.version) && value.version >= 1 && str(value.at) && validId(value.projectId) && strOrNull(value.name) && strOrNull(value.createdBy)
  && typeof value.coordinator === 'boolean'
  && DISPLAY_STATES.includes(value.state) && strOrNull(value.verifiedAt) && list(value.degraded, item => ['lattice-read', 'members'].includes(item))
  && list(value.members, member) && list(value.cards, card) && list(value.edges, edge) && list(value.waits, wait)
  && (value.focus === undefined || value.focus === null || (latticeObject(value.focus, ['planKey', 'goalCardIds', 'cardIds']) && str(value.focus.planKey) && list(value.focus.goalCardIds, str) && list(value.focus.cardIds, str)))
  && (value.phases === undefined || list(value.phases, phase)) && (value.externals === undefined || list(value.externals, external))
  && (value.history === undefined || (latticeObject(value.history, ['closed']) && count(value.history.closed)))
const historyPage = value => latticeObject(value, ['schema', 'projectId', 'at', 'state', 'closed', 'members', 'cards', 'next']) && value.schema === 'bellteam.lattice-history.v1'
  && validId(value.projectId) && str(value.at) && DISPLAY_STATES.includes(value.state) && count(value.closed) && list(value.members, member) && list(value.cards, card) && strOrNull(value.next)
const stop = value => latticeObject(value, ['stopId', 'projectId', 'chartName', 'chartCreatedBy', 'plan', 'taskId', 'cardId', 'title', 'lane', 'reason', 'blockedAt', 'blockedBy'])
  && str(value.stopId) && LATTICE_STOP_ID.test(value.stopId) && validId(value.projectId) && ['plan', 'taskId', 'cardId'].every(key => str(value[key]))
  && ['chartName', 'chartCreatedBy', 'title', 'lane', 'reason', 'blockedAt', 'blockedBy'].every(key => strOrNull(value[key]))
const summary = value => latticeObject(value, ['projectId', 'name', 'coordinator', 'createdBy', 'counts', 'activeMembers', 'updatedAt', 'state'], ['epoch', 'version'])
  && (value.epoch === undefined || str(value.epoch) && Number.isInteger(value.version))
  && validId(value.projectId) && strOrNull(value.name) && typeof value.coordinator === 'boolean' && strOrNull(value.createdBy) && counts(value.counts)
  && list(value.activeMembers, str) && strOrNull(value.updatedAt) && DISPLAY_STATES.includes(value.state)

const feedTask = value => latticeObject(value, ['plan', 'taskId', 'state', 'lane', 'producer', 'title', 'files', 'diagrams']) && ['plan', 'taskId', 'title'].every(key => str(value[key]))
  && ['pending', 'ready', 'in-progress', 'done'].includes(value.state) && strOrNull(value.lane) && strOrNull(value.producer)
  && (value.files === null || latticeObject(value.files, ['owns', 'reads'], ['deletes']) && Object.values(value.files).every(paths => list(paths, str)))
  && (value.diagrams === null || Array.isArray(value.diagrams))
export function validateLatticeResult(method, value) {
  if (method === 'charts') need(latticeObject(value, ['schema', 'at', 'charts']) && value.schema === 'bellteam.lattice-charts.v1'
    && str(value.at) && list(value.charts, summary))
  else if (method === 'chart') need(snapshot(value))
  else if (method === 'history') need(historyPage(value))
  else if (method === 'diagrams.read') need(readDiagramsResult(value))
  else if (method === 'diagrams.feed') need(latticeObject(value, ['schema', 'projectId', 'repository', 'snapshot', 'tasks', 'degraded']) && value.schema === 'bellteam.lattice-diagram-feed.v1'
    && validId(value.projectId) && strOrNull(value.repository) && (value.snapshot === null || latticeObject(value.snapshot, ['commit', 'path']) && str(value.snapshot.commit) && str(value.snapshot.path))
    && list(value.tasks, feedTask) && list(value.degraded, str))
  else if (method === 'diagrams.build') need(latticeObject(value, ['result', 'commit']) && ['placed', 'unchanged', 'none', 'failed', 'interrupted'].includes(value.result) && strOrNull(value.commit))
  else if (method.startsWith('repoBinding.')) need(repoBindingValue(value))
  else if (method.startsWith('retention.')) need(retentionResult(method, value))
  else if (method === 'refresh') need(latticeObject(value, ['snapshots', 'nextRefreshMs']) && list(value.snapshots, snapshot) && count(value.nextRefreshMs))
  else if (method === 'tasks.state') need(latticeObject(value, ['states']) && plain(value.states) && Object.values(value.states).every(state => state === 'unknown'
    || latticeObject(state, ['status', 'openWait', 'holderSession', 'evidence']) && CARD_STATES.includes(state.status) && ['none', 'process_wait_own', 'other_wait'].includes(state.openWait)
      && strOrNull(state.holderSession) && strOrNull(state.evidence)))
  else if (method === 'tasks.createAdhoc') {
    need(latticeObject(value, ['started', 'taskKey']) && value.started === true && validTaskKey(value.taskKey)
      || latticeObject(value, ['unknown']) && value.unknown === true
      || latticeObject(value, ['refused']) && str(value.refused) && TOKEN_CODE.test(value.refused))
  } else if (method === 'tasks.archiveAdhoc') {
    need(latticeObject(value, ['archived']) && value.archived === true
      || latticeObject(value, ['refused']) && str(value.refused) && TOKEN_CODE.test(value.refused))
  } else if (method === 'tasks.start' || method === 'tasks.release') {
    const done = method === 'tasks.start' ? 'started' : 'released'
    need(latticeObject(value, [done]) && value[done] === true || latticeObject(value, ['unknown']) && value.unknown === true
      || latticeObject(value, ['refused']) && str(value.refused) && TOKEN_CODE.test(value.refused))
  }
  else if (method === 'tasks.note') need(latticeObject(value, ['ok']) && value.ok === true || latticeObject(value, ['refused']) && NOTE_REFUSALS.includes(value.refused))
  else if (method === 'link') need(latticeObject(value, ['schema', 'projectId', 'plan', 'taskId', 'linked']) && value.schema === 'bellteam.lattice-link.v1'
    && validId(value.projectId) && validRef(value.plan) && validRef(value.taskId) && value.linked === true)
  else if (method === 'unlink') need(latticeObject(value, ['schema', 'projectId', 'plan', 'taskId', 'linked']) && value.schema === 'bellteam.lattice-unlink.v1'
    && validId(value.projectId) && validRef(value.plan) && validRef(value.taskId) && value.linked === false)
  else if (method === 'run' || method === 'ownerTask') need(latticeObject(value, ['exitCode', 'result', 'stdout', 'stderr'])
    && (value.exitCode === null || Number.isInteger(value.exitCode)) && strOrNull(value.stdout) && str(value.stderr))
  else if (method === 'ownerTaskReceipt') need(latticeObject(value, ['projectId', 'operationId', 'invocationId', 'outcome', 'receipt']) && validId(value.projectId) && str(value.operationId)
    && LATTICE_OPERATION_ID.test(value.operationId) && (value.invocationId === null || validInvocation(value.invocationId)) && ['committed', 'refused', 'noop', 'unknown', 'collision'].includes(value.outcome)
    && (value.receipt === null || plain(value.receipt)))
  else if (method === 'ownerLinkState') need(latticeObject(value, ['projectId', 'plan', 'taskId', 'state']) && validId(value.projectId) && validRef(value.plan) && validRef(value.taskId)
    && ['linked', 'absent', 'unknown'].includes(value.state))
  else if (method === 'deliver') need(latticeObject(value, ['delivered', 'failed']) && count(value.delivered) && count(value.failed))
  else if (method === 'blockers') need(latticeObject(value, ['schema', 'at', 'blockers', 'unreadCharts']) && value.schema === 'bellteam.lattice-blockers.v1'
    && str(value.at) && list(value.blockers, stop) && list(value.unreadCharts, validId))
  else if (method === 'unblock') need(latticeObject(value, ['schema', 'projectId', 'stopId', 'outcome'], ['code', 'reason']) && value.schema === 'bellteam.lattice-unblock.v1'
    && validId(value.projectId) && str(value.stopId) && LATTICE_STOP_ID.test(value.stopId) && ['removed', 'already-gone', 'refused'].includes(value.outcome)
    && (value.outcome === 'refused' ? str(value.code) && str(value.reason) : value.code === undefined && value.reason === undefined))
  // filed/routed are optional so a body with this validator also takes an older child (README L13, L18-L19).
  else if (method === 'nudge') need(latticeObject(value, ['charts', 'prompted', 'skipped', 'failed'], ['filed', 'routed'])
    && [value.charts, value.prompted, value.skipped, value.failed, value.filed ?? 0, value.routed ?? 0].every(count))
  else invalid()
}

const knownErrors = new Map([
  ['LATTICE_INVALID', 400], ['LATTICE_CONTROL_INVALID', 400], ['LATTICE_CHART_NOT_FOUND', 404], ['LATTICE_PROJECT_INVALID', 400],
  ['LATTICE_INPUT_CONFLICT', 400], ['LATTICE_NAME_INVALID', 400], ['LATTICE_COMMAND_NOT_SEAT_SURFACE', 400], ['LATTICE_NOT_ACCEPTED', 503], ['LATTICE_UNAVAILABLE', 503],
  ['LATTICE_NOT_QUIESCED', 503], ['LATTICE_EFFECT_FAILED', 503], ['LATTICE_DECISIONS_UNAVAILABLE', 503], ['LATTICE_DECISIONS_REFUSED', 409], ['LATTICE_DECISIONS_GONE', 404],
  ['LATTICE_OWNER_TASK_REFUSED', 403],
  // The path that made the child unavailable rides in the code itself (lattice-child.md, LATTICE_UNAVAILABLE causes); the facade reads it as CHILD_<code>.
  ['LATTICE_CLI_TIMEOUT', 503], ['LATTICE_CLI_SPAWN_FAILED', 503], ['LATTICE_CLI_FAILED', 503], ['LATTICE_CLI_BAD_JSON', 503], ['LATTICE_IO_FAILED', 503], ['LATTICE_BIN_MISSING', 503],
  ['LATTICE_LIST_UNREAD', 503], ['LATTICE_HISTORY_READ_FAILED', 503], ['LATTICE_GENERATION_UNSET', 503], ['LATTICE_GENERATION_MISMATCH', 503], ['LATTICE_GENERATION_EXITING', 503],
])
const causeCode = /^LATTICE_(?:CLI_EXIT_[0-9]{1,3}|IO_[A-Z0-9]{1,16})$/u
export function latticeWireError(error, outcome) {
  const code = knownErrors.has(error?.code) || causeCode.test(error?.code) ? error.code : knownErrors.has(error?.message) ? error.message : 'LATTICE_OPERATION_FAILED'
  return { code, status: knownErrors.get(code) ?? 503, outcome }
}
// The cause code of a Lattice CLI failure from its exit code or the spawn reason; never any stderr text.
export function latticeCliCode(exitCode, reason) {
  return exitCode === null ? (['LATTICE_CLI_TIMEOUT', 'LATTICE_CLI_SPAWN_FAILED'].includes(reason) ? reason : 'LATTICE_CLI_FAILED') : exitCode === 0 ? 'LATTICE_CLI_BAD_JSON' : `LATTICE_CLI_EXIT_${exitCode}`
}
