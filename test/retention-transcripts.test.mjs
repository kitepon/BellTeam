import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { access, chmod, mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Readable } from 'node:stream'
import test from 'node:test'
import { zstdCompressSync } from 'node:zlib'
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
  await stub('codex', `while read -r line; do
  n=$(echo "$line" | sed -n 's/^{"id":\\([0-9]*\\).*/\\1/p'); [ -n "$n" ] || continue
  t=$(echo "$line" | sed -n 's/.*"threadId":"\\([^"]*\\)".*/\\1/p')
  if [ -n "$t" ]; then echo "delete $t" >> "$HOME/calls"; find "$CODEX_HOME" -name "*-$t.jsonl" -delete; fi
  echo "{\\"id\\":$n,\\"result\\":{}}"
done`)
  // As the real one: a subagent's session is "not found", with exit 0.
  await stub('grok', `case "$3" in *000000000002) echo "Session '$3' not found." ;; *) rm -rf "$GROK_HOME"/sessions/*/"$3" ;; esac`)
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
  assert.match(await readFile(join(home, 'calls'), 'utf8'), new RegExp(`codex app-server --stdio\\ndelete ${id(7)}\\nagy conversations clean --yes ${id(8)}`, 'u'))
})

test('a Grok family is listed and removed as a whole, and none while a Grok seat has no reported id', async t => {
  const { root, home, file } = await fixture(t)
  const session = async (n, cwd, at) => file(`.grok/sessions/p/${id(n)}/summary.json`, JSON.stringify({ info: { id: id(n), cwd } }), at)
  await session(1, root); await session(2, root)
  await file(`.grok/sessions/p/${id(1)}/subagents/${id(2)}/meta.json`)
  await session(3, '/home/someone/own')
  await session(4, root, recent)
  let sessions = [{ harness: 'grok-cli' }]
  const aiterm = { call: async () => ({ structuredContent: { sessions, unreadable_sessions: [] } }) }
  const owner = createTranscriptsRetention({ root, home, aiterm, seat })
  assert.deepEqual(await owner.list({ before: new Date('2027-02-01') }), [])
  sessions = []
  const items = await owner.list({ before: new Date('2027-02-01') })
  assert.deepEqual(items, [{ item_id: `grok#${id(1)}` }])
  assert.equal(await owner.remove(items[0].item_id, {}), 'removed')
  assert.match(await readFile(join(home, 'calls'), 'utf8'), new RegExp(`grok sessions delete ${id(1)}\\ngrok sessions delete ${id(2)}`, 'u'))
  assert.deepEqual(await Promise.all([1, 2, 3, 4].map(n => here(join(home, `.grok/sessions/p/${id(n)}`)))), [false, false, true, true])
})

