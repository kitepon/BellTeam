import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createTerminalsCore } from '../src/terminals/core.mjs'
import { createWorkspaceBackend } from '../src/workspace/fs-backend.mjs'

// Stands where ssh would: the same command, args and stdin, run on this host.
const runHere = ({ command, args, stdin }) => new Promise(done => {
  const child = execFile(command, args, (error, stdout, stderr) => done({ exitCode: error?.code ?? 0, stdout, stderr }))
  child.stdin.end(stdin)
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
})

test('remote member: a terminals refusal keeps its code and gets an HTTP status', async () => {
  const connection = { runOnTerminalStdin: async () => { throw Object.assign(new Error('TERMINAL_OS_UNSUPPORTED'), { code: 'TERMINAL_OS_UNSUPPORTED' }) } }
  const backend = createWorkspaceBackend({ terminals: () => ({ connection }) })
  await assert.rejects(backend.execute({ id: 'bot-w', terminalId: 'win', projectRoot: 'C:\\x' }, 'tree', { path: 'C:\\x' }), { code: 'TERMINAL_OS_UNSUPPORTED', status: 501 })
})
