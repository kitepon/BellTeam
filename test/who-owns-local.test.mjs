import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

test('bundled who-owns answers from HEAD in a clone without origin', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'who-owns-'))
  await mkdir(join(repo, 'docs/architecture/modules/app'), { recursive: true })
  await writeFile(join(repo, 'docs/architecture/modules/app/module.json'), JSON.stringify({ title: 'App', owner: 'o', source: ['a.js'] }))
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { stdio: 'ignore' })
  git('init', '-q'); git('add', '.'); git('commit', '-qm', 'x')
  const script = fileURLToPath(new URL('../integrations/assign-owner/who-owns.mjs', import.meta.url))
  assert.match(execFileSync(process.execPath, [script, '--repo', repo, '--file', 'a.js'], { encoding: 'utf8' }), /app \| App/u)
})
