import { validateAvatar } from '../avatar-value.mjs'
import { validRemoteProjectRoot } from '../bot-registry.mjs'
import { normalizeSchedule, validateScheduleTurn, validConnect } from '../schedule-definition.mjs'
import { normalizeMembersError } from './errors.mjs'
import { ALL_MEMBER_HARNESSES } from './harnesses.mjs'

const fail = () => { throw Object.assign(new Error('MEMBERS_INPUT_INVALID'), { code: 'MEMBERS_INPUT_INVALID', outcome: 'not_accepted', status: 400 }) }
const string = (value, max = 16 * 1024 * 1024) => { if (typeof value !== 'string' || value.length > max || value.includes('\0')) fail() }
const id = value => { string(value, 64); if (!/^[a-z0-9][a-z0-9-]{0,63}$/u.test(value)) fail() }
const bool = value => { if (typeof value !== 'boolean') fail() }
const time = value => { string(value); if (!Number.isFinite(Date.parse(value))) fail() }
const rulesRevision = value => { if (typeof value !== 'string' || !/^[a-f0-9]{16}$/u.test(value)) fail() }
const revision = value => { if (!Number.isSafeInteger(value) || value < 0) fail() }
const object = (value, fields, required = Object.keys(fields)) => {
  if (!value || typeof value !== 'object' || Array.isArray(value) || required.some(key => !Object.hasOwn(value, key))) fail()
  for (const [key, item] of Object.entries(value)) { if (!Object.hasOwn(fields, key)) fail(); fields[key](item) }
}
const empty = value => object(value, {})
const text = value => string(value)
const body = value => { string(value); if (Buffer.byteLength(value) > 16 * 1024 * 1024) fail() }
const ids = value => { if (!Array.isArray(value)) fail(); value.forEach(id) }
const harness = value => { if (!ALL_MEMBER_HARNESSES.includes(value)) fail() }
const crop = value => {
  if (value === null) return
  object(value, Object.fromEntries(['x', 'y', 'width', 'height'].map(key => [key, number => { if (!Number.isFinite(number)) fail() }])))
}
const antigravitySplit = value => { if (value !== 'antigravity') fail() }
const profileFields = {
  name: value => { string(value, 100); if (!value.trim()) fail() }, harness,
  model: value => string(value, 200), reasoningEffort: text, fastMode: bool,
  interactionMode: value => { if (!['default', 'plan'].includes(value)) fail() }, runtimeMode: value => { if (!['turbo', 'supervised'].includes(value)) fail() },
  configurationLocked: bool, pinned: bool,
  profileText: value => string(value, 8000), personality: value => string(value, 8000), speechStyle: value => string(value, 8000),
  assignment: value => string(value, 100), position: value => string(value, 100), role: value => string(value, 8000),
  color: value => { if (!['rose', 'indigo', 'violet'].includes(value)) fail() },
  avatar: validateAvatar, avatarLarge: validateAvatar, avatarSource: validateAvatar, avatarLargeSource: validateAvatar,
  avatarCrop: crop, avatarLargeCrop: crop,
  terminalId: value => string(value, 128), projectRoot: value => string(value, 4096),
}
const changes = value => object(value, { ...profileFields, createFolder: bool }, [])
const create = value => object(value, { ...profileFields, createFolder: bool }, ['name'])
const ownerChanges = value => object(value, {
  name: value => string(value, 100), profile: value => string(value, 8000), avatar: validateAvatar,
  language: value => string(value, 100),
  xUrl: value => string(value, 2048), githubUrl: value => string(value, 2048),
  links: value => { if (!Array.isArray(value) || value.length > 20) fail(); value.forEach(item => object(item, { label: value => string(value, 100), url: value => string(value, 2048) })) },
}, [])
const schedule = (value, { persisted = false } = {}) => {
  object(value, Object.fromEntries(['id', 'name', 'kind', 'at', 'expression', 'timezone', 'prompt', 'command', 'notify', 'connect', 'template', 'until', 'enabled', 'intervalDays', 'startDate', 'time', 'intervalHours', 'startHour', 'endHour', 'minute', 'targets'].map(key => [key, () => {}])), ['kind'])
  if (value.targets !== undefined) ids(value.targets)
  normalizeSchedule({ ...value, id: value.id ?? 'validation' }, new Date(),
    persisted
      ? { strictUntil: false }
      : { partialUpdate: Boolean(value.id), enforceTemplateCommand: true, strictUntil: !value.id })
}
const docPath = value => string(value, 4096)
const docContent = value => string(value, 1024 * 1024)
const owner = { ownerKind: value => { if (!['bot', 'room'].includes(value)) fail() }, ownerId: id }
const claim = { ...owner, scheduleId: text, expectedRevision: revision, expectedNextRunAt: time, ranAt: time }
const instruction = value => object(value, { messageId: value => { string(value, 200); if (!value) fail() }, at: time, quote: value => { string(value, 2000); if (!value.trim()) fail() } })
const rulesChange = value => object(value, { schema: value => { if (value !== 'bellteam.user-rules-change.v1') fail() }, at: time,
  actor: value => { if (value?.kind === 'owner') object(value, { kind: text }); else object(value, { kind: value => { if (value !== 'bot') fail() }, botId: id }) },
  instruction, before: body, after: body }, ['schema', 'at', 'actor', 'before', 'after'])
