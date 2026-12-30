import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createTerminalsCore } from '../src/terminals/core.mjs'
import { createWorkspaceBackend } from '../src/workspace/fs-backend.mjs'
import { WORKSPACE_PANEL_JS } from '../src/workspace/panel-client.mjs'
import { baseName, parentPath, parseWorkspacePathInput } from '../src/workspace/path-input.mjs'

// Stands where ssh would: the same program, wrapped as the terminals port wraps it, on this host's `node -`.
const runHere = ({ cwd, program }) => new Promise(done => {
  const child = execFile(process.execPath, ['-'], (error, stdout, stderr) => done({ exitCode: error?.code ?? 0, stdout, stderr }))
  child.stdin.end(`(function () { process.chdir(${JSON.stringify(cwd)});\n${program}\n})()\n`)
})

test('remote member: list, read and save go through a port the real terminals connection provides', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ws-remote-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const real = createTerminalsCore({ stateRoot: join(root, 'state') })
  t.after(() => real.close())

  // only the names the real connection has, so calling one it lacks fails here
  const calls = []
  const connection = Object.fromEntries(Object.keys(real.connection).map(name => [name, request => { calls.push(request); return runHere(request) }]))
  const backend = createWorkspaceBackend({ terminals: () => ({ connection }) })
  const bot = { id: 'bot-a', terminalId: 'mac', projectRoot: root }

  const file = join(root, 'メモ.sh')
  await writeFile(file, 'こんにちは\n')
  await chmod(file, 0o755)
  assert.ok((await backend.execute(bot, 'tree', { path: root })).items.some(item => item.name === 'メモ.sh'))
  const read = await backend.execute(bot, 'read', { path: file })
  assert.equal(read.content, 'こんにちは\n')
  await backend.execute(bot, 'write', { path: file, content: '書き換え\n', expectedEtag: read.etag })
  assert.equal(await readFile(file, 'utf8'), '書き換え\n')
  assert.equal((await stat(file)).mode & 0o777, 0o755)
  assert.deepEqual([calls[0].botId, calls[0].terminalId, calls[0].cwd], ['bot-a', 'mac', root])
  await assert.rejects(backend.execute(bot, 'write', { path: file, content: 'x', expectedEtag: read.etag }), { code: 'FILE_MODIFIED', status: 409 })
  await assert.rejects(backend.execute(bot, 'diff', { path: root }), { code: 'REMOTE_OP_UNSUPPORTED', status: 501 })
})

test('remote member: a terminals refusal keeps its code and gets an HTTP status', async () => {
  const connection = { runNodeOnTerminal: async () => { throw Object.assign(new Error('TERMINAL_TIMEOUT'), { code: 'TERMINAL_TIMEOUT' }) } }
  const backend = createWorkspaceBackend({ terminals: () => ({ connection }) })
  await assert.rejects(backend.execute({ id: 'bot-w', terminalId: 'win', projectRoot: 'C:\\x' }, 'tree', { path: 'C:\\x' }), { code: 'TERMINAL_TIMEOUT', status: 504 })
})

test('Windows paths: kept absolute, contained under a Windows root, and walked by the panel', () => {
  const sep = String.fromCharCode(92)
  const root = ['C:', 'Users', 'k b', 'BellTeam', 'bots', 'bot-a'].join(sep)
  assert.equal(parseWorkspacePathInput(root + sep + 'docs', root).path, root + sep + 'docs')
  assert.equal(parseWorkspacePathInput('docs/a.md#L3', root).path, [root, 'docs', 'a.md'].join(sep))
  assert.equal(parseWorkspacePathInput('file:///C:/x/a.md').path, ['C:', 'x', 'a.md'].join(sep))
  assert.throws(() => parseWorkspacePathInput('../x', root), { code: 'WORKSPACE_PATH_ESCAPES_ROOT' })
  assert.equal(parentPath(root + sep + 'docs'), root)
  assert.equal(parentPath('C:' + sep + 'Users'), 'C:' + sep)
  assert.equal(parentPath('C:' + sep), 'C:' + sep)
  assert.equal(parentPath('/srv/a/'), '/srv')
  assert.equal(baseName(root), 'bot-a')
  assert.equal(baseName('/srv/a' + sep + 'b'), 'a' + sep + 'b')
  assert.match(WORKSPACE_PANEL_JS, /function parentPath[\s\S]*function baseName/)
})
