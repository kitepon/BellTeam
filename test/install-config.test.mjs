import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readGitIdentity, readInstallConfig, readTerminalKeyConfig } from '../src/install-config.mjs'

async function install(value) {
  const root = await mkdtemp(join(tmpdir(), 'install-config-')), directory = join(root, 'shared/tools/install-config')
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'install.json'), typeof value === 'string' ? value : JSON.stringify(value))
  return root
}

test('install.json: valid values are read; bad names, empty keys, oversize and symlinks mean none', async () => {
  const terminalKeys = { operator: 'bot-0123abcd', keys: { macbook: 'macbook' } }
  const good = await install({ gitIdentity: { name: 'a', email: 'a@example.com' }, terminalKeys })
  assert.deepEqual(readGitIdentity(good), { name: 'a', email: 'a@example.com' })
  assert.deepEqual(readTerminalKeyConfig(good), terminalKeys)
  assert.equal(readGitIdentity(await install({ gitIdentity: { name: 'a\nb', email: 'a@example.com' } })), null)
  for (const keys of [{}, ['macbook'], { macbook: '-o' }, { macbook: 'a,b' }, { 'Bad Id': 'ok' }])
    assert.equal(readTerminalKeyConfig(await install({ terminalKeys: { operator: 'bot-0123abcd', keys } })).operator, null)
  assert.deepEqual(readInstallConfig(await install([1])), {})
  assert.deepEqual(readInstallConfig(await install(JSON.stringify({ a: 'x'.repeat(70000) }))), {})
  const linked = await mkdtemp(join(tmpdir(), 'install-config-'))
  await mkdir(join(linked, 'shared/tools/install-config'), { recursive: true })
  await symlink(join(good, 'shared/tools/install-config/install.json'), join(linked, 'shared/tools/install-config/install.json'))
  assert.deepEqual(readInstallConfig(linked), {})
})
