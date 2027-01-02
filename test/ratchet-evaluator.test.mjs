import baseTest from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// Hermetic: the hook reads the running seat's bug-cause-lock through BELLTEAM_PROJECT; only the lock tests set it, per spawn.
delete process.env.BELLTEAM_PROJECT
delete process.env.BELLTEAM_ROOT

// Runs the registered hook commands of harness-entries.json as the harness would: the BellTeam wrapper over the unmodified upstream binary.
// The binary comes from integrations/ratchet/install.sh --in-tree (not in git).
const mod = join(dirname(fileURLToPath(import.meta.url)), '..', 'integrations', 'ratchet')
const bin = join(mod, 'bin', 'ratchet')
const test = (name, fn) => existsSync(bin) ? baseTest(name, fn) : baseTest(name, { skip: 'run integrations/ratchet/install.sh --in-tree first' }, fn)
const entries = JSON.parse(readFileSync(join(mod, 'harness-entries.json'), 'utf8'))
const CUR = '/srv/bellteam/shared/tools/ratchet/current'
const work = mkdtempSync(join(tmpdir(), 'bt-ratchet-test-'))
const cfg = join(work, 'cfg'); mkdirSync(cfg)
writeFileSync(join(cfg, 'user-guidance'), join(mod, 'rules', 'bellteam-rules.md') + '\n')
const gitDir = join(work, 'repo'); mkdirSync(join(gitDir, '.git'), { recursive: true })
const plainDir = join(work, 'plain'); mkdirSync(plainDir)
const hookCommand = { claude: entries.hooks.claude.PreToolUse[0].hooks[0].command, codex: entries.hooks.codex.PreToolUse[0].hooks[0].command, cursor: entries.hooks.cursor.preToolUse[0].command }
const agyCommand = entries.hooks.antigravity.ratchet.PreToolUse[0].hooks[0].command
const agy = (cwd, CommandLine, env = {}) => spawnSync('bash', ['-c', agyCommand.replace(CUR, mod)], { cwd, encoding: 'utf8', env: { ...process.env, BELLTEAM_RATCHET_CONFIG: cfg, ...env },
  input: JSON.stringify({ conversationId: 'c', workspacePaths: [cwd], hookEventName: 'PreToolUse', cwd, stepIdx: 1, toolCall: { id: 't', name: 'run_command', args: { CommandLine } } }) })
const call = (h, cwd, command, env = {}) => spawnSync('bash', ['-c', hookCommand[h].replace(CUR, mod).replace('/bin/', '/bin/')], { cwd, encoding: 'utf8',
  env: { ...process.env, BELLTEAM_RATCHET_CONFIG: cfg, ...env },
  input: JSON.stringify({ session_id: 's', cwd, hook_event_name: 'PreToolUse', tool_name: h === 'cursor' ? 'Shell' : 'Bash', tool_input: { command }, command, tool_use_id: 'u' }) })
const CIW = /start_process_wait.*gh run watch <id> --exit-status/s // the gate and the upstream watch rule give the same recovery
const msg = (r) => { if (!r.stdout) return ''; const o = JSON.parse(r.stdout); return o.systemMessage ?? o.user_message ?? '' } // one JSON object or nothing
const HARNESS = ['claude', 'codex', 'cursor']

test('entries: the one wrapper for claude/codex/cursor and the Antigravity group named ratchet; Grok reads the claude entry', () => {
  for (const [h, c] of Object.entries(hookCommand)) assert.equal(c, `node ${CUR}/bin/bellteam-ratchet.mjs hook ${h}`)
  assert.equal(agyCommand, `node ${CUR}/bin/bellteam-ratchet.mjs hook antigravity`)
  assert.deepEqual(Object.keys(entries.hooks).sort(), ['antigravity', 'claude', 'codex', 'cursor'])
  assert.deepEqual(Object.keys(entries.hooks.antigravity), ['ratchet']) // Runtime accepts only the group named by the product id
  const g = entries.hooks.antigravity.ratchet.PreToolUse[0]
  assert.match(g.matcher, /^run_command\|read_file\|.*edit_file/); assert.equal(g.hooks[0].command, agyCommand)
})

const WARN = [
  'for i in $(seq 1 40); do v=$(npm view @scope/pkg version); [ "$v" = "1.2.3" ] && break; echo waiting; sleep 17; done',
  'while true; do gh run list --limit 1; sleep 30; done',
  'until curl -sf https://registry.npmjs.org/x/1.2.3; do sleep 10; done',
  "bash -c 'for i in 1 2 3; do npm view x version; sleep 17; done'",
  'while ! gh release view v1.2.3; do sleep 60; done',
]
const CI_DENY = ['gh run watch 1', 'gh workflow watch ci.yml', 'gh pr checks 9 --watch', 'gh pr checks 9 --watch --interval 5', 'watch -n 30 gh run list', 'watch curl -s https://api.github.com/x',
  'while true; do gh run list --limit 1; sleep 30; done', 'sleep 30 && gh pr checks 123', 'sleep 5; gh run view 1', 'sleep 1m && gh -R a/b pr view 3', 'sleep 10 && echo waiting && gh release view v1']
const CI_OK = ['gh pr checks 123', 'gh run view 1', 'gh run list --limit 1', 'gh pr checks 9 --watch=false', 'sleep 5 && npm test', 'sleep 3 && gh pr checks 1', 'gh pr checks 1 && sleep 30', 'sleep 30 && gh pr create --fill', 'echo "sleep 30 && gh pr checks 1"']
const QUIET = [
  'npm view @scope/pkg version', 'sleep 2 && npm test', 'sleep 5', 'sleep 30 && ./deploy-check.sh',
  'while kill -0 4242; do sleep 5; done',
  'until curl -sf http://localhost:3000/health; do sleep 2; done',
  'until curl -sf http://svc:8080/health; do sleep 15; done', // internal service: ambiguous destination stays quiet
  'until curl -sf http://svc.internal:8080/health; do sleep 15; done',
  'until curl -sf http://10.0.0.5/health; do sleep 15; done',
  'until curl -sf "$URL"; do sleep 15; done',
  'echo "for i in 1 2; do npm view x; sleep 17; done"', 'git commit -m "loop: for i; do npm view x; sleep 17; done"',
  'for f in *.md; do wc -l $f; done; npm view x version', 'npm view x version; for f in a b; do sleep 1; done',
  'for i in 1 2 3; do npm test && break; sleep 2; done', 'for i in 1 2 3; do make test && break; sleep 15; done',
  'for pr in 1 2 3; do gh pr view $pr; sleep 1; done',
]
for (const [kind, cwd] of [['Git', gitDir], ['non-Git', plainDir]])
  for (const h of HARNESS) {
    test(`${kind}, ${h}: polling loops, watches and sleep-then-gh are denied with the start_process_wait route`, () => {
      for (const c of [...WARN, ...CI_DENY]) {
        const r = call(h, cwd, c); assert.equal(r.status, 0)
        const o = JSON.parse(r.stdout); assert.match(r.stdout, CIW, c)
        assert.equal(o.permission ?? o.hookSpecificOutput.permissionDecision, 'deny')
      }
    })
    test(`${kind}, ${h}: single-shot gh lookups and --watch=false stay allowed`, () => {
      for (const c of CI_OK) { const r = call(h, cwd, c); assert.equal(r.status, 0); assert.doesNotMatch(r.stdout, /ci-wait-in-seat/, c) }
    })
    test(`${kind}, ${h}: ordinary, local, quoted and ambiguous commands stay silent`, () => {
      for (const c of QUIET) { const r = call(h, cwd, c); assert.equal(r.status, 0); assert.doesNotMatch(msg(r), /ratchet:|bellteam:/, c) }
    })
  }

for (const h of HARNESS) test(`native warning preserved and not doubled, ${h}`, () => {
  assert.match(msg(call(h, gitDir, 'sudo git pull')), /ratchet: \[no-sudo-git-in-user-repo\]/) // other advice stays a warning
  for (const d of [gitDir, plainDir]) assert.match(call(h, d, 'watch -n 30 gh run list').stdout, /ci-wait-in-seat/) // the gate denies in and outside Git, over the native warning
})

