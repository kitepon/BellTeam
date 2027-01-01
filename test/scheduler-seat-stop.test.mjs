import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { BotScheduler, runShellCommand } from '../src/scheduler.mjs'
import { createSeatProcessRunner } from '../src/seat-process.mjs'

// The real seat runner with the privileged sudo entry replaced by a plain long-lived child.
const seatRunner = project => createSeatProcessRunner(project, { spawn: (_command, _args, options) => spawn('sleep', ['30'], options) })

test('interruptCommands confirms the stop of a running seat command', async () => {
  const scheduler = new BotScheduler({ registry: {}, messenger: { sendmessage: async () => assert.fail('no notice') },
    runCommand: request => runShellCommand(request, { seatProject: request.cwd, seatRunner }) })
  const done = scheduler.runCommandSchedule({ id: 'bot', project: '/synthetic' }, { id: 's', command: 'true' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(await scheduler.interruptCommands(), true)
  assert.equal((await done).stopConfirmed, true)
})
