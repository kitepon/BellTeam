import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { evaluateDiff, extractTestTitles, globToRegExp, validateStateful, validateTable } from '../scripts/validate-stateful-tables.mjs'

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
  assert.deepEqual(check(table('| a | Sending | timeout | Waiting | GW_TIMEOUT | t-send |', '| b | Idle | go | Sending | - | t-stop |')), [])
})

test('stateful: every Test ID must appear in a test()/it() title; - is rejected', () => {
  assert.match(check(table(...GOOD), ['t-send: sends']).join('\n'), /Test ID t-stop is in no test/u)
  assert.match(check(table(GOOD[0].replace('t-send', '-'), GOOD[1])).join('\n'), /row send-ok has no Test ID/u)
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
    const manifests = { m: { stateful: { tests: ['test/m*.test.mjs'] } }, other: {} }
    assert.deepEqual(await validateStateful(root, { manifests, trackedFiles: ['test/m.test.mjs'] }), [])
    assert.match((await validateStateful(root, { manifests, trackedFiles: [] })).join('\n'), /matches no tracked file/u)
    assert.match((await validateStateful(root, { manifests: { z: { stateful: {} } }, trackedFiles: [] })).join('\n'), /table file .* is missing/u)
  } finally { await rm(root, { recursive: true, force: true }) }
})

const manifests = {
  gw: { title: 'g', owner: 'o', source: ['src/gw'], stateful: { tests: ['test/gw*.test.mjs'] } },
  other: { title: 'o', owner: 'o', source: ['src/other'] },
}
const evaluate = ({ changedFiles, base = table(...GOOD), head = base, prBody = '' }) =>
  evaluateDiff({ manifests, changedFiles, readBase: () => base, readHead: () => head, prBody })

test('stateful gate: no source change in a stateful module, or only docs/tests/other modules, passes', () => {
  assert.deepEqual(evaluate({ changedFiles: ['src/other/a.mjs', 'docs/architecture/modules/gw/README.md', 'test/gw.test.mjs'] }), [])
})

test('stateful gate: a changed table block passes without a PR body line', () => {
  assert.deepEqual(evaluate({ changedFiles: ['src/gw/a.mjs'], head: table(GOOD[0], GOOD[1], '| new | Sending | e | Idle | - | t-send |') }), [])
})

test('stateful gate: source change without table change or Stateful-Contract-Rows fails naming the module', () => {
  const errors = evaluate({ changedFiles: ['src/gw/a.mjs'] })
  assert.equal(errors.length, 1)
  assert.match(errors[0], /^gw: source src\/gw\/a\.mjs changed without a change inside the stateful-table block/u)
})

test('stateful gate: Stateful-Contract-Rows needs an existing row and a changed test file', () => {
  const body = 'fix\nStateful-Contract-Rows: send-ok, send-stop\n'
  assert.deepEqual(evaluate({ changedFiles: ['src/gw/a.mjs', 'test/gw-page.test.mjs'], prBody: body }), [])
  assert.match(evaluate({ changedFiles: ['src/gw/a.mjs'], prBody: body }).join('\n'), /no file matching its declared tests/u)
  assert.match(evaluate({ changedFiles: ['src/gw/a.mjs', 'test/gw-page.test.mjs'], prBody: 'Stateful-Contract-Rows: nope' }).join('\n'), /changed without a change inside/u)
  assert.match(evaluate({ changedFiles: ['src/gw/a.mjs', 'test/gw-page.test.mjs'], prBody: body + 'Stateful-Contract-Rows: ghost' }).join('\n'), /ghost, which is no Row ID/u)
})