const WATCH = ['gh run watch 123', 'gh pr checks 9 --watch', 'cd x && gh run watch 1', 'while true; do gh run watch 1; sleep 30; done', 'gh -R a/b run watch 1', 'nohup gh run watch 1', 'bash -c "gh run watch 1"']
const WATCH_OK = ['gh pr checks 9', 'gh pr checks 9 --watch=false', 'gh run list --limit 1', 'echo "never gh run watch"', 'git commit -m "ban gh pr checks --watch"', 'gh run view 1 --log-failed']
for (const h of HARNESS) test(`CI watch is denied with the start_process_wait route, benign forms are not, ${h}`, () => {
  for (const c of WATCH) { const r = call(h, gitDir, c); assert.equal(r.status, 0); assert.match(r.stdout, /deny|block/i, c); assert.match(r.stdout, /start_process_wait/, c) }
  for (const c of WATCH_OK) assert.doesNotMatch(call(h, gitDir, c).stdout, /deny|block|no-ci-watch/i, c)
})
test('Antigravity and Grok: CI watch is denied too', () => {
  const r = agy(gitDir, WATCH[0]); assert.equal(JSON.parse(r.stdout).decision, 'deny'); assert.match(JSON.parse(r.stdout).reason, /start_process_wait/)
  assert.equal(agy(gitDir, WATCH_OK[1]).stdout, '')
})

const OVERLAP = 'sudo git pull; for i in 1 2 3; do v=$(npm view @example/dummy version); sleep 17; done'
for (const h of HARNESS) test(`overlap: the gate denial replaces a native warning, ci-wait once, ${h}`, () => {
  const both = call(h, gitDir, OVERLAP)
  assert.match(both.stdout, /ci-wait-in-seat/); assert.doesNotMatch(both.stdout, /no-sudo-git/)
})

test('overlap outside Git: upstream is silent, so the gate denial is the one output', () => {
  for (const h of HARNESS) assert.match(call(h, plainDir, OVERLAP).stdout, CIW)
})

test('a native denial is forwarded as is and nothing is appended', () => {
  const stub = join(work, 'deny.sh'); const deny = '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"native"}}'
  writeFileSync(stub, "#!/bin/bash\ncat >/dev/null; printf '%s' '" + deny + "'\n"); chmodSync(stub, 0o755)
  const r = call('claude', gitDir, WARN[0], { BELLTEAM_RATCHET_BIN: stub })
  assert.equal(r.stdout, deny); assert.equal(r.status, 0)
})

const RECEIVE = ['node approval-box-receive.mjs', 'nohup node /srv/bellteam/shared/tools/approval-box/approval-box-receive.mjs --wait &', './approval-box-receive.mjs', 'bash -c "node approval-box-receive.mjs"', 'setsid timeout 600 node --no-warnings approval-box-receive.mjs']
const RECEIVE_OK = ['cat integrations/approval-box-receive.mjs', 'node --check approval-box-receive.mjs', 'grep -n receive approval-box-receive.mjs', 'echo "do not run approval-box-receive.mjs"', 'ls approval-box']
for (const h of HARNESS) test(`approval-box-receive is blocked with the recovery route, read-only use is not, ${h}`, () => {
  for (const c of RECEIVE) { const r = call(h, gitDir, c); assert.equal(r.status, 0); assert.match(r.stdout, /deny|block/i, c); assert.match(r.stdout, /request_decision/, c) }
  for (const c of RECEIVE_OK) assert.doesNotMatch(call(h, gitDir, c).stdout, /deny|block|ratchet:/i, c)
})
test('Antigravity: the same rules through the wrapper: receiver denied, ordinary commands silent', () => {
  for (const c of RECEIVE) { const r = agy(gitDir, c); assert.equal(r.status, 0); const o = JSON.parse(r.stdout); assert.equal(o.decision, 'deny'); assert.match(o.reason, /request_decision/) }
  for (const c of [...RECEIVE_OK, 'sleep 5 && npm test']) { const r = agy(gitDir, c); assert.equal(r.status, 0); assert.equal(r.stdout, '', c) }
  assert.equal(agy(plainDir, RECEIVE[0]).stdout, '') // upstream evaluates only inside Git work trees (documented)
})

test('Antigravity: the polling loop is denied with the start_process_wait route', () => {
  const r = agy(gitDir, WARN[0]); assert.equal(r.status, 0); assert.equal(JSON.parse(r.stdout).decision, 'deny'); assert.match(JSON.parse(r.stdout).reason, CIW)
  assert.match(agy(plainDir, CI_DENY[7]).stdout, CIW); assert.equal(agy(gitDir, CI_OK[0]).stdout, '')
})
test('Grok (claude entry, tool run_terminal_command): same denial, advice and loop warning as Bash', () => {
  const grok = (command) => spawnSync('bash', ['-c', hookCommand.claude.replace(CUR, mod)], { cwd: gitDir, encoding: 'utf8', env: { ...process.env, BELLTEAM_RATCHET_CONFIG: cfg },
    input: JSON.stringify({ hook_event_name: 'PreToolUse', cwd: gitDir, tool_name: 'run_terminal_command', tool_input: { command }, toolName: 'run_terminal_command', toolInput: { command } }) })
  assert.match(grok(RECEIVE[0]).stdout, /deny/); assert.match(msg(grok('sudo git pull')), /repo owner/); assert.match(grok(WARN[0]).stdout, CIW)
  assert.equal(grok('sleep 5 && npm test').stdout, '')
})

test('other native prohibitions still carry their alternative', () => {
  assert.match(msg(call('claude', gitDir, 'sudo git pull')), /repo owner/)
  assert.match(msg(call('claude', gitDir, 'chown -R a:a /srv')), /tracked sources/)
  assert.match(msg(call('claude', gitDir, 'sudo apt-get install jq')), /bot-environment/)
})

test('upstream gets the original bytes and cwd; the wrapper stores nothing', () => {
  const stub = join(work, 'stub.sh'); writeFileSync(stub, '#!/bin/bash\ncat > "$STUB_OUT/in"; pwd > "$STUB_OUT/cwd"\n'); chmodSync(stub, 0o755)
  const out = join(work, 'stubout'); mkdirSync(out)
  const loop = WARN[0]
  const r = call('claude', gitDir, loop, { BELLTEAM_RATCHET_BIN: stub, STUB_OUT: out })
  const sent = JSON.stringify({ session_id: 's', cwd: gitDir, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: loop }, command: loop, tool_use_id: 'u' })
  assert.equal(readFileSync(join(out, 'in'), 'utf8'), sent)
  assert.equal(readFileSync(join(out, 'cwd'), 'utf8').trim(), gitDir)
  assert.match(r.stdout, CIW) // upstream said nothing: the BellTeam denial is the one output
})

test('works when started through a symlinked directory (the registered current/ path)', () => {
  const link = join(work, 'current'); spawnSync('ln', ['-sfn', mod, link])
  const r = spawnSync('node', [join(link, 'bin', 'bellteam-ratchet.mjs'), 'hook', 'claude'], { encoding: 'utf8', env: { ...process.env, BELLTEAM_RATCHET_CONFIG: cfg },
    input: JSON.stringify({ session_id: 's', cwd: plainDir, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: WARN[0] }, tool_use_id: 'u' }) })
  assert.match(r.stdout, CIW)
})

test('upstream unavailable: ordinary commands run silently, the loop is still denied', () => {
  const dead = { BELLTEAM_RATCHET_BIN: '/nonexistent' }
  for (const h of HARNESS) {
    const q = call(h, gitDir, 'sleep 5 && npm test', dead); assert.equal(q.status, 0); assert.doesNotMatch(msg(q), /ratchet:|bellteam:/)
    assert.match(call(h, gitDir, WARN[0], dead).stdout, CIW)
  }
  const bad = spawnSync('node', [join(mod, 'bin', 'bellteam-ratchet.mjs'), 'hook', 'claude'], { input: 'not json', encoding: 'utf8' }); assert.equal(bad.status, 0); assert.equal(bad.stdout, '')
})

