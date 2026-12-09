import { randomUUID } from 'node:crypto'
import { json, readJson } from './http-response.mjs'
import { withWorkingWord } from './working-words.mjs'

const forkUnavailableDiagnostics = new WeakMap()

export function readForkUnavailableDiagnostic(request) {
  return forkUnavailableDiagnostics.get(request)
}

// Sends are seat-only: the sender is the internal seat (conversation authority), never the Owner listener's body (audit H2).
export function createDeliveryApi({ messenger, transport, internal = false, writeDiagnostic = line => process.stderr.write(line) }) {
  return async (request, response, url) => {
    if (!internal && request.method === 'POST' && ['/api/deliveries/direct', '/api/deliveries/fork'].includes(url.pathname)) return false
    if (request.method === 'POST' && url.pathname === '/api/deliveries/direct') {
      return json(response, 200, await messenger.sendmessage(await readJson(request)))
    }
    if (request.method === 'POST' && url.pathname === '/api/deliveries/fork') {
      const input = await readJson(request)
      let receipt
      try { receipt = await messenger.askReadonly(input) }
      catch (error) {
        if (error?.status === 503) {
          const target = typeof input?.target === 'string' && /^bot-[a-f0-9]{8}$/u.test(input.target) ? input.target : null
          const cause = [error.cause?.code, error.code].find(code =>
            typeof code === 'string' && code !== 'CONVERSATION_OPERATION_FAILED' && /^[A-Z][A-Z0-9_]{2,63}$/u.test(code))
          const diagnostic = {
            request_id: randomUUID(),
            fork_target_kind: target === null ? 'unknown' : 'bot',
            fork_failure_stage: 'fork.ask',
            fork_cause_code: cause ?? null,
          }
          forkUnavailableDiagnostics.set(request, diagnostic)
          try {
            writeDiagnostic(`${JSON.stringify({
              schema: 'bellteam.fork-http-unavailable.v1',
              ...diagnostic,
              fork_target_bot_id: target,
            })}\n`)
          } catch { /* A diagnostic must not replace the fork error. */ }
        }
        throw error
      }
      return json(response, 200, receipt)
    }
    const resumeDeliveryMatch = url.pathname.match(/^\/api\/deliveries\/direct\/([a-f0-9-]+)\/resume$/u)
    if (request.method === 'POST' && resumeDeliveryMatch) {
      const { target } = await readJson(request)
      return json(response, 200, await messenger.resumeDelivery(resumeDeliveryMatch[1], target))
    }
    const closeLaunchMatch = url.pathname.match(/^\/api\/deliveries\/direct\/([a-f0-9-]+)\/close-launch$/u)
    if (request.method === 'POST' && closeLaunchMatch) {
      const { target } = await readJson(request)
      return json(response, 200, await messenger.closeDeliveryLaunch(closeLaunchMatch[1], target))
    }
    if (request.method === 'GET' && url.pathname === '/api/queue') {
      return json(response, 200, { items: withWorkingWord(await transport.queueItems()) })
    }

    return false
  }
}
