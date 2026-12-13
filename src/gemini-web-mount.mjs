// gw05b: execution gets the geminiWebSeat port only when its release declares it (EXECUTION_GEMINI_WEB_SEAT) and this build lists the
// gemini-web harness (src/members/harnesses.mjs holds the developer-only gate). Older engines reject unknown port keys.
// The engine validates exact keys; the seat's own loginDone stays inside gemini-web.
const exactPort = port => ({ ready: botId => port.ready(botId), watch: listener => port.watch(listener), run: input => port.run(input), stop: input => port.stop(input) })
export const geminiWebPort = ({ factory, harnesses, seat }) =>
  factory.supportsGeminiWebSeat === true && harnesses.includes('gemini-web') ? { geminiWebSeat: exactPort(seat()) } : {}
