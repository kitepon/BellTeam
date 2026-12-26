import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const read = path => readFile(new URL(`../${path}`, import.meta.url), 'utf8')

test('the public image registers the bundled Ratchet hooks with the same matchers as the module, on /app paths only', async () => {
  const shipped = JSON.parse(await read('config/ratchet-harness-entries.json'))
  const source = JSON.parse((await read('integrations/ratchet/harness-entries.json')).replaceAll('node /srv/bellteam/shared/tools/ratchet/current/bin/', 'env BELLTEAM_RATCHET_CONFIG=/app/config/ratchet node /app/integrations/ratchet/bin/'))
  assert.deepEqual(shipped.hooks, source.hooks)
  assert.doesNotMatch(JSON.stringify(shipped), /shared\/tools/u)
  const products = JSON.parse(await read('config/harness-products.json'))
  assert.equal(products.find(item => item.product === 'ratchet').file, '/app/config/ratchet-harness-entries.json')
  assert.match(await read('config/ratchet/user-guidance'), /^\/app\/integrations\/ratchet\/rules\/bellteam-rules\.md$/mu)
  assert.match(await read('Dockerfile'), /^RUN bash integrations\/ratchet\/install\.sh --in-tree$/mu)
})

const root = fileURLToPath(new URL('..', import.meta.url))

test('the bundled binary evaluates the rules listed by a user-guidance file given through BELLTEAM_RATCHET_CONFIG', { skip: !existsSync(join(root, 'integrations/ratchet/bin/ratchet')) }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ratchet-bundle-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, 'user-guidance'), `${join(root, 'integrations/ratchet/rules/bellteam-rules.md')}\n`)
  await writeFile(join(dir, '.git'), 'gitdir: x\n')
  const input = JSON.stringify({ session_id: 's', cwd: dir, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'sudo git commit -m x' } })
  const run = config => spawnSync(process.execPath, [join(root, 'integrations/ratchet/bin/bellteam-ratchet.mjs'), 'hook', 'claude'], { cwd: dir, input, encoding: 'utf8', env: { ...process.env, BELLTEAM_RATCHET_CONFIG: config } }).stdout
  assert.match(run(dir), /Privileged git/u)
})
