// Throughline memory of a gemini-web seat (README §3 "Throughline との引き継ぎ"): the seat has no CLI hooks, so it writes and reads through the public CLI itself, as the seat user.
const SCHEMA = 'throughline.turn_ingest.v1'
const HOPELESS = new Set(['E_TURN_INPUT', 'E_TURN_CONFLICT', 'E_TURN_PROJECT']) // resending the same turn fails again
const OUTBOX_MAX = 20 // shortcut: an outage longer than this many turns loses the oldest ones
const json = text => { try { return JSON.parse(text) } catch { return null } }

// run = the shared server-owned Throughline runner (runtime, createThroughlineRunner): never a name on the Bot's PATH; the project is an argument.
export function createMemory({ run, projectRoot, timeoutMs = 10_000, warn = console.warn }) {
  const call = (args, input) => run(args, { input, signal: AbortSignal.timeout(timeoutMs), acceptNonzero: true })
  return {
    queue(session, turn) { session.outbox = [...(session.outbox ?? []), turn].slice(-OUTBOX_MAX) },
    // Sends the oldest first and stops at the first transient failure, so a thread stays ordered. Never throws: memory never fails a delivery.
    async flush(botId, session) {
      while (session.outbox?.length) {
        const { threadId, ...turn } = session.outbox[0]
        let r
        try { r = await call(['turn-ingest', '--json'], JSON.stringify({ schema: SCHEMA, source: 'gemini-web', projectPath: projectRoot(botId), threadId, turns: [turn] })) } catch (e) { r = { code: 1, stderr: String(e?.code ?? e?.message) } }
        const ok = r.code === 0 && json(r.stdout)?.status === 'ready'
        const error = ok ? null : json(r.stderr)
        const drop = error?.schema === SCHEMA && HOPELESS.has(error.code)
        if (!ok) warn('[gemini-web] turn-ingest ' + (drop ? 'dropped' : 'kept'), JSON.stringify({ botId, turnNumber: turn.turnNumber, code: error?.code ?? r.code }))
        if (!ok && !drop) return
        session.outbox = session.outbox.slice(1)
        if (ok) { session.ingested = threadId; delete session.bridgedFrom }
      }
    },
    // -> { sessionId, context, stamp } of the project's recent work, or null (empty or unreadable).
    async read(botId) {
      try {
        const r = await call(['handoff-context', '--project', projectRoot(botId), '--json', '--disclosure', 'silent', '--sessions', 'recent'])
        const out = r.code === 0 ? json(r.stdout) : null
        if (out?.schema !== 'throughline.handoff_context.v1') { warn('[gemini-web] handoff-context unreadable', JSON.stringify({ botId, code: r.code })); return null }
        const context = String(out.context ?? '').trim()
        return out.status === 'ready' && context ? { sessionId: out.sessionId, context, stamp: `${out.sessionId}@${out.sessions?.[0]?.lastTurnAt ?? ''}` } : null
      } catch (e) { warn('[gemini-web] handoff-context failed', JSON.stringify({ botId, code: e?.code ?? null })); return null }
    },
  }
}