test('the Codex history database gives its free pages back and keeps its rows', async t => {
  const { home } = await fixture(t)
  await mkdir(join(home, '.codex'), { recursive: true })
  const path = join(home, '.codex/thread_history_1.sqlite')
  let database = new DatabaseSync(path)
  database.exec('PRAGMA auto_vacuum = INCREMENTAL; PRAGMA journal_mode = WAL; CREATE TABLE t (x blob)')
  for (let n = 0; n < 200; n++) database.prepare('INSERT INTO t VALUES (zeroblob(100000))').run()
  database.exec('DELETE FROM t WHERE rowid > 1')
  database.close()
  assert.deepEqual(await seat.call(home, { op: 'compactCodex', home }), {})
  database = new DatabaseSync(path)
  t.after(() => database.close())
  assert.deepEqual([database.prepare('PRAGMA freelist_count').get().freelist_count, database.prepare('SELECT count(*) AS n FROM t').get().n], [0, 1])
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

// The real codex CLI on a scratch CODEX_HOME: a stub that removes one file cannot show what a delete takes with it.
const skip = spawnSync('codex', ['--version']).status === 0 ? false : 'no codex CLI'

async function codexHome(t) {
  const root = await mkdtemp(join(tmpdir(), 'retention-codex-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const home = join(root, 'home'), base = join(home, '.codex')
  await mkdir(join(base, 'sessions'), { recursive: true })
  const cli = n => spawnSync('codex', ['delete', '--force', id(n)], { env: { ...process.env, HOME: home, CODEX_HOME: base }, encoding: 'utf8', timeout: 120_000 })
  const rollout = async (n, { at = old, meta = {}, suffix = '', zst = false } = {}) => {
    const path = join(base, 'sessions/2027/01/01', `rollout-2027-01-01T00-00-00-${id(n)}${suffix}.jsonl${zst ? '.zst' : ''}`)
    const timestamp = '2027-01-01T00:00:00.000Z'
    const lines = [
      { type: 'session_meta', payload: { id: id(n), session_id: id(n), timestamp, cwd: root, originator: 'codex_cli_rs', cli_version: '0.177.3', source: 'cli', model_provider: 'openai', ...meta } },
      { type: 'event_msg', payload: { type: 'user_message', message: 'hello', images: [], local_images: [], text_elements: [] } },
    ].map(line => JSON.stringify({ timestamp, ...line }) + '\n').join('')
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, zst ? zstdCompressSync(lines) : lines)
    await utimes(path, at, at)
    return path
  }
  // The CLI makes its databases on first use.
  await rollout(99)
  assert.equal(cli(99).status, 0)
  const sql = async (prefix, statement, ...values) => {
    const name = (await readdir(base)).filter(file => new RegExp(`^${prefix}_\\d+[.]sqlite$`, 'u').test(file)).sort().at(-1)
    assert.ok(name, `the CLI made a ${prefix} database`)
    const database = new DatabaseSync(join(base, name))
    try { database.prepare(statement).run(...values) } finally { database.close() }
  }
  const edge = (parent, child) => sql('state', 'INSERT INTO thread_spawn_edges VALUES (?, ?, ?)', id(parent), id(child), 'closed')
  const list = async (mode = 'delete') => (await handle({ op: 'list', home, root, before: Date.parse('2027-02-01T00:00:00Z'), held: [], mode })).items.filter(item => item.harness === 'codex')
  const remove = item => handle({ op: 'remove', home, item: { ...item, before: Date.parse('2027-02-01T00:00:00Z') } })
  return { root, home, base, rollout, edge, sql, list, remove }
}

test('a Codex family is one item: a reverted thread file and a compressed child are listed, and leave together', { skip }, async t => {
  const { rollout, edge, list, remove } = await codexHome(t)
  const files = [await rollout(1), await rollout(1, { suffix: `_${id(50)}` }), await rollout(2, { zst: true }), await rollout(3)]
  await edge(1, 2); await edge(2, 3)
  const items = await list()
  assert.equal(items.length, 1)
  assert.deepEqual([items[0].id, items[0].ids, items[0].order, items[0].paths.length], [id(1), [id(1), id(2), id(3)], [id(3), id(2), id(1)], 4])
  assert.equal((await remove(items[0])).outcome, 'removed')
  assert.deepEqual(await Promise.all(files.map(here)), [false, false, false, false])
})

test('a newer Codex member keeps the family, also one that appeared after the listing', { skip }, async t => {
  const { rollout, edge, list, remove } = await codexHome(t)
  const parent = await rollout(1)
  const [item] = await list()
  const child = await rollout(2, { at: recent })
  await edge(1, 2)
  assert.deepEqual(await list(), [])
  assert.equal((await remove(item)).outcome, 'changed')
  assert.deepEqual([await here(parent), await here(child)], [true, true])
})

test('a Codex child only the database holds keeps the family in move mode and counts in the age in delete mode', { skip }, async t => {
  const { base, rollout, edge, sql, list } = await codexHome(t)
  await rollout(1)
  await edge(1, 2)
  // A delete alone does not create the history database; these are the two columns retention reads.
  const history = new DatabaseSync(join(base, 'thread_history_1.sqlite'))
  history.exec('CREATE TABLE thread_items (thread_id text, turn_id text, item_id text, rollout_ordinal int, created_at_ms int, item_json text); CREATE TABLE thread_turns (thread_id text)')
  history.close()
  await sql('thread_history', 'INSERT INTO thread_items (thread_id, turn_id, item_id, rollout_ordinal, created_at_ms, item_json) VALUES (?, ?, ?, 1, 1, ?)', id(2), 't', 'i', '{}')
  const updated = at => sql('state', "INSERT OR REPLACE INTO threads (id, rollout_path, created_at, updated_at, updated_at_ms, source, model_provider, cwd, title, sandbox_policy, approval_mode) VALUES (?, '', 1, 1, ?, 'cli', 'openai', '', '', '', '')", id(2), at.getTime())
  await updated(recent)
  assert.deepEqual(await list(), [])
  await updated(old)
  assert.equal((await list()).length, 1)
  assert.deepEqual(await list('move'), [])
})

test('a Codex fork and its base are one item and the fork leaves first; a newer fork keeps the base', { skip }, async t => {
  const { rollout, list, remove } = await codexHome(t)
  const base = await rollout(1)
  const fork = await rollout(2, { meta: { forked_from_id: id(1), history_base: { thread_id: id(1), end_ordinal_exclusive: 1, end_byte_offset: 0 } } })
  const [item] = await list()
  assert.deepEqual([item.ids, item.order], [[id(1), id(2)], [id(2), id(1)]])
  await utimes(fork, recent, recent)
  assert.deepEqual(await list(), [])
  await utimes(fork, old, old)
  assert.equal((await remove(item)).outcome, 'removed')
  assert.deepEqual([await here(base), await here(fork)], [false, false])
})

test('a refused Codex delete removes nothing and its reason reaches the log', { skip }, async t => {
  const { root, home, base, rollout } = await codexHome(t)
  const record = await rollout(1)
  // Another app server has the thread open, so ours is refused.
  const holder = spawn('codex', ['app-server', '--stdio'], { env: { ...process.env, HOME: home, CODEX_HOME: base }, stdio: ['pipe', 'pipe', 'ignore'] })
  t.after(() => holder.kill('SIGKILL'))
  const resumed = new Promise((resolve, reject) => {
    let text = ''
    holder.stdout.on('data', chunk => { text += chunk; const line = text.split('\n').find(line => line.startsWith('{"id":2,')); if (line) resolve(JSON.parse(line)) })
    holder.on('exit', () => reject(new Error(`holder exited: ${text}`)))
  })
  for (const message of [{ id: 1, method: 'initialize', params: { clientInfo: { name: 'holder', version: '1' } } }, { method: 'initialized' }, { id: 2, method: 'thread/resume', params: { threadId: id(1) } }]) holder.stdin.write(`${JSON.stringify(message)}\n`)
  const answer = await resumed
  assert.ok(answer.result, JSON.stringify(answer.error))

  const logged = []
  t.mock.method(console, 'error', line => logged.push(line))
  const aiterm = { call: async () => ({ structuredContent: { sessions: [], unreadable_sessions: [] } }) }
  const owner = createTranscriptsRetention({ root, home, aiterm, seat })
  const [{ item_id: item }] = await owner.list({ before: new Date('2027-02-01T00:00:00Z') })
  await assert.rejects(owner.remove(item, { mode: 'delete' }), { code: 'RETENTION_CODEX_DELETE_FAILED' })
  assert.equal(await here(record), true)
  const line = JSON.parse(logged[0])
  assert.deepEqual([line.item, line.thread], [item, id(1)])
  assert.match(line.reason, /active writer/u)
})

test('an OpenCode family is copied through the CLI and removed deepest first, only while nothing in it changed', async t => {
  const { root, home, file } = await fixture(t)
  await file('bin/opencode', `#!/usr/bin/env node
const { appendFileSync } = require('node:fs'), { DatabaseSync } = require('node:sqlite')
const [, verb, , session] = process.argv.slice(2)
appendFileSync(process.env.HOME + '/calls', verb + ' ' + session + ' ' + process.env.BELLTEAM_OPENCODE_HOOKS + '\\n')
if (verb === 'export') process.stdout.write(JSON.stringify({ info: { id: session } }))
else new DatabaseSync(process.env.HOME + '/.local/share/opencode/opencode.db').prepare('DELETE FROM session_v2 WHERE id = ?').run(session)
`)
  await chmod(join(home, 'bin/opencode'), 0o755)
  await mkdir(join(home, '.local/share/opencode'), { recursive: true })
  const database = new DatabaseSync(join(home, '.local/share/opencode/opencode.db'))
  database.exec('CREATE TABLE session_v2 (id TEXT, parent_id TEXT, fork_session_id TEXT, directory TEXT, time_updated INTEGER); CREATE TABLE session_message (session_id TEXT, time_updated INTEGER)')
  const session = (name, parent, directory, at = old) => database.prepare('INSERT INTO session_v2 VALUES (?, ?, NULL, ?, ?)').run(name, parent, directory, at.getTime())
  const inside = join(root, 'bots/a')
  session('ses_a', null, inside)
  session('ses_b', 'ses_a', inside)
  session('ses_new', null, inside)
  session('ses_newchild', 'ses_new', inside, recent)
  session('ses_out', null, '/home/someone/own')
  session('ses_held', null, inside)
  database.close()

  const aiterm = { call: async () => ({ structuredContent: { sessions: [{ vendor_session_id: 'ses_held' }], unreadable_sessions: [] } }) }
  const owner = createTranscriptsRetention({ root, home, aiterm, seat })
  const items = await owner.list({ before: new Date('2027-02-01T00:00:00Z'), mode: 'move' })
  assert.deepEqual(items, [{ item_id: 'opencode#ses_a' }])
  const before = Date.parse('2027-02-01T00:00:00Z')
  const listedItem = { ...(await handle({ op: 'list', home, root, before, held: ['ses_held'], mode: 'move' })).items[0], before }
  const { files, proof } = await handle({ op: 'describe', home, item: listedItem })
  assert.deepEqual(files.map(path => path.split('/').at(-1)), ['ses_a.json', 'ses_b.json'])
  assert.deepEqual(await handle({ op: 'remove', home, item: listedItem, proof: 'other' }), { outcome: 'changed' })
  assert.deepEqual(await handle({ op: 'remove', home, item: listedItem, proof }), { outcome: 'removed' })
  assert.deepEqual((await readFile(join(home, 'calls'), 'utf8')).trim().split('\n'), ['export ses_a off', 'export ses_b off', 'delete ses_b off', 'delete ses_a off'])
})
