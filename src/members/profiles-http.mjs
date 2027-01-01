import { readCurrentWork } from '../current-work-contract.mjs'
import { readSeatAccount, readSeatLaunch, readSeatFallback } from '../http-accounts-api.mjs'
import { createHash } from 'node:crypto'
import { gzip as gzipCallback } from 'node:zlib'
import { promisify } from 'node:util'
import { json, readJson } from '../http-response.mjs'
import { resolveLocale } from '../usage/messages.mjs'
import { shownTitle } from './job-title-presets.mjs'
import { recentTimeline } from '../timeline-index.mjs'
import { avatarVersion, sendAvatar } from '../http-assets.mjs'

// A machine seat's latest shown stream row is a message of the Bot for the list preview (apps read kind/direction/message/at; a471-preview-from-stream).
export const listRecent = last => last.kind === 'machine_event'
  ? { id: last.id, kind: 'message', direction: 'incoming', message: last.message, image: false, at: last.at }
  : { id: last.id, kind: last.kind, direction: last.direction, message: last.message, image: last.image, at: last.at }

// The list repeats every Bot's profile text on each read: gzip it when the client accepts, and answer 304 for an unchanged body (F10).
const gzipAsync = promisify(gzipCallback)
// etag -> the gzip of that body: apps read in pairs a few ms apart and most reads repeat an unchanged body, so one gzip serves them.
// It runs off the Body's main loop; gzipSync held every other request for the length of each list.
const zipped = new Map()
export async function sendList(request, response, value) {
  const body = Buffer.from(JSON.stringify(value))
  const etag = `W/"${createHash('sha1').update(body).digest('base64url')}"`
  const headers = { etag, 'cache-control': 'no-store', vary: 'accept-encoding, accept-language' }
  if (request.headers['if-none-match'] === etag) { response.writeHead(304, headers); return response.end() }
  const gzip = /\bgzip\b/u.test(request.headers['accept-encoding'] ?? '')
  let out = body
  if (gzip) {
    let work = zipped.get(etag)
    if (!work) {
      zipped.set(etag, work = gzipAsync(body))
      work.catch(() => zipped.delete(etag))
      if (zipped.size > 4) zipped.delete(zipped.keys().next().value)
    }
    out = await work
  }
  response.writeHead(200, { ...headers, 'content-type': 'application/json; charset=utf-8', 'content-length': out.length, ...(gzip ? { 'content-encoding': 'gzip' } : {}) })
  response.end(out)
}

// Requests accept position or assignment (assignment wins); a job title is never written here (PUT /api/bots/:id/job-title).
function profileInput(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return body
  if (Object.hasOwn(body, 'jobTitleId') || Object.hasOwn(body, 'jobTitle')) return null
  if (!Object.hasOwn(body, 'position')) return body
  const { position, ...rest } = body
  return Object.hasOwn(rest, 'assignment') ? rest : { ...rest, assignment: position }
}

