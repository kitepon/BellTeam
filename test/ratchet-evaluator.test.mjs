import baseTest from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readdirSync } from 'node:fs'
import { tmpdir } from "node:os"
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const mod = join(dirname(fileURLToPath(import.meta.url)), '..', 'integrations', 'ratchet')
const bin = join(mod, 'bin', 'bellteam-ratchet.mjs')
// the pinned binary comes from integrations/ratchet/install.sh --in-tree (not in git)
const haveBin = existsSync(process.env.BELLTEAM_RATCHET_BIN || join(mod, 'bin', 'ratchet'))
const test = (name, fn) => haveBin ? baseTest(name, fn) : baseTest(name, { skip: 'run integrations/ratchet/install.sh --in-tree first' }, fn)
const gitDir = mkdtempSync(join(tmpdir(), 'bt-git-')); mkdirSync(join(gitDir, '.git'))
const plainDir = mkdtempSync(join(tmpdir(), 'bt-plain-'))
const call = (h, cwd, command, env = {}) => spawnSync('node', [bin, 'hook', h], {
  input: JSON.stringify({ session_id: 's', cwd, hook_event_name: 'PreToolUse', tool_name: h === 'cursor' ? 'Shell' : 'Bash', tool_input: { command }, command, tool_use_id: 'u' }),
  encoding: 'utf8', env: { ...process.env, ...env } })

for (const [kind, cwd] of [['git', gitDir], ['non-git', plainDir]])
  for (const h of ['claude', 'codex', 'cursor']) {
    test(`warns for polling, ${kind}, ${h}`, () => {
      const r = call(h, cwd, 'gh run watch 123')
      assert.equal(r.status, 0); assert.match(r.stdout, /wait-ci-in-foreground/); assert.match(r.stdout, /set_schedule/)
      assert.doesNotMatch(r.stdout, /deny|"decision":"block"/)
    })
    test(`allows a normal command silently, ${kind}, ${h}`, () => {
      const r = call(h, cwd, 'sleep 5 && npm test'); assert.equal(r.status, 0); assert.doesNotMatch(r.stdout, /ratchet:/)
    })
  }

test('other prohibitions carry their alternative', () => {
  assert.match(call('claude', plainDir, 'sudo git pull').stdout, /repo owner/)
  assert.match(call('claude', plainDir, 'chown -R a:a /srv').stdout, /tracked sources/)
  assert.match(call('claude', plainDir, 'sudo apt-get install jq').stdout, /bot-environment/)
})

test('unavailable evaluator and bad stdin proceed', () => {
  assert.equal(call('claude', plainDir, 'gh run watch 1', { BELLTEAM_RATCHET_BIN: '/nonexistent' }).stdout, '')
  const r = spawnSync('node', [bin, 'hook', 'claude'], { input: 'not json', encoding: 'utf8' }); assert.equal(r.status, 0); assert.equal(r.stdout, '')
})

test('persists nothing: no ratchet state dir, no leftover temp dir', () => {
  const before = readdirSync(tmpdir()).filter(n => n.startsWith('bt-ratchet-')).length
  const home = mkdtempSync(join(tmpdir(), 'bt-home-'))
  call('claude', plainDir, 'gh run watch SECRET-ARG', { HOME: home, XDG_STATE_HOME: '' })
  assert.equal(existsSync(join(home, '.local')), false)
  assert.equal(readdirSync(tmpdir()).filter(n => n.startsWith('bt-ratchet-')).length, before)
})

const incident = 'for i in $(seq 1 40); do v=$(npm view @scope/pkg version); [ "$v" = "1.2.3" ] && break; echo waiting; sleep 17; done'
for (const [kind, cwd] of [['git', gitDir], ['non-git', plainDir]])
  for (const h of ['claude', 'codex', 'cursor'])
    test(`incident loop gets wait advice, ${kind}, ${h}`, () => {
      for (const c of [incident, `bash -c '${incident}'`]) assert.match(call(h, cwd, c).stdout, /poll-loop-in-foreground.*set_schedule/)
    })

test('single lookup, short delay, local work stay allowed', () => {
  for (const c of ['npm view @scope/pkg version', 'sleep 2 && npm test', 'while kill -0 4242; do sleep 5; done',
    'for f in *.md; do wc -l $f; done', './build.sh && sleep 3 && ./check.sh'])
    assert.doesNotMatch(call('claude', plainDir, c).stdout, /ratchet:/, c)
})
