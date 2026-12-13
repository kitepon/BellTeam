// GeminiWebSeatDriver: one turn = send, then loop (tool calls -> results) until a final answer (README §3, §4).
// page = { open(url|null) -> url, send(text, images), awaitReply() -> text, stop(), loginRequired() -> boolean }
import { REPAIR_HINT, formatResult, parseMcpCalls } from './mcp-call.mjs'

export const MAX_CHARS = 600_000 // shortcut: guessed chat size limit, measure on the live service and replace
export const GEMINI_WEB_AUTH_REQUIRED = 'GEMINI_WEB_AUTH_REQUIRED'

export function createDriver({ acquire, store, hubFor, summary = async () => '', semaphore = 2, maxChars = MAX_CHARS }) {
  let running = 0
  const stops = new Map()
  return {
    // -> { state: 'done', text } | { state: 'awaiting_login' } | { state: 'stopped' }
    async run({ botId, text, launchContext = '', images = [], mode = 'main', emit = () => {} }) {
      if (running >= semaphore) throw Object.assign(new Error('GEMINI_WEB_BUSY'), { code: 'GEMINI_WEB_BUSY' })
      running++
      const stop = { stopped: false, page: null, close: null }
      stops.set(botId, stop)
      try {
        const session = await store.load(botId)
        const { hub, close = async () => {} } = await hubFor(botId, mode)
        stop.close = close
        const page = stop.page = await acquire(botId)
        let url = await page.open(session.chatUrl)
        if (await page.loginRequired()) return { state: 'awaiting_login' }
        let prompt = session.chatUrl ? text : `${launchContext}\n\nTools: ${hub.catalog()}\n\n${text}`
        let images_ = images
        let repaired = false
        for (;;) {
          if (stop.stopped) return { state: 'stopped' }
          if (session.chars > maxChars) { // Rollover: a new chat that carries the start context and a Throughline summary
            url = await page.open(null)
            prompt = `${launchContext}\n\nTools: ${hub.catalog()}\n\n${await summary(botId)}\n\n${prompt}`
            session.chars = 0
          }
          await page.send(prompt, images_)
          const reply = await page.awaitReply()
          if (stop.stopped) return { state: 'stopped' }
          if (await page.loginRequired()) return { state: 'awaiting_login' }
          session.chars += prompt.length + reply.length; session.turns++
          const { calls, bare, invalid } = parseMcpCalls(reply)
          if (!calls.length && !invalid) {
            if (bare && !repaired) { repaired = true; prompt = REPAIR_HINT; images_ = []; continue }
            await store.save(botId, { ...session, chatUrl: page.url?.() ?? url })
            return { state: 'done', text: reply }
          }
          const results = await Promise.all(calls.map(async ({ tool, arguments: args }) => {
            if (stop.stopped) return null
            emit({ kind: 'tool_use', tool, arguments: args })
            const result = await hub.call(tool, args)
            emit({ kind: 'tool_result', tool, result })
            if (result?.image) { images_ = [...images_, result.image]; return formatResult(tool, `(image attached: ${result.path})`) }
            return formatResult(tool, result)
          }))
          prompt = [...results.filter(Boolean), ...(invalid ? [REPAIR_HINT] : [])].join('\n')
          images_ = images_.filter(image => !images.includes(image)).slice(-4)
          await store.save(botId, { ...session, chatUrl: page.url?.() ?? url })
        }
      } finally { running--; stops.delete(botId); await stop.close?.() }
    },
    // Stop: press Gemini's stop button; tool calls not yet started are dropped, running ones finish (README §4).
    async stop(botId) { const s = stops.get(botId); if (s) { s.stopped = true; await s.page?.stop() } },
  }
}
