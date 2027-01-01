import { TimelineIndex } from './timeline-index.mjs'
import { readConversationJson } from './conversation-streams.mjs'
import { validateConversationPageRows, validateConversationRecentRows, validateConversationResult } from './conversation/results.mjs'

const images = input => input.images ?? (input.image ? [input.image] : [])
const inherit = (promise, original) => {
  for (const key of ['accepted', 'completion']) if (Object.hasOwn(original, key)) promise[key] = original[key]
  return promise
}
const pick = (value, keys) => Object.fromEntries(keys.filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]]))

// Synchronous Room reads are display projections; refresh/read perform the authenticated fresh RPC.
export function createConversationFacade({ getController, context, memberScoped = () => false, admit = (_method, _options, start) => start() }) {
  let projection = new Map()
  const freeze = room => Object.freeze({ ...room, memberIds: Object.freeze([...room.memberIds]) })
  const invoke = (method, params, options, map, callback = false, chunks = null) => {
    const start = () => {
      const captured = context(method, options)
      if (chunks) captured.onChunk = async chunk => { chunks.push(chunk) }
      return getController()[callback ? 'callback' : 'request'](method, params, captured)
    }
    let attempt
    // admit starts at once, or after a members exchange for a fresh call (members-admission.md a127).
    try { attempt = admit(method, options, start) } catch (error) {
      attempt = Promise.reject(error); attempt.catch(() => {}); attempt.completion = attempt
      if (method === 'user.turn') attempt.accepted = attempt
    }
    return map ? inherit(attempt.then(map), attempt) : attempt
  }
  const remember = room => {
    const copy = freeze(room)
    projection.set(copy.id, copy)
    return copy
  }
  const readRoom = (method, params, options) => invoke(method, params, options, value => remember(value.room))
  const history = (method, params, options) => {
    const chunks = []
    return invoke(method, params, options, async value => {
      if (value?.[Symbol.asyncIterator]) { const rows = []; for await (const row of value) rows.push(row); return rows }
      return readConversationJson(chunks, Infinity)
    }, false, chunks)
  }
  const rooms = {
    get: id => projection.get(id), has: id => projection.has(id), values: () => projection.values(),
    keys: () => projection.keys(), entries: () => projection.entries(), [Symbol.iterator]: () => projection.entries(),
    refresh: options => {
      // A Bot actor's rooms.list holds only its member rooms: it upserts them and never shrinks the shared Owner-wide projection.
      const scoped = memberScoped()
      return invoke('rooms.list', {}, options, value => {
        projection = new Map([...(scoped ? projection : []), ...value.rooms.map(room => [room.id, freeze(room)])])
        return rooms
      })
    },
    read: (roomId, options) => readRoom('room.read', { roomId }, options),
    require: id => { const room = projection.get(id); if (!room) throw new Error(`ROOM_NOT_FOUND: ${id}`); return room },
    create: (input, options) => readRoom('room.create', pick(input, ['name', 'purpose', 'memberIds', 'defaultBotId', 'avatar']), options),
    // An old client may still send the removed representativeId: dropped here, never an error.
    // avatar: "" and null both clear the room's own avatar (the room then shows its default recipient's); the stored value is "".
    update: (roomId, { representativeId: _gone, ...changes }, options) => readRoom('room.update', { roomId, changes: changes.avatar === null ? { ...changes, avatar: '' } : changes }, options),
    invite: (roomId, botId, options) => readRoom('room.invite', { roomId, botId }, options),
    leave: (roomId, botId, options) => readRoom('room.leave', { roomId, botId }, options),
    remove: (roomId, options) => invoke('room.remove', { roomId }, options, () => { projection.delete(roomId) }),
    removeBot: (botId, options) => invoke('member.removeFromRooms', { botId }, options, () => { projection.clear() }),
    listSchedules: (roomId, options) => invoke('room.schedules.list', { roomId }, options, value => value.schedules),
    setSchedule: (roomId, schedule, options) => invoke('room.schedules.set', { roomId, schedule }, options, value => value.schedule),
    removeSchedule: (roomId, scheduleId, options) => invoke('room.schedules.remove', { roomId, scheduleId }, options, () => {}),
    claimDue: (input, options) => invoke('room.schedules.claimDue', input, options),
    skipDue: (input, options) => invoke('room.schedules.skipDue', input, options),
    messages: (roomId, options) => history('history.listRoomMessages', { roomId }, options),
    // GET /api/rooms: one child request returns each room's newest chat row only; back as one-row TimelineIndex per room.
    recentViews: (roomIds, options) => {
      const attempt = history('history.recentRooms', { roomIds }, options)
      return inherit(attempt.then(async rows => {
        const result = validateConversationRecentRows(rows, roomIds, 'roomId')
        await attempt.completion
        return new Map(result.map(({ roomId, message }) => [roomId, new TimelineIndex(message ? [message] : [])]))
      }), attempt)
    },
    messageView: (roomId, options) => { const attempt = rooms.messages(roomId, options); return inherit(attempt.then(rows => new TimelineIndex(rows)), attempt) },
  }
  Object.defineProperty(rooms, 'size', { get: () => projection.size })
  const store = {
    workInput: (input, options) => invoke('history.workInput', input, options, value => {
      validateConversationResult('history.workInput', value)
      if (value !== null && Object.keys(input).some(key => value[key] !== input[key]))
        throw Object.assign(new Error('CONVERSATION_RESULT_INVALID'), { code: 'CONVERSATION_RESULT_INVALID' })
      return value
    }),
    deliveryAnchor: (input, options) => invoke('history.deliveryAnchor', input, options, value => {
      validateConversationResult('history.deliveryAnchor', value)
      if (value !== null && ['deliveryId', 'target', 'context', 'contextId'].some(key => value[key] !== input[key]))
        throw Object.assign(new Error('CONVERSATION_RESULT_INVALID'), { code: 'CONVERSATION_RESULT_INVALID' })
      return value
    }),
    recentViews: (botIds, options) => {
      const attempt = history('history.recentBatch', { botIds }, options)
      return inherit(attempt.then(async rows => {
        const result = validateConversationRecentRows(rows, botIds)
        await attempt.completion
        return new Map(result.map(({ botId, message }) => [botId, new TimelineIndex(message ? [message] : [])]))
      }), attempt)
    },
    messagePage: (input, options) => {
      const attempt = history('history.page', input, options)
      return inherit(attempt.then(async rows => {
        const page = validateConversationPageRows(rows, input.cards, Array.isArray(input.query?.ids))
        await attempt.completion
        return page
      }), attempt)
    },
    timeline: (botId, options) => history('history.listMessages', { botId }, options),
    timelineView: (botId, options) => { const attempt = store.timeline(botId, options); return inherit(attempt.then(rows => new TimelineIndex(rows)), attempt) },
    timelineViews: async (botIds, options) => {
      const entries = []
      for (const id of botIds) {
        const attempt = store.timelineView(id, options)
        entries.push([id, await attempt])
        await attempt.completion
      }
      return new Map(entries)
    },
  }
  const user = (method, input, options) => invoke(method, { target: input.target, message: input.message, images: images(input),
    ...pick(input, ['recordUser', 'cloneId', 'replyTo', 'replyQuote', 'forward', 'share', 'files']) }, options)
  const messenger = {
    enqueueUserTurn: (input, options) => user('user.post', input, options),
    userTurn: (input, options) => user('user.turn', input, options),
    sendmessage: (input, options) => input.from === 'user' ? user('user.post', input, options)
      : invoke('direct.post', { from: input.from, target: input.target, message: input.message, images: images(input), ...pick(input, ['askerSeat']) }, options),
    askReadonly: (input, options) => invoke('fork.ask', { from: input.from, target: input.target, message: input.message, ...pick(input, ['askerSeat']) }, options),
    receiveCallBridge: (input, options) => invoke('call.receive', input, options),
    resumeDelivery: (deliveryId, target, options) => invoke('delivery.resume', { deliveryId, target }, options),
    closeDeliveryLaunch: (deliveryId, target, options) => invoke('delivery.closeLaunch', { deliveryId, target }, options,
      ({ closureId, ...result }) => ({ ...result, closed: { closureId } })),
    appendInterimWords: (botId, groupId, words, options) => invoke('display.words', { botId, groupId, words }, options, undefined, true),
  }
  return { rooms, store, messenger,
    roomMessenger: { route: (input, options) => invoke('room.route', { from: input.from, room: input.room, message: input.message, ...pick(input, ['mode', 'targetBotId', 'targets']) }, options),
      sendroommessage: (input, options) =>
      invoke('room.post', { from: input.from, room: input.room, message: input.message, images: images(input), ...pick(input, ['mode', 'targetBotId', 'targets', 'replyTo', 'replyQuote', 'forward', 'share', 'files']) }, options) },
    assets: { save: (input, options) => invoke('assets.save', input, options), saveAll: (input, options) => invoke('assets.saveAll', input, options) },
    selfTurns: { poll: options => invoke('observation.poll', {}, options) },
    sweepForks: options => invoke('fork.sweep', {}, options),
  }
}
