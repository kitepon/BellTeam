import { validateMembersResult } from './members/protocol.mjs'
import { createJobTitlesPort } from './members/job-titles-port.mjs'
import { MEMBERS_READ_PIN_METHODS } from './members-admission.mjs'

// Existence/authorization callers need the identity, not the avatar bodies (~1 MB): the summary read where the facade has one.
export const readMemberSummary = (bots, id, context) => (bots.readMemberSummary ?? bots.readMember).call(bots, id, context)

// Request/callback are the same live controller's closed public channel methods.
// notify: the change emitter /api/events listens to; the job-title port tells clients with topic 'job-titles'.
export function createMembersFacade({ request, callback, admission, projection, notify = null }) {
  const withContext = (method, context, operation) => context.membersReadPin || !context.membersLease && MEMBERS_READ_PIN_METHODS.includes(method)
    ? admission.withReadPin(method, membersReadPin => operation({ membersReadPin,
      capturedAuthorization: context.capturedAuthorization, membersEffect: context.membersEffect }), { pin: context.membersReadPin })
    : admission.withLease(membersLease => operation({ membersLease,
      capturedAuthorization: context.capturedAuthorization, membersEffect: context.membersEffect }), { lease: context.membersLease })
  const invoke = (method, params, context = {}) => withContext(method, context, async options => {
    const result = await request(method, params, options)
    validateMembersResult(method, result)
    return result
  })
  const invokeCallback = async (method, params, context) => {
    const membersLease = admission.assertLease(context?.membersLease)
    const result = await callback(method, params, { membersLease, membersEffect: context.membersEffect })
    validateMembersResult(method, result)
    return result
  }
  // An older members child refuses the unknown field (MEMBERS_INPUT_INVALID): that generation is asked without it.
  let plainGeneration = null
  const readProfiles = async (context = {}) => withContext('profiles.read', context, async options => {
    const asking = admission.capture().generation
    // profiles.md "Unchanged snapshot": the child sends nothing while this projection still holds its last snapshot.
    const held = plainGeneration === asking ? null : projection.held?.(asking) ?? null
    const ask = params => invoke('profiles.read', params, options)
    const receipt = held === null ? await ask({}) : await ask({ held }).catch(error => {
      if (error?.code !== 'MEMBERS_INPUT_INVALID') throw error
      plainGeneration = asking
      return ask({})
    })
    const view = projection.snapshot()
    // a153: a lease or pin carried across a members exchange (#1554) keeps its old generation; the roster it read is the current child's.
    const generation = admission.capture().generation
    if (!view.available || view.generation !== generation || !Number.isSafeInteger(view.revision) || view.revision < receipt.revision)
      throw Object.assign(new Error('MEMBERS_PROJECTION_UNCONFIRMED'), { code: 'MEMBERS_PROJECTION_UNCONFIRMED', status: 503, outcome: 'unknown' })
    return view.profiles
  })
  // The ACK-completed projection of this generation already holds every committed roster change (each changing root snapshots before it returns);
  // only a stale or unavailable view re-snapshots (2026-11-26: a snapshot per conversation dispatch was ~475 records/s).
  const readCached = async (context = {}) => {
    const view = projection.snapshot()
    if (view.available && view.generation === admission.capture().generation && Number.isSafeInteger(view.revision)) return view.profiles
    return readProfiles(context)
  }
  const readMember = async (botId, context) => (await invoke('profile.read', { botId }, context)).bot
  // An older members child answers MEMBERS_INPUT_INVALID to the unknown field: read the full profile then.
  const readMemberSummary = async (botId, context, extra = {}) => {
    try { return (await invoke('profile.read', { botId, ...extra, summary: true }, context)).bot }
    catch (error) { if (error?.code !== 'MEMBERS_INPUT_INVALID') throw error }
    return (await invoke('profile.read', { botId, ...extra }, context)).bot
  }
  const readListedMember = async (botId, context) => (await invoke('profile.read', { botId, includeDeleting: true }, context)).bot
  const collectProfiles = async (profilesContext, memberContext) => {
    const profiles = await readProfiles(profilesContext)
    const result = []
    for (const profile of profiles) {
      try { result.push(await readListedMember(profile.id, memberContext)) }
      catch (error) { if (error.code !== 'BOT_NOT_FOUND' || error.status !== 404) throw error }
    }
    return result
  }
  const listForClient = (context = {}) => {
    if (context.omitAvatars !== false) return readProfiles(context).then(profiles =>
      profiles.every(bot => ['avatarVersion', 'avatarLargeVersion', 'avatarSourceVersion', 'avatarLargeSourceVersion'].every(field => Object.hasOwn(bot, field)))
        ? profiles : listForClient({ ...context, omitAvatars: false }))
    if (context.membersLease) return admission.withLease(membersLease => {
      const options = { ...context, membersLease }
      return collectProfiles(options, options)
    }, { lease: context.membersLease })
    return admission.withReadPin('profiles.read', profilesPin => admission.withReadPin('profile.read', memberPin =>
      collectProfiles({ ...context, membersReadPin: profilesPin }, { ...context, membersReadPin: memberPin }),
    { expected: { generation: profilesPin.generation, epoch: profilesPin.epoch } }), { pin: context.membersReadPin })
  }
  // S5 (remote-seat.md): the save's folder check rides on the returned bot only, never stored.
  const withFolderCheck = ({ bot, folderCheck }) => folderCheck ? { ...bot, folderCheck } : bot
  // remote-seat.md "Pending-docs drain": its own root with a fresh lease, never awaited by the caller.
  const drainDocs = botId => { void invoke('profile.syncPendingDocs', { botId }).catch(() => {}) }
  const bots = {
    // These are display projection reads, never fresh authorization.
    get: id => { const bot = projection.get(id); return bot?.deleting ? undefined : bot },
    clientListingState: id => { const bot = projection.get(id); return bot ? bot.deleting ? 'pending' : 'active' : 'absent' },
    has: id => Boolean(bots.get(id)),
    keys: () => [...bots.values()].map(bot => bot.id).values(),
    values: () => [...projection.values()].filter(bot => !bot.deleting).values(),
    entries: () => [...bots.values()].map(bot => [bot.id, bot]).values(),
    [Symbol.iterator]: () => bots.entries(),
    refresh: readProfiles,
    readCached,
    listForClient, readMember, readMemberSummary, readListedMember,
    readRemovalStates: context => invoke('removals.read', {}, context),
    hasPendingRemoval: async (botId, context) => (await invoke('removals.read', {}, context)).removals.some(value => value.botId === botId),
    remove: (botId, context) => invoke('profile.remove', { botId }, context),
    create: async (input, context = {}) => withFolderCheck(await invoke('profile.create', { input, ...(context.id === undefined ? {} : { id: context.id }) }, context)),
    previewUpdate: async (botId, changes, context) => (await invoke('profile.preview', { botId, changes }, context)).bot,
    update: async (botId, changes, context) => {
      const result = await invoke('profile.update', { botId, changes }, context)
      if (result.folderCheck?.checked !== false) drainDocs(botId)
      return withFolderCheck(result)
    },
    // Returns the launch's rulesRevision, or undefined when members could not compute it (rules-relaunch.md).
    prepareStartupContext: async (botId, shortTermMemory, context) => {
      const { rulesRevision } = await invoke('profile.startup', { botId, shortTermMemory }, context)
      drainDocs(botId)
      return rulesRevision
    },
    rulesRevision: async (botId, context) => (await invoke('profile.rulesRevision', { botId }, context)).rulesRevision,
    // Remote seat C1/C6 (modules/members/remote-seat.md); execution calls this instead of prepareStartupContext.
    launchContext: async (botId, { sessionName, shortTermMemory, forkCwd, writeStatic }, context) => {
      const { launchContext } = await invoke('profile.launchContext', {
        botId, sessionName, shortTermMemory, ...(forkCwd === undefined ? {} : { forkCwd }), ...(writeStatic ? { writeStatic } : {}),
      }, context)
      // An old-cwd fork makes no transfer.
      if (forkCwd === undefined) drainDocs(botId)
      return launchContext
    },
    docs: {
      list: async (botId, context) => (await invoke('docs.list', { botId }, context)).files,
      read: (botId, path, context) => invoke('docs.read', { botId, path }, context),
      write: (botId, path, content, context) => invoke('docs.write', { botId, path, content }, context),
    },
    updateSession: async (botId, session, context) => (await invokeCallback('profile.session', { botId, session }, context)).bot,
    updateFastMode: async (botId, fastMode, context) => (await invokeCallback('profile.fastMode', { botId, fastMode }, context)).bot,
    listSchedules: async (botId, context) => (await invoke('schedules.list', { ownerKind: 'bot', ownerId: botId }, context)).schedules,
    // schedules.md "One read for every Bot": [{id, schedules}]. An older members child refuses the unknown method; the callers then read per Bot.
    listAllSchedules: async context => {
      try { return (await invoke('schedules.listAll', {}, context)).owners }
      catch (error) { if (error?.code !== 'MEMBERS_INPUT_INVALID') throw error; return [] }
    },
    // harness-table.md: what this members child accepts. An older child refuses the unknown method: it takes the ids of that time.
    acceptedHarnesses: async context => {
      try { return (await invoke('harnesses.list', {}, context)).harnesses }
      catch (error) { if (error?.code !== 'MEMBERS_INPUT_INVALID') throw error; return ['claude', 'codex', 'grok', 'cursor', 'antigravity', 'opencode', 'gemini-web'] }
    },
    setSchedule: async (botId, input, context) => (await invoke('schedules.set', { ownerKind: 'bot', ownerId: botId, input }, context)).schedule,
    // removedBy rides the effect (not only the call context) so the members child can tell a Bot removing its own schedule.
    removeSchedule: async (botId, scheduleId, context) => (await invoke('schedules.remove', { ownerKind: 'bot', ownerId: botId, scheduleId, ...(context?.removedBy && { removedBy: context.removedBy }) }, context)).removed,
    claimAfterTurn: (input, context) => invoke('schedules.claimAfterTurn', input, context),
    claimDue: ({ botId, ...input }, context) => invoke('schedules.claimDue', { ownerKind: 'bot', ownerId: botId, ...input }, context),
    skipDue: ({ botId, ...input }, context) => invoke('schedules.skipDue', { ownerKind: 'bot', ownerId: botId, ...input }, context),
  }
  return { bots,
    readCurrentBotIds: async context => (await invokeCallback('profiles.cli', {}, context)).botIds,
    ownerProfile: {
      get: async context => (await invoke('owner.read', {}, context)).owner,
      update: async (changes, context) => (await invoke('owner.update', { changes }, context)).owner,
    },
    userRules: {
      jobTitles: createJobTitlesPort(invoke, notify),
      get: async context => (await invoke('rules.read', {}, context)).text,
      update: async (text, context) => (await invoke('rules.update', { text }, context)).text,
      botUpdate: (text, { before, botId, instruction }, context) => invoke('rules.botUpdate', { text, before, botId, ...(instruction ? { instruction } : {}) }, context),
      history: async context => (await invoke('rules.history', {}, context)).changes,
    },
  }
}
