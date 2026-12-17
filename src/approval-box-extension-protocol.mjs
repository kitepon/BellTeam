// Approval Box extension (Delta, R5): wire protocol between the body parent and the module child. Shape of lattice-protocol.mjs.
// Roots (parent -> child) are the calls of contract/approvals-contract.md; effects (child -> parent) exist only inside a root call.
export const APPROVAL_BOX_EXTENSION_PROTOCOL_VERSION = 1
export const APPROVAL_BOX_EXTENSION_STATE_COMPATIBILITY = Object.freeze({ state: 'none' })
export const APPROVAL_BOX_EXTENSION_METHODS = Object.freeze(['summary', 'list', 'get', 'answer', 'hold', 'unhold', 'attachment', 'uploadAttachment', 'deleteAttachment', 'drafts', 'byTask', 'openCards',
  'connection', 'connect', 'cancelConnect', 'disconnect', 'refresh', 'byDecision'])
export const APPROVAL_BOX_EXTENSION_EFFECTS = Object.freeze(['lattice.ownerTask', 'lattice.link', 'lattice.chart', 'lattice.charts', 'members.list',
  'session.get', 'session.put', 'session.erase', 'seat.message', 'decisions.cancel', 'lattice.ownerTaskReceipt', 'lattice.ownerLinkState', 'lattice.unlink', 'secrets.sync', 'secrets.submit', 'secrets.cancel'])
export const APPROVALS_DECISION_ID = /^K-[A-Z0-9]{4,16}$/u
const PROJECT_ID = /^[a-z0-9][a-z0-9-]{0,62}$/u
const ATTACHMENT_ID = /^[A-Za-z0-9_-]{1,64}$/u
const REF = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u
const INVOCATION = /^[\x21-\x7e]{1,128}$/u

export const approvalsError = (code, status = 400) => Object.assign(new Error(code), { code, status, outcome: 'not_accepted' })
export const approvalsObject = (value, required, optional = []) => value && typeof value === 'object' && !Array.isArray(value)
  && required.every(key => Object.hasOwn(value, key)) && Object.keys(value).every(key => required.includes(key) || optional.includes(key))
export const validApprovalsGeneration = value => typeof value === 'string' && value.length > 0 && value.length <= 128 && !/[\s\0]/u.test(value)

const str = value => typeof value === 'string'
const strOrNull = value => value === null || str(value)
const count = value => Number.isInteger(value) && value >= 0
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const invalid = () => { throw approvalsError('APPROVALS_IPC_INVALID', 503) }
const need = condition => { if (!condition) invalid() }
const decisionId = value => str(value) && APPROVALS_DECISION_ID.test(value)
const STATUSES = ['pending', 'held', 'answered', 'cancelled']

// A read root changes nothing (the dispatcher lets reads run beside the one write at a time). refresh is the engine tick: it writes charts, so it is a write.
export const approvalsRootReads = method => ['summary', 'list', 'get', 'attachment', 'drafts', 'byTask', 'openCards', 'byDecision', 'connection'].includes(method)

