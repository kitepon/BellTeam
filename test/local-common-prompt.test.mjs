import assert from 'node:assert/strict'
import test from 'node:test'

import { AitermTransport } from '../src/aiterm-transport.mjs'

// Local official Antigravity ACP gets the managed global text once, on the launch itself, for the normal and the fallback seat.
test('a local Antigravity launch carries the global common text as append_system_prompt, others do not', async () => {
  const asked = []
  const launchContext = async (botId, input) => { asked.push([botId, input]); return { text: 'COMMON+OWNER', revision: '0'.repeat(16) } }
  const transport = new AitermTransport({ client: { call: async () => ({}) }, launchContext })
  const local = { id: 'bot-a', harness: 'antigravity', project: '/tmp/a' }
  const normal = await transport.localCommonPrompt(local, 'antigravity-machine', { sessionName: 'bot-a', setupTest: false })
  const fallback = await transport.localCommonPrompt({ ...local, harness: 'antigravity' }, 'antigravity-machine', { sessionName: 'bot-a-1st-fallbackabc', setupTest: false })
  assert.deepEqual(normal, { append_system_prompt: 'COMMON+OWNER' })
  assert.deepEqual(fallback, normal)
  assert.deepEqual(asked.map(([, input]) => input.scope), ['global', 'global'])
  assert.deepEqual(await transport.localCommonPrompt(local, 'claude-code', { sessionName: 'x', setupTest: false }), {})
  assert.deepEqual(await transport.localCommonPrompt({ ...local, terminalId: 'macbook', projectRoot: '/Users/x' }, 'antigravity-machine', { sessionName: 'x', setupTest: false }), {})
  assert.deepEqual(await transport.localCommonPrompt(local, 'antigravity-machine', { sessionName: 'x', setupTest: true }), {})
  assert.equal(asked.length, 2)
  await transport.close()
})
