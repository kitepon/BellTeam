import { readCurrentWork } from './current-work-contract.mjs'
import { json, newestPage, readJson, sendList } from './http-response.mjs'
import { withWorkingWord } from './working-words.mjs'
import { recentTimeline, roomPreviewRow } from './timeline-index.mjs'
import { listRecent } from './members/profiles-http.mjs'
import { listAvatar, sendAvatar } from './http-assets.mjs'
import { messageImages, MESSAGE_MAX_BYTES } from './http-messages.mjs'
import { validReplyQuote, validReplyTo } from './reply-reference.mjs'
import { originFailure, readOrigin } from './origin-reference.mjs'

// The room row's subtitle (Owner 2026-12-04): the newest current work summary among the members, the text a member row shows.
export function roomSummary(members) {
  const found = members.flatMap(({ botId, currentWork }) => currentWork?.summaryStatus === 'current' && currentWork.summary && currentWork.summaryUpdatedAt
    ? [{ text: currentWork.summary, botId, at: currentWork.summaryUpdatedAt }] : [])
  return found.sort((a, b) => b.at.localeCompare(a.at) || a.botId.localeCompare(b.botId))[0] ?? null
}

const formatRoom = room => ({ ...room, pinned: Boolean(room.pinnedAt), pinnedAt: room.pinnedAt ?? null })
// Pinned rooms first, by the time they were pinned; the rest keep their order (Array sort is stable).
const pinnedFirst = (a, b) => Number(b.pinned) - Number(a.pinned)
  || (a.pinned && b.pinned ? Date.parse(a.pinnedAt) - Date.parse(b.pinnedAt) || a.id.localeCompare(b.id) : 0)
// Same "active member" rule as the member list (members/profiles-http.mjs).
const activeBot = (bots, botId) => {
  const bot = bots?.get(botId)
  return bot && !bot.deleting && (typeof bots.clientListingState !== 'function' || bots.clientListingState(botId) === 'active') ? bot : null
}

