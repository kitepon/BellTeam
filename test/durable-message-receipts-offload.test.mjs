import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DurableMessageReceipts } from '../src/durable-message-receipts.mjs'

async function makeReceipts(overrides = {}) {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-offload-'))
  const bots = new Map([
    ['bot-main', { id: 'bot-main', name: 'Main', role: 'Conversation' }],
    ['bot-peer', { id: 'bot-peer', name: 'Peer', role: 'Usage' }],
  ])
  bots.refresh = async () => {}
  const dispatches = []
  const launched = []
  const woken = []
  let idle = false
  const transport = {
    isIdle: () => idle,
    setIdle: value => { idle = value },
    activeTask: () => 'plan-a/task-1',
    currentPrompt: () => 'Working on plan-a/task-1 prompt body',
  }
  const receipts = new DurableMessageReceipts({
    root,
    bots,
    transport,
    dispatch: async options => { dispatches.push(options); return { delivery: 'running' } },
    onPending: id => woken.push(id),
    seatClones: { launch: async input => { launched.push(input); return { accepted: true, cloneId: '0123456789ab', sessionName: 'bot-main-clone-0123456789ab', taskKey: 'bot-main/dm-x/run' } } },
    ...overrides,
  })
  return { root, receipts, transport, dispatches, launched, woken, cleanup: () => rm(root, { recursive: true, force: true }) }
}

test('Stage 1 stays on main for assets, offload_returned_from, Owner, scheduler, reply_to, and idle main', async () => {
  let decideCalls = 0
  const env = await makeReceipts({ routing: { decide: async () => { decideCalls++; return { answers: { isReplyOrReport: { noul: 0.1 }, touchesSameTarget: { noul: 0.1 }, isStandaloneRequest: { noul: 0.9 } } } } } })
  try {
    const base = { delivery_id: 'd1', from: 'bot-peer', target: 'bot-main', message: 'Check bellteam/p/t please' }
    assert.equal(await env.receipts.tryOffloadDm({ ...base, image_assets: [{ owner: 'bot-peer', file: 'a.png', mime: 'image/png' }] }), null)
    assert.equal(await env.receipts.tryOffloadDm({ ...base, file_assets: [{ owner: 'bot-peer', file: 'a.txt', name: 'a.txt', mime: 'text/plain' }] }), null)
    assert.equal(await env.receipts.tryOffloadDm({ ...base, offload_returned_from: 'orig-1' }), null)
    assert.equal(await env.receipts.tryOffloadDm({ ...base, from: 'user' }), null)
    assert.equal(await env.receipts.tryOffloadDm({ ...base, from: 'scheduler' }), null)
    assert.equal(await env.receipts.tryOffloadDm({ ...base, reply_to: 'msg-1' }), null)
    env.transport.setIdle(true)
    assert.equal(await env.receipts.tryOffloadDm(base), null)
    assert.equal(decideCalls, 0)
    assert.equal(env.launched.length, 0)
  } finally { await env.cleanup() }
})

test('Stage 2 gates peer DMs (no regex divert on plan/task prose), passes 1500-char excerpt + outbound identity, and enforces strict truth table', async () => {
  const seenStates = []
  let nextAnswers = { isReplyOrReport: { noul: 0.5 }, touchesSameTarget: { noul: 0.1 }, isStandaloneRequest: { noul: 0.9 } }
  const env = await makeReceipts({
    routing: {
      decide: async (_ctx, req) => {
        seenStates.push(req.state)
        return { answers: nextAnswers }
      },
    },
  })
  try {
    env.receipts.recordOutboundSummary('bot-main', 'bot-peer', 'Please check PR #123')
    const longBody = `Regarding plan-x/task-9 ${'a'.repeat(2000)}`
    const base = { delivery_id: 'd2', from: 'bot-peer', target: 'bot-main', message: longBody }

    // Uncertain isReplyOrReport (0.5) stays on main; no regex divert.
    assert.equal(await env.receipts.tryOffloadDm(base), null)
    assert.equal(seenStates.length, 1)
    assert.equal(seenStates[0].incoming.fromId, 'bot-peer')
    assert.equal(seenStates[0].incoming.fromName, 'Peer')
    assert.equal(seenStates[0].incoming.fromRole, 'Usage')
    assert.equal(seenStates[0].incoming.excerpt.length, 1500)
    assert.deepEqual(seenStates[0].recentOutbound, [{ toId: 'bot-peer', toName: 'Peer', toRole: 'Usage', excerpt: 'Please check PR #123' }])
    assert.equal(env.launched.length, 0)

    // Clear standalone request offloads via adhoc mode.
    nextAnswers = { isReplyOrReport: { noul: 0.1 }, touchesSameTarget: { noul: 0.2 }, isStandaloneRequest: { noul: 0.85 } }
    const launched = await env.receipts.tryOffloadDm(base)
    assert.equal(launched.accepted, true)
    assert.equal(env.launched[0].mode, 'adhoc')
    assert.equal(env.launched[0].origin, 'dm_offload')
  } finally { await env.cleanup() }
})

