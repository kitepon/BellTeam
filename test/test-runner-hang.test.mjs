// scripts/test.mjs: a test run always ends and names what stopped it.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const RUNNER = fileURLToPath(new URL('../scripts/test.mjs', import.meta.url))
const runSuite = async (t, body, env = {}) => {
  const dir = await mkdtemp(join(tmpdir(), 'runner-hang-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, 'test'))
  await writeFile(join(dir, 'test', 'stuck.test.mjs'), body)
  const { NODE_TEST_CONTEXT, ...clean } = process.env
  const out = spawnSync(process.execPath, [RUNNER], { cwd: dir, encoding: 'utf8', timeout: 60_000, env: { ...clean, TESTGATE_FULL: '1', ...env } })
  return { status: out.status, text: out.stdout + out.stderr }
}

test('a failed test that leaves a server open ends the run and prints its name', async t => {
  const { status, text } = await runSuite(t, "import test from 'node:test'\nimport { createServer } from 'node:net'\ntest('leaves a server', () => { createServer().listen(0); throw new Error('boom') })\n")
  assert.equal(status, 1)
  assert.match(text, /✖ leaves a server/u)
  if (process.platform === 'linux') assert.match(text, /TEST_HOST: end; load [\d. ]+, available \d+ of \d+ MB, swap free \d+ of \d+ MB, oom_kill \d+, full stall since boot: memory \d+ s, io \d+ s/u)
})

test('a run past the limit names the file still running and ends', async t => {
  const { status, text } = await runSuite(t, "import test from 'node:test'\ntest('never ends', () => new Promise(() => setInterval(() => {}, 1000)))\n", { TEST_HANG_LIMIT_SEC: '5' })
  assert.equal(status, 1)
  assert.match(text, /TEST_HANG: pid \d+ .*stuck\.test\.mjs/u)
})
test('a process a test orphans ends with the run', { skip: process.platform === 'win32' && 'no process groups' }, async t => {
  const { status, text } = await runSuite(t, "import test from 'node:test'\nimport { spawn } from 'node:child_process'\ntest('leaks', () => { const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); child.unref(); console.log('LEAKED', child.pid) })\n")
  assert.equal(status, 0)
  const pid = Number(text.match(/LEAKED (\d+)/u)[1])
  const alive = () => { try { process.kill(pid, 0); return true } catch { return false } }
  for (let i = 0; i < 50 && alive(); i++) await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(alive(), false)
})
