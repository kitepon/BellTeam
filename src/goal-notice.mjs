// change-notices.md section 1b: a turn end says that a goal a screen saw active has changed.
import { goalStatus } from './bot-goals.mjs'

const fingerprint = snapshot => JSON.stringify([snapshot.availability, snapshot.goal ?? null])
const active = snapshot => Boolean(snapshot.goal) && goalStatus(snapshot.goal) === 'active'

export function watchGoals({ goals, transport, bots, notify, reportError = () => {} }) {
  const watched = new Map(), turns = new Map()
  // A later read never overwrites the fingerprint: one device's read must not suppress the notice for the others.
  const record = snapshot => {
    if (active(snapshot) && !watched.has(snapshot.botId)) watched.set(snapshot.botId, fingerprint(snapshot))
    return snapshot
  }
  const ended = async botId => {
    const bot = bots.get(botId)
    if (!bot) return void watched.delete(botId)
    const snapshot = await goals.inspect(bot)
    const idle = snapshot.availability === 'unavailable' && snapshot.reason === 'seat_idle'
    if (snapshot.availability === 'unavailable' && !idle) return
    const next = idle ? 'seat_idle' : fingerprint(snapshot)
    if (watched.get(botId) === next) return
    notify({ type: 'goals', botId })
    if (idle || active(snapshot)) watched.set(botId, next)
    else watched.delete(botId)
  }
  const unsubscribe = transport.watchCurrentTurn?.(({ botId, state, turnId }) => {
    const last = turns.get(botId)
    turns.set(botId, { state, turnId })
    if (last?.state !== 'working' || state === 'working' && turnId === last.turnId || !watched.has(botId)) return
    void ended(botId).catch(reportError)
  })
  return {
    inspect: async (...args) => record(await goals.inspect(...args)),
    list: async (...args) => { const list = await goals.list(...args); list.forEach(record); return list },
    mutate: async (...args) => { const result = await goals.mutate(...args); record(result.snapshot); return result },
    source: goals,
    close: () => unsubscribe?.(),
  }
}
