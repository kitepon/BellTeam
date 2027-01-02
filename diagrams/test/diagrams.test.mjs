// Runs the real command on a small repository. Lattice and LikeC4 are the pinned ones from package.json.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { transition } from 'xstate'
import { addedTo } from '../lib/commands.mjs'
import { readMachine } from '../lib/machines.mjs'
import { toMermaid } from '../lib/mermaid.mjs'
import { machineData } from '../lib/views.mjs'

const BIN = fileURLToPath(new URL('../bin/diagrams.mjs', import.meta.url)), made = []
after(() => made.forEach(path => rmSync(path, { recursive: true, force: true })))

const HOUSE = readFileSync(new URL('../../docs/architecture/house.c4', import.meta.url), 'utf8'), GUIDE = readFileSync(new URL('../writing.md', import.meta.url), 'utf8')
const manifest = (id, external = false) => JSON.stringify({ owner: id.toUpperCase(), botId: `bot-${id}`, external, source: external ? [] : [`src/${id}/`] })
const A = `model {
  a = module 'A' {
    metadata { stateless 'nothing to remember' }
    p_go = port 'go' { metadata { entry 'src/a/go.mjs#go' } }
    work = part 'Work' { metadata { source 'src/a/' } }
    st = store 'a.json'
  }
  a -[calls]-> b.p_run
  a.work -[writes]-> a.st { metadata { caller 'src/a/go.mjs#go' } }
}
views {
  view a_function of a { include *, * -> a, a -> * }
  dynamic view a_flow {
    a -> b.p_run 'work'
    a <- b.p_run 'result'
    a.work -> a.st 'saved'
  }
}
`
const B = `model { b = module 'B' { p_run = port 'run' { metadata { entry 'src/b/run.mjs#run' } } } }
`
const FILES = {
  'docs/architecture/house.c4': HOUSE,
  'docs/architecture/modules/a/module.json': manifest('a'), 'docs/architecture/modules/a/module.c4': A,
  'docs/architecture/modules/b/module.json': manifest('b'), 'docs/architecture/modules/b/module.c4': B,
  'src/a/go.mjs': "import { run } from '../b/run.mjs'\nexport function go() { return run() }\n",
  'src/b/run.mjs': 'export function run() { return 1 }\n',
  'src/b/other.mjs': 'export function other() { return 2 }\n',
}

function repository(changes = {}) {
  const root = mkdtempSync(join(tmpdir(), 'diagrams-test-')); made.push(root)
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  const put = files => { for (const [path, text] of Object.entries(files)) { if (text === null) { rmSync(join(root, path), { force: true }); continue } mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text) } }
  const commit = files => { put(files); git('add', '-A'); git('commit', '-q', '-m', 'x', '--allow-empty') }
  git('init', '-q', '-b', 'main'); git('remote', 'add', 'origin', 'https://github.com/example/house.git')
  commit({ ...FILES, ...changes })
  const run = (...args) => { const { status, stdout, stderr } = spawnSync(process.execPath, [BIN, ...args, '--repo', root], { encoding: 'utf8' }); return { status, out: stdout + stderr } }
  return { root, git, put, commit, run, check: () => run('check', '--base', 'main') }
}
const USES_OTHER = "import { run } from '../b/run.mjs'\nimport { other } from '../b/other.mjs'\nexport function go() { return run() + other() }\n"

test('a matching repository passes, and what the owner has to move is listed', () => {
  const { run, check } = repository()
  assert.deepEqual([check().status, /nothing added/u.test(check().out)], [0, true])
  const all = run('check', '--all')
  assert.equal(all.status, 0); assert.match(all.out, /== a: moved; 0 mismatches/u); assert.match(all.out, /== b: not moved, missing: function view, data-flow view, state machine/u)
})

test('a run leaves no copy of the repository behind, also not the one of a run that was killed', () => {
  const { root, check } = repository(), copy = join(root, '.git', 'diagrams', 'checkout')
  mkdirSync(join(copy, '.git'), { recursive: true }); writeFileSync(join(copy, '.git', 'HEAD'), 'ref: refs/heads/main\n'); writeFileSync(join(root, '.git', 'diagrams', 'pid'), '999999999')
  const { status, out } = check()
  assert.equal(status, 0, out); assert.equal(existsSync(copy), false)
})

