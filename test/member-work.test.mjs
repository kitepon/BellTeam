import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { callMemberTool, memberReadTools, memberWriteTools } from '../src/members/profiles-mcp.mjs'

const png = (w, h) => { const b = Buffer.alloc(33); Buffer.from('89504e470d0a1a0a', 'hex').copy(b); b.writeUInt32BE(13, 8); b.write('IHDR', 12); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20); return b }
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, stdio: 'pipe' })

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'work-'))
  const own = join(root, 'a'), peer = join(root, 'b'), remote = join(root, 'r')
  const repo = join(peer, 'work/repo')
  await mkdir(repo, { recursive: true }); await mkdir(remote, { recursive: true }); await mkdir(own, { recursive: true })
  await mkdir(join(peer, 'docs/evidence'), { recursive: true })
  git(repo, 'init', '-q'); await writeFile(join(repo, 'a.txt'), 'one\n'); await writeFile(join(repo, 'gone.txt'), 'x\n')
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'init')
  await writeFile(join(repo, 'a.txt'), 'two\n'); await writeFile(join(repo, 'new.txt'), 'untracked\n')
  await writeFile(join(repo, '.env'), 'TOKEN=x'); await writeFile(join(repo, 'bin.dat'), Buffer.from([1, 0, 2]))
  await writeFile(join(repo, 'k.txt'), '-----BEGIN OPENSSH PRIVATE KEY-----\nabc')
  await symlink('/etc/passwd', join(repo, 'link'))
  await writeFile(join(peer, 'docs/evidence/a.png'), png(2, 3)); await writeFile(join(peer, 'docs/evidence/b.png'), png(4, 5))
  const bots = { a: { project: own }, b: { project: peer }, r: { project: remote, terminalId: 't1' } }
  const sent = []
  return { root, sent, run: (name, args) => callMemberTool({ name, args, from: 'a', registry: { get: id => bots[id] }, deliverAttachment: async v => (sent.push(v), { deliveryId: 'd1' }) }) }
}

test('read-only tools are annotated', () => {
  for (const name of ['list_member_work', 'read_member_work', 'diff_member_work', 'list_evidence', 'read_evidence_text', 'verify_sha256sums', 'list_member_docs', 'read_member_doc', 'read_evidence_image'])
    assert.equal([...memberReadTools, ...memberWriteTools].find(tool => tool.name === name)?.annotations?.readOnlyHint, true, name)
})

test('list/read work: confinement, secrets, binary, remote terminal', async () => {
  const f = await fixture()
  try {
    const listed = await f.run('list_member_work', { botId: 'b', path: 'repo' })
    assert.equal(listed.terminalId, null)
    assert.deepEqual(listed.entries.map(e => e.name).filter(n => ['.env', 'link', 'a.txt', '.git'].includes(n)).sort(), ['.git', 'a.txt'])
    assert.equal((await f.run('read_member_work', { botId: 'b', path: 'repo/a.txt' })).content, 'two\n')
    await assert.rejects(f.run('read_member_work', { botId: 'b', path: 'repo/.env' }), { code: 'WORK_SECRET_REFUSED' })
    await assert.rejects(f.run('read_member_work', { botId: 'b', path: 'repo/.git/config' }), { code: 'WORK_SECRET_REFUSED' })
    await assert.rejects(f.run('read_member_work', { botId: 'b', path: 'repo/k.txt' }), { code: 'WORK_SECRET_REFUSED' })
    await assert.rejects(f.run('read_member_work', { botId: 'b', path: 'repo/bin.dat' }), { code: 'WORK_NOT_TEXT' })
    await assert.rejects(f.run('read_member_work', { botId: 'b', path: 'repo/link' }), { code: 'WORK_PATH_INVALID' })
    await assert.rejects(f.run('read_member_work', { botId: 'b', path: '../a/x' }), { code: 'WORK_PATH_INVALID' })
    await assert.rejects(f.run('list_member_work', { botId: 'user' }), /BOT_NOT_FOUND/)
    await assert.rejects(f.run('list_member_work', { botId: 'r' }), { code: 'WORK_ON_REMOTE_TERMINAL' })
  } finally { await rm(f.root, { recursive: true, force: true }) }
})

test('diff_member_work: keeps changed text, refuses secrets/symlinks/keys, bad ref', async () => {
  const f = await fixture()
  try {
    const out = await f.run('diff_member_work', { botId: 'b', path: 'repo' })
    assert.ok(out.diff.includes('+two') && out.diff.includes('-x') === false)
    assert.deepEqual(out.untracked.sort(), ['bin.dat', 'k.txt', 'link', 'new.txt'])
    assert.ok(!out.diff.includes('PRIVATE KEY') && !out.diff.includes('TOKEN'))
    await assert.rejects(f.run('diff_member_work', { botId: 'b', path: 'repo', baseRef: '--output=/tmp/x' }), { code: 'WORK_ARGS_INVALID' })
    await assert.rejects(f.run('diff_member_work', { botId: 'b', path: 'repo', baseRef: ':/x' }), { code: 'WORK_ARGS_INVALID' })
    await assert.rejects(f.run('diff_member_work', { botId: 'b', path: 'nope' }), e => e.code === 'WORK_NOT_A_REPO' || e.code === 'ENOENT')
    git(join(f.root, 'b/work/repo'), 'add', 'k.txt')
    const staged = await f.run('diff_member_work', { botId: 'b', path: 'repo' })
    assert.ok(staged.refused.some(item => item.path === 'k.txt'), 'private key hunk scrubbed')
    assert.ok(!staged.diff.includes('PRIVATE KEY'))
  } finally { await rm(f.root, { recursive: true, force: true }) }
})

test('read_evidence_image paths[]: one delivery, all-or-nothing, XOR', async () => {
  const f = await fixture()
  try {
    const out = await f.run('read_evidence_image', { botId: 'b', paths: ['a.png', 'b.png'] })
    assert.equal(f.sent.length, 1); assert.equal(out.queued, 2); assert.equal(out.files.length, 2); assert.equal(out.deliveryId, 'd1')
    assert.equal(f.sent[0].images.length, 2); assert.ok(f.sent[0].message.startsWith('1. a.png (2x3, 33 bytes)\n2. b.png'))
    const one = await f.run('read_evidence_image', { botId: 'b', path: 'a.png' })
    assert.equal(one.naturalWidth, 2); assert.equal(f.sent.length, 2)
    await assert.rejects(f.run('read_evidence_image', { botId: 'b', path: 'a.png', paths: ['b.png'] }), { code: 'EVIDENCE_ARGS_INVALID' })
    await assert.rejects(f.run('read_evidence_image', { botId: 'b' }), { code: 'EVIDENCE_ARGS_INVALID' })
    await assert.rejects(f.run('read_evidence_image', { botId: 'b', paths: ['a.png', 'missing.png'] }))
    assert.equal(f.sent.length, 2, 'a failed batch delivers nothing')
  } finally { await rm(f.root, { recursive: true, force: true }) }
})
