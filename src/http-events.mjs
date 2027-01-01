// 会話の知らせ（SSE）を黙らせない間隔。
export const EVENT_KEEPALIVE_MS = 25000
// 一つの変更で複数の監視が続けて鳴る。この間の知らせは1件にまとめる。
export const MESSAGE_EVENT_WINDOW_MS = 50
// Update Center texts follow each subscriber's Accept-Language (update-center-messages.mjs); other topics carry no localized text.
import { localizeUpdateJson } from './update-center-messages.mjs'

export function createMessageEvents({ store, secretRequests, ownerQuestions, machineStream = null, seatApprovals = null, browserRuntime = null, rooms, bots, transport, aiControl, updateCenter, eventKeepalive, messageEventWindow }) {
  const subscribers = new Set(), languages = new WeakMap()
  let closeWatch = null
  let pendingNotify = null
  let updateRead = null, updatePending = false
  const connect = (request, response) => {
    if (request.destroyed || response.destroyed) return
    response.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
    })
    response.write('event: ready\ndata: {}\n\n')
    subscribers.add(response)
    languages.set(response, request.headers?.['accept-language'])
    // 知らせの無い間も流れを止めない。アプリ（URLSessionの既定60秒）や途中の中継が、黙った接続を時間切れにするため。
    const keepalive = setInterval(() => response.write(': keepalive\n\n'), eventKeepalive)
    request.on('close', () => {
      clearInterval(keepalive)
      subscribers.delete(response)
    })
  }
  const writeEvent = data => {
    const texts = new Map()
    for (const subscriber of subscribers) if (!subscriber.writableEnded) {
      const language = data.type === 'updates' ? languages.get(subscriber) : undefined
      if (!texts.has(language)) texts.set(language, JSON.stringify(language === undefined ? data : localizeUpdateJson(data, language)))
      subscriber.write(`event: messages\ndata: ${texts.get(language)}\n\n`)
    }
  }
  const notifyNow = data => writeEvent({ at: new Date().toISOString(), topics: data.type ? [data.type] : [], botIds: [], roomIds: [], ...data, all: typeof data.all === 'boolean' ? data.all : true })
  const startMessageWatch = async () => {
    if (closeWatch) return
    const knownTopics = new Set(['timeline', 'queue', 'bots', 'rooms', 'owner', 'settings', 'requests', 'questions', 'ai-control', 'setup', 'schedules', 'seat_approvals', 'job-titles', 'browser'])
    let changes = null
    const notify = change => {
      changes ??= { all: false, topics: new Set(), botIds: new Set(), roomIds: new Set() }
      if (!change || typeof change.all !== 'boolean' || !Array.isArray(change.topics) || !change.topics.length
        || !Array.isArray(change.botIds) || !Array.isArray(change.roomIds)) changes.all = true
      else {
        changes.all ||= change.all
        for (const raw of change.topics) {
          // The account registry change is shown on the settings card; clients know only 'settings'.
          const topic = raw === 'accounts' ? 'settings' : raw
          if (!knownTopics.has(topic)) changes.all = true
          else changes.topics.add(topic)
        }
        for (const name of ['botIds', 'roomIds']) for (const id of change[name]) {
          if (typeof id !== 'string' || !id) changes.all = true
          else changes[name].add(id)
        }
        if (change.topics.some(topic => ['timeline', 'queue', 'requests', 'questions', 'schedules', 'seat_approvals'].includes(topic))
          && !change.botIds.length && !change.roomIds.length) changes.all = true
      }
      if (pendingNotify) return
      pendingNotify = setTimeout(() => {
        pendingNotify = null
        const current = changes; changes = null
        writeEvent({ at: new Date().toISOString(), all: current.all, topics: [...current.topics], botIds: [...current.botIds], roomIds: [...current.roomIds] })
      }, messageEventWindow)
    }
    const stops = []
    try {
      stops.push(await store.watch(notify))
      if (secretRequests) stops.push(secretRequests.watch(notify))
      if (ownerQuestions) stops.push(ownerQuestions.watch(notify))
      if (machineStream) stops.push(machineStream.watch(notify))
      if (seatApprovals) stops.push(seatApprovals.watch(notify))
      if (browserRuntime) stops.push(browserRuntime.watch(notify))
      if (rooms?.watch) stops.push(await rooms.watch(notify))
      if (bots?.watch) stops.push(bots.watch(notify))
      if (transport?.watchQueue) stops.push(transport.watchQueue(notify))
      if (updateCenter) {
        // 実処理の終了時も通知し、同じjobsの裏で変わるidle capabilityを画面へ再取得させる。
        // all:true で流すと端末が全体を読み直し、その読取りが更新センターの変更をまた鳴らして洪水になる（2026-11-07）。
        let lastUpdates = null, operationCompleted = false
        const publishUpdates = (data, completed) => {
          const body = JSON.stringify(data)
          if (!completed && body === lastUpdates) return
          lastUpdates = body
          writeEvent({ at: new Date().toISOString(), topics: ['updates'], botIds: [], roomIds: [], type: 'updates', ...data, all: false })
        }
        const notifyUpdates = change => {
          if (!subscribers.size) return
          operationCompleted ||= change?.operationCompleted === true
          updatePending = true
          if (updateRead) return
          updatePending = false
          const completed = operationCompleted; operationCompleted = false
          updateRead = Promise.resolve().then(() => updateCenter.jobs?.()).then(value => publishUpdates({ ...value }, completed), error => {
            const code = error.code ?? 'UPDATE_JOB_READ_FAILED'
            publishUpdates({ error: { code, message: error.reason ?? code,
              ...(error.path ? { path: error.path } : {}), ...(error.reason ? { reason: error.reason } : {}) } }, completed)
          }).finally(() => { updateRead = null; if (updatePending) notifyUpdates() })
        }
        stops.push(updateCenter.watch(notifyUpdates))
      }
      if (aiControl) stops.push(aiControl.watch(() => notifyNow({ type: 'ai-control' })))
      closeWatch = () => closeMessageWatches(stops)
    } catch (error) {
      clearTimeout(pendingNotify)
      pendingNotify = null
      try { closeMessageWatches(stops) }
      catch (cleanupError) { throw new AggregateError([error, cleanupError], 'MESSAGE_WATCH_START_FAILED') }
      throw error
    }
  }
  const stopWatching = () => {
    try { closeWatch?.() }
    finally {
      closeWatch = null
      updatePending = false
      clearTimeout(pendingNotify)
      pendingNotify = null
    }
  }
  const hasSubscribers = () => {
    for (const subscriber of subscribers) if (!subscriber.writableEnded && !subscriber.destroyed) return true
    return false
  }
  const endConnections = () => {
    for (const subscriber of subscribers) subscriber.end()
  }
  return { connect, notify: notifyNow, hasSubscribers, startMessageWatch, stopWatching, endConnections }
}

function closeMessageWatches(stops) {
  const errors = []
  for (const stop of stops) {
    try { stop() } catch (error) { errors.push(error) }
  }
  if (errors.length) throw new AggregateError(errors, 'MESSAGE_WATCH_CLOSE_FAILED')
}
