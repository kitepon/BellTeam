// GeminiWebSeatDriver: one turn = send, then loop (tool calls -> results) until a final answer (README §3, §4).
// page = { open(url|null) -> url, send(text, images), awaitReply() -> text, stop(), loginRequired() -> boolean }
import { randomUUID } from 'node:crypto'
import { createRunner } from '../diagrams/runner.mjs'
import turnMachine from './turn.machine.json' with { type: 'json' }
import { REPAIR_HINT, buildPreamble, formatResult, parseMcpCalls } from './mcp-call.mjs'
import { NEW_CHAT } from './tool-hub.mjs'
import { CONNECTOR_NAME, chatIdOf } from './gemini-page.mjs'

export const MAX_CHARS = 600_000 // shortcut: guessed chat size limit, measure on the live service and replace
export const MAX_PASTE_CHARS = 15_000 // shortcut: guessed composer paste limit (a 37,817-char paste lost its end live), measure on the live service and replace
export const GEMINI_WEB_AUTH_REQUIRED = 'GEMINI_WEB_AUTH_REQUIRED'
// Owner order 2026-12-25: every send re-reads the chat, so a long one spends quota (README gw-turn-rollover).
export const MAX_CHAT_TURNS = 20
export const MAX_SEND_IMAGES = 10 // one Gemini message takes at most this many pictures
const BLANK = { chatUrl: null, chars: 0, chatTurns: 0, rules: null } // what every move to a blank chat resets
// Gemini Web ends a turn after a cap of tool calls (measured 2026-12-18: 11 on 4-neon, 22 on 4-carbon) and the page shows nothing; only the seat's call count can hint at it.
// shortcut: the threshold is the smallest measured cap, and the count is a lower bound (aggregator calls that bypass seat-mcp and Google search are not counted); re-measure per model and replace.
export const CAP_SUSPECT_CALLS = 10
// gw65: Gemini Web's own canned refusal (live 2026-12-20 01:03:54 JST, turn 93240cb3: 5.9 s, 0 seat calls, the reply was this refusal) is Google's text, not the member's answer.
// shortcut: one measured refusal text, matched on its stable clause and only for a short reply that made no seat call; add the other wordings when they are seen live.
export const GEMINI_REFUSAL_NOTICE = '（Geminiがこの依頼への返答を断りました。Googleの定型の断り文で、メンバーの返答ではありません。言い方を変えて送り直してください。）'
export const GEMINI_REFUSAL = /大規模言語モデルとして.{0,12}学習中/u
export const GEMINI_REFUSAL_MAX_CHARS = 200
export const KEEPALIVE_MS = 60_000 // the browser slot of a seat is stopped after 10 min without a CDP call: a long tool run pings the tab (gw57)
// Runs fn while pinging the tab every ms, so a tool that runs for minutes does not let the slot stop under the turn.
const withPing = async (page, ms, fn) => { const t = setInterval(() => page.ping?.(), ms); try { return await fn() } finally { clearInterval(t) } }
export const CAP_CONTINUE = 'If your task is not finished, continue it from where you stopped. If it is finished, say so in one line.'
const MODELS_DEADLINE_MS = 30_000
export const MODELS_TAB = 'gemini-web-models' // the one reserved tab listModels reads the picker in; never a Bot's chat tab
const fail = code => Object.assign(new Error(code), { code })
export const GEMINI_WEB_NOT_STEERABLE = 'GEMINI_WEB_NOT_STEERABLE' // nothing was typed: execution keeps the delivery queued
export const STEER_NOTE = '（返信の途中で次のメッセージが届いたので、いったん止めました。）'
export const GEMINI_WEB_CONNECTOR_CONSENT = 'GEMINI_WEB_CONNECTOR_CONSENT'
export const GEMINI_WEB_REPLY_TIMEOUT = 'GEMINI_WEB_REPLY_TIMEOUT' // gw66: Gemini did not finish (a hung generation or a thread that stays busy): not a broken selector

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

