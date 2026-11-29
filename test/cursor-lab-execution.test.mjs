import assert from 'node:assert/strict'
import { chmod, mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createCursorLabExecution } from '../src/cursor-lab-execution.mjs'

test('private Cursor execution selects exactly the registered seat and its own ready agent', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cursor-lab-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const signer = join(root, 'cursor-execution/signer.sock')
  const selection = { memberId: 'bot-b3a126ba', terminalId: 'macbook', projectRoot: '/isolated/cursor' }
  const member = { id: selection.memberId, project: join(root, 'member'), harness: 'cursor', terminalId: selection.terminalId, projectRoot: selection.projectRoot }
  const bots = new Map([[member.id, member]])
  const keyReader = { owns: () => true, available: async () => ({ available: true, revision: 1 }), agentSocket: () => signer }
  const options = { selection, bots, keyReader, environment: {} }
  const unavailable = { code: 'CURSOR_LAB_EXECUTION_UNAVAILABLE' }
  await assert.rejects(createCursorLabExecution(options), unavailable)
  const fixture = await createCursorLabExecution({ ...options, privateDirectory: join(root, 'auth-mediation') })
  const setup = []
  const native = fixture.createNative({}, project => setup.push(project))
  assert.equal(native.seatProject, null)
  const launch = await native.launchOptions(member.project)
  assert.deepEqual(setup, [member.project])
  assert.equal(launch.env.AITERM_STATE_BASE, join(root, 'cursor-execution/aiterm-state'))
  await assert.rejects(native.launchOptions('/other-project'), unavailable)
  assert.throws(() => native.call('agent_launch', { harness: 'cursor-cli', session_name: member.id }), unavailable)
  assert.doesNotThrow(() => fixture.requireMember(member.id))
  assert.doesNotThrow(() => fixture.requireRoute(member.id, 'macbook', member.id))
  assert.throws(() => fixture.requireMember('bot-guide'), unavailable)
  assert.throws(() => fixture.requireRoute(member.id, 'macbook', 'another-session'), unavailable)
  assert.throws(() => fixture.requireRoute(member.id, 'other-terminal'), unavailable)
  assert.equal(fixture.keyReader.owns('other-terminal'), false)
  assert.deepEqual(await fixture.keyReader.available('macbook'), { available: false })

  const agent = createServer(connection => connection.end())
  await new Promise(resolve => agent.listen(signer, resolve))
  t.after(() => new Promise(resolve => agent.close(resolve)))
  await chmod(signer, 0o660)
  assert.deepEqual(await fixture.keyReader.available('macbook'), { available: false })
  await chmod(signer, 0o600)
  assert.deepEqual(await fixture.keyReader.available('macbook'), { available: true, revision: 1 })
  assert.equal(fixture.keyReader.agentSocket('macbook'), signer)

  bots.set(member.id, { ...member, projectRoot: '/unrelated' })
  assert.deepEqual(await fixture.keyReader.available('macbook'), { available: false })
  assert.throws(() => fixture.requireRoute(member.id, 'macbook'), unavailable)
})
