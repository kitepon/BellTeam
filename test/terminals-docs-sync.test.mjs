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
  assert.deepEqual(onTerminal('write', file, 'first'), { ok: { bytes: 5 } })
  const big = 'x'.repeat(3 * 1024 * 1024)
  assert.deepEqual(onTerminal('write', file, big), { ok: { bytes: big.length } }, 'replaces whole, a few MiB')
  assert.equal(await readFile(file, 'utf8'), big)
  assert.deepEqual((await readdir(dir)).filter(name => name.startsWith('.bellteam-tmp-')), [], 'no temp file is left')
  assert.deepEqual(onTerminal('write', file, 'y'.repeat(LIMITS.file + 1)), { error: 'DOCS_TOO_LARGE' })
  assert.equal(await readFile(file, 'utf8'), big, 'a refused write changes nothing')
  await symlink('/etc/passwd', join(dir, 'link.md'))
  await mkdir(join(dir, 'folder'))
  for (const name of ['link.md', 'folder']) assert.deepEqual(onTerminal('write', join(dir, name), 'z'), { error: 'DOCS_NOT_FILE' })
  assert.equal((await writeFileLocal(fs, path, crypto, join(dir, 'local.md'), Buffer.from('ok'))).bytes, 2)
})

test('remove: the terminal script deletes only a regular file holding the mark', async t => {
  const dir = await temp(t), file = join(dir, 'AGENTS.md'), mark = 'Bot ID は `bot-1` である。'
  assert.deepEqual(onTerminal('remove', file, mark), { ok: { removed: false } }, 'absent')
  await writeFile(file, 'my own rules, Bot ID は `bot-2` である。')
  assert.deepEqual(onTerminal('remove', file, mark), { ok: { removed: false } }, 'a file without the mark is the user’s')
  assert.deepEqual(onTerminal('remove', file, ''), { ok: { removed: false } })
  await writeFile(file, mark + 'x'.repeat(LIMITS.file))
  assert.deepEqual(onTerminal('remove', file, mark), { ok: { removed: false } }, 'over the size limit')
  await writeFile(join(dir, 'target.md'), mark)
  await symlink(join(dir, 'target.md'), join(dir, 'link.md'))
  await mkdir(join(dir, 'folder'))
  for (const name of ['link.md', 'folder']) assert.deepEqual(onTerminal('remove', join(dir, name), mark), { ok: { removed: false } })
  await writeFile(file, `# rules\n${mark}\nadded later\n`)
  assert.deepEqual(onTerminal('remove', file, mark), { ok: { removed: true } })
  assert.deepEqual((await readdir(dir)).sort(), ['folder', 'link.md', 'target.md'])
  const { args } = remoteCommand('remove', '/x')
  assert.ok(args[1].length < 7000 && !/["%^&|<>!]/.test(args[1]), 'one cmd-safe argument under the cmd line limit')
})

test('hooks: merges only the hooks key, keeps other keys, never overwrites a non-object file, stays cmd-safe', async t => {
  const dir = await temp(t), file = join(dir, '.claude/settings.json')
  const hooks = { PreToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command', command: 'node x.mjs' }] }] }
  assert.equal(onTerminal('hooks', file, JSON.stringify(hooks)).ok.bytes > 0, true, 'a missing file and folder are created')
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { hooks })
  await writeFile(file, JSON.stringify({ model: 'x', hooks: { Old: [] }, permissions: { allow: ['a'] } }))
  onTerminal('hooks', file, JSON.stringify(hooks))
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { model: 'x', hooks, permissions: { allow: ['a'] } }, 'other keys stay, hooks replaced whole')
  assert.deepEqual(onTerminal('hooks', file, '[1]'), { error: 'DOCS_BUNDLE_INVALID' })
  assert.deepEqual(onTerminal('hooks', file, 'nope'), { error: 'DOCS_BUNDLE_INVALID' })
  for (const bad of ['not json', '[1]']) {
    await writeFile(file, bad)
    assert.deepEqual(onTerminal('hooks', file, '{}'), { error: 'DOCS_SETTINGS_INVALID' })
    assert.equal(await readFile(file, 'utf8'), bad, 'an unreadable settings file is left as it is')
  }
  assert.deepEqual((await readdir(join(dir, '.claude'))).filter(name => name.startsWith('.bellteam-tmp-')), [])
  assert.ok(remoteCommand('hooks', '/x').args[1].length < 7000 && !/["%^&|<>!]/.test(remoteCommand('hooks', '/x').args[1]), 'one cmd-safe argument under the cmd line limit')
})

test('code-mode: the manifest file follows its text, is owner-only and never goes through a linked folder', async t => {
  const bot = await temp(t), text = JSON.stringify({ version: 1, mcpServers: {} })
  const { ok } = onTerminal('code-mode', bot, text)
  assert.equal(ok.path, join(bot, '.bellteam', 'codemode', `${crypto.createHash('sha256').update(text).digest('hex').slice(0, 16)}.json`))
  assert.equal(await readFile(ok.path, 'utf8'), text)
  if (process.platform !== 'win32') assert.deepEqual([fs.statSync(ok.path).mode & 0o777, fs.statSync(join(bot, '.bellteam', 'codemode')).mode & 0o777], [0o600, 0o700])
  assert.deepEqual(onTerminal('code-mode', bot, text), { ok }, 'idempotent')
  assert.notEqual(onTerminal('code-mode', bot, '{}').ok.path, ok.path, 'another text is another file')
  const linked = await temp(t), outside = await temp(t)
  await symlink(outside, join(linked, '.bellteam'))
  assert.deepEqual(onTerminal('code-mode', linked, text), { error: 'DOCS_NOT_DIRECTORY' })
  assert.deepEqual(await readdir(outside), [])
  const { args } = remoteCommand('code-mode', '/x')
  assert.ok(args[1].length < 7000 && !/["%^&|<>!]/.test(args[1]), 'one cmd-safe argument under the cmd line limit')
})

test('codex-home: mirrors ~/.codex without AGENTS.md/AGENTS.override.md, shares sessions/, and stays under Windows cmd limit', async t => {
  const root = await temp(t), fakeHome = join(root, 'home'), hostCodex = join(fakeHome, '.codex'), target = join(root, 'workspace', 'codex-home')
  await mkdir(join(hostCodex, 'sessions'), { recursive: true })
  await writeFile(join(hostCodex, 'AGENTS.md'), '# host dotagents')
  await writeFile(join(hostCodex, 'AGENTS.override.md'), '# host override')
  await writeFile(join(hostCodex, 'auth.json'), '{"token":"v1"}')
  await writeFile(join(hostCodex, 'config.toml'), 'model = "gpt-5.6-sol"\n')
  await writeFile(join(hostCodex, 'obsolete.txt'), 'old')
  await mkdir(target, { recursive: true })
  await writeFile(join(target, 'AGENTS.md'), 'stale-in-target')

  const runCodexHome = dir => {
    const { command, args } = remoteCommand('codex-home', dir)
    const result = spawnSync(command, args, { env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome }, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout.trim())
  }

  const first = runCodexHome(target)
  assert.equal(first.ok.codexHome, target)
  const names = (await readdir(target)).sort()
  assert.deepEqual(names, ['auth.json', 'config.toml', 'obsolete.txt', 'sessions'])
  assert.equal(await readFile(join(hostCodex, 'AGENTS.md'), 'utf8'), '# host dotagents', 'host ~/.codex untouched')
  await writeFile(join(target, 'sessions', 'rollout.jsonl'), '{"ok":true}\n')
  assert.equal(await readFile(join(hostCodex, 'sessions', 'rollout.jsonl'), 'utf8'), '{"ok":true}\n', 'sessions/ writes through to ~/.codex/sessions')

  await fs.promises.rm(join(target, 'auth.json'))
  await writeFile(join(target, 'auth.json'), '{"token":"refreshed"}')
  const future = new Date(Date.now() + 60_000)
  await fs.promises.utimes(join(target, 'auth.json'), future, future)
  await fs.promises.rm(join(hostCodex, 'obsolete.txt'))
  runCodexHome(target)
  assert.equal(await readFile(join(target, 'auth.json'), 'utf8'), '{"token":"refreshed"}', 'newer refreshed auth.json kept')
  assert.deepEqual((await readdir(target)).sort(), ['auth.json', 'config.toml', 'sessions'], 'dangling symlink pruned')

  assert.deepEqual(runCodexHome(hostCodex), { error: 'DOCS_IO_FAILED' })
  const { args } = remoteCommand('codex-home', '/x')
  assert.ok(args[1].length < 7000 && !/["%^&|<>!]/.test(args[1]), 'codex-home script stays well under Windows cmd limit')
})

test('codex-home on Windows: auth.json is a file symlink to the host file or the preparation fails; never a hardlink or a copy; other files may be hardlinked or copied', async t => {
  const { prepareCodexHomeLocal } = await import('../src/terminals/docs-sync.mjs')
  const root = await temp(t), home = join(root, 'home'), host = join(home, '.codex'), target = join(root, 'workspace', 'codex-home')
  await mkdir(host, { recursive: true })
  await writeFile(join(host, 'auth.json'), '{"token":"secret"}'); await writeFile(join(host, 'config.toml'), 'model = "x"\n'); await writeFile(join(host, 'AGENTS.md'), 'host')
  const win = { homedir: () => home, platform: () => 'win32' }
  const denied = () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }) }
  // No symlink privilege (no Developer Mode): nothing is linked, hardlinked or copied for auth.json.
  const noSymlinks = { ...fs, symlinkSync: denied }
  await assert.rejects(prepareCodexHomeLocal(noSymlinks, path, win, target), { code: 'DOCS_AUTH_NOT_LINKED' })
  assert.equal(fs.existsSync(join(target, 'auth.json')), false, 'no hardlink or copy of the login secret')
  // With the privilege: a file symlink to the host file (Codex follows it and its rename replaces the host file, so one login).
  const first = await prepareCodexHomeLocal(fs, path, win, target)
  assert.equal(fs.lstatSync(join(target, 'auth.json')).isSymbolicLink(), true)
  assert.equal(fs.realpathSync(join(target, 'auth.json')), fs.realpathSync(join(host, 'auth.json')))
  assert.equal(first.copied, 0)
  assert.equal((await prepareCodexHomeLocal(fs, path, win, target)).linked, first.linked, 'a second run changes nothing')
  // A hardlink left by an earlier build is only another name of the host file: replaced by the symlink.
  await fs.promises.rm(join(target, 'auth.json')); fs.linkSync(join(host, 'auth.json'), join(target, 'auth.json'))
  await prepareCodexHomeLocal(fs, path, win, target)
  assert.equal(fs.lstatSync(join(target, 'auth.json')).isSymbolicLink(), true)
  // An unknown regular file (possibly a refreshed login) is never removed: the preparation fails instead.
  await fs.promises.rm(join(target, 'auth.json')); await writeFile(join(target, 'auth.json'), '{"token":"other"}')
  await assert.rejects(prepareCodexHomeLocal(fs, path, win, target), { code: 'DOCS_AUTH_NOT_LINKED' })
  assert.equal(await readFile(join(target, 'auth.json'), 'utf8'), '{"token":"other"}')
  // Other files keep the hardlink then copy order.
  const noHardlinks = { ...fs, linkSync: denied }
  await fs.promises.rm(target, { recursive: true, force: true })
  assert.equal((await prepareCodexHomeLocal(noHardlinks, path, win, target)).copied, 1, 'config.toml copied when a hardlink is refused')
})
