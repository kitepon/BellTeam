import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { access, chmod, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Readable } from 'node:stream'
import test from 'node:test'
import { savePolicy } from '../src/retention/policy.mjs'
import { createRetention } from '../src/retention/run.mjs'
import { createTranscriptsRetention } from '../src/retention/transcripts.mjs'
import { handle } from '../src/retention/transcripts-seat.mjs'

const here = path => access(path).then(() => true, () => false)
const seat = { call: async (_home, request) => JSON.parse(JSON.stringify(await handle(JSON.parse(JSON.stringify(request))))) }
const old = new Date('2027-01-01T00:00:00Z'), recent = new Date('2027-02-28T00:00:00Z')
const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const now = () => Date.parse('2027-03-01T00:00:00Z')
// Without a zstd binary (the CI runner), tar runs uncompressed, as in retention-work-folders.test.mjs.
const hasZstd = spawnSync('zstd', ['--version']).status === 0
const plain = args => hasZstd ? args : args.filter(arg => arg !== '--zstd')

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'retention-transcripts-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const file = async (path, text = 'x', at = old) => {
    await mkdir(dirname(join(home, path)), { recursive: true })
    await writeFile(join(home, path), text)
    await utimes(join(home, path), at, at)
  }
  // The two CLIs, standing in: they log what they were asked and remove what the real ones remove.
  const stub = async (name, body) => {
    await file(`bin/${name}`, `#!/bin/sh\necho "${name} $*" >> "$HOME/calls"\n${body}\n`)
    await chmod(join(home, 'bin', name), 0o755)
  }
  await stub('codex', 'find "$CODEX_HOME" -name "*-$3.jsonl" -delete')
  await stub('agy', 'rm "$HOME/.gemini/antigravity-cli/conversations/$4.db"')
  const path = process.env.PATH
  process.env.PATH = `${join(home, 'bin')}:${path}`
  t.after(() => { process.env.PATH = path })
  return { root, home, file }
}

test('only old records that BellTeam started and no seat holds are removed, per harness', async t => {
  const { root, home, file } = await fixture(t)
  const claude = (n, cwd, at) => file(`.claude/projects/-p/${id(n)}.jsonl`, `{"type":"mode"}\n{"cwd":"${cwd}"}\n`, at)
  await claude(1, join(root, 'bots/a'))
  await file(`.claude/projects/-p/${id(1)}/tool-results/r`)
  await claude(2, join(root, 'bots/a'), recent)
  await claude(3, join(root, 'bots/a')) // held by a seat
  await claude(4, '/home/someone/own') // not started by BellTeam
  await file(`.claude/projects/-p/${id(5)}.jsonl`, '{"type":"mode"}\n') // no recorded folder
  await claude(6, join(root, 'bots/a')) // old record, its folder was written recently
  await file(`.claude/projects/-p/${id(6)}/subagents/s.jsonl`, 'x', recent)
  await file('.claude/projects/-p/memory/MEMORY.md')
  const rollout = n => `.codex/sessions/2027/01/01/rollout-2027-01-01T00-00-00-${id(n)}.jsonl`
  await file(rollout(7), JSON.stringify({ type: 'session_meta', payload: { cwd: join(root, 'bots/a') } }) + '\n')
  const agy = '.gemini/antigravity-cli'
  await mkdir(join(home, agy), { recursive: true })
  const database = new DatabaseSync(join(home, agy, 'conversation_summaries.db'))
  database.exec('CREATE TABLE conversation_summaries (conversation_id text, parent_conversation_id text, workspace_uris text); CREATE TABLE conversation_parents (conversation_id text, parent_id text)')
  const row = database.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?)')
  for (const [n, parent, at] of [[8, '', old], [9, id(8), old], [10, '', old], [11, id(10), recent]]) {
    row.run(id(n), parent, JSON.stringify([`file://${root}/bots/a`]))
    await file(`${agy}/conversations/${id(n)}.db`, 'x', at)
    await file(`${agy}/brain/${id(n)}/.system_generated/log`, 'x', at)
  }
  database.close()
  await file(`${agy}/brain/${id(8)}/image.png`)

  const calls = []
  const aiterm = { call: async (...args) => { calls.push(args); return { structuredContent: { sessions: [{ vendor_session_id: id(3) }, { vendor_session_id: null }], unreadable_sessions: [] } } } }
  const retention = createRetention({ root, now, owners: [createTranscriptsRetention({ root, home, aiterm, seat })] })
  await savePolicy(root, { version: 1, mode: 'delete', destination: null, days: {} })
  const result = await retention.run()
  assert.deepEqual(result.failed, [])
  assert.equal(result.removed, 3)
  assert.deepEqual(calls, [['pty_list', { include: ['vanished'] }]])
  const gone = []
  for (const path of [`.claude/projects/-p/${id(1)}.jsonl`, `.claude/projects/-p/${id(1)}`, ...[2, 3, 4, 5, 6].map(n => `.claude/projects/-p/${id(n)}.jsonl`), '.claude/projects/-p/memory', rollout(7),
    ...[8, 9, 10, 11].map(n => `${agy}/conversations/${id(n)}.db`), `${agy}/brain/${id(8)}/.system_generated`, `${agy}/brain/${id(8)}/image.png`]) if (!await here(join(home, path))) gone.push(path)
  assert.deepEqual(gone, [`.claude/projects/-p/${id(1)}.jsonl`, `.claude/projects/-p/${id(1)}`, rollout(7),
    `${agy}/conversations/${id(8)}.db`, `${agy}/conversations/${id(9)}.db`, `${agy}/brain/${id(8)}/.system_generated`])
  assert.match(await readFile(join(home, 'calls'), 'utf8'), new RegExp(`codex delete --force ${id(7)}\\nagy conversations clean --yes ${id(8)}`, 'u'))
})

