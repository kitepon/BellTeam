import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MAX_BODY, RESTRICTION_RULE, evaluateRemote, remoteHookCommand } from '../integrations/ratchet/bin/bellteam-ratchet-remote.mjs'

const work = mkdtempSync(join(tmpdir(), 'bt-diagram-gate-'))
test.after(() => rmSync(work, { recursive: true, force: true }))
const wrapper = fileURLToPath(new URL('../integrations/ratchet/bin/bellteam-ratchet.mjs', import.meta.url))
const state = join(work, 'state', 'diagram-gate'), bot = join(work, 'bots', 'bot-x')
mkdirSync(join(state, 'sessions'), { recursive: true }); mkdirSync(bot, { recursive: true })
const git = (dir, ...args) => { const r = spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr) }
const file = (path, text = 'x\n') => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, text) }
const clone = (name, url) => {
  const dir = join(bot, 'work', name); mkdirSync(dir, { recursive: true }); git(dir, 'init', '-q', '-b', 'main'); git(dir, 'remote', 'add', 'origin', url)
  file(join(dir, 'docs/architecture/modules/app/module.json'), JSON.stringify({ botId: 'bot-x', source: ['src/'] }))
  file(join(dir, 'docs/architecture/modules/other/module.json'), JSON.stringify({ botId: 'bot-y', source: ['lib/'] }))
  file(join(dir, 'src/a.mjs')); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'base'); git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
  return dir
}
const repo = clone('r', 'https://token@github.com/Owner/Repo.git'), other = clone('o', 'git@github.com:owner/free.git')
const config = (extra = {}) => writeFileSync(join(state, 'config.json'), JSON.stringify({ schema: 'bellteam.diagram-gate-config.v1', listedRepos: ['owner/repo'], ...extra }))
const session = (tasks, name = 'bot-x') => writeFileSync(join(state, 'sessions', name + '.json'), JSON.stringify({ schema: 'bellteam.diagram-gate-session.v1', botId: 'bot-x', sessionName: name, tasks }))
const task = (recorded, branched = false) => ({ project: 'p', plan: 'pl', task: 't', recorded, branched })
const env = (name = 'bot-x') => ({ ...process.env, BELLTEAM_PROJECT: bot, BELLTEAM_ROOT: work, AITERM_SESSION_ID: name, BELLTEAM_RATCHET_BIN: join(work, 'no-binary') })
const hook = (tool_name, tool_input, { harness = 'claude', name, cwd = bot, profile } = {}) => {
  const r = spawnSync(process.execPath, [wrapper, 'hook', harness], { cwd, encoding: 'utf8', env: { ...env(name), BELLTEAM_RATCHET_PROFILE: profile ?? 'public' }, input: JSON.stringify({ session_id: 's', cwd, tool_name, tool_input }) })
  assert.equal(r.status, 0, r.stderr)
  return r.stdout
}
const denied = out => { const o = out && JSON.parse(out); return (o?.hookSpecificOutput?.permissionDecision ?? o?.permission ?? o?.decision) === 'deny' }
const reason = out => JSON.parse(out).hookSpecificOutput.permissionDecisionReason
const edit = (path, options) => hook('Edit', { file_path: path }, options)
const bash = (command, options) => hook('Bash', { command }, options)
const code = join(repo, 'src/a.mjs')

test('no list is silent; a listed repository refuses code, not Markdown, other folders or other repositories', () => {
  assert.equal(edit(code), '')
  config({ listedRepos: [] }); assert.equal(edit(code), '')
  config()
  assert.match(reason(edit(code)), /\[diagram-gate\] src\/a\.mjs in Owner\/Repo is code.*Module app owns it.*todo start/)
  assert.equal(edit(join(repo, 'docs/x.md')), ''); assert.equal(edit(join(repo, 'docs/module.c4')), ''); assert.ok(denied(edit(join(repo, 'src/a.machine.json')))); assert.ok(denied(hook('apply_patch', { command: '*** Begin Patch\n*** Update File: src/a.mjs\n*** Update File: docs/module.c4\n*** End Patch' }, { cwd: repo }))); assert.equal(edit(join(work, 'scratch.sh')), ''); assert.equal(edit(join(other, 'src/a.mjs')), '')
})