test('unreadable rules warn on all five harness shapes with the real upstream binary', () => {
  const dir = join(work, 'unreadable'); mkdirSync(join(dir, 'eisdir', 'user-guidance'), { recursive: true }); mkdirSync(join(dir, 'eacces'))
  const rules = join(dir, 'rules.md'); writeFileSync(rules, '# x\n'); chmodSync(rules, 0o000)
  writeFileSync(join(dir, 'eacces', 'user-guidance'), rules + '\n')
  const cases = process.getuid?.() === 0 ? ['eisdir'] : ['eisdir', 'eacces'] // root reads a 000 file
  for (const c of cases) {
    const env = { BELLTEAM_RATCHET_CONFIG: join(dir, c) }
    const outs = { claude: call('claude', gitDir, 'ls', env), codex: call('codex', gitDir, 'ls', env), cursor: call('cursor', gitDir, 'ls', env), antigravity: agy(gitDir, 'ls', env),
      grok: spawnSync('bash', ['-c', hookCommand.claude.replace(CUR, mod)], { cwd: gitDir, encoding: 'utf8', env: { ...process.env, ...env },
        input: JSON.stringify({ hook_event_name: 'PreToolUse', cwd: gitDir, tool_name: 'run_terminal_command', tool_input: { command: 'ls' } }) }) }
    for (const [h, r] of Object.entries(outs)) {
      assert.equal(r.status, 0, h)
      const o = JSON.parse(r.stdout)
      assert.match(o.systemMessage ?? o.user_message ?? o.reason, /custom-rules-unavailable/, c + ' ' + h)
      if (h === 'cursor') assert.equal(o.permission, 'allow')
      if (h === 'antigravity') assert.equal(o.decision, 'allow')
    }
  }
})

baseTest('wrapper pre-blocks broken shell syntax and unescaped backtick command substitution across all 5 harnesses without upstream binary', () => {
  const dead = { BELLTEAM_RATCHET_BIN: '/nonexistent' }
  const runWrapper = (h, payload) => spawnSync('node', [join(mod, 'bin', 'bellteam-ratchet.mjs'), 'hook', h], {
    cwd: gitDir, encoding: 'utf8', env: { ...process.env, BELLTEAM_RATCHET_CONFIG: cfg, ...dead }, input: JSON.stringify(payload),
  })
  const blocked = [
    'git grep -n "_NOT_ACCEPTING`\\|NOT_ACCEPTING`" origin/main -- src | head -5; for f in $(git grep -l "_NOT_ACCEPTING`" origin/main -- src | sed \'s/origin\\/main://\'); do echo $f; done',
    'git grep -n "`FOO` or `BAR`" src/',
    'for f in `git ls-files`; do echo "$f"; done',
    'for f in $(git grep -l "unclosed; do echo "$f"; done',
    'cat << EOF > /tmp/x.md\nUnquoted heredoc runs `uname -a`\nEOF',
  ]
  const safe = [
    "git grep -n '_NOT_ACCEPTING`\\|NOT_ACCEPTING`' origin/main -- src",
    'git grep -n "_NOT_ACCEPTING\\`\\|NOT_ACCEPTING\\`" origin/main -- src',
    "node -e 'const s = `hello ${1 + 1}`; console.log(s)'",
    'node -e "const s = \\`hello\\`; console.log(s)"',
    "cat << 'EOF' > /tmp/x.md\nUse `npm test` and ```js\ncode\n```\nEOF",
    'echo ok # comment with `backtick`',
  ]
  for (const command of blocked) {
    for (const h of ['claude', 'codex']) {
      const out = JSON.parse(runWrapper(h, { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } }).stdout)
      assert.equal(out.hookSpecificOutput.permissionDecision, 'deny')
      assert.match(out.hookSpecificOutput.permissionDecisionReason, /shell-syntax-or-backtick.*xargs/)
    }
    const grok = JSON.parse(runWrapper('claude', { hook_event_name: 'PreToolUse', tool_name: 'run_terminal_command', tool_input: { command } }).stdout)
    assert.equal(grok.hookSpecificOutput.permissionDecision, 'deny')
    const cursor = JSON.parse(runWrapper('cursor', { hook_event_name: 'PreToolUse', tool_name: 'Shell', command }).stdout)
    assert.equal(cursor.permission, 'deny')
    const agyOut = JSON.parse(runWrapper('antigravity', { hookEventName: 'PreToolUse', toolCall: { name: 'run_command', args: { CommandLine: command } } }).stdout)
    assert.equal(agyOut.decision, 'deny')
  }
  for (const command of safe) {
    for (const h of ['claude', 'codex', 'cursor', 'antigravity']) {
      const r = runWrapper(h, { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, command, toolCall: { name: 'run_command', args: { CommandLine: command } } })
      assert.equal(r.status, 0)
      assert.equal(r.stdout, '', `${h}: ${command}`)
    }
  }
})

baseTest('diagram first: Edit/Write of code needs the owner README Read in the transcript; non-code and non-BellTeam files pass', () => {
  const repo = join(work, 'dg'); const mdir = join(repo, 'docs', 'architecture', 'modules', 'm1'); mkdirSync(mdir, { recursive: true }); mkdirSync(join(repo, 'src'), { recursive: true })
  writeFileSync(join(mdir, 'module.json'), JSON.stringify({ source: ['src/'] })); writeFileSync(join(mdir, 'README.md'), '# m1')
  const readme = join(mdir, 'README.md')
  const tr = (...lines) => { const p = join(work, 'tr' + Math.random() + '.jsonl'); writeFileSync(p, lines.join('\n')); return p }
  const use = (name, file_path) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name, input: { file_path } }] } })
  const run = (tool, file_path, transcript_path) => spawnSync('node', [join(mod, 'bin', 'bellteam-ratchet.mjs'), 'hook', 'claude'], { encoding: 'utf8', env: { ...process.env, BELLTEAM_RATCHET_BIN: '/nonexistent' },
    input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: { file_path }, transcript_path }) })
  const denied = (r) => { assert.equal(r.status, 0); const o = JSON.parse(r.stdout); assert.equal(o.hookSpecificOutput.permissionDecision, 'deny'); return o.hookSpecificOutput.permissionDecisionReason }
  assert.match(denied(run('Edit', join(repo, 'src/a.mjs'), tr())), /diagram-first.*README\.md/)
  assert.match(denied(run('Write', join(repo, 'src/a.mjs'), tr(use('Read', join(mdir, 'other.md'))))), /diagram-first/)
  assert.match(denied(run('Edit', join(repo, 'lib/orphan.mjs'), tr(use('Read', readme)))), /no module\.json source/)
  assert.match(denied(run('Edit', join(repo, 'apps/kitepon-books/books/orphan.py'), tr(use('Read', readme)))), /no module\.json source/)
  for (const t of ['Read', 'Edit', 'Write']) assert.equal(run('Edit', join(repo, 'src/a.mjs'), tr(use(t, readme))).stdout, '')
  assert.equal(run('MultiEdit', join(repo, 'src/new/b.ts'), tr(use('Read', readme))).stdout, '')
  for (const f of ['src/notes.md', 'lib/x.json', 'docs/architecture/modules/m1/README.md',
    'apps/kitepon-books/tests/mf/test_mf_sync_readback_rebaseline.py', 'apps/kitepon-books/tests/mf/test_audit_fixes_mf_sync.py',
    'test/a.py', 'tests/mf/helper.py', 'src/__tests__/a.js', 'ios/AppTests/Foo.swift',
    'src/a.test.ts', 'src/a.spec.ts', 'pkg/foo_test.go', 'apps/kitepon-books/conftest.py', 'rag/vendor/sample.py']) assert.equal(run('Edit', join(repo, f), tr()).stdout, '', f)
  assert.equal(run('Edit', join(work, 'plain', 'x.mjs'), tr()).stdout, '') // no manifests above: not a BellTeam repo
  assert.equal(run('Edit', join(repo, 'src/a.mjs'), undefined).stdout, '') // no transcript: cannot judge
  assert.equal(run('Read', join(repo, 'src/a.mjs'), tr()).stdout, '')
})

