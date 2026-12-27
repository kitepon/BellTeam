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
  await writeFile(join(peer, 'docs/evidence/key.txt'), '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA')
  await writeFile(join(peer, 'docs/evidence/SHA256SUMS'), [sha(image) + '  shot.png', sha('nope') + '  note.txt', '0'.repeat(64) + '  gone.txt', '0'.repeat(64) + '  ../../../etc/passwd', 'junk', sha('hello evidence') + '  ./note.txt', '0'.repeat(64) + '  ./../etc/passwd', '0'.repeat(64) + '  ./.env'].join('\n'))
  await writeFile(join(root, 'outside.txt'), 'outside')
  await symlink(join(root, 'outside.txt'), join(peer, 'docs/evidence/link.txt'))
  await symlink(root, join(peer, 'docs/evidence/dirlink'))
  const bots = { a: { project: own }, b: { project: peer } }
  const registry = { get: id => bots[id] }
  return { root, registry, run: (name, args) => callMemberTool({ name, args, from: 'a', registry }) }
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

test('read_evidence_image delivers the checked file as an attachment and answers metadata only', async () => {
  const f = await fixture()
  const sent = []
  const run = (name, args, extra = {}) => callMemberTool({ name, args, from: 'a', registry: f.registry, deliverAttachment: async value => { sent.push(value); return { delivery_id: 'd-1' } }, ...extra })
  try {
    const out = await run('read_evidence_image', { botId: 'b', path: 'shot.png' })
    assert.deepEqual({ ...out, modifiedAt: undefined }, { path: 'shot.png', mimeType: 'image/png', bytes: 33, naturalWidth: 640, naturalHeight: 480, modifiedAt: undefined, deliveryId: 'd-1' })
    assert.equal(out[MCP_IMAGE], undefined)
    assert.equal(sent.length, 1)
    assert.equal(sent[0].target, 'a')
    assert.deepEqual(sent[0].images, [{ path: join(f.root, 'b/docs/evidence/shot.png') }])
    assert.ok(!JSON.stringify(sent).includes('data'))
    // JPEG and WebP sizes come from the header without loading the file.
    await writeFile(join(f.root, 'b/docs/evidence/p.jpg'), Buffer.concat([Buffer.from('ffd8ffe000104a46494600010100000100010000', 'hex'), Buffer.from('ffc0000b08', 'hex'), Buffer.from([0x01, 0xe0, 0x02, 0x80, 0x01, 0x01])]))
    assert.deepEqual((await run('read_evidence_image', { botId: 'b', path: 'p.jpg' })).naturalWidth, 640)
    const webp = Buffer.alloc(30); webp.write('RIFF', 0); webp.write('WEBP', 8); webp.write('VP8X', 12); webp.writeUIntLE(799, 24, 3); webp.writeUIntLE(599, 27, 3)
    await writeFile(join(f.root, 'b/docs/evidence/p.webp'), webp)
    assert.equal((await run('read_evidence_image', { botId: 'b', path: 'p.webp' })).naturalHeight, 600)
    // Refusals deliver nothing; no delivery channel is a refusal, never a base64 fallback.
    sent.length = 0
    for (const path of ['note.txt', 'link.txt', '../x', '.env']) await assert.rejects(run('read_evidence_image', { botId: 'b', path }))
    await assert.rejects(callMemberTool({ name: 'read_evidence_image', args: { botId: 'b', path: 'shot.png' }, from: 'a', registry: f.registry }), { code: 'EVIDENCE_DELIVERY_UNAVAILABLE' })
    assert.equal(sent.length, 0)
    // Over the one ceiling (MAX_IMAGE_BYTES) only that request is refused with 413; the next works. A 15 MiB file passes without being read.
    await writeFile(join(f.root, 'b/docs/evidence/big.png'), Buffer.concat([png(7000, 5000), Buffer.alloc(15 * 1024 * 1024)]))
    assert.equal((await run('read_evidence_image', { botId: 'b', path: 'big.png' })).bytes, 33 + 15 * 1024 * 1024)
    await truncate(join(f.root, 'b/docs/evidence/big.png'), MAX_IMAGE_BYTES + 1)
    await assert.rejects(run('read_evidence_image', { botId: 'b', path: 'big.png' }), { code: 'EVIDENCE_TOO_LARGE', status: 413 })
    assert.equal((await run('read_evidence_image', { botId: 'b', path: 'shot.png' })).naturalWidth, 640)
  } finally { await rm(f.root, { recursive: true, force: true }) }
})

test('read_evidence_image passes the seat image tray receipt through (staged, pendingTotal, dropped)', async () => {
  const f = await fixture()
  const answer = async (receipt, args) => callMemberTool({ name: 'read_evidence_image', args: { botId: 'b', ...args }, from: 'a', registry: f.registry, deliverAttachment: async () => receipt })
  try {
    const staged = { delivery_id: null, queued: 1, staged: 1, pendingTotal: 3, deliveryId: null }
    const one = await answer(staged, { path: 'shot.png' })
    assert.deepEqual([one.deliveryId, one.staged, one.pendingTotal, 'dropped' in one], [null, 1, 3, false])
    const many = await answer(staged, { paths: ['shot.png'] })
    assert.deepEqual([many.queued, many.deliveryId, many.staged, many.pendingTotal], [1, null, 1, 3])
    const dropped = await answer({ delivery_id: null, queued: 0, staged: 0, dropped: true, deliveryId: null }, { paths: ['shot.png'] })
    assert.deepEqual([dropped.queued, dropped.staged, dropped.dropped], [0, 0, true])
  } finally { await rm(f.root, { recursive: true, force: true }) }
})
