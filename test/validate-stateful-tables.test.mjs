import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { evaluateDiff, extractTestTitles, globToRegExp, scanFixtureText, validateStateful, validateTable } from '../scripts/validate-stateful-tables.mjs'

const HEAD = '| Row ID | State | Event | Next State | Exit/Abort | Test ID |\n| --- | --- | --- | --- | --- | --- |\n'
const table = (...rows) => ['intro', '<!-- stateful-table:start -->', HEAD + rows.join('\n'), '<!-- stateful-table:end -->', ''].join('\n')
const GOOD = [
  '| send-ok | Sending | reply done | Idle | - | t-send |',
  '| send-stop | Sending | stop signal | Stopped | GW_STOPPED | t-stop, t-send |',
]
const titles = ['t-send: sends', 't-stop: stops']
const check = (markdown, testTitles = titles) => validateTable({ module: 'm', markdown, testTitles })

test('stateful: a valid table passes', () => assert.deepEqual(check(table(...GOOD)), []))

test('stateful: not exactly one block is rejected', () => {
  assert.match(check('no table')[0], /found 0 start and 0 end/u)
  assert.match(check(table(...GOOD) + table(...GOOD))[0], /found 2 start and 2 end/u)
  assert.match(check('<!-- stateful-table:end -->\n<!-- stateful-table:start -->')[0], /before the start/u)
})

test('stateful: a second State/Event table outside the block is rejected', () => {
  const second = '\n| State | Event | Next |\n| --- | --- | --- |\n| A | b | C |\n'
  assert.match(check(table(...GOOD) + second).join('\n'), /second State\/Event table/u)
})

test('stateful: header, cell count, empty cell, Row ID shape and duplicates are rejected', () => {
  assert.match(check(table(...GOOD).replace('Next State', 'Next')).join('\n'), /header must be exactly/u)
  assert.match(check(table(...GOOD, '| extra | Sending | e | Idle | - |')).join('\n'), /row has 5 cells/u)
  assert.match(check(table(...GOOD, '| empty | Sending | e | Idle |  | t-send |')).join('\n'), /empty Exit\/Abort/u)
  assert.match(check(table(...GOOD, '| Bad_Id | Sending | e | Idle | - | t-send |')).join('\n'), /Row ID Bad_Id must match/u)
  assert.match(check(table(...GOOD, GOOD[0])).join('\n'), /duplicate Row ID send-ok/u)
})

test('stateful: a non-terminal state needs a bounded abort/stop/timeout/failure exit', () => {
  const noExit = table('| send-ok | Sending | reply done | Idle | - | t-send |')
  assert.match(check(noExit).join('\n'), /state Sending has no abort/u)
  // an abort word without a bounded exit does not count
  assert.match(check(table('| a | Sending | timeout | Waiting | - | t-send |')).join('\n'), /state Sending has no abort/u)
  // a named error code counts as bounded; terminal states need nothing
  assert.deepEqual(check(table('| a | Sending | timeout | Waiting | GW_TIMEOUT | t-send |', '| w | Waiting | stop signal | Stopped | - | t-send |', '| b | Idle | go | Sending | - | t-stop |')), [])
})

test('stateful: every Test ID must appear in a test()/it() title; - is rejected', () => {
  assert.match(check(table(...GOOD), ['t-send: sends']).join('\n'), /Test ID t-stop is in no test/u)
  assert.match(check(table(GOOD[0].replace('t-send', '-'), GOOD[1])).join('\n'), /row send-ok has no Test ID/u)
})

test('stateful: a Test ID matches on token boundaries, not as a substring', () => {
  const one = table('| a | Sending | stop signal | Stopped | GW_STOP | t-send |')
  assert.deepEqual(check(one, ['x t-send y']), [])
  assert.match(check(one, ['t-send-2 longer id']).join('\n'), /Test ID t-send is in no test/u)
  assert.match(check(one, ['not-t-send']).join('\n'), /Test ID t-send is in no test/u)
  assert.match(check(one, ['t-sendx']).join('\n'), /Test ID t-send is in no test/u)
})

