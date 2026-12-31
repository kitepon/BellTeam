import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, readlink, symlink, mkdir, writeFile, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { baseBotEnvironment, ensureSharedGitConfig } from '../src/bot-environment.mjs'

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

  // An includeIf that does not match where configure runs must still beat the neutral default (F30).
  const conditional = await root(), workIdentity = join(conditional, 'work.gitconfig')
  const conditionalFile = join(conditional, 'shared/tools/github/gitconfig')
  await mkdir(join(conditional, 'shared/tools/github'), { recursive: true })
  await writeFile(workIdentity, '[user]\n\tname = Work\n\temail = work@example.com\n')
  await writeFile(conditionalFile, `[includeIf "gitdir:${await realpath(conditional)}/work/"]\n\tpath = ${workIdentity}\n`)
  await ensureSharedGitConfig(conditional)
  const conditionalEnv = { ...env, GIT_CONFIG_GLOBAL: conditionalFile }
  const email = dir => {
    execFileSync('git', ['init', '-q', dir], { env: conditionalEnv })
    return execFileSync('git', ['-C', dir, 'config', 'user.email'], { env: conditionalEnv, encoding: 'utf8' }).trim()
  }
  assert.equal(email(join(conditional, 'work/repo')), 'work@example.com')
  assert.equal(email(join(conditional, 'other')), 'bot@bellteam.invalid')

  const linked = await root(), target = join(linked, 'target')
  await writeFile(target, '')
  await mkdir(join(linked, 'shared/tools/github'), { recursive: true })
  await symlink(target, join(linked, 'shared/tools/github/gitconfig'))
  const reports = []
  await ensureSharedGitConfig(linked, { report: line => reports.push(line) })
  assert.equal(await readFile(target, 'utf8'), '')
  assert.equal(reports.length, 1)
})

test('a script with its own HOME cannot write the shared gitconfig; the seat HOME links to it', async () => {
  const base = await root(), home = join(base, 'home'), own = join(base, 'own'), file = join(base, 'shared/tools/github/gitconfig')
  await mkdir(home); await mkdir(own)
  const reports = [], report = line => reports.push(line)
  await ensureSharedGitConfig(base, { home, report })
  assert.equal(await readlink(join(home, '.gitconfig')), file)
  assert.deepEqual(reports, [])

  // The seat environment, with only HOME changed as a probe script does: XDG_CONFIG_HOME still points at the seat home.
  const seat = { ...baseBotEnvironment(base, { PATH: process.env.PATH, BELLTEAM_HOME: home, GIT_CONFIG_GLOBAL: file }), GIT_CONFIG_SYSTEM: file }
  const git = (HOME, ...args) => execFileSync('git', args, { env: { ...seat, HOME }, encoding: 'utf8' }).trim()
  const before = await readFile(file, 'utf8')
  git(own, 'config', '--global', 'user.name', 'probe')
  assert.equal(await readFile(file, 'utf8'), before)
  assert.equal(git(own, 'config', 'user.name'), 'probe')
  assert.equal(git(own, 'config', 'user.email'), 'bot@bellteam.invalid')
  git(home, 'config', '--global', 'user.name', 'Owner')
  assert.match(await readFile(file, 'utf8'), /name = Owner/u)

  // An existing file is kept and reported, and so is an XDG git config.
  const kept = join(base, 'kept')
  await mkdir(join(kept, '.config/git'), { recursive: true })
  await writeFile(join(kept, '.gitconfig'), 'own\n'); await writeFile(join(kept, '.config/git/config'), '')
  await ensureSharedGitConfig(base, { home: kept, report })
  assert.equal(await readFile(join(kept, '.gitconfig'), 'utf8'), 'own\n')
  assert.equal(reports.length, 2)
})
