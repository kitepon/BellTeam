// gemini-web seats (Owner 2026-12-17 14:20 JST: such a seat is sent plain words only, never a command, flag, JSON arg array or local path).
// Source: the body's `claude.load` read (README L15 `geminiWeb`). A failed read is `unknown`: every recipient then gets plain words, so a command can never reach a web seat through a failed read.
export async function webSeats(effect) {
  try {
    const read = await effect('claude.load', {})
    return { ids: new Set(Array.isArray(read?.geminiWeb) ? read.geminiWeb : []), unknown: false } // an old body sends no list: the standard text
  } catch { return { ids: new Set(), unknown: true } }
}
export const isWeb = (seats, id) => seats.unknown || seats.ids.has(id)
