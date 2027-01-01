import { createHash, randomUUID } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { constants } from 'node:fs'
import { copyFile, lstat, mkdir, readFile, readdir, rename, rm, writeFile, stat } from 'node:fs/promises'
import { isAbsolute, join, posix, relative, resolve, win32 } from 'node:path'

import { normalizeSchedule, scheduleDeadline, scheduleDocument, validateScheduleTurn } from './schedule-definition.mjs'
import { validateAvatar } from './avatar-value.mjs'
import { exists, writeAtomic } from './json-file.mjs'
import { antigravityModelId } from './antigravity-model-id.mjs'
export { normalizeSchedule, scheduleDocument } from './schedule-definition.mjs'
export { validateAvatar } from './avatar-value.mjs'
export { exists, writeAtomic } from './json-file.mjs'

import { loadBots } from './bots.mjs'
import { ProjectFiles } from './project-files.mjs'
import { LiveModelCatalog } from './model-catalog.mjs'
import { mutateSchedules, nextScheduleRevision, scheduleRevision } from './schedule-mutations.mjs'
import { legacyJobTitleId } from './members/job-titles.mjs'
import { renderBotInstructions } from './members/instructions.mjs'
import { JobTitles } from './members/job-titles.mjs'
import { ALL_MEMBER_HARNESSES } from './members/harnesses.mjs'
import { createProjectPort } from './members/project-port.mjs'
import { createRunner } from './diagrams/runner.mjs'
import deletionMachine from './members/member-deletion.machine.json' with { type: 'json' }
import scheduleMachine from './members/schedule.machine.json' with { type: 'json' }
import afterTurnMachine from './members/after-turn-schedule.machine.json' with { type: 'json' }
import docsDrainMachine from './members/pending-docs-drain.machine.json' with { type: 'json' }

// The saved value is what is on disk (a removal's files, a schedule's enabled); each step of it goes through the machine.
function step(machine, state, type) {
  const runner = createRunner(machine, { saved: { id: machine.id, version: machine.version, value: state, timers: [] } })
  runner.send({ type })
  return runner.value
}
const deletionStep = (state, type) => step(deletionMachine, state, type)
const scheduleStep = (state, type) => step(scheduleMachine, state, type)
// The saved value is the schedule's `state` field.
const afterTurnStep = (state, type) => step(afterTurnMachine, state, type)

const BOT_ID = /^[a-z0-9][a-z0-9-]{0,63}$/u

// restore reads one file per Bot; a bare ENOENT named no path, so the message carries it (code and status stay the system's).
async function readNamed(path) {
  try { return await readFile(path, 'utf8') } catch (error) { error.message = `${error.code ?? 'READ_FAILED'}: ${path}`; throw error }
}
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/\[\]-]{0,199}$/u
const COLORS = new Set(['rose', 'indigo', 'violet'])
const HARNESSES = new Set(ALL_MEMBER_HARNESSES)
const INTERACTION_MODES = new Set(['default', 'plan'])
const RUNTIME_MODES = new Set(['turbo', 'supervised'])
const PROFILE_FIELDS = new Set(['name', 'harness', 'model', 'reasoningEffort', 'fastMode', 'interactionMode', 'runtimeMode', 'configurationLocked', 'pinned', 'profileText', 'personality', 'speechStyle', 'assignment', 'position', 'role', 'avatar', 'avatarLarge', 'avatarSource', 'avatarLargeSource', 'avatarCrop', 'avatarLargeCrop', 'color', 'terminalId', 'projectRoot'])
const pendingDocsSources = Symbol('pendingDocsSources')
const TERMINAL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u

export class BotRegistry extends Map {
  #profileMutations = new Map()
  #refreshQueue = Promise.resolve()
  #profileCache = new Map()
  #previewBases = new WeakMap()
  #instructionWrites = new Map()
  #removalOperations = new Map()
  #docsDrains = new Map()

  constructor(options) {
    const { seedPath, botsRoot, now = () => new Date(), id = randomUUID, botId = () => `bot-${randomUUID().slice(0, 8)}`, onChange = async () => {}, models = new LiveModelCatalog(), migrateV8 = true } = options
    const stateRoot = Object.hasOwn(options, 'stateRoot') ? options.stateRoot : botsRoot
    super()
    this.seedPath = seedPath
    this.botsRoot = botsRoot
    // false in the Body: a bot.v8 file is left for the members release that owns the v9 migration (an installed v8 members child refuses v9).
    this.migrateV8 = migrateV8
    if (typeof stateRoot !== 'string' || !isAbsolute(stateRoot) || stateRoot.includes('\0'))
      throw Object.assign(new Error('BOT_STATE_ROOT_INVALID'), { code: 'BOT_STATE_ROOT_INVALID' })
    this.stateRoot = resolve(stateRoot)
    this.separateState = this.stateRoot !== resolve(botsRoot)
    const inside = relative(resolve(botsRoot), this.stateRoot)
    const enclosing = relative(this.stateRoot, resolve(botsRoot))
    if (this.separateState && (inside !== '..' && !inside.startsWith('../')
      || enclosing !== '..' && !enclosing.startsWith('../')))
      throw Object.assign(new Error('BOT_STATE_ROOT_INVALID'), { code: 'BOT_STATE_ROOT_INVALID' })
    this.now = now
    this.id = id
    this.botId = botId
    this.onChange = onChange
    // Called with (botId, schedule) after a connected schedule is durably gone; application-services sets it (like currentTurn).
    this.onScheduleRemoved = options.onScheduleRemoved ?? (async () => {})
    this.models = models
    // projectCall: runtime's contracted project port (callers outside members pass only this); otherwise an explicit projectFiles, else in-process files.
    this.projectFiles = options.projectFiles ?? (options.projectCall ? createProjectPort({ botsRoot, call: options.projectCall }) : new ProjectFiles())
    // The Owner master reader; no directory renders a profile without a resolved title as having none.
    this.jobTitles = options.jobTitleDirectory ? new JobTitles({ directory: options.jobTitleDirectory }) : null
    this.currentTurn = options.currentTurn ?? (() => ({ state: 'idle', turnId: null }))
    this.assetRemoval = options.assetRemoval ?? null
    // The parent forwards terminal workspace provisioning through the public Terminals port.
    this.terminals = options.terminals ?? { workspace: async () => null, workspaceRoot: async () => null }
    this.watchers = new Set()
    this.deletionIntents = new Set()
  }

  // 一覧と設定の変更を、同じprocessの購読者へ知らせる（アプリが一覧を読み直すための知らせに使う）。
  watch(onChange) {
    this.watchers.add(onChange)
    return () => this.watchers.delete(onChange)
  }

  changed(id = null, topic = 'bots') {
    for (const watcher of this.watchers) watcher({ all: topic !== 'schedules', topics: [topic], botIds: id ? [id] : [], roomIds: [] })
  }

