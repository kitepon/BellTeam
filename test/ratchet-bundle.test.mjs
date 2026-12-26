import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const read = path => readFile(new URL(`../${path}`, import.meta.url), 'utf8')

test('the public image registers the bundled Ratchet hooks with the same matchers as the module, on /app paths only', async () => {
  const shipped = JSON.parse(await read('config/ratchet-harness-entries.json'))
  const source = JSON.parse((await read('integrations/ratchet/harness-entries.json')).replaceAll('node /srv/bellteam/shared/tools/ratchet/current/bin/', 'env BELLTEAM_RATCHET_PROFILE=public BELLTEAM_RATCHET_CONFIG=/app/config/ratchet node /app/integrations/ratchet/bin/'))
  assert.deepEqual(shipped.hooks, source.hooks)
  assert.doesNotMatch(JSON.stringify(shipped), /shared\/tools/u)
  const products = JSON.parse(await read('config/harness-products.json'))
  assert.equal(products.find(item => item.product === 'ratchet').file, '/app/config/ratchet-harness-entries.json')
  const listed = (await read('config/ratchet/user-guidance')).split('\n').filter(line => line && !line.startsWith('#'))
  assert.deepEqual(listed, ['/srv/bellteam/state/ratchet-rules/custom-rules.md'])
  assert.match(await read('Dockerfile'), /^RUN bash integrations\/ratchet\/install\.sh --in-tree$/mu)
})

const root = fileURLToPath(new URL('..', import.meta.url))

const RULE = '## no-foo\n\n```rule\nwhen: run\nlevel: enforce\ndeny: foo *\nsay: foo is banned here\nfix: use bar\nok: bar\nbad: foo x\n```\n'
const skip = !existsSync(join(root, 'integrations/ratchet/bin/ratchet'))

test('public profile: only the custom rules judge a call; no BellTeam rule or wrapper gate applies', { skip }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ratchet-bundle-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const custom = join(dir, 'custom-rules.md')
  await writeFile(join(dir, 'user-guidance'), custom + '\n')
  await writeFile(join(dir, '.git'), 'gitdir: x\n')
  await mkdir(join(dir, 'docs/architecture/modules/app'), { recursive: true })
  await writeFile(join(dir, 'docs/architecture/modules/app/module.json'), '{"source":["src/"]}')
  const env = { ...process.env, BELLTEAM_RATCHET_PROFILE: 'public', BELLTEAM_RATCHET_CONFIG: dir, BELLTEAM_RATCHET_CUSTOM_RULES: custom }
  const hook = (tool_name, tool_input, extra = {}) => spawnSync(process.execPath, [join(root, 'integrations/ratchet/bin/bellteam-ratchet.mjs'), 'hook', 'claude'],
    { cwd: dir, encoding: 'utf8', env: { ...env, ...extra }, input: JSON.stringify({ session_id: 'public-' + process.pid, cwd: dir, hook_event_name: 'PreToolUse', tool_name, tool_input }) }).stdout
  const bash = command => hook('Bash', { command })
  const inHouse = ['git push origin main', 'git push --force origin main', 'sudo git pull', 'gh run watch 1', 'gh release create v1.0.0', 'echo "unterminated']
  for (const command of inHouse) assert.equal(bash(command), '', command)
  assert.equal(hook('Edit', { file_path: join(dir, 'src/a.mjs') }), '', 'diagram-first')
  // the same calls are still judged without the flag (in-house)
  assert.match(hook('Bash', { command: 'git push origin main' }, { BELLTEAM_RATCHET_PROFILE: '' }), /no-direct-push-main/u)
  await writeFile(custom, RULE)
  assert.match(bash('foo x'), /no-foo/u)
  const rules = spawnSync(process.execPath, [join(root, 'integrations/ratchet/bin/bellteam-ratchet-rules.mjs'), 'get'], { encoding: 'utf8', env }).stdout
  const got = JSON.parse(rules)
  assert.deepEqual(got.builtin, { text: '', rules: [] })
  assert.deepEqual(got.custom.rules.map(rule => rule.id), ['no-foo'])
})