export function validateApprovalsRequest(method, params, context) {
  const check = condition => { if (!condition) throw approvalsError('APPROVALS_INVALID') }
  check(approvalsObject(context, ['generation']) && validApprovalsGeneration(context.generation))
  check(APPROVAL_BOX_EXTENSION_METHODS.includes(method))
  if (['summary', 'connection', 'connect', 'cancelConnect', 'disconnect'].includes(method)) check(approvalsObject(params, []))
  else if (method === 'list') check(approvalsObject(params, ['status'], ['origin', 'cursor', 'limit']) && Array.isArray(params.status) && params.status.length >= 1
    && params.status.length <= 4 && params.status.every(item => STATUSES.includes(item)) && (params.origin === undefined || ['bellteam', 'external'].includes(params.origin))
    && (params.cursor === undefined || str(params.cursor) && params.cursor.length <= 512) && (params.limit === undefined || Number.isInteger(params.limit) && params.limit >= 1 && params.limit <= 100))
  else if (method === 'get' || method === 'hold' || method === 'unhold' || method === 'byDecision') check(approvalsObject(params, ['id']) && decisionId(params.id))
  else if (method === 'answer') check(approvalsObject(params, ['id', 'version', 'idempotencyKey'], ['optionId', 'text', 'attachmentIds', 'secret', 'secretCancelled']) && decisionId(params.id) && Number.isInteger(params.version) && params.version >= 1
    && str(params.idempotencyKey) && /^[A-Za-z0-9-]{8,64}$/u.test(params.idempotencyKey)
    && (params.secret !== undefined || params.secretCancelled !== undefined
      ? params.optionId === undefined && params.text === undefined && params.attachmentIds === undefined && (params.secret === undefined) !== (params.secretCancelled === undefined)
        && (params.secret === undefined || str(params.secret) && params.secret.length >= 1 && params.secret.length <= 8192) && (params.secretCancelled === undefined || params.secretCancelled === true) // a secret answer stands alone (api.md v0.56)
      : params.optionId !== undefined || params.text !== undefined || params.attachmentIds?.length > 0) // any of the three, at least one (api.md)
    && (params.optionId === undefined || str(params.optionId) && params.optionId.length >= 1 && params.optionId.length <= 64) && (params.text === undefined || str(params.text) && params.text.length >= 1 && params.text.length <= 20000)
    && (params.attachmentIds === undefined || Array.isArray(params.attachmentIds) && params.attachmentIds.length <= 10 && params.attachmentIds.every(aid => str(aid) && ATTACHMENT_ID.test(aid))))
  else if (method === 'uploadAttachment') check(approvalsObject(params, ['id', 'name', 'contentType', 'data', 'idempotencyKey']) && decisionId(params.id) && str(params.name) && params.name.length >= 1 && params.name.length <= 255
    && str(params.contentType) && params.contentType.length <= 200 && str(params.data) && params.data.length <= 15_500_000 && /^[A-Za-z0-9-]{8,64}$/u.test(params.idempotencyKey))
  else if (method === 'deleteAttachment') check(approvalsObject(params, ['id', 'aid']) && decisionId(params.id) && str(params.aid) && ATTACHMENT_ID.test(params.aid))
  else if (method === 'drafts') check(approvalsObject(params, ['id']) && decisionId(params.id))
  else if (method === 'attachment') check(approvalsObject(params, ['id', 'aid']) && decisionId(params.id) && str(params.aid) && ATTACHMENT_ID.test(params.aid))
  else if (method === 'openCards') check(approvalsObject(params, ['tasks']) && Array.isArray(params.tasks) && params.tasks.length <= 100
    && params.tasks.every(item => approvalsObject(item, ['projectId', 'plan', 'taskId']) && str(item.projectId) && PROJECT_ID.test(item.projectId) && str(item.plan) && REF.test(item.plan) && str(item.taskId) && REF.test(item.taskId)))
  else if (method === 'byTask') check(approvalsObject(params, ['project', 'plan', 'task']) && str(params.project) && PROJECT_ID.test(params.project) && str(params.plan) && REF.test(params.plan) && str(params.task) && REF.test(params.task))
  else check(approvalsObject(params, ['since']) && count(params.since)) // refresh
}

