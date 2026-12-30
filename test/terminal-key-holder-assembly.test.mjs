import assert from 'node:assert/strict'
import test from 'node:test'
import { createApplicationTerminalKeyHolder } from '../src/application-services.mjs'
import { AUTH_CLIENT, TERMINAL_AGENT_PATH } from '../src/terminal-key-holder.mjs'

const callerBotId = 'bot-0123abcd'
const terminalId = 'rabbit-acp-lab'
const keyName = 'rabbit-lab'
const configuration = JSON.stringify({ callerBotId, terminalId, keyName })
const callerProject = '/srv/bellteam/bots/bot-0123abcd'
const TERMINAL_KEY_OPERATOR = 'bot-000000aa'
const keyConfig = { operator: TERMINAL_KEY_OPERATOR, keys: { 'fox-windows': 'fox', macbook: 'macbook', 'rabbit-linux': 'rabbit' } }
const isHolder = args => args[0] === 'BELLTEAM_OOM_BIAS=0'
const bots = new Map([[callerBotId, { project: callerProject }], [TERMINAL_KEY_OPERATOR, { project: '/standard-holder' }]])

test('ordinary startup selects one broker key and uses the registered caller project', async t => {
  const calls = []
  const holder = createApplicationTerminalKeyHolder({ keyConfig,
    configuration, bots, report: assert.fail,
    seatRunner(project, environment) {
      assert.equal(project, callerProject)
      assert.deepEqual(environment, { environment: 'base' })
      return (command, args, { signal }) => {
        calls.push({ command, args })
        if (isHolder(args)) return new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
        return { stdout: '256 SHA256:fixture rabbit-lab (ED25519)\n' }
      }
    },
  })
  t.after(() => holder.stop())

  assert.equal(holder.owns('rabbit-linux'), false)
  assert.equal(holder.owns(terminalId), true)
  const socket = holder.agentSocket(terminalId)
  assert.notEqual(socket, TERMINAL_AGENT_PATH)
  assert.deepEqual(await holder.available(terminalId), { available: true, revision: 1 })
  assert.equal(calls.length, 2)
  assert.equal(calls[0].command, '/usr/bin/env')
  assert.deepEqual(calls[0].args.slice(0, 5), ['BELLTEAM_OOM_BIAS=0', AUTH_CLIENT, 'ssh', keyName, '--'])
  assert.equal(calls[0].args.at(-1), socket)
  assert.deepEqual(calls[1].args, [`SSH_AUTH_SOCK=${socket}`, 'ssh-add', '-l'])
})

test('an operator Bot registered after assembly is used by the next holder run; no operator means no holder', async t => {
  const late = new Map(), projects = []
  const holder = createApplicationTerminalKeyHolder({ keyConfig, bots: late,
    seatRunner(project) { projects.push(project); return (command, args, { signal } = {}) => isHolder(args)
      ? new Promise(resolve => signal.addEventListener('abort', resolve, { once: true })) : { stdout: '' } } })
  t.after(() => holder.stop())
  late.set(TERMINAL_KEY_OPERATOR, { project: '/late' })
  holder.start()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(projects, ['/late'])
  assert.equal(createApplicationTerminalKeyHolder({ keyConfig: { operator: null, keys: {} }, bots: late }), null)
})

test('an absent setting retains the default holder and a bad selection never falls through to it', () => {
  const holder = createApplicationTerminalKeyHolder({ keyConfig,
    bots,
    seatRunner(project) {
      assert.equal(project, '/standard-holder')
      return assert.fail
    },
  })
  assert.equal(holder.owns('fox-windows'), true)
  assert.equal(holder.agentSocket('fox-windows'), TERMINAL_AGENT_PATH)

  const errors = []
  for (const value of ['{', JSON.stringify({ callerBotId: TERMINAL_KEY_OPERATOR, terminalId, keyName }),
    JSON.stringify({ callerBotId, terminalId, keyName: 'rabbit' })]) {
    assert.equal(createApplicationTerminalKeyHolder({ keyConfig,
      configuration: value, bots, seatRunner: assert.fail, report: error => errors.push(error.code),
    }), null)
  }
  assert.deepEqual(errors, Array(3).fill('TERMINAL_KEY_HOLDER_CONFIG_INVALID'))
})