test('an undrawn use is refused before it is committed, with file, line and what to write; the index stays as it was', () => {
  const { git, put, check } = repository()
  put({ 'src/a/go.mjs': USES_OTHER, 'src/a/new.mjs': 'export const x = 1\n' })
  const { status, out } = check()
  assert.equal(status, 1); assert.match(out, /1 mismatch added/u); assert.match(out, /connection_not_drawn {2}a\.work -> b/u); assert.match(out, /src\/a\/go\.mjs:2/u); assert.match(out, / -> /u)
  assert.equal(git('status', '--porcelain'), ' M src/a/go.mjs\n?? src/a/new.mjs\n')
})

test('a drawn use that is gone, and an anchor that does not exist, are refused', () => {
  const { put, check } = repository()
  put({ 'src/a/go.mjs': 'export function renamed() { return 1 }\n' })
  const { status, out } = check()
  assert.equal(status, 1); assert.match(out, /connection_not_in_code/u); assert.match(out, /anchor_not_found/u)
})

test('a mismatch that main already has stops nobody, also when its file moves', () => {
  const { root, git, put, check } = repository({ 'src/a/go.mjs': USES_OTHER })
  git('checkout', '-q', '-b', 'work'); put({ 'README.md': 'x\n' })
  assert.equal(check().status, 0)
  renameSync(join(root, 'src/b/other.mjs'), join(root, 'src/b/another.mjs')); put({ 'src/a/go.mjs': USES_OTHER.replace('/other.mjs', '/another.mjs') })
  const moved = check(); assert.equal(moved.status, 0, moved.out)
})

test('dividing a module into parts does not turn its old mismatches into new ones', () => {
  const { put, check } = repository({ 'src/b/run.mjs': "import { go } from '../a/go.mjs'\nexport function run() { return go }\n" })
  put({ 'docs/architecture/modules/b/module.c4': B.replace("model { b = module 'B' {", "model { b = module 'B' { inner = part 'Inner' { metadata { source 'src/b/' } }") })
  const { status, out } = check(); assert.equal(status, 0, out)
})

test('an answer is what is written with <-, wherever the two stand in the flow', () => {
  const flow = steps => A.replace("    a -> b.p_run 'work'\n    a <- b.p_run 'result'\n    a.work -> a.st 'saved'", steps)
  const { put, check, run } = repository()
  put({ 'docs/architecture/modules/a/module.c4': flow("    a.work -> a.st 'first'\n    a <- b.p_run 'answer'\n    a -> b.p_run 'next'") })
  assert.equal(check().status, 0, check().out); assert.match(run('show', 'a_flow').out, /-->>\w+: answer[\s\S]*[^-]->>\w+: next/u)
  put({ 'docs/architecture/modules/a/module.c4': flow("    a -> b.p_run 'work'\n    b.p_run -> a 'not an answer'") })
  const wrong = check(); assert.equal(wrong.status, 1); assert.match(wrong.out, /flow_step_not_drawn {2}b\.p_run -> a\n {2}docs\/architecture\/modules\/a\/module\.c4:15\n/u)
})