export function createRoomApi({ bots, rooms, transport, sources, messagePage, roomMessenger, internal = false }) {
  return async (request, response, url) => {
    if (request.method === 'GET' && url.pathname === '/api/rooms') {
      const refreshed = rooms.refresh()
      await refreshed
      await refreshed?.completion
      const all = [...rooms.values()]
      // One child request for every room's newest row (never each room's whole log, one after another).
      const views = rooms.recentViews ? await rooms.recentViews(all.map(room => room.id)) : null
      const histories = []
      for (const room of all) {
        const attempt = views ? null : rooms.messageView?.(room.id)
        const prepared = views ? views.get(room.id) : attempt ? await attempt : null
        await attempt?.completion
        const last = recentTimeline(await sources('rooms', room.id, prepared), roomPreviewRow)
        const recent = last?.kind === 'machine_event' ? { ...last, ...listRecent(last) } : last // a shown seat row keeps its bot fields, drawn as a message like the Bot list does
        histories.push({ id: room.id, recent })
      }
      const work = new Map(), list = []
      const active = new Map(histories.flatMap(({ id }) => rooms.get(id)?.memberIds ?? [])
        .flatMap(botId => { const bot = activeBot(bots, botId); return bot ? [[botId, bot]] : [] }))
      const running = typeof transport?.runningBots === 'function' ? await transport.runningBots([...active.values()]) : new Set()
      for (const history of histories) {
        const room = rooms.get(history.id)
        if (!room) continue
        const members = [...new Set(room.memberIds ?? [])].flatMap(botId => {
          const bot = active.get(botId)
          if (!bot) return []
          if (!work.has(botId)) work.set(botId, readCurrentWork(transport, bot))
          return [{ botId, currentWork: work.get(botId) }]
        })
        list.push({ ...formatRoom(room), ...listAvatar(room.avatar, url), recent: history.recent, summary: roomSummary(members), currentWork: { scope: 'participants', members },
          online: members.some(({ botId }) => running.has(botId)), working: members.some(({ currentWork }) => currentWork?.state === 'working') })
      }
      return sendList(request, response, { rooms: list.sort(pinnedFirst) })
    }
    if (request.method === 'POST' && url.pathname === '/api/rooms') {
      return json(response, 201, { room: formatRoom(await rooms.create(await readJson(request))) })
    }
    const roomAvatarMatch = url.pathname.match(/^\/api\/rooms\/([a-z0-9-]+)\/avatar$/u)
    if (request.method === 'GET' && roomAvatarMatch) {
      await rooms.refresh()
      if (!rooms.has(roomAvatarMatch[1])) return json(response, 404, { error: 'ROOM_NOT_FOUND' })
      return sendAvatar(request, response, rooms.get(roomAvatarMatch[1]).avatar, url)
    }
    const roomMatch = url.pathname.match(/^\/api\/rooms\/([a-z0-9-]+)$/u)
    if (roomMatch) {
      await rooms.refresh()
      const roomId = roomMatch[1]
      if (!rooms.has(roomId)) return json(response, 404, { error: 'ROOM_NOT_FOUND' })
      if (request.method === 'GET') return json(response, 200, { room: formatRoom(rooms.get(roomId)) })
      if (request.method === 'PATCH') {
        const changes = await readJson(request)
        if (!changes || typeof changes !== 'object' || Array.isArray(changes) || Object.hasOwn(changes, 'pinnedAt'))
          return json(response, 400, { error: 'ROOM_UPDATE_FIELD_INVALID' })
        if (Object.hasOwn(changes, 'pinned')) {
          if (internal) return json(response, 403, { error: 'CONVERSATION_METHOD_FORBIDDEN' })
          if (typeof changes.pinned !== 'boolean') return json(response, 400, { error: 'ROOM_PINNED_INVALID' })
        }
        return json(response, 200, { room: formatRoom(await rooms.update(roomId, changes)) })
      }
      if (request.method === 'DELETE') {
        await rooms.remove(roomId)
        response.writeHead(204)
        return response.end()
      }
    }

    const roomMessagesMatch = url.pathname.match(/^\/api\/rooms\/([a-z0-9-]+)\/messages$/u)
    if (roomMessagesMatch) {
      const roomId = roomMessagesMatch[1]
      // The page checks the room itself (history.page in the conversation child); its ROOM_NOT_FOUND is this route's 404.
      // Listing every room with its avatar before each page doubled the child's work per read (3 reads a second with one conversation open).
      if (request.method === 'GET') {
        try { return await sendList(request, response, await messagePage('rooms', roomId, url), { keep: newestPage(url) }) } catch (error) {
          if ((error?.code ?? String(error?.message).split(':')[0]) !== 'ROOM_NOT_FOUND') throw error
          return json(response, 404, { error: 'ROOM_NOT_FOUND' })
        }
      }
      await rooms.refresh()
      if (!rooms.has(roomId)) return json(response, 404, { error: 'ROOM_NOT_FOUND' })
      if (request.method === 'POST') {
        const body = await readJson(request, MESSAGE_MAX_BYTES)
        const message = typeof body.message === 'string' ? body.message.trim() : ''
        const images = messageImages(body)
        const origin = readOrigin(body, images)
        if (origin.error) return json(response, origin.status, { error: origin.error, ...(origin.message ? { message: origin.message } : {}) })
        if (!message && !images.length && !Object.keys(origin.fields).length) return json(response, 400, { error: 'MESSAGE_REQUIRED' })
        if (body.reply_to != null && !validReplyTo(body.reply_to)) return json(response, 400, { error: 'REPLY_TO_INVALID' })
        if (body.reply_quote != null && (body.reply_to == null || !validReplyQuote(body.reply_quote))) return json(response, 400, { error: 'REPLY_QUOTE_INVALID' })
        try {
          return json(response, 200, await roomMessenger.sendroommessage({
            from: 'user', room: roomId, message, images, targets: body.targets ?? null,
            // room-v2: who receives it (default / member / all / auto); omitted means the room's default recipient.
            ...(typeof body.mode === 'string' ? { mode: body.mode } : {}), ...(typeof body.targetBotId === 'string' ? { targetBotId: body.targetBotId } : {}),
            ...(body.reply_to != null ? { replyTo: body.reply_to } : {}), ...(body.reply_quote != null ? { replyQuote: body.reply_quote } : {}), ...origin.fields,
          }))
        } catch (error) {
          const refusal = originFailure(error)
          if (!refusal) throw error
          return json(response, refusal.status, { error: refusal.error, ...(refusal.message ? { message: refusal.message } : {}) })
        }
      }
    }

    const roomQueueMatch = url.pathname.match(/^\/api\/rooms\/([a-z0-9-]+)\/queue$/u)
    if (request.method === 'GET' && roomQueueMatch) {
      await rooms.refresh()
      if (!rooms.has(roomQueueMatch[1])) return json(response, 404, { error: 'ROOM_NOT_FOUND' })
      return json(response, 200, { items: withWorkingWord(await transport.queueItems({ roomId: roomQueueMatch[1] })) })
    }

    return false
  }
}