// Job titles (job-titles.md): changes are checked in full by the members apply step; here only their outer shape.
const titleId = value => { if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9-]{0,31}$/u.test(value)) fail() }
const jobTitleChanges = value => { if (!Array.isArray(value) || !value.length || value.length > 1000 || value.some(item => !item || typeof item !== 'object' || Array.isArray(item))) fail() }
const requestState = value => { if (!['pending', 'approved', 'rejected', 'stale'].includes(value)) fail() }
const jobTitle = value => object(value, { id: titleId, name: value => string(value, 40), rules: text, updatedAt: text })
const jobTitles = value => { if (!Array.isArray(value) || value.length > 10) fail(); value.forEach(jobTitle) }
const turnClaim = { botId: id, scheduleId: text, expectedRevision: revision, expectedAfterTurn: validateScheduleTurn, observedTurn: validateScheduleTurn, ranAt: time }

export function validateMembersContext(context, { initialize = false } = {}) {
  object(context, { generation: value => { string(value, 200); if (!value) fail() }, leaseId: value => { if (initialize && value === null) return; string(value, 200); if (!value) fail() }, rootId: value => { string(value, 200); if (!value) fail() }, ownerWrite: bool, continuation: bool })
}

const requests = {
  'profiles.read': value => object(value, { held: revision }, []), 'profile.read': value => object(value, { botId: id, includeDeleting: value => { if (value !== true) fail() }, summary: value => { if (value !== true) fail() } }, ['botId']),
  'profile.create': value => object(value, { input: create, id: value => { if (value !== 'bot-guide') fail() } }, ['input']),
  'profile.preview': value => object(value, { botId: id, changes }),
  'profile.update': value => object(value, { botId: id, changes }),
  'profile.startup': value => object(value, { botId: id, shortTermMemory: body }),
  'profile.rulesRevision': value => object(value, { botId: id }),
  'profile.syncPendingDocs': value => object(value, { botId: id }),
  'profile.launchContext': value => object(value, {
    botId: id, sessionName: value => { string(value, 200); if (!value) fail() }, shortTermMemory: body,
    forkCwd: value => { if (!validRemoteProjectRoot(value)) fail() }, writeStatic: value => { if (value !== true) fail() },
  }, ['botId', 'sessionName', 'shortTermMemory']),
  'docs.list': value => object(value, { botId: id }),
  'docs.read': value => object(value, { botId: id, path: docPath }),
  'docs.write': value => object(value, { botId: id, path: docPath, content: docContent }),
  'profile.remove': value => object(value, { botId: id }),
  'removals.read': empty,
  'owner.read': empty, // Any language value goes through to OwnerProfile.update, which answers OWNER_LANGUAGE_INVALID.
  'owner.update': value => object(value, { changes: changes => ownerChanges(changes && Object.hasOwn(changes, 'language') ? { ...changes, language: '' } : changes) }),
  'rules.read': empty, 'rules.update': value => object(value, { text: value => string(value, 20000) }),
  'rules.botUpdate': value => object(value, { text: value => string(value, 20000), before: body, botId: id, instruction }, ['text', 'before', 'botId']),
  'rules.history': empty,
  'jobTitles.read': empty,
  'jobTitles.request': value => object(value, { requester: id, reason: value => string(value, 4000), baseVersion: revision, changes: jobTitleChanges }),
  'jobTitles.requests': value => object(value, { state: requestState }, []),
  'jobTitles.decide': value => object(value, { ids: value => { if (!Array.isArray(value) || !value.length || value.length > 100) fail(); value.forEach(item => string(item, 64)) },
    decision: value => { if (!['approve', 'reject'].includes(value)) fail() } }),
  'jobTitles.edit': value => object(value, { changes: jobTitleChanges, baseVersion: revision }, ['changes']),
  'schedules.claimAfterTurn': value => object(value, turnClaim),
  'schedules.list': value => object(value, owner), 'schedules.listAll': value => empty(value),
  'harnesses.list': value => empty(value),
  'schedules.set': value => object(value, { ...owner, input: schedule }),
  'schedules.remove': value => object(value, { ...owner, scheduleId: text, removedBy: text }, ['ownerKind', 'ownerId', 'scheduleId']),
  'schedules.claimDue': value => object(value, claim), 'schedules.skipDue': value => object(value, claim),
}
const callbacks = {
  'profiles.cli': empty,
  'profile.session': value => object(value, { botId: id, session: value => { string(value, 8000); if (!value.trim()) fail() } }),
  'profile.fastMode': value => object(value, { botId: id, fastMode: bool }),
}
export const MEMBERS_REQUEST_METHODS = Object.freeze(Object.keys(requests))
export const MEMBERS_CALLBACK_METHODS = Object.freeze(Object.keys(callbacks))
function validate(table, method, params, context) {
  validateMembersContext(context)
  if (!Object.hasOwn(table, method) || Buffer.byteLength(JSON.stringify(params) ?? '') > 16 * 1024 * 1024) fail()
  table[method](params)
  // Job-title decisions and edits exist only behind the authenticated Owner HTTP session (no bot, internal-port or owner-MCP path).
  if (['owner.update', 'rules.update', 'jobTitles.requests', 'jobTitles.decide', 'jobTitles.edit'].includes(method) && context.ownerWrite !== true) fail()
}
export const validateMembersRequest = (method, params, context) => {
  try { validate(requests, method, params, context) } catch (error) { throw normalizeMembersError(error) }
}
export const validateMembersCallback = (method, params, context) => {
  try { validate(callbacks, method, params, context) } catch (error) { throw normalizeMembersError(error) }
}

