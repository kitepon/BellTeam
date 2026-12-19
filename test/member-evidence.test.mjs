import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { MAX_IMAGE_BYTES } from '../src/message-assets.mjs'
import { callMemberTool, MCP_IMAGE } from '../src/members/profiles-mcp.mjs'

const png = (w, h) => { const b = Buffer.alloc(33); Buffer.from('89504e470d0a1a0a', 'hex').copy(b); b.writeUInt32BE(13, 8); b.write('IHDR', 12); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20); return b }
const sha = buffer => createHash('sha256').update(buffer).digest('hex')

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'evidence-'))
  const own = join(root, 'a'), peer = join(root, 'b')
  for (const dir of [own, peer]) await mkdir(join(dir, 'docs/evidence/sub'), { recursive: true })
  const image = png(640, 480)
  await writeFile(join(peer, 'docs/evidence/shot.png'), image)
  await writeFile(join(peer, 'docs/evidence/note.txt'), 'hello evidence')
  await writeFile(join(peer, 'docs/evidence/sub/bin.dat'), Buffer.from([1, 0, 2]))
  await writeFile(join(peer, 'docs/evidence/.env'), 'TOKEN=x')
  await writeFile(join(peer, 'docs/evidence/id_rsa.txt'), 'x')
  await writeFile(join(peer, 'docs/evidence/key.txt'), '-----BEGIN OPENSSH PRIVATE KEY-----\nabc')
  await writeFile(join(peer, 'docs/evidence/SHA256SUMS'), [sha(image) + '  shot.png', sha('nope') + '  note.txt', '0'.repeat(64) + '  gone.txt', '0'.repeat(64) + '  ../../../etc/passwd', 'junk', sha('hello evidence') + '  ./note.txt', '0'.repeat(64) + '  ./../etc/passwd', '0'.repeat(64) + '  ./.env'].join('\n'))
  await writeFile(join(root, 'outside.txt'), 'outside')
  await symlink(join(root, 'outside.txt'), join(peer, 'docs/evidence/link.txt'))
  await symlink(root, join(peer, 'docs/evidence/dirlink'))
  const bots = { a: { project: own }, b: { project: peer } }
  const registry = { get: id => bots[id] }
  return { root, run: (name, args) => callMemberTool({ name, args, from: 'a', registry }) }
}

test('list/read text: peer botId, own default, caps, refusals', async () => {
  const f = await fixture()
  try {
    assert.deepEqual((await f.run('list_evidence', {})).files, [])
    const listed = (await f.run('list_evidence', { botId: 'b' })).files.map(x => x.path).sort()
    assert.deepEqual(listed, ['SHA256SUMS', 'key.txt', 'note.txt', 'shot.png', 'sub/bin.dat'])
    assert.equal((await f.run('read_evidence_text', { botId: 'b', path: 'note.txt' })).content, 'hello evidence')
    assert.equal((await f.run('read_evidence_text', { botId: 'b', path: 'docs/evidence/note.txt', maxBytes: 5 })).truncated, true)
    for (const [path, code] of [['../x', 'EVIDENCE_PATH_INVALID'], ['/etc/passwd', 'EVIDENCE_PATH_INVALID'], ['link.txt', 'EVIDENCE_PATH_INVALID'], ['dirlink/outside.txt', 'EVIDENCE_PATH_INVALID'], ['.env', 'EVIDENCE_SECRET_REFUSED'], ['id_rsa.txt', 'EVIDENCE_SECRET_REFUSED'], ['key.txt', 'EVIDENCE_SECRET_REFUSED'], ['sub/bin.dat', 'EVIDENCE_NOT_TEXT']])
      await assert.rejects(f.run('read_evidence_text', { botId: 'b', path }), { code }, path)
    await assert.rejects(f.run('read_evidence_text', { botId: 'zzz', path: 'note.txt' }), /BOT_NOT_FOUND/)
  } finally { await rm(f.root, { recursive: true, force: true }) }
})

test('verify_sha256sums reports each line; traversal entry is refused, not read', async () => {
  const f = await fixture()
  try {
    const out = await f.run('verify_sha256sums', { botId: 'b', path: 'SHA256SUMS' })
    assert.deepEqual(out.results.map(x => x.status), ['ok', 'mismatch', 'missing', 'refused', 'malformed', 'ok', 'refused', 'refused'])
    assert.equal(out.ok, 2)
    assert.equal(out.failed, 6)
  } finally { await rm(f.root, { recursive: true, force: true }) }
})

test('read_evidence_image returns an image block plus natural size and bytes', async () => {
  const f = await fixture()
  try {
    const out = await f.run('read_evidence_image', { botId: 'b', path: 'shot.png' })
    assert.equal(out.naturalWidth, 640)
    assert.equal(out.naturalHeight, 480)
    assert.equal(out.bytes, 33)
    assert.equal(out[MCP_IMAGE].mimeType, 'image/png')
    assert.equal(Buffer.from(out[MCP_IMAGE].data, 'base64').length, 33)
    await assert.rejects(f.run('read_evidence_image', { botId: 'b', path: 'note.txt' }), { code: 'EVIDENCE_NOT_IMAGE' })
    // Under the one OOM ceiling (MAX_IMAGE_BYTES, 100 MiB): a 15 MiB PNG comes back whole; over it only that request is refused with 413.
    const big = Buffer.concat([png(7000, 5000), Buffer.alloc(15 * 1024 * 1024)])
    await writeFile(join(f.root, 'b/docs/evidence/big.png'), big)
    const huge = await f.run('read_evidence_image', { botId: 'b', path: 'big.png' })
    assert.equal(huge.bytes, big.length)
    assert.equal(Buffer.from(huge[MCP_IMAGE].data, 'base64').length, big.length)
    await truncate(join(f.root, 'b/docs/evidence/big.png'), MAX_IMAGE_BYTES + 1)
    await assert.rejects(f.run('read_evidence_image', { botId: 'b', path: 'big.png' }), { code: 'EVIDENCE_TOO_LARGE', status: 413 })
    assert.equal((await f.run('read_evidence_image', { botId: 'b', path: 'shot.png' })).naturalWidth, 640)
  } finally { await rm(f.root, { recursive: true, force: true }) }
})
