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