test('Stage 3 re-checks busy after decide(), settles original receipt delivered on launch accept, and returnOffloadedDm is durable/idempotent', async () => {
  const env = await makeReceipts({
    routing: {
      decide: async () => ({ answers: { isReplyOrReport: { noul: 0.1 }, touchesSameTarget: { noul: 0.1 }, isStandaloneRequest: { noul: 0.9 } } }),
    },
  })
  try {
    // Become idle during decide() -> stay on main.
    env.receipts.routing = {
      decide: async () => {
        env.transport.setIdle(true)
        return { answers: { isReplyOrReport: { noul: 0.1 }, touchesSameTarget: { noul: 0.1 }, isStandaloneRequest: { noul: 0.9 } } }
      },
    }
    assert.equal(await env.receipts.tryOffloadDm({ delivery_id: 'd3', from: 'bot-peer', target: 'bot-main', message: 'do standalone thing' }), null)
    assert.equal(env.launched.length, 0)

    // Stay busy -> runSaved offloads and settles original receipt 'delivered'.
    env.transport.setIdle(false)
    env.receipts.routing = {
      decide: async () => ({ answers: { isReplyOrReport: { noul: 0.1 }, touchesSameTarget: { noul: 0.1 }, isStandaloneRequest: { noul: 0.9 } } }),
    }
    const saved = {
      schema: 'bellteam.direct-message.v1',
      delivery_id: 'd4',
      at: '2027-01-02T06:00:00.000Z',
      from: 'bot-peer',
      from_identity: { id: 'bot-peer', name: 'Peer' },
      target: 'bot-main',
      message: 'original standalone message',
      room_send: 'rs-1',
      durable_receipt: true,
      delivery: 'queued',
    }
    await env.receipts.appendDurable(saved)
    const run = await env.receipts.runSaved('d4')
    assert.equal(run.delivery, 'delivered')
    assert.equal(run.offloaded, true)
    assert.equal(env.dispatches.length, 0)

    // returnOffloadedDm writes one durable idempotent retract-d4 receipt on main lane.
    const ret1 = await env.receipts.returnOffloadedDm({
      botId: 'bot-main',
      cloneId: '0123456789ab',
      deliveryId: 'd4',
      taskKey: 'bot-main/dm-d4/run',
      reason: 'retracted',
    })
    assert.equal(ret1.accepted, true)
    assert.equal(ret1.delivery_id, 'retract-d4')
    const [handback] = await env.receipts.store.byId('retract-d4')
    assert.equal(handback.offload_returned_from, 'd4')
    assert.equal(handback.from, 'bot-peer')
    assert.equal(handback.room_send, 'rs-1')
    assert.equal(handback.message, '[Clone 0123456789ab retracted bot-main/dm-d4/run: retracted]\n\noriginal standalone message')

    // Duplicate retry returns duplicate:true without creating a second row.
    const ret2 = await env.receipts.returnOffloadedDm({
      botId: 'bot-main',
      cloneId: '0123456789ab',
      deliveryId: 'd4',
      taskKey: 'bot-main/dm-d4/run',
      reason: 'retracted',
    })
    assert.equal(ret2.accepted, true)
    assert.equal(ret2.duplicate, true)

    // deliverCloneReport deduplicates on (cloneId, taskKey, outcome).
    const rep1 = await env.receipts.deliverCloneReport({ botId: 'bot-main', cloneId: '0123456789ab', cloneNumber: 2, taskKey: 't1', outcome: 'done', summary: 'ok' })
    const rep2 = await env.receipts.deliverCloneReport({ botId: 'bot-main', cloneId: '0123456789ab', cloneNumber: 2, taskKey: 't1', outcome: 'done', summary: 'ok' })
    assert.equal(rep1.accepted, true)
    assert.equal(rep2.duplicate, true)
  } finally { await env.cleanup() }
})