baseTest('diagram first on Windows paths: a drive-letter file_path is judged and the owner README is looked up by id', async () => {
  const { diagramIssue } = await import(join(mod, 'bin', 'bellteam-ratchet.mjs'))
  const M = 'C:\\w\\repo\\docs\\architecture\\modules'
  const files = { [M + '\\m1\\module.json']: JSON.stringify({ source: ['src/'] }), [M + '\\m1\\README.md']: '#' }
  const io = { existsSync: (p) => p === M || p in files, readdirSync: () => ['m1'], readFileSync: (p) => { if (p in files) return files[p]; throw new Error('ENOENT') } }
  const seen = []
  const run = (f, read) => diagramIssue(f, (id, readme) => { seen.push(readme); return read }, io)
  assert.match(run('C:\\w\\repo\\src\\a.mjs', false), /read C:\\w\\repo\\docs\\architecture\\modules\\m1\\README\.md first/)
  assert.match(run('C:/w/repo/lib/x.mjs', true), /no module\.json source/)
  assert.equal(run('C:\\w\\repo\\src\\a.mjs', true), null)
  assert.equal(run('C:\\w\\repo\\src\\notes.md', false), null)
  for (const f of [
    'C:\\w\\repo\\apps\\kitepon-books\\tests\\mf\\test_mf_sync_readback_rebaseline.py',
    'C:\\w\\repo\\apps\\kitepon-books\\conftest.py',
    'C:\\w\\repo\\pkg\\foo_test.go',
    'C:\\w\\repo\\ios\\AppTests\\Foo.swift',
    'C:\\w\\repo\\src\\a.spec.ts',
    'C:\\w\\repo\\rag\\vendor\\sample.py',
  ]) assert.equal(run(f, false), null, f)
  assert.match(run('C:\\w\\repo\\apps\\kitepon-books\\books\\orphan.py', true), /no module\.json source/)
  assert.equal(run('relative\\a.mjs', false), null)
})

baseTest('diagram first: a moved module accepts module.c4 or a todo start that showed it; a module that has not moved needs the README', () => {
  const root = join(work, 'moved'); const repo = join(root, 'repo'); mkdirSync(join(repo, 'src'), { recursive: true })
  const mod1 = (id, json, c4, readme) => { const d = join(repo, 'docs', 'architecture', 'modules', id); mkdirSync(d, { recursive: true }); writeFileSync(join(d, 'module.json'), JSON.stringify(json)); writeFileSync(join(d, 'module.c4'), c4); writeFileSync(join(d, 'README.md'), readme); return d }
  const done = mod1('done', { source: ['src/done.mjs'] }, 'model { done -[calls]-> x.p_y }', '# done')
  const stub = mod1('stub', { source: ['src/stub.mjs'] }, 'model { stub -[unclassified]-> x.p_y }', '# stub')
  const drawn = mod1('drawn', { source: ['src/drawn.mjs'] }, 'model {}', '# drawn\n\n```mermaid\nflowchart LR\n```\n')
  mod1('table', { source: ['src/table.mjs'], stateful: true }, 'model {}', '# table')
  const tmp = join(root, 'tmp'); mkdirSync(tmp)
  const sessions = join(root, 'state', 'diagram-gate', 'sessions'); mkdirSync(sessions, { recursive: true })
  writeFileSync(join(sessions, 'bot-aaaaaaaa.json'), JSON.stringify({ schema: 'bellteam.diagram-gate-session.v1', botId: 'bot-aaaaaaaa', sessionName: 'bot-aaaaaaaa', tasks: [{ shownModules: ['done', 'stub'] }] }))
  const run = (session_id, tool_name, file_path, env = {}) => spawnSync('node', [join(mod, 'bin', 'bellteam-ratchet.mjs'), 'hook', 'claude'], { encoding: 'utf8', env: { ...process.env, TMPDIR: tmp, BELLTEAM_RATCHET_BIN: '/nonexistent', BELLTEAM_PROJECT: '', AITERM_SESSION_ID: '', ...env }, input: JSON.stringify({ session_id, cwd: repo, tool_name, tool_input: { file_path } }) }).stdout
  const edit1 = (sid, id, env) => run(sid, 'Edit', join(repo, 'src', id + '.mjs'), env)
  const denied = (out) => /"permissionDecision":"deny"/.test(out)
  for (const id of ['done', 'stub', 'drawn', 'table']) assert.ok(denied(edit1('n', id)), id)
  assert.match(edit1('n', 'done'), /done\/module\.c4 first/)
  assert.match(edit1('n', 'stub'), /stub\/README\.md first/)
  for (const id of ['done', 'stub', 'drawn', 'table']) run('c', 'Read', join(repo, 'docs/architecture/modules', id, 'module.c4'))
  assert.ok(!denied(edit1('c', 'done')))
  for (const id of ['stub', 'drawn', 'table']) assert.ok(denied(edit1('c', id)), id + ': module.c4 is not enough before the module moved')
  const seat = { BELLTEAM_PROJECT: join(root, 'bots', 'bot-aaaaaaaa'), BELLTEAM_ROOT: root, AITERM_SESSION_ID: 'bot-aaaaaaaa' }
  assert.ok(!denied(edit1('s', 'done', seat)), 'shown by todo start')
  assert.ok(denied(edit1('s', 'stub', seat)), 'shown, but not moved')
  run('r', 'Read', join(done, 'README.md')); run('r', 'Read', join(stub, 'README.md')); run('r', 'Read', join(drawn, 'README.md'))
  for (const id of ['done', 'stub', 'drawn']) assert.ok(!denied(edit1('r', id)), id + ': the README still counts')
})

// Real PreToolUse payload shapes captured from each harness CLI on 2026-12-13 (codex 0.177.3, cursor-agent 2026.12.10, agy 1.5.30, grok); only the paths are replaced.
baseTest('diagram first across all five harnesses: edit is denied until the owner README is read through that harness\'s own read or shell tool', () => {
  const repo = join(work, 'five'); const mdir = join(repo, 'docs', 'architecture', 'modules', 'm1'); mkdirSync(mdir, { recursive: true }); mkdirSync(join(repo, 'src'), { recursive: true })
  writeFileSync(join(mdir, 'module.json'), JSON.stringify({ source: ['src/'] })); writeFileSync(join(mdir, 'README.md'), '# m1')
  const tmp = join(work, 'tmp5'); mkdirSync(tmp)
  const run = (h, payload) => spawnSync('node', [join(mod, 'bin', 'bellteam-ratchet.mjs'), 'hook', h], { cwd: repo, encoding: 'utf8', env: { ...process.env, TMPDIR: tmp, BELLTEAM_RATCHET_BIN: '/nonexistent' }, input: JSON.stringify(payload) })
  const src = join(repo, 'src', 'a.mjs'), readme = join(mdir, 'README.md')
  const isDeny = (h, r) => { const o = JSON.parse(r.stdout || '{}'); return (o.hookSpecificOutput?.permissionDecision ?? o.permission ?? o.decision) === 'deny' && /diagram-first/.test(r.stdout) }
  const cases = {
    claude: { edit: { session_id: 'c1', cwd: repo, tool_name: 'Edit', tool_input: { file_path: src } }, read: { session_id: 'c1', cwd: repo, tool_name: 'Read', tool_input: { file_path: readme } } },
    grok: { h: 'claude', edit: { session_id: 'g1', cwd: repo, tool_name: 'search_replace', tool_input: { file_path: src, old_string: 'a', new_string: 'b' } }, read: { session_id: 'g1', cwd: repo, tool_name: 'read_file', tool_input: { target_file: readme } } },
    codex: { edit: { session_id: 'x1', cwd: repo, tool_name: 'apply_patch', tool_input: { command: '*** Begin Patch\n*** Update File: src/a.mjs\n@@\n a\n+b\n*** End Patch' } }, read: { session_id: 'x1', cwd: repo, tool_name: 'Bash', tool_input: { command: 'cat docs/architecture/modules/m1/README.md' } } },
    cursor: { edit: { conversation_id: 'u1', session_id: 'u1', tool_name: 'Write', tool_input: { file_path: src, content: 'x' }, transcript_path: null }, read: { conversation_id: 'u1', session_id: 'u1', tool_name: 'Read', tool_input: { file_path: readme } } },
    antigravity: { edit: { conversationId: 'a1', cwd: repo, hookEventName: 'PreToolUse', toolCall: { name: 'edit_file', args: { Path: src, Target: 'a', Replacement: 'b' } } }, read: { conversationId: 'a1', cwd: repo, hookEventName: 'PreToolUse', toolCall: { name: 'read_file', args: { Path: readme } } } },
  }
  for (const [name, c] of Object.entries(cases)) {
    const h = c.h ?? name
    assert.ok(isDeny(h, run(h, c.edit)), name + ': denied before the README is read')
    assert.equal(run(h, c.read).stdout, '', name + ': reading is silent')
    assert.equal(run(h, c.edit).stdout, '', name + ': allowed after the README was read')
  }
  // a different session is not covered by someone else's read; non-code files and files outside any module repo never ask
  assert.ok(isDeny('claude', run('claude', { session_id: 'other', cwd: repo, tool_name: 'Write', tool_input: { file_path: src } })))
  assert.ok(isDeny('claude', run('claude', { session_id: 'other', cwd: repo, tool_name: 'Write', tool_input: { file_path: join(repo, 'lib', 'orphan.mjs') } })))
  assert.equal(run('claude', { session_id: 'other', cwd: repo, tool_name: 'Write', tool_input: { file_path: join(repo, 'src', 'x.md') } }).stdout, '')
  assert.equal(run('claude', { session_id: 'other', cwd: repo, tool_name: 'Write', tool_input: { file_path: join(work, 'plain', 'y.mjs') } }).stdout, '')
  // editing the README itself counts as reading it; code mentioning the README path does not
  assert.equal(run('claude', { session_id: 's2', tool_name: 'Edit', tool_input: { file_path: readme } }).stdout, '')
  assert.doesNotMatch(run('claude', { session_id: 's2', tool_name: 'Edit', tool_input: { file_path: src } }).stdout, /permissionDecision/) // passes, with the restriction rule once
  assert.ok(isDeny('claude', run('claude', { session_id: 's3', tool_name: 'Write', tool_input: { file_path: src, content: 'see docs/architecture/modules/m1/README.md' } })))
  assert.ok(isDeny('claude', run('claude', { session_id: 's3', tool_name: 'Write', tool_input: { file_path: src } })))
})

