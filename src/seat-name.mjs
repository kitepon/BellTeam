// The seat name Aiterm gives a session (AITERM_SESSION_ID, header X-Bellteam-Seat) read back to Bot ids. No dependencies: seat-side programs import it too.

// Bot ids the seat name can speak for: the name itself, then for an account seat
// (`<botId>-<1st|2nd>-<base36>`, execution harness-accounts ACCOUNT_SLOTS) the Bot id before that suffix.
// A fork session name never speaks by name; only execution's forkSeat registry
// or a fork credential makes it a seat (remote-seat-ingress.md SK02).
// A clone session name never speaks by name either; only the seat-clones registry resolves it (seat-clones README SC3).
export const isCloneSessionName = value => typeof value === 'string' && /-clone-[0-9a-f]{12}$/u.test(value)

export function seatCandidates(value) {
  if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/u.test(value) || value.includes('-fork-') || isCloneSessionName(value)) return []
  const account = /^(.+)-(?:1st|2nd)-[a-z0-9]+$/u.exec(value)?.[1]
  return account ? [value, account] : [value]
}

// For a program inside the seat itself, which knows it runs in that session: a fork or clone session belongs to the Bot named before its suffix.
export const seatSessionBotIds = value => seatCandidates(typeof value === 'string' ? /^(.+)-(?:fork|clone)-[0-9a-f]{12}$/u.exec(value)?.[1] ?? value : value)
