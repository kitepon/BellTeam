import baseTest from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// The rules port (get / validate / put) and its effect on the real hook; needs the pinned binary: integrations/ratchet/install.sh --in-tree
const mod = join(dirname(fileURLToPath(import.meta.url)), '..', 'integrations', 'ratchet')
const test = (name, fn) => existsSync(join(mod, 'bin', 'ratchet')) ? baseTest(name, fn) : baseTest(name, { skip: 'run integrations/ratchet/install.sh --in-tree first' }, fn)
const work = mkdtempSync(join(tmpdir(), 'bt-rules-port-'))
const store = join(work, 'state', 'custom-rules.md')
const cfg = join(work, 'cfg'); mkdirSync(cfg)
writeFileSync(join(cfg, 'user-guidance'), join(mod, 'rules', 'bellteam-rules.md') + '\n' + store + '\n') // same two lines as config/user-guidance
const repo = join(work, 'repo'); mkdirSync(join(repo, '.git'), { recursive: true })
const port = (args, input = '') => JSON.parse(spawnSync('node', [join(mod, 'bin', 'bellteam-ratchet-rules.mjs'), ...args], { input, encoding: 'utf8', env: { ...process.env, BELLTEAM_RATCHET_CUSTOM_RULES: store } }).stdout)
const hook = (command) => spawnSync('node', [join(mod, 'bin', 'bellteam-ratchet.mjs'), 'hook', 'claude'], { encoding: 'utf8', env: { ...process.env, BELLTEAM_RATCHET_CONFIG: cfg },
  input: JSON.stringify({ session_id: 's', cwd: repo, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, tool_use_id: 'u' }) }).stdout
const rule = (extra = '', id = 'no-foo') => `## ${id}\nDo not foo.\n\n\`\`\`rule\nwhen: run\nlevel: warn\ndeny: foo *\nsay: no foo: use bar\nok: bar\nbad: foo x\n${extra}\`\`\`\n`

test('config/user-guidance lists the built-in file and then the custom file', () => {
  const lines = readFileSync(join(mod, 'config', 'user-guidance'), 'utf8').split('\n').filter(l => l && !l.startsWith('#'))
  assert.deepEqual(lines, ['/srv/bellteam/shared/tools/ratchet/current/rules/bellteam-rules.md', '/srv/bellteam/state/ratchet-rules/custom-rules.md'])
})

test('get: built-in rules are listed, custom is empty and the hook works without the custom file', () => {
  const g = port(['get'])
  assert.equal(g.ok, true); assert.equal(g.custom.hash, 'none'); assert.deepEqual(g.custom.rules, [])
  assert.ok(g.builtin.rules.some(r => r.id === 'no-abx-receive-in-seat' && r.level === 'enforce' && r.fix))
  assert.match(hook('watch -n 30 gh run list'), /wait-ci-in-foreground/) // custom file missing: built-in rules still evaluate
})

test('put saves a valid rule and the next hook call enforces it; put keeps one .prev', () => {
  assert.equal(hook('foo x'), '')
  const p = port(['put', '--expect', 'none'], rule()); assert.equal(p.ok, true)
  assert.match(hook('foo x'), /no-foo.*use bar/)
  assert.equal(port(['get']).custom.hash, p.hash)
  const q = port(['put', '--expect', p.hash], rule('', 'no-foo').replace('foo x', 'foo y')); assert.equal(q.ok, true)
  assert.ok(existsSync(store + '.prev')); assert.match(readFileSync(store + '.prev', 'utf8'), /bad: foo x/)
  assert.match(hook('foo y'), /no-foo/)
})

test('invalid text is refused, the saved file and the hooks stay as they were', () => {
  const before = port(['get']).custom.hash
  const cases = {
    'broken syntax': '## a\nx\n\n```rule\nwhen: run\nlevel: warn\npattern: (\nok: a\nbad: b\n```\n',
    'unknown level': rule('level: loud\n'.replace('level: loud\n', '')).replace('level: warn', 'level: loud'),
    'built-in id': rule('', 'wait-ci-in-foreground'),
    'duplicate id': rule('', 'dup') + '\n' + rule('', 'dup'),
    'enforce without recovery': rule().replace('level: warn', 'level: enforce').replace('say: no foo: use bar\n', ''),
    'command check': rule('check: { command: "true" }\n'),
    'finish rule': rule().replace('when: run', 'when: finish'),
  }
  for (const [name, text] of Object.entries(cases)) {
    const r = port(['put'], text); assert.equal(r.ok, false, name); assert.ok(r.errors.length > 0, name)
    assert.equal(port(['validate'], text).ok, false, name)
  }
  assert.equal(port(['get']).custom.hash, before)
  assert.match(hook('watch -n 30 gh run list'), /wait-ci-in-foreground/)
  assert.match(hook('foo y'), /no-foo/)
})

test('put refuses a stale expect hash; an empty text clears the custom rules', () => {
  const stale = port(['put', '--expect', 'deadbeef'], rule()); assert.equal(stale.ok, false); assert.equal(stale.conflict, true)
  const cleared = port(['put', '--expect', port(['get']).custom.hash], ''); assert.equal(cleared.ok, true); assert.deepEqual(cleared.rules, [])
  assert.equal(hook('foo y'), '')
})

test('size limit and usage errors answer in JSON', () => {
  assert.equal(port(['validate'], 'x'.repeat(70000)).errors[0].code, 'TOO_LARGE')
  const r = spawnSync('node', [join(mod, 'bin', 'bellteam-ratchet-rules.mjs'), 'nope'], { encoding: 'utf8' })
  assert.equal(r.status, 2); assert.equal(JSON.parse(r.stdout).ok, false)
})
