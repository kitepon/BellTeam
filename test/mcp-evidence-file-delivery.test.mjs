import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { callBellTeamTool } from '../src/mcp-tools.mjs'

// The real tool entrance: read_evidence_image reaches the sender show_image uses and answers metadata only; a fork seat gets no delivery.
const png = Buffer.alloc(33); Buffer.from('89504e470d0a1a0a', 'hex').copy(png); png.writeUInt32BE(13, 8); png.write('IHDR', 12); png.writeUInt32BE(640, 16); png.writeUInt32BE(480, 20)

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'evidence-wire-'))
  const peer = join(root, 'b')
  await mkdir(join(peer, 'docs/evidence'), { recursive: true })
  await writeFile(join(peer, 'docs/evidence/shot.png'), png)
  const bots = { a: { project: join(root, 'a') }, b: { project: peer } }
  const sent = []
  return { root, sent, context: { registry: { get: id => bots[id], refresh: async () => {} }, from: 'a', messenger: { sendmessage: async value => (sent.push(value), { deliveryId: 'd1' }) } } }
}

test('read_evidence_image delivers the checked file to the caller through the messenger and answers metadata only', async () => {
  const f = await fixture()
  try {
    const out = await callBellTeamTool({ ...f.context, name: 'read_evidence_image', arguments: { botId: 'b', path: 'shot.png' } })
    assert.equal(f.sent.length, 1)
    assert.equal(f.sent[0].target, 'a'); assert.equal(f.sent[0].from, 'scheduler')
    assert.deepEqual(f.sent[0].images.map(image => Object.keys(image)), [['path']])
    assert.equal(out.naturalWidth, 640); assert.equal(out.naturalHeight, 480); assert.equal(out.bytes, png.length)
    assert.ok(!JSON.stringify(out).includes('base64'), 'no image bytes in the answer')
  } finally { await rm(f.root, { recursive: true, force: true }) }
})

test('a fork seat cannot receive the file: EVIDENCE_DELIVERY_UNAVAILABLE and nothing is sent', async () => {
  const f = await fixture()
  try {
    await assert.rejects(callBellTeamTool({ ...f.context, fork: true, name: 'read_evidence_image', arguments: { botId: 'b', path: 'shot.png' } }), { code: 'EVIDENCE_DELIVERY_UNAVAILABLE' })
    assert.equal(f.sent.length, 0)
  } finally { await rm(f.root, { recursive: true, force: true }) }
})