  async initialize() {
    await this.projectFiles.ensureRoot(this.botsRoot)
    const initialized = join(this.stateRoot, '.initialized')
    if (this.separateState && !await exists(initialized)) {
      // Existing seat records must be migrated explicitly, never silently
      // reseeded from config or adopted while a split migration is incomplete.
      for (const entry of await readdir(this.botsRoot, { withFileTypes: true })) {
        const legacy = entry.name === '.initialized' || entry.isDirectory() && BOT_ID.test(entry.name)
          && await exists(join(this.botsRoot, entry.name, 'bot.json'))
        if (legacy) throw Object.assign(new Error('BOT_STATE_MIGRATION_REQUIRED'), { code: 'BOT_STATE_MIGRATION_REQUIRED' })
      }
    }
    await mkdir(this.stateRoot, { recursive: true, mode: 0o700 })
    if (!await exists(initialized)) {
      const seeds = await loadBots(this.seedPath)
      for (const seed of seeds.values()) {
        const project = this.projectPath(seed.id)
        await this.projectFiles.initialize(project)
        const profilePath = join(this.statePath(seed.id), 'bot.json')
        if (!await exists(profilePath)) await this.writeProfile(normalizeProfile({ ...seed, project }))
        const schedulePath = join(this.statePath(seed.id), 'schedule.json')
        if (!await exists(schedulePath)) await writeAtomic(schedulePath, scheduleDocument([]))
        const profile = await this.readProfile(seed.id)
        await this.writeInstructions(profile)
      }
      await writeFile(initialized, '', { mode: 0o600 })
    }
    if (this.separateState) await this.resumePendingRemovals()
    await this.migrateProfiles()
    await this.refresh()
    await Promise.all([...this.values()].map(profile => this.#writeInstructionsAtStart(profile)))
    return this.refresh()
  }

  // One Bot's missing project folder (an approved rm -rf) must not crash-loop the body: recreate it once, else warn and go on.
  async #writeInstructionsAtStart(profile) {
    try { await this.writeInstructions(profile) } catch {
      try { await this.projectFiles.initialize(profile.project); await this.writeInstructions(profile) } catch (error) {
        process.stderr.write(`BellTeam registry: instructions for ${profile.id} not written at start: ${error.message}\n`)
      }
    }
  }

  // Swap readiness validates current state without bootstrap effects or repair.
  async restore() {
    if (!await exists(join(this.stateRoot, '.initialized'))) throw registryError('BOT_STATE_UNINITIALIZED')
    const entries = await readdir(this.stateRoot, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isDirectory() || !BOT_ID.test(entry.name)) continue
      const value = JSON.parse(await readNamed(join(this.statePath(entry.name), 'bot.json')))
      if (!['bellteam.bot.v8', 'bellteam.bot.v9'].includes(value?.schema) || value.id !== entry.name || Object.hasOwn(value, 'title'))
        throw registryError('BOT_PROFILE_INVALID')
      normalizeProfile({ ...value, project: this.projectPath(entry.name) })
      const document = JSON.parse(await readNamed(join(this.statePath(entry.name), 'schedule.json')))
      if (document?.schema !== 'bellteam.schedule.v1' || !Array.isArray(document.schedules))
        throw registryError('SCHEDULE_FILE_INVALID')
      for (const schedule of document.schedules) {
        scheduleRevision(schedule)
        normalizeSchedule(schedule, this.now(), { strictUntil: false })
      }
    }
    await this.refresh()
    await this.readRemovalStates()
    await this.listForClient()
    return this
  }

  refresh() {
    const result = this.#refreshQueue.then(() => this.#readProfiles())
    this.#refreshQueue = result.catch(() => {})
    return result
  }

