import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { setup } from '../integrations/opencode/bellteam-hooks/server.js'

// The hook denies "stop", and otherwise rewrites the command and adds a warning.
const HOOK = `let s='';process.stdin.on('data',c=>s+=c).on('end',()=>{const p=JSON.parse(s)
if(p.hook_event_name==='UserPromptSubmit')return process.stdout.write('context')
if(p.tool_name==='mcp__call-bridge__call_send')return process.stdout.write(JSON.stringify({systemMessage:'named'}))
if(p.tool_input.command==='stop'){process.stderr.write('no');process.exit(2)}
process.stdout.write(JSON.stringify({systemMessage:'warn',hookSpecificOutput:{updatedInput:{command:'new'}}}))})`

test('names, deny, rewrite, warnings and finished turns', async t => {
  const home = await mkdtemp(join(tmpdir(), 'bellteam-opencode-plugin-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  await mkdir(join(home, '.config/opencode'), { recursive: true })
  await writeFile(join(home, 'hook.js'), HOOK)
  await writeFile(join(home, 'throughline'), `#!/bin/sh\ncat >> '${home}/turns'; echo >> '${home}/turns'\n`)
  await chmod(join(home, 'throughline'), 0o755)
  const hooks = [{ type: 'command', command: `"${process.execPath}" "${join(home, 'hook.js')}"` }]
  await writeFile(join(home, '.config/opencode/bellteam-hooks.json'), JSON.stringify({
    hooks: { UserPromptSubmit: [{ hooks }], PreToolUse: [{ matcher: 'Bash|mcp__.*', hooks }] }, servers: ['call-bridge'], throughline: join(home, 'throughline'),
  }))
  const registered = {}
  const keep = async (name, body) => { registered[name] = body }
  await setup({
    tool: { hook: keep },
    session: {
      hook: keep,
      get: async () => ({ location: { directory: home } }),
      context: async () => [
        { type: 'user', text: 'cut', time: { created: 4 } },
        { type: 'user', text: 'q', time: { created: 5 } },
        { type: 'assistant', content: [{ type: 'reasoning', text: 'r' }, { type: 'text', text: 'a' }], time: { created: 6, completed: 7 } },
        { type: 'user', text: 'unanswered', time: { created: 8 } },
      ],
    },
  }, { home, env: process.env })

  await registered.prompt({ sessionID: 's', prompt: { text: 'q' } })
  const step = { sessionID: 's', messages: [] }
  await registered['experimental.step'](step)
  assert.deepEqual(step.messages, [{ text: 'context' }])

  const call = { sessionID: 's', id: 'c1', tool: 'shell', input: { command: 'old', workdir: '/w' } }
  await registered['execute.before'](call)
  assert.deepEqual(call.input, { command: 'new', workdir: '/w' })
  const after = { sessionID: 's', id: 'c1', result: { output: 'out' } }
  await registered['execute.after'](after)
  assert.deepEqual(after.result.content, [{ type: 'text', text: 'out' }, { type: 'text', text: 'warn' }])

  await assert.rejects(registered['execute.before']({ sessionID: 's', id: 'c2', tool: 'shell', input: { command: 'stop' } }), { message: 'no' })
  const mcp = { sessionID: 's', id: 'c3', tool: 'call-bridge_call_send', input: {} }
  await registered['execute.before'](mcp)
  const failed = { sessionID: 's', id: 'c3' }
  await registered['execute.after'](failed)
  const next = { sessionID: 's', messages: [] }
  await registered['experimental.step'](next)
  assert.deepEqual(next.messages, [{ text: 'named' }])

  await registered['experimental.idle']({ sessionID: 's' })
  await registered['experimental.idle']({ sessionID: 's' })
  const sent = (await readFile(join(home, 'turns'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  assert.equal(sent.length, 1)
  assert.deepEqual(sent[0].turns, [{ turnNumber: 7, user: 'cut\nq', assistant: 'a', completedAt: new Date(7).toISOString() }])
})