test('the five places, both profiles', () => {
  config(); session([])
  assert.ok(denied(hook('apply_patch', { command: '*** Begin Patch\n*** Update File: work/r/docs/a.md\n*** Add File: work/r/src/new.ts\n*** End Patch' }, { harness: 'codex' })))
  for (const command of ['echo 1 > work/r/src/b.mjs', 'cd work/r && tee src/b.mjs', "sed -i 's/x/y/' " + code, 'cat <<EOF > work/r/src/c.py\nx > y\nEOF', "bash -c 'echo 1 >> work/r/src/b.mjs'"]) assert.ok(denied(bash(command)), command)
  for (const command of ['echo "a > work/r/src/b.mjs"', 'cat work/r/src/a.mjs > /dev/null 2>&1', 'echo 1 > work/r/notes.md', 'git -C work/r commit -m nothing', 'cat <<EOF\necho > work/r/src/b.mjs\nEOF']) assert.equal(bash(command), '', command)
  file(code, 'changed\n')
  assert.ok(denied(bash('git -C work/r commit -am "fix > all"'))); assert.ok(denied(bash('cd work/r && git add -A && git commit -m x'))); assert.ok(denied(bash('git -C work/r commit -m x src/a.mjs')))
  assert.equal(bash('git -C work/r commit -m x'), '')
  git(repo, 'add', 'src/a.mjs'); assert.ok(denied(bash('git -C work/r commit -m x', { profile: '' })))
  assert.equal(bash('cd work/r && gh pr create --fill'), '')
  git(repo, 'checkout', '-qb', 'feature'); git(repo, 'commit', '-qm', 'code')
  assert.ok(denied(bash('cd work/r && gh pr create --draft --fill'))); assert.ok(denied(bash('cd work/r && gh pr create -B main -H me:feature --fill')))
  assert.ok(denied(hook('mcp__github__create_pull_request', { owner: 'owner', repo: 'repo', draft: true }, { cwd: repo })))
  git(repo, 'checkout', '-q', 'main')
  assert.ok(denied(hook('mcp__repopatch__patch_files', { repo: 'owner/repo', changes: [{ path: 'src/a.mjs' }] })))
  assert.equal(hook('mcp__repopatch__patch_files', { repo: 'owner/repo', changes: [{ path: 'docs/a.md' }] }), '')
  assert.ok(denied(hook('mcp__github__push_files', { owner: 'owner', repo: 'repo', files: [{ path: 'x.js' }] })))
  assert.ok(denied(hook('mcp__github__delete_file', { owner: 'owner', repo: 'repo' })))
})

test('the command named follows the held task, the module owner and the session', () => {
  config()
  session([task(false)]); assert.match(reason(edit(code)), /todo diagrams set --plan pl --task t --function/)
  assert.match(reason(edit(join(repo, 'lib/b.mjs'))), /todo diagrams need .*--lane bot-y.*set --plan pl/)
  session([task(false, true)]); assert.match(reason(edit(code)), /is branched.*todo diagrams need/)
  session([task(true), task(false, true)]); assert.equal(edit(code), '')
  assert.match(reason(edit(code, { name: 'bot-x-1st-a1-clone-0123456789ab' })), /todo start/)
  for (const name of ['bot-x-fork-0123456789ab', 'helper-1']) assert.match(reason(edit(code, { name })), /side\/helper session/)
  assert.equal(edit(code, { name: '../x' }), '')
})

test('warnOnly and unreadable files warn the model without granting a permission', () => {
  config({ warnOnly: true }); session([])
  const warned = JSON.parse(edit(code))
  assert.equal(warned.hookSpecificOutput.hookEventName, 'PreToolUse'); assert.equal(warned.hookSpecificOutput.permissionDecision, undefined)
  assert.match(warned.hookSpecificOutput.additionalContext, /warning only/); assert.match(JSON.parse(bash('echo 1 > ' + code)).systemMessage, /warning only/)
  assert.equal(JSON.parse(edit(code, { harness: 'cursor' })).permission, 'allow')
  config()
  writeFileSync(join(state, 'sessions', 'bot-x.json'), '{'); assert.match(JSON.parse(edit(code)).systemMessage, /cannot be read \(not JSON\)/)
  session([])
  writeFileSync(join(state, 'config.json'), '{"schema":"other"}'); assert.match(JSON.parse(edit(code)).systemMessage, /wrong schema/)
  config(); chmodSync(join(state, 'config.json'), 0)
  if (process.getuid?.()) assert.match(JSON.parse(edit(code)).systemMessage, /EACCES/)
  chmodSync(join(state, 'config.json'), 0o644)
})

