import baseTest from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { HARNESSES, MAX_BODY, evaluateRemote, relativize, remoteHooks } from '../integrations/ratchet/bin/bellteam-ratchet-remote.mjs'

// Needs the pinned binary: integrations/ratchet/install.sh --in-tree
const skip = !existsSync(fileURLToPath(new URL('../integrations/ratchet/bin/ratchet', import.meta.url))) && 'run integrations/ratchet/install.sh --in-tree first'
const test = (name, fn) => baseTest(name, { skip }, fn)
const work = mkdtempSync(join(tmpdir(), 'bt-ratchet-remote-'))
const terminal = join(work, 'bots', 'bot-x'); mkdirSync(terminal, { recursive: true }) // a terminal Bot folder is not a Git tree
const rules = join(work, 'custom-rules.md')
const rule = (id, when, deny, bad) => ['## ' + id, '', '```rule', 'when: ' + when, 'level: enforce', 'deny: ' + deny, 'say: ' + id, 'fix: ask', 'ok: ls', 'bad: ' + bad, '```', ''].join('\n')
writeFileSync(rules, rule('no-rm', 'run', 'rm -rf *', 'rm -rf x') + rule('no-env', 'write', '*.env', 'a.env'))

const server = createServer((request, response) => {
  const chunks = []
  request.on('data', c => chunks.push(c))
  request.on('end', async () => {
    if (request.headers.authorization !== 'Bearer t') return response.writeHead(400).end()
    const harness = new URL(request.url, 'http://x').searchParams.get('harness')
    const { status, output } = await evaluateRemote({ harness, body: Buffer.concat(chunks), rules })
    response.writeHead(status).end(output)
  })
})
baseTest.before(() => new Promise(resolve => server.listen(0, '127.0.0.1', resolve)))
baseTest.after(() => server.close())
const url = () => 'http://127.0.0.1:' + server.address().port + '/api/seat-mcp/ratchet'
const commandOf = harness => {
  const find = node => typeof node?.command === 'string' ? node.command : node && typeof node === 'object' ? Object.values(node).map(find).find(Boolean) : undefined
  return find(remoteHooks(harness))
}
const run = (harness, payload, env = {}) => new Promise(resolve => {
  const base = { ...process.env, AITERM_SESSION_ID: 'bot-x', BELLTEAM_RATCHET_URL: url(), BELLTEAM_MCP_TOKEN: 't', ...env }
  for (const key of Object.keys(base)) if (base[key] === null) delete base[key]
  const child = spawn('sh', ['-c', commandOf(harness)], { cwd: terminal, env: base })
  let out = ''
  child.stdout.on('data', c => { out += c })
  child.on('close', code => resolve({ code, out }))
  child.stdin.on('error', () => {})
  child.stdin.end(JSON.stringify(payload))
})
const shell = (harness, command) => harness === 'antigravity'
  ? { conversationId: 'c', workspacePaths: [terminal], toolCall: { name: 'run_command', args: { CommandLine: command } } }
  : { session_id: 's', cwd: terminal, hook_event_name: 'PreToolUse', tool_name: harness === 'cursor' ? 'Shell' : harness === 'grok' ? 'run_terminal_command' : 'Bash', tool_input: { command }, command }
const denied = out => { const o = JSON.parse(out); return (o.hookSpecificOutput?.permissionDecision ?? o.permission ?? o.decision) === 'deny' }

test('a saved rule denying rm -rf x blocks it on every remote harness; other commands are not denied', async () => {
  for (const harness of HARNESSES) {
    const blocked = await run(harness, shell(harness, 'rm -rf x'))
    assert.equal(blocked.code, 0, harness); assert.ok(denied(blocked.out), harness + ' ' + blocked.out); assert.match(blocked.out, /no-rm/, harness)
    const fine = await run(harness, shell(harness, 'ls'))
    assert.ok(fine.out === '' || !denied(fine.out), harness + ' ' + fine.out)
    assert.doesNotMatch(fine.out, /custom-rules/, harness)
  }
})

test('concurrent calls are all judged (Grok may call twice for one tool use)', async () => {
  const body = Buffer.from(JSON.stringify(shell('claude', 'rm -rf x')))
  const all = await Promise.all(Array.from({ length: 200 }, () => evaluateRemote({ harness: 'claude', body, rules })))
  for (const r of all) assert.match(r.output, /no-rm/)
})

// upstream's 100 ms watchdog passes a slow judgement in silence, so both hook paths must stretch it
baseTest('both evaluation paths stretch the upstream deadline past their own timeout', async () => {
  const stub = join(work, 'stub'); writeFileSync(stub, '#!/bin/sh\necho "scale=$RATCHET_DEADLINE_SCALE"\n', { mode: 0o755 })
  assert.equal((await evaluateRemote({ harness: 'claude', body: Buffer.from('{}'), rules, bin: stub })).output, 'scale=100')
  const wrapper = fileURLToPath(new URL('../integrations/ratchet/bin/bellteam-ratchet.mjs', import.meta.url))
  const r = spawnSync(process.execPath, [wrapper, 'hook', 'claude'], { encoding: 'utf8', input: JSON.stringify(shell('claude', 'ls')), env: { ...process.env, BELLTEAM_RATCHET_BIN: stub, BELLTEAM_RATCHET_PROFILE: 'public' } })
  assert.equal(r.stdout, 'scale=100')
})

test('a write rule matches a terminal absolute path under the Bot folder', async () => {
  const write = await run('claude', { session_id: 's', cwd: terminal, tool_name: 'Write', tool_input: { file_path: join(terminal, 'a.env'), content: '1' } })
  assert.match(write.out, /no-env/)
})

test('an unreachable or refusing server never stops the call and is never silent; a user CLI stays silent', async () => {
  for (const env of [{ BELLTEAM_RATCHET_URL: 'http://127.0.0.1:1/x' }, { BELLTEAM_RATCHET_URL: null }, { BELLTEAM_MCP_TOKEN: 'wrong' }]) {
    const r = await run('claude', shell('claude', 'rm -rf x'), env)
    assert.equal(r.code, 0); assert.match(JSON.parse(r.out).systemMessage, /custom-rules-unavailable/)
  }
  const own = await run('claude', shell('claude', 'rm -rf x'), { BELLTEAM_RATCHET_URL: null, AITERM_SESSION_ID: null })
  assert.equal(own.out, '')
})

test('a call too large to judge is denied only while rules exist', async () => {
  const big = await run('claude', shell('claude', 'ls ' + 'a'.repeat(MAX_BODY)))
  assert.match(big.out, /custom-rules-too-large/); assert.ok(denied(big.out))
  assert.deepEqual(await evaluateRemote({ harness: 'claude', body: Buffer.alloc(MAX_BODY + 1), rules: join(work, 'none.md') }), { status: 200, output: '' })
})

baseTest('Windows terminal paths are made relative across separators and drive-letter case', () => {
  const i = relativize({ cwd: 'c:\\bt\\bots\\b\\sub', bellteam_git_root: 'C:\\bt\\bots\\b', tool_input: { file_path: 'C:/bt/bots/b/a.env', path: 'x.env' } })
  assert.deepEqual(i.tool_input, { file_path: 'a.env', path: 'sub/x.env' })
})