const STEER_SENDING = ['sending_part', 'awaiting_ack', 'sending'] // turn.machine.json states that carry STEER_FAILED
const NEW = /(^|\n)\/new(?=\s|$)[ \t]*/u
const output = result => (typeof result === 'string' ? result : result?.text ?? JSON.stringify(result))

// pseudoMcp: FROZEN off (Owner 2026-12-15, README §3). false = the reply is the answer: no tool preamble, no <mcp_call> parsing, no <mcp_result> paste-back, no hub. true = the old tool loop (kept only for the connector work and its tests).
// connectorMention: the official BellTeam MCP connector's @ name in Gemini Web (exact string, README §3); '' = off.
export const CONNECTOR_MENTION = '@' + CONNECTOR_NAME
// The connector takes a required seatId: each seat tells Gemini its own botId (README §3).
export const seatCue = botId => `(seatId: ${botId})`
// A fork (ask_readonly side session) tells the connector its own sessionName; the start context above it names the parent botId, which Gemini must not copy.
export const FORK_SEAT_NOTE = 'This is a read-only side session. For every @Bellteam Mcp call use exactly the seatId above, not any other seatId or botId that appears in the context.'
// A clone's own seatId cue: unlike a fork it may write, but the start context names the parent botId.
export const CLONE_SEAT_NOTE = 'You are a clone seat of this member. For every @Bellteam Mcp call use exactly the seatId above, not any other seatId or botId that appears in the context.'
export const CLONE_MEMORY_CHARS = 12_000
// What a blank chat of a clone is given (it has neither Throughline nor a summary): its task, always, and the newest exchanges that fit.
const cloneMemory = (session, text) => [
  session.task && session.task !== text ? `Your task:\n${session.task}` : '',
  ...(session.recent ?? []).map(e => `Message:\n${e.user}\nYour reply:\n${e.assistant}`),
].filter(Boolean).join('\n\n')
const remember = (recent, exchange) => {
  const kept = [...(recent ?? []), { user: exchange.user.slice(-CLONE_MEMORY_CHARS / 2), assistant: exchange.assistant.slice(-CLONE_MEMORY_CHARS / 2) }]
  while (kept.length > 1 && kept.reduce((n, e) => n + e.user.length + e.assistant.length, 0) > CLONE_MEMORY_CHARS) kept.shift()
  return kept
}

