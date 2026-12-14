// GeminiWebSeatDriver: one turn = send, then loop (tool calls -> results) until a final answer (README §3, §4).
// page = { open(url|null) -> url, send(text, images), awaitReply() -> text, stop(), loginRequired() -> boolean }
import { randomUUID } from 'node:crypto'
import { REPAIR_HINT, buildPreamble, formatResult, parseMcpCalls } from './mcp-call.mjs'
import { NEW_CHAT } from './tool-hub.mjs'
import { chatIdOf } from './gemini-page.mjs'

export const MAX_CHARS = 600_000 // shortcut: guessed chat size limit, measure on the live service and replace
export const MAX_PASTE_CHARS = 15_000 // shortcut: guessed composer paste limit (a 37,817-char paste lost its end live), measure on the live service and replace
export const GEMINI_WEB_AUTH_REQUIRED = 'GEMINI_WEB_AUTH_REQUIRED'
const MODELS_TAB = 'gemini-web-models' // the one reserved tab listModels reads the picker in; never a Bot's chat tab
const fail = code => Object.assign(new Error(code), { code })

// Parts of at most max chars, cut at a line break when one lies in the second half of the window.
export function splitMessage(text, max = MAX_PASTE_CHARS) {
  const parts = []
  for (let rest = text; rest.length; ) {
    if (rest.length <= max) { parts.push(rest); break }
    const cut = rest.lastIndexOf('\n', max)
    const at = cut > max / 2 ? cut + 1 : max
    parts.push(rest.slice(0, at)); rest = rest.slice(at)
  }
  return parts
}

const NEW = /(^|\n)\/new(?=\s|$)[ \t]*/u
const output = result => (typeof result === 'string' ? result : result?.text ?? JSON.stringify(result))

