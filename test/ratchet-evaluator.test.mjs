import baseTest from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, statSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// Runs the registered hook commands of harness-entries.json as the harness would, against the unmodified upstream binary.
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
let n = 0
const call = (h, cwd, command) => {
  const state = join(work, 'state' + n++); writeFileSync(state, '') // a file: the state directory cannot be created, as with /dev/null
  const line = hookCommand[h].replace(CUR + '/config', cfg).replace('XDG_STATE_HOME=/dev/null', 'XDG_STATE_HOME=' + state).replace(CUR + '/bin/ratchet', bin)
  const r = spawnSync('bash', ['-c', line], { encoding: 'utf8', input: JSON.stringify({ session_id: 's', cwd, hook_event_name: 'PreToolUse', tool_name: h === 'cursor' ? 'Shell' : 'Bash', tool_input: { command }, command, tool_use_id: 'u' }) })
  return { ...r, state }
}

test('entries call the upstream binary directly with fixed configuration only', () => {
  for (const c of Object.values(hookCommand)) assert.match(c, new RegExp('^env RATCHET_CONFIG_DIR=' + CUR + '/config XDG_STATE_HOME=/dev/null ' + CUR + '/bin/ratchet hook PreToolUse --harness (claude|codex|cursor)$'))
  assert.deepEqual(Object.keys(entries.hooks).sort(), ['claude', 'codex', 'cursor'])
})

for (const h of ['claude', 'codex', 'cursor']) {
  test(`Git workspace: warning with the wait route, then the call proceeds, ${h}`, () => {
    const r = call(h, gitDir, 'gh run watch 123')
    assert.equal(r.status, 0); assert.match(r.stdout, /wait-ci-in-foreground.*set_schedule/); assert.doesNotMatch(r.stdout, /deny|block"/)
  })
  test(`Git workspace: ordinary commands are silent and leave no state, ${h}`, () => {
    const r = call(h, gitDir, 'sleep 5 && npm test')
    assert.equal(r.status, 0); assert.doesNotMatch(r.stdout, /ratchet:/); assert.equal(statSync(r.state).isFile(), true)
  })
  test(`non-Git workspace: upstream gives no advice (documented limit), ${h}`, () => {
    const r = call(h, plainDir, 'gh run watch 123'); assert.equal(r.status, 0); assert.doesNotMatch(r.stdout, /ratchet:/)
  })
}

test('a warning is shown while the command text is stored nowhere', () => {
  const marker = 'MARKER' + Date.now()
  for (const h of ['claude', 'codex', 'cursor']) for (let i = 0; i < 4; i++) {
    const r = call(h, gitDir, 'gh run watch ' + marker)
    assert.equal(r.status, 0); assert.match(r.stdout, /wait-ci-in-foreground/)
  }
  const found = spawnSync('grep', ['-rl', marker, work, join(process.env.HOME || '/nonexistent', '.local', 'state')], { encoding: 'utf8' }).stdout
  assert.equal(found, '')
})

test('other prohibitions carry their alternative', () => {
  assert.match(call('claude', gitDir, 'sudo git pull').stdout, /repo owner/)
  assert.match(call('claude', gitDir, 'chown -R a:a /srv').stdout, /tracked sources/)
  assert.match(call('claude', gitDir, 'sudo apt-get install jq').stdout, /bot-environment/)
})

test('native coverage: the outer for/npm view/sleep loop is not seen by v0.1.2 (recorded limit), its watcher forms are', () => {
  const incident = 'for i in $(seq 1 40); do v=$(npm view @scope/pkg version); [ "$v" = "1.2.3" ] && break; echo waiting; sleep 17; done'
  for (const h of ['claude', 'codex', 'cursor']) {
    assert.doesNotMatch(call(h, gitDir, incident).stdout, /ratchet:/)
    assert.match(call(h, gitDir, 'gh pr checks 9 --watch').stdout, /set_schedule/)
  }
})

test('single lookup and a loop over local work are not flagged (no custom loop matcher)', () => {
  for (const c of ['npm view @scope/pkg version', 'while kill -0 4242; do sleep 5; done']) assert.doesNotMatch(call('claude', gitDir, c).stdout, /ratchet:/)
})

test('unavailable binary: the harness runs the tool call (hook command fails, no advice)', () => {
  const r = spawnSync('bash', ['-c', hookCommand.claude.replace(CUR + '/bin/ratchet', '/nonexistent')], { encoding: 'utf8', input: '{}' })
  assert.equal(r.stdout, '')
})
