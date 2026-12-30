import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createThroughlineRunner } from '../src/throughline-runner.mjs'

const capture = bin => async () => ({ components: { 'runtime-throughline': { bin: { throughline: bin } } } })

test('a seat installation runs the selected binary as the seat user anchored at the root', async () => {
  const calls = []
  const run = createThroughlineRunner({ root: '/srv/bellteam', seatCommands: true, capture: capture('/x/bin/throughline'),
    seatRunner: (project, options) => async (command, args, more) => { calls.push({ project, options, command, args, more }); return { stdout: 'ok', stderr: '' } } })
  assert.deepEqual(await run(['observer-check', '--json'], { input: '{}', acceptNonzero: true }), { stdout: 'ok', stderr: '', code: 0, signal: null })
  assert.deepEqual(calls, [{ project: '/srv/bellteam', options: { environment: 'base' }, command: '/x/bin/throughline', args: ['observer-check', '--json'],
    more: { input: '{}', maxBuffer: 16 * 1024 * 1024, acceptNonzero: true } }])
})

test('standalone closes stdin, honors acceptNonzero, and an unreadable selection throws', async () => {
  const node = createThroughlineRunner({ capture: capture(process.execPath) })
  const echo = 'let t="";process.stdin.on("data",c=>t+=c).on("end",()=>{process.stdout.write(t);process.exitCode=Number(process.argv[1])})'
  assert.deepEqual(await node(['-e', echo, '0'], { input: 'in' }), { stdout: 'in', stderr: '', code: 0, signal: null })
  const failed = await node(['-e', echo, '3'], { input: 'x', acceptNonzero: true })
  assert.deepEqual([failed.stdout, failed.code], ['x', 3])
  await assert.rejects(node(['-e', echo, '3']), { code: 3 })
  await assert.rejects(createThroughlineRunner({ capture: async () => { throw Object.assign(new Error('x'), { code: 'RUNTIME_BINDING_UNAVAILABLE' }) } })(['--version']), { code: 'RUNTIME_BINDING_UNAVAILABLE' })
})

test('a Bot-local throughline in .local/bin or node_modules/.bin never shadows the server commands', async t => {
  const project = await mkdtemp(join(tmpdir(), 'bellteam-shadow-'))
  t.after(() => rm(project, { recursive: true, force: true }))
  const fake = async (dir, name) => {
    await mkdir(join(project, dir), { recursive: true })
    await writeFile(join(project, dir, 'throughline'), `#!/bin/sh\necho ${name}\n`, { mode: 0o755 })
    return join(project, dir, 'throughline')
  }
  await fake('.local/bin', 'seat-local')
  await fake('node_modules/.bin', 'seat-node-modules')
  const server = await fake('server', 'server')
  const path = process.env.PATH
  t.after(() => { process.env.PATH = path })
  process.env.PATH = [join(project, '.local/bin'), join(project, 'node_modules/.bin'), path].join(':')
  assert.equal((await createThroughlineRunner({ capture: capture(server) })(['--version'])).stdout, 'server\n')
})

test('no server source starts throughline by its bare name', async () => {
  const src = fileURLToPath(new URL('../src/', import.meta.url))
  for (const name of await readdir(src, { recursive: true })) if (name.endsWith('.mjs'))
    assert.doesNotMatch(await readFile(join(src, name), 'utf8'), /(?:\brun|execFile\w*|spawn\w*)\(\s*['"]throughline['"]/u, name)
})