export function createDriver({ acquire, store, hubFor, summary = async () => '', semaphore = 2, maxChars = MAX_CHARS, newId = randomUUID }) {
  let running = 0
  const queue = [] // turns waiting for a slot (README §4 Queued)
  const slot = () => (running < semaphore ? (running++, Promise.resolve()) : new Promise(resolve => queue.push(resolve)))
  const release = () => { const next = queue.shift(); if (next) next(); else running-- } // a freed slot passes straight to the next turn
  const stops = new Map()
  return {
    // -> { state: 'done', text } | { state: 'awaiting_login' } | { state: 'stopped' }
    // model / reasoningEffort: an id from listModels and low|medium|high (null = leave as is); runtimeMode 'supervised' needs an approve function (none is wired yet: README section 3).
    async run({ botId, text, launchContext = '', images = [], mode = 'main', model = null, reasoningEffort = null, runtimeMode = 'turbo', approve = null, emit = () => {} }) {
      const stop = { stopped: false, page: null, close: null, abort: new AbortController() } // abort ends a running tool (a bash that never ends) when the turn is stopped
      stops.set(botId, stop)
      await slot()
      try {
        if (stop.stopped) return { state: 'stopped' } // stopped while queued
        const session = await store.load(botId)
        const { hub, close = async () => {} } = await hubFor(botId, mode, stop.abort.signal)
        stop.close = close
        const page = stop.page = await acquire(botId)
        // A /new at the start of a line starts a blank chat (README §3). A Bot DM arrives under an envelope line, so the first line is not the message.
        const fresh = NEW.test(text)
        if (fresh) { text = text.replace(NEW, '$1'); session.chatUrl = null; session.chars = 0 }
        let url = await page.open(session.chatUrl)
        if (await page.loginRequired()) return { state: 'awaiting_login' }
        // Only the saved chat itself counts as resumed: a blank /app (redirect, expired chat) has no preamble or history, so start it like a new chat.
        if (session.chatUrl && chatIdOf(url) !== chatIdOf(session.chatUrl)) { session.chatUrl = null; session.chars = 0 }
        const configure = () => page.configure?.({ model, reasoningEffort }) // Task mode + model; every chat opened by this turn needs it
        await configure()
        const preamble = async () => buildPreamble({ launchContext, catalog: hub.catalog(), summary: fresh ? '' : await summary(botId) })
        let prompt = session.chatUrl ? text : `${await preamble()}\n\n${text}`
        let sendImages = images
        let repaired = false
        for (;;) {
          if (stop.stopped) return { state: 'stopped' }
          if (session.chars > maxChars) { // Rollover: a new chat that carries the start context and a Throughline summary
            url = await page.open(null); await configure()
            prompt = `${await preamble()}\n\n${prompt}`
            session.chars = 0
          }
          const parts = splitMessage(prompt)
          // A message longer than one paste goes in parts on the same chat; Gemini answers OK to every part but the last (README §4).
          for (const [i, part] of parts.slice(0, -1).entries()) {
            await page.send(`[Part ${i + 1} of ${parts.length} of one long message. Do not answer yet; reply only "OK".]\n${part}`)
            await page.awaitReply()
            if (stop.stopped) return { state: 'stopped' }
          }
          await page.send(parts.length > 1 ? `[Part ${parts.length} of ${parts.length}, the end. The message is complete: answer it now.]\n${parts.at(-1)}` : prompt, sendImages)
          const reply = await page.awaitReply()
          if (stop.stopped) return { state: 'stopped' }
          if (await page.loginRequired()) return { state: 'awaiting_login' }
          session.chars += prompt.length + reply.length; session.turns++
          const { calls, bare, invalid } = parseMcpCalls(reply)
          if (!calls.length && !invalid) {
            if (bare && !repaired) { repaired = true; prompt = REPAIR_HINT; sendImages = []; continue }
            await store.save(botId, { ...session, chatUrl: page.url?.() ?? url })
            return { state: 'done', text: reply }
          }
          // supervised without an approval function: nothing of this reply runs (reads are fine, a change is not).
          if (runtimeMode === 'supervised' && !approve && calls.some(({ tool }) => hub.isMutating?.(tool))) throw fail('GEMINI_WEB_APPROVAL_UNAVAILABLE')
          const nextImages = [] // only this iteration's images go with the next send
          let newChat = false
          const results = await Promise.all(calls.map(async ({ tool, arguments: args }) => {
            if (stop.stopped) return null
            const id = newId()
            emit({ kind: 'tool_use', id, name: tool, input: args })
            const result = await hub.call(tool, args)
            let shown
            if (result?.image) { nextImages.push(result.image); shown = `(image attached: ${result.path})` }
            else if (result?.images) { nextImages.push(...result.images); shown = [result.text, `(${result.images.length} image(s) attached)`].filter(Boolean).join('\n') }
            else { if (result?.[NEW_CHAT]) newChat = true; shown = output(result) }
            emit({ kind: 'tool_result', id, output: shown })
            return formatResult(tool, shown)
          }))
          prompt = [...results.filter(Boolean), ...(invalid ? [REPAIR_HINT] : [])].join('\n')
          sendImages = nextImages.slice(-4)
          if (newChat && !stop.stopped) { // new_chat: forget the chat URL and continue in a blank chat
            session.chatUrl = null; session.chars = 0
            url = await page.open(null); await configure()
            prompt = `${await preamble()}\n\n${prompt}`
          }
          await store.save(botId, { ...session, chatUrl: newChat ? null : page.url?.() ?? url })
        }
      } finally { release(); stops.delete(botId); await stop.close?.() }
    },
    // -> { state: 'done', models } | { state: 'awaiting_login' }
    async listModels() {
      const page = await acquire(MODELS_TAB)
      await page.open(null)
      if (await page.loginRequired()) return { state: 'awaiting_login' }
      return { state: 'done', models: await page.listModels() }
    },
    // Stop: press Gemini's stop button; tool calls not yet started are dropped, running SeatFs commands are aborted, running MCP calls finish (README §4).
    async stop(botId) { const s = stops.get(botId); if (s) { s.stopped = true; s.abort.abort(); await s.page?.stop() } },
  }
}