test('a seat record Aiterm cannot read removes nothing', async t => {
  const { root, home, file } = await fixture(t)
  await file(`.claude/projects/-p/${id(1)}.jsonl`, `{"cwd":"${root}"}\n`)
  for (const unreadable_sessions of [['x'], undefined]) {
    const aiterm = { call: async () => ({ structuredContent: { sessions: [], unreadable_sessions } }) }
    const owner = createTranscriptsRetention({ root, home, aiterm, seat })
    await assert.rejects(owner.list({ before: recent }), { code: 'RETENTION_SEATS_UNREADABLE' })
  }
  assert.equal(await here(join(home, `.claude/projects/-p/${id(1)}.jsonl`)), true)
})

test('Claude keeps its sessions while BellTeam must, and gets its own period back', async t => {
  const { home, file } = await fixture(t)
  await file('.claude/settings.json', '{"model":"m","cleanupPeriodDays":20}')
  const owner = createTranscriptsRetention({ root: home, home, aiterm: null, seat })
  const value = async () => JSON.parse(await readFile(join(home, '.claude/settings.json'), 'utf8'))
  for (const policy of [{ mode: 'move', days: { transcripts: 7 } }, { mode: 'delete', days: { transcripts: 'never' } }, { mode: 'delete', days: { transcripts: 90 } }]) {
    await owner.prepare(policy)
    assert.equal((await value()).cleanupPeriodDays, 36500)
  }
  await owner.prepare({ mode: 'delete', days: { transcripts: 30 } })
  assert.deepEqual(await value(), { model: 'm', cleanupPeriodDays: 20 })
  await file('.claude/settings.json', '{}')
  await owner.prepare({ mode: 'move', days: { transcripts: 30 } })
  await owner.prepare({ mode: 'delete', days: { transcripts: 14 } })
  assert.deepEqual(await value(), {})
})

test('a moved record is copied with its folder and removed only while unchanged', async t => {
  const { root, home, file } = await fixture(t)
  const record = `.claude/projects/-p/${id(1)}.jsonl`
  await file(record, `{"cwd":"${root}"}\n`)
  await file(`.claude/projects/-p/${id(1)}/tool-results/r`)
  const aiterm = { call: async () => ({ structuredContent: { sessions: [], unreadable_sessions: [] } }) }
  const owner = createTranscriptsRetention({ root, home, aiterm, seat })
  const [{ item_id: item }] = await owner.list({ before: recent })
  const { proof, files } = await seat.call(home, { op: 'describe', home, item: { paths: [record, `.claude/projects/-p/${id(1)}`] } })
  assert.deepEqual(files, [`.claude/projects/-p/${id(1)}/tool-results/r`, record])
  await file(record, 'changed')
  assert.equal(await owner.remove(item, { mode: 'move', proof }), 'changed')
  assert.equal(await here(join(home, record)), true)

  // The whole move, with a real tar stream: copied, checked, then removed.
  await file(record, `{"cwd":"${root}"}\n`)
  const stored = new Map()
  const nas = { state: async () => ({ ready: true }), read: async path => Readable.from([stored.get(path)]), rename: async (from, to) => { stored.set(to, stored.get(from)); stored.delete(from) },
    put: async (path, stream) => { const chunks = []; for await (const chunk of stream) chunks.push(chunk); stored.set(path, Buffer.concat(chunks)) } }
  const tar = { ...seat, spawn: (_home, command, args) => spawn(command, plain(args)) }
  const retention = createRetention({ root, now, destinations: { nas }, owners: [createTranscriptsRetention({ root, home, aiterm, seat: tar })] })
  await savePolicy(root, { version: 1, mode: 'move', destination: 'nas', days: {} })
  const result = await retention.run()
  assert.deepEqual([result.failed, result.moved], [[], 1])
  assert.equal(await here(join(home, record)), false)
  const [[name, archive]] = stored
  assert.match(name, new RegExp(`^transcripts/claude#${id(1)}/[0-9a-f]{16}-${id(1)}[.]tar[.]zst$`, 'u'))
  assert.match(execFileSync('tar', plain(['--zstd', '-tf', '-']), { input: archive }).toString(), new RegExp(`${id(1)}[.]jsonl`, 'u'))
})
