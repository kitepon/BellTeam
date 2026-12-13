import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Branch prune script: a name with URL-special characters is kept; only a branch whose merge into main changes nothing, and which is neither protected nor an open PR head, is listed.
test('prune-absorbed-branches lists exactly the absorbed, unprotected, non-PR branches', () => {
  const dir = mkdtempSync(join(tmpdir(), 'prune-'))
  const git = (...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' })
  git('init', '-q', '-b', 'main'); writeFileSync(join(dir, 'a'), '1\n'); git('add', '.'); git('commit', '-qm', 'base')
  const branch = (name, content) => { git('checkout', '-qb', name); if (content) { writeFileSync(join(dir, 'f-' + name), content); git('add', '.'); git('commit', '-qm', name) } git('checkout', '-q', 'main') }
  branch('absorbed-same', null); branch('odd#name%', null); branch('absorbed-merged', 'x'); branch('open-pr', null); branch('protected-one', null)
  git('merge', '-q', '--no-ff', 'absorbed-merged', '-m', 'merge'); branch('unmerged', 'y')
  for (const b of ['absorbed-same', 'odd#name%', 'absorbed-merged', 'open-pr', 'protected-one', 'unmerged', 'main']) git('update-ref', 'refs/remotes/origin/' + b, b)
  const out = execFileSync('bash', [join(import.meta.dirname, '..', 'scripts', 'prune-absorbed-branches.sh')], { cwd: dir, encoding: 'utf8', env: { ...process.env, DRY_RUN: '1', PROTECTED: 'protected-one', OPEN_HEADS: 'open-pr' } })
  assert.deepEqual(out.trim().split('\n').sort(), ['would delete absorbed-merged', 'would delete absorbed-same'])
})
