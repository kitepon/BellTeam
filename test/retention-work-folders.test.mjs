import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { promisify } from 'node:util'
import { savePolicy } from '../src/retention/policy.mjs'
import { createRetention } from '../src/retention/run.mjs'
import { createWorkFolders } from '../src/retention/work-folders.mjs'
import { folderPath, handle } from '../src/retention/work-folders-seat.mjs'

const hasZstd = await promisify(execFile)('zstd', ['--version']).then(() => true, () => false)
const here = path => access(path).then(() => true, () => false)

// The seat boundary without sudo: the same requests and the same tar, as this user. Without a zstd binary, tar runs uncompressed.
const seat = {
  call: async (_project, request) => JSON.parse(JSON.stringify(await handle(JSON.parse(JSON.stringify(request))))),
  spawn: (_project, command, args) => spawn(command, hasZstd ? args : args.filter(arg => arg !== '--zstd')),
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'work-folders-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const project = join(root, 'bots/bot-1'), work = join(project, 'work'), files = new Map(), old = new Date('2027-01-01T00:00:00Z')
  const folder = async (name, content = {}) => {
    const path = join(work, name)
    await mkdir(path, { recursive: true })
    for (const [file, text] of Object.entries(content)) { await writeFile(join(path, file), text); await utimes(join(path, file), old, old) }
    await utimes(path, old, old)
    return path
  }
  const nas = {
    state: async () => ({ ready: true }),
    put: async (path, stream) => { const chunks = []; for await (const chunk of stream) chunks.push(chunk); files.set(path, Buffer.concat(chunks)) },
    read: async path => Readable.from([files.get(path)]),
    rename: async (from, to) => { files.set(to, files.get(from)); files.delete(from) },
  }
  const commands = {}
  const workFolders = createWorkFolders({ root, bots: () => [{ id: 'bot-1', project }], commands: async () => commands, seat })
  const retention = createRetention({ root, owners: [workFolders.owner], destinations: { nas }, now: () => Date.parse('2027-03-01T00:00:00Z') })
  await savePolicy(root, { version: 1, mode: 'move', destination: 'nas', days: {} })
  return { root, project, work, folder, files, nas, commands, workFolders, retention }
}

test('an idle work folder is moved with a note and restore brings it back without overwriting', async t => {
  const { work, folder, files, workFolders, retention, nas } = await fixture(t)
  const path = await folder('idle', { 'a.txt': 'alpha' })
  await symlink('a.txt', join(path, 'link'))
  const { lutimes } = await import('node:fs/promises')
  await lutimes(join(path, 'link'), new Date('2027-01-01'), new Date('2027-01-01'))
  await utimes(path, new Date('2027-01-01'), new Date('2027-01-01'))
  const result = await retention.run()
  assert.deepEqual([result.moved, result.failed], [1, []])
  assert.equal(await here(path), false)
  assert.equal(files.size, 1)
  assert.match(await readFile(join(work, 'idle.moved.md'), 'utf8'), /restore_work_folder/u)
  assert.deepEqual(await workFolders.restore('bot-1', 'idle', { nas }), { restored: path })
  assert.equal(await readFile(join(path, 'link'), 'utf8'), 'alpha')
  assert.equal(await here(join(work, 'idle.moved.md')), false)
  await assert.rejects(workFolders.restore('bot-1', 'idle', { nas }), { code: 'RETENTION_RESTORE_EXISTS' })
  await assert.rejects(workFolders.restore('bot-1', '../x', { nas }), { code: 'RETENTION_NAME_INVALID' })
})

test('folders in use are kept: recent, named by a command or env.sh, a running process, git ties', async t => {
  const { project, folder, commands, retention } = await fixture(t)
  const fresh = await folder('fresh')
  await writeFile(join(fresh, 'new'), '')
  const recent = new Date('2027-02-28T00:00:00Z') // the test clock is ahead of the real one
  await utimes(join(fresh, 'new'), recent, recent)
  const scheduled = await folder('scheduled', { a: '1' }), inEnv = await folder('in-env', { a: '1' })
  commands['bot-1'] = ['node work/scheduled/check.mjs']
  await mkdir(join(project, 'environment'), { recursive: true })
  await writeFile(join(project, 'environment/env.sh'), `export TOOL=${inEnv}/bin\n`)
  const busy = await folder('busy', { a: '1' })
  const child = spawn('sleep', ['30'], { cwd: busy })
  t.after(() => child.kill())
  const linked = await folder('linked', { '.git': 'gitdir: /elsewhere/.git/worktrees/x\n' })
  const lender = await folder('lender', { a: '1' })
  await mkdir(join(project, 'work/borrower/objects/info'), { recursive: true })
  await writeFile(join(project, 'work/borrower/objects/info/alternates'), `${lender}/objects\n`)
  await utimes(join(project, 'work/borrower'), recent, recent)
  const result = await retention.run()
  assert.deepEqual([result.moved, result.failed], [0, []])
  for (const path of [fresh, scheduled, inEnv, busy, linked, lender]) assert.equal(await here(path), true, path)
})

test('a folder that changed after it was copied is put back, and a wrong copy is not restored', async t => {
  const { work, folder, files, nas, workFolders, retention } = await fixture(t)
  const path = await folder('edited', { a: '1' })
  const rename = nas.rename
  nas.rename = async (from, to) => { await writeFile(join(path, 'late'), 'x'); return rename(from, to) }
  assert.equal((await retention.run()).moved, 0)
  assert.equal(await here(join(path, 'late')), true)
  assert.equal(await here(join(work, 'edited.moved.md')), false)
  nas.rename = rename
  await rm(join(path, 'late'))
  await folder('edited', { a: '1' })
  await rm(join(retentionRoot(work), 'state/retention/status.json'), { force: true })
  assert.equal((await retention.run()).moved, 1)
  for (const [key, value] of files) files.set(key, Buffer.concat([value, Buffer.alloc(512)]))
  await assert.rejects(workFolders.restore('bot-1', 'edited', { nas }), { code: 'RETENTION_COPY_MISMATCH' })
  assert.equal(await here(path), false)
})
const retentionRoot = work => join(work, '../../..')

test('each finished clone folder is its own item; the container and a folder whose workspace remains are kept', async t => {
  const { work, folder, workFolders, retention, nas } = await fixture(t)
  const done = await folder('clone-out/aaaaaaaaaaaa', { 'a.txt': 'alpha' }), working = await folder('clone-out/bbbbbbbbbbbb', { b: '1' })
  await mkdir(join(work, '.clones/bbbbbbbbbbbb'), { recursive: true })
  const old = new Date('2027-01-01')
  await utimes(join(work, 'clone-out'), old, old)
  const result = await retention.run()
  assert.deepEqual([result.moved, result.failed], [1, []])
  assert.deepEqual([await here(done), await here(working)], [false, true])
  assert.match(await readFile(join(work, 'clone-out/aaaaaaaaaaaa.moved.md'), 'utf8'), /clone-out#aaaaaaaaaaaa/u)
  assert.deepEqual(await workFolders.restore('bot-1', 'clone-out#aaaaaaaaaaaa', { nas }), { restored: done })
  assert.equal(await readFile(join(done, 'a.txt'), 'utf8'), 'alpha')
  assert.throws(() => folderPath('clone-out#..'), /RETENTION_NAME_INVALID/u)
})
