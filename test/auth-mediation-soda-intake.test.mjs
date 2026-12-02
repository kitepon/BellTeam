import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const DIR = new URL('../scripts/auth-mediation/soda-intake/', import.meta.url).pathname
const sha = file => createHash('sha256').update(readFileSync(DIR + file)).digest('hex')

test('soda intake bundle: the pinned bytes (Nero\'s issuer, Cocoa 40dcb4d deploy code) are exactly the listed ones', () => {
  assert.equal(sha('soda_intake_issuer.py'), 'af6ae86e787a107b2754c54d7f0337f967af0d6045af41bfca502cee10b29073')
  assert.equal(sha('deploy/cloudflare.py'), '9f5e513d16ca9f598a8d2d0d0781203eb8484a74cf107d26aebd7bd8ad22ae29')
  assert.equal(sha('deploy/credentials.py'), '547211d4473652945ebd5efdb59962143fc274fbcf1b94ffc987a506031ca3c5')
})

test('soda intake bundle: Nero\'s 16 fixture tests (against the pinned bytes) and the wrapper tests pass; installed mode never touches a worktree', { timeout: 120000 }, () => {
  const run = spawnSync('python3', ['-B', '-m', 'unittest', 'test_soda_intake_issuer', 'test_soda_intake_wrapper'], { cwd: DIR, encoding: 'utf8', env: { PATH: process.env.PATH, PYTHONDONTWRITEBYTECODE: '1' } })
  assert.equal(run.status, 0, run.stderr)
  assert.match(run.stderr, /Ran 25 tests/u)
  assert.doesNotMatch(readFileSync(DIR + 'soda_intake_wrapper.py', 'utf8'), /bot-3def09fa|bot-faa99415|work\/|rev-parse/u)
})
