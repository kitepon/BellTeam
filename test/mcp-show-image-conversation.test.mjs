import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDirectReceiptAssembly } from '../src/direct-receipt-assembly.mjs'
import { createConversationAssembly } from '../src/conversation-assembly.mjs'
import { createModuleExchangeMutex } from '../src/module-exchange-mutex.mjs'
import { MembersAdmission } from '../src/members-admission.mjs'
import { BellTeamMessenger } from '../src/messenger.mjs'
import { callShowImage } from '../src/mcp-show-image.mjs'

// The real conversation assembly (as direct-receipt-assembly.test.mjs builds it): a stub deliverMessage cannot see the sender rule that broke show_image on rabbit.
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'show-image-'))
  const membersAdmission = new MembersAdmission(), exchangeMutex = createModuleExchangeMutex()
  const bots = new Map([['bot-quincy', { id: 'bot-quincy', name: 'Quincy', session: 'quincy' }]])
  bots.refresh = async () => {}; bots.readRemovalStates = async () => ({ removals: [] }); bots.readMember = async () => {}
  const aiControl = { paused: true, watch: () => () => {}, admit() { this.assertEnabled(); return () => this.assertEnabled() }, assertEnabled() { if (this.paused) throw Object.assign(Error('paused'), { code: 'AI_GLOBAL_PAUSED' }) } }
  const services = { bots, aiControl }
  const conversation = createConversationAssembly({ root, membersAdmission, exchangeMutex, getServices: () => services,
    createProcess: () => ({ start: async () => {}, close: async () => {}, request() { assert.fail('direct receive entered child') } }) })
  const transport = { membersAdmission, watchQueue: () => () => {}, async close() {}, async notify() { return { delivery: 'running' } } }
  const legacy = new BellTeamMessenger({ bots, transport, logPath: join(root, 'logs/direct-messages.jsonl') })
  const direct = createDirectReceiptAssembly({ root, bots, transport, conversation, aiControl, exchangeMutex, assets: conversation.directAssets, legacy, onMessage: () => {}, onError: () => {} })
  services.directReceipts = direct.receipts
  await conversation.initialize()
  t.after(async () => { await direct.close(); await conversation.close(); await rm(root, { recursive: true, force: true }) })
  return { conversation, direct }
}

const images = [{ data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', mime: 'image/png', label: 'a' }]

test('show_image sent inside the seat bot scope is refused as the scheduler; the scheduler-scoped sender queues it (rabbit CONVERSATION_SENDER_FORBIDDEN)', async t => {
  const f = await fixture(t)
  const seat = { kind: 'bot', botId: 'bot-quincy' }
  const send = input => f.direct.messenger.sendmessage(input)
  // the broken wiring: the seat's own bot actor scope sends from 'scheduler'
  await assert.rejects(async () => f.conversation.run(seat, () => callShowImage({ args: { images }, from: 'bot-quincy', deliverMessage: send })), /CONVERSATION_SENDER_FORBIDDEN/)
  // the production wiring (application-runtime tools.scheduledMessage): the same call, sent in the scheduler scope
  const scheduledMessage = input => f.conversation.run({ kind: 'scheduler' }, () => send(input))
  const result = await f.conversation.run(seat, () => callShowImage({ args: { images }, from: 'bot-quincy', deliverMessage: scheduledMessage }))
  assert.equal(result.queued, 1)
  assert.ok(result.deliveryId)
})