test('stateful: a non-terminal Next State must be a State of the table; module terminals extend the closed graph', () => {
  const open = table('| a | Sending | stop signal | Stopped | GW_STOP | t-send |', '| b | Sending | reply | Reading | - | t-send |')
  assert.match(check(open).join('\n'), /Next State Reading is neither a terminal/u)
  const closed = table('| a | Sending | stop signal | Stopped | GW_STOP | t-send |', '| b | Sending | reply | Reading | - | t-send |', '| c | Reading | timeout | Stopped | GW_TIMEOUT | t-send |')
  assert.deepEqual(check(closed), [])
  const custom = table('| a | Waiting | stop signal | Resolved | - | t-send |')
  assert.match(check(custom).join('\n'), /Next State Resolved is neither a terminal/u)
  assert.deepEqual(validateTable({ module: 'm', markdown: custom, testTitles: titles, terminals: ['Resolved'] }), [])
})

test('stateful: fixtures reject real emails, chat ids and query secrets, and allow @example.test', () => {
  assert.deepEqual(scanFixtureText('{"data-identifier":"user@example.test","href":"https://accounts.example.test/signin"}'), [])
  assert.match(scanFixtureText('someone@gmail.com').join('\n'), /email someone@gmail.com/u)
  assert.match(scanFixtureText('https://gemini.google.com/app/4c2fe8a968d50040').join('\n'), /chat id path/u)
  assert.match(scanFixtureText('https://x.example.test/a?token=abcdef123456').join('\n'), /query secret/u)
  assert.deepEqual(scanFixtureText('https://x.example.test/a?page=2&mode=dark'), [])
})

test('stateful: test titles are read from test() and it() calls only', () => {
  const tick = String.fromCharCode(96)
  const source = "test('alpha one', () => {})\nit.skip(\"beta two\", () => {})\nconst x = test_helper('nope')\nawait test(" + tick + 'gamma three' + tick + ', () => {})'
  assert.deepEqual(extractTestTitles(source), ['alpha one', 'beta two', 'gamma three'])
})

test('stateful: globs match inside one path segment unless ** is used', () => {
  assert.ok(globToRegExp('test/gemini-web*.test.mjs').test('test/gemini-web-page.test.mjs'))
  assert.equal(globToRegExp('test/gemini-web*.test.mjs').test('test/sub/gemini-web.test.mjs'), false)
  assert.ok(globToRegExp('test/**/x.test.mjs').test('test/sub/x.test.mjs'))
})

test('stateful: validateStateful reads module.json, table file and declared tests; missing pieces fail', async () => {
  const root = await mkdtemp(join(tmpdir(), 'stateful-'))
  try {
    await mkdir(join(root, 'docs/architecture/modules/m'), { recursive: true })
    await mkdir(join(root, 'test'), { recursive: true })
    await writeFile(join(root, 'docs/architecture/modules/m/README.md'), table(...GOOD))
    await writeFile(join(root, 'test/m.test.mjs'), "test('t-send ok', () => {})\ntest('t-stop ok', () => {})\n")
    const manifests = { m: { stateful: { watch: ['src/m/'], tests: ['test/m*.test.mjs'] } }, other: {} }
    assert.deepEqual(await validateStateful(root, { manifests, trackedFiles: ['test/m.test.mjs'] }), [])
    assert.match((await validateStateful(root, { manifests, trackedFiles: [] })).join('\n'), /matches no tracked file/u)
    assert.match((await validateStateful(root, { manifests: { z: { stateful: { watch: ['src/z/'] } } }, trackedFiles: [] })).join('\n'), /table file .* is missing/u)
    assert.match((await validateStateful(root, { manifests: { m: { stateful: { tests: [] } } }, trackedFiles: [] })).join('\n'), /stateful\.watch must be a non-empty list/u)
    assert.match((await validateStateful(root, { manifests: { m: { stateful: { watch: ['src/m/'], terminals: [] } } }, trackedFiles: [] })).join('\n'), /stateful\.terminals must be a non-empty list/u)
    await mkdir(join(root, 'test/fixtures'), { recursive: true })
    await writeFile(join(root, 'test/fixtures/leak.html'), '<a href="https://gemini.google.com/app/4c2fe8a968d50040">x</a>')
    assert.match((await validateStateful(root, { manifests, trackedFiles: ['test/m.test.mjs', 'test/fixtures/leak.html'] })).join('\n'), /fixtures: test\/fixtures\/leak\.html holds chat id path/u)
  } finally { await rm(root, { recursive: true, force: true }) }
})

