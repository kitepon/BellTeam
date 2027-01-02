import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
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
  await writeFile(join(repo, 'k.txt'), '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA')
  await symlink('/etc/passwd', join(repo, 'link'))
  await writeFile(join(peer, 'docs/evidence/a.png'), png(2, 3)); await writeFile(join(peer, 'docs/evidence/b.png'), png(4, 5))
  const bots = { a: { project: own }, b: { project: peer }, r: { project: remote, terminalId: 't1' } }
  const sent = []
  return { root, sent, run: (name, args) => callMemberTool({ name, args, from: 'a', registry: { get: id => bots[id] }, deliverAttachment: async v => (sent.push(v), { deliveryId: 'd1' }) }) }
}

test('read-only tools are annotated', () => {
  for (const name of ['list_member_work', 'read_member_work', 'grep_member_work', 'list_shared_tools', 'read_shared_tool', 'diff_member_work', 'list_evidence', 'read_evidence_text', 'verify_sha256sums', 'list_member_docs', 'read_member_doc', 'read_evidence_image'])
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

test('read_member_work: line range, whole-file sha256, batch with per-file errors', async () => {
  const f = await fixture()
  try {
    await writeFile(join(f.root, 'b/work/repo/n.txt'), 'l1\nl2\nl3')
    const sha = createHash('sha256').update('l1\nl2\nl3').digest('hex')
    const range = await f.run('read_member_work', { botId: 'b', path: 'repo/n.txt', start_line: 2, end_line: 9 })
    assert.deepEqual([range.content, range.startLine, range.endLine, range.totalLines, range.sha256], ['l2\nl3', 2, 3, 3, sha])
    const { files } = await f.run('read_member_work', { botId: 'b', paths: ['repo/n.txt', { path: 'repo/n.txt', start_line: 3 }, 'repo/.env', 'repo/none', { path: 'repo/n.txt', start_line: 4 }] })
    assert.deepEqual(files.map(item => item.error?.code ?? item.content), ['l1\nl2\nl3', 'l3', 'WORK_SECRET_REFUSED', 'WORK_NOT_FOUND', 'WORK_ARGS_INVALID'])
    for (const args of [{}, { path: 'repo/n.txt', paths: ['repo/n.txt'] }, { paths: ['repo/n.txt'], start_line: 1 }, { paths: Array(21).fill('repo/n.txt') }])
      await assert.rejects(f.run('read_member_work', { botId: 'b', ...args }), { code: 'WORK_ARGS_INVALID' })
  } finally { await rm(f.root, { recursive: true, force: true }) }
})

test('secret rule: keyword data files refused, sources readable, only a real key block refused', async () => {
  const f = await fixture()
  const repo = join(f.root, 'b/work/repo')
  const head = '-----BEGIN ' + 'PRIVATE KEY-----'
  try {
    await mkdir(join(repo, 'tokens.md'), { recursive: true })
    for (const name of ['token.mjs', 'token.json', 'credentials.json', 'service-account.json', 'mcp-token', 'tokens.md/x.txt']) await writeFile(join(repo, name), 'v')
    await writeFile(join(repo, 'literal.mjs'), `if (!inline.includes('${head}')) {\n  throw new Error('not a PEM')\n}\n`)
    await writeFile(join(repo, 'sa.json'), JSON.stringify({ private_key: head + '\nMIIEvQIBADANBgkqhkiG9w0BAQ\n' }))
    for (const path of ['token.mjs', 'literal.mjs']) await f.run('read_member_work', { botId: 'b', path: 'repo/' + path })
    for (const path of ['token.json', 'credentials.json', 'service-account.json', 'mcp-token', 'tokens.md/x.txt', 'sa.json'])
      await assert.rejects(f.run('read_member_work', { botId: 'b', path: 'repo/' + path }), { code: 'WORK_SECRET_REFUSED' }, path)
    const names = (await f.run('list_member_work', { botId: 'b', path: 'repo' })).entries.map(e => e.name)
    assert.ok(names.includes('token.mjs') && !names.includes('token.json') && !names.includes('tokens.md'))
  } finally { await rm(f.root, { recursive: true, force: true }) }
})

test('secret rule: non-dot .c4/.machine.json diagrams readable, dotfiles/folders/key blocks refused', async () => {
  const f = await fixture()
  const repo = join(f.root, 'b/work/repo')
  const head = '-----BEGIN ' + 'PRIVATE KEY-----'
  const allowed = [
    'secret.machine.json',
    'secret-request.machine.json',
    'secret-handle.machine.json',
    'secret-keys.machine.json',
    'seat-credential.machine.json',
    'one-password-check.machine.json',
    'secret.c4'
  ]
  const refused = [
    '.secret.c4',
    '.credentials.machine.json',
    '.env.machine.json',
    'cookies.c4',
    'secret.machine.json.json',
    'secrets.c4/x.txt',
    'dir-secret.machine.json/x.txt',
    'key-inside.machine.json'
  ]
  try {
    await mkdir(join(repo, 'secrets.c4'), { recursive: true })
    await mkdir(join(repo, 'dir-secret.machine.json'), { recursive: true })
    for (const name of [...allowed, '.secret.c4', '.credentials.machine.json', '.env.machine.json', 'cookies.c4', 'secret.machine.json.json', 'secrets.c4/x.txt', 'dir-secret.machine.json/x.txt'])
      await writeFile(join(repo, name), '{}')
    await writeFile(join(repo, 'key-inside.machine.json'), JSON.stringify({ note: head + '\nMIIEvQIBADANBgkqhkiG9w0BAQ\n' }))
    for (const path of allowed) await f.run('read_member_work', { botId: 'b', path: 'repo/' + path })
    for (const path of refused)
      await assert.rejects(f.run('read_member_work', { botId: 'b', path: 'repo/' + path }), { code: 'WORK_SECRET_REFUSED' }, path)
    const names = (await f.run('list_member_work', { botId: 'b', path: 'repo' })).entries.map(e => e.name)
    for (const name of allowed) assert.ok(names.includes(name), name)
    for (const name of ['.secret.c4', '.credentials.machine.json', '.env.machine.json', 'cookies.c4', 'secret.machine.json.json', 'secrets.c4', 'dir-secret.machine.json'])
      assert.ok(!names.includes(name), name)
  } finally { await rm(f.root, { recursive: true, force: true }) }
})

test('grep_member_work: matches with context, hides secrets and excluded folders, caps and refuses bad input', async () => {
  const f = await fixture()
  const repo = join(f.root, 'b/work/repo')
  try {
    await mkdir(join(repo, 'node_modules'), { recursive: true })
    await writeFile(join(repo, 'code.mjs'), 'before\nneedle one\nafter\nneedle two\n')
    for (const name of ['node_modules/m.js', '.env.local', 'token.json']) await writeFile(join(repo, name), 'needle hidden\n')
    await writeFile(join(repo, 'key.txt'), '-----BEGIN ' + 'PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQ\nneedle\n')
    const out = await f.run('grep_member_work', { botId: 'b', query: 'needle', context: 1 })
    assert.deepEqual(out.matches.map(m => [m.path, m.line, m.before, m.after]), [['repo/code.mjs', 2, ['before'], ['after']], ['repo/code.mjs', 4, ['after'], []]])
    assert.equal(out.refused, 3); assert.equal(out.truncated, false)
    const one = await f.run('grep_member_work', { botId: 'b', path: 'repo/code.mjs', query: 'need.e', regex: true, max_results: 1 })
    assert.deepEqual([one.matches.length, one.truncated, one.matches[0].path], [1, true, 'repo/code.mjs'])
    assert.equal((await f.run('grep_member_work', { botId: 'b', query: 'need.e' })).matches.length, 0)
    assert.equal((await f.run('grep_member_work', { botId: 'b', query: 'needle', glob: '**/node_modules/**' })).matches.length, 0)
    await assert.rejects(f.run('grep_member_work', { botId: 'b', query: '(', regex: true }), { code: 'WORK_ARGS_INVALID' })
    await assert.rejects(f.run('grep_member_work', { botId: 'b', path: '../x', query: 'a' }), { code: 'WORK_PATH_INVALID' })
    await assert.rejects(f.run('grep_member_work', { botId: 'b', path: 'repo/.env.local', query: 'a' }), { code: 'WORK_SECRET_REFUSED' })
  } finally { await rm(f.root, { recursive: true, force: true }) }
})

test('diff_member_work metadata: branch, shas and hashes of kept files only', async () => {
  const f = await fixture()
  const repo = join(f.root, 'b/work/repo')
  try {
    git(repo, 'checkout', '-qb', 'topic'); await rm(join(repo, 'gone.txt'))
    const out = await f.run('diff_member_work', { botId: 'b', path: 'repo' })
    assert.equal(out.branch, 'topic'); assert.match(out.headSha, /^[0-9a-f]{40}$/); assert.equal(out.baseSha, null)
    assert.deepEqual(out.fileHashes, [{ path: 'a.txt', sha256: createHash('sha256').update('two\n').digest('hex'), size: 4 }, { path: 'gone.txt', sha256: null, size: null }])
    git(repo, 'checkout', '-q', '--detach')
    const based = await f.run('diff_member_work', { botId: 'b', path: 'repo', baseRef: 'HEAD' })
    assert.equal(based.branch, null); assert.equal(based.baseSha, based.headSha)
  } finally { await rm(f.root, { recursive: true, force: true }) }
})

test('get_bot / list_bots report the read ids to onRolesRead; get_self and failures do not', async () => {
  const bots = new Map([['a', { id: 'a', name: 'A', role: 'x' }], ['b', { id: 'b', name: 'B', role: 'y' }]])
  const reads = []
  const run = (name, args = {}) => callMemberTool({ name, args, from: 'a', registry: bots, onRolesRead: (from, ids) => reads.push([from, ids]) })
  await run('get_bot', { botId: 'b' }); await run('list_bots', { query: 'y' }); await run('list_bots'); await run('get_self')
  await assert.rejects(run('get_bot', { botId: 'zzz' }))
  assert.deepEqual(reads, [['a', ['b']], ['a', ['b']], ['a', ['a', 'b']]])
})