const projectId = { botId: id }
const roomId = { roomId: id }
const docsEndpoint = value => { if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/u.test(value)) fail() }
const docsSyncRequest = { ...projectId, from: docsEndpoint, to: docsEndpoint }
const docsPaths = value => { if (!Array.isArray(value)) fail(); value.forEach(docPath) }
const sha256 = value => { if (typeof value !== 'string' || !/^[a-f0-9]{64}$/u.test(value)) fail() }
const roomClaim = { ...roomId, scheduleId: text, expectedRevision: revision, expectedNextRunAt: time, ranAt: time }
const effects = {
  'project.ensureRoot': empty,
  'project.claim': value => object(value, projectId), 'project.initialize': value => object(value, projectId), 'project.remove': value => object(value, projectId),
  'project.readPreviousSession': value => object(value, projectId),
  'project.writeInstructions': value => object(value, { ...projectId, body, split: antigravitySplit }, ['botId', 'body']),
  'project.prepareStartupContext': value => object(value, { ...projectId, previousSession: body, body, split: antigravitySplit }, ['botId', 'previousSession', 'body']),
  'project.appendInstructions': value => object(value, { ...projectId, text: body }),
  'global.writeInstructions': value => object(value, { body }),
  'project.composeInstructions': value => object(value, { ...projectId, body }),
  'schedules.connectionRemoved': value => object(value, { botId: id, schedule: value => object(value, { id: text, name: text, command: text, connect: value => { if (!validConnect(value)) fail() } }, ['id', 'connect']), removedBy: text }, ['botId', 'schedule']),
  'project.docs.list': value => object(value, projectId),
  'project.docs.read': value => object(value, { ...projectId, path: docPath }),
  'project.docs.write': value => object(value, { ...projectId, path: docPath, content: docContent }),
  'cli.configure': value => object(value, { botIds: ids }),
  'schedules.currentTurn': value => object(value, { botId: id }),
  'models.read': value => object(value, { harness }),
  'harnesses.read': value => empty(value),
  'terminals.read': value => object(value, { terminalId: value => string(value, 128) }),
  'terminals.workspaceRoot': value => object(value, { terminalId: value => string(value, 128) }),
  'terminals.docs.sync': value => {
    object(value, docsSyncRequest)
    if (value.from === value.to) fail()
  },
  'terminals.project.writeInstructions': value => object(value, { terminalId: value => string(value, 128), botId: id, body }),
  'terminals.workspace': value => object(value, { terminalId: value => string(value, 128), botId: id }),
  'terminals.project.writeInstructions': value => object(value, { terminalId: value => string(value, 128), botId: id, body: value => { body(value); if (Buffer.byteLength(value) > 4 * 1024 * 1024) fail() } }),
  'terminals.folder': value => object(value, { terminalId: value => string(value, 128), path: value => string(value, 4096), create: bool }),
  'assets.prepareBotAssetRemoval': value => object(value, projectId),
  'assets.cancelBotAssetRemoval': value => object(value, { ...projectId, lease: text, state: value => object(value, {
    active: value => { if (value !== true) fail() }, hasIntent: value => { if (value !== false) fail() }, retired: value => { if (value !== false) fail() },
  }) }),
  'room.schedules.list': value => object(value, roomId),
  'room.schedules.set': value => object(value, { ...roomId, input: schedule }),
  'room.schedules.remove': value => object(value, { ...roomId, scheduleId: text }),
  'room.schedules.claimDue': value => object(value, roomClaim), 'room.schedules.skipDue': value => object(value, roomClaim),
}
export const MEMBERS_EFFECT_METHODS = Object.freeze(Object.keys(effects))
export function validateMembersEffect(method, params, context) {
  try { validate(effects, method, params, context) } catch (error) { throw normalizeMembersError(error) }
}
export function validateMembersControl(method, params) {
  if (method === 'initialize') object(params, { generation: value => { string(value, 200); if (!value) fail() } })
  else if (['resume', 'quiesce', 'exit'].includes(method)) empty(params)
  else fail()
}

