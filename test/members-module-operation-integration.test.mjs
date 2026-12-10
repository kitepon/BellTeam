import assert from 'node:assert/strict'
import test from 'node:test'
import { MembersAdmission } from '../src/members-admission.mjs'
import { createModuleOperationContext } from '../src/module-operation-context.mjs'
import { BotScheduler } from '../src/scheduler.mjs'
import { BotAdministration } from '../src/bot-administration.mjs'

const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done }); return { promise, resolve } }
const now = new Date('2030-01-01T00:00:01Z')
function gates() {
  const members = new MembersAdmission('members')
  // Kiro's conversation lifetime gate and real IPC are later integration boundaries.
  // Current-lease check: a fixed generation makes it the same lease and generation check as assertLease.
  const conversation = Object.assign(new MembersAdmission('conversation'), { assertCurrentLease(lease, expected) { return this.assertLease(lease, expected) } })
  return { members, conversation, operations: createModuleOperationContext({ membersAdmission: members, conversationAdmission: conversation }) }
}

test('real common reservation rejects either closed peer before scheduler or removal effects', async () => {
  for (const peer of ['members', 'conversation']) for (const operation of ['schedule', 'remove']) {
    if (peer === 'members' && operation === 'schedule') continue // held until resume, below
    const f = gates(), closed = f[peer].close()
    const unexpected = () => assert.fail('effect before both admissions')
    const bots = { refresh: unexpected, get: unexpected }, transport = { membersAdmission: f.members, stop: unexpected }
    const promise = operation === 'schedule'
      ? new BotScheduler({ registry: bots, transport, moduleOperations: f.operations }).runDue(now)
      : new BotAdministration({ bots, transport, moduleOperations: f.operations }).remove('bot-a')
    await assert.rejects(promise, { status: 503, outcome: 'not_accepted' })
    const other = peer === 'members' ? f.conversation : f.members
    await other.drain(other.close())
    await f[peer].drain(closed)
  }
})

test('a scheduler run during a members exchange is held until resume, then reserves both leases (a123)', async () => {
  const f = gates(), closed = f.members.close()
  let reached = false
  const bots = { async refresh(context) { reached = true; f.operations.assert(context) }, values: () => [] }
  const running = new BotScheduler({ registry: bots, transport: { membersAdmission: f.members }, moduleOperations: f.operations }).runDue(now)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(reached, false)
  await f.members.drain(closed); f.members.resume(closed)
  await running
  assert.equal(reached, true)
})

test('real combined admission holds both drains beyond deletion 202 until removal completion', async () => {
  const f = gates(), entered = deferred(), release = deferred(), completed = deferred()
  let context, tickets
  const bots = { async refresh(value) { context = value; f.operations.assert(value) }, get: () => ({ id: 'bot-a' }),
    async remove(id, value) { assert.equal(value, context); f.operations.assert(value); entered.resolve(); await release.promise; return { id } } }
  const admin = new BotAdministration({ bots, moduleOperations: f.operations, writeLog: line => assert.fail(line),
    rooms: { async removeBot(id, value) { assert.equal(value, context); f.operations.assert(value); tickets = [f.members.close(), f.conversation.close()] } },
    transport: { membersAdmission: f.members, async stop(bot, version, value) { assert.equal(value.allSessions, true); assert.equal(value.membersLease, context.membersLease); assert.equal(value.conversationLease, context.conversationLease); f.operations.assert(context) } } })
  const finish = f.operations.finish
  f.operations.finish = value => { finish(value); completed.resolve() }
  assert.deepEqual(await admin.remove('bot-a'), { deleting: 'bot-a' })
  await entered.promise
  let drained = false
  const drain = Promise.all([f.members.drain(tickets[0]), f.conversation.drain(tickets[1])]).then(() => { drained = true })
  await Promise.resolve(); assert.equal(drained, false)
  release.resolve(); await completed.promise; await drain
  assert.throws(() => f.operations.assert(context))
})
