import { json, readJson } from '../http-response.mjs'

// shortcut: room targets stay as inert compatibility until the shipped clients stop offering them (Apple/Windows read them); then delete.
export function createScheduleApi({ bots, rooms, scheduler }) {
  return async (request, response, url) => {
    if (request.method === 'GET' && url.pathname === '/api/schedules') {
      await rooms?.refresh?.()
      const sources = []
      // One members read for every Bot; a Bot it leaves out is read alone, so its error is reported as before.
      const listed = new Map((await bots.listAllSchedules?.() ?? []).map(item => [item.id, item.schedules]))
      for (const profile of bots.values()) {
        sources.push({ kind: 'bot', id: profile.id, name: profile.displayName ?? profile.name ?? profile.id,
          schedules: listed.get(profile.id) ?? await bots.listSchedules(profile.id) })
      }
      for (const room of rooms?.values() ?? []) sources.push({ kind: 'room', id: room.id, name: room.displayName ?? room.name ?? room.id, schedules: [] })
      return json(response, 200, { sources })
    }
    const roomSchedules = url.pathname.match(/^\/api\/rooms\/([a-z0-9-]+)\/schedules(?:\/[^/]+)*$/u)
    if (roomSchedules) {
      await rooms?.refresh?.()
      if (!rooms?.has(roomSchedules[1])) return json(response, 404, { error: 'ROOM_NOT_FOUND' })
      if (request.method === 'GET' && url.pathname.endsWith('/schedules')) return json(response, 200, { schedules: [] })
      return json(response, 410, { error: 'ROOM_SCHEDULES_RETIRED' })
    }
    const scheduleRunMatch = url.pathname.match(/^\/api\/bots\/([a-z0-9-]+)\/schedules\/([^/]+)\/run$/u)
    if (request.method === 'POST' && scheduleRunMatch) {
      if (!scheduler) return json(response, 503, { error: 'SCHEDULER_UNAVAILABLE' })
      const [, ownerId, scheduleId] = scheduleRunMatch
      const ran = await scheduler.runBotSchedule(ownerId, decodeURIComponent(scheduleId))
      return json(response, 202, { ran: ran.id })
    }

    const scheduleMatch = url.pathname.match(/^\/api\/bots\/([a-z0-9-]+)\/schedules(?:\/([^/]+))?$/u)
    if (scheduleMatch) {
      const botId = scheduleMatch[1]
      const scheduleId = scheduleMatch[2]
      if (!bots.has(botId)) return json(response, 404, { error: 'BOT_NOT_FOUND' })
      if (request.method === 'GET' && !scheduleId)
        return json(response, 200, { schedules: await bots.listSchedules(botId) })
      if (request.method === 'POST' && !scheduleId) {
        const schedule = await bots.setSchedule(botId, await readJson(request))
        return json(response, 201, { schedule })
      }
      if (request.method === 'PUT' && scheduleId) {
        const input = { ...await readJson(request), id: decodeURIComponent(scheduleId) }
        const existing = (await bots.listSchedules(botId)).find(schedule => schedule.id === input.id)
        if (existing?.kind === 'after_turn' && input.kind !== 'after_turn')
          return json(response, 409, { error: 'SCHEDULE_AFTER_TURN_REPLACE_REQUIRED', message: 'ターン終了後の予定は時刻指定へ変更できません。元の予定を残しました。時刻指定にする場合は削除して作り直してください。' })
        const schedule = await bots.setSchedule(botId, input)
        return json(response, 200, { schedule })
      }
      if (request.method === 'DELETE' && scheduleId) {
        await bots.removeSchedule(botId, decodeURIComponent(scheduleId), { removedBy: 'owner' })
        response.writeHead(204)
        return response.end()
      }
    }

    return false
  }
}
