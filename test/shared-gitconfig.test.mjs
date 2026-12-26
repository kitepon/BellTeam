import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, symlink, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureSharedGitConfig } from '../src/bot-environment.mjs'

const root = () => mkdtemp(join(tmpdir(), 'shared-gitconfig-'))

test('a fresh install can commit and set git config --global; existing values stay; a symlink is refused', async () => {
  const base = await root(), file = join(base, 'shared/tools/github/gitconfig'), repo = join(base, 'repo')
  await ensureSharedGitConfig(base)
  const env = { PATH: process.env.PATH, HOME: base, GIT_CONFIG_GLOBAL: file, GIT_CONFIG_NOSYSTEM: '1' }
  const git = (...args) => execFileSync('git', args, { env, encoding: 'utf8' })
  git('init', '-q', repo); git('-C', repo, 'commit', '-q', '--allow-empty', '-m', 'x')
  assert.equal(git('-C', repo, 'log', '-1', '--format=%ae').trim(), 'bot@bellteam.invalid')
  git('config', '--global', 'user.name', 'Owner')
  await ensureSharedGitConfig(base)
  assert.equal(git('config', '--global', 'user.name').trim(), 'Owner')

  const imported = await root(), own = join(imported, 'own.gitconfig'), shared = join(imported, 'shared/tools/github/gitconfig')
  await mkdir(join(imported, 'shared/tools/github'), { recursive: true })
  await writeFile(own, '[user]\n\tname = Imported\n\temail = imported@example.com\n')
  await writeFile(shared, `[include]\n\tpath = ${own}\n`)
  await ensureSharedGitConfig(imported)
  assert.equal(await readFile(shared, 'utf8'), `[include]\n\tpath = ${own}\n`)

  const linked = await root(), target = join(linked, 'target')
  await writeFile(target, '')
  await mkdir(join(linked, 'shared/tools/github'), { recursive: true })
  await symlink(target, join(linked, 'shared/tools/github/gitconfig'))
  const reports = []
  await ensureSharedGitConfig(linked, { report: line => reports.push(line) })
  assert.equal(await readFile(target, 'utf8'), '')
  assert.equal(reports.length, 1)
})