const sendText = (value, max) => str(value) && value.length >= 1 && value.length <= max
export function validateApprovalsEffect(method, params) {
  if (!APPROVAL_BOX_EXTENSION_EFFECTS.includes(method)) throw approvalsError('APPROVALS_INVALID')
  const bad = method === 'lattice.ownerTask' ? !approvalsObject(params, ['projectId', 'args', 'input'], ['operationId', 'invocationId']) || (params.operationId === undefined) !== (params.invocationId === undefined)
      || !(params.operationId === undefined || str(params.operationId) && UUID.test(params.operationId) && str(params.invocationId) && INVOCATION.test(params.invocationId)) || !PROJECT_ID.test(params.projectId) || !Array.isArray(params.args) || params.args.length > 200
      || !params.args.every(arg => str(arg) && arg.length <= 8192) || !(params.input === null || plain(params.input))
    : method === 'lattice.link' ? !approvalsObject(params, ['projectId', 'plan', 'taskId']) || !PROJECT_ID.test(params.projectId) || !REF.test(params.plan) || !REF.test(params.taskId)
    : method === 'secrets.sync' ? !approvalsObject(params, ['after']) || !Number.isInteger(params.after) || params.after < 0
    : method === 'secrets.submit' ? !approvalsObject(params, ['id', 'value']) || !str(params.id) || !/^[A-Za-z0-9_.:-]{1,128}$/u.test(params.id) || !sendText(params.value, 8192)
    : method === 'secrets.cancel' ? !approvalsObject(params, ['id']) || !str(params.id) || !/^[A-Za-z0-9_.:-]{1,128}$/u.test(params.id)
    : method === 'lattice.unlink' ? !approvalsObject(params, ['projectId', 'plan', 'taskId']) || !PROJECT_ID.test(params.projectId) || !REF.test(params.plan) || !REF.test(params.taskId)
    : method === 'lattice.chart' ? !approvalsObject(params, ['projectId']) || !PROJECT_ID.test(params.projectId)
    : method === 'lattice.ownerTaskReceipt' ? !approvalsObject(params, ['projectId', 'operationId']) || !PROJECT_ID.test(params.projectId) || !(str(params.operationId) && UUID.test(params.operationId))
    : method === 'lattice.ownerLinkState' ? !approvalsObject(params, ['projectId', 'plan', 'taskId']) || !PROJECT_ID.test(params.projectId) || !REF.test(params.plan) || !REF.test(params.taskId)
    : method === 'session.put' ? !approvalsObject(params, ['value']) || !sendText(params.value, 8192)
    : method === 'decisions.cancel' ? !approvalsObject(params, ['decisionId', 'reason']) || !decisionId(params.decisionId) || !sendText(params.reason, 500)
    : method === 'seat.message' ? !approvalsObject(params, ['target', 'message']) || !sendText(params.target, 128) || !sendText(params.message, 30000)
    : !approvalsObject(params, []) // lattice.charts, members.list, session.get, session.erase
  if (bad) throw approvalsError('APPROVALS_INVALID')
}

export function validateApprovalsEffectResult(method, value) {
  if (method === 'lattice.ownerTask') need(approvalsObject(value, ['exitCode', 'result', 'stdout', 'stderr']) && (value.exitCode === null || Number.isInteger(value.exitCode)) && strOrNull(value.stdout) && str(value.stderr))
  else if (method === 'lattice.ownerTaskReceipt') need(approvalsObject(value, ['projectId', 'operationId', 'invocationId', 'outcome', 'receipt']) && str(value.projectId) && str(value.operationId) && strOrNull(value.invocationId)
    && ['committed', 'refused', 'noop', 'collision', 'unknown'].includes(value.outcome) && (value.receipt === null || plain(value.receipt)))
  else if (method === 'lattice.ownerLinkState') need(approvalsObject(value, ['projectId', 'plan', 'taskId', 'state']) && ['linked', 'absent', 'unknown'].includes(value.state))
  else if (method === 'secrets.sync') need(approvalsObject(value, ['seq', 'pending', 'settled']) && Number.isInteger(value.seq) && Array.isArray(value.pending) && value.pending.every(item => plain(item) && str(item.id))
    && Array.isArray(value.settled) && value.settled.every(item => approvalsObject(item, ['seq', 'id', 'status']) && Number.isInteger(item.seq) && str(item.id) && ['submitted', 'cancelled'].includes(item.status)))
  else if (method === 'secrets.submit' || method === 'secrets.cancel') need(approvalsObject(value, ['ok']) && value.ok === true)
  else if (method === 'lattice.unlink') need(approvalsObject(value, ['schema', 'projectId', 'plan', 'taskId', 'linked']) && value.schema === 'bellteam.lattice-unlink.v1' && value.linked === false)
  else if (method === 'lattice.link') need(approvalsObject(value, ['schema', 'projectId', 'plan', 'taskId', 'linked']) && value.schema === 'bellteam.lattice-link.v1' && value.linked === true)
  else if (method === 'lattice.chart') need(approvalsObject(value, ['cards', 'edges']) && Array.isArray(value.cards) && value.cards.every(card => plain(card) && str(card.id) && str(card.plan) && str(card.taskId) && str(card.state) && strOrNull(card.lane) && str(card.title))
    && Array.isArray(value.edges) && value.edges.every(edge => plain(edge) && str(edge.from) && str(edge.to)))
  else if (method === 'lattice.charts') need(Array.isArray(value) && value.every(chart => approvalsObject(chart, ['projectId', 'name', 'createdBy', 'coordinator'], ['epoch', 'version']) && (chart.epoch === undefined || str(chart.epoch) && Number.isInteger(chart.version)) && PROJECT_ID.test(chart.projectId) && strOrNull(chart.name) && strOrNull(chart.createdBy) && typeof chart.coordinator === 'boolean'))
  else if (method === 'members.list') need(Array.isArray(value) && value.every(member => approvalsObject(member, ['id', 'name'], ['harness']) && str(member.id) && str(member.name) && (member.harness === undefined || str(member.harness))))
  else if (method === 'session.get') need(value === null || approvalsObject(value, ['value']) && str(value.value))
  else if (method === 'session.put' || method === 'session.erase') need(approvalsObject(value, ['ok']) && value.ok === true)
  else if (method === 'decisions.cancel') need(approvalsObject(value, ['status']) && (value.status === 'cancelled' || value.status === 'gone'))
  else if (method === 'seat.message') need(approvalsObject(value, ['delivery', 'deliveryId'], ['code']) && str(value.delivery) && strOrNull(value.deliveryId) && (value.code === undefined || str(value.code)))
  else invalid()
}

