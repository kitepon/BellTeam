// read-light.md D6: which 5 s tick runs the observer check. A changed turn keeps the ticks checking for 20 s (the Stop
// hook writes around the turn end); a deferred Bot (or a child that does not say) keeps 5 s; otherwise one check every 15 s.
// shortcut: 15 s quiet until every CLI is seen to change a turn row on a self-started turn, then 60 s.
export const OBSERVER_TICK_MS = 5000

export function createObserverDue({ transport, now = () => performance.now() }) {
  let changedAt = -Infinity, checkedAt = -Infinity, pending = true
  const unsubscribe = transport.watchCurrentTurn?.(() => { changedAt = now() })
  return {
    due() {
      const at = now()
      if (unsubscribe && !pending && at - changedAt >= 20000 && at - checkedAt < 15000) return false
      checkedAt = at
      return true
    },
    // Only a plain `pending: false` from the conversation child lets the check rest.
    answered(value) { pending = value?.pending !== false },
    close: () => unsubscribe?.(),
  }
}