export function createDriver({ acquire, acquireFork = null, cloneStoreFor = null, store, hubFor, callCount = null, keepAliveMs = KEEPALIVE_MS, log = console.info, pseudoMcp = false, connectorMention = CONNECTOR_MENTION, summary = async () => '', memory = null, maxChars = MAX_CHARS, maxTurns = MAX_CHAT_TURNS, newId = randomUUID }) {
  const stops = new Map()
  return {
    // -> { state: 'done', text } | { state: 'awaiting_login' } | { state: 'stopped' }
    // model / reasoningEffort: an id from listModels and low|medium|high (null = leave as is); runtimeMode 'supervised' needs an approve function (none is wired yet: README section 3).
    async run({ botId, sessionName = null, text, launchContext = '', rulesRevision = null, images = [], files = [], mode = 'main', model = null, reasoningEffort = null, runtimeMode = 'turbo', approve = null, emit = () => {}, onSent = () => {}, cwd = null, addendumPrompt = null, signal = null }) {
      // mode 'fork' (ask_readonly side session): sessionName is its identity for stop, call count and seatId; a fresh chat in its own tab; no SessionStore read or write, so the parent's chat and abort state are never touched.
      // mode 'clone' (seat-clones SC2b): like a fork it has its own tab and identity, but it keeps its own record under cwd.
      const fork = mode === 'fork', clone = mode === 'clone', side = fork || clone, actorId = side ? sessionName : botId
      const cloneStore = clone ? cloneStoreFor(botId, cwd) : null
      let saving = Promise.resolve() // one write at a time: two at once share the .tmp file and the older one can win
      const save = fork ? async () => {} : (id, state) => { const snapshot = { ...state }; return (saving = saving.catch(() => {}).then(() => (clone ? cloneStore.save(snapshot) : store.save(id, snapshot)))) }
      let finish; const stop = { stopped: false, open: !side, steers: [], page: null, close: null, abort: new AbortController(), done: new Promise(resolve => { finish = resolve }) } // abort ends a running tool (a bash that never ends) when the turn is stopped
      stops.set(actorId, stop)
      // a clone's stop may arrive before this turn is registered: its signal carries it in
      const onSignal = () => { this.stop(actorId).catch(() => {}) }
      if (signal?.aborted) onSignal(); else signal?.addEventListener('abort', onSignal, { once: true })
      let session = null, forked = null
      let batch = [], failure = null // batch: the steers being sent in this round (README "返信の途中の差し込み")
      let prompt = '', sentParts = 0 // parts of a long prompt already answered with OK
      const parts = () => splitMessage(prompt)
      // The states and what follows what: turn.machine.json. A step below does one state's work and returns the event it ended with.
      const machine = createRunner(turnMachine, { guards: {
        overSize: () => session.chars > maxChars && !followUps, // a continuation round keeps its chat: a blank one has no context
        hasMoreParts: () => sentParts < parts().length - 1,
        hasCalls: e => e.hasCalls,
        needsAnotherRound: e => e.another,
      } })
      let repaired = false, sent = false, followUps = 0, refused = false, interrupted = false, capRound = false, steered = false
      try {
        let page, hub, url, configure, preamble, bridge = null, bridged = null, userText, sendImages = images, sendFiles = files // files go once, with the send that is answered
        const pasted = [] // steered texts that reached the composer: part of what the user asked
        const given = [] // every earlier round's answer (capped or steered), delivered together with the last one
        let allowedBefore = 0, callsBefore = 0, round = null, result = null // round: what the answering reply asks of the next state
        // A finished reply is recorded in Throughline; the raw request only, never the context carried with it.
        const record = async (reply, chatUrl) => {
          const threadId = chatIdOf(chatUrl)
          if (clone && reply.trim()) session.recent = remember(session.recent, { user: userText, assistant: reply })
          if (!side && memory && threadId && reply.trim()) {
            memory.queue(session, { threadId, turnNumber: session.turns, user: [userText, ...pasted].join('\n\n'), assistant: reply, completedAt: new Date().toISOString() })
            await save(botId, { ...session, chatUrl })
            await memory.flush(botId, session)
          }
          await save(botId, { ...session, chatUrl })
        }
        // onSent (execution's acceptance point) fires once per turn, when the page is about to submit the pasted message (gw69, r50); the call after send covers a page whose send takes no callback.
        const ready = () => { if (!sent) { sent = true; if (bridge) { session.bridgedFrom = bridge; save(botId, session).catch(() => {}) } onSent() } }
        const steerReady = () => { ready(); for (const s of batch) if (!s.ready) { s.ready = true; s.onReady?.() } }
        let afterStop = false // the previous round was cut by the Stop button: a lingering one is a ghost (gw-steer-ghost)
        // gw69: the first send of a turn into a resumed chat may find a dead card or a stuck generation there (nothing is sent yet): STUCK_CHAT.
        const sendOne = async (t, imgs, docs = []) => {
          const resumed = !sent && Boolean(session.chatUrl)
          try { await page.send(t, imgs, steerReady, { afterStop, ...(docs.length && { files: docs }) }); afterStop = false; steerReady(); return 'SENT' } catch (e) {
            if (!resumed || (e?.code !== GEMINI_WEB_REPLY_TIMEOUT && e?.code !== GEMINI_WEB_CONNECTOR_CONSENT)) throw e
          }
          return stop.stopped ? 'STOP_SEEN' : 'STUCK_CHAT'
        }
        const openBlank = async () => { Object.assign(session, BLANK); url = await page.open(null) }
        const nextPrompt = () => { sentParts = 0; return stop.stopped ? 'STOP_SEEN' : 'PROMPT_READY' }
        // pressing Task while signed out lands on the signed-out page
        const signedOutOnConfigure = async () => {
          try { await configure(); return false } catch (e) { if (e?.code === 'GEMINI_WEB_SELECTOR_BROKEN' && await page.loginRequired()) return true; throw e }
        }

        const steps = {
          async preparing() {
            if (clone) {
              const record = await cloneStore.load()
              // A late delivery after a stop, or a lost record: never a blank chat without the task.
              if (!record && !addendumPrompt) throw Object.assign(fail('GEMINI_WEB_CLONE_GONE'), { status: 409, effect: 'not_started' })
              session = { chatUrl: null, chars: 0, turns: 0, chatTurns: 0, recent: [], ...record, ...(addendumPrompt && { addendum: addendumPrompt, task: text }) }
              await save(botId, session)
            } else session = fork ? { chatUrl: null, chars: 0, turns: 0 } : await store.load(botId)
            const opened = pseudoMcp ? await hubFor(botId, mode, stop.abort.signal, clone ? { seat: sessionName, cwd } : undefined) : {}
            hub = opened.hub
            stop.close = opened.close ?? (async () => {})
            // Turn start: what a fallback or an outage left unsent goes first, so the handoff read below sees the true order (GW1).
            if (!side && memory && session.outbox?.length) { await memory.flush(botId, session); await save(botId, session) }
            forked = side ? await acquireFork({ botId, forkId: sessionName }) : null
            page = stop.page = forked ? forked.page : await acquire(botId)
            page.useSignal?.(stop.abort.signal) // a stop ends open / configure / send / awaitReply at once (README gw49)
            return 'TAB_READY'
          },
          async opening() {
            // A /new at the start of a line starts a blank chat (README §3). A Bot DM arrives under an envelope line, so the first line is not the message.
            const fresh = NEW.test(text)
            if (fresh) text = text.replace(NEW, '$1')
            // Rules and turn cap are read only here, at the head of a delivery: its continuation rounds stay in one chat.
            const staleRules = session.chatUrl && rulesRevision && session.rules !== rulesRevision // gw-turn-rules
            if (fresh || (!fork && (staleRules || session.chatTurns >= maxTurns))) Object.assign(session, BLANK)
            url = await page.open(session.chatUrl)
            if (await page.loginRequired()) return 'SIGNED_OUT'
            // Only the saved chat itself counts as resumed: a blank /app (redirect, expired chat) has no preamble or history, so start it like a new chat.
            if (session.chatUrl && chatIdOf(url) !== chatIdOf(session.chatUrl)) Object.assign(session, BLANK)
            configure = () => page.configure?.({ model, reasoningEffort }) // Task mode + model; every chat opened by this turn needs it
            if (await signedOutOnConfigure()) return 'SIGNED_OUT'
            const carried = async () => (await memory?.read(botId))?.context || await summary(botId)
            const context = clone ? [launchContext, session.addendum].filter(Boolean).join('\n\n') : launchContext
            preamble = async () => { session.rules = rulesRevision; const memo = clone ? cloneMemory(session, text) : await carried(); return pseudoMcp ? buildPreamble({ launchContext: context, catalog: hub.catalog(), summary: memo }) : [context, memo].filter(Boolean).join('\n\n') }
            prompt = session.chatUrl ? text : `${await preamble()}\n\n${text}`
            // Return from a fallback: this chat was recorded and nothing of it is pending, yet the newest work in the project is another session's. Its memory goes in once.
            if (!side && session.chatUrl && session.ingested === chatIdOf(session.chatUrl) && !session.outbox?.length) {
              const h = await memory?.read(botId)
              if (h && h.sessionId !== `gemini-web:${session.ingested}` && h.stamp !== session.bridgedFrom) { bridge = h.stamp; prompt = bridged = `${h.context}\n\n${text}` }
            }
            userText = text.trim() || (images.length || files.length ? '(attachment)' : '/new')
            allowedBefore = page.consentPresses?.() ?? 0
            return nextPrompt()
          },
          // Rollover: a new chat that carries the start context and a Throughline summary.
          async rolling_over() {
            await openBlank() // the old chat is left first: a first-send failure below must not count it as a resumed chat
            if (await page.loginRequired() || await signedOutOnConfigure()) return 'SIGNED_OUT'
            if (prompt === bridged) { prompt = text; bridge = null } // the new chat's preamble carries the memory: never twice
            prompt = `${await preamble()}\n\n${prompt}`
            sentParts = 0
            return 'PROMPT_READY'
          },
          // A message longer than one paste goes in parts on the same chat; Gemini answers OK to every part but the last (README §4).
          sending_part: () => sendOne(`This is part ${sentParts + 1} of ${parts().length} of one long message. Please do not answer yet, just say OK.\n${parts()[sentParts]}`, []),
          async awaiting_ack() {
            await page.awaitReply()
            if (stop.stopped) return 'STOP_SEEN'
            if (await page.loginRequired()) return 'SIGNED_OUT'
            sentParts++
            return 'ACKED'
          },
          async sending() {
            const all = parts()
            const last = all.length > 1 ? `This is the last part, part ${all.length} of ${all.length}. The message is complete, so please answer it now.\n${all.at(-1)}` : prompt
            callsBefore = callCount?.(actorId) ?? 0
            // the message that is answered carries the mention; the "reply OK" parts do not
            const ended = await sendOne(connectorMention ? `${connectorMention} ${seatCue(actorId)}${fork ? ` ${FORK_SEAT_NOTE}` : clone ? ` ${CLONE_SEAT_NOTE}` : ''} ${last}` : last, sendImages, sendFiles)
            if (ended !== 'SENT') return ended
            sendFiles = [] // a continuation, repair, tool or steer round never re-attaches; a rollover above kept them
            for (const s of batch.splice(0)) { pasted.push(s.text); s.resolve({ delivery: 'steered' }) } // the composer emptied
            return 'SENT'
          },
          // That chat is abandoned: Stop, forget its URL, open a blank chat, and send the whole message again with the start context.
          async reopening() {
            try { await page.stop?.() } catch { /* best effort: the blank chat below does not need the old one stopped */ }
            Object.assign(session, BLANK); bridge = null; await save(botId, session)
            url = await page.open(null)
            if (await page.loginRequired()) return 'SIGNED_OUT'
            if (await signedOutOnConfigure()) return 'SIGNED_OUT'
            prompt = `${await preamble()}\n\n${text}`
            return nextPrompt()
          },
          async waiting() {
            let reply, capCut = false
            // Only the answering round may be cut for a steer; the old tool loop must see its whole reply.
            // A clone saves the chat URL as soon as the page has one, so an interrupted turn is resumed in its chat, not restarted blank.
            let savedUrl = session.chatUrl
            const onUrl = clone ? u => { if (chatIdOf(u) && u !== savedUrl) { savedUrl = session.chatUrl = u; save(botId, session).catch(() => {}) } } : undefined
            try { reply = await page.awaitReply(clone ? { onUrl } : pseudoMcp || fork ? undefined : { interrupt: () => stop.steers.length > 0, onInterrupt: () => { interrupted = afterStop = true } }) } catch (e) {
              // gw-wait-noreply: Gemini cut a turn at its tool cap and no reply node mounted; if the seat made calls this round it is a cap cut, not a broken selector (README gw-wait-noreply). used === 0 keeps the bounded SELECTOR_BROKEN exit.
              if (!e?.noReply) throw e
              if (stop.stopped) return 'STOP_SEEN'
              if (await page.loginRequired()) return 'SIGNED_OUT'
              if (pseudoMcp || !callCount || callCount(actorId) - callsBefore <= 0) throw e
              reply = ''; capCut = true
            }
            if (stop.stopped) return 'STOP_SEEN'
            if (await page.loginRequired()) return 'SIGNED_OUT'
            session.chars += prompt.length + reply.length; session.turns++; session.chatTurns = (session.chatTurns ?? 0) + 1
            const { calls, bare, invalid } = pseudoMcp ? parseMcpCalls(reply) : { calls: [], bare: false, invalid: 0 }
            round = { reply, calls, invalid }
            if (calls.length || invalid) return { type: 'REPLIED', hasCalls: true }
            if (bare && !repaired) { round.kind = 'repair'; return { type: 'REPLIED', another: true } }
            round.used = callCount ? callCount(actorId) - callsBefore : 0
            // A turn that used >= CAP_SUSPECT_CALLS calls may have been cut by Gemini's per-turn cap: continue in the same chat until a round stays below it (no count limit: stopping while work may be unfinished is a give-up guard) (README gw-wait-capped).
            // A waiting steer is the next round instead, whether this reply was cut for it or ended by itself (gw-steer-natural).
            round.steering = stop.steers.length > 0 && !stop.stopped
            if (round.steering || (!pseudoMcp && callCount && !stop.stopped && (round.used >= CAP_SUSPECT_CALLS || capCut))) {
              round.kind = 'follow'
              return capCut ? 'CAP_CUT' : { type: 'REPLIED', another: true }
            }
            return { type: 'REPLIED' }
          },
          async running_tools() {
            const { calls } = round
            // supervised without an approval function: nothing of this reply runs (reads are fine, a change is not).
            if (runtimeMode === 'supervised' && !approve && calls.some(({ tool }) => hub.isMutating?.(tool))) throw fail('GEMINI_WEB_APPROVAL_UNAVAILABLE')
            const images = [] // only this iteration's images go with the next send
            let newChat = false
            const results = await withPing(page, keepAliveMs, () => Promise.all(calls.map(async ({ tool, arguments: args }) => {
              if (stop.stopped) return null
              const id = newId()
              emit({ kind: 'tool_use', id, name: tool, input: args })
              const result = await hub.call(tool, args)
              let shown
              if (result?.image) { images.push(result.image); shown = `(image attached: ${result.path})` }
              else if (result?.images) { images.push(...result.images); shown = [result.text, `(${result.images.length} image(s) attached)`].filter(Boolean).join('\n') }
              else { if (result?.[NEW_CHAT]) newChat = true; shown = output(result) }
              emit({ kind: 'tool_result', id, output: shown })
              return formatResult(tool, shown)
            })))
            Object.assign(round, { kind: 'tools', results, images, newChat })
            return 'TOOLS_DONE'
          },
          async next_round() {
            const { kind, reply, invalid, results, newChat, steering } = round
            if (kind === 'repair') { repaired = true; prompt = REPAIR_HINT; sendImages = [] }
            else if (kind === 'tools') {
              prompt = [...results.filter(Boolean), ...(invalid ? [REPAIR_HINT] : [])].join('\n')
              sendImages = round.images.slice(-4)
              if (newChat && !stop.stopped) { // new_chat: forget the chat URL and continue in a blank chat
                await openBlank(); await configure()
                prompt = `${await preamble()}\n\n${prompt}`
              }
              await save(botId, { ...session, chatUrl: newChat ? null : page.url?.() ?? url })
            } else {
              followUps++; if (reply.trim()) given.push(reply)
              // gw73: the quota can run out between rounds. A round's answer already given is delivered, not lost.
              try { if (await signedOutOnConfigure()) return 'SIGNED_OUT' } catch (e) {
                if (!given.length || e?.code === 'GEMINI_WEB_STOPPED') throw e
                round.notContinued = e?.code
                return 'CONFIGURE_FAILED_WITH_ANSWER'
              }
              capRound = !steering
              if (steering) {
                let take = 0, count = 0 // the steers that do not fit wait for the round after this one
                while (take < stop.steers.length && (!take || count + stop.steers[take].images.length <= MAX_SEND_IMAGES)) count += stop.steers[take++].images.length
                batch = stop.steers.splice(0, take); steered = true
                prompt = [interrupted ? STEER_NOTE : '', ...batch.map(s => s.text)].filter(Boolean).join('\n\n')
                sendImages = batch.flatMap(s => s.images)
              } else { prompt = CAP_CONTINUE; sendImages = [] }
              interrupted = false
              if (clone) await save(botId, { ...session, chatUrl: page.url?.() ?? url })
            }
            return nextPrompt()
          },
          async recording() {
            stop.open = false // the turn is ending: a later steer stays queued
            if ('steerFailed' in round) {
              log('[gemini-web] turn end', JSON.stringify({ botId, followUps, steerFailed: round.steerFailed }))
              await record(given.join('\n\n'), page.url?.() ?? url)
              // a stuck chat is dropped here too, as for a turn that fails on it (gw62/gw69)
              if (round.steerFailed === GEMINI_WEB_REPLY_TIMEOUT || round.steerFailed === GEMINI_WEB_CONNECTOR_CONSENT) { try { await page.stop?.() } catch { /* best effort */ } await save(botId, { ...session, ...BLANK }) }
              result = { state: 'done', text: given.join('\n\n') }
              return 'RECORDED'
            }
            if ('notContinued' in round) {
              log('[gemini-web] turn end', JSON.stringify({ botId, followUps, notContinued: round.notContinued }))
              await record(given.join('\n\n'), page.url?.() ?? url)
              result = { state: 'done', text: `${given.join('\n\n')}\n\n（Gemini の ${model ?? 'モデル'} で続きを実行できなかったため、ここまでの返信です。）` }
              return 'RECORDED'
            }
            let { reply, used } = round
            // A cap follow-up that only said 'finished' (no calls) adds nothing; one that worked is delivered after the last answer (gw65). A steered turn delivers every round's answer.
            if (given.length) reply = [...(steered ? given : given.slice(-1)), capRound && used === 0 ? '' : reply].filter(r => r.trim()).join('\n\n')
            else if (!pseudoMcp && !followUps && used === 0 && reply.trim().length <= GEMINI_REFUSAL_MAX_CHARS && GEMINI_REFUSAL.test(reply)) refused = true
            log('[gemini-web] turn end', JSON.stringify({ botId, replyLen: reply.length, trimmedLen: reply.trim().length, calls: used, followUps, consentPresses: (page.consentPresses?.() ?? 0) - allowedBefore, ...(refused && { refused: reply.trim() }) }))
            await record(refused ? '' : reply, page.url?.() ?? url) // Google's canned refusal is not the member's turn
            result = { state: 'done', text: refused ? GEMINI_REFUSAL_NOTICE : reply } // the delivery succeeded and the turn ran: a notice, not a failed row; the refusal stays in the turn-end log
            return 'RECORDED'
          },
        }

        for (;;) {
          const state = machine.value
          if (state === 'done') return result
          if (state === 'stopped' || state === 'awaiting_login') return { state }
          let ended
          try { ended = await steps[state]() } catch (e) {
            // A steered message that could not be sent fails alone: the answers already given are still delivered.
            if (!batch.length || !given.length || stop.stopped || !STEER_SENDING.includes(state)) throw e
            for (const s of batch.splice(0)) s.reject(s.ready ? e : fail(GEMINI_WEB_NOT_STEERABLE))
            round = { steerFailed: e?.code }
            ended = 'STEER_FAILED'
          }
          machine.send(typeof ended === 'string' ? { type: ended } : ended)
          if (machine.value === state) throw new Error(`gemini-turn: no way out of ${state}`)
        }
      } catch (e) {
        failure = e
        const byStop = e?.code === 'GEMINI_WEB_STOPPED' && stop.stopped
        machine.send({ type: byStop ? 'STOP_SEEN' : 'FAILED' })
        if (byStop) return { state: 'stopped' }
        // gw62/gw69: a thread that stays busy or holds a dead consent card is abandoned (Stop pressed, saved chat dropped): the next turn starts a blank chat instead of reopening the same stuck one (live 2026-12-19: after a reply timeout every later delivery waited 10 min and failed 'thread still busy').
        if ((e?.code === GEMINI_WEB_REPLY_TIMEOUT || e?.code === GEMINI_WEB_CONNECTOR_CONSENT) && session) {
          try { await stop.page?.stop?.(); await save(botId, { ...session, ...BLANK }) } catch { /* the original failure is the one to report */ }
        }
        throw e
      } finally {
        stop.open = false // every exit settles every steer: typed ones fail with the turn, the others stay queued
        for (const s of [...batch, ...stop.steers.splice(0)]) s.reject(s.ready ? failure ?? fail('ABORT_ERR') : fail(GEMINI_WEB_NOT_STEERABLE))
        signal?.removeEventListener('abort', onSignal)
        await saving.catch(() => {}); stop.page?.useSignal?.(null); if (stops.get(actorId) === stop) stops.delete(actorId); await stop.close?.(); try { await forked?.close?.() } catch { /* the fork tab is gone or closing already */ } finish() }
    },
    // Hands a message to the running main turn. Resolves once it is in the chat; onReady fires just before it is submitted.
    steer(botId, { text, images = [], onReady }) {
      const s = stops.get(botId)
      if (!s?.open || s.stopped || NEW.test(text)) return Promise.reject(fail(GEMINI_WEB_NOT_STEERABLE))
      return new Promise((resolve, reject) => s.steers.push({ text, images, onReady, resolve, reject, ready: false }))
    },
    busy: key => stops.has(key),
    // -> { state: 'done', models } | { state: 'awaiting_login' }
    // Read on a request path (GET /api/models), so it never waits like a turn: the page wait is short and the whole read has a deadline (production hung >60 s here).
    async listModels({ deadlineMs = MODELS_DEADLINE_MS } = {}) {
      let timer
      const deadline = new Promise((_, reject) => { timer = setTimeout(() => reject(fail('GEMINI_WEB_MODELS_TIMEOUT')), deadlineMs) })
      const read = (async () => {
        const page = await acquire(MODELS_TAB)
        await page.open(null, { maxMs: Math.floor(deadlineMs / 2) })
        if (await page.loginRequired()) return { state: 'awaiting_login' }
        try { return { state: 'done', models: await page.listModels() } } catch (e) { if (e?.code === 'GEMINI_WEB_SELECTOR_BROKEN' && await page.loginRequired()) return { state: 'awaiting_login' }; throw e }
      })()
      read.catch(() => {}) // a read that finishes after the deadline has nobody left to tell
      try { return await Promise.race([read, deadline]) } finally { clearTimeout(timer) }
    },
    // Stop: press Gemini's stop button; tool calls not yet started are dropped, running SeatFs commands are aborted, running MCP calls finish (README §4).
    async stop(stopKey) { const s = stops.get(stopKey); if (s) { s.stopped = true; s.abort.abort(); await s.page?.stop() } },
    // Parent-only explicit restart: stop the running turn, wait until it has ended (it must not save over this), then forget the chat.
    async reset(botId) {
      const s = stops.get(botId)
      await this.stop(botId); await s?.done
      // turns only grows (it numbers the recorded turns) and the unsent ones stay.
      const { ingested, bridgedFrom, ...kept } = await store.load(botId)
      await store.save(botId, { ...kept, ...BLANK })
    },
  }
}