test('a flow edited in its function is named for reading', () => {
  const { put, check } = repository()
  put({ 'src/b/run.mjs': 'export function run() { return 42 }\n' })
  const { status, out } = check()
  assert.equal(status, 0); assert.match(out, /read again.*a_flow \(src\/b\/run\.mjs#run\)/u)
})

test('top-level code is named by its file, and a change of that file names the flow for reading', () => {
  const { put, check } = repository({ 'src/a/main.mjs': 'export const started = 1\n', 'docs/architecture/modules/a/module.c4': A.replace("caller 'src/a/go.mjs#go'", "caller 'src/a/main.mjs'") })
  put({ 'src/a/main.mjs': 'export const started = 2\n' })
  const { status, out } = check()
  assert.equal(status, 0, out); assert.match(out, /read again.*a_flow \(src\/a\/main\.mjs\)/u)
})

test('our own rules: undrawn step, second writer, unfinished connection, missing caller, file without a part, stray port', () => {
  const { put, check } = repository()
  put({
    'docs/architecture/modules/a/module.c4': A.replace("a.work -> a.st 'saved'", "a.work -> a.st 'saved'\n    b -> a.p_go 'back'").replace("source 'src/a/'", "source 'src/a/nothing.mjs'"),
    'docs/architecture/modules/b/module.c4': `model {
  b = module 'B' { p_run = port 'run' { metadata { entry 'src/b/run.mjs#run' } } late = port 'late' }
  b -[writes]-> a.st { metadata { caller 'src/b/run.mjs#run' } }
  b -[unclassified]-> system.p_programs
  b -[wire]-> system.p_internet
}\n`,
  })
  const { status, out } = check()
  assert.equal(status, 1)
  for (const code of ['flow_step_not_drawn', 'store_two_writers', 'unclassified', 'anchor_missing', 'file_without_part', 'part_source_wrong', 'port_name', 'port_without_entry']) assert.match(out, new RegExp(`^${code} `, 'mu'), code)
})

test('invalid diagrams are refused; when main is invalid, the repair and other work still pass', () => {
  const broken = `${A}\nmodel { a -[calls]-> nowhere.p_x }\n`
  const good = repository(); good.put({ 'docs/architecture/modules/a/module.c4': broken })
  const refused = good.check(); assert.equal(refused.status, 1); assert.match(refused.out, /model_invalid/u); assert.match(refused.out, /modules\/a\/module\.c4:\d+/u); assert.match(refused.out, /correct the name/u); assert.equal(good.run('check', '--all').status, 1)
  const bad = repository({ 'docs/architecture/modules/a/module.c4': broken })
  bad.put({ 'README.md': 'x\n' }); assert.equal(bad.check().status, 0)
  bad.put({ 'docs/architecture/modules/a/module.c4': A }); assert.equal(bad.check().status, 0)
  assert.equal(bad.run('check', '--base', 'no-such-ref').status, 2)
  const json = 'docs/architecture/modules/b/module.json', torn = repository({ [json]: '<<<<<<< HEAD\n{}' })
  torn.put({ 'README.md': 'x\n' }); assert.equal(torn.check().status, 0); torn.put({ [json]: FILES[json] }); assert.equal(torn.check().status, 0)
  good.put({ 'docs/architecture/modules/a/module.c4': A, [json]: '{' }); const unread = good.check(); assert.equal(unread.status, 1); assert.match(unread.out, /model_invalid.*[\s\S]*modules\/b\/module\.json/u)
})

test('the change that brings the system in passes, whatever it lists', () => {
  const { git, put, check } = repository(Object.fromEntries(Object.keys(FILES).filter(path => path.endsWith('.c4')).map(path => [path, ''])))
  for (const path of Object.keys(FILES).filter(path => path.endsWith('.c4'))) git('rm', '-q', path)
  git('commit', '-q', '-m', 'without'); put({ ...FILES, 'src/a/go.mjs': USES_OTHER })
  const { status, out } = check(); assert.equal(status, 0, out); assert.match(out, /no diagrams in this system yet/u)
})

test('a Mermaid drawing is refused on the pages of a moved module and on pages of nobody; an old one stops nobody, and a module still to move lists it', () => {
  const drawing = '```mermaid\nflowchart LR\n```\n', json = 'docs/architecture/modules/a/module.json', page = 'docs/architecture/modules/a/README.md'
  const { put, check, run } = repository({ [json]: JSON.stringify({ ...JSON.parse(FILES[json]), source: ['src/a/', 'docs/a-app.md'] }), 'docs/a-app.md': drawing, 'docs/architecture/modules/b/README.md': drawing })
  assert.equal(check().status, 0); const all = run('check', '--all').out
  assert.match(all, /== a: moved; 1 mismatch\ndrawing_in_page[^\n]*\n {2}docs\/a-app\.md:1\n/u); assert.match(all, /== b: not moved, missing: [^\n]*old diagrams in README\.md; 0 mismatches/u)
  put({ [page]: `# A\n\n${drawing}`, 'docs/loose.md': drawing, 'docs/architecture/modules/b/more.md': drawing })
  const { status, out } = check(); assert.equal(status, 1); assert.match(out, /2 mismatches added/u); assert.match(out, /drawing_in_page[^\n]*\n {2}docs\/architecture\/modules\/a\/README\.md:3\n/u); assert.match(out, /docs\/loose\.md:1/u)
  put({ [page]: '```json\n{}\n```\nmermaid\n', 'docs/loose.md': null }); assert.equal(check().status, 0, check().out)
})

test('a table of states and events is refused on the pages of a moved module and on pages of nobody; an old one stops nobody', () => {
  const table = (...header) => `\n| ${header.join(' | ')} |\n|${' --- |'.repeat(header.length)}\n| x | y | z |\n`
  const page = 'docs/architecture/modules/a/README.md', old = table('State', 'Event', 'Next state')
  const { put, check, run } = repository({ [page]: old, 'docs/architecture/modules/b/README.md': old })
  assert.equal(check().status, 0); assert.match(run('check', '--all').out, /== a: moved; 1 mismatch\nstate_table[^\n]*\n {2}docs\/architecture\/modules\/a\/README\.md:2\n[\s\S]*== b: [^\n]*; 0 mismatches/u)
  put({ [page]: `${old}${table('状態 \\ 事象', '期限', '断線')}`, 'docs/loose.md': table('Session', 'Event', 'Next'), 'docs/architecture/modules/b/more.md': old })
  const { status, out } = check(); assert.equal(status, 1); assert.match(out, /2 mismatches added/u); assert.match(out, /a\/README\.md:6/u); assert.match(out, /docs\/loose\.md:2/u)
  put({ [page]: table('Event', 'Result') + table('Condition', 'Shown', 'What happens next') + 'State, event, next\n', 'docs/loose.md': null })
  assert.equal(check().status, 0, check().out)
})

test('text that a product publishes may hold a drawing or a state table; design pages and READMEs beside it may not, and its code and machines are read', () => {
  const page = '```mermaid\nflowchart LR\n```\n\n| State | Event | Next state |\n| --- | --- | --- |\n| x | y | z |\n'
  const all = paths => Object.fromEntries(paths.map(path => [path, page])), { put, check } = repository()
  put(all(['content/post/one.md', 'articles/two.md', 'src/a/content/en/spec/three.md', 'site/src/content/docs/four.md', 'README.md', 'README.ja.md', 'README.zh-Hans.md']))
  assert.equal(check().status, 0, check().out)
  const counted = ['docs/content/one.md', 'docs/articles/two.md', 'src/a/legal-content/three.md', 'src/a/Content/four.md', 'src/a/five.md', 'content/README.md', 'articles/README.ja.md', 'site/content/README.zh-Hans.md']
  put(all(counted)); const { status, out } = check(); assert.equal(status, 1); assert.match(out, new RegExp(`${counted.length * 2} mismatches added`, 'u'))
  for (const path of counted) for (const line of [1, 5]) assert.ok(out.includes(`  ${path}:${line}\n`), `${path}:${line}\n${out}`)
  put(Object.fromEntries(counted.map(path => [path, null])))
  put({ 'src/a/content/load.mjs': "import { other } from '../../b/other.mjs'\nexport const load = other\n", 'src/a/content/job.machine.json': '{}' })
  const code = check().out; assert.match(code, /connection_not_drawn[\s\S]*src\/a\/content\/load\.mjs:1/u); assert.match(code, /src\/a\/content\/job\.machine\.json/u)
})

test('outside documents, the front page, and the ports of a product whose code is elsewhere are not left to move', () => {
  const drawing = '```mermaid\nflowchart LR\n```\n', json = 'docs/architecture/modules/a/module.json', far = 'docs/architecture/modules/far'
  const { run } = repository({ [json]: JSON.stringify({ ...JSON.parse(FILES[json]), source: ['src/a/', 'rag/a/', 'README.md', 'README.ja.md'] }), 'rag/a/raw/page.md': drawing, 'README.md': drawing, 'README.ja.md': drawing,
    [`${far}/module.json`]: JSON.stringify({ ...JSON.parse(manifest('far', true)), source: ['test/far.test.mjs'] }), [`${far}/module.c4`]: "model { far = external 'Far' { p_mcp = port 'mcp' }\n far -[wire]-> b.p_run 'HTTP' { metadata { callee 'src/b/run.mjs#run' } } }\n", 'test/far.test.mjs': 'export {}\n' })
  const { out } = run('check', '--all')
  assert.match(out, /== a: moved; 0 mismatches/u); assert.match(out, /== far: moved; 0 mismatches/u); assert.doesNotMatch(out, /port_without_entry|anchor_missing/u)
})

test('the function view shows a module that is used and does not use back, and one that only uses', () => {
  const flow = view => { const { status, out } = repository().run('show', view); assert.equal(status, 0, out); const id = title => new RegExp(`(\\w+)\\["${title}"\\]`, 'u').exec(out)?.[1]; return { out, id } }
  const { out, id } = flow('a_function')
  assert.ok(id('A') && id('B'), out); assert.match(out, new RegExp(`${id('A')} -->\\|"calls"\\| ${id('B')}`, 'u'))
})

test('show, model and usage', () => {
  const { root, run } = repository({ 'src/b/job.machine.json': JSON.stringify({ id: 'job', version: '1', initial: 'idle', states: { idle: { tags: ['open-ended'], description: 'until GO', on: { GO: { target: 'end', guard: { type: 'ok' } } } }, end: { type: 'final' } } }) })
  assert.match(run('show').out, /^a_flow\t/mu); assert.match(run('show', 'a_flow').out, /^sequenceDiagram/u); assert.match(run('show', 'a_function').out, /^flowchart/u)
  assert.match(run('show', 'job').out, /^stateDiagram-v2[\s\S]*GO \[ok\]/u); assert.equal(run('show', 'nothing').status, 1)
  const model = JSON.parse(run('model', '--ref', 'HEAD').out)
  assert.deepEqual([model.schema, model.modules.find(one => one.id === 'a').stores, model.machines], ['diagrams.model.v1', [{ id: 'a.st' }], [{ id: 'job', module: 'b', file: 'src/b/job.machine.json' }]])
  assert.equal(run('nonsense').status, 2); assert.ok(existsSync(root))
})

test('a repository without diagrams: a snapshot is no failure and writes nothing, and the messages name the guide', () => {
  const { root, commit, run } = repository(), out = `${root}.json`; made.push(out)
  commit(Object.fromEntries(Object.keys(FILES).filter(path => path.endsWith('.c4')).map(path => [path, null])))
  const first = run('snapshot', '--out', out); assert.deepEqual([first.status, existsSync(out)], [0, false], first.out)
  for (const [command, status] of [['check', 2], ['show', 1], ['model', 1]]) { const { status: got, out: text } = run(command); assert.equal(got, status, command); assert.match(text, /no \.c4 file/u); assert.ok(existsSync(text.trim().split(' ').at(-1)), text) }
})

test('the house.c4 that the guide gives to a new repository is the one BellTeam uses', () => {
  assert.equal(`${/```likec4\n([^]*?)```/u.exec(GUIDE)[1]}`, HOUSE)
})

test('a Python product in a directory of its repository: paths start at the root, its tests are left out', () => {
  const shop = (id, uses = '') => ({ [`docs/architecture/modules/${id}/module.json`]: JSON.stringify({ owner: id, source: [`apps/shop/${id}/`] }),
    [`docs/architecture/modules/${id}/module.c4`]: `model {\n  ${id} = module '${id}' { p_run = port 'run' { metadata { entry 'apps/shop/${id}/main.py#run' } } all = part 'All' { metadata { source 'apps/shop/${id}/main.py' } } }\n  ${uses}\n}\n` })
  const ab = repository({ ...shop('a', 'a.all -[calls]-> b.p_run'), ...shop('b'), 'apps/shop/a/main.py': 'from ..b.main import run as other\n\ndef run():\n    return other()\n', 'apps/shop/b/main.py': 'def run():\n    return 1\n',
    'apps/shop/a/tests/test_main.py': 'from ...b import hidden\n', 'apps/shop/a/test_more.py': 'import subprocess\n' })
  const all = ab.run('check', '--all'); assert.match(all.out, /2 modules moved, 0 mismatches/u, all.out)
  ab.put({ ...shop('a') }); const { status, out } = ab.check()
  assert.equal(status, 1); assert.match(out, /connection_not_drawn[^]*apps\/shop\/a\/main\.py:1/u)
})

test('a test file beside the code is no code for Lattice either', () => {
  const { put, check } = repository()
  for (const name of ['go.test.mjs', 'go.spec.mjs']) put({ [`src/a/${name}`]: "import http from 'node:http'\nimport { other } from '../b/other.mjs'\nhttp.createServer(other)\n" })
  const { status, out } = check()
  assert.equal(status, 0, out); assert.match(out, /nothing added/u)
})

test('a shallow clone: work that is not committed, and a commit made after the first run, are compared', () => {
  const { root } = repository(), clone = mkdtempSync(join(tmpdir(), 'diagrams-test-')); made.push(clone)
  const git = (...args) => execFileSync('git', ['-C', clone, '-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  const check = () => { const { status, stdout, stderr } = spawnSync(process.execPath, [BIN, 'check', '--repo', clone], { encoding: 'utf8' }); return [status, /connection_not_drawn/u.test(stdout), stderr] }
  git('clone', '-q', '--depth', '1', `file://${root}`, '.')
  assert.equal(git('rev-parse', '--is-shallow-repository'), 'true\n')
  assert.deepEqual(check(), [0, false, ''])
  writeFileSync(join(clone, 'src/a/go.mjs'), USES_OTHER)
  assert.deepEqual(check(), [1, true, ''])
  git('commit', '-qam', 'x')
  assert.deepEqual(check(), [1, true, ''])
})

test('a module in C++ needs its diagrams like any other, and the machine it loads must be flat', () => {
  const { put, check, run } = repository({ 'docs/architecture/modules/b/module.c4': B.replace('src/b/run.mjs#run', 'src/b/run.cpp#run'), 'src/b/run.mjs': null, 'src/b/other.mjs': null, 'src/b/run.cpp': 'int run() { return 1; }\n', 'src/a/go.mjs': 'export function go() { return 1 }\n', 'docs/architecture/modules/a/module.c4': A.replace('a -[calls]-> b.p_run', "a -[wire]-> b.p_run { metadata { caller 'src/a/go.mjs#go' callee 'src/b/run.cpp#run' } }") })
  assert.match(run('check', '--all').out, /== b: not moved, missing: function view[^]*1 of 2 modules moved, 0 mismatches/u)
  put({ 'src/b/run.cpp': 'int run() { return load("job.machine.json"); }\n', 'src/b/job.machine.json': JSON.stringify({ id: 'job', version: '1', initial: 'idle', states: { idle: { after: { 5: { target: 'end' } } }, end: { type: 'final' } } }) })
  assert.match(check().out, /^machine_not_flat/mu)
})

test('a snapshot names what is new since the last one, for moved modules, and a failure keeps the old file', () => {
  const { root, commit, run } = repository(), out = join(root, '..', `${root.split('/').at(-1)}.json`); made.push(out)
  const read = () => JSON.parse(readFileSync(out, 'utf8'))
  assert.equal(run('snapshot', '--out', out).status, 0)
  const first = read(); assert.deepEqual([first.schema, first.repository, first.previous_commit, first.new_findings], ['diagrams.snapshot.v1', 'example/house', null, []])
  assert.deepEqual(first.modules.map(one => [one.id, one.moved, one.file]), [['a', true, 'docs/architecture/modules/a/module.c4'], ['b', false, 'docs/architecture/modules/b/module.c4']])
  assert.deepEqual(first.modules[0].neighbours, [{ module: 'b', direction: 'out', port: 'b.p_run', botId: 'bot-b' }])
  commit({ 'src/a/go.mjs': USES_OTHER }); assert.equal(run('snapshot', '--out', out).status, 0)
  const second = read(); assert.equal(second.previous_commit, first.commit); assert.deepEqual(second.new_findings.map(index => second.findings[index]).map(one => [one.code, one.modules]), [['connection_not_drawn', ['a', 'b']]])
  assert.equal(run('snapshot', '--out', out).status, 0); assert.deepEqual(read().new_findings, [])
  commit({ 'docs/architecture/modules/a/module.c4': 'model { nonsense' }); assert.equal(run('snapshot', '--out', out).status, 1); assert.equal(read().commit, second.commit)
})

test('a snapshot carries every view as nodes and lines; an older file without them is made again at the same commit and reports nothing as new', () => {
  const writes = "a.work -[writes]-> a.st { metadata { caller 'src/a/go.mjs#go' } }"
  const { root, run } = repository({ 'src/a/go.mjs': USES_OTHER, 'docs/architecture/modules/a/module.c4': A.replace(writes, `${writes.replace('a.st', "a.st 'at the end'")}\n  a.work -[reads]-> a.st 'at the start' { metadata { caller 'src/a/go.mjs#go' } }`) }), out = join(root, '..', `${root.split('/').at(-1)}.json`); made.push(out)
  const read = () => JSON.parse(readFileSync(out, 'utf8')), file = 'docs/architecture/modules/a/module.c4'
  assert.equal(run('snapshot', '--out', out).status, 0)
  const first = read(), { a_function, a_flow, index } = first.views
  assert.deepEqual(Object.keys(first.views), Object.keys(first.mermaid)); assert.deepEqual([index.kind, index.module, index.file], ['index', '', 'docs/architecture/house.c4'])
  assert.deepEqual([a_function.kind, a_function.module, a_function.file], ['module', 'a', file]); assert.deepEqual(a_function.nodes.find(one => one.id === 'a.st'), { id: 'a.st', parent: 'a', title: 'a.json', kind: 'store' })
  assert.deepEqual(a_function.edges.find(one => one.to === 'a.st'), { from: 'a.work', to: 'a.st', label: 'reads, writes', answer: false }, 'one line for two connections names both kinds')
  assert.equal(a_flow.kind, 'flow'); assert.deepEqual(a_flow.edges, [{ from: 'a', to: 'b.p_run', label: 'work', answer: false }, { from: 'b.p_run', to: 'a', label: 'result', answer: true }, { from: 'a.work', to: 'a.st', label: 'saved', answer: false }])
  assert.ok(first.findings.length); writeFileSync(out, JSON.stringify({ ...first, views: undefined }))
  assert.equal(run('snapshot', '--out', out).status, 0)
  const again = read(); assert.deepEqual([again.commit, again.new_findings], [first.commit, []]); assert.deepEqual(again.views.a_flow, a_flow)
})

test('a machine as nodes and lines: several starts, any state, timers, actions, and the machine itself as a target', () => {
  const to = (target, more) => ({ target, ...more }), data = definition => machineData(readMachine(JSON.stringify({ id: 'm', version: '1', ...definition })).machine, { module: 'b', file: 'm.machine.json' })
  const one = data({ initial: 'a', on: { STOP: to('.end'), RESET: to('#m') }, states: { a: { entry: [{ type: 'go' }], on: { SEEN: { actions: [{ type: 'note' }] }, X: to('p', { guard: { type: 'ok' } }) }, after: { 300: to('end') } }, p: { type: 'parallel', states: { l: {}, r: {} } }, end: { type: 'final' } } })
  assert.deepEqual([one.kind, one.module, one.title, one.file], ['machine', 'b', 'm', 'm.machine.json'])
  assert.deepEqual(one.nodes, [{ id: 'm.a', parent: null, title: 'a, entry / go', kind: 'state', initial: true }, { id: 'm.p', parent: null, title: 'p', kind: 'parallel' }, { id: 'm.p.l', parent: 'm.p', title: 'l', kind: 'state', initial: true }, { id: 'm.p.r', parent: 'm.p', title: 'r', kind: 'state', initial: true }, { id: 'm.end', parent: null, title: 'end', kind: 'final' }])
  assert.deepEqual(one.edges.map(({ from, to, label }) => [from, to, label]), [['m.a', 'm.a', 'SEEN / note'], ['m.a', 'm.p', 'X [ok]'], ['m.a', 'm.end', '300 ms'], [null, 'm.end', 'STOP'], [null, 'm.a', 'RESET']])
  const text = toMermaid(one); assert.match(text, /\[\*\] --> n0\n/u); assert.match(text, /state n\d \{\n.*\n {4}--\n/u); assert.match(text, /from any state on STOP/u)
  const top = data({ type: 'parallel', on: { RESET: to('#m') }, states: { l: {}, r: {} } })
  assert.deepEqual(top.nodes.map(node => node.initial), [true, true]); assert.deepEqual(top.edges.map(edge => edge.to), ['m.l', 'm.r'])
})

test('a machine that the code stops loading is refused, though a list and a comment still name it', () => {
  const machine = { id: 'job', version: '1', initial: 'idle', states: { idle: { tags: ['open-ended'], description: 'until GO', on: { GO: { target: 'end' } } }, end: { type: 'final' } } }
  const code = line => `// States in job.machine.json.\n${line}\nexport function run() { return job }\n`
  const { put, check } = repository({ 'src/b/job.machine.json': JSON.stringify(machine), 'src/b/pack.py': "FILES = ['src/b/job.machine.json']\n", 'src/b/run.mjs': code("import job from './job.machine.json' with { type: 'json' }") })
  assert.equal(check().status, 0, check().out)
  put({ 'src/b/run.mjs': code("const job = { initial: 'other' }") })
  const { status, out } = check()
  assert.equal(status, 1, out); assert.match(out, /1 mismatch added/u); assert.match(out, /machine_not_loaded {2}job\n {2}src\/b\/job\.machine\.json/u)
})

test('machine rules: every state can be reached and has a way out', () => {
  const codes = states => readMachine(JSON.stringify({ id: 'm', version: '1', initial: 'a', states })).problems.map(one => `${one.code} ${one.state}`)
  const end = { type: 'final' }, to = target => ({ target })
  assert.deepEqual(codes({ a: { after: { 5: to('b') } }, b: end }), [])
  assert.deepEqual(codes({ a: { on: { X: to('b') } }, b: end, c: end }), ['machine_no_exit a', 'machine_unreachable c'])
  assert.deepEqual(codes({ a: { always: [to('b')] }, b: {} }), ['machine_no_exit b'])
  assert.deepEqual(codes({ a: { tags: ['open-ended'], on: { X: to('b') } }, b: end }), ['machine_no_exit a'], 'open-ended needs a description')
  assert.deepEqual(codes({ a: { type: 'parallel', after: { 9: to('b') }, states: { l: { initial: 'x', states: { x: { on: { GO: to('y') } }, y: end } }, r: { initial: 'z', states: { z: {} } } } }, b: end }), [])
  assert.deepEqual(codes({ a: { on: { X: to('gone') } } }), ['machine_invalid '])
  assert.deepEqual(codes({ a: { invoke: {} } }), ['machine_invalid a'])
})

test('a machine that a script loads must be flat; a packing list and a script of another module do not load it', () => {
  const flat = { id: 'job', version: '1', initial: 'idle', states: { idle: { tags: ['open-ended'], description: 'until GO', on: { GO: { target: 'end' } } }, end: { type: 'final' } } }
  const timed = { ...flat, states: { ...flat.states, idle: { after: { 5: { target: 'end' } } } } }, file = 'src/b/job.machine.json', json = JSON.stringify
  const codes = files => { const { put, check } = repository(); put(files); return check().out.match(/^machine_\w+/gmu) ?? [] }
  const loads = { 'src/b/run.sh': 'next() { node -p x "$here/job.machine.json"; }\n' }
  assert.deepEqual(codes({ ...loads, [file]: json(flat) }), [])
  assert.deepEqual(codes({ ...loads, [file]: json(timed) }), ['machine_not_flat'])
  assert.deepEqual(codes({ 'src/b/run.py': "Path(__file__).with_name('job.machine.json')\n", 'src/b/use.mjs': "import job from './job.machine.json' with { type: 'json' }\n", [file]: json(timed) }), ['machine_not_flat'], 'also when JavaScript runs it too')
  assert.deepEqual(codes({ 'src/b/pack.py': "FILES = ['src/b/job.machine.json']\n", 'src/a/run.sh': 'cat job.machine.json\n', 'src/b/other.sh': 'cat big-job.machine.json\n', 'test/run.sh': 'cat job.machine.json\n', 'src/b/use.mjs': "import job from './job.machine.json' with { type: 'json' }\n", [file]: json(timed) }), [])

  const places = (idle, more = {}) => readMachine(json({ ...flat, ...more, states: { ...flat.states, idle: { ...flat.states.idle, ...idle } } }), true).problems.map(one => `${one.code} ${one.state}`)
  assert.deepEqual(places({}), [])
  for (const idle of [{ entry: [{ type: 'go' }] }, { on: { GO: [{ target: 'end' }] } }, { on: { GO: { target: 'end' }, '*': { target: 'end' } } }, { on: { GO: { target: '#job.end' } } }, { on: { GO: { target: 'end', guard: { type: 'ok' } } } }, { on: { GO: { target: 'end' }, SEEN: { description: 'no target' } } }]) assert.deepEqual(places(idle), ['machine_not_flat idle'], json(idle))
  assert.deepEqual(places({}, { on: { STOP: { target: '.end' } } }), ['machine_not_flat '])
})

test('the shell and Python lines of the guide give the next state that XState gives', () => {
  const guide = GUIDE.split('### A flat machine in any language')[1]
  const lines = language => guide.match(new RegExp(`\`{3}${language}\n([^]*?)\`{3}`, 'u'))[1]
  const { root, put } = repository(), to = target => ({ target }), open = { tags: ['open-ended'], description: 'until an event' }
  const definition = { id: 'job', version: '1', initial: 'idle', states: { idle: { ...open, on: { GO: to('busy') } }, busy: { ...open, on: { GO: to('busy'), DONE: to('end'), LOST: to('idle') } }, end: { type: 'final' } } }
  const { machine, problems } = readMachine(JSON.stringify(definition), true); assert.deepEqual(problems, [])
  put({ 'job.machine.json': JSON.stringify(definition), 'run.sh': `set -e\nhere=$(cd "$(dirname "$0")" && pwd)\n${lines('sh')}new=$(next "$1" "$2")\necho "next:$new"\n`, 'run.py': `import json, sys\nfrom pathlib import Path\n${lines('python')}print('next:' + (next_state(*sys.argv[1:]) or ''))\n` })
  const run = (program, file, ...args) => spawnSync(program, [join(root, file), ...args], { encoding: 'utf8' })
  for (const state of Object.keys(definition.states)) for (const event of ['GO', 'DONE', 'LOST', 'OTHER']) {
    const expected = transition(machine, machine.resolveState({ value: state }), { type: event })[0].value
    for (const answer of [run('sh', 'run.sh', state, event), run('python3', 'run.py', state, event)]) assert.equal(answer.stdout.trim().slice(5) || state, expected, `${state} ${event} ${answer.stderr}`)
  }
  for (const answer of [run('sh', 'run.sh', 'gone', 'GO'), run('python3', 'run.py', 'gone', 'GO')]) { assert.notEqual(answer.status, 0); assert.equal(answer.stdout, '') }
})

test('added = after minus before, with renames in the key', () => {
  const one = (code, ...key) => ({ code, key })
  assert.deepEqual(addedTo([one('x', 'a', 'old.mjs')], [one('x', 'a', 'new.mjs'), one('x', 'b', 'new.mjs')], new Map([['old.mjs', 'new.mjs']])), [one('x', 'b', 'new.mjs')])
})