const controls = new Set(['initialize', 'quiesce', 'resume', 'exit'])
export function assertApprovalsStateCompatibility(value) {
  if (!approvalsObject(value, Object.keys(APPROVAL_BOX_EXTENSION_STATE_COMPATIBILITY)) || Object.entries(APPROVAL_BOX_EXTENSION_STATE_COMPATIBILITY).some(([key, expected]) => value[key] !== expected))
    throw approvalsError('APPROVALS_STATE_INCOMPATIBLE', 503)
}
export function validateApprovalsControl(method, params) {
  if (!controls.has(method) || (method === 'initialize' ? !approvalsObject(params, ['generation', 'mode']) || !validApprovalsGeneration(params.generation) || !['bootstrap', 'restore'].includes(params.mode)
    : !approvalsObject(params, []))) throw approvalsError('APPROVALS_CONTROL_INVALID')
}
export function validateApprovalsControlResult(method, value) {
  if (method === 'initialize') { need(approvalsObject(value, ['stateCompatibility'])); assertApprovalsStateCompatibility(value.stateCompatibility) }
  else need(method === 'quiesce' ? approvalsObject(value, ['quiesced']) && typeof value.quiesced === 'boolean'
    : method === 'resume' ? approvalsObject(value, ['resumed']) && value.resumed === true : method === 'exit' && approvalsObject(value, ['closed']) && value.closed === true)
}
export function validateApprovalsReady(value) {
  if (!approvalsObject(value, ['versionId', 'protocolVersion', 'stateCompatibility']) || value.versionId !== null && (!str(value.versionId) || !/^[a-f0-9]{64}$/u.test(value.versionId))
    || value.protocolVersion !== APPROVAL_BOX_EXTENSION_PROTOCOL_VERSION) throw approvalsError('APPROVALS_READY_INVALID', 503)
  assertApprovalsStateCompatibility(value.stateCompatibility)
}

// Result shapes the parent checks before it hands a value to the HTTP handler (ViewDecision keys are the contract's; unknown fields pass).
const summary = value => approvalsObject(value, ['schema', 'pending', 'urgent', 'held', 'answeredToday', 'filedToday', 'byOrigin']) && value.schema === 'bellteam.approvals-summary.v1'
  && [value.pending, value.urgent, value.held, value.answeredToday, value.filedToday].every(count) && approvalsObject(value.byOrigin, ['bellteam', 'external']) && count(value.byOrigin.bellteam) && count(value.byOrigin.external)
const viewDecision = value => plain(value) && decisionId(value.id) && str(value.title) && STATUSES.includes(value.status) && Number.isInteger(value.version) && Array.isArray(value.options)
  && plain(value.origin) && ['bellteam', 'external', 'unknown'].includes(value.origin.kind)
