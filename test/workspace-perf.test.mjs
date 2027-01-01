// Stage-4 performance fixes: counts-only diff (F64), capped and abortable search (F67), dom_patch application (F70).
import assert from 'node:assert/strict'
import { execFile as execFileCb } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { runWorkspaceWorkerOp } from '../src/workspace/fs-worker.mjs'
import { WORKSPACE_PANEL_JS } from '../src/workspace/panel-client.mjs'
import { createRunner } from '../src/diagrams/runner.mjs'
import domPatchMachine from '../src/workspace/dom-patch.machine.json' with { type: 'json' }

const execFile = promisify(execFileCb)

async function repo(t) {
  const dir = await mkdtemp(join(tmpdir(), 'bellteam-ws-perf-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const git = (...args) => execFile('git', ['-c', 'user.name=t', '-c', 'user.email=t@x', ...args], { cwd: dir })
  await git('init', '-q')
  return { dir, git, put: (name, text) => writeFile(join(dir, name), text) }
}
const counts = diff => Object.fromEntries(diff.files.map(f => [f.relPath, [f.added, f.deleted]]))

test('diff list counts staged, unstaged, non-ASCII, renamed, binary and untracked files without patch text', async t => {
  const { dir, git, put } = await repo(t)
  await put('日本語 メモ.md', 'a\nb\n')
  await put('old.txt', 'x\n')
  await put('bin.dat', Buffer.from([0, 1, 2]))
  await git('add', '-A'); await git('commit', '-qm', 'i')
  await put('日本語 メモ.md', 'a\nB\nc\n'); await git('add', '日本語 メモ.md') // staged
  await git('mv', 'old.txt', 'new.txt')
  await put('bin.dat', Buffer.from([0, 9, 9]))
  await put('fresh.txt', '1\n2\n3\n')
  const list = await runWorkspaceWorkerOp('diff', { path: dir })
  assert.deepEqual(counts(list), { '日本語 メモ.md': [2, 1], 'new.txt': [1, 0], 'bin.dat': [null, null], 'fresh.txt': [3, 0] })
  assert.ok(list.files.every(f => !('hunks' in f) && !('patch' in f)))
  const one = await runWorkspaceWorkerOp('diff', { path: dir, file: '日本語 メモ.md' })
  assert.deepEqual(counts(one), { '日本語 メモ.md': [2, 1] })
  assert.equal(one.files[0].hunks.length, 1)
})

test('diff list works before the first commit', async t => {
  const { dir, git, put } = await repo(t)
  await put('a.txt', '1\n')
  await git('add', 'a.txt')
  await put('a.txt', '1\n2\n')
  assert.deepEqual(counts(await runWorkspaceWorkerOp('diff', { path: dir })), { 'a.txt': [2, 0] })
})

test('search stops at 150 hits instead of failing on a huge output, and an abort rejects it', async t => {
  const { dir, put } = await repo(t)
  const big = ('e'.repeat(400) + '\n').repeat(4000)
  for (let i = 0; i < 40; i++) await put('f' + i + '.txt', big)
  assert.equal((await runWorkspaceWorkerOp('search', { root: dir, query: 'e' })).matches.length, 150)
  await assert.rejects(runWorkspaceWorkerOp('search', { root: dir, query: 'e' }, { signal: AbortSignal.abort() }))
  const all = await runWorkspaceWorkerOp('files', { root: dir, all: true })
  assert.equal(all.files.length, 40)
  assert.equal(typeof all.files[0], 'string')
  assert.equal(all.truncated, false)
})

test('quick open past the 20,000-name cap: the list says it is truncated and the query finds the last file, with and without git', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bellteam-ws-many-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const names = Array.from({ length: 25_000 }, (_, i) => 'f' + String(i).padStart(5, '0') + '.txt')
  for (let i = 0; i < names.length; i += 500) await Promise.all(names.slice(i, i + 500).map(name => writeFile(join(dir, name), '')))
  await writeFile(join(dir, 'zzz-last-needle.txt'), '')
  for (const git of [false, true]) {
    if (git) await execFile('git', ['init', '-q'], { cwd: dir })
    const list = await runWorkspaceWorkerOp('files', { root: dir, all: true })
    assert.equal(list.files.length, 20_000)
    assert.equal(list.truncated, true)
    if (git) assert.ok(!list.files.includes('zzz-last-needle.txt'))
    const found = await runWorkspaceWorkerOp('files', { root: dir, query: 'lastneedle' })
    assert.deepEqual(found.files, [{ relPath: 'zzz-last-needle.txt', path: join(dir, 'zzz-last-needle.txt') }])
    for (const payload of [{ root: dir, all: true }, { root: dir, query: 'x' }]) {
      await assert.rejects(runWorkspaceWorkerOp('files', payload, { signal: AbortSignal.abort() }), { name: 'AbortError' })
    }
  }
})

test('dom_patch: asks once after the first snapshot, applies a fitting patch, asks for a full snapshot once on a bad one', () => {
  const src = /function createMirror[\s\S]*?function patchedHtml[\s\S]*?\n\}\n/.exec(WORKSPACE_PANEL_JS)[0]
  const sent = [], applied = []
  const [receive, createMirror] = new Function('sendBrowserWs', 'applyDomSnapshot', 'createRunner', 'domPatchMachine', src + '; return [receiveDom, createMirror]')(m => sent.push(m), m => applied.push(m.html), createRunner, domPatchMachine)
  const mirror = createMirror()
  receive(mirror, { type: 'dom_snapshot', seq: 1, html: '<p>12:00</p>' })
  receive(mirror, { type: 'dom_patch', seq: 2, baseSeq: 1, prefix: 6, suffix: 5, insert: '1' })
  assert.deepEqual(applied, ['<p>12:00</p>', '<p>12:10</p>'])
  receive(mirror, { type: 'dom_patch', seq: 3, baseSeq: 2, prefix: 10, suffix: 10, insert: '' }) // overlaps the base
  receive(mirror, { type: 'dom_patch', seq: 4, baseSeq: 3, prefix: 0, suffix: 0, insert: 'x' })
  assert.equal(applied.length, 2)
  assert.deepEqual(sent, [{ type: 'domPatch', baseSeq: 1 }, { type: 'domPatch', baseSeq: null }])
})
