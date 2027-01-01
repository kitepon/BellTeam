import assert from 'node:assert/strict'
import test from 'node:test'
import { AitermClient } from '../src/aiterm-transport.mjs'
import { seatCommandSpec } from '../src/seat-command.mjs'

test('明示した不正seatProjectは旧経路へ落とさず、構築時にtyped errorで拒否する', () => {
  for (const seatProject of ['', false, 0, {}, [], undefined, 'relative', '/invalid\0path']) {
    assert.throws(() => new AitermClient({ seatProject, command: '/synthetic-must-not-start' }), { code: 'SEAT_PROJECT_INVALID' })
    assert.throws(() => seatCommandSpec('synthetic', [], { project: seatProject }), { code: 'SEAT_PROJECT_INVALID' })
  }
  assert.equal(new AitermClient().seatProject, null)
  assert.equal(new AitermClient({ seatProject: null }).seatProject, null)
})

test('構築後の不正設定もconnect/動的env分岐の前で拒否し、SDK接続を作らない', async () => {
  const client = new AitermClient({ command: '/synthetic-must-not-start' })
  client.seatProject = ''
  await assert.rejects(client.connect(), { code: 'SEAT_PROJECT_INVALID' })
  assert.equal(client.client, null)
  assert.equal(client.transport, null)
  await assert.rejects(client.call('synthetic', {}, { env: { SYNTHETIC_SERVER_ONLY: 'canary' } }), { code: 'SEAT_PROJECT_INVALID' })
  assert.equal(client.client, null)
})

test('席launchは対象projectだけを渡し、server env指定/別tool/不一致を作用前に拒否する', async () => {
  const client = new AitermClient({ seatProject: '/synthetic-control', command: '/must-not-start' })
  assert.deepEqual(await client.launchOptions('/synthetic-target'), { launchProject: '/synthetic-target' })
  for (const project of [undefined, '', false, 'relative'])
    await assert.rejects(client.launchOptions(project), { code: 'SEAT_PROJECT_INVALID' })
  for (const [name, args, options] of [
    ['probe', { cwd: '/synthetic-target' }, { launchProject: '/synthetic-target' }],
    ['agent_launch', { cwd: '/other' }, { launchProject: '/synthetic-target' }],
    ['agent_launch', { cwd: '/synthetic-target' }, { launchProject: '/synthetic-target', env: {} }],
    ['agent_launch', { cwd: '/synthetic-target', env_vars: ['SERVER'] }, { launchProject: '/synthetic-target' }],
  ]) await assert.rejects(client.call(name, args, options), { code: 'SEAT_LAUNCH_ARGUMENTS' })
  await assert.rejects(new AitermClient().call('agent_launch', { cwd: '/synthetic-target' },
    { launchProject: '/synthetic-target' }), { code: 'SEAT_LAUNCH_ARGUMENTS' })
  assert.equal(client.client, null)
})

test('the command keeps the seat bias while its wrapper moves to 500; the body-side Aiterm launch marker keeps both at 0', async t => {
  const { execFile } = await import('node:child_process'), { promisify } = await import('node:util'), { mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os'), { join } = await import('node:path'), { fileURLToPath } = await import('node:url')
  const root = await mkdtemp(join(tmpdir(), 'oom-'));t.after(() => rm(root, { recursive: true, force: true }))
  const wrapper = fileURLToPath(new URL('../src/run-seat-command.mjs', import.meta.url))
  // start at the seat value (raising is always allowed), then run the post-UID wrapper only, never sudo/C
  const adj = (...env) => promisify(execFile)('/bin/sh', ['-c', 'echo 1000 > /proc/self/oom_score_adj; exec "$@"', 'sh', process.execPath, wrapper, root,
    '--base-environment', '--', '/usr/bin/env', ...env, '/bin/sh', '-c', 'sleep 0.3; cat /proc/$PPID/oom_score_adj /proc/self/oom_score_adj'], { env: { PATH: '/usr/bin:/bin', HOME: root } }).then(r => r.stdout.trim())
  if (process.getuid() !== 1000) return t.skip('wrapper requires the seat UID')
  assert.equal(await adj('BELLTEAM_OOM_BIAS=0', 'X=1'), '0\n0')
  assert.equal(await adj('X=1'), '500\n1000') // wrapper, command
})

test('the seat wrapper loads an env.sh that leaves a background job without waiting, and a TERM during env.sh stops its process group', async t => {
  const { spawn } = await import('node:child_process'), { mkdtemp, mkdir, rm, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os'), { join } = await import('node:path'), { fileURLToPath } = await import('node:url')
  if (process.getuid() !== 1000) return t.skip('wrapper requires the seat UID')
  const root = await mkdtemp(join(tmpdir(), 'envwrap-')); t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'environment'))
  const wrapper = fileURLToPath(new URL('../src/run-seat-command.mjs', import.meta.url))
  const start = () => spawn(process.execPath, [wrapper, root, '--', '/bin/echo', 'ran'], { env: { PATH: '/usr/bin:/bin', HOME: root }, stdio: ['ignore', 'pipe', 'ignore'] })
  const finished = child => new Promise(resolve => { let out = ''; child.stdout.on('data', d => { out += d }); child.once('close', code => resolve({ code, out })) })
  await writeFile(join(root, 'environment/env.sh'), '( cd "$BELLTEAM_PROJECT" && sleep 60 >/dev/null 2>&1 < /dev/null & )\n')
  // Real time requirement: the wrapper returns without waiting for the 60 s background job.
  const began = Date.now(), ok = await finished(start())
  assert.deepEqual([ok.code, ok.out], [0, 'ran\n']); assert.ok(Date.now() - began < 45000, 'waited for the background job')
  await writeFile(join(root, 'environment/env.sh'), 'touch "$BELLTEAM_PROJECT/started"; sleep 300\n')
  const child = start(), done = finished(child)
  const { access } = await import('node:fs/promises')
  while (!await access(join(root, 'started')).then(() => true, () => false)) { t.signal.throwIfAborted(); await new Promise(resolve => setTimeout(resolve, 10)) }
  child.kill('SIGTERM')
  const cancelled = Date.now(); await done
  assert.ok(Date.now() - cancelled < 60000, 'TERM did not stop the env.sh process group')
})
