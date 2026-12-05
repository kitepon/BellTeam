import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLatticeReminders } from '../src/lattice/reminders.mjs'

test('the first file (an array of enabled chart IDs) reads as default ON with those charts ON; the next save writes the new shape', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lattice-reminders-')), path = join(root, 'r.json')
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeFile(path, '["alpha"]')
  const store = createLatticeReminders(path)
  assert.deepEqual(await store.enabledOf(['alpha', 'beta']), ['alpha', 'beta'], 'a chart absent from the old list follows the new default ON')
  await store.set('beta', false)
  const saved = JSON.parse(await readFile(path, 'utf8'))
  assert.deepEqual([saved.default, saved.charts], [true, { alpha: true, beta: false }])
  await store.setDefault(false)
  assert.deepEqual(await store.enabledOf(['alpha', 'beta', 'gamma']), ['alpha'], 'explicit values win over the default')
})

test('a malformed file is refused, not read as empty', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lattice-reminders-')), path = join(root, 'r.json')
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const text of ['{"default":true}', '["Bad Id"]', '{"schema":"bellteam.lattice-reminders-store.v2","default":true,"charts":{"a":1}}']) {
    await writeFile(path, text)
    await assert.rejects(createLatticeReminders(path).read(), { message: 'LATTICE_REMINDERS_INVALID' })
  }
})
