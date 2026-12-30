import { AsyncLocalStorage } from 'node:async_hooks'
import { noteOperation } from '../loop-stall-log.mjs'
import { join } from 'node:path'
import { BellTeamMessenger } from '../messenger.mjs'
import { forwardConversationWriter } from '../conversation-writer.mjs'
import { ConversationStore } from '../conversation-store.mjs'
import { MessageAssets } from '../message-assets.mjs'
import { RoomRegistry } from '../room-registry.mjs'
import { RoomMessenger } from '../room-messenger.mjs'
import { requireRoomMember } from '../room-access.mjs'
import { SelfTurns, resyncLogAppender } from '../self-turns.mjs'
import { TurnReports, judgeOwnerReport } from '../turn-reports.mjs'
import { chooseRoomMember } from '../room-routing.mjs'
import { RoomFanIn } from '../room-fan-in.mjs'
import { ConversationNative } from './native.mjs'
import { ConversationBackground } from './background.mjs'
import { ConversationRouting } from './routing.mjs'
import { conversationHistoryPage, newestPage, roomRowPeer, recentTimeline, roomPreviewRow } from '../timeline-index.mjs'
import { readSelfTurnsState } from './restore.mjs'
import { CONVERSATION_STATE_COMPATIBILITY } from './state-compatibility.mjs'
import { validateConversationRequest, validateConversationControl } from './requests.mjs'
import { validateConversationResult, validateConversationControlResult } from './results.mjs'
import { validateConversationCallback, conversationCallbackFailureFields } from './callbacks.mjs'
import { validateConversationCallbackContext } from './requests.mjs'
import { validateConversationEffect, validateConversationEffectResult } from './effects.mjs'

const failure = code => Object.assign(new Error(code), { code, status: 503, outcome: 'not_accepted' })

