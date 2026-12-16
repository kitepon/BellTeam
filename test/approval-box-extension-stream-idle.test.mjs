import assert from 'node:assert/strict'
import test from 'node:test'
import { createApprovalBoxClient } from '../src/approval-box-extension/client.mjs'

// A server that sends one event, then goes silent without closing (a half-open connection).
const silentFetch = (_url, { signal }) => ({
  status: 200, ok: true,
  body: (async function* () {
    yield new TextEncoder().encode('id: 1\nevent: decision.updated\ndata: {"decision_id":"K-AAAAAA"}\n\n')
    await new Promise((_, reject) => { if (signal.aborted) reject(new Error('aborted')); else signal.addEventListener('abort', () => reject(new Error('aborted'))) })
  })(),
})

test('a stream silent for idleMs ends with APPROVALS_STREAM_IDLE so the core reconnects', async () => {
  const client = createApprovalBoxClient({ fetchImpl: silentFetch, idleMs: 30 })
  const seen = []
  await assert.rejects(async () => { for await (const item of client.events({ token: 't', signal: new AbortController().signal })) seen.push(item.id) }, { code: 'APPROVALS_STREAM_IDLE' })
  assert.deepEqual(seen, ['1'])
})

test('an abort by the caller is not reported as idle', async () => {
  const client = createApprovalBoxClient({ fetchImpl: silentFetch, idleMs: 10_000 })
  const controller = new AbortController()
  await assert.rejects(async () => { for await (const _ of client.events({ token: 't', signal: controller.signal })) controller.abort() }, error => error.code !== 'APPROVALS_STREAM_IDLE')
})