baseTest('mechanical gates: no-direct-push-main and release-pr-sweep decide on command text, local .git/HEAD and the session ledger only', async () => {
  const { commandIssue } = await import(join(mod, 'bin', 'bellteam-ratchet.mjs'))
  const mk = (name, head) => { const d = join(work, 'g-' + name); mkdirSync(join(d, '.git'), { recursive: true }); writeFileSync(join(d, '.git', 'HEAD'), head + '\n'); return d }
  const onMain = mk('main', 'ref: refs/heads/main'), onWork = mk('work', 'ref: refs/heads/guilty/x'), detached = mk('det', '0123456789012345678901234567890123456789')
  const wt = join(work, 'g-wt'); mkdirSync(wt); mkdirSync(join(work, 'g-main', '.git', 'worktrees', 'wt'), { recursive: true })
  writeFileSync(join(work, 'g-main', '.git', 'worktrees', 'wt', 'HEAD'), 'ref: refs/heads/feature\n'); writeFileSync(join(wt, '.git'), 'gitdir: ' + join(work, 'g-main', '.git', 'worktrees', 'wt') + '\n')
  const none = () => false, seen = () => true
  const push = (c, cwd, p = none) => commandIssue(c, cwd, p)
  for (const c of ['git push', 'git push origin', 'git push -u origin', 'git push origin HEAD', 'git push origin main', 'git push origin HEAD:main', 'git push origin HEAD:refs/heads/master', 'git push origin :main', 'cd . && git push', 'sudo git -C . push', 'bash -c "git push origin main"'])
    assert.match(push(c, onMain), /\[no-direct-push-main\]/, c)
  for (const c of ['git push --force origin feature', 'git push -f', 'git push origin feature --force-with-lease', 'git push -uf origin x', 'git push origin +feature', 'git push --force-if-includes'])
    assert.match(push(c, onWork), /\[no-direct-push-main\].*[Ff]orce/, c)
  for (const c of ['git push origin main', 'git push origin HEAD:main']) assert.match(push(c, onWork), /no-direct-push-main/, c) // an explicit target wins over the branch
  for (const c of ['git push', 'git push -u origin HEAD', 'git push origin feature', 'git push origin HEAD:feature', 'git push origin guilty/x', 'git push --tags', 'git status', 'git log origin/main', 'echo "git push origin main"', 'git commit -m "git push -f origin main"', 'git pull origin main', 'git push --dry-run origin feature', 'grep -r "git push -f" .'])
    assert.equal(push(c, onWork, seen), null, c)
  assert.equal(push('git push', detached), null); assert.equal(push('git push', join(work, 'plain')), null) // detached or no repo: nothing to judge
  assert.equal(push('git push', wt), null); assert.match(push('git push', wt) ?? push('git push origin main', wt), /no-direct-push-main/) // worktree .git file is followed
  assert.match(push('git -C ' + onMain + ' push', onWork), /no-direct-push-main/); assert.match(push('cd ' + onMain + ' && git push', onWork), /no-direct-push-main/)
  // release sweep: only without a recorded gh pr list
  for (const c of ['gh release create v1.2.3', 'gh -R a/b release create v1', 'npm publish', 'git push --tags', 'git push origin v1.2.3', 'git push origin refs/tags/v2.0.0', 'git push origin tag v3.1', 'cd x && npm publish --access public'])
    { assert.match(push(c, onWork), /\[release-pr-sweep\].*gh pr list --state open/, c); assert.equal(push(c, onWork, seen), null, c) }
  for (const c of ['gh release list', 'gh release view v1', 'npm view x', 'npm publish-notes', 'git push origin feature/v1', 'echo "npm publish"', 'git tag v1.2.3']) assert.equal(push(c, onWork), null, c)
  assert.match(push('git push origin main', onWork, seen), /no-direct-push-main/) // a recorded sweep never lifts the push ban
})

