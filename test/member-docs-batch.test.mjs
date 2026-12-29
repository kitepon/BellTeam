import assert from 'node:assert/strict'
import test from 'node:test'
import { callMemberTool } from '../src/members/profiles-mcp.mjs'

function fixture(files) {
  const writes = []
  const docs = {
    read: async (_from, path) => { if (!(path in files)) throw Object.assign(new Error('DOC_NOT_FOUND'), { code: 'DOC_NOT_FOUND' }); return { path, content: files[path], modifiedAt: 't' } },
    write: async (_from, path, content) => { writes.push([path, content]); files[path] = content; return { path } },
  }
  return { registry: { docs }, writes }
}
const call = (f, name, args) => callMemberTool({ name, args, from: 'bot-a', registry: f.registry })

test('read_member_doc paths reads many in one call and keeps single path', async () => {
  const f = fixture({ 'docs/a.md': 'A', 'docs/b.md': 'B' })
  const out = await call(f, 'read_member_doc', { paths: ['docs/a.md', 'docs/missing.md', 'docs/b.md'] })
  assert.deepEqual(out.files.map(x => x.content ?? x.error), ['A', 'DOC_NOT_FOUND', 'B'])
  assert.equal((await call(f, 'read_member_doc', { path: 'docs/a.md' })).content, 'A')
  await assert.rejects(call(f, 'read_member_doc', { path: 'docs/a.md', paths: ['docs/b.md'] }), { code: 'MEMBER_DOC_ARGS_INVALID' })
  await assert.rejects(call(f, 'read_member_doc', {}), { code: 'MEMBER_DOC_ARGS_INVALID' })
})

test('write_member_doc edits replace exactly one match, else save nothing; content still replaces whole', async () => {
  const f = fixture({ 'docs/a.md': 'one two three two' })
  await call(f, 'write_member_doc', { path: 'docs/a.md', edits: [{ old: 'one', new: '1' }, { old: 'three', new: '3' }] })
  assert.deepEqual(f.writes, [['docs/a.md', '1 two 3 two']])
  await assert.rejects(call(f, 'write_member_doc', { path: 'docs/a.md', edits: [{ old: 'two', new: 'x' }] }), { code: 'MEMBER_DOC_EDIT_AMBIGUOUS' })
  await assert.rejects(call(f, 'write_member_doc', { path: 'docs/a.md', edits: [{ old: 'zzz', new: 'x' }] }), { code: 'MEMBER_DOC_EDIT_NOT_FOUND' })
  await assert.rejects(call(f, 'write_member_doc', { path: 'docs/a.md', content: 'x', edits: [{ old: '1', new: 'y' }] }), { code: 'MEMBER_DOC_ARGS_INVALID' })
  assert.equal(f.writes.length, 1)
  await call(f, 'write_member_doc', { path: 'docs/a.md', content: 'whole' })
  assert.equal(f.writes.at(-1)[1], 'whole')
})

test('two seats editing one doc at once keep both edits', async () => {
  const f = fixture({ 'docs/a.md': 'one two' })
  await Promise.all([
    call(f, 'write_member_doc', { path: 'docs/a.md', edits: [{ old: 'one', new: '1' }] }),
    call(f, 'write_member_doc', { path: 'docs/a.md', edits: [{ old: 'two', new: '2' }] }),
  ])
  assert.equal(f.writes.at(-1)[1], '1 2')
})

test('list/read take an optional peer botId (own by default); write refuses botId', async () => {
  const seen = []
  const known = new Set(['bot-a', 'bot-b'])
  const guard = id => { if (!known.has(id)) throw Object.assign(new Error('BOT_NOT_FOUND'), { code: 'BOT_NOT_FOUND' }); seen.push(id) }
  const registry = { docs: {
    list: async id => { guard(id); return [{ path: 'docs/' + id + '.md' }] },
    read: async (id, path) => { guard(id); return { path, content: id + ':' + path, modifiedAt: 't' } },
    write: async () => { throw new Error('must not write') },
  } }
  const run = (name, args) => callMemberTool({ name, args, from: 'bot-a', registry })
  assert.equal((await run('list_member_docs', {})).files[0].path, 'docs/bot-a.md')
  assert.equal((await run('list_member_docs', { botId: 'bot-b' })).files[0].path, 'docs/bot-b.md')
  assert.equal((await run('read_member_doc', { path: 'docs/x.md' })).content, 'bot-a:docs/x.md')
  assert.equal((await run('read_member_doc', { botId: 'bot-b', path: 'docs/x.md' })).content, 'bot-b:docs/x.md')
  assert.deepEqual((await run('read_member_doc', { botId: 'bot-b', paths: ['docs/x.md', 'docs/y.md'] })).files.map(f => f.content), ['bot-b:docs/x.md', 'bot-b:docs/y.md'])
  await assert.rejects(run('list_member_docs', { botId: 'bot-zzz' }), { code: 'BOT_NOT_FOUND' })
  await assert.rejects(run('read_member_doc', { botId: 'bot-zzz', path: 'docs/x.md' }), { code: 'BOT_NOT_FOUND' })
  await assert.rejects(run('write_member_doc', { botId: 'bot-b', path: 'docs/x.md', content: 'x' }), { code: 'MEMBER_DOC_ARGS_INVALID' })
  assert.ok(seen.every(id => id === 'bot-a' || id === 'bot-b'))
})