export function createMemberProfileApi({ bots, transport, administration, memory, characterSheets, sources, store, seatClones = null, models = null }) {
  const readMember = id => bots.readMember ? bots.readMember(id) : bots.get(id)
  // profiles.md "Model pill display label": labelOf is synchronous and never waits; no label means no key.
  const labelled = (value, harness = value?.harness) => {
    const modelLabel = value?.model ? models?.labelOf?.(harness, value.model) : null
    return modelLabel ? { ...value, modelLabel } : value
  }
  // limit-wait.md "Part 2": the key is there only while the member waits for a limit.
  const readLimitWait = id => {
    const wait = transport?.limitWait?.(id)
    return wait ? { limitWait: wait } : {}
  }
  return async (request, response, url, measure = (_stage, run) => run()) => {
    const locale = resolveLocale(request.headers?.['accept-language'])
    const titled = bot => bot?.jobTitle ? { ...bot, jobTitle: shownTitle(bot.jobTitle, locale) } : bot
    if (request.method === 'GET' && url.pathname === '/api/bots') {
      const all = await measure('profiles.read', () => bots.listForClient ? bots.listForClient() : [...bots.values()])
      const listingState = id => bots.clientListingState?.(id)
        ?? (bots.isDeleting?.(id) ? 'pending' : bots.has(id) ? 'active' : 'absent')
      const deleting = bot => bot.deleting || listingState(bot.id) === 'pending'
      const [running, views] = await Promise.all([
        measure('runningBots', () => transport.runningBots(all.filter(bot => !deleting(bot) && listingState(bot.id) === 'active'))),
        measure('recentViews', () => store.recentViews ? store.recentViews(all.map(bot => bot.id)) : store.timelineViews?.(all.map(bot => bot.id))),
      ])
      // ?profile=omit leaves the long profile texts out (F71). Absent means "not loaded": the client reads GET /api/bots/:id.
      const compact = url.searchParams.get('profile') === 'omit'
      const list = await measure('timeline', () => Promise.all(all.map(async bot => {
        const last = recentTimeline(await sources('bots', bot.id, views?.get(bot.id), true))
        const view = administration.view?.(bot)
        const application = view?.configurationApplication
        const avatars = {}
        for (const field of ['avatar', 'avatarLarge', 'avatarSource', 'avatarLargeSource']) {
          avatars[field] = ''
          avatars[`${field}Version`] = bot[`${field}Version`]
            ?? avatarVersion(field === 'avatarLarge' ? bot[field] || bot.avatar : bot[field])
        }
        return {
          id: bot.id,
          name: bot.name ?? bot.displayName ?? bot.id,
          displayName: bot.displayName ?? bot.id,
          harness: bot.harness,
          model: bot.model ?? '',
          reasoningEffort: bot.reasoningEffort ?? '',
          fastMode: bot.fastMode === true,
          interactionMode: bot.interactionMode ?? 'default',
          runtimeMode: bot.runtimeMode ?? 'turbo',
          configurationLocked: bot.configurationLocked === true,
          pinned: Boolean(bot.pinnedAt),
          pinnedAt: bot.pinnedAt ?? null,
          color: bot.color ?? 'violet',
          ...(compact ? {} : { profileText: bot.profileText ?? '', personality: bot.personality ?? '', speechStyle: bot.speechStyle ?? '' }),
          // Position alias boundary (job-titles.md): old clients read position, new ones assignment.
          position: bot.assignment ?? bot.position ?? '',
          assignment: bot.assignment ?? bot.position ?? '',
          jobTitleId: bot.jobTitleId ?? '',
          jobTitle: shownTitle(bot.jobTitle ?? null, locale),
          ...(compact ? {} : { role: bot.role ?? '' }),
          terminalId: bot.terminalId ?? '',
          projectRoot: bot.projectRoot ?? '',
          ...avatars,
          avatarCrop: bot.avatarCrop ?? null,
          avatarLargeCrop: bot.avatarLargeCrop ?? null,
          online: !deleting(bot) && running.has(bot.id),
          ...(deleting(bot) ? { deleting: true } : {}),
          recent: last && listRecent(last),
          ...(application ? { configurationApplication: application } : {}),
          ...(view?.automaticConfigurationApplication ? { automaticConfigurationApplication: view.automaticConfigurationApplication } : {}),
        }
      })))
      // Serialize only the current listing state after all asynchronous timeline reads.
      const current = []
      // SC6 (seat-clones README): display only; a Bot without active clones has no key.
      const cloneCounts = seatClones?.activeCounts?.() ?? {}
      const addressable = seatClones?.addressableClones?.() ?? {}
      for (const item of list) {
        const state = listingState(item.id)
        if (state === 'absent') continue
        if (state === 'pending') { item.deleting = true; item.online = false }
        item.currentWork = readCurrentWork(transport, state === 'active' ? bots.get(item.id) : null)
        if (!item.deleting && cloneCounts[item.id] >= 1) item.activeCloneCount = cloneCounts[item.id]
        // clone-chat.md: only the two public keys; sessionName never leaves the Body.
        if (!item.deleting && addressable[item.id]?.length) item.clones = addressable[item.id].map(({ cloneId, number }) => ({ cloneId, ...(number ? { number } : {}) }))
        // Bot DTO 'account' (harness-accounts.md): absent when the body or the engine has no accounts.
        const account = readSeatAccount(transport, item.id)
        if (account !== undefined) item.account = state === 'active' ? account : null
        const seatLaunch = readSeatLaunch(transport, item.id)
        if (seatLaunch !== undefined) item.seatLaunch = state === 'active' ? seatLaunch : null
        const activeFallback = readSeatFallback(transport, item.id)
        if (activeFallback !== undefined) item.activeFallback = state === 'active' ? labelled(activeFallback) : null
        if (state === 'active') Object.assign(item, readLimitWait(item.id))
        current.push(labelled(item))
      }
      // a480: pinned Bots first by the time they were pinned, then the rest in the order above (Array sort is stable).
      current.sort((a, b) => Boolean(b.pinnedAt) - Boolean(a.pinnedAt)
        || (a.pinnedAt && b.pinnedAt ? Date.parse(a.pinnedAt) - Date.parse(b.pinnedAt) || a.id.localeCompare(b.id) : 0))
      return sendList(request, response, { bots: current })
    }
    if (request.method === 'POST' && url.pathname === '/api/bots') {
      const input = profileInput(await readJson(request))
      if (!input) return json(response, 400, { error: 'BOT_UPDATE_FIELD_INVALID' })
      const bot = await bots.create(input)
      await memory?.ensureScope(bot.id, 'personal')
      return json(response, 201, { bot: titled(labelled(bot)) })
    }
    const sheetListMatch = url.pathname.match(/^\/api\/bots\/([a-z0-9-]+)\/character-sheet$/u)
    if (request.method === 'GET' && sheetListMatch) {
      const botId = sheetListMatch[1]
      if (!await readMember(botId)) return json(response, 404, { error: 'BOT_NOT_FOUND' })
      const sheets = await characterSheets.list(botId)
      return json(response, 200, { sheets: sheets.map(sheet => ({ ...sheet, url: `/api/bots/${botId}/character-sheet/${encodeURIComponent(sheet.file)}` })) })
    }
    const sheetFileMatch = url.pathname.match(/^\/api\/bots\/([a-z0-9-]+)\/character-sheet\/([^/]+)$/u)
    if (request.method === 'GET' && sheetFileMatch) {
      const botId = sheetFileMatch[1]
      if (!await readMember(botId)) return json(response, 404, { error: 'BOT_NOT_FOUND' })
      const controller = new AbortController()
      const cancel = () => controller.abort()
      response.once('close', cancel)
      if (response.destroyed) cancel()
      let sheet
      try { sheet = await characterSheets.open(botId, decodeURIComponent(sheetFileMatch[2]), { signal: controller.signal }) }
      catch (error) {
        response.off('close', cancel)
        if (controller.signal.aborted) return
        throw error
      }
      if (controller.signal.aborted) { sheet.stream.destroy(); return }
      response.writeHead(200, {
        'content-type': sheet.mime,
        'content-length': sheet.size,
        'cache-control': 'private, no-cache',
        'x-content-type-options': 'nosniff',
      })
      // The seat reader must stop when its HTTP consumer disconnects; a read
      // failure after headers aborts this response instead of crashing HTTP.
      sheet.stream.once('error', error => response.destroy(error))
      response.once('close', () => sheet.stream.destroy())
      return sheet.stream.pipe(response)
    }

    const botAvatarMatch = url.pathname.match(/^\/api\/bots\/([a-z0-9-]+)\/(avatar(?:-large)?(?:-source)?)$/u)
    if (request.method === 'GET' && botAvatarMatch) {
      const bot = await readMember(botAvatarMatch[1])
      if (!bot) return json(response, 404, { error: 'BOT_NOT_FOUND' })
      const field = { avatar: 'avatar', 'avatar-large': 'avatarLarge', 'avatar-source': 'avatarSource', 'avatar-large-source': 'avatarLargeSource' }[botAvatarMatch[2]]
      return sendAvatar(request, response, field === 'avatarLarge' ? bot[field] || bot.avatar : bot[field], url)
    }
    const profileMatch = url.pathname.match(/^\/api\/bots\/([a-z0-9-]+)$/u)
    if (profileMatch) {
      const botId = profileMatch[1]
      // ?avatar=omit leaves the four image bodies out (F99); avatar editors read without it.
      const compact = request.method === 'GET' && url.searchParams.get('avatar') === 'omit'
      const bot = await (compact && bots.readMemberSummary ? bots.readMemberSummary(botId) : readMember(botId))
      if (!bot) return json(response, 404, { error: 'BOT_NOT_FOUND' })
      if (request.method === 'GET') {
        const view = administration.view?.(bot) ?? bot, account = readSeatAccount(transport, botId), seatLaunch = readSeatLaunch(transport, botId), activeFallback = readSeatFallback(transport, botId)
        const full = titled(labelled({ ...view, ...readLimitWait(botId), ...(account === undefined ? {} : { account }), ...(seatLaunch === undefined ? {} : { seatLaunch }), ...(activeFallback === undefined ? {} : { activeFallback: labelled(activeFallback) }) }))
        if (!compact) return json(response, 200, { bot: full })
        // Stripped here too: an older members child and a plain registry answer the full profile.
        const { avatar, avatarLarge, avatarSource, avatarLargeSource, ...rest } = full
        return json(response, 200, { bot: { ...rest, hasAvatar: rest.hasAvatar ?? Boolean(avatar), hasAvatarLarge: rest.hasAvatarLarge ?? Boolean(avatarLarge) } })
      }
      if (request.method === 'PATCH') {
        const input = profileInput(await readJson(request))
        if (!input) return json(response, 400, { error: 'BOT_UPDATE_FIELD_INVALID' })
        const updated = await administration.update(botId, input)
        return json(response, 200, updated?.bot ? { ...updated, bot: titled(labelled(updated.bot)) } : updated)
      }
    }

    return false
  }
}
