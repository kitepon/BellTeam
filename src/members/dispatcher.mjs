import { avatarVersion } from '../avatar-value.mjs'
import { AsyncLocalStorage } from 'node:async_hooks'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { lstat, readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { BotRegistry, remoteBindingRevision, remoteProjectRoot } from '../bot-registry.mjs'
import { OwnerProfile } from '../owner-profile.mjs'
import { UserRules } from '../user-rules.mjs'
import { botIdLine, renderBotInstructions, renderGlobalInstructions, renderRemoteAccessNote } from './instructions.mjs'
import { MEMBERS_STATE_COMPATIBILITY } from './state-compatibility.mjs'
import { JobTitles, describeJobTitleChanges, legacyJobTitleId } from './job-titles.mjs'
import { normalizeMembersError } from './errors.mjs'
import { createProjectPort } from './project-port.mjs'
import { ALL_MEMBER_HARNESSES, createHarnessGate } from './harnesses.mjs'
import { validateMembersRequest, validateMembersCallback, validateMembersControl, validateMembersContext,
  validateMembersResult, validateMembersEffect, validateMembersEffectResult, validateMembersProjection } from './protocol.mjs'

// summary: existence/authorization callers need the identity, not up to four 3,000,000-character image strings.
const withoutImageBodies = ({ avatar, avatarLarge, avatarSource, avatarLargeSource, ...rest }) => ({ ...rest, hasAvatar: Boolean(avatar), hasAvatarLarge: Boolean(avatarLarge) })
const failure = code => Object.assign(new Error(code), { code, outcome: 'not_accepted', status: 503 })
const withoutImages = profile => {
  const { avatar, avatarLarge, avatarSource, avatarLargeSource, ...rest } = profile
  return { ...rest, hasAvatar: Boolean(avatar), hasAvatarLarge: Boolean(avatarLarge),
    avatarVersion: avatarVersion(avatar), avatarLargeVersion: avatarVersion(avatarLarge || avatar),
    avatarSourceVersion: avatarVersion(avatarSource), avatarLargeSourceVersion: avatarVersion(avatarLargeSource) }
}

const JOB_TITLE_APPLY_CONCURRENCY = 8
// Used only when config/common-agents-gemini-web.md is absent (isolated trees): plain language, no CLI.
const GEMINI_WEB_COMMON_FALLBACK = 'You are a Bot resident in BellTeam. Work through the tools you are given and plain conversation. Every message to you is an ordinary sentence; answer in ordinary sentences.'

export function createMembersDispatcher({ root, effect, projection, diagnostic = async () => {}, applyBudgetMs = 30_000 }) {
  const contexts = new AsyncLocalStorage()
  let generation, initialized = false, initializationStarted = false, accepting = false, quiesced = false, exiting = false, epoch = 0, revision = 0
  const active = new Set()
  let projecting = Promise.resolve(), queuedSnapshot = null
  const call = async (method, params) => {
    const context = contexts.getStore()
    validateMembersEffect(method, params, context)
    const value = await effect(method, params, context)
    validateMembersEffectResult(method, value)
    return value
  }
  const harnessGate = createHarnessGate({ ask: () => call('harnesses.read', {}) })
  const ownerProfile = new OwnerProfile({ root }), userRules = new UserRules({ root })
  const jobTitles = new JobTitles({ directory: userRules.directory })
  const projectFiles = createProjectPort({ botsRoot: join(root, 'bots'), call })
  const bots = new BotRegistry({ seedPath: join(dirname(dirname(dirname(fileURLToPath(import.meta.url)))), 'config/bots.json'),
    botsRoot: join(root, 'bots'), stateRoot: join(root, 'state/bots'), projectFiles, jobTitleDirectory: userRules.directory,
    currentTurn: botId => call('schedules.currentTurn', { botId }),
    // The parent owns Lattice: it closes the 接続 of a connected schedule this child removed (a164).
    onScheduleRemoved: (botId, { id, name, command, connect }, removedBy) => call('schedules.connectionRemoved', { botId, schedule: { id, name, command, connect }, ...(removedBy && { removedBy }) }),
    models: { forHarness: harness => call('models.read', { harness }) },
    terminals: {
      workspace: request => call('terminals.workspace', request),
      workspaceRoot: terminalId => call('terminals.workspaceRoot', { terminalId }),
      syncDocs: request => call('terminals.docs.sync', request),
    },
    onChange: registry => call('cli.configure', { botIds: [...registry.keys()] }),
    assetRemoval: {
      prepareBotAssetRemoval: botId => call('assets.prepareBotAssetRemoval', { botId }),
      cancelBotAssetRemoval: (botId, lease, state) => call('assets.cancelBotAssetRemoval', { botId, lease, state }),
    },
  })
  // A pre-v9 profile (jobTitleId null) renders with its mapped title until the migration writes it.
  const titleOf = async (profile, master) => {
    const id = profile.jobTitleId ?? legacyJobTitleId(profile)
    return id ? (master ?? await jobTitles.current()).titles.find(title => title.id === id) ?? null : null
  }
  // Every profile that leaves members carries the resolved title; an id the master no longer has reads as none.
  const titled = async (profile, master) => {
    const title = profile.jobTitleId === '' ? null : await titleOf(profile, master)
    return { ...profile, jobTitleId: title ? title.id : '', jobTitle: title ? { id: title.id, name: title.name } : null }
  }
  const holders = () => new Map([...bots.values()].map(bot => [bot.id, bot.jobTitleId ?? '']))
  let ownerSaving = Promise.resolve(), globalWriting = Promise.resolve()
  const saveOwner = operation => {
    const task = ownerSaving.then(operation)
    ownerSaving = task.catch(() => {})
    return task
  }
  function refreshGlobalInstructions(operation = writeGlobal) {
    const task = globalWriting.catch(() => {}).then(operation)
    globalWriting = task
    return task
  }
  // A new generation may carry a new common template; parent's ready probe (owner.read) is its first leased request.
  // Each owner.read queues its own attempt in its own context: a read-pinned attempt the parent refuses must not satisfy the leased probe.
  let generationRendered = false, renderReported = false
  const renderForGeneration = () => refreshGlobalInstructions(async () => {
    if (!generationRendered) {
      await writeGlobal()
      generationRendered = true
    }
    await migrateJobTitles()
  }).catch(async error => {
    const code = error?.code
    if (renderReported || code === 'MEMBERS_EFFECT_UNSUPPORTED') return
    renderReported = true
    try { await diagnostic({ code: 'MEMBERS_GLOBAL_INSTRUCTIONS_FAILED', module: 'members', diagnostic_log: /^[A-Z_0-9]{1,100}$/.test(code ?? '') ? code : 'UNKNOWN' }) } catch { /* Keep members available. */ }
  })
  // One-time job-title migration (job-titles.md): presets when the master is absent, every pre-v9 profile mapped and
  // regenerated, unknown ids cleared. A failed Bot is reported once per generation and retried at the next owner.read.
  let jobTitlesMigrated = false, migrationReported = false
  async function migrateJobTitles() {
    if (jobTitlesMigrated) return
    const failures = []
    try {
      await jobTitles.ensurePresets()
      await bots.migrateProfiles({ failures })
      await bots.refresh()
      const known = new Set((await jobTitles.current()).titles.map(title => title.id))
      for (const bot of [...bots.values()].filter(bot => bot.jobTitleId && !known.has(bot.jobTitleId))) {
        try { await bots.setJobTitle(bot.id, '') } catch (error) { failures.push({ botId: bot.id, code: error?.code }) }
      }
    } catch (error) { failures.push({ code: error?.code }) }
    if (!failures.length) { jobTitlesMigrated = true; return }
    if (migrationReported) return
    migrationReported = true
    const code = failures[0].code
    try { await diagnostic({ code: 'MEMBERS_JOB_TITLE_MIGRATION_FAILED', module: 'members', diagnostic_log: /^[A-Z_0-9]{1,100}$/.test(code ?? '') ? code : 'UNKNOWN' }) } catch { /* Keep members available. */ }
  }
  // Per-bot writes after an applied master change: never roll the master back, never report a failed Bot as done.
  // The caller's wait is bounded by budget.deadline (shared by one request): past it the unfinished bots are reported as continuing and keep running here.
  async function applyToBots({ assignments, regenerate }, budget = { deadline: Date.now() + applyBudgetMs }) {
    const failures = [], unfinished = new Set()
    const jobs = [
      ...[...assignments].map(([botId, jobTitleId]) => [botId, () => bots.setJobTitle(botId, jobTitleId)]),
      ...[...regenerate].map(botId => [botId, async () => { await bots.refresh(); const bot = bots.get(botId); if (bot) await bots.writeInstructions(bot) }]),
    ]
    for (const [botId] of jobs) unfinished.add(botId)
    let late = false
    const queue = [...jobs]
    const worker = async () => {
      for (let job = queue.shift(); job; job = queue.shift()) {
        const [botId, run] = job
        try { await run() } catch (error) {
          const code = normalizeMembersError(error)?.code ?? 'UNKNOWN'
          if (late) { try { await diagnostic({ code: 'MEMBERS_JOB_TITLE_APPLY_FAILED', module: 'members', diagnostic_log: /^[A-Z_0-9]{1,100}$/.test(code) ? code : 'UNKNOWN' }) } catch { /* Keep members available. */ } }
          else failures.push({ botId, code })
        }
        unfinished.delete(botId)
      }
    }
    const all = Promise.all(Array.from({ length: Math.min(JOB_TITLE_APPLY_CONCURRENCY, jobs.length) }, worker))
    let timer
    const expired = await Promise.race([all.then(() => false), new Promise(resolve => { timer = setTimeout(() => resolve(true), Math.max(0, budget.deadline - Date.now())) })])
    clearTimeout(timer)
    if (expired) { late = true; track(() => all) }
    return [...failures, ...[...unfinished].map(botId => ({ botId, code: 'JOB_TITLE_APPLY_CONTINUING' }))]
  }
  async function describeRequest(request, master) {
    await bots.refresh()
    const names = new Map([...bots.values()].map(bot => [bot.id, bot.name]))
    const requester = { id: request.requester, name: names.get(request.requester) ?? request.requester }
    const view = request.state === 'pending' ? describeJobTitleChanges(master.titles, request.changes, { holders: holders(), names }) : { diff: [], affectedBots: [] }
    const { schema, ...rest } = request
    return { ...rest, requester, ...view }
  }
  // gemini-web gets pure natural language: its own common template (Behemoth), never the CLI one; the fallback is only for a tree without that file.
  async function commonFor(harness) {
    if (harness !== 'gemini-web') return readFile(new URL('../../config/common-agents.md', import.meta.url), 'utf8')
    try { return await readFile(new URL('../../config/common-agents-gemini-web.md', import.meta.url), 'utf8') } catch (error) { if (error.code !== 'ENOENT') throw error; return GEMINI_WEB_COMMON_FALLBACK }
  }
  async function globalBody(harness) {
    const common = await commonFor(harness)
    return renderGlobalInstructions(await ownerProfile.restore(), await userRules.restore(), common)
  }
  async function writeGlobal() { await call('global.writeInstructions', { body: await globalBody() }) }
  const readWorkspaceRoot = terminalId => call('terminals.workspaceRoot', { terminalId })
  async function withWorkspace(profile, readRoot = readWorkspaceRoot) {
    if (!profile.terminalId) return profile
    const root = await readRoot(profile.terminalId)
    return { ...profile, projectRoot: root ? remoteProjectRoot(root, profile.id) : '' }
  }
  // The static layers of a launch (global + job-title + bot, cut before the memory) are what rulesRevision hashes.
  const MEMORY_HEADING = '\n# 前セッションの短期記憶\n'
  const rulesHash = staticText => createHash('sha256').update(staticText).digest('hex').slice(0, 16)
  async function composeMember(profile, shortTermMemory) {
    return call('project.composeInstructions', { botId: profile.id, body: renderBotInstructions(profile, shortTermMemory, await titleOf(profile)) })
  }
  const staticOf = async (member, harness) => `${await globalBody(harness)}\n\n${member.slice(0, member.lastIndexOf(MEMORY_HEADING))}`
  // AGENTS.local.md is the one material only the seat writer reads; its stat stands in for it. null = never cache.
  async function localStamp(botId) {
    const project = join(root, 'bots', botId)
    try {
      const bots = await lstat(join(root, 'bots'), { bigint: true }), dir = await lstat(project, { bigint: true })
      // A symlinked directory must reach the writer's refusal, so it is never cached.
      if (!bots.isDirectory() || !dir.isDirectory()) return null
      const owner = [dir.dev, dir.ino, dir.uid, dir.mode].join(':')
      let local
      try { local = await lstat(join(project, 'AGENTS.local.md'), { bigint: true }) } catch (error) { if (error.code === 'ENOENT') return `${owner}:none`; throw error }
      if (!local.isFile() || local.nlink !== 1n) return null
      return [owner, local.dev, local.ino, local.uid, local.mode, local.nlink, local.size, local.mtimeNs, local.ctimeNs].join(':')
    } catch { return null }
  }
  // Every delivery asks for this, so the seat process runs only when a material changed (F60).
  const rulesCache = new Map()
  const rulesRevision = async botId => {
    const profile = await currentBot(botId)
    const common = await globalBody(profile.harness)
    const body = renderBotInstructions(profile, '', await titleOf(profile))
    const stamp = await localStamp(botId)
    const key = stamp && createHash('sha256').update(JSON.stringify([profile.harness, common, body, stamp])).digest('hex')
    const cached = rulesCache.get(botId)
    if (key && cached?.key === key) return cached.revision
    const member = await call('project.composeInstructions', { botId, body })
    const revision = rulesHash(`${common}\n\n${member.slice(0, member.lastIndexOf(MEMORY_HEADING))}`)
    if (key && await localStamp(botId) === stamp) rulesCache.set(botId, { key, revision })
    return revision
  }
  // Remote seat C1/C6: compose home and project instructions.
  async function launchContext({ botId, shortTermMemory, forkCwd, writeStatic }) {
    const profile = await withWorkspace(await currentBot(botId))
    if (!profile.terminalId) {
      if (profile.harness !== 'gemini-web') throw Object.assign(new Error('BOT_REMOTE_BINDING_MISSING'), { code: 'BOT_REMOTE_BINDING_MISSING', status: 409 })
      // gw10c: a local gemini-web seat has no terminal, so no binding revision, remote note, docs copy or static write; the browser seat gets the layers as one text.
      const member = await composeMember(profile, shortTermMemory.trim())
      const staticText = await staticOf(member, profile.harness), rules = rulesHash(staticText)
      const dynamicText = member.slice(member.lastIndexOf(MEMORY_HEADING))
      return { text: `${staticText}\n\n${dynamicText}`, staticText, dynamicText, revision: rules, rulesRevision: rules }
    }
    if (!profile.projectRoot && forkCwd === undefined) throw new Error('TERMINAL_NOT_FOUND')
    const serverDocs = forkCwd !== undefined && forkCwd !== profile.projectRoot
    const member = await composeMember(profile, shortTermMemory.trim())
    // Static layers 1-4, then the remote note and the short-term memory (job-titles.md, remote seats).
    const at = member.lastIndexOf(MEMORY_HEADING)
    const staticText = await staticOf(member, profile.harness)
    const rules = rulesHash(staticText)
    const dynamicText = `${renderRemoteAccessNote(profile, { serverDocs })}${member.slice(at)}`
    const revision = remoteBindingRevision(profile)
    const staticMark = botIdLine(profile.id)
    if (!writeStatic) return { text: `${staticText}\n\n${dynamicText}`, staticText, dynamicText, revision, rulesRevision: rules, staticMark }
    // A fork whose cwd is not the seat's project keeps today's fallback (the port writes only the bot's own project file).
    if (serverDocs) throw Object.assign(new Error('TERMINALS_UNAVAILABLE'), { code: 'TERMINALS_UNAVAILABLE', status: 503 })
    // Codex over 64 KiB: the static layers go to the terminal project AGENTS.md; a failed write fails the launch, never a partial context.
    const receipt = await call('terminals.project.writeInstructions', { terminalId: profile.terminalId, botId, body: staticText })
    if (receipt.reason !== null) throw Object.assign(new Error(`TERMINALS_UNAVAILABLE: ${receipt.reason}`), { code: 'TERMINALS_UNAVAILABLE', status: 503, reason: receipt.reason })
    return { text: dynamicText, staticWritten: true, revision, rulesRevision: rules, staticMark }
  }
  async function currentBot(botId) {
    await bots.refreshOne(botId)
    const bot = bots.get(botId)
    if (!bot) throw Object.assign(new Error('BOT_NOT_FOUND'), { code: 'BOT_NOT_FOUND', status: 404 })
    return bot
  }
  const track = operation => {
    const task = Promise.resolve().then(operation)
    active.add(task)
    void task.then(() => active.delete(task), () => active.delete(task))
    return task
  }
  // profiles.md "Unchanged snapshot": the views of the last snapshot the parent acknowledged to its end; null while a send is unfinished or failed.
  let confirmed = null
  const helds = new Set()
  // held (profiles.read only): the revision the parent's projection holds, null when it holds none (that read needs a full snapshot). A root's own snapshot passes none.
  const snapshot = (context, held) => {
    if (held !== undefined) helds.add(held)
    // A snapshot not yet started refreshes after every caller that joins it, so they share it.
    if (queuedSnapshot) return queuedSnapshot
    const next = projecting.catch(() => {}).then(async () => {
      queuedSnapshot = null
      const asked = [...helds]
      helds.clear()
      await bots.refresh()
      const roots = new Map()
      const readRoot = terminalId => {
        if (!roots.has(terminalId)) roots.set(terminalId, readWorkspaceRoot(terminalId))
        return roots.get(terminalId)
      }
      const master = await jobTitles.current()
      const views = []
      for (const profile of await bots.listForClient()) {
        // The initial snapshot precedes the parent's Terminals Core and has no effect lease.
        const view = context.leaseId === null ? { ...profile, projectRoot: '' } : await withWorkspace(profile, readRoot)
        views.push(withoutImages(await titled(view, master)))
      }
      // The registry was just re-read: when no view differs and no asking read comes from a parent that holds nothing, nothing is sent.
      // An available parent projection is never behind `confirmed` (a failed accept makes it unavailable, a failed send clears `confirmed`),
      // so a read queued while the confirmed snapshot was still being sent names the revision before it and is answered all the same.
      if (confirmed && asked.every(value => value !== null) && isDeepStrictEqual(views, confirmed.views)) return confirmed.revision
      const current = ++revision
      confirmed = null
      const send = async record => { validateMembersProjection(record, context); await projection(record, context) }
      await send({ type: 'snapshot-start', revision: current })
      for (const bot of views) await send({ type: 'profile', revision: current, bot })
      await send({ type: 'snapshot-end', revision: current })
      confirmed = { revision: current, views }
      return current
    })
    projecting = queuedSnapshot = next
    return next
  }
  const assertContext = context => {
    validateMembersContext(context)
    if (!initialized || exiting || context.generation !== generation) throw failure('MEMBERS_UNAVAILABLE')
  }
  const validateRequest = (method, params, context) => {
    validateMembersRequest(method, params, context)
    assertContext(context)
    if (!accepting && !context.continuation) throw failure('MEMBERS_UNAVAILABLE')
  }
  const validateCallback = (method, params, context) => {
    validateMembersCallback(method, params, context)
    assertContext(context)
    // Parent channel validates that this is an existing live lease, including during drain.
  }
  async function execute(method, params) {
    switch (method) {
      case 'profiles.cli': await bots.refresh(); return { botIds: [...bots.keys()] }
      case 'profiles.read': return { revision: await snapshot(contexts.getStore(), params.held ?? null) }
      case 'profile.read': {
        await bots.refreshOne(params.botId)
        const bot = bots.get(params.botId) ?? (params.includeDeleting ? (await bots.listForClient()).find(bot => bot.id === params.botId) : undefined)
        if (!bot) throw Object.assign(new Error('BOT_NOT_FOUND'), { code: 'BOT_NOT_FOUND', status: 404 })
        const profile = await titled(await withWorkspace(bot))
        return { bot: params.summary ? withoutImageBodies(profile) : profile }
      }
      case 'profile.preview': await harnessGate(params.changes.harness); return { bot: await titled(await withWorkspace(await bots.previewUpdate(params.botId, params.changes))) }
      case 'profile.remove': rulesCache.delete(params.botId); return bots.remove(params.botId)
      case 'profile.update': { await harnessGate(params.changes.harness); const saved = {}; const bot = await bots.update(params.botId, params.changes, saved); return { bot: await titled(await withWorkspace(bot)), ...saved } }
      case 'profile.create': {
        await harnessGate(params.input.harness)
        const saved = {}
        const bot = await bots.create(params.input, params.id === undefined ? { saved } : { id: params.id, saved })
        return { bot: await titled(await withWorkspace(bot)), ...saved }
      }
      case 'profile.syncPendingDocs': await bots.drainPendingDocs(params.botId, () => accepting && !exiting); return { done: true }
      case 'profile.launchContext': return { launchContext: await launchContext(params) }
      case 'docs.list': await currentBot(params.botId); return { files: await call('project.docs.list', { botId: params.botId }) }
      case 'docs.read': await currentBot(params.botId); return call('project.docs.read', params)
      case 'docs.write': await currentBot(params.botId); return call('project.docs.write', params)
      case 'profile.rulesRevision': return { rulesRevision: await rulesRevision(params.botId) }
      case 'profile.startup': {
        await bots.prepareStartupContext(params.botId, params.shortTermMemory)
        try { return { prepared: true, rulesRevision: await rulesRevision(params.botId) } } catch { return { prepared: true } }
      }
      case 'profile.session': return { bot: await titled(await withWorkspace(await bots.updateSession(params.botId, params.session))) }
      case 'profile.fastMode': return { bot: await titled(await withWorkspace(await bots.updateFastMode(params.botId, params.fastMode))) }
      case 'jobTitles.read': {
        const master = await jobTitles.current()
        const pending = (await jobTitles.requests({ state: 'pending' })).map(({ id, requester, state, reason }) => ({ id, requester, state, reason }))
        return { version: master.version, titles: master.titles, pending }
      }
      // Filing validates and stores only; nothing is applied (job-titles.md, request_job_title_change).
      case 'jobTitles.request': {
        await bots.refresh()
        if (!bots.get(params.requester)) throw Object.assign(new Error('BOT_NOT_FOUND'), { code: 'BOT_NOT_FOUND', status: 404 })
        const request = await jobTitles.file({ ...params, holders: holders() })
        return { request: await describeRequest(request, await jobTitles.current()), version: (await jobTitles.current()).version }
      }
      case 'jobTitles.requests': {
        const master = await jobTitles.current()
        const requests = []
        for (const request of await jobTitles.requests(params.state ? { state: params.state } : {})) requests.push(await describeRequest(request, master))
        return { requests }
      }
      // Bulk and single decisions: in the order given, each applied or refused on its own.
      case 'jobTitles.decide': {
        const results = [], budget = { deadline: Date.now() + applyBudgetMs }
        for (const id of params.ids) {
          await bots.refresh()
          try {
            const decided = await jobTitles.decide(id, params.decision, { holders: holders() })
            const failures = decided.assignments ? await applyToBots(decided, budget) : []
            results.push({ id, state: decided.request.state, requester: decided.request.requester, failures })
          } catch (error) {
            const code = normalizeMembersError(error)?.code
            results.push({ id, state: error.request?.state ?? null, requester: error.request?.requester ?? null,
              error: { code: typeof code === 'string' && /^[A-Z][A-Z0-9_]{2,63}$/u.test(code) ? code : 'JOB_TITLE_DECISION_FAILED', status: Number.isInteger(error.status) ? error.status : 503 } })
          }
        }
        return { results }
      }
      case 'jobTitles.edit': {
        await bots.refresh()
        const applied = await jobTitles.apply(params.changes, { baseVersion: params.baseVersion, holders: holders() })
        const failures = await applyToBots(applied)
        return { version: applied.master.version, titles: applied.master.titles, failures }
      }
      case 'removals.read': return bots.readRemovalStates()
      case 'owner.read': await renderForGeneration(); return { owner: await ownerProfile.restore() }
      case 'owner.update': {
        const owner = await saveOwner(() => ownerProfile.update(params.changes))
        await refreshGlobalInstructions()
        return { owner }
      }
      case 'rules.read': return { text: await userRules.restore() }
      case 'rules.update': {
        const { text } = await saveOwner(() => userRules.change(params.text, { actor: { kind: 'owner' } }))
        await refreshGlobalInstructions()
        return { text }
      }
      // The parent profiles-mcp checks the Owner's request before this; before pins the rules the caller read (instructions.md).
      case 'rules.botUpdate': {
        const { text, before } = await saveOwner(() => userRules.change(params.text, { actor: { kind: 'bot', botId: params.botId }, instruction: params.instruction, expectedBefore: params.before }))
        await refreshGlobalInstructions()
        return { text, before }
      }
      case 'rules.history': return { changes: await userRules.history() }
      case 'schedules.claimAfterTurn': return bots.claimAfterTurn(params)
      case 'harnesses.list': return { harnesses: [...ALL_MEMBER_HARNESSES] }
      case 'schedules.listAll': return { owners: await bots.listAllSchedules() }
      case 'schedules.list': return { schedules: params.ownerKind === 'bot' ? await bots.listSchedules(params.ownerId)
        : await call('room.schedules.list', { roomId: params.ownerId }) }
      case 'schedules.set': return { schedule: params.ownerKind === 'bot' ? await bots.setSchedule(params.ownerId, params.input)
        : await call('room.schedules.set', { roomId: params.ownerId, input: params.input }) }
      case 'schedules.remove': {
        if (params.ownerKind === 'bot') await bots.removeSchedule(params.ownerId, params.scheduleId, { removedBy: params.removedBy })
        else await call('room.schedules.remove', { roomId: params.ownerId, scheduleId: params.scheduleId })
        return { removed: params.scheduleId }
      }
      case 'schedules.claimDue': case 'schedules.skipDue': {
        const { ownerKind, ownerId, ...input } = params
        if (ownerKind === 'room') return call(method === 'schedules.claimDue' ? 'room.schedules.claimDue' : 'room.schedules.skipDue', { roomId: ownerId, ...input })
        return method === 'schedules.claimDue' ? bots.claimDue({ botId: ownerId, ...input }) : bots.skipDue({ botId: ownerId, ...input })
      }
      default: throw failure('MEMBERS_INPUT_INVALID')
    }
  }
  const run = (callback, method, params, context) => {
    // Already accepted by the channel: a concurrent quiesce must not discard it.
    ;(callback ? validateMembersCallback : validateMembersRequest)(method, params, context)
    assertContext(context)
    return track(() => contexts.run(context, async () => {
      const changesProjection = !['profiles.cli', 'profiles.read', 'profile.read', 'profile.preview', 'removals.read', 'owner.read', 'rules.read', 'rules.history', 'harnesses.list', 'schedules.list', 'schedules.listAll', 'profile.launchContext', 'profile.syncPendingDocs', 'profile.rulesRevision', 'docs.list', 'docs.read', 'docs.write', 'jobTitles.read', 'jobTitles.request', 'jobTitles.requests'].includes(method)
      try {
        const result = await execute(method, params)
        validateMembersResult(method, result)
        if (changesProjection) await snapshot(context)
        return result
      } catch (error) {
        if (changesProjection) { try { await snapshot(context) } catch { /* Preserve the original partial failure. */ } }
        throw normalizeMembersError(error)
      }
    }))
  }
  const drain = async () => { do { await Promise.allSettled([...active]); await projecting.catch(() => {}) } while (active.size) }
  const control = async (method, params, context) => {
    validateMembersControl(method, params)
    if (method === 'initialize') {
      validateMembersContext(context, { initialize: true })
      if (initializationStarted || exiting || context.leaseId !== null || context.continuation || context.generation !== params.generation) throw failure('MEMBERS_CONTROL_INVALID')
      initializationStarted = true
      generation = params.generation
      return track(async () => {
        await bots.restore(); await ownerProfile.restore(); await userRules.restore()
        await snapshot(context)
        initialized = true
        return { stateCompatibility: MEMBERS_STATE_COMPATIBILITY }
      })
    }
    if (!initialized || exiting) throw failure('MEMBERS_CONTROL_INVALID')
    // A recovery can resume this same child after the parent dropped its projection: the next snapshot is a full one.
    if (method === 'resume') { epoch++; accepting = true; quiesced = false; confirmed = null; return { resumed: true } }
    if (method === 'quiesce') {
      accepting = false
      const current = ++epoch
      await drain()
      if (current === epoch && !accepting) {
        await bots.restore(); await ownerProfile.restore(); await userRules.restore()
      }
      quiesced = current === epoch && !accepting
      return { quiesced }
    }
    if (!quiesced) throw failure('MEMBERS_NOT_QUIESCED')
    exiting = true
    return { closed: true }
  }
  const disconnect = async () => { accepting = false; exiting = true; epoch++; await drain() }
  return { validateRequest, dispatch: (method, params, context) => run(false, method, params, context),
    validateCallback, dispatchCallback: (method, params, context) => run(true, method, params, context),
    control: async (...args) => { try { return await control(...args) } catch (error) { throw normalizeMembersError(error) } }, disconnect }
}
