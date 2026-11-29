import test from 'node:test'
import assert from 'node:assert/strict'
import { createBoundStreamSender, createExecutionSeatStreamPort } from '../src/application-services.mjs'
import { MachineStream } from '../src/machine-stream.mjs'

test('the parent offers and dispatches launch-bound answers only on a supporting active engine', async () => {
  const bot = { id: 'bot-fixture' }
  const input = { lines: ['answer'], expected_launch_id: 'a'.repeat(32) }
  const calls = []
  let currentVersionId = 'old', available = true, dispatchError
  const execution = {
    controller: { snapshot: () => ({ available, currentVersionId }) },
    transport: {
      streamSend: () => assert.fail('A bound answer used the legacy send'),
      streamSendBound: async (...args) => {
        calls.push(args)
        if (dispatchError) throw dispatchError
        return { accepted: 1 }
      },
    },
  }
  const getSend = createBoundStreamSender({ getExecution: () => execution, bots: new Map([[bot.id, bot]]),
    support: new Map([['old', false], ['new', true]]) })
  const unavailable = { code: 'STREAM_LAUNCH_FENCE_UNAVAILABLE', status: 503, effect: 'not_started' }

  assert.equal(getSend(), undefined)
  currentVersionId = 'new'
  const send = getSend()
  assert.deepEqual(await send(bot.id, input), { accepted: 1 })
  assert.deepEqual(calls, [[bot, input]])

  currentVersionId = 'old'
  assert.equal(getSend(), undefined)
  await assert.rejects(send(bot.id, input), unavailable)
  assert.equal(calls.length, 1)

  currentVersionId = 'new'
  available = false
  assert.equal(getSend(), undefined)
  available = true
  dispatchError = Object.assign(new Error(), { code: 'EXECUTION_REQUEST_INVALID' })
  await assert.rejects(getSend()(bot.id, input), unavailable)
  dispatchError = Object.assign(new Error(), { code: 'STREAM_SEND_OUTCOME_UNKNOWN' })
  await assert.rejects(getSend()(bot.id, input), error => error === dispatchError)
})

test('history identity is opt-in at both ends of the parent port', () => {
  class LegacyReceiver {
    cursor(botId) { return botId }
    ingest(envelope) { return envelope }
  }
  const identityReceiver = new MachineStream({ root: '/unused', bots: new Map() })
  const legacyReceiver = new LegacyReceiver()
  const oldFactory = { supportsSeatStream: true, supportsSeatStreamDisplay: true }
  const currentFactory = { ...oldFactory, supportsSeatStreamHarnessIdentity: true }
  assert.deepEqual(createExecutionSeatStreamPort({}, identityReceiver), {})
  const portKeys = (factory, receiver) => Object.keys(createExecutionSeatStreamPort(factory, receiver).seatStream)
  const legacyKeys = ['cursor', 'ingest', 'displayFromStream']
  assert.deepEqual(portKeys(oldFactory, legacyReceiver), legacyKeys)
  assert.deepEqual(portKeys(oldFactory, identityReceiver), legacyKeys)
  assert.deepEqual(portKeys(currentFactory, legacyReceiver), legacyKeys)
  const { seatStream } = createExecutionSeatStreamPort(currentFactory, identityReceiver)
  assert.deepEqual(Object.keys(seatStream), [...legacyKeys, 'harnessIdentity'])
  assert.equal(seatStream.harnessIdentity, true)
  assert.equal(seatStream.cursor('bot-fixture'), null)
})
