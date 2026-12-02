import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const DIR = new URL('../scripts/auth-mediation/soda-intake/', import.meta.url).pathname

test('soda intake: the signed closure is Nero\'s single reviewed file, byte for byte', () => {
  assert.equal(createHash('sha256').update(readFileSync(DIR + 'soda_intake_issuer.py')).digest('hex'), 'e2180277a1f7fea909f88ff15946ddd736e6136a4fc70d6ba59e1f0d3fd2b2b8')
})

test('soda intake: it imports no Books code and reads no worktree or sandbox; Nero\'s 30 fixtures pass against the closure file', { timeout: 120000 }, () => {
  const source = readFileSync(DIR + 'soda_intake_issuer.py', 'utf8')
  assert.doesNotMatch(source, /\/srv\/bellteam\/bots\/|soda-issue-sandbox|rev-parse|from deploy|import deploy|sys\.path/u)
  const run = spawnSync('python3', ['-B', '-s', '-W', 'ignore', '-m', 'unittest', 'test_soda_intake_issuer'], { cwd: DIR, encoding: 'utf8', env: { PATH: process.env.PATH, PYTHONDONTWRITEBYTECODE: '1' } })
  assert.equal(run.status, 0, run.stderr)
  assert.match(run.stderr, /Ran 30 tests/u)
})