const version = value => { if (value !== '' && (typeof value !== 'string' || !/^[a-f0-9]{16}$/u.test(value))) fail() }
const avatarVersions = { avatarVersion: version, avatarLargeVersion: version, avatarSourceVersion: version, avatarLargeSourceVersion: version }
const bot = (value, metadata = false) => {
  object(value, { ...profileFields, ...(metadata ? avatarVersions : {}), jobTitleId: value => { if (value !== '') titleId(value) },
    jobTitle: value => { if (value !== null) object(value, { id: titleId, name: value => string(value, 40) }) }, pinnedAt: value => { if (value !== null) time(value) }, id, session: text, project: text, displayName: text, deleting: bool, hasAvatar: bool, hasAvatarLarge: bool }, ['id', 'name', 'harness', 'session'])
}
const persistedSchedule = value => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail()
  const { lastRunAt, nextRunAt, revision: generation, afterTurn, state, ...input } = value
  if (value.kind === 'after_turn') {
    validateScheduleTurn(afterTurn)
    if (!['waiting-for-turn-end', 'completed', 'disabled'].includes(state)) fail()
  } else if (afterTurn !== undefined || state !== undefined) fail()
  schedule(input, { persisted: true })
  if (lastRunAt !== null) time(lastRunAt)
  if (nextRunAt !== null) time(nextRunAt)
  if (generation !== undefined) revision(generation)
}
const nullableSchedule = value => { if (value !== null) persistedSchedule(value) }
const removalStates = value => object(value, { removals: values => {
  if (!Array.isArray(values)) fail()
  values.forEach(item => object(item, { botId: id, active: bool, hasIntent: value => { if (value !== true) fail() }, retired: bool }))
} })
const code = value => { if (typeof value !== 'string' || !/^[A-Z][A-Z0-9_]{2,63}$/u.test(value)) fail() }
const nullable = check => value => { if (value !== null) check(value) }
const plainObject = value => { if (!value || typeof value !== 'object' || Array.isArray(value)) fail() }
const botFailures = values => { if (!Array.isArray(values)) fail(); values.forEach(item => object(item, { botId: id, code: text }, ['code'])) }
const folderCheck = value => object(value, { checked: bool, reason: nullable(code), observedAt: time, action: value => string(value, 1000) }, ['checked', 'reason', 'observedAt'])
const docFile = value => object(value, { path: docPath, size: revision, modifiedAt: time })
const docFiles = value => { if (!Array.isArray(value)) fail(); value.forEach(docFile) }
function checkMembersResult(method, value) {
  if (method === 'profiles.cli') { object(value, { botIds: ids }); return }
  if (method === 'profile.remove') {
    object(value, { id, configurationSync: value => object(value, { state: value => { if (value !== 'failed') fail() }, name: text, message: text, code: text, status: value => { if (!Number.isInteger(value)) fail() } }, ['state', 'name', 'message']) }, ['id'])
    return
  }
  if (method === 'profiles.read') { object(value, { revision }); return }
  if (['profile.create', 'profile.update'].includes(method)) { object(value, { bot, folderCheck }, ['bot']); return }
  if (['profile.read', 'profile.preview', 'profile.session', 'profile.fastMode'].includes(method)) { object(value, { bot }); return }
  if (method === 'profile.launchContext') { object(value, { launchContext: value => object(value, { text: body, staticText: body, dynamicText: body, staticWritten: value => { if (value !== true) fail() },
    revision: value => { if (!/^[a-f0-9]{16}$/u.test(value)) fail() }, rulesRevision, staticMark: value => { string(value, 200); if (!value) fail() } }, ['text', 'revision']) }); return }
  if (method === 'profile.rulesRevision') { object(value, { rulesRevision }); return }
  if (method === 'profile.syncPendingDocs') { object(value, { done: value => { if (value !== true) fail() } }); return }
  if (method === 'jobTitles.read') {
    object(value, { version: revision, titles: jobTitles, pending: values => { if (!Array.isArray(values)) fail(); values.forEach(item => object(item, { id: text, requester: id, state: requestState, reason: text })) } })
    return
  }
  if (method === 'jobTitles.request') { object(value, { request: plainObject, version: revision }); return }
  if (method === 'jobTitles.requests') { object(value, { requests: values => { if (!Array.isArray(values)) fail(); values.forEach(plainObject) } }); return }
  if (method === 'jobTitles.decide') {
    object(value, { results: values => { if (!Array.isArray(values)) fail(); values.forEach(item => object(item, { id: text, state: nullable(requestState), requester: nullable(id), failures: botFailures,
      error: value => object(value, { code, status: value => { if (!Number.isInteger(value)) fail() } }) }, ['id', 'state', 'requester'])) } })
    return
  }
  if (method === 'jobTitles.edit') { object(value, { version: revision, titles: jobTitles, failures: botFailures }); return }
  if (method === 'docs.list') { object(value, { files: docFiles }); return }
  if (method === 'docs.read') { object(value, { path: docPath, content: docContent, modifiedAt: time }); return }
  if (method === 'docs.write') { docFile(value); return }
  if (method === 'profile.startup') { object(value, { prepared: value => { if (value !== true) fail() }, rulesRevision }, ['prepared']); return }
  if (method === 'removals.read') { removalStates(value); return }
  if (['rules.read', 'rules.update'].includes(method)) { object(value, { text: body }); return }
  if (method === 'rules.botUpdate') { object(value, { text: body, before: body }); return }
  if (method === 'rules.history') { object(value, { changes: values => { if (!Array.isArray(values)) fail(); values.forEach(rulesChange) } }); return }
  if (['owner.read', 'owner.update'].includes(method)) { object(value, { owner: value => { const { schema, ...fields } = value ?? {}; if (schema !== 'bellteam.owner-profile.v1') fail(); ownerChanges(fields) } }); return }
  if (method === 'schedules.list') { object(value, { schedules: values => { if (!Array.isArray(values)) fail(); values.forEach(persistedSchedule) } }); return }
  // The child's list may hold ids this Body does not know yet, so they are only checked as strings.
  if (method === 'harnesses.list') { object(value, { harnesses: list => { if (!Array.isArray(list)) fail(); list.forEach(item => { if (typeof item !== 'string') fail() }) } }); return }
  if (method === 'schedules.listAll') {
    object(value, { owners: values => { if (!Array.isArray(values)) fail(); values.forEach(item => object(item, { id, schedules: list => { if (!Array.isArray(list)) fail(); list.forEach(persistedSchedule) } })) } })
    return
  }
  if (method === 'schedules.set') { object(value, { schedule: persistedSchedule }); return }
  if (method === 'schedules.remove') { object(value, { removed: text }); return }
  if (['schedules.claimDue', 'schedules.skipDue', 'schedules.claimAfterTurn'].includes(method)) { nullableSchedule(value); return }
  fail()
}
function checkMembersEffectResult(method, value) {
  if (method === 'schedules.currentTurn') { validateScheduleTurn(value); return }
  if (method === 'assets.prepareBotAssetRemoval') { string(value, 200); if (!value) fail(); return }
  if (method === 'assets.cancelBotAssetRemoval') { bool(value); return }
  if (['project.readPreviousSession', 'project.composeInstructions'].includes(method)) { body(value); return }
  if (method === 'project.docs.list') { docFiles(value); return }
  if (method === 'project.docs.read') { object(value, { path: docPath, content: docContent, modifiedAt: time }); return }
  if (method === 'project.docs.write') { docFile(value); return }
  if (method === 'harnesses.read') {
    object(value, { harnesses: list => { if (!Array.isArray(list) || new Set(list).size !== list.length || list.some(id => !ALL_MEMBER_HARNESSES.includes(id))) fail() } })
    return
  }
  if (method === 'models.read') {
    if (!value || typeof value !== 'object' || !Array.isArray(value.efforts) || value.efforts.some(item => typeof item !== 'string')
      || value.models !== undefined && !Array.isArray(value.models)) fail()
    return
  }
  if (method === 'terminals.read') { if (value != null) object(value, { user: value => string(value, 256), os: value => string(value, 16) }, ['user']); return }
  if (method === 'terminals.workspaceRoot') { nullable(value => string(value, 4096))(value); return }
  if (method === 'terminals.project.writeInstructions') {
    object(value, { terminalId: text, botId: id, observedAt: time, reason: nullable(code), action: text, bytes: revision }, ['terminalId', 'botId', 'observedAt', 'reason'])
    return
  }
  if (method === 'terminals.docs.sync') {
    const conflict = item => object(item, { path: docPath, reason: reason => {
      if (reason !== 'NOT_A_FILE' && reason !== 'DIFFERS') fail()
    }, sourceSha256: sha256, destinationSha256: sha256 }, ['path', 'reason'])
    object(value, { ...docsSyncRequest, observedAt: time, reason: nullable(code), action: text, sourceExists: bool,
      sourceFiles: revision, skipped: revision, written: docsPaths, same: docsPaths, conflicts: items => {
        if (!Array.isArray(items)) fail()
        items.forEach(conflict)
      } }, ['botId', 'from', 'to', 'observedAt', 'reason'])
    return
  }
  if (method === 'terminals.project.writeInstructions') {
    object(value, { terminalId: text, botId: id, observedAt: time, reason: nullable(code), action: text, bytes: revision }, ['terminalId', 'botId', 'observedAt', 'reason'])
    return
  }
  if (method === 'terminals.workspace') {
    const botDir = value => object(value, { path: text, docs: text, work: text, environment: text, assets: text, characterSheet: text, shared: text, ready: bool })
    object(value, { terminalId: text, observedAt: time, workspaceRoot: nullable(text), reason: nullable(code), action: text, botDir },
      ['terminalId', 'observedAt', 'workspaceRoot', 'reason'])
    return
  }
  if (method === 'terminals.folder') {
    if (value != null) object(value, { terminalId: text, path: text, observedAt: time, exists: nullable(bool), directory: nullable(bool), writable: nullable(bool), reason: nullable(code), action: value => string(value, 1000) }, ['observedAt', 'reason'])
    return
  }
  if (method === 'room.schedules.list') { if (!Array.isArray(value)) fail(); value.forEach(persistedSchedule); return }
  if (method === 'room.schedules.set') { persistedSchedule(value); return }
  if (['room.schedules.claimDue', 'room.schedules.skipDue'].includes(method)) { nullableSchedule(value); return }
  if (method === 'room.schedules.remove') { if (value !== true) fail(); return }
  if (!Object.hasOwn(effects, method) || value !== undefined && value !== null) fail()
}
export function validateMembersProjection(record, context) {
  validateMembersContext(context, { initialize: true })
  if (record?.type === 'snapshot-start' || record?.type === 'snapshot-end') object(record, { type: text, revision })
  else if (record?.type === 'profile') object(record, { type: text, revision, bot: value => bot(value, true) })
  else fail()
}

function resultCheck(check, method, value) {
  try { check(method, value) } catch (cause) {
    throw Object.assign(new Error('MEMBERS_RESULT_INVALID', { cause }), { code: 'MEMBERS_RESULT_INVALID', outcome: 'unknown', status: 503 })
  }
}
export const validateMembersResult = (method, value) => resultCheck(checkMembersResult, method, value)
export const validateMembersEffectResult = (method, value) => resultCheck(checkMembersEffectResult, method, value)