const attachmentItem = value => plain(value) && str(value.id) && str(value.name) && str(value.contentType) && count(value.size)
const connection = value => approvalsObject(value, ['state', 'entitled', 'entitlement'], ['connectedAt', 'expiresAt']) && ['connected', 'waiting', 'denied', 'not_connected', 'expired'].includes(value.state)
  && typeof value.entitled === 'boolean' && plain(value.entitlement) && str(value.entitlement.state)

export function validateApprovalsResult(method, value) {
  if (method === 'summary') need(summary(value))
  else if (method === 'list') need(approvalsObject(value, ['items'], ['nextCursor']) && Array.isArray(value.items) && value.items.every(viewDecision) && (value.nextCursor === undefined || str(value.nextCursor)))
  else if (method === 'get' || method === 'hold' || method === 'unhold') need(viewDecision(value))
  else if (method === 'answer') need(approvalsObject(value, ['outcome', 'decision']) && ['answered', 'conflict'].includes(value.outcome) && viewDecision(value.decision))
  else if (method === 'attachment') need(approvalsObject(value, ['contentType', 'size', 'etag', 'data']) && str(value.contentType) && count(value.size) && strOrNull(value.etag) && str(value.data))
  else if (method === 'uploadAttachment') need(attachmentItem(value))
  else if (method === 'deleteAttachment') need(approvalsObject(value, ['ok']) && value.ok === true)
  else if (method === 'drafts') need(approvalsObject(value, ['items']) && Array.isArray(value.items) && value.items.every(attachmentItem))
  else if (method === 'byDecision') need(value === null || approvalsObject(value, ['project', 'plan', 'task', 'state', 'attached']) && str(value.project) && PROJECT_ID.test(value.project) && str(value.plan) && REF.test(value.plan)
    && str(value.task) && REF.test(value.task) && ['linked', 'deferred', 'answered', 'closed', 'diverged'].includes(value.state) && typeof value.attached === 'boolean')
  else if (method === 'openCards') need(approvalsObject(value, ['results']) && plain(value.results) && Object.values(value.results).every(state => ['open', 'deferred', 'none', 'unknown'].includes(state)))
  else if (method === 'byTask') need(value === null || approvalsObject(value, ['decisionId', 'status', 'title']) && decisionId(value.decisionId) && STATUSES.includes(value.status) && str(value.title))
  else if (method === 'connection' || method === 'cancelConnect' || method === 'disconnect') need(connection(value))
  else if (method === 'connect') need(approvalsObject(value, ['authorizationUrl', 'expiresAt']) && str(value.authorizationUrl) && /^https:\/\//u.test(value.authorizationUrl) && str(value.expiresAt))
  else if (method === 'refresh') need(approvalsObject(value, ['seq', 'events', 'summary']) && count(value.seq) && Array.isArray(value.events)
    && value.events.every(event => approvalsObject(event, ['type', 'id', 'version']) && ['decision.created', 'decision.updated', 'decision.deleted'].includes(event.type) && decisionId(event.id) && count(event.version))
    && (value.summary === null || summary(value.summary)))
  else invalid()
}

const knownErrors = new Map([
  ['APPROVALS_INVALID', 400], ['APPROVALS_CONTROL_INVALID', 400], ['APPROVALS_VALIDATION_FAILED', 400], ['APPROVALS_NOT_FOUND', 404], ['APPROVALS_NOT_ACCEPTED', 503],
  ['APPROVALS_UNAVAILABLE', 503], ['APPROVALS_NOT_QUIESCED', 503], ['APPROVALS_EFFECT_FAILED', 503], ['APPROVALS_NOT_ENTITLED', 403], ['APPROVALS_NOT_CONNECTED', 409],
  ['APPROVALS_SUBSCRIPTION_EXPIRED', 402], ['APPROVALS_RATE_LIMITED', 429], ['APPROVALS_ANSWER_ON_DEVICE', 409], ['APPROVALS_TOO_LARGE', 413], ['APPROVALS_UNSUPPORTED_TYPE', 415],
])
export function approvalsWireError(error, outcome) {
  const code = knownErrors.has(error?.code) ? error.code : knownErrors.has(error?.message) ? error.message : 'APPROVALS_OPERATION_FAILED'
  return { code, status: knownErrors.get(code) ?? 503, outcome }
}
