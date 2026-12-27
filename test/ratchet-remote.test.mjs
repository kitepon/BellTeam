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

const wrapperPath = fileURLToPath(new URL('../integrations/ratchet/bin/bellteam-ratchet.mjs', import.meta.url))
const configFor = (name, file) => { const dir = join(work, name); mkdirSync(dir); writeFileSync(join(dir, 'user-guidance'), '# list\n' + file + '\n'); return dir }
const config = configFor('config', rules)
const wrap = (harness, payload, env = {}) => spawnSync(process.execPath, [wrapperPath, 'hook', harness === 'grok' ? 'claude' : harness], { encoding: 'utf8', input: typeof payload === 'string' ? payload : JSON.stringify(payload),
  env: { ...process.env, BELLTEAM_RATCHET_CONFIG: config, BELLTEAM_RATCHET_PROFILE: 'public', ...env } }).stdout
const sized = n => 'ls ' + 'a'.repeat(n - 3)

test('a shell command of 65,536 bytes is denied on both paths for every harness; 65,535 is judged', async () => {
  for (const harness of HARNESSES) {
    for (const [command, over] of [[sized(65535), false], [sized(65536), true], ['ls ' + 'あ'.repeat(21845), true]]) {
      const payload = shell(harness, command)
      const out = wrap(harness, payload)
      assert.equal(/custom-rules-too-large/.test(out), over, harness + ' ' + out.slice(0, 200))
      if (over) assert.ok(denied(out), harness)
      assert.equal((await evaluateRemote({ harness, body: Buffer.from(JSON.stringify(payload)), rules })).status, over ? 413 : 200, harness)
    }
  }
  const patch = { session_id: 's', cwd: terminal, tool_name: 'apply_patch', tool_input: { command: '*** Begin Patch\n*** Add File: a.env\n+' + 'a'.repeat(70000) + '\n*** End Patch' } }
  const tree = join(work, 'tree'); mkdirSync(tree); writeFileSync(join(tree, '.git'), 'gitdir: x\n') // upstream is silent outside a Git tree
  assert.match(wrap('codex', { ...patch, cwd: tree }), /no-env/)
  assert.match((await evaluateRemote({ harness: 'codex', body: Buffer.from(JSON.stringify(patch)), rules })).output, /no-env/)
})

test('oversized stdin is denied only where rules and the binary exist', async () => {
  const write = { session_id: 's', cwd: terminal, tool_name: 'Write', tool_input: { file_path: 'a.env', content: 'a'.repeat(MAX_BODY) } }
  assert.match(wrap('claude', write), /custom-rules-too-large/)
  assert.equal(wrap('claude', write, { BELLTEAM_RATCHET_CONFIG: configFor('none', join(work, 'none.md')) }), '')
  assert.equal(wrap('claude', write, { BELLTEAM_RATCHET_BIN: '/nonexistent' }), '')
  const body = JSON.stringify({ cwd: '/', tool_name: 'Write', tool_input: { content: '' } })
  const grown = Buffer.from(body.replace('""', '"' + 'a'.repeat(MAX_BODY - body.length) + '"'))
  assert.equal(grown.length, MAX_BODY) // the marker cwd then pushes it over
  assert.equal((await evaluateRemote({ harness: 'claude', body: grown, rules })).status, 413)
})

baseTest('an upstream failure warns instead of passing silently; a local denial wins', () => {
  const stub = (name, script) => { const file = join(work, name); writeFileSync(file, '#!/bin/sh\n' + script + '\n', { mode: 0o755 }); return file }
  const fail = stub('fail', 'exit 3')
  for (const bin of [fail, stub('slow', 'exec sleep 10')]) {
    assert.match(JSON.parse(wrap('claude', shell('claude', 'ls'), { BELLTEAM_RATCHET_BIN: bin })).systemMessage, /custom-rules-unavailable/)
  }
  assert.equal(JSON.parse(wrap('cursor', shell('cursor', 'ls'), { BELLTEAM_RATCHET_BIN: fail })).permission, 'allow')
  assert.equal(JSON.parse(wrap('antigravity', shell('antigravity', 'ls'), { BELLTEAM_RATCHET_BIN: fail })).decision, 'allow')
  const gated = wrap('claude', shell('claude', 'git push --force'), { BELLTEAM_RATCHET_BIN: fail, BELLTEAM_RATCHET_PROFILE: '' })
  assert.ok(denied(gated)); assert.doesNotMatch(gated, /custom-rules-unavailable/)
  const early = wrap('claude', shell('claude', 'ls ' + 'a'.repeat(60000)), { BELLTEAM_RATCHET_BIN: stub('early', 'exit 0') }) // exits before reading stdin
  assert.equal(early, '')
  const unreadable = configFor('unreadable', work) // a directory: EISDIR
  assert.match(wrap('claude', shell('claude', 'ls'), { BELLTEAM_RATCHET_CONFIG: unreadable, BELLTEAM_RATCHET_BIN: stub('ok', 'exit 0') }), /custom-rules-unavailable/)
})

baseTest('Windows terminal paths are made relative across separators and drive-letter case', () => {
  const i = relativize({ cwd: 'c:\\bt\\bots\\b\\sub', bellteam_git_root: 'C:\\bt\\bots\\b', tool_input: { file_path: 'C:/bt/bots/b/a.env', path: 'x.env' } })
  assert.deepEqual(i.tool_input, { file_path: 'a.env', path: 'sub/x.env' })
})
