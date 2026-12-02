import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const DIR = new URL('../scripts/auth-mediation/soda-intake/', import.meta.url).pathname

test('soda intake: the signed closure is Nero\'s single reviewed file, byte for byte', () => {
  assert.equal(createHash('sha256').update(readFileSync(DIR + 'soda_intake_issuer.py')).digest('hex'), '42a72cd57e7fe6b961467e3c29e83456e7e28c4768f7f01f0aa1fb1f98b92815')
})

test('soda intake: it imports no Books code and reads no worktree or sandbox; Nero\'s 24 fixtures pass against the closure file', { timeout: 120000 }, () => {
  const source = readFileSync(DIR + 'soda_intake_issuer.py', 'utf8')
  assert.doesNotMatch(source, /\/srv\/bellteam\/bots\/|soda-issue-sandbox|rev-parse|from deploy|import deploy|sys\.path/u)
  const run = spawnSync('python3', ['-B', '-s', '-W', 'ignore', '-m', 'unittest', 'test_soda_intake_issuer'], { cwd: DIR, encoding: 'utf8', env: { PATH: process.env.PATH, PYTHONDONTWRITEBYTECODE: '1' } })
  assert.equal(run.status, 0, run.stderr)
  assert.match(run.stderr, /Ran 24 tests/u)
})