const manifests = {
  gw: { title: 'g', owner: 'o', source: ['src/gw', 'Dockerfile'], stateful: { watch: ['src/gw/'], tests: ['test/gw*.test.mjs'] } },
  other: { title: 'o', owner: 'o', source: ['src/other'], stateful: { watch: ['src/other/'], tests: ['test/other*.test.mjs'] } },
}
const evaluate = ({ changedFiles, base = table(...GOOD), head = base, prBody = '' }) =>
  evaluateDiff({ manifests, changedFiles, readBase: () => base, readHead: () => head, prBody })

test('stateful gate: no watched change in a stateful module, or only docs/tests/packaging/other modules, passes', () => {
  assert.deepEqual(evaluate({ changedFiles: ['src/other-unrelated/a.mjs', 'Dockerfile', 'docs/architecture/modules/gw/README.md', 'test/gw.test.mjs'] }), [])
})

test('stateful gate: a changed table block passes without a PR body line', () => {
  assert.deepEqual(evaluate({ changedFiles: ['src/gw/a.mjs'], head: table(GOOD[0], GOOD[1], '| new | Sending | e | Idle | - | t-send |') }), [])
})

test('stateful gate: a watched change without table change or claim fails naming the module and printing the hint', () => {
  const errors = evaluate({ changedFiles: ['src/gw/a.mjs'] })
  assert.equal(errors.length, 1)
  assert.match(errors[0], /^gw: src\/gw\/a\.mjs changed without a change inside the stateful-table block/u)
  assert.match(errors[0], /Stateful-Contract-Rows: gw\/send-ok$/u)
})

test('stateful gate: module-qualified Stateful-Contract-Rows need an existing row and a changed test file', () => {
  const body = 'fix\nStateful-Contract-Rows: gw/send-ok, gw/send-stop\n'
  assert.deepEqual(evaluate({ changedFiles: ['src/gw/a.mjs', 'test/gw-page.test.mjs'], prBody: body }), [])
  assert.match(evaluate({ changedFiles: ['src/gw/a.mjs'], prBody: body }).join('\n'), /no file matching its declared tests/u)
  // an unqualified or unknown entry is rejected
  assert.match(evaluate({ changedFiles: ['src/gw/a.mjs', 'test/gw-page.test.mjs'], prBody: 'Stateful-Contract-Rows: send-ok' }).join('\n'), /entry send-ok must be <module>\/<row-id>/u)
  assert.match(evaluate({ changedFiles: ['src/gw/a.mjs', 'test/gw-page.test.mjs'], prBody: body + 'Stateful-Contract-Rows: gw/ghost' }).join('\n'), /entry gw\/ghost must be/u)
  assert.match(evaluate({ changedFiles: ['src/gw/a.mjs', 'test/gw-page.test.mjs'], prBody: 'Stateful-Contract-Rows: other/send-ok' }).join('\n'), /gw: src\/gw\/a\.mjs changed without/u)
})

test('stateful gate: two modules changed in one PR are claimed independently by module-qualified rows', () => {
  const body = 'Stateful-Contract-Rows: gw/send-ok, other/send-ok'
  const changed = ['src/gw/a.mjs', 'src/other/b.mjs', 'test/gw-page.test.mjs', 'test/other-page.test.mjs']
  assert.deepEqual(evaluate({ changedFiles: changed, prBody: body }), [])
  assert.match(evaluate({ changedFiles: changed, prBody: 'Stateful-Contract-Rows: gw/send-ok' }).join('\n'), /^other: src\/other\/b\.mjs changed without/u)
})
