// gw05b: execution gets the geminiWebSeat port only when its release declares it (EXECUTION_GEMINI_WEB_SEAT) and this build lists the
// gemini-web harness (src/members/harnesses.mjs holds the developer-only gate). Older engines reject unknown port keys.
// The engine validates exact keys; the seat's own loginDone stays inside gemini-web.
const exactPort = port => ({ ready: botId => port.ready(botId), watch: listener => port.watch(listener), run: input => port.run(input), stop: input => port.stop(input) })
// members' launchContext answers { text, staticText, dynamicText, staticWritten }; gemini-web's first prompt takes the text (as remote-seats does).
export const geminiLaunchText = bots => async botId => (await bots.launchContext(botId, { sessionName: `gemini-web:${botId}`, shortTermMemory: '' }, {})).text
export const geminiWebPort = ({ factory, harnesses, seat }) =>
  factory.supportsGeminiWebSeat === true && harnesses.includes('gemini-web') ? { geminiWebSeat: exactPort(seat()) } : {}
// gw06e: usage's gemini-web row asks the parent (services.geminiWebReady). Any gemini-web member needing login wins; none -> ready.
// null (nothing guessed) while the port is not mounted, e.g. an engine without EXECUTION_GEMINI_WEB_SEAT.
export const geminiWebReady = ({ bots, seat, mounted }) => () => {
  if (!mounted()) return null
  const rows = [...bots.values()].filter(bot => bot.harness === 'gemini-web').map(bot => seat().ready(bot.id))
  return rows.find(row => row.state === 'login_required') ?? { state: 'ready', notice: null }
}
