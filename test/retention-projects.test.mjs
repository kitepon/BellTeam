import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { access, mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { savePolicy } from '../src/retention/policy.mjs'
import { createProjectsRetention } from '../src/retention/projects.mjs'
import { handle } from '../src/retention/projects-seat.mjs'
import { createRetention } from '../src/retention/run.mjs'

const here = path => access(path).then(() => true, () => false)
const seat = { call: async (_project, request) => JSON.parse(JSON.stringify(await handle(JSON.parse(JSON.stringify(request))))) }
const old = new Date('2027-01-01T00:00:00Z'), recent = new Date('2027-02-28T00:00:00Z')

test('only ignored rebuildable folders of idle projects and idle caches are deleted, without a copy also in move mode', async t => {
  const root = await mkdtemp(join(tmpdir(), 'retention-projects-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const project = join(root, 'bots/bot-1')
  const file = async (path, text = 'x', at = old) => {
    await mkdir(dirname(join(project, path)), { recursive: true })
    await writeFile(join(project, path), text)
    await utimes(join(project, path), at, at)
  }
  const repo = async name => {
    await file(`work/${name}/.gitignore`, 'node_modules/\ntarget/\n.venv/\n')
    await file(`work/${name}/package.json`, '{}')
    await file(`work/${name}/node_modules/dep/index.js`, 'x', recent)
    execFileSync('git', ['init', '-q', join(project, 'work', name)])
    for (const path of await import('node:fs/promises').then(fs => fs.readdir(join(project, 'work', name, '.git'), { recursive: true, withFileTypes: true })))
      if (path.isFile()) await utimes(join(path.parentPath, path.name), old, old)
  }
  await repo('idle')
  await file('work/idle/Cargo.toml')
  await file('work/idle/target/debug/bin')
  await file('work/idle/.venv/lib.py') // no Python manifest beside it
  await repo('active')
  await file('work/active/src.js', 'x', recent)
  await repo('running')
  await repo('tracked')
  execFileSync('git', ['-C', join(project, 'work/tracked'), 'add', '-f', 'node_modules/dep/index.js'])
  await utimes(join(project, 'work/tracked/.git/index'), old, old)
  await file('work/plain/package.json')
  await file('work/plain/node_modules/dep.js')
  await file('.cache/npm/entry')
  await file('.cache/pip/entry', 'x', recent)
  await file('.cache/other/entry')
  // The whole Bot project, here itself a repository: the folder with the manifest is what must be idle.
  await file('.gitignore', 'node_modules/\n')
  for (const top of ['tool', 'integrations/live', 'environment/env', 'work/.clones/c1', 'copy']) {
    await file(`${top}/package.json`, '{}')
    await file(`${top}/node_modules/dep.js`)
  }
  await file('copy/.bellteam-clone')
  execFileSync('git', ['init', '-q', project])
  const server = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: join(project, 'work/running') })
  t.after(() => server.kill())
  await new Promise(done => server.once('spawn', done))

  const nas = { state: async () => ({ ready: true }), put: () => assert.fail('nothing is copied') }
  const retention = createRetention({ root, destinations: { nas }, now: () => Date.parse('2027-03-01T00:00:00Z'),
    owners: [createProjectsRetention({ bots: () => [{ id: 'bot-1', project }], seat })] })
  await savePolicy(root, { version: 1, mode: 'move', destination: 'nas', days: {} })
  const result = await retention.run()
  assert.deepEqual(result.failed, [])
  assert.equal(result.removed, 5)
  const left = {}
  for (const path of ['work/idle/node_modules', 'work/idle/target', 'work/idle/.venv', 'work/active/node_modules', 'work/running/node_modules',
    'work/tracked/node_modules', 'work/plain/node_modules', 'tool/node_modules', 'integrations/live/node_modules', 'environment/env/node_modules', 'work/.clones/c1/node_modules', 'copy/node_modules', '.cache/npm', '.cache/pip', '.cache/other']) left[path] = await here(join(project, path))
  assert.deepEqual(Object.entries(left).filter(([, stays]) => !stays).map(([path]) => path), ['work/idle/node_modules', 'work/idle/target', 'work/plain/node_modules', 'tool/node_modules', '.cache/npm'])
  assert.equal(await here(join(project, 'work/idle/package.json')), true)
})
