import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmod, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const installer = fileURLToPath(new URL('../distribution/server/install.sh', import.meta.url))
// The fake docker runs the installer's own node program against a temporary folder standing for the state volume (chown needs root).
const fake = `#!/usr/bin/env node
const { spawnSync } = require('node:child_process'), args = process.argv.slice(2)
if (args[0] === 'compose') console.log('cid')
else if (args[0] === 'inspect') console.log(args[2] === '{{.Image}}' ? 'sha256:x' : 'type=volume,source=v')
else {
  const at = args.indexOf('-e')
  const program = 'require("node:fs").chownSync=()=>{};' + args[at + 1].replace('/m/', process.env.STATE + '/')
  process.exit(spawnSync(process.execPath, ['-e', program, ...args.slice(at + 2)], { stdio: 'inherit' }).status)
}
`

test('install.sh auth-owner writes the owner file 0640, refuses bad input and removes it with --clear', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'auth-owner-'))
  await writeFile(join(dir, 'docker'), fake); await chmod(join(dir, 'docker'), 0o755)
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, STATE: dir, BELLTEAM_INSTALL_DIR: dir }
  const run = (...args) => spawnSync('sh', [installer, 'auth-owner', ...args], { env, encoding: 'utf8' })
  const file = join(dir, 'auth-mediation-owner.json')
  assert.equal(run('--admin', 'bot-0123abcd', '--vault', '-x').status, 2)
  assert.equal(run('--vault', 'v').status, 2)
  assert.equal(existsSync(file), false)
  assert.equal(run('--admin', 'bot-0123abcd', '--vault', 'Team Vault').status, 0)
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { admins: ['bot-0123abcd'], vault: 'Team Vault' })
  assert.equal((await stat(file)).mode & 0o777, 0o640)
  assert.equal(run('--clear').status, 0)
  assert.equal(existsSync(file), false)
})
