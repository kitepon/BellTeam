import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'
import { createDeliveryApi, readForkUnavailableDiagnostic } from '../src/http-delivery-api.mjs'

const forkUrl = new URL('http://bellteam.local/api/deliveries/fork?private-query')
const requestFor = target => Object.assign(Readable.from([
  Buffer.from(JSON.stringify({ from: 'bot-11111111', target, message: 'private-prompt' })),
]), { method: 'POST', headers: { 'x-bellteam-request-id': 'client-id' } })

test('fork 503 shares a request ID with the restricted target diagnostic', async () => {
  const lines = []
  const failure = Object.assign(new Error('private-error'), {
    code: 'FORK_UNAVAILABLE', status: 503,
    cause: Object.assign(new Error('private-cause'), { code: 'READONLY_UNENFORCEABLE' }),
  })
  const handle = createDeliveryApi({
    internal: true, messenger: { askReadonly() { throw failure } },
    writeDiagnostic: line => lines.push(line),
  })
  const request = requestFor('bot-1234abcd')
  await assert.rejects(handle(request, {}, forkUrl), error => error === failure)
  const shared = readForkUnavailableDiagnostic(request)
  assert.match(shared.request_id, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u)
  assert.deepEqual(shared, {
    request_id: shared.request_id, fork_target_kind: 'bot',
    fork_failure_stage: 'fork.ask', fork_cause_code: 'READONLY_UNENFORCEABLE',
  })
  assert.equal(lines.length, 1)
  assert.deepEqual(JSON.parse(lines[0]), {
    schema: 'bellteam.fork-http-unavailable.v1', ...shared, fork_target_bot_id: 'bot-1234abcd',
  })
  assert.doesNotMatch(lines[0], /private-|client-id|bot-11111111/u)

  failure.code = 'CONVERSATION_OPERATION_FAILED'
  delete failure.cause
  const second = requestFor('private-target')
  await assert.rejects(handle(second, {}, forkUrl), error => error === failure)
  const unknown = readForkUnavailableDiagnostic(second)
  assert.notEqual(unknown.request_id, shared.request_id)
  assert.equal(unknown.fork_target_kind, 'unknown')
  assert.equal(unknown.fork_cause_code, null)
  assert.equal(JSON.parse(lines[1]).fork_target_bot_id, null)

  failure.status = 409
  const conflict = requestFor('bot-1234abcd')
  await assert.rejects(handle(conflict, {}, forkUrl), error => error === failure)
  assert.equal(readForkUnavailableDiagnostic(conflict), undefined)
  assert.equal(lines.length, 2)
})