baseTest('mechanical gates through the wrapper: gh pr list is recorded per session and lifts only the release sweep, for every harness shape', () => {
  const repo = join(work, 'gw'); mkdirSync(join(repo, '.git'), { recursive: true }); writeFileSync(join(repo, '.git', 'HEAD'), 'ref: refs/heads/work\n')
  const main = join(work, 'gwm'); mkdirSync(join(main, '.git'), { recursive: true }); writeFileSync(join(main, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  const tmp = join(work, 'tmpg'); mkdirSync(tmp)
  const run = (h, p) => spawnSync('node', [join(mod, 'bin', 'bellteam-ratchet.mjs'), 'hook', h], { cwd: repo, encoding: 'utf8', env: { ...process.env, TMPDIR: tmp, BELLTEAM_RATCHET_BIN: '/nonexistent' }, input: JSON.stringify(p) })
  const denied = (r, id) => { const o = JSON.parse(r.stdout || '{}'); return (o.hookSpecificOutput?.permissionDecision ?? o.permission ?? o.decision) === 'deny' && r.stdout.includes('[' + id + ']') }
  const shapes = {
    claude: (sid, command, cwd = repo) => ({ session_id: sid, cwd, tool_name: 'Bash', tool_input: { command } }),
    codex: (sid, command, cwd = repo) => ({ session_id: sid, cwd, tool_name: 'Bash', tool_input: { command } }),
    cursor: (sid, command, cwd = repo) => ({ conversation_id: sid, session_id: sid, cwd, tool_name: 'Shell', tool_input: { command } }),
    antigravity: (sid, command, cwd = repo) => ({ conversationId: sid, cwd, hookEventName: 'PreToolUse', toolCall: { name: 'run_command', args: { CommandLine: command } } }),
  }
  for (const [h, shape] of Object.entries(shapes)) {
    const sid = 'gate-' + h
    assert.ok(denied(run(h, shape(sid, 'npm publish')), 'release-pr-sweep'), h + ': publish before the sweep')
    assert.ok(denied(run(h, shape(sid, 'git push origin main')), 'no-direct-push-main'), h)
    assert.equal(run(h, shape(sid, 'gh pr list --state open')).stdout, '', h + ': the sweep itself is allowed')
    assert.equal(run(h, shape(sid, 'npm publish')).stdout, '', h + ': allowed after the sweep')
    assert.ok(denied(run(h, shape(sid, 'git push origin main')), 'no-direct-push-main'), h + ': the sweep does not lift the push ban')
    assert.ok(denied(run(h, shape(sid, 'git push', main)), 'no-direct-push-main'), h + ': bare push on main')
    assert.equal(run(h, shape(sid, 'git push', repo)).stdout, '', h)
    assert.ok(denied(run(h, shape('other-' + h, 'gh release create v1')), 'release-pr-sweep'), h + ': another session is not covered')
  }
  assert.equal(run('claude', { cwd: repo, tool_name: 'Bash', tool_input: { command: 'npm publish' } }).stdout, '') // no session id: cannot judge the sweep
  // a native warning is replaced by the gate denial, a native denial is kept
  const warn = run('claude', { session_id: 'w1', cwd: repo, tool_name: 'Bash', tool_input: { command: 'sudo git push origin main' } })
  assert.ok(denied(warn, 'no-direct-push-main'))
})

baseTest('PR gates: create needs testgate verify-tree, merge needs green CI (3 s, fail-closed, young-PR race); only on seats with testgate', async () => {
  const { prCommandIssue, mcpPrIssue } = await import(join(mod, 'bin', 'bellteam-ratchet.mjs'))
  const NOW = Date.parse('2026-12-14T00:00:00Z'), old = '2026-12-13T00:00:00Z', young = '2026-12-13T23:59:55Z'
  const view = (checks, created = old, commit = old, isDraft = false) => JSON.stringify({ statusCheckRollup: checks, createdAt: created, commits: [{ committedDate: commit }], isDraft })
  const ok = { __typename: 'CheckRun', name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS' }
  const mk = ({ tg = 0, tgOut = '{"ok":true}', gh = view([ok]), ghStatus = 0, installed = true } = {}) => {
    const calls = []
    return { calls, existsSync: () => installed, now: () => NOW, run: (file, args, opts) => { calls.push([file, args, opts])
      return file === 'node' ? { status: tg, stdout: tgOut } : { status: ghStatus, stdout: gh, error: ghStatus === null ? { code: 'ETIMEDOUT' } : undefined } } }
  }
  const bad = '{"ok":false,"reason":"no_matching_tree_evidence"}'
  // create
  let io = mk(); assert.equal(prCommandIssue('gh pr create --fill', '/r', io), null); assert.deepEqual(io.calls[0][1].slice(1), ['verify-tree', '--cwd', '/r'])
  assert.equal(prCommandIssue('cd /x && gh pr create', '/r', mk()), null); io = mk({ tg: 1, tgOut: bad })
  assert.match(prCommandIssue('cd /x && gh pr create --fill', '/r', io), /\[pr-create-test-evidence\].*no_matching_tree_evidence.*testgate run.*gh pr create --draft.*gh pr ready/); assert.equal(io.calls[0][1][3], '/x')
  assert.match(prCommandIssue('gh -R a/b pr create', '/r', mk({ tg: 1, tgOut: bad })), /pr-create-test-evidence/)
  for (const o of [{ tg: 1, tgOut: '{"ok":false,"reason":"tree_id_unresolvable"}' }, { tg: null, tgOut: '' }, { tg: 2, tgOut: 'crash' }, { installed: false, tg: 1, tgOut: bad }]) assert.equal(prCommandIssue('gh pr create', '/r', mk(o)), null) // cannot judge / not a seat
  for (const c of ['gh pr view 1', 'echo "gh pr create"', 'git commit -m "gh pr merge 1"']) { io = mk({ tg: 1, tgOut: bad, ghStatus: 1 }); assert.equal(prCommandIssue(c, '/r', io), null, c); assert.equal(io.calls.length, 0, c) }
  // draft: created without verify-tree, never merged
  for (const c of ['gh pr create --draft --fill', 'gh pr create -d -t x', 'gh pr create --fill --draft=true', 'gh -R a/b pr create --title "t" -d']) { io = mk({ tg: 1, tgOut: bad }); assert.equal(prCommandIssue(c, '/r', io), null, c); assert.equal(io.calls.length, 0, c) }
  for (const c of ['gh pr create --fill', 'gh pr create -t -d', 'gh pr create --draft=false']) assert.match(prCommandIssue(c, '/r', mk({ tg: 1, tgOut: bad })), /pr-create-test-evidence/, c) // -d as a title value, or draft off, is not a draft
  assert.equal(mcpPrIssue('mcp__github__create_pull_request', { owner: 'a', repo: 'b', draft: true }, '/r', io = mk({ tg: 1, tgOut: bad })), null); assert.equal(io.calls.length, 0)
  assert.match(mcpPrIssue('mcp__github__create_pull_request', { owner: 'a', repo: 'b', draft: false }, '/r', mk({ tg: 1, tgOut: bad })), /pr-create-test-evidence/)
  for (const c of ['gh pr merge 3', 'gh api -X PUT repos/a/b/pulls/3/merge -f merge_method=squash']) assert.match(prCommandIssue(c, '/r', mk({ gh: view([ok], old, old, true) })), /\[pr-merge-draft\].*gh pr ready/, c)
  assert.match(mcpPrIssue('mcp__github__merge_pull_request', { owner: 'a', repo: 'b', pullNumber: 3 }, '/r', mk({ gh: view([ok], old, old, true) })), /pr-merge-draft/)
  assert.equal(prCommandIssue('gh pr merge 3 --auto', '/r', mk({ gh: view([ok], old, old, true) })), null) // --auto stays with GitHub, which itself refuses a draft
  // merge
  io = mk(); assert.equal(prCommandIssue('gh pr merge 12 --squash -R a/b', '/r', io), null); assert.deepEqual(io.calls[0].slice(0, 2), ['gh', ['pr', 'view', '12', '-R', 'a/b', '--json', 'statusCheckRollup,createdAt,commits,isDraft,url,headRefOid']]); assert.equal(io.calls[0][2].timeout, 3000)
  assert.equal(prCommandIssue('gh pr merge --squash --delete-branch', '/r', io = mk()), null); assert.deepEqual(io.calls[0][1].slice(0, 2), ['pr', 'view']); assert.equal(io.calls[0][1][2], '--json') // no selector: current branch
  const red = [ok, { __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'FAILURE' }]
  assert.match(prCommandIssue('gh pr merge 1', '/r', mk({ gh: view(red) })), /\[pr-merge-green-ci\].*1 of 2.*build=FAILURE.*start_process_wait/)
  assert.match(prCommandIssue('gh pr merge 1', '/r', mk({ gh: view([{ __typename: 'CheckRun', name: 'x', status: 'IN_PROGRESS', conclusion: '' }]) })), /not green/)
  assert.match(prCommandIssue('gh pr merge 1', '/r', mk({ gh: view([{ __typename: 'StatusContext', context: 'ext', state: 'PENDING' }]) })), /ext=PENDING/)
  assert.equal(prCommandIssue('gh pr merge 1', '/r', mk({ gh: view([{ __typename: 'StatusContext', context: 'ext', state: 'SUCCESS' }, { __typename: 'CheckRun', name: 's', status: 'COMPLETED', conclusion: 'SKIPPED' }]) })), null)
  assert.match(prCommandIssue('gh pr merge 1', '/r', mk({ ghStatus: null, gh: '' })), /could not be read.*ETIMEDOUT/) // timeout: fail-closed
  assert.match(prCommandIssue('gh pr merge 1', '/r', mk({ ghStatus: 1, gh: '' })), /could not be read/); assert.match(prCommandIssue('gh pr merge 1', '/r', mk({ gh: 'not json' })), /could not be read/)
  assert.match(prCommandIssue('gh pr merge 1', '/r', mk({ gh: view([], young, young) })), /under 15 s old/) // 0-checks race
  assert.match(prCommandIssue('gh pr merge 1', '/r', mk({ gh: view([], old, young) })), /under 15 s old/) // a fresh push on an old PR
  assert.equal(prCommandIssue('gh pr merge 1', '/r', mk({ gh: view([]) })), null) // no CI at all and not young
  assert.equal(prCommandIssue('gh pr merge 1 --auto', '/r', io = mk({ gh: view(red) })), null); assert.equal(io.calls.length, 0) // GitHub waits for checks itself
  assert.equal(prCommandIssue('gh pr merge 1', '/r', mk({ gh: view(red), installed: false })), null)
  // gh api
  assert.match(prCommandIssue('gh api -X PUT repos/a/b/pulls/7/merge -f merge_method=squash', '/r', io = mk({ gh: view(red) })), /pr-merge-green-ci/); assert.deepEqual(io.calls[0][1].slice(0, 4), ['pr', 'view', '7', '-R'])
  assert.match(prCommandIssue('gh api repos/a/b/pulls/7/merge -f merge_method=merge', '/r', mk({ gh: view(red) })), /pr-merge-green-ci/)
  for (const c of ['gh api repos/a/b/pulls/7/merge', 'gh api -X GET repos/a/b/pulls/7/merge', 'gh api repos/a/b/pulls/7']) assert.equal(prCommandIssue(c, '/r', mk({ gh: view(red) })), null, c)
  // GitHub MCP
  for (const t of ['mcp__github__merge_pull_request', 'merge_pull_request', 'mcp__github-server__merge_pull_request']) assert.match(mcpPrIssue(t, { owner: 'a', repo: 'b', pullNumber: 3 }, '/r', mk({ gh: view(red) })), /pr-merge-green-ci/, t)
  assert.equal(mcpPrIssue('mcp__github__merge_pull_request', { owner: 'a', repo: 'b', pullNumber: 3 }, '/r', mk()), null)
  assert.match(mcpPrIssue('mcp__github__create_pull_request', { owner: 'a', repo: 'b' }, '/r', mk({ tg: 1, tgOut: bad })), /pr-create-test-evidence/)
  assert.equal(mcpPrIssue('mcp__github__create_pull_request', {}, '/r', mk()), null); assert.equal(mcpPrIssue('mcp__github__get_pull_request', {}, '/r', mk({ tg: 1, tgOut: bad })), null)
})

baseTest('PR gates: local CI stands in only for jobs GitHub never started, on the PR head tree', async () => {
  const { prCommandIssue } = await import(join(mod, 'bin', 'bellteam-ratchet.mjs'))
  const oid = 'a'.repeat(40), tree = 'b'.repeat(40), never = 'The job was not started because recent account payments have failed'
  const run = (conclusion, messages, extra = {}) => ({ __typename: 'CheckRun', name: 'changes', status: 'COMPLETED', conclusion, annotations: { pageInfo: { hasNextPage: false }, nodes: messages.map((m) => (typeof m === 'string' ? { annotationLevel: 'FAILURE', message: m } : m)) }, ...extra })
  const blocked = run('FAILURE', [never]), skipped = run('SKIPPED', [])
  const mk = ({ nodes = [blocked, skipped], tg = 0, tgOut = '{"ok":true}', head = oid, more = false, url = 'https://github.com/a/b/pull/11', gqlStatus = 0 } = {}) => {
    const calls = []
    const view = JSON.stringify({ url, headRefOid: oid, isDraft: false, createdAt: '2020-01-01T00:00:00Z', commits: [], statusCheckRollup: [{ __typename: 'CheckRun', name: 'changes', status: 'COMPLETED', conclusion: 'FAILURE' }] })
    const gql = JSON.stringify({ data: { repository: { pullRequest: { headRefOid: head, commits: { nodes: [{ commit: { oid: head, tree: { oid: tree }, statusCheckRollup: { contexts: { pageInfo: { hasNextPage: more }, nodes } } } }] } } } } })
    return { calls, existsSync: () => true, now: () => Date.now(), run: (file, args, opts) => { calls.push([file, args, opts])
      return file === 'node' ? { status: tg, stdout: tgOut } : args[0] === 'api' ? { status: gqlStatus, stdout: gql } : { status: 0, stdout: view } } }
  }
  const merge = (o) => prCommandIssue('gh pr merge 11 -R a/b', '/r', mk(o))
  const io = mk(); assert.equal(prCommandIssue('gh pr merge 11 -R a/b', '/r', io), null)
  assert.deepEqual(io.calls[1][1].slice(-6), ['-f', 'owner=a', '-f', 'repo=b', '-F', 'number=11']); assert.deepEqual(io.calls[2][1].slice(1), ['verify-tree', '--tree', tree])
  assert.deepEqual(io.calls.map((c) => c[2].timeout), [3000, 3000, 3000]) // fits the 10 s hook budget
  const notice = (message) => ({ annotationLevel: 'NOTICE', message })
  assert.equal(merge({ nodes: [run('FAILURE', [never, notice('Due to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times.')])] }), null) // kiterecall#1 macOS
  assert.match(merge({ nodes: [run('FAILURE', [notice(never)])] }), /checks are not green/) // no FAILURE annotation
  for (const o of [{ tg: 1, tgOut: '{"ok":false}' }, { tg: null, tgOut: '' }, { tg: 2, tgOut: 'crash' }]) assert.match(merge(o), new RegExp('no testgate pass for the PR head ' + oid + '.*npm test, and if testgate refuses it, TESTGATE_FULL=1 TESTGATE_FULL_LIMIT_SEC=1500 npm test.*TESTGATE_FULL=1 TESTGATE_FULL_LIMIT_SEC=1500 testgate run'))
  for (const o of [
    { nodes: [run('FAILURE', ['Process completed with exit code 1.'])] }, { nodes: [run('FAILURE', [never, 'Process completed with exit code 1.'])] }, { nodes: [run('FAILURE', [])] },
    { nodes: [blocked, run('', [], { status: 'IN_PROGRESS' })] }, { nodes: [blocked, { __typename: 'StatusContext', state: 'FAILURE' }] }, { nodes: [] }, { more: true },
    { head: 'c'.repeat(40) }, { url: 'https://ghe.example/a/b/pull/11' }, { gqlStatus: 1 },
  ]) assert.match(merge(o), /pr-merge-green-ci.*checks are not green/, JSON.stringify(o))
})

baseTest('PR gates through the wrapper: stub testgate and gh deny create/merge for claude and the GitHub MCP tool; nothing changes without testgate', () => {
  const bin = join(work, 'stubbin'); mkdirSync(bin, { recursive: true })
  const tg = join(work, 'testgate-stub.mjs'); writeFileSync(tg, 'console.log(JSON.stringify({ok:false,reason:"no_matching_tree_evidence"})); process.exit(1)\n')
  const gh = join(bin, 'gh'); writeFileSync(gh, '#!/bin/bash\necho \'{"statusCheckRollup":[{"__typename":"CheckRun","name":"ci","status":"COMPLETED","conclusion":"FAILURE"}],"createdAt":"2020-01-01T00:00:00Z","commits":[]}\'\n'); chmodSync(gh, 0o755)
  const run = (p, env) => spawnSync('node', [join(mod, 'bin', 'bellteam-ratchet.mjs'), 'hook', 'claude'], { cwd: gitDir, encoding: 'utf8', input: JSON.stringify({ session_id: 'pg', cwd: gitDir, ...p }),
    env: { ...process.env, BELLTEAM_RATCHET_BIN: '/nonexistent', PATH: bin + ':' + process.env.PATH, ...env } })
  const on = { BELLTEAM_TESTGATE: tg }
  assert.match(run({ tool_name: 'Bash', tool_input: { command: 'gh pr create --fill' } }, on).stdout, /deny.*pr-create-test-evidence/)
  assert.match(run({ tool_name: 'Bash', tool_input: { command: 'gh pr merge 5' } }, on).stdout, /deny.*pr-merge-green-ci/)
  assert.match(run({ tool_name: 'mcp__github__merge_pull_request', tool_input: { owner: 'a', repo: 'b', pullNumber: 5 } }, on).stdout, /deny.*pr-merge-green-ci/)
  assert.match(run({ tool_name: 'mcp__github__create_pull_request', tool_input: { owner: 'a', repo: 'b' } }, on).stdout, /deny.*pr-create-test-evidence/)
  assert.equal(run({ tool_name: 'Bash', tool_input: { command: 'gh pr list' } }, on).stdout, '')
  if (!existsSync('/srv/bellteam/shared/tools/testgate/current/bin/testgate.mjs')) assert.equal(run({ tool_name: 'Bash', tool_input: { command: 'gh pr merge 5' } }, {}).stdout, '') // no testgate: no gate
})

baseTest('bug-cause lock: product-code edits are denied while a kind:bug task has no cause; reads, tests and docs stay open; absent/foreign ledger is no lock', async () => {
  const { bugLockIssue, bugLockCommandIssue, activeBugLocks } = await import(join(mod, 'bin', 'bellteam-ratchet.mjs'))
  const ledger = (o) => JSON.stringify({ schema: 'bellteam.bug-cause-lock.v1', botId: 'bot-x', locks: [{ project: 'bellteam', plan: 'p1', task: 't9' }], ...o })
  const io = (text, project = '/srv/bellteam/bots/bot-x') => ({ env: { BELLTEAM_PROJECT: project }, readFileSync: (p) => { assert.equal(p, '/srv/bellteam/state/bug-cause-locks/bot-x.json'); if (text === null) throw new Error('ENOENT'); return text } })
  const on = io(ledger({}))
  for (const f of ['/r/src/a.mjs', '/r/integrations/x/bin/y.ts', 'C:\\r\\src\\a.cs', '/r/src/x.sh']) assert.match(bugLockIssue(f, on), /\[bug-cause-lock\] p1\/t9.*lattice todo cause --plan p1 --task t9 --cause ".*--mitigation .*--followup/, f)
  for (const f of ['/r/docs/a.mjs', '/r/README.md', '/r/notes.md', '/r/test/a.test.mjs', '/r/src/a.test.ts', '/r/src/a.spec.js', '/r/tests/x.py', '/r/apps/kitepon-books/tests/mf/test_audit_fixes_mf_sync.py', '/r/apps/kitepon-books/conftest.py', '/r/pkg/foo_test.go', '/r/ios/AppTests/Foo.swift', '/r/src/a.spec.ts', '/r/package.json', '/r/src/__tests__/a.js', 'C:\\r\\ios\\AppTests\\Foo.swift', 'C:\\r\\apps\\kitepon-books\\tests\\mf\\test_a.py']) assert.equal(bugLockIssue(f, on), null, f)
  assert.match(bugLockCommandIssue('echo x > /r/src/a.mjs', on), /bug-cause-lock/); assert.match(bugLockCommandIssue('cat y >> src/a.ts; ls', on), /bug-cause-lock/)
  assert.match(bugLockCommandIssue('echo x | tee src/a.py', on), /bug-cause-lock/); assert.match(bugLockCommandIssue('sed -i s/a/b/ src/a.go', on), /bug-cause-lock/); assert.match(bugLockCommandIssue('bash -c "echo x>src/a.rs"', on), /bug-cause-lock/)
  for (const c of ['cat src/a.mjs', 'grep -n a src/a.mjs', 'node --test test/a.test.mjs', 'echo x > /tmp/probe.txt', 'echo x > docs/a.md', 'sed -n 1,5p src/a.mjs', 'echo x > test/a.test.mjs', 'ls 2>&1', 'echo "a > b" ', 'git status']) assert.equal(bugLockCommandIssue(c, on), null, c)
  // no lock: file absent, corrupt, other schema, another seat's ledger, empty locks, no BELLTEAM_PROJECT
  for (const o of [io(null), io('not json'), io(ledger({ schema: 'other' })), io(ledger({ botId: 'bot-y' })), io(ledger({ locks: [] })), io(ledger({ locks: 'x' })), { env: {}, readFileSync: () => { throw new Error('unreachable') } }]) { assert.deepEqual(activeBugLocks(o), []); assert.equal(bugLockIssue('/r/src/a.mjs', o), null); assert.equal(bugLockCommandIssue('echo x > src/a.mjs', o), null) }
  assert.equal(activeBugLocks(io(ledger({ locks: [{ plan: 'p', task: 't' }, { plan: 1 }] }))).length, 1)
})

baseTest('bug-cause lock through the wrapper for every harness shape: code edit and shell write denied, docs and reads allowed, cleared ledger lifts it', () => {
  const proj = join(work, 'bots', 'bot-lock'); mkdirSync(join(work, 'state', 'bug-cause-locks'), { recursive: true })
  const led = join(work, 'state', 'bug-cause-locks', 'bot-lock.json') // outside bots/<botId>: the server UID writes it, the seat cannot
  const set = (locks) => writeFileSync(led, JSON.stringify({ schema: 'bellteam.bug-cause-lock.v1', botId: 'bot-lock', locks }))
  const run = (h, p) => spawnSync('node', [join(mod, 'bin', 'bellteam-ratchet.mjs'), 'hook', h], { cwd: plainDir, encoding: 'utf8', input: JSON.stringify(p), env: { ...process.env, BELLTEAM_PROJECT: proj, BELLTEAM_RATCHET_BIN: '/nonexistent' } })
  const denied = (r) => { const o = JSON.parse(r.stdout || '{}'); return (o.hookSpecificOutput?.permissionDecision ?? o.permission ?? o.decision) === 'deny' && r.stdout.includes('bug-cause-lock') && r.stdout.includes('lattice todo cause') }
  const f = '/srv/x/src/a.mjs', d = '/srv/x/docs/a.md'
  const shapes = {
    claude: [{ session_id: 'l', cwd: plainDir, tool_name: 'Edit', tool_input: { file_path: f } }, { session_id: 'l', cwd: plainDir, tool_name: 'Write', tool_input: { file_path: d } }, { session_id: 'l', cwd: plainDir, tool_name: 'Bash', tool_input: { command: 'echo x > ' + f } }],
    codex: [{ session_id: 'l', cwd: plainDir, tool_name: 'apply_patch', tool_input: { command: '*** Begin Patch\n*** Update File: ' + f + '\n@@\n a\n+b\n*** End Patch' } }, { session_id: 'l', cwd: plainDir, tool_name: 'apply_patch', tool_input: { command: '*** Begin Patch\n*** Update File: ' + d + '\n@@\n a\n+b\n*** End Patch' } }, { session_id: 'l', cwd: plainDir, tool_name: 'Bash', tool_input: { command: 'sed -i s/a/b/ ' + f } }],
    cursor: [{ conversation_id: 'l', session_id: 'l', tool_name: 'StrReplace', tool_input: { path: f } }, { conversation_id: 'l', session_id: 'l', tool_name: 'Write', tool_input: { path: d } }, { conversation_id: 'l', session_id: 'l', cwd: plainDir, tool_name: 'Shell', tool_input: { command: 'echo x >> ' + f } }],
    antigravity: [{ conversationId: 'l', cwd: plainDir, hookEventName: 'PreToolUse', toolCall: { name: 'edit_file', args: { Path: f } } }, { conversationId: 'l', cwd: plainDir, hookEventName: 'PreToolUse', toolCall: { name: 'write_file', args: { Path: d } } }, { conversationId: 'l', cwd: plainDir, hookEventName: 'PreToolUse', toolCall: { name: 'run_command', args: { CommandLine: 'echo x > ' + f } } }],
  }
  for (const [h, [edit, doc, sh]] of Object.entries(shapes)) {
    set([{ project: 'bellteam', plan: 'pl', task: 'tk' }])
    assert.ok(denied(run(h, edit)), h + ': code edit'); assert.ok(denied(run(h, sh)), h + ': shell write'); assert.doesNotMatch(run(h, doc).stdout, /bug-cause-lock/, h + ': docs')
    assert.match(run(h, edit).stdout, /--plan pl --task tk/)
    set([]); assert.doesNotMatch(run(h, edit).stdout, /bug-cause-lock/, h + ': unlocked'); assert.doesNotMatch(run(h, sh).stdout, /bug-cause-lock/, h + ': unlocked shell')
  }
})

baseTest('B13: every failing gate is reported in one deny (none weakened); one reason keeps its exact text', async () => {
  const { denyAll } = await import(join(mod, 'bin', 'bellteam-ratchet.mjs'))
  assert.equal(denyAll([null, undefined]), null); assert.equal(denyAll([null, 'a']), 'a'); assert.equal(denyAll(['a', 'b', 'a']), 'a\nb')
  const proj = join(work, 'bots', 'bot-lock'); mkdirSync(join(work, 'state', 'bug-cause-locks'), { recursive: true })
  const led = join(work, 'state', 'bug-cause-locks', 'bot-lock.json')
  const run = (command) => spawnSync('node', [join(mod, 'bin', 'bellteam-ratchet.mjs'), 'hook', 'claude'], { cwd: plainDir, encoding: 'utf8', input: JSON.stringify({ session_id: 'b13', cwd: plainDir, tool_name: 'Bash', tool_input: { command } }), env: { ...process.env, BELLTEAM_PROJECT: proj, BELLTEAM_RATCHET_BIN: '/nonexistent' } }).stdout
  const both = 'echo x > /srv/x/src/a.mjs; git push --force origin x'
  writeFileSync(led, JSON.stringify({ schema: 'bellteam.bug-cause-lock.v1', botId: 'bot-lock', locks: [{ project: 'bellteam', plan: 'pl', task: 'tk' }] }))
  const both1 = JSON.parse(run(both)).hookSpecificOutput.permissionDecisionReason
  assert.match(both1, /bug-cause-lock/); assert.match(both1, /no-direct-push-main/)
  assert.doesNotMatch(JSON.parse(run('git push --force origin x')).hookSpecificOutput.permissionDecisionReason, /bug-cause-lock/) // a single failing gate: unchanged text
  writeFileSync(led, JSON.stringify({ schema: 'bellteam.bug-cause-lock.v1', botId: 'bot-lock', locks: [] }))
  assert.doesNotMatch(JSON.parse(run(both)).hookSpecificOutput.permissionDecisionReason, /bug-cause-lock/) // each gate still decides on its own
})
