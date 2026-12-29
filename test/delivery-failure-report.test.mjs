import assert from 'node:assert/strict'
import test from 'node:test'
import { AitermTransport } from '../src/aiterm-transport.mjs'

// delivery-failure-report.md: the code comes from acceptance, outcome and stage.
test('execution files a delivery failure under the code of its stage; TURN_TRACKING only for accepted input', async () => {
  const reports = []
  const transport = new AitermTransport({ client: {}, reportError: async report => { reports.push(report) } })
  const cases = [
    ['BOT_LAUNCH_FAILED', {}, 'SERVER_DELIVERY_LAUNCH_FAILED'],
    ['RESTART_RESUME_UNCONFIRMED', {}, 'SERVER_DELIVERY_LAUNCH_FAILED'],
    ['BOT_SEND_FAILED', {}, 'SERVER_DELIVERY_SEND_FAILED'],
    ['BOT_SEND_FAILED', { outcomeUnknown: true }, 'SERVER_DELIVERY_OUTCOME_UNKNOWN'],
    ['BOT_DELIVERY_FAILED', {}, 'SERVER_DELIVERY_FAILED'],
    ['BOT_DELIVERY_FAILED', { accepted: true, outcomeUnknown: true }, 'SERVER_TURN_TRACKING_FAILED'],
  ]
  for (const [index, [stage, context]] of cases.entries()) await transport.recordDeliveryFailure('bot-a', `d${index}`, stage, {}, context)
  assert.deepEqual(reports.map(({ code, module }) => [code, module]), cases.map(([, , code]) => [code, 'queue']))
})
