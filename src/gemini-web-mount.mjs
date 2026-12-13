// gw05b: execution gets the geminiWebSeat port only when its release declares it (EXECUTION_GEMINI_WEB_SEAT) and this build lists the
// gemini-web harness (src/members/harnesses.mjs holds the developer-only gate). Older engines reject unknown port keys.
// The engine validates exact keys; the seat's own loginDone stays inside gemini-web.
const exactPort = port => ({ ready: botId => port.ready(botId), watch: listener => port.watch(listener), run: input => port.run(input), stop: input => port.stop(input) })
// members' launchContext answers { text, staticText, dynamicText, staticWritten }; gemini-web's first prompt takes the text (as remote-seats does).
export const geminiLaunchText = bots => async botId => (await bots.launchContext(botId, { sessionName: `gemini-web:${botId}`, shortTermMemory: '' }, {})).text
export const geminiWebPort = ({ factory, harnesses, seat }) =>
  factory.supportsGeminiWebSeat === true && harnesses.includes('gemini-web') ? { geminiWebSeat: exactPort(seat()) } : {}
// gw06f: usage's gemini-web row asks the parent (services.geminiWebReady, usage/harness-accounts.md): listed = this build lists gemini-web
// (MEMBER_HARNESSES holds the developer gate) and the port is mounted; login = ready(botId) over the gemini-web members, any login_required wins,
// none -> ready; null (nothing guessed) while the port is not mounted.
export const geminiWebReady = ({ bots, seat, mounted, harnesses }) => () => {
  const listed = harnesses.includes('gemini-web') && mounted()
  if (!listed) return { listed: false, login: null }
  const rows = [...bots.values()].filter(bot => bot.harness === 'gemini-web').map(bot => seat().ready(bot.id))
  return { listed, login: rows.find(row => row.state === 'login_required') ?? { state: 'ready', notice: null } }
}