  // One Bot's refresh: the same cache and membership rule as refresh(), without touching the others (F53).
  refreshOne(id) {
    const result = this.#refreshQueue.then(async () => {
      const profile = BOT_ID.test(id) ? await this.#readCurrent(id) : null
      if (!profile) this.#profileCache.delete(id)
      if (profile && !this.deletionIntents.has(id)) this.set(id, Object.freeze(profile))
      else this.delete(id)
      return this
    })
    this.#refreshQueue = result.catch(() => {})
    return result
  }

  async #profileKey(id) {
    try {
      const value = await stat(join(this.stateRoot, id, 'bot.json'), { bigint: true })
      return [value.dev, value.ino, value.size, value.mtimeNs, value.ctimeNs].join(':')
    } catch (error) { if (error.code === 'ENOENT') return null; throw error }
  }

  // Large avatars stay in one parsed profile; only file metadata is compared.
  async #readCurrent(id, observed) {
    const key = observed ?? await this.#profileKey(id)
    if (!key) return null
    const cached = this.#profileCache.get(id)
    if (cached?.key === key) return cached.profile
    const profile = await this.readProfile(id)
    if (await this.#profileKey(id) === key) this.#profileCache.set(id, { key, profile })
    else this.#profileCache.delete(id)
    return profile
  }

  async #readProfiles() {
    const profiles = []
    const entries = (await readdir(this.stateRoot, { withFileTypes: true })).filter(entry => entry.isDirectory() && BOT_ID.test(entry.name))
    const observed = await Promise.all(entries.map(async entry => ({ id: entry.name, key: await this.#profileKey(entry.name) })))
    for (const item of observed.filter(item => item.key)) profiles.push(await this.#readCurrent(item.id, item.key))
    const present = new Set(profiles.map(profile => profile.id))
    for (const id of this.#profileCache.keys()) if (!present.has(id)) this.#profileCache.delete(id)
    profiles.sort((a, b) => a.id.localeCompare(b.id))
    this.clear()
    for (const profile of profiles) {
      if (!this.deletionIntents.has(profile.id)) this.set(profile.id, Object.freeze(profile))
    }
    return this
  }

  projectPath(id) {
    validateId(id)
    return join(this.botsRoot, id)
  }

  statePath(id) {
    validateId(id)
    return join(this.stateRoot, id)
  }

  async create(input, { id = this.botId(), saved = {} } = {}) {
    await this.refresh()
    validateId(id)
    if (this.has(id)) throw new Error(`BOT_DUPLICATE: ${id}`)
    const project = this.projectPath(id)
    const profile = normalizeProfile({
      id,
      name: input.name,
      harness: input.harness ?? 'grok',
      model: input.model ?? '',
      reasoningEffort: input.reasoningEffort ?? '',
      fastMode: input.fastMode ?? false,
      interactionMode: input.interactionMode ?? 'default',
      runtimeMode: input.runtimeMode ?? 'turbo',
      color: input.color ?? 'violet',
      profileText: input.profileText ?? '',
      personality: input.personality ?? '',
      speechStyle: input.speechStyle ?? '',
      assignment: input.assignment ?? input.position ?? '',
      // A new Bot starts as 一般; job titles are never taken from the input (job-titles.md).
      jobTitleId: 'general',
      role: input.role ?? '',
      avatar: input.avatar ?? '',
      avatarLarge: input.avatarLarge ?? '',
      avatarSource: input.avatarSource ?? '',
      avatarLargeSource: input.avatarLargeSource ?? '',
      avatarCrop: input.avatarCrop ?? null,
      avatarLargeCrop: input.avatarLargeCrop ?? null,
      terminalId: input.terminalId ?? '',
      session: id,
      project,
    })
    if (profile.harness === 'gemini-web' && input.runtimeMode === 'supervised') throw Object.assign(registryError('BOT_RUNTIME_MODE_INVALID'), { status: 400 })
    await this.validateEffort(profile)
    await this.validateFastMode(profile)
    if (this.separateState && (await pathExists(join(this.stateRoot, '.deleting', id))
      || await pathExists(join(this.stateRoot, '.deleting', `${id}.json`))))
      throw registryError('BOT_DELETE_PENDING')
    // Only a validated save can provision a terminal workspace.
    if (profile.terminalId) await this.#prepareWorkspace(profile, saved)
    if (this.separateState) {
      // Claim a fresh project atomically; never adopt an orphan, file or symlink.
      await this.projectFiles.claim(project)
    }
    await this.projectFiles.initialize(project)
    await this.writeProfile(profile)
    await writeAtomic(join(this.statePath(id), 'schedule.json'), scheduleDocument([]))
    await this.writeInstructions(profile)
    await this.refresh()
    await this.onChange(this)
    this.changed(id)
    return this.get(id)
  }

  async update(id, changes, saved = {}) {
    const candidate = await this.previewUpdate(id, changes)
    const before = this.#previewBases.get(candidate)
    if (candidate.terminalId && candidate.terminalId !== before.terminalId) await this.#prepareWorkspace(candidate, saved)
    await this.#mutateProfile(id, async () => {
      await this.refresh()
      const current = this.get(id), base = this.#previewBases.get(candidate)
      if (!current) throw new Error(`BOT_NOT_FOUND: ${id}`)
      // The job title has its own writer (setJobTitle); a profile save never carries or reverts it.
      if (Object.keys(base).some(key => !['session', 'jobTitleId'].includes(key) && JSON.stringify(base[key]) !== JSON.stringify(current[key])))
        throw Object.assign(registryError('BOT_UPDATE_CONFLICT'), { status: 409 })
      const profile = normalizeProfile({ ...candidate, session: current.session, jobTitleId: current.jobTitleId,
        [pendingDocsSources]: current[pendingDocsSources] })
      const rebound = current.terminalId !== profile.terminalId
      if (rebound) {
        const sources = new Set([current.terminalId, ...(current[pendingDocsSources] ?? [])])
        sources.delete(profile.terminalId)
        profile[pendingDocsSources] = [...sources]
        this.#docsDrains.get(id)?.runner.send({ type: 'REBOUND' })
      }
      await this.writeProfile(profile)
      await this.refresh()
    })
    const previous = this.#instructionWrites.get(id) ?? Promise.resolve()
    const writing = previous.catch(() => {}).then(async () => {
      await this.refresh()
      const current = this.get(id)
      if (!current) throw new Error(`BOT_NOT_FOUND: ${id}`)
      await this.writeInstructions(current)
    })
    this.#instructionWrites.set(id, writing)
    try { await writing } finally { if (this.#instructionWrites.get(id) === writing) this.#instructionWrites.delete(id) }
    await this.refresh()
    this.changed(id)
    const updated = this.get(id)
    if (!updated) throw Object.assign(registryError('BOT_UPDATE_RETIRED'), { status: 409, outcome: 'unknown' })
    return updated
  }

  async updateFastMode(id, fastMode) {
    if (typeof fastMode !== 'boolean') throw registryError('BOT_FAST_MODE_INVALID')
    return this.#mutateProfile(id, async () => {
      await this.refresh()
      const current = this.get(id)
      if (!current) throw new Error(`BOT_NOT_FOUND: ${id}`)
      await this.writeProfile(normalizeProfile({ ...current, fastMode }))
      await this.refresh()
      return this.get(id)
    })
  }

  async updateSession(id, session) {
    return this.#mutateProfile(id, async () => {
      await this.refresh()
      const current = this.get(id)
      if (!current) throw new Error(`BOT_NOT_FOUND: ${id}`)
      const profile = normalizeProfile({ ...current, session })
      await this.writeProfile(profile)
      await this.refresh()
      return this.get(id)
    })
  }

  async #mutateProfile(id, change) {
    const previous = this.#profileMutations.get(id)
    let release
    const current = new Promise(resolve => { release = resolve })
    this.#profileMutations.set(id, current)
    await previous
    try {
      return await change()
    } finally {
      release()
      if (this.#profileMutations.get(id) === current) this.#profileMutations.delete(id)
    }
  }

  async previewUpdate(id, changes) {
    await this.refresh()
    const current = this.get(id)
    if (!current) throw new Error(`BOT_NOT_FOUND: ${id}`)
    if (!changes || typeof changes !== 'object' || Array.isArray(changes)) throw new Error('BOT_UPDATE_INVALID')
    for (const key of Object.keys(changes)) {
      if (!PROFILE_FIELDS.has(key) && key !== 'createFolder') throw new Error(`BOT_UPDATE_FIELD_INVALID: ${key}`)
    }
    const { createFolder, projectRoot, pinned, position, ...images } = changes
    // An old parent still sends the free text as position; assignment wins when both are present.
    if (position !== undefined && images.assignment === undefined) images.assignment = position
    // a480: the pin is an Owner switch; its order is the time it was pinned. Pinning a pinned Bot keeps its place.
    if (pinned !== undefined) {
      if (typeof pinned !== 'boolean') throw registryError('BOT_PINNED_INVALID')
      images.pinnedAt = pinned ? current.pinnedAt ?? this.now().toISOString() : null
    }
    for (const field of ['avatar', 'avatarLarge']) {
      const source = `${field}Source`, crop = `${field}Crop`
      if (Object.hasOwn(changes, source) || Object.hasOwn(changes, crop)) {
        if (![field, source, crop].every(key => Object.hasOwn(changes, key))) throw new Error('BOT_AVATAR_CROP_INVALID')
      } else if (Object.hasOwn(changes, field) && changes[field] !== current[field]) {
        images[source] = ''; images[crop] = null
      }
    }
    // gemini-web is turbo-only: an explicit supervised is refused; switching in from another CLI without a runtimeMode lands on turbo. Stored seats are never re-judged on load.
    if ((images.harness ?? current.harness) === 'gemini-web') {
      if (images.runtimeMode === 'supervised') throw Object.assign(registryError('BOT_RUNTIME_MODE_INVALID'), { status: 400 })
      if (images.harness && current.harness !== 'gemini-web' && images.runtimeMode === undefined) images.runtimeMode = 'turbo'
    }
    let profile = normalizeProfile({ ...current, ...images,
      projectRoot: images.terminalId !== undefined && images.terminalId !== current.terminalId ? '' : current.projectRoot })
    if (profile.harness === 'grok' && profile.interactionMode === 'plan') {
      if (Object.hasOwn(changes, 'interactionMode')) throw Object.assign(registryError('BOT_INTERACTION_MODE_UNSUPPORTED'), { status: 400 })
      profile = { ...profile, interactionMode: 'default' }
    }
    if (['harness', 'model', 'reasoningEffort'].some(field => profile[field] !== current[field]))
      await this.validateEffort(profile)
    if (profile.fastMode && ['harness', 'model', 'fastMode'].some(field => profile[field] !== current[field])) {
      const problem = await this.fastModeProblem(profile)
      // 有効を指定した保存は断る。CLIやモデルだけを替えた先が切り替えられない時は、Claude Codeの動きと同じく無効へ戻す。
      if (problem && Object.hasOwn(changes, 'fastMode')) throw fastModeError(problem)
      if (problem) profile = { ...profile, fastMode: false }
    }
    const candidate = Object.freeze(profile)
    this.#previewBases.set(candidate, current)
    return candidate
  }

  async #prepareWorkspace(profile, saved) {
    const result = await this.terminals.workspace({ terminalId: profile.terminalId, botId: profile.id })
    if (!result) return
    const { reason, action, observedAt } = result
    if (reason === 'TERMINAL_NOT_FOUND' || reason === 'INVALID_TERMINAL' || reason?.startsWith('FOLDER_'))
      throw registryError(reason)
    saved.folderCheck = { checked: reason === null && result.botDir?.ready === true, reason, observedAt, ...(action ? { action } : {}) }
  }

  // remote-seat.md "Pending-docs drain": one job per Bot; the profile lock is never held during the copy.
  drainPendingDocs(id, proceed = () => true) {
    let job = this.#docsDrains.get(id)
    if (!job) {
      job = { runner: createRunner(docsDrainMachine) }
      this.#docsDrains.set(id, job)
      job.done = this.#drainPendingDocs(id, proceed, job.runner).finally(() => {
        job.runner.send({ type: 'ENDED' })
        job.runner.stop()
        this.#docsDrains.delete(id)
      })
    }
    return job.done
  }

  async #drainPendingDocs(id, proceed, runner) {
    let again = true
    while (again && proceed() && this.get(id)?.[pendingDocsSources]?.length && this.terminals.syncDocs) {
      again = false
      let profile
      await this.#mutateProfile(id, async () => {
        await this.refresh()
        profile = this.get(id)
        runner.send({ type: 'SNAPSHOT' })
      })
      const sources = profile?.[pendingDocsSources]
      if (!sources?.length || profile.terminalId === 'container') return
      const to = profile.terminalId || 'container', copied = new Set()
      for (const terminalId of sources) {
        if (!proceed()) break
        // The provider reserves this endpoint for the local container.
        if (terminalId === 'container') continue
        const from = terminalId || 'container'
        try {
          const receipt = await this.terminals.syncDocs({ botId: id, from, to })
          if (receipt?.botId === id && receipt.from === from && receipt.to === to && receipt.reason === null) copied.add(terminalId)
        } catch { /* Keep the source queued if the provider is unavailable or the transfer was interrupted. */ }
      }
      await this.#mutateProfile(id, async () => {
        await this.refresh()
        const latest = this.get(id)
        if (!latest) return
        // A rebind during the copy: the files may have gone to a former target, or a source was written again.
        if (runner.value === 'rebound') { again = true; return }
        if (!copied.size) return
        await this.writeProfile({ ...latest, [pendingDocsSources]: (latest[pendingDocsSources] ?? []).filter(source => !copied.has(source)) })
        await this.refresh()
      })
    }
  }

  async validateEffort(profile) {
    if (!profile.reasoningEffort) return
    const catalog = await this.models.forHarness(profile.harness)
    if (!catalog.efforts.includes(profile.reasoningEffort)) throw new Error('BOT_REASONING_EFFORT_INVALID')
  }

  // ファストモードの切り替え方はAitermが所有する。BellTeamは、Aitermの一覧がそのモデルで切り替えられると返す時だけ有効を保存する。
  // 一覧に無いモデル（別名など）は、適用する時のAitermの判定に任せる。
  async validateFastMode(profile) {
    const problem = profile.fastMode ? await this.fastModeProblem(profile) : null
    if (problem) throw fastModeError(problem)
  }

  async fastModeProblem(profile) {
    const catalog = await this.models.forHarness(profile.harness)
    const models = catalog.models ?? []
    if (!models.some(model => typeof model.fast === 'boolean')) return { code: 'BOT_FAST_MODE_UNAVAILABLE' }
    // アカウントの都合（Claudeの別払いが無効など）で使えない時は、Aitermが返した理由を添えて断る。
    if (catalog.fastUnavailable) return { code: 'BOT_FAST_MODE_ACCOUNT_UNAVAILABLE', detail: catalog.fastUnavailable.message }
    const model = models.find(candidate => candidate.id === (profile.model || catalog.defaultModel))
    return model && model.fast !== true ? { code: 'BOT_FAST_MODE_UNSUPPORTED' } : null
  }

  async remove(id) {
    validateId(id)
    const previous = this.#removalOperations.get(id) ?? Promise.resolve()
    const removing = previous.catch(() => {}).then(async () => {
      let lease
      if (this.assetRemoval) {
        await this.refresh()
        if (!this.has(id) && !await this.hasPendingRemoval(id)) throw new Error(`BOT_NOT_FOUND: ${id}`)
        lease = await this.assetRemoval.prepareBotAssetRemoval(id)
      }
      try { return await this.#remove(id) }
      catch (error) {
        if (lease && error.outcome !== 'unknown') {
          // Same deletion operation queue excludes another intent while the state lock stays available to callbacks.
          const state = await this.#mutateProfile(id, async () => {
            await this.refresh()
            return {
              active: this.has(id) && await pathExists(this.statePath(id)),
              hasIntent: this.deletionIntents.has(id) || await this.hasPendingRemoval(id),
              retired: this.separateState && await pathExists(join(this.stateRoot, '.deleting', id)),
            }
          }).catch(() => null)
          if (state?.active && !state.hasIntent && !state.retired) {
            try { await this.assetRemoval.cancelBotAssetRemoval(id, lease, state) }
            catch { /* Unknown cancellation never authorizes another attempt. */ }
          }
        }
        throw error
      }
    })
    this.#removalOperations.set(id, removing)
    try { return await removing } finally { if (this.#removalOperations.get(id) === removing) this.#removalOperations.delete(id) }
  }

  async hasPendingRemoval(id) {
    validateId(id)
    return this.separateState && (await pathExists(join(this.stateRoot, '.deleting', id))
      || await pathExists(join(this.stateRoot, '.deleting', `${id}.json`)))
  }

  // Fresh read for conversation's startup asset gate; never resumes cleanup.
  async readRemovalStates() {
    if (!this.separateState) return { removals: [] }
    const root = join(this.stateRoot, '.deleting')
    const ids = new Set(this.deletionIntents)
    if (await pathExists(root)) {
      for (const entry of await readdir(root, { withFileTypes: true })) {
        if (entry.isDirectory() && BOT_ID.test(entry.name)) ids.add(entry.name)
        if (entry.isFile() && entry.name.endsWith('.json') && BOT_ID.test(entry.name.slice(0, -5))) {
          const id = entry.name.slice(0, -5)
          const value = JSON.parse(await readFile(join(root, entry.name), 'utf8'))
          if (value?.schema !== 'bellteam.bot-deletion.v1' || value.profile?.id !== id)
            throw registryError('BOT_DELETE_RECORD_INVALID')
          normalizeProfile(value.profile)
          ids.add(id)
        }
      }
    }
    const removals = []
    for (const botId of [...ids].sort()) {
      const active = await pathExists(this.statePath(botId))
      const retired = await pathExists(join(root, botId))
      if (active && retired) throw registryError('BOT_DELETE_CONFLICT')
      const hasIntent = this.deletionIntents.has(botId) || retired || await pathExists(join(root, `${botId}.json`))
      if (hasIntent) removals.push({ botId, active, hasIntent: true, retired })
    }
    return { removals }
  }

  async #remove(id) {
    let bot, connected = []
    await this.#mutateProfile(id, async () => {
      await this.refresh()
      bot = this.get(id)
      // The schedules die with the Bot: read the connected ones before the state moves.
      if (bot) connected = (await this.listSchedules(id)).filter(item => item.connect)
      if (!this.separateState) {
        if (!bot) throw new Error(`BOT_NOT_FOUND: ${id}`)
        this.deletionIntents.add(id)
        this.delete(id)
      } else {
        const pending = join(this.stateRoot, '.deleting', id)
        const record = join(this.stateRoot, '.deleting', `${id}.json`)
        const resuming = !bot && (await pathExists(pending) || await pathExists(record))
        if (bot && await pathExists(pending)) throw registryError('BOT_DELETE_CONFLICT')
        if (resuming) deletionStep('pending', 'RESUME')
        else {
          if (!bot) throw new Error(`BOT_NOT_FOUND: ${id}`)
          let state = await pathExists(record) ? 'recorded' : 'active'
          await mkdir(join(this.stateRoot, '.deleting'), { recursive: true, mode: 0o700 })
          // Keep a separate listing receipt until both roots are fully removed.
          // Its presence alone never permits deleting an active project on recovery.
          await writeAtomic(record, { schema: 'bellteam.bot-deletion.v1', profile: bot })
          state = deletionStep(state, 'RECORD')
          // Mark synchronously before the first retirement filesystem await.
          this.deletionIntents.add(id)
          this.delete(id)
          try {
            await rename(this.statePath(id), pending)
            deletionStep(state, 'RETIRE')
          } catch (error) {
            deletionStep(state, 'RETIRE_FAILED')
            this.deletionIntents.delete(id)
            this.set(id, bot)
            throw error
          }
        }
        this.deletionIntents.add(id)
        this.delete(id)
        await this.refresh()
        this.changed()
      }
    })
    for (const schedule of connected) await this.#scheduleRemoved(id, schedule)
    // Accepted instruction effects finish before physical project cleanup, without holding the state lock.
    await this.#instructionWrites.get(id)?.catch(() => {})
    let cleanupError
    if (this.separateState) {
      try { await this.finishRemoval(id) } catch (error) { cleanupError = error }
    } else {
      try { await this.projectFiles.remove(bot.project) }
      finally { this.deletionIntents.delete(id) }
    }
    await this.refresh()
    let configurationSync
    try { await this.onChange(this) } catch (error) {
      configurationSync = { state: 'failed', name: error.name, message: error.message,
        ...(error.code ? { code: error.code } : {}), ...(error.status ? { status: error.status } : {}) }
    }
    this.changed(id)
    if (cleanupError) throw Object.assign(cleanupError, configurationSync ? { configurationSync } : {})
    return { id, ...(configurationSync ? { configurationSync } : {}) }
  }

  isDeleting(id) {
    return this.deletionIntents.has(id)
  }

  clientListingState(id) {
    validateId(id)
    if (this.isDeleting(id)) return 'pending'
    if (this.has(id)) return 'active'
    if (this.separateState) {
      try {
        if (lstatSync(join(this.stateRoot, '.deleting', `${id}.json`)).isFile()) return 'pending'
        throw registryError('BOT_DELETE_RECORD_INVALID')
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
      }
    }
    return 'absent'
  }

  async finishRemoval(id) {
    try {
      await this.projectFiles.remove(this.projectPath(id))
      await rm(join(this.stateRoot, '.deleting', id), { recursive: true, force: true })
      await rm(join(this.stateRoot, '.deleting', `${id}.json`), { force: true })
      deletionStep('pending', 'CLEANED')
      this.deletionIntents.delete(id)
    } catch {
      // Retry remove(id), or initialize a new registry to resume the same intent.
      // No profile needs to survive a partially removed pending directory.
      throw registryError('BOT_DELETE_PENDING')
    }
  }

  async resumePendingRemovals() {
    const pendingRoot = join(this.stateRoot, '.deleting')
    if (!await pathExists(pendingRoot)) return
    const ids = new Set()
    for (const entry of await readdir(pendingRoot, { withFileTypes: true })) {
      if (entry.isDirectory() && BOT_ID.test(entry.name)) ids.add(entry.name)
      if (entry.isFile() && entry.name.endsWith('.json') && BOT_ID.test(entry.name.slice(0, -5)))
        ids.add(entry.name.slice(0, -5))
    }
    for (const id of ids) {
      if (await pathExists(this.statePath(id))) {
        if (await pathExists(join(pendingRoot, id))) throw registryError('BOT_DELETE_CONFLICT')
        // A prepared receipt whose retirement rename never committed.
        if (deletionStep('recorded', 'ABANDON') === 'active') await rm(join(pendingRoot, `${id}.json`), { force: true })
        continue
      }
      deletionStep('pending', 'RESUME')
      // One member's cleanup never stops the start: it stays pending and a DELETE resumes it.
      try { await this.finishRemoval(id) } catch (error) {
        if (error.code !== 'BOT_DELETE_PENDING') throw error
        this.deletionIntents.add(id)
        process.stderr.write(`BellTeam registry: removal of ${id} is still pending after start\n`)
      }
    }
  }

  // Active execution uses the Map only. Client listings additionally retain a
  // pending deletion receipt until BOTH project and state cleanup have succeeded.
  async listForClient() {
    const listed = new Map(this)
    const result = () => [...listed.values()].flatMap(bot => {
      const state = this.clientListingState(bot.id)
      return state === 'absent' ? [] : [{ ...bot, ...(state === 'pending' ? { deleting: true } : {}) }]
    })
    if (!this.separateState) return result()
    const pendingRoot = join(this.stateRoot, '.deleting')
    if (!await pathExists(pendingRoot)) return result()
    for (const entry of await readdir(pendingRoot, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue
      const id = entry.name.slice(0, -5)
      if (!BOT_ID.test(id) || listed.has(id)) continue
      let record
      try { record = JSON.parse(await readFile(join(pendingRoot, entry.name), 'utf8')) } catch (error) {
        if (error.code === 'ENOENT') continue // Cleanup committed during this read.
        throw error
      }
      if (record?.schema !== 'bellteam.bot-deletion.v1' || record.profile?.id !== id)
        throw registryError('BOT_DELETE_RECORD_INVALID')
      listed.set(id, { ...normalizeProfile(record.profile), project: this.projectPath(id), deleting: true })
    }
    return result().sort((a, b) => a.id.localeCompare(b.id))
  }

  async listSchedules(id) {
    if (!this.has(id)) throw new Error(`BOT_NOT_FOUND: ${id}`)
    const document = await this.readScheduleDocument(id)
    return document.schedules
  }

  // Every Bot's schedules in one read. A Bot whose file cannot be read is left out: the caller's per-Bot listSchedules reports its error.
  async listAllSchedules() {
    const read = async id => { try { return { id, schedules: (await this.readScheduleDocument(id)).schedules } } catch { return null } }
    return (await Promise.all([...this.keys()].map(read))).filter(Boolean)
  }

  async setSchedule(id, input) {
    await this.refresh()
    if (!this.has(id)) throw new Error(`BOT_NOT_FOUND: ${id}`)
    const afterTurn = input.kind === 'after_turn' ? await this.currentTurn(id) : undefined
    return this.#mutateProfile(id, () => mutateSchedules(this, id, schedules => {
      const existing = input.id ? schedules.find(item => item.id === input.id) : null
      if (input.id && !existing) throw new Error(`SCHEDULE_NOT_FOUND: ${input.id}`)
      if (existing?.kind === 'after_turn' && input.kind !== 'after_turn') throw registryError('SCHEDULE_AFTER_TURN_REPLACE_REQUIRED')
      const hasCommand = Boolean(input.command || input.template)
      // A connection is changed by removing the schedule: a changed or dropped connect would leave the old 接続 open (a164).
      if (existing?.connect && (!hasCommand || (Object.hasOwn(input, 'connect') && JSON.stringify(input.connect) !== JSON.stringify(existing.connect))))
        throw registryError('SCHEDULE_CONNECT_CHANGE_REFUSED')
      const notify = !Object.hasOwn(input, 'notify') && hasCommand && existing?.notify ? existing.notify : input.notify
      const connect = !Object.hasOwn(input, 'connect') && existing?.connect ? existing.connect : input.connect
      const template = !Object.hasOwn(input, 'template') && existing?.template && input.command?.trim() === existing.command ? existing.template : input.template
      const keepUntil = !Object.hasOwn(input, 'until') && existing?.until && hasCommand
        && !['once', 'after_turn'].includes(input.kind) && !template && (notify === 'result' || Boolean(connect))
      const unchangedLegacyTemplateUntil = Boolean(existing?.template && template && template.until === existing.template.until)
      const unchangedLegacyUntil = Boolean(existing?.until && (keepUntil || (Object.hasOwn(input, 'until') && input.until === existing.until)))
      // An after_turn schedule's next state; a new one, and a clock one replaced by it, enter at the initial state.
      const turn = input.kind === 'after_turn'
        ? afterTurnStep(existing?.kind === 'after_turn' ? existing.state : afterTurnMachine.initial, input.enabled === false ? 'EDIT_OFF' : 'EDIT_ON')
        : null
      // A clock schedule's next state; a new one and an after_turn one are not of this machine.
      const next = existing && existing.kind !== 'after_turn'
        ? scheduleStep(existing.enabled ? 'enabled' : 'disabled',
          input.kind === 'after_turn' ? 'SAVED_AFTER_TURN' : input.enabled === false ? 'SAVED_OFF' : 'SAVED_ON')
        : null
      const schedule = normalizeSchedule({
        ...input,
        ...(next === 'enabled' || next === 'disabled' ? { enabled: next === 'enabled' } : {}),
        // Released editors drop unknown fields; an update without notify/connect/template/until keeps the stored values while valid.
        ...(notify !== undefined ? { notify } : {}),
        ...(connect !== undefined ? { connect } : {}),
        ...(template !== undefined ? { template } : {}),
        ...(keepUntil ? { until: existing.until } : {}),
        id: input.id ?? this.id(),
        lastRunAt: null,
        revision: nextScheduleRevision(existing),
        ...(turn ? { afterTurn, enabled: turn === 'waiting-for-turn-end' } : {}),
      }, this.now(), { enforceTemplateCommand: true, strictUntil: !unchangedLegacyUntil, strictTemplateUntil: !unchangedLegacyTemplateUntil })
      // An open 接続 stops task nudges and a result watch wakes nobody on 75, so a repeating wait needs a deadline to end by itself.
      const waits = item => item?.connect ? 'connect' : item?.notify === 'result' ? 'result' : null
      if (waits(schedule) && schedule.kind !== 'once' && !scheduleDeadline(schedule)) {
        const legacy = waits(existing) === waits(schedule) && !scheduleDeadline(existing)
          && existing.kind === schedule.kind && existing.command === schedule.command
        if (!legacy) throw registryError('SCHEDULE_UNTIL_REQUIRED')
      }
      return { schedules: existing ? schedules.map(item => item.id === schedule.id ? schedule : item) : [...schedules, schedule], value: schedule }
    }))
  }

  // removedBy: the calling Bot id, 'owner' or 'system'; absent means unknown (never treated as self).
  async removeSchedule(id, scheduleId, { removedBy } = {}) {
    let removed
    const value = await this.#mutateProfile(id, () => mutateSchedules(this, id, schedules => {
      removed = schedules.find(item => item.id === scheduleId)
      if (!removed) throw new Error(`SCHEDULE_NOT_FOUND: ${scheduleId}`)
      if (removed.kind === 'after_turn') afterTurnStep(removed.state, 'REMOVE')
      else scheduleStep(removed.enabled ? 'enabled' : 'disabled', 'REMOVE')
      return { schedules: schedules.filter(item => item.id !== scheduleId), value: true }
    }))
    if (removed.connect) await this.#scheduleRemoved(id, removed, removedBy)
    return value
  }

  async #scheduleRemoved(id, schedule, removedBy) {
    try { await this.onScheduleRemoved(id, schedule, removedBy) } catch (error) {
      process.stderr.write(`BellTeam registry error: ${error.stack ?? error.message}\n`)
    }
  }

  async claimAfterTurn({ botId, scheduleId, expectedRevision, expectedAfterTurn, observedTurn, ranAt }) {
    validateId(botId)
    validateScheduleTurn(expectedAfterTurn)
    validateScheduleTurn(observedTurn)
    if (typeof scheduleId !== 'string' || !scheduleId || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0
      || typeof ranAt !== 'string' || !Number.isFinite(Date.parse(ranAt))) throw registryError('SCHEDULE_CLAIM_INVALID')
    return this.#mutateProfile(botId, async () => {
      await this.refresh()
      if (!this.has(botId)) return null
      return mutateSchedules(this, botId, schedules => {
        const current = schedules.find(item => item.id === scheduleId)
        if (!current || current.kind !== 'after_turn' || !current.enabled || scheduleRevision(current) !== expectedRevision
          || current.afterTurn.state !== expectedAfterTurn.state || current.afterTurn.turnId !== expectedAfterTurn.turnId
          || observedTurn.state === 'unknown') return { value: null }
        if (current.afterTurn.state === 'working' && observedTurn.state === 'working' && current.afterTurn.turnId === observedTurn.turnId) return { value: null }
        const binding = current.afterTurn.state === 'unknown' && observedTurn.state === 'working'
        const consumed = afterTurnStep(current.state, binding ? 'BOUND' : 'CONSUMED') === 'completed'
        const updated = normalizeSchedule({ ...current,
          ...(binding ? { afterTurn: observedTurn } : {}),
          ...(consumed ? { enabled: false, lastRunAt: ranAt } : {}),
        }, new Date(ranAt), { strictUntil: false })
        return { schedules: schedules.map(item => item.id === scheduleId ? updated : item), value: binding ? null : structuredClone(current) }
      })
    })
  }

  claimDue(input) { return this.#consumeDue(input, false) }

  skipDue(input) { return this.#consumeDue(input, true) }

  async #consumeDue({ botId, scheduleId, expectedRevision, expectedNextRunAt, ranAt }, skipped) {
    validateId(botId)
    if (typeof scheduleId !== 'string' || !scheduleId || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0
      || typeof expectedNextRunAt !== 'string' || !Number.isFinite(Date.parse(expectedNextRunAt))
      || !(typeof ranAt === 'string' || ranAt instanceof Date) || !Number.isFinite(new Date(ranAt).getTime()))
      throw registryError('SCHEDULE_CLAIM_INVALID')
    const timestamp = new Date(ranAt).toISOString()
    return this.#mutateProfile(botId, async () => {
      await this.refresh()
      if (!this.has(botId)) return null
      return mutateSchedules(this, botId, schedules => {
        const current = schedules.find(item => item.id === scheduleId)
        if (!current || !current.enabled || scheduleRevision(current) !== expectedRevision
          || current.nextRunAt !== expectedNextRunAt || Date.parse(expectedNextRunAt) > Date.parse(timestamp)) return { value: null }
        // Only clock schedules have a due time.
        const updated = normalizeSchedule({ ...current, enabled: scheduleStep('enabled', current.kind === 'once' ? 'CONSUMED' : 'CLAIMED') === 'enabled',
          lastRunAt: skipped ? current.lastRunAt : timestamp }, new Date(timestamp), { strictUntil: false })
        return { schedules: schedules.map(item => item.id === scheduleId ? updated : item), value: structuredClone(current) }
      })
    })
  }

  async readProfile(id) {
    const value = JSON.parse(await readFile(join(this.statePath(id), 'bot.json'), 'utf8'))
    if (!['bellteam.bot.v1', 'bellteam.bot.v2', 'bellteam.bot.v3', 'bellteam.bot.v4', 'bellteam.bot.v5', 'bellteam.bot.v6', 'bellteam.bot.v7', 'bellteam.bot.v8', 'bellteam.bot.v9'].includes(value?.schema)) throw new Error(`BOT_PROFILE_INVALID: ${id}`)
    return normalizeProfile({ ...value, id, project: this.projectPath(id) })
  }

  async writeProfile(profile) {
    let projectRoot = ''
    if (profile.terminalId) {
      const workspaceRoot = await this.terminals.workspaceRoot?.(profile.terminalId)
      projectRoot = workspaceRoot ? remoteProjectRoot(workspaceRoot, profile.id) : profile.projectRoot
      if (!validRemoteProjectRoot(projectRoot)) throw registryError('TERMINAL_NOT_FOUND')
    }
    // jobTitleId null = read from a pre-v9 file: keep that file once as bot.json.v8 (a v8 reader refuses v9), then map the legacy 役職.
    const path = join(this.statePath(profile.id), 'bot.json')
    if (profile.jobTitleId === null) {
      try { await copyFile(path, `${path}.v8`, constants.COPYFILE_EXCL) } catch (error) { if (!['ENOENT', 'EEXIST'].includes(error.code)) throw error }
    }
    const value = {
      schema: 'bellteam.bot.v9', id: profile.id, session: profile.session,
      name: profile.name, assignment: profile.assignment, jobTitleId: profile.jobTitleId ?? legacyJobTitleId(profile), role: profile.role,
      profileText: profile.profileText, personality: profile.personality, speechStyle: profile.speechStyle, avatar: profile.avatar, color: profile.color,
      avatarLarge: profile.avatarLarge, avatarSource: profile.avatarSource, avatarLargeSource: profile.avatarLargeSource,
      avatarCrop: profile.avatarCrop, avatarLargeCrop: profile.avatarLargeCrop,
      harness: profile.harness, model: profile.model, reasoningEffort: profile.reasoningEffort, fastMode: profile.fastMode,
      interactionMode: profile.interactionMode, runtimeMode: profile.runtimeMode,
      configurationLocked: profile.configurationLocked, pinnedAt: profile.pinnedAt,
      terminalId: profile.terminalId, projectRoot,
      ...(profile[pendingDocsSources]?.length ? { pendingDocsSources: profile[pendingDocsSources] } : {}),
    }
    await mkdir(this.statePath(profile.id), { recursive: true, mode: 0o700 })
    await writeAtomic(path, value)
  }

  // Only the job-title apply path (Owner approval, direct edit, reconcile) calls this; no profile input reaches it.
  async setJobTitle(id, jobTitleId) {
    await this.#mutateProfile(id, async () => {
      await this.refresh()
      const current = this.get(id)
      if (!current) throw new Error(`BOT_NOT_FOUND: ${id}`)
      await this.writeProfile({ ...current, jobTitleId })
      await this.refresh()
    })
    await this.writeInstructions(this.get(id))
    this.changed(id)
    return this.get(id)
  }

  // The only renderer of a Bot's instructions: runtime receives the finished body.
  async #body(profile, shortTermMemory) {
    let title = typeof profile.jobTitle?.rules === 'string' ? profile.jobTitle : null
    const id = title || !this.jobTitles ? null : profile.jobTitleId ?? legacyJobTitleId(profile)
    if (id) title = (await this.jobTitles.current()).titles.find(candidate => candidate.id === id) ?? null
    return renderBotInstructions(profile, shortTermMemory, title)
  }

  async writeInstructions(profile) {
    const body = await this.#body(profile, (await this.projectFiles.readPreviousSession(profile)).trim())
    await this.projectFiles.writeInstructions(profile, body)
  }

  async prepareStartupContext(id, shortTermMemory) {
    await this.refresh()
    const profile = this.get(id)
    if (!profile) throw new Error(`BOT_NOT_FOUND: ${id}`)
    await this.projectFiles.prepareStartupContext(profile, `${shortTermMemory.trim()}\n`, await this.#body(profile, shortTermMemory.trim()))
  }

  // failures given: one Bot's failure is recorded and the rest continue (the job-title migration retries at the next owner.read).
  async migrateProfiles({ failures } = {}) {
    for (const entry of await readdir(this.stateRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || !BOT_ID.test(entry.name)) continue
      const path = join(this.stateRoot, entry.name, 'bot.json')
      if (!await exists(path)) continue
      const value = JSON.parse(await readFile(path, 'utf8'))
      if ((value?.schema === 'bellteam.bot.v9' || !this.migrateV8 && value?.schema === 'bellteam.bot.v8') && !Object.hasOwn(value, 'title')) continue
      try {
        await this.#mutateProfile(entry.name, async () => {
          const profile = normalizeProfile({ ...value, id: entry.name, project: this.projectPath(entry.name) })
          await this.writeProfile(profile)
          await this.writeInstructions(normalizeProfile({ ...profile, jobTitleId: profile.jobTitleId ?? legacyJobTitleId(profile) }))
        })
      } catch (error) {
        if (!failures) throw error
        failures.push({ botId: entry.name, code: error?.code ?? error?.message?.split(':', 1)[0] ?? 'UNKNOWN' })
      }
    }
  }

  async readScheduleDocument(id) {
    let text
    try { text = await readFile(join(this.statePath(id), 'schedule.json'), 'utf8') }
    catch (error) { if (error.code === 'ENOENT') return scheduleDocument([]); throw error }
    const value = JSON.parse(text)
    if (value?.schema !== 'bellteam.schedule.v1' || !Array.isArray(value.schedules))
      throw new Error(`SCHEDULE_FILE_INVALID: ${id}`)
    return value
  }

  async writeScheduleDocument(id, schedules) {
    await writeAtomic(join(this.statePath(id), 'schedule.json'), scheduleDocument(schedules))
    this.changed(id, 'schedules')
  }
}