test('remote route: the terminal hook sends what it sees and the server judges it', async t => {
  config(); session([])
  const seen = []
  const server = createServer((request, response) => {
    const chunks = []
    request.on('data', c => chunks.push(c))
    request.on('end', async () => {
      seen.push(request.headers['x-bellteam-ratchet-git'])
      const { status, output } = await evaluateRemote({ harness: 'claude', body: Buffer.concat(chunks), botId: 'bot-x', sessionName: 'bot-x', git: request.headers['x-bellteam-ratchet-git'], gateDir: state, rules: join(work, 'none'), remind: false })
      response.writeHead(status).end(output)
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const run = (tool_name, tool_input) => new Promise(resolve => {
    const child = spawn('sh', ['-c', remoteHookCommand('claude')], { cwd: bot, env: { ...env(), BELLTEAM_RATCHET_URL: 'http://127.0.0.1:' + server.address().port + '/r' } })
    let out = ''
    child.stdout.on('data', c => { out += c })
    child.on('close', () => resolve(out))
    child.stdin.end(JSON.stringify({ session_id: 's', cwd: bot, tool_name, tool_input }))
  })
  assert.ok(remoteHookCommand('antigravity').length < 8000, String(remoteHookCommand('antigravity').length))
  assert.match(reason(await run('Edit', { file_path: code })), /src\/a\.mjs in Owner\/Repo/)
  assert.doesNotMatch(seen.at(-1), /token/)
  assert.ok(denied(await run('apply_patch', { command: '*** Update File: /tmp/n.md\n*** Update File: work/r/src/a.mjs' })))
  assert.ok(denied(await run('Bash', { command: 'echo 1 | tee work/r/src/a.mjs' })))
  file(code, 'again\n'); git(repo, 'add', 'src/a.mjs')
  assert.ok(denied(await run('Bash', { command: 'git -C work/r commit -m x' })))
  git(repo, 'checkout', '-q', '--force', 'feature')
  assert.ok(denied(await run('Bash', { command: 'cd work/r && gh pr create --fill' })))
  assert.equal(await run('Edit', { file_path: join(other, 'src/a.mjs') }), '')
  assert.equal(await run('Bash', { command: 'ls' }), '')
  const big = Buffer.alloc(MAX_BODY + 1, 'x')
  assert.deepEqual(await evaluateRemote({ harness: 'claude', body: big, botId: 'bot-x', sessionName: 'bot-x', gateDir: state, rules: join(work, 'none') }), { status: 200, output: '' })
})

test('the restriction rule: once per session, in the refusal or as a notice, never a refusal of its own', async () => {
  const tmp = join(work, 'tmp-rule'); mkdirSync(tmp)
  const run = (session_id, path, { harness = 'claude', profile = '', url, tool = 'Edit' } = {}) => spawnSync(process.execPath, [wrapper, 'hook', harness], { cwd: bot, encoding: 'utf8',
    env: { ...env(), TMPDIR: tmp, BELLTEAM_RATCHET_PROFILE: profile, BELLTEAM_RATCHET_URL: url ?? '' }, input: JSON.stringify({ session_id, cwd: bot, tool_name: tool, tool_input: { file_path: path } }) }).stdout
  const free = join(work, 'free.mjs'), has = out => out.includes('[restriction-rule]')
  config(); session([])
  assert.equal(run('a', join(work, 'n.md')), ''); assert.equal(run('a', free, { tool: 'Read' }), '')
  const first = run('a', code) // refused by the diagram gate: the text travels in that refusal
  assert.ok(denied(first)); assert.ok(reason(first).endsWith(RESTRICTION_RULE)); assert.match(reason(first), /\[diagram-gate\]/)
  assert.ok(!has(run('a', code))); assert.equal(run('a', free), '')
  const notice = JSON.parse(run('b', free))
  assert.equal(notice.hookSpecificOutput.additionalContext, RESTRICTION_RULE); assert.equal(notice.hookSpecificOutput.permissionDecision, undefined)
  assert.equal(run('b', free), '')
  assert.equal(JSON.parse(run('c', free, { harness: 'cursor' })).agent_message, RESTRICTION_RULE)
  assert.equal(JSON.parse(run('d', free, { harness: 'antigravity' })).decision, 'allow')
  assert.equal(run('e', free, { profile: 'public' }), ''); assert.equal(run('f', free, { url: 'http://127.0.0.1:1/r' }), '')

  const remote = async (session_id, remind = true) => (await evaluateRemote({ harness: 'claude', body: Buffer.from(JSON.stringify({ session_id, cwd: bot, tool_name: 'Write', tool_input: { file_path: free } })), botId: 'bot-x', sessionName: 'bot-x', gateDir: state, rules: join(work, 'none'), ledger: join(tmp, 'body'), remind })).output
  assert.equal(await remote('r', false), '')
  assert.ok(has(await remote('r'))); assert.equal(await remote('r'), '')
  writeFileSync(join(tmp, 'blocked'), '')
  assert.deepEqual(await evaluateRemote({ harness: 'claude', body: Buffer.from(JSON.stringify({ session_id: 'z', tool_name: 'Write', tool_input: { file_path: free } })), rules: join(work, 'none'), gateDir: join(work, 'no-gate'), ledger: join(tmp, 'blocked', 'x'), remind: true }), { status: 200, output: '' }) // cannot remember it: silent
})
