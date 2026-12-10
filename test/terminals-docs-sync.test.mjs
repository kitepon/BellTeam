import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { exportLocal, importLocal, writeFileLocal, remoteCommand, LIMITS } from '../src/terminals/docs-sync.mjs'

const temp = async t => { const dir = await mkdtemp(join(tmpdir(), 'docs-sync-')); t.after(() => rm(dir, { recursive: true, force: true })); return dir }
// The write mode takes "<byte count>\n<bytes>" on stdin.
const framed = text => { const data = Buffer.from(text); return Buffer.concat([Buffer.from(`${data.length}\n`), data]) }
// What the terminal runs: the very command line Terminals sends (node -e <script> <mode> <dir>), here on this machine.
const onTerminal = (mode, dir, input = '') => {
  const { command, args } = remoteCommand(mode, dir)
  const ran = spawnSync(command, [...args], { input, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  assert.equal(ran.status, 0, ran.stderr)
  return JSON.parse(ran.stdout.trim())
}

test('export then import adds only what is missing; differing files are reported and kept; nothing is deleted', async t => {
  const a = await temp(t), b = await temp(t)
  await mkdir(join(a, 'sub/deep'), { recursive: true })
  await writeFile(join(a, 'one.md'), 'one'); await writeFile(join(a, 'sub/deep/two.md'), 'two'); await writeFile(join(a, 'same.md'), 'same'); await writeFile(join(a, 'clash.md'), 'from source')
  await symlink('/etc/passwd', join(a, 'link.md'))
  await writeFile(join(b, 'same.md'), 'same'); await writeFile(join(b, 'clash.md'), 'destination wins'); await writeFile(join(b, 'only-here.md'), 'kept')

  const exported = await exportLocal(fs, path, crypto, a)
  assert.deepEqual([exported.exists, exported.files.map(f => f.path).sort(), exported.skipped], [true, ['clash.md', 'one.md', 'same.md', 'sub/deep/two.md'], 1], 'the symlink is skipped')
  const done = await importLocal(fs, path, crypto, b, { files: exported.files })
  assert.deepEqual([done.written.sort(), done.same, done.conflicts.map(c => [c.path, c.reason])], [['one.md', 'sub/deep/two.md'], ['same.md'], [['clash.md', 'DIFFERS']]])
  assert.equal(await readFile(join(b, 'clash.md'), 'utf8'), 'destination wins')
  assert.equal(await readFile(join(b, 'only-here.md'), 'utf8'), 'kept')
  assert.equal(await readFile(join(b, 'sub/deep/two.md'), 'utf8'), 'two')
  assert.deepEqual((await readdir(b)).filter(name => name.startsWith('.bellteam-tmp-')), [], 'no temp file is left')
  assert.equal(await readFile(join(a, 'clash.md'), 'utf8'), 'from source', 'the source is untouched')
  assert.deepEqual((await importLocal(fs, path, crypto, b, { files: exported.files })).written, [], 'idempotent')
})

test('a bad bundle changes nothing: traversal, hash mismatch, absolute and Windows-style names, size and count limits', async t => {
  const dir = await temp(t)
  const ok = { path: 'a.md', sha256: crypto.createHash('sha256').update('x').digest('hex'), b64: Buffer.from('x').toString('base64') }
  const bad = [
    { ...ok, path: '../escape.md' }, { ...ok, path: '/abs.md' }, { ...ok, path: 'a\\b.md' }, { ...ok, path: 'C:x.md' }, { ...ok, path: 'a//b.md' },
    { ...ok, sha256: 'f'.repeat(64) }, { ...ok, sha256: 'nothex' }
  ]
  for (const file of bad) await assert.rejects(importLocal(fs, path, crypto, dir, { files: [ok, file] }), { code: 'DOCS_BUNDLE_INVALID' })
  await assert.rejects(importLocal(fs, path, crypto, dir, { files: Array.from({ length: LIMITS.files + 1 }, () => ok) }), { code: 'DOCS_BUNDLE_INVALID' })
  const big = Buffer.alloc(LIMITS.file + 1)
  await assert.rejects(importLocal(fs, path, crypto, dir, { files: [ok, { path: 'big.bin', sha256: crypto.createHash('sha256').update(big).digest('hex'), b64: big.toString('base64') }] }), { code: 'DOCS_TOO_LARGE' })
  assert.deepEqual(await readdir(dir), [], 'not even the valid first file was written')
  const src = await temp(t)
  await writeFile(join(src, 'big.bin'), big)
  await assert.rejects(exportLocal(fs, path, crypto, src), { code: 'DOCS_TOO_LARGE' })
})

test('the terminal script is the same logic: export and import through node -e, errors as fixed codes, a missing source is empty', async t => {
  const a = await temp(t), b = await temp(t)
  await writeFile(join(a, 'doc.md'), 'hello')
  const out = onTerminal('export', a)
  assert.deepEqual([out.ok.exists, out.ok.files.map(f => f.path)], [true, ['doc.md']])
  const into = onTerminal('import', join(b, 'new/docs'), JSON.stringify({ files: out.ok.files }))
  assert.deepEqual(into.ok.written, ['doc.md'])
  assert.equal(await readFile(join(b, 'new/docs/doc.md'), 'utf8'), 'hello')
  assert.equal(onTerminal('export', join(b, 'nothing-here')).ok.exists, false)
  assert.deepEqual(onTerminal('import', b, JSON.stringify({ files: [{ path: '../x', sha256: 'a'.repeat(64), b64: '' }] })), { error: 'DOCS_BUNDLE_INVALID' })
  assert.deepEqual(onTerminal('import', b, 'not json'), { error: 'DOCS_IO_FAILED' })
  const { args } = remoteCommand('export', '/x')
  assert.ok(args[1].length < 7000 && !/["%^&|<>!]/.test(args[1]), 'one cmd-safe argument well under the cmd line limit')
})

test('writeInstructions: the terminal script replaces one file atomically, refuses a symlink or directory, and bounds the size', async t => {
  const dir = await temp(t), file = join(dir, 'AGENTS.md')
  assert.deepEqual(onTerminal('write', file, framed('first')), { ok: { bytes: 5 } })
  const big = 'x'.repeat(3 * 1024 * 1024)
  assert.deepEqual(onTerminal('write', file, framed(big)), { ok: { bytes: big.length } }, 'replaces whole, a few MiB')
  assert.equal(await readFile(file, 'utf8'), big)
  assert.deepEqual((await readdir(dir)).filter(name => name.startsWith('.bellteam-tmp-')), [], 'no temp file is left')
  assert.deepEqual(onTerminal('write', file, framed('y'.repeat(LIMITS.file + 1))), { error: 'DOCS_TOO_LARGE' })
  assert.equal(await readFile(file, 'utf8'), big, 'a refused write changes nothing')
  await symlink('/etc/passwd', join(dir, 'link.md'))
  await mkdir(join(dir, 'folder'))
  for (const name of ['link.md', 'folder']) assert.deepEqual(onTerminal('write', join(dir, name), framed('z')), { error: 'DOCS_NOT_FILE' })
  assert.equal((await writeFileLocal(fs, path, crypto, join(dir, 'local.md'), Buffer.from('ok'))).bytes, 2)
})

test('writeInstructions: the terminal script answers from the byte count and never waits for stdin to close', async t => {
  const dir = await temp(t), file = join(dir, 'AGENTS.md')
  const { command, args } = remoteCommand('write', file)
  const child = (await import('node:child_process')).spawn(command, args, { stdio: ['pipe', 'pipe', 'ignore'] })
  const answer = new Promise(resolve => { let out = ''; child.stdout.on('data', d => { out += d; if (out.includes('\n')) resolve(JSON.parse(out)) }) })
  const timer = setTimeout(() => child.kill(), 10000); t.after(() => { clearTimeout(timer); child.kill() })
  child.stdin.write(framed('x'.repeat(60 * 1024))) // stdin stays open
  assert.deepEqual(await answer, { ok: { bytes: 60 * 1024 } })
  assert.equal((await readFile(file)).length, 60 * 1024)
  assert.deepEqual(onTerminal('write', file, '5\nab'), { error: 'DOCS_BUNDLE_INVALID' }, 'a short body is refused and writes nothing')
  assert.equal((await readFile(file)).length, 60 * 1024)
})
