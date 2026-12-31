// gw05b: execution gets the geminiWebSeat port only when its release declares it (EXECUTION_GEMINI_WEB_SEAT) and this build lists the
// gemini-web harness (src/members/harnesses.mjs holds the developer-only gate). Older engines reject unknown port keys.
// The engine validates exact keys; the seat's own loginDone stays inside gemini-web. steer (mid-turn input) goes only to an engine that declares EXECUTION_GEMINI_WEB_STEER.
const exactPort = (port, steer) => ({ ready: botId => port.ready(botId), watch: listener => port.watch(listener), run: input => port.run(input), stop: input => port.stop(input), ...(steer ? { steer: input => port.steer(input) } : {}) })
// gemini-web takes the start text and the rules revision from one launchContext build, so a chat's recorded revision is the one of the text it was given.
export const geminiLaunchText = bots => async botId => {
  const { text, rulesRevision } = await bots.launchContext(botId, { sessionName: `gemini-web:${botId}`, shortTermMemory: '' }, {})
  return { text, rulesRevision }
}
export const geminiWebPort = ({ factory, harnesses, seat }) =>
  factory.supportsGeminiWebSeat === true && harnesses.includes('gemini-web') ? { geminiWebSeat: exactPort(seat(), factory.supportsGeminiWebSteer === true) } : {}
// IT-04: the image tray port (turn begin / end flush / discard / forget) goes only to an engine that declares EXECUTION_GEMINI_WEB_IMAGE_TRAY (older engines reject unknown port keys).
export const geminiWebImageTrayPort = ({ factory, harnesses, tray }) =>
  factory.supportsGeminiWebImageTray === true && harnesses.includes('gemini-web')
    ? { geminiWebImageTray: { beginTurn: botId => tray.beginTurn(botId), flushTurn: (botId, token) => tray.flushTurn(botId, token), discardTurn: (botId, token) => tray.discardTurn(botId, token), forget: botId => tray.forget(botId) } } : {}
// gw06f: usage's gemini-web row asks the parent (services.geminiWebReady, usage/harness-accounts.md): listed = this build lists gemini-web
// (MEMBER_HARNESSES holds the developer gate) and the port is mounted; login = ready(botId) over the gemini-web members, any login_required wins,
// none -> ready; null (nothing guessed) while the port is not mounted.
export const geminiWebReady = ({ bots, seat, mounted, harnesses }) => () => {
  const listed = harnesses.includes('gemini-web') && mounted()
  if (!listed) return { listed: false, login: null }
  const rows = [...bots.values()].filter(bot => bot.harness === 'gemini-web').map(bot => seat().ready(bot.id))
  return { listed, login: rows.find(row => row.state === 'login_required') ?? { state: 'ready', notice: null } }
}
// gw15c: a new Gemini Web thread starts from BellTeam's own record of this Bot: the newest rows of its conversation (Owner ruling, no Throughline).
// At most 12 rows, 300 characters a row, 2,500 in all, the oldest dropped first, so the first prompt stays far below MAX_PASTE_CHARS (15,000).
const SUMMARY_ROWS = 12, SUMMARY_ROW_CHARS = 300, SUMMARY_CHARS = 2500
const HEAD = 'Recent BellTeam conversation (oldest first):'
const who = row => row.direction === 'outgoing' ? 'Owner' : row.direction === 'incoming' ? 'You' : row.direction === 'sent' ? `You -> ${row.peerName ?? row.peer}` : `${row.peerName ?? row.peer} -> You`
// timeline(botId) -> a timelineView index or a timeline array: both answer length and at(i).
export const geminiSummary = ({ timeline }) => async botId => {
  const rows = await timeline(botId)
  const kept = []
  let total = HEAD.length
  for (let i = rows.length - 1; i >= 0 && kept.length < SUMMARY_ROWS; i--) {
    const row = rows.at(i)
    // Old scheduler nudges carry CLI commands stored before the natural-language fix; they never replay into a Gemini Web chat.
    if (typeof row?.message !== 'string' || !row.message || row.peer === 'scheduler') continue
    const line = `${who(row)}: ${row.message.slice(0, SUMMARY_ROW_CHARS)}`
    if (total + 1 + line.length > SUMMARY_CHARS) break
    kept.unshift(line); total += 1 + line.length
  }
  return kept.length ? [HEAD, ...kept].join('\n') : ''
}
// gw15c: only an explicit restart (POST /api/bots/:id/restart, restart_session) makes a Gemini Web Bot forget its chat. A model change, a configuration update and the resume
// after a Body restart do not call restart here, so they keep the saved chat. The seat's parent-only reset is not a key of the execution port.
// The hook the one restart caller (http-bot-api) runs before administration.restart; administration itself stays the execution engine's own object.
export const geminiResetBeforeRestart = ({ seat, mounted }) => async bot => {
  if (bot.harness === 'gemini-web' && mounted()) await seat().reset(bot.id)
}