function registryError(code) {
  return Object.assign(new Error(code), { code })
}

async function pathExists(path) {
  try { await lstat(path); return true } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

function fastModeError({ code, detail }) {
  return Object.assign(new Error(code), detail ? { detail } : {})
}

function normalizeProfile(value) {
  validateId(value.id)
  const legacy = legacyIdentity(value.displayName)
  const name = typeof value.name === 'string' ? value.name.trim() : legacy.name
  // v9 renamed the free-text 役職 (position) to 担当 (assignment), losslessly.
  const assignment = typeof value.assignment === 'string' ? value.assignment.trim() : typeof value.position === 'string' ? value.position.trim() : ''
  const jobTitleId = typeof value.jobTitleId === 'string' ? value.jobTitleId : null
  const role = typeof value.role === 'string' && value.role.length > 0 ? value.role : legacy.role
  const stored = {
    model: typeof value.model === 'string' ? value.model.trim() : '',
    reasoningEffort: typeof value.reasoningEffort === 'string' ? value.reasoningEffort.trim() : '',
  }
  // limit-wait.md "Part 1": reading and saving share this, so only the spelling changes, never the configuration.
  const { model, reasoningEffort } = value.harness === 'antigravity' ? antigravityModelId(stored.model, stored.reasoningEffort) : stored
  const session = typeof value.session === 'string' && value.session.trim() ? value.session.trim() : value.id
  if (!name || name.length > 100) throw new Error('BOT_NAME_INVALID')
  if (assignment.length > 100) throw new Error('BOT_ASSIGNMENT_INVALID')
  if (jobTitleId && !/^[a-z0-9][a-z0-9-]{0,31}$/u.test(jobTitleId)) throw registryError('BOT_JOB_TITLE_INVALID')
  if (!HARNESSES.has(value.harness)) throw new Error(`BOT_HARNESS_INVALID: ${value.id}`)
  if (model && !MODEL_ID.test(model)) throw new Error('BOT_MODEL_INVALID')
  if (value.harness === 'cursor' && reasoningEffort && !model) throw new Error('BOT_CURSOR_MODEL_REQUIRED_FOR_EFFORT')
  // 既定はファストモードを使わない（オーナー裁定 2026-10-12）。保存が無いプロフィールは false として読む。
  if (value.fastMode !== undefined && typeof value.fastMode !== 'boolean') throw new Error('BOT_FAST_MODE_INVALID')
  const interactionMode = value.interactionMode === undefined ? 'default' : value.interactionMode
  const runtimeMode = value.runtimeMode === undefined ? 'turbo' : value.runtimeMode
  if (!INTERACTION_MODES.has(interactionMode)) throw Object.assign(registryError('BOT_INTERACTION_MODE_INVALID'), { status: 400 })
  if (!RUNTIME_MODES.has(runtimeMode)) throw Object.assign(registryError('BOT_RUNTIME_MODE_INVALID'), { status: 400 })
  if (value.configurationLocked !== undefined && typeof value.configurationLocked !== 'boolean') throw registryError('BOT_CONFIGURATION_LOCKED_INVALID')
  if (!COLORS.has(value.color ?? 'violet')) throw new Error('BOT_COLOR_INVALID')
  if (value.pinnedAt != null && (typeof value.pinnedAt !== 'string' || !Number.isFinite(Date.parse(value.pinnedAt)))) throw registryError('BOT_PINNED_INVALID')
  for (const [field, content] of [['profileText', value.profileText ?? ''], ['personality', value.personality ?? ''], ['speechStyle', value.speechStyle ?? ''], ['role', role]]) {
    if (typeof content !== 'string' || content.length > 8_000)
      throw new Error(`BOT_${field.toUpperCase()}_INVALID`)
  }
  for (const field of ['avatar', 'avatarLarge', 'avatarSource', 'avatarLargeSource']) validateAvatar(value[field] ?? '')
  const terminalId = value.terminalId ?? ''
  if (typeof terminalId !== 'string' || terminalId && !TERMINAL_ID.test(terminalId)) throw registryError('BOT_TERMINAL_ID_INVALID')
  const docsSources = value[pendingDocsSources] ?? value.pendingDocsSources
  const avatarCrop = normalizeAvatarCrop(value.avatarCrop, value.avatarSource, value.avatar)
  const avatarLargeCrop = normalizeAvatarCrop(value.avatarLargeCrop, value.avatarLargeSource, value.avatarLarge)
  return {
    id: value.id,
    name,
    displayName: assignment ? `${name} ${assignment}` : name,
    harness: value.harness,
    model,
    reasoningEffort,
    fastMode: value.fastMode === true,
    interactionMode,
    runtimeMode,
    configurationLocked: value.configurationLocked === true,
    pinnedAt: value.pinnedAt ?? null,
    color: value.color ?? 'violet',
    profileText: value.profileText ?? '',
    personality: value.personality ?? '',
    speechStyle: value.speechStyle ?? '',
    assignment,
    // Alias for parent readers until the client minimums drop position (job-titles.md, position alias boundary).
    position: assignment,
    jobTitleId,
    role,
    avatar: value.avatar ?? '',
    avatarLarge: value.avatarLarge ?? '',
    avatarSource: value.avatarSource ?? '',
    avatarLargeSource: value.avatarLargeSource ?? '',
    avatarCrop,
    avatarLargeCrop,
    terminalId,
    projectRoot: terminalId && validRemoteProjectRoot(value.projectRoot) ? value.projectRoot : '',
    ...(Array.isArray(docsSources) && docsSources.length ? { [pendingDocsSources]: docsSources } : {}),
    session,
    project: value.project,
  }
}

export function remoteProjectRoot(workspaceRoot, botId) {
  const path = /^[A-Za-z]:\\/u.test(workspaceRoot) ? win32 : posix
  return path.join(workspaceRoot, 'bots', botId)
}

export function validRemoteProjectRoot(path) {
  if (typeof path !== 'string' || path.includes('\0') || Buffer.byteLength(path) > 4096) return false
  const windows = /^[A-Za-z]:\\/u.test(path)
  if (windows ? /[/:]/u.test(path.slice(2)) : !path.startsWith('/')) return false
  const rest = path.slice(windows ? 3 : 1)
  return !rest || rest.split(windows ? '\\' : '/').every(part => part && part !== '.' && part !== '..')
}

export function remoteBindingRevision(profile) {
  return createHash('sha256').update(JSON.stringify([profile.terminalId, profile.projectRoot])).digest('hex').slice(0, 16)
}


function legacyIdentity(displayName) {
  if (typeof displayName !== 'string') return { name: '', role: '' }
  const match = displayName.trim().match(/^(.*?)【(.+)】$/u)
  return match ? { role: match[1], name: match[2] } : { role: '', name: displayName.trim() }
}

function validateId(id) {
  if (typeof id !== 'string' || !BOT_ID.test(id)) throw new Error('BOT_ID_INVALID')
}

function normalizeAvatarCrop(value, source, render) {
  if (!source && value == null) return null
  if (!source || !render || !value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).length !== 4 || !['x', 'y', 'width', 'height'].every(key =>
      typeof value[key] === 'number' && Number.isFinite(value[key]))
    || value.x < 0 || value.y < 0 || value.width <= 0 || value.height <= 0
    || value.x + value.width > 1 + 1e-9 || value.y + value.height > 1 + 1e-9)
    throw new Error('BOT_AVATAR_CROP_INVALID')
  return { x: value.x, y: value.y, width: value.width, height: value.height }
}
