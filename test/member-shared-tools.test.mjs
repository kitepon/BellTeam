import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { callMemberTool } from '../src/members/profiles-mcp.mjs'

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'shared-'))
  const put = async (path, text, mode) => { await writeFile(join(root, path), text); await chmod(join(root, path), mode) }
  for (const [dir, mode] of [['', 0o755], ['open', 0o755], ['closed', 0o711], ['private', 0o700], ['open/secrets', 0o755]]) { await mkdir(join(root, dir), { recursive: true }); await chmod(join(root, dir), mode) }
  await put('open/README.md', 'a\nb\n', 0o644); await put('open/private.txt', 'x', 0o600); await put('open/config.env', 'x', 0o644)
  await put('open/secrets/t', 'x', 0o644); await put('closed/known.txt', 'k', 0o644); await put('private/p.txt', 'p', 0o644)
  await symlink('README.md', join(root, 'open/link'))
  const run = (name, args = {}) => callMemberTool({ name, args, from: 'a', registry: new Map(), sharedToolsRoot: root })
  return { root, run }
}

test('list_shared_tools / read_shared_tool: world-readable, no secrets, no symlinks', async () => {
  const f = await fixture()
  try {
    assert.deepEqual((await f.run('list_shared_tools')).entries.map(e => e.name), ['open'])
    assert.deepEqual((await f.run('list_shared_tools', { path: 'shared/tools/open' })).entries.map(e => e.name), ['README.md'])
    const read = await f.run('read_shared_tool', { path: 'open/README.md', start_line: 2 })
    assert.deepEqual([read.content, read.totalLines, read.size, read.sha256.length], ['b\n', 2, 4, 64])
    assert.equal((await f.run('read_shared_tool', { path: 'closed/known.txt' })).content, 'k')
    for (const [path, code] of [['open/private.txt', 'SHARED_PERMISSION_DENIED'], ['open/config.env', 'SHARED_SECRET_REFUSED'], ['open/secrets/t', 'SHARED_SECRET_REFUSED'], ['open/link', 'SHARED_PATH_INVALID'], ['../x', 'SHARED_PATH_INVALID'], ['open/none', 'SHARED_NOT_FOUND']])
      await assert.rejects(f.run('read_shared_tool', { path }), { code }, path)
    await assert.rejects(f.run('list_shared_tools', { path: 'closed' }), { code: 'SHARED_PERMISSION_DENIED' })
    const { files } = await f.run('read_shared_tool', { paths: ['open/README.md', 'open/private.txt'] })
    assert.deepEqual(files.map(item => item.error?.code ?? item.path), ['open/README.md', 'SHARED_PERMISSION_DENIED'])
  } finally { await rm(f.root, { recursive: true, force: true }) }
})