export function createConversationDispatcher({ root, effect, event, trackBackground, diagnostic = async () => {}, fetcher = fetch }) {
  if ([effect, event, trackBackground].some(value => typeof value !== 'function')) throw failure('CONVERSATION_ADAPTER_REQUIRED')
  const contexts = new AsyncLocalStorage(), active = new Set(), bots = new Map()
  let generation, initializationStarted = false, initialized = false, accepting = false, exiting = false, quiesced = false, epoch = 0
  let writerSealed = false, writerQuiesced = false
  const writerPending = new Set(), writerScopes = new Map()
  const current = () => {
    const value = contexts.getStore()
    if (!value) throw failure('CONVERSATION_CONTEXT_REQUIRED')
    return value
  }
  const track = task => {
    active.add(task)
    task.then(() => active.delete(task), () => active.delete(task))
    return task
  }
  const write = (context, operation, entry = false) => {
    const key = context.operationId
    // An admitted callback's save continues on its original operation after the seal.
    if (writerSealed && (entry || !writerScopes.has(key))) throw failure('CONVERSATION_WRITER_SEALED')
    writerScopes.set(key, (writerScopes.get(key) ?? 0) + 1)
    const leave = () => {
      const count = writerScopes.get(key) - 1
      if (count) writerScopes.set(key, count)
      else writerScopes.delete(key)
    }
    let result
    try { result = operation() } catch (error) { leave(); throw error }
    // Caller timeout is not the reverse effect's actual terminal.
    const completion = Promise.allSettled([result, result?.completion])
    writerPending.add(completion)
    completion.then(() => { leave(); writerPending.delete(completion) })
    return result
  }
  const publish = (...args) => write(current().context, () => event(...args))
  const invoke = async (method, params, context = current().context) => {
    validateConversationEffect(method, params, context)
    // Completing an admitted save cannot issue another native action after retirement starts.
    if (writerSealed && ['execution.turn', 'execution.notify', 'execution.fork', 'execution.report', 'execution.reconcile', 'execution.closeLaunch'].includes(method))
      throw failure('CONVERSATION_WRITER_SEALED')
    const result = await write(context, () => effect(method, params, context))
    validateConversationEffectResult(method, result, params)
    return result
  }
  const replaceBots = snapshot => {
    bots.clear()
    for (const bot of snapshot) bots.set(bot.id, Object.freeze({ ...bot }))
  }
  bots.refresh = async () => replaceBots((await invoke('members.profiles.read', {})).bots)
  const background = new ConversationBackground({ effect: invoke, trackBackground })
  const routing = new ConversationRouting({ read: context => invoke('usage.routing.read', {}, context), fetcher })
  const native = new ConversationNative({ invoke, current, run: (state, operation) => contexts.run(state, operation),
    awaitStarted: context => background.awaitStarted(context) })
  const logPath = join(root, 'logs/direct-messages.jsonl'), store = new ConversationStore({ logPath, onCorruption: report => diagnostic(report),
    machineRow: async (botId, rowId) => (await invoke('machine.rowSource', { botId, rowId })).source,
    machineRecent: async (botId, since, limit) => (await invoke('machine.recentRows', { botId, since, limit })).rows })
  const rooms = new RoomRegistry({ roomsRoot: join(root, 'rooms'), bots, onCorruption: report => diagnostic(report) })
  const assets = new MessageAssets({ root, botsAssetsRoot: join(root, 'state/bots'),
    readImage: async (image, _maxBytes, leaseId) => Buffer.from((await invoke('runtime.image.read', { image, leaseId })).data, 'base64'),
    // forward.md "Forwarded images": an existing saved image is read by the parent inside the same save lease.
    readAsset: async ({ owner, file }, leaseId) => Buffer.from((await invoke('assets.read', { owner, file, leaseId })).data, 'base64'),
    saveAdmission: {
      beginSave: async owner => (await invoke('assets.beginSave', { owner })).leaseId,
      endSave: leaseId => invoke('assets.endSave', { leaseId }),
    } })
  const reportFailure = () => diagnostic({ code: 'CONVERSATION_BACKGROUND_FAILED' })
  const emit = async record => {
    const context = current().context
    // F11: a status/summary record only carries a delivery_id; the Bots are those of the delivery's saved rows (as the parent's watcher finds them), and only an unknown delivery means "read everything".
    const byDelivery = ['bellteam.delivery-status.v1', 'bellteam.delivery-summary.v1'].includes(record.schema) ? await store.rowsOf(record) : null
    await publish({ type: 'changed', topics: ['timeline'], all: byDelivery !== null && !byDelivery.length,
      botIds: [...new Set(byDelivery ? byDelivery.map(row => row.botId) : [record.bot, record.from, record.target]).values()].filter(id => bots.has(id)), roomIds: [] }, context)
    // The saved record is already visible to the Bot; a room log that fails to take it is reported, never a failed save.
    await fanIn.record(record, value => publish(value, context)).catch(() => diagnostic({ code: 'CONVERSATION_ROOM_FANIN_FAILED' }))
    if (record.schema === 'bellteam.direct-message.v1') {
      try { await invoke('usage.notify.direct', { deliveryId: record.delivery_id, from: record.from, target: record.target }) }
      catch { await diagnostic({ code: 'CONVERSATION_NOTIFICATION_FAILED' }) }
    }
  }
  const access = () => invoke('execution.assertAccess', {})
  // room-v2: a member's chat row is also written, once, into the unified log of every room the member is in.
  const fanIn = new RoomFanIn({ rooms, bots, rowsOf: record => store.rowsOf(record) })
  const afterTurn = turn => {
    const state = current()
    if (state.inlineReport) return reports.check(turn)
    const child = { ...state }
    const task = write(state.context, () => background.start(async () => {
      child.source = state.source ?? await invoke('execution.observation.source', { target: turn.botId })
      return child.source
    }, state.context, () => contexts.run(child, () => reports.check(turn))))
    task.catch(reportFailure).catch(() => {})
    return task
  }
  const forwardSource = ({ kind, id, messageId }) => kind === 'bot' ? store.forwardSource(id, messageId) : rooms.forwardSource(id, messageId)
  const messenger = new BellTeamMessenger({ bots, transport: native, logPath, store, assets, forwardSource,
    failureFields: conversationCallbackFailureFields,
    admitWork: () => () => {}, requireAccess: access, onMessage: record => emit(record), onTurnEnd: afterTurn })
  forwardConversationWriter(messenger, record => invoke('direct.log.append', { record }))
  for (const method of ['prepareUserTurn', 'finishUserTurn']) {
    const operation = messenger[method].bind(messenger)
    messenger[method] = (...args) => write(current().context, () => operation(...args))
  }
  const reports = new TurnReports({ bots, store, transport: native,
    appendInterimWords: (...args) => messenger.appendInterimWords(...args),
    notifyReport: (...args) => native.report(...args),
    enabled: async () => {
      try { await access() }
      catch (error) { if (current().context.actor?.kind === 'observer' && error.code === 'AI_GLOBAL_PAUSED') return false; throw error }
      return routing.withRouting(current().context, value => value.enabled)
    },
    judge: value => routing.withRouting(current().context, config => judgeOwnerReport({ ...value, apiKey: config.apiKey, fetcher: config.fetcher })),
  })
  // An Owner post is a direct turn to each recipient; a scheduler post is a direct message (see userPost below).
  const roomMessenger = new RoomMessenger({ rooms, bots, requireAccess: access,
    send: ({ from, ...input }) => from === 'scheduler' ? messenger.sendmessage({ from, ...input }) : userPost('user.post', input, 'saved'),
    automaticRouting: () => routing.withRouting(current().context, value => value.enabled),
    chooseMember: value => routing.withRouting(current().context, config => chooseRoomMember({ ...value, apiKey: config.apiKey, fetcher: config.fetcher })) })
  const selfTurns = new SelfTurns({ bots, statePath: join(root, 'logs/self-turns.json'), log: resyncLogAppender(join(root, 'logs/self-turns-resync.jsonl')),
    observer: {
      snapshot: async () => (await invoke('runtime.observer.snapshot', {})).projects.map(({ botId, scope, projectBytes }) => ({ id: botId, project: scope, projectBytes })),
      check: request => invoke('runtime.observer.check', request),
      read: request => invoke('runtime.observer.read', request),
    },
    shown: botId => invoke('execution.shown.read', { botId }),
    consumeShown: (botId, shown) => invoke('execution.shown.consume', { botId, shownId: shown.shownId }),
    appendAnswer: (botId, groupId, text) => messenger.appendInterimWords(botId, groupId, [{ text, kind: 'answer' }]),
    afterTurn, report: (_message, { reason, target } = {}) => { void Promise.resolve(diagnostic({ code: 'CONVERSATION_OBSERVATION_FAILED', reason: reason ?? 'OBSERVATION_FAILED', ...(target ? { target } : {}) })).catch(() => {}) } })

  function assertContext(context) {
    if (!initialized || exiting || context.generation !== generation) throw failure('CONVERSATION_UNAVAILABLE')
  }
  function validateRequest(method, params, context) {
    validateConversationRequest(method, params, context)
    assertContext(context)
    if (writerSealed) throw failure('CONVERSATION_WRITER_SEALED')
    if (!accepting && !context.continuation) throw failure('CONVERSATION_UNAVAILABLE')
  }
  function validateCallback(method, params, context) {
    if (writerSealed) throw failure('CONVERSATION_WRITER_SEALED')
    if (method === 'display.words') { validateConversationRequest(method, params, context); assertContext(context); return }
    validateConversationCallback(method, params)
    validateConversationCallbackContext(method, context)
    assertContext(context)
  }
  const authorizeRoom = roomId => {
    const actor = current().context.actor
    if (actor.kind !== 'bot') return rooms.require(roomId)
    return requireRoomMember(rooms, roomId, actor.botId)
  }
  const changedRooms = async value => {
    await publish({ type: 'changed', topics: ['rooms', 'schedules', 'timeline'], botIds: [], roomIds: [], all: true }, current().context)
    return value
  }
  function history(items) {
    let offset = 0, finished = false
    const done = Promise.withResolvers()
    track(done.promise)
    const finish = () => { if (!finished) { finished = true; done.resolve() } }
    return {
      [Symbol.asyncIterator]() { return this },
      async next() { if (finished || offset === items.length) { finish(); return { done: true } }; return { done: false, value: items[offset++] } },
      async return() { finish(); return { done: true } },
      async throw(error) { finish(); throw error },
    }
  }
  // The Owner's direct turn to one Bot: the direct chat `user.post` / `user.turn` answer, also used by a room post for each recipient.
  function userPost(method, params, early = 'accepted') {
    const state = current(), completion = messenger.userTurn(params)
    state.userSaved = track(completion.then(async result => { await background.awaitStarted(state.context); return result }))
    state.userSaved.catch(() => {})
    return method === 'user.turn' ? completion : completion[early]
  }
  function execute(method, params) {
    noteOperation(method, params)
    const actor = current().context.actor
    if (actor.kind === 'bot' && ['direct.post', 'fork.ask', 'room.post'].includes(method) && params.from !== actor.botId)
      throw Object.assign(new Error('CONVERSATION_SENDER_FORBIDDEN'), { status: 403 })
    if (actor.kind === 'bot' && ['assets.save', 'assets.saveAll'].includes(method) && params.owner !== actor.botId)
      throw Object.assign(new Error('CONVERSATION_ASSET_OWNER_FORBIDDEN'), { status: 403 })
    if (['onboarding', 'usage'].includes(actor.kind) && params.target !== actor.botId)
      throw Object.assign(new Error('CONVERSATION_TARGET_FORBIDDEN'), { status: 403 })
    switch (method) {
      case 'rooms.list': return { rooms: [...rooms.values()].filter(room => actor.kind !== 'bot' || room.memberIds.includes(actor.botId)) }
      case 'room.read': return { room: authorizeRoom(params.roomId) }
      case 'room.authorize': return { room: authorizeRoom(params.roomId) }
      case 'room.create':
        if (actor.kind === 'bot' && !params.memberIds.includes(actor.botId)) throw new Error('ROOM_MEMBER_REQUIRED')
        return rooms.create(params).then(room => changedRooms({ room }))
      case 'room.update': authorizeRoom(params.roomId); return rooms.update(params.roomId, params.changes).then(room => changedRooms({ room }))
      case 'room.remove': authorizeRoom(params.roomId); return rooms.remove(params.roomId).then(() => changedRooms({ removed: params.roomId }))
      case 'room.invite': case 'room.leave': {
        if (!bots.has(params.botId)) throw new Error(`BOT_NOT_FOUND: ${params.botId}`)
        const room = rooms.require(params.roomId), leaving = method === 'room.leave'
        return rooms.update(room.id, { memberIds: leaving ? room.memberIds.filter(id => id !== params.botId) : [...new Set([...room.memberIds, params.botId])] }).then(room => changedRooms({ room }))
      }
      case 'room.schedules.list': authorizeRoom(params.roomId); return rooms.listSchedules(params.roomId).then(schedules => ({ schedules }))
      case 'room.schedules.set': authorizeRoom(params.roomId); return rooms.setSchedule(params.roomId, params.schedule).then(schedule => changedRooms({ schedule }))
      case 'room.schedules.remove': authorizeRoom(params.roomId); return rooms.removeSchedule(params.roomId, params.scheduleId).then(() => changedRooms({ removed: params.scheduleId }))
      case 'room.schedules.claimDue': case 'room.schedules.skipDue': return rooms[method.endsWith('claimDue') ? 'claimDue' : 'skipDue'](params)
        .then(value => value === null ? null : changedRooms(value))
      case 'member.removeFromRooms': return rooms.removeBot(params.botId).then(() => changedRooms({ removed: params.botId }))
      case 'history.listMessages':
        if (!bots.has(params.botId)) throw new Error(`BOT_NOT_FOUND: ${params.botId}`)
        return store.timeline(params.botId).then(history)
      case 'history.listRoomMessages': authorizeRoom(params.roomId); return rooms.messages(params.roomId).then(history)
      case 'history.workInput': {
        if (!bots.has(params.botId)) return null
        // room-v2: a room has no deliveries of its own; a room context has no work input.
        if (params.context === 'room') return null
        return store.workInput(params)
      }
      case 'history.deliveryAnchor': {
        if (current().context.actor.botId !== params.target) throw Object.assign(failure('CONVERSATION_ACTOR_INVALID'), { status: 403 })
        if (!bots.has(params.target)) throw new Error(`BOT_NOT_FOUND: ${params.target}`)
        if (params.context === 'room') return null
        return store.deliveryAnchor(params)
      }
      case 'history.page': {
        let base
        if (params.kind === 'room-list' || params.kind === 'room-source') {
          authorizeRoom(params.id)
          const query = Object.fromEntries(Object.entries(params.query).filter(([, value]) => value !== null))
          const reply = (items, has_more) => history([{ items: items.map(item => ({ source: 0, item })), has_more }])
          if (params.kind === 'room-source') return rooms.forwardSource(params.id, query.id).then(source => reply(source ? [source] : [], false))
          return rooms.messageView(params.id).then(index => {
            const page = newestPage(index, { ...query, limit: query.limit && Number(query.limit) }, roomRowPeer)
            return reply(page.items, page.has_more)
          })
        }
        if (params.kind === 'rooms') { authorizeRoom(params.id); base = rooms.messageView(params.id) }
        else {
          if (!bots.has(params.id)) throw new Error(`BOT_NOT_FOUND: ${params.id}`)
          base = store.timelineView(params.id, params.query.seat ?? undefined)
        }
        return base.then(index => history([conversationHistoryPage(index, params)]))
      }
      case 'history.recentBatch': {
        for (const botId of params.botIds) if (!bots.has(botId)) throw new Error(`BOT_NOT_FOUND: ${botId}`)
        return store.timelineViews(params.botIds).then(views => history(params.botIds.map(botId => ({ botId, message: views.get(botId).at(-1) ?? null }))))
      }
      // GET /api/rooms: only each room's newest chat row crosses to the parent, never the whole log (a room list read 34-50 s of history).
      case 'history.recentRooms': {
        for (const roomId of params.roomIds) authorizeRoom(roomId)
        return (async () => {
          const rows = []
          for (const roomId of params.roomIds) rows.push({ roomId, message: recentTimeline([await rooms.messageView(roomId)], roomPreviewRow) })
          return history(rows)
        })()
      }
      // 一覧の直近表示は最後の1件だけを使う。全履歴を親へ送ると、メンバー数に比例して一覧が遅くなる。
      case 'history.recent': {
        if (!bots.has(params.botId)) throw new Error(`BOT_NOT_FOUND: ${params.botId}`)
        return store.timelineView(params.botId).then(index => ({ message: index.length ? index.at(-1) : null }))
      }
      case 'direct.post': return messenger.sendmessage(params)
      case 'fork.ask': return messenger.askReadonly(params)
      case 'fork.sweep': return messenger.sweepForkNotices()
      case 'user.post': case 'user.turn': return userPost(method, params)
      case 'room.post': return roomMessenger.sendroommessage(params)
      case 'room.route': return roomMessenger.route(params)
      case 'assets.save': return assets.save(params)
      case 'assets.saveAll': return assets.saveAll(params)
      case 'delivery.resume': return messenger.resumeDelivery(params.deliveryId, params.target)
      case 'delivery.closeLaunch': return messenger.closeDeliveryLaunch(params.deliveryId, params.target).then(({ closed, ...result }) => ({ ...result, closureId: closed.closureId }))
      case 'call.receive': return messenger.receiveCallBridge(params)
      case 'observation.poll': return selfTurns.poll().then(() => ({ applied: true }))
      case 'display.words':
        if (!bots.has(params.botId)) throw new Error(`BOT_NOT_FOUND: ${params.botId}`)
        return messenger.appendInterimWords(params.botId, params.groupId, params.words).then(() => ({ applied: true }))
      default: throw failure('CONVERSATION_INPUT_INVALID')
    }
  }
  function dispatch(method, params, context) {
    validateConversationRequest(method, params, context)
    assertContext(context)
    const accepted = method === 'user.turn' ? Promise.withResolvers() : null
    accepted?.promise.catch(() => {})
    const perform = async () => {
      await bots.refresh()
      if (method.startsWith('room') || ['history.listRoomMessages', 'member.removeFromRooms'].includes(method)
        || method === 'history.recentRooms'
        || method === 'history.page' && params.kind !== 'bots'
        || ['history.deliveryAnchor', 'history.workInput'].includes(method) && params.context === 'room') await rooms.refresh()
      const result = execute(method, params)
      if (accepted) Promise.resolve(result.accepted).then(value => { validateConversationResult('user.post', value); accepted.resolve(value) }, accepted.reject).catch(accepted.reject)
      const value = await result
      await background.awaitStarted(context)
      validateConversationResult(method, value)
      return value
    }
    const task = track(contexts.run({ context }, () => ['user.post', 'user.turn'].includes(method)
      ? perform() : write(context, perform, true)))
    if (accepted) { task.catch(accepted.reject); task.accepted = accepted.promise }
    return task
  }
  const drain = async () => {
    do {
      await Promise.allSettled([...active])
      await background.drain()
      await native.drain()
    } while (active.size || background.snapshot().pending || native.snapshot().deliveries)
  }
  async function control(method, params, context) {
    validateConversationControl(method, params, context)
    let value
    if (method === 'initialize') {
      if (initializationStarted || exiting) throw failure('CONVERSATION_ALREADY_INITIALIZED')
      initializationStarted = true; generation = params.generation
      replaceBots(params.bots)
      if (params.mode === 'restore') { await rooms.restore(); selfTurns.state = await readSelfTurnsState(selfTurns.statePath) }
      else { await rooms.initialize(); await selfTurns.initialize() }
      await assets.initialize()
      initialized = true
      value = { stateCompatibility: CONVERSATION_STATE_COMPATIBILITY }
    } else {
      assertContext(context)
      if (writerSealed && !['quiesceWriter', 'exitWriter'].includes(method)) throw failure('CONVERSATION_WRITER_SEALED')
      if (method === 'quiesceWriter') {
        accepting = false; writerSealed = true; epoch++
        while (writerPending.size) await Promise.all([...writerPending])
        writerQuiesced = true; value = { writerQuiesced: true }
      } else if (method === 'exitWriter') {
        if (!writerSealed || !writerQuiesced || writerPending.size) throw failure('CONVERSATION_WRITER_NOT_QUIESCED')
        exiting = true; value = { writerClosed: true }
      } else if (method === 'routing.changed') value = routing.changed(params)
      else if (method === 'resume') { epoch++; accepting = true; quiesced = false; value = { resumed: true } }
      else if (method === 'quiesce') {
        accepting = false
        const currentEpoch = ++epoch
        await drain()
        if (currentEpoch !== epoch || accepting) throw failure('CONVERSATION_QUIESCE_SUPERSEDED')
        quiesced = true; value = { quiesced: true }
      } else {
        if (!quiesced || active.size || background.snapshot().pending || native.snapshot().deliveries) throw failure('CONVERSATION_NOT_QUIESCED')
        exiting = true; value = { closed: true }
      }
    }
    validateConversationControlResult(method, value)
    return value
  }
  return { validateRequest, dispatch, validateCallback,
    dispatchCallback: (method, params, context) => { validateCallback(method, params, context); return method === 'display.words'
      ? dispatch(method, params, context) : track(write(context, () => native.dispatchCallback(method, params, context), true)) },
    releaseDelivery: binding => native.releaseDelivery(binding), control,
    disconnect: async () => { accepting = false; exiting = true; epoch++; native.disconnect(failure('CONVERSATION_DISCONNECTED')); await drain() },
  }
}
