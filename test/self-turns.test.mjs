import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { SelfTurns, readChildResultPreface, readObserverTurns, resyncLogAppender } from '../src/self-turns.mjs'
import { captureRuntime } from '../src/runtime-selection.mjs'

const bots = new Map([['bot-r', { id: 'bot-r', project: '/srv/bellteam/bots/bot-r' }]])
const turn = (key, start, assistant, completed) => ({ source_sha256: key, turn_start: start, assistant, completed_at: completed, host: 'claude', truncated: false })

const PREFACE = 'Aitermの子エージェントからの実行結果です。'
async function feed(pages, { changed = async () => true, state = null, shown = () => null, read = null, childResultPreface = async () => PREFACE } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'self-turns-'))
  const statePath = join(dir, 'self-turns.json')
  if (state) state = Object.fromEntries(Object.entries(state).map(([id, value]) => [id, { project: bots.get(id).project, checkToken: 'tloc1.prior', ...value }]))
  if (state) await writeFile(statePath, JSON.stringify({ schema: 'bellteam.self-turns.v1', bots: state }))
  const reads = []
  const answers = []
  const turns = []
  const reported = []
  const logged = []
  let generation = 0
  const service = new SelfTurns({
    bots, statePath, shown,
    check: async request => {
      const change = await changed()
      generation++
      return { schema: 'throughline.observer_check_result.v1', status: 'complete', results: request.projects.map(item => ({
        id: item.id, status: change || item.after === null ? 'changed' : 'unchanged',
        token: change || item.after === null ? `tloc1.fixture${generation}` : item.after,
      })) }
    },
    read: async request => { reads.push(request); return read ? read(request) : pages.shift() },
    appendAnswer: async (...args) => answers.push(args),
    afterTurn: value => turns.push(value),
    log: info => logged.push(info),
    report: (message, detail) => reported.push(detail ? { message, ...detail } : message),
    groupId: () => 'g-1', childResultPreface,
  })
  await service.initialize()
  return { service, reads, answers, turns, reported, logged, statePath, cleanup: () => rm(dir, { recursive: true, force: true }) }
}

test('初めて見るBotは今の位置から始め、過去のターンを画面へ出さない', async () => {
  const { service, reads, answers, statePath, cleanup } = await feed([
    { status: 'snapshot', throughCursor: 'c1', turns: [turn('a', 'self', '前の報告', 1000)] },
  ])
  await service.poll()
  assert.deepEqual(reads, [{ project: '/srv/bellteam/bots/bot-r' }])
  assert.deepEqual(answers, [])
  const saved = JSON.parse(await readFile(statePath, 'utf8'))
  assert.deepEqual(saved.bots['bot-r'], { project: bots.get('bot-r').project, checkToken: 'tloc1.fixture1', cursor: 'c1', seen: ['a'], lastCompletedAt: 1000 })
  await cleanup()
})

test('何も変わらない読みは状態ファイルを書き直さない (F34)', async () => {
  const same = { status: 'delta', throughCursor: 'c1', page: { complete: true }, turns: [] }
  const { service, reads, statePath, cleanup } = await feed([{ status: 'snapshot', throughCursor: 'c1', turns: [] }, same], { changed: async () => false })
  await service.poll()
  const first = await stat(statePath)
  service.pending.add('bot-r')
  await service.poll()
  assert.equal(reads.length, 2)
  assert.equal((await stat(statePath)).ino, first.ino)
  await cleanup()
})

test('自分から始まったターンの回答だけを出し、報告漏れの確認にかける', async () => {
  const { service, reads, answers, turns, statePath, cleanup } = await feed([
    { status: 'delta', throughCursor: 'c2', page: { complete: true }, turns: [
      turn('b', 'prompt', '指揮官への返事', 2000),
      turn('c', 'self', '  導入まで終わりました。  ', 3000),
      turn('d', 'unknown', '見分けられないターン', 4000),
    ] },
  ], { state: { 'bot-r': { cursor: 'c1', seen: ['a'], lastCompletedAt: 1000 } } })
  await service.poll()
  assert.deepEqual(reads, [{ project: '/srv/bellteam/bots/bot-r', afterCursor: 'c1', throughCursor: null, pageToken: null }])
  assert.deepEqual(answers, [['bot-r', 'g-1', '導入まで終わりました。']])
  assert.equal(turns.length, 1)
  assert.equal(turns[0].botId, 'bot-r')
  assert.equal(turns[0].context, 'self')
  assert.equal(turns[0].startedAt, new Date(2000).toISOString())
  assert.ok(turns[0].endedAt >= new Date(3000).toISOString())
  const saved = JSON.parse(await readFile(statePath, 'utf8'))
  assert.equal(saved.bots['bot-r'].cursor, 'c2')
  assert.deepEqual(saved.bots['bot-r'].seen, ['a', 'b', 'c', 'd'])
  assert.equal(saved.bots['bot-r'].lastCompletedAt, 4000)
  await cleanup()
})

test('Aitermの子の結果で始まったターンの回答も出す。配送したターンへ子の結果が差し込まれた時は出さない', async () => {
  // 2026-10-13 22:22、リリーバイスの席の記録の形。Throughlineは改行を空白にして返す。
  const child = 'Aitermの子エージェントからの実行結果です。子の回答として扱ってください。 delivery_id=d-1 session=child harness=codex-cli launch_id=l-1 turn_id=t-1 outcome=done 担当の成果'
  const delivered = '「オーナー」からあなたへ次のメッセージが届いています。 進みを教えて'
  const { service, answers, turns, cleanup } = await feed([
    { status: 'delta', throughCursor: 'c2', page: { complete: true }, turns: [
      { ...turn('b', 'prompt', '担当の成果を受け取ったよ。', 2000), user: child },
      { ...turn('c', 'prompt', '指揮官への返事', 3000), user: `${delivered} ${child}` },
      { ...turn('d', 'prompt', '', 4000), user: child },
    ] },
  ], { state: { 'bot-r': { cursor: 'c1', seen: ['a'], lastCompletedAt: 1000 } } })
  await service.poll()
  assert.deepEqual(answers, [['bot-r', 'g-1', '担当の成果を受け取ったよ。']])
  assert.deepEqual(turns.map(value => [value.context, value.startedAt]), [['self', new Date(1000).toISOString()]])
  await cleanup()
})

test('子の結果の頭はAitermの約束した入口 exports[./child-result] からだけ読み、入口の無い版では理由で断る', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aiterm-pkg-'))
  await mkdir(join(root, 'dist'))
  const capture = async () => ({ components: { 'runtime-aiterm-mcp': { root } } })
  await writeFile(join(root, 'package.json'), JSON.stringify({ exports: {} }))
  await assert.rejects(readChildResultPreface({ capture }), { code: 'AITERM_CHILD_RESULT_UNAVAILABLE' })
  await writeFile(join(root, 'dist/record.js'), "export const CHILD_RESULT_PREFACE = '子の頭。'")
  await writeFile(join(root, 'package.json'), JSON.stringify({ exports: { './child-result': './dist/record.js' } }))
  assert.equal(await readChildResultPreface({ capture }), '子の頭。')
  await rm(root, { recursive: true, force: true })
})

test('子の結果の頭は、本物のruntime-selectionが返すAitermの根（root）から読める（bd05）', async () => {
  const prefix = await mkdtemp(join(tmpdir(), 'aiterm-prefix-')), root = join(prefix, 'lib/node_modules/aiterm-mcp')
  await mkdir(join(root, 'build'), { recursive: true })
  await writeFile(join(root, 'build/child.js'), "export const CHILD_RESULT_PREFACE = '本物の形の頭。'")
  await writeFile(join(root, 'package.json'), JSON.stringify({ exports: { './child-result': './build/child.js' } }))
  const capture = () => captureRuntime({ root: join(prefix, 'no-selection'), builtin: prefix })
  assert.equal(await readChildResultPreface({ capture }), '本物の形の頭。')
  await rm(prefix, { recursive: true, force: true })
})

test('入口が読めない巡も自分から始まったターンは出し、子の結果は見分けず、理由は1回だけ知らせる', async () => {
  const child = `${PREFACE} delivery_id=d-1 成果`
  let calls = 0
  const { service, answers, reported, cleanup } = await feed([
    { status: 'delta', throughCursor: 'c2', page: { complete: true }, turns: [
      { ...turn('b', 'prompt', '子の成果', 2000), user: child }, { ...turn('c', 'prompt', '子の成果2', 2500), user: child }, turn('d', 'self', '自分の回答', 3000)] },
  ], { state: { 'bot-r': { cursor: 'c1', seen: ['a'], lastCompletedAt: 1000 } },
    childResultPreface: async () => { calls++; throw Object.assign(new Error('AITERM_CHILD_RESULT_UNAVAILABLE'), { code: 'AITERM_CHILD_RESULT_UNAVAILABLE' }) } })
  await service.poll()
  assert.deepEqual(answers, [['bot-r', 'g-1', '自分の回答']])
  assert.equal(calls, 1)
  assert.deepEqual(reported.filter(item => item.reason === 'AITERM_CHILD_RESULT_UNAVAILABLE').length, 1)
  await cleanup()
})

const seen = { 'bot-r': { cursor: 'c1', seen: ['a'], lastCompletedAt: 1000 } }
const selfPage = (assistant, completed) => [{ status: 'delta', throughCursor: 'c2', page: { complete: true }, turns: [turn('b', 'self', assistant, completed)] }]

test('合間の言葉として先に出した文が回答の頭に全部並んでいる時は、その分を外して出す', async () => {
  const shown = { words: ['一つ目', '二つ目'], endedAt: 5000 }
  const { service, answers, cleanup } = await feed(selfPage('一つ目\n\n二つ目\n\n終わりました。', 6000), { state: structuredClone(seen), shown: () => shown })
  await service.poll()
  assert.deepEqual(answers, [['bot-r', 'g-1', '終わりました。']])
  // 外した分は、次のターンの回答からもう一度外さない。
  assert.deepEqual(shown.words, [])
  await cleanup()
})

test('追っている途中に記録が先に届いた時も、頭に並んでいる分を外す', async () => {
  const { service, answers, cleanup } = await feed(selfPage('一つ目\n\n終わりました。', 6000), { state: structuredClone(seen), shown: () => ({ words: ['一つ目'], endedAt: null }) })
  await service.poll()
  assert.deepEqual(answers, [['bot-r', 'g-1', '終わりました。']])
  await cleanup()
})

test('出した文が1つでも頭に合わない時、別のターンの分の時、外すと何も残らない時は、回答をそのまま出す', async () => {
  for (const [assistant, shown] of [
    ['一つ目\n\n終わりました。', { words: ['一つ目', '二つ目'], endedAt: 5000 }],
    ['前置き\n\n一つ目\n\n終わりました。', { words: ['一つ目'], endedAt: 5000 }],
    ['一つ目\n\n終わりました。', { words: ['一つ目'], endedAt: 6000 - 60_001 }],
    ['一つ目\n\n二つ目', { words: ['一つ目', '二つ目'], endedAt: 5000 }],
    ['一つ目\n\n終わりました。', { words: [], endedAt: 5000 }],
  ]) {
    const { service, answers, cleanup } = await feed(selfPage(assistant, 6000), { state: structuredClone(seen), shown: () => shown })
    await service.poll()
    assert.deepEqual(answers, [['bot-r', 'g-1', assistant]])
    await cleanup()
  }
})

test('ページを続けて読み、/clearのあとに同じターンが届いても1回しか出さない', async () => {
  const { service, reads, answers, cleanup } = await feed([
    { status: 'delta', throughCursor: 'c2', page: { complete: false, nextToken: 'p2' }, turns: [turn('c', 'self', '報告1', 3000)] },
    { status: 'thread_switched', throughCursor: 'c2', page: { complete: true }, turns: [turn('c', 'self', '報告1', 3000), turn('e', 'self', '報告2', 5000)] },
  ], { state: { 'bot-r': { cursor: 'c1', seen: [], lastCompletedAt: 1000 } } })
  await service.poll()
  assert.deepEqual(reads[1], { project: '/srv/bellteam/bots/bot-r', afterCursor: 'c1', throughCursor: 'c2', pageToken: 'p2' })
  assert.deepEqual(answers.map(([, , text]) => text), ['報告1', '報告2'])
  await cleanup()
})

test('書きかけの時は位置を進めず、記録が変わらなくても次の回で読み直す', async () => {
  let changes = [true, false]
  const { service, reads, answers, statePath, cleanup } = await feed([
    { status: 'projection_pending' },
    { status: 'delta', throughCursor: 'c2', page: { complete: true }, turns: [turn('c', 'self', '報告', 3000)] },
  ], { changed: async () => changes.shift() ?? false, state: { 'bot-r': { cursor: 'c1', seen: [], lastCompletedAt: 1000 } } })
  await service.poll()
  assert.equal(JSON.parse(await readFile(statePath, 'utf8')).bots['bot-r'].cursor, 'c1')
  await service.poll()
  assert.equal(reads.length, 2)
  assert.deepEqual(answers.map(([, , text]) => text), ['報告'])
  assert.equal(JSON.parse(await readFile(statePath, 'utf8')).bots['bot-r'].cursor, 'c2')
  await service.poll()
  assert.equal(reads.length, 2)
  await cleanup()
})

test('位置が古くなった時は読み直し、最後に見たターンより新しい分だけを出す', async () => {
  const { service, answers, turns, reads, reported, logged, statePath, cleanup } = await feed([
    { status: 'resync_required' },
    { status: 'since', throughCursor: 'c9', page: { complete: true }, turns: [
      turn('p', 'prompt', '配送したターンの回答', 5000),
      turn('x', 'self', '間に終わった報告', 9000),
    ] },
  ], { state: { 'bot-r': { cursor: 'c1', seen: ['old'], lastCompletedAt: 1000 } } })
  await service.poll()
  assert.deepEqual(answers, [['bot-r', 'g-1', '間に終わった報告']])
  assert.equal(turns.length, 1)
  assert.equal(turns[0].startedAt, new Date(5000).toISOString())
  assert.deepEqual(reads, [
    { project: '/srv/bellteam/bots/bot-r', afterCursor: 'c1', throughCursor: null, pageToken: null },
    { project: '/srv/bellteam/bots/bot-r', sinceCompletedAt: 1000 },
  ])
  assert.equal(reported.length, 0) // clean self-heal: one log line, no BugHub failure
  assert.equal(logged.length, 1)
  assert.equal(logged[0].action, 'since')
  assert.equal(logged[0].historyTruncated, false)
  const saved = JSON.parse(await readFile(statePath, 'utf8')).bots['bot-r']
  assert.equal(saved.cursor, 'c9')
  assert.deepEqual(saved.seen, ['old', 'p', 'x'])
  assert.equal(saved.lastCompletedAt, 9000)
  await cleanup()
})

test('ターンが増えるたびに位置が無効になる席でも、自分から始まったターンを1回ずつ出す', async () => {
  // Throughline 0.14.3 の、完了ターンの控えが256件を超えたClaudeの席の形。
  const { service, answers, cleanup } = await feed([
    { status: 'resync_required' },
    { status: 'since', throughCursor: 'c2', page: { complete: true }, turns: [turn('b', 'self', '報告1', 2000)] },
    { status: 'resync_required' },
    { status: 'since', throughCursor: 'c3', page: { complete: true }, turns: [turn('c', 'self', '報告2', 3000)] },
  ], { state: { 'bot-r': { cursor: 'c1', seen: ['a'], lastCompletedAt: 1000 } } })
  await service.poll()
  await service.poll()
  assert.deepEqual(answers, [['bot-r', 'g-1', '報告1'], ['bot-r', 'g-1', '報告2']])
  await cleanup()
})

test('どこまで見たか分からないまま位置が古くなった時は、今の位置から始めて過去のターンを出さない', async () => {
  const { service, answers, reported, logged, statePath, cleanup } = await feed([
    { status: 'resync_required' },
    { status: 'snapshot', throughCursor: 'c9', turns: [turn('x', 'self', '古い報告', 9000)] },
  ], { state: { 'bot-r': { cursor: 'c1', seen: [], lastCompletedAt: null } } })
  await service.poll()
  assert.deepEqual(answers, [])
  assert.equal(reported.length, 0) // logged as a reset, not as a loss
  assert.equal(logged[0].action, 'reset')
  assert.equal(JSON.parse(await readFile(statePath, 'utf8')).bots['bot-r'].cursor, 'c9')
  await cleanup()
})

test('読み直しが書きかけに当たった時は位置を変えず、記録が変わらなくても次の回で読み直す', async () => {
  let polls = 0
  const { service, answers, statePath, cleanup } = await feed([
    { status: 'resync_required' },
    { status: 'projection_pending' },
    { status: 'resync_required' },
    { status: 'since', throughCursor: 'c9', page: { complete: true }, turns: [turn('x', 'self', '間に終わった報告', 9000)] },
  ], { changed: async () => polls++ === 0, state: { 'bot-r': { cursor: 'c1', seen: [], lastCompletedAt: 1000 } } })
  await service.poll()
  assert.deepEqual(answers, [])
  await service.poll()
  assert.deepEqual(answers, [['bot-r', 'g-1', '間に終わった報告']])
  assert.equal(JSON.parse(await readFile(statePath, 'utf8')).bots['bot-r'].cursor, 'c9')
  await cleanup()
})

test('Throughlineへv2で全文を求め、v2でない返事は受け取らない', async () => {
  const calls = []
  const run = async (command, args) => { calls.push([command, args]); return { stdout: JSON.stringify({ schema: 'throughline.observer_read.v2', status: 'delta', turns: [] }) } }
  await readObserverTurns({ project: '/p', afterCursor: 'c1', throughCursor: 'c2', pageToken: 't' }, { run })
  assert.deepEqual(calls, [['throughline', ['observer-read', '--project', '/p', '--wire', 'v2', '--limit', '100', '--json', '--after-cursor', 'c1', '--through-cursor', 'c2', '--page-token', 't']]])
  const old = async () => ({ stdout: JSON.stringify({ schema: 'throughline.observer_read.v1', status: 'delta', turns: [] }) })
  await assert.rejects(readObserverTurns({ project: '/p' }, { run: old }), /THROUGHLINE_OBSERVER_READ_INVALID/)
})

test('同じ理由で失敗し続けるBotは理由つきで1回だけ報告し、成功した後の失敗はまた報告する', async () => {
  let failing = true
  const { service, reported, cleanup } = await feed([], {
    state: { 'bot-r': { cursor: 'c1', seen: [], lastCompletedAt: 0 } },
    read: () => {
      if (failing) throw Object.assign(new Error('source changed at /private/path'), { code: 'CONVERSATION_OBSERVER_SOURCE_CHANGED' })
      return { status: 'delta', throughCursor: 'c2', turns: [] }
    },
  })
  for (let i = 0; i < 3; i++) await service.poll()
  assert.deepEqual(reported, [{ message: 'BellTeam self turns: bot-r OBSERVER_CONSUME_FAILED', reason: 'CONVERSATION_OBSERVER_SOURCE_CHANGED', target: 'bot-r' }])
  failing = false
  await service.poll()
  failing = true
  await service.poll()
  await service.poll()
  assert.equal(reported.length, 2)
  assert.equal(reported[1].reason, 'CONVERSATION_OBSERVER_SOURCE_CHANGED')
  await cleanup()
})

test('読み直しは理由と件数を1行で記録し、きれいに戻った時はBugHubへ出さない', async () => {
  const { service, reported, logged, cleanup } = await feed([
    { status: 'resync_required', reason: 'head_evicted' },
    { status: 'since', throughCursor: 'c9', page: { complete: true }, turns: [turn('x', 'self', '報告', 9000), turn('old', 'self', '既に見た', 9500)] },
  ], { state: { 'bot-r': { cursor: 'c1', seen: ['old'], lastCompletedAt: 1000 } } })
  await service.poll()
  assert.equal(reported.length, 0)
  assert.equal(logged.length, 1)
  const line = logged[0]
  assert.deepEqual(line, { botId: 'bot-r', project: '/srv/bellteam/bots/bot-r', reason: 'head_evicted', oldCursor: 'c1', lastCompletedAt: 1000,
    accepted: 1, skipped: 1, action: 'since', historyTruncated: false })
  await cleanup()
})

test('since読みが複数ページの時は、古い順に全ページを出し、最後のターンの時刻から続ける', async () => {
  const { service, answers, reads, statePath, cleanup } = await feed([
    { status: 'resync_required' },
    { status: 'since', page: { complete: false }, turns: [turn('a', 'self', '1', 2000), turn('b', 'self', '2', 3000)] },
    { status: 'since', throughCursor: 'c9', page: { complete: true }, turns: [turn('c', 'self', '3', 4000)] },
  ], { state: { 'bot-r': { cursor: 'c1', seen: [], lastCompletedAt: 1000 } } })
  await service.poll()
  assert.deepEqual(answers.map(a => a[2]), ['1', '2', '3'])
  assert.deepEqual(reads.slice(1).map(r => r.sinceCompletedAt), [1000, 3000])
  const saved = JSON.parse(await readFile(statePath, 'utf8')).bots['bot-r']
  assert.equal(saved.cursor, 'c9')
  assert.equal(saved.lastCompletedAt, 4000)
  await cleanup()
})

test('windowから落ちた恐れ（historyTruncated）の時だけBugHubへ出す', async () => {
  const { service, answers, reported, logged, cleanup } = await feed([
    { status: 'resync_required', reason: 'head_evicted' },
    { status: 'since', throughCursor: 'c9', historyTruncated: true, page: { complete: true }, turns: [turn('x', 'self', '報告', 9000)] },
  ], { state: { 'bot-r': { cursor: 'c1', seen: [], lastCompletedAt: 1000 } } })
  await service.poll()
  assert.deepEqual(answers.map(a => a[2]), ['報告'])
  assert.equal(logged.length, 1)
  assert.equal(logged[0].historyTruncated, true)
  assert.equal(reported.length, 1)
  assert.deepEqual(reported[0], { message: 'BellTeam self turns: bot-r の読み直しで、古いターンが記録の窓から落ちた恐れがあります', reason: 'OBSERVER_RESYNC_REQUIRED', target: 'bot-r' })
  await cleanup()
})

test('読み直しの記録は時刻付きの1行で追記し、書けなくても投げない', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'resync-log-'))
  const path = join(dir, 'logs/r.jsonl')
  resyncLogAppender(path)({ botId: 'b', action: 'since' })
  for (let i = 0; i < 50 && !(await readFile(path, 'utf8').catch(() => '')).includes('\n'); i++) await new Promise(r => setTimeout(r, 20))
  const line = JSON.parse(await readFile(path, 'utf8'))
  assert.equal(line.botId, 'b')
  assert.ok(Number.isFinite(Date.parse(line.at)))
  resyncLogAppender(join(path, 'x/y'))({ a: 1 }) // parent is a file: ENOTDIR, swallowed
  await rm(dir, { recursive: true, force: true })
})

test('since読みの引数は--since-completed-atだけで、cursor系を付けない', async () => {
  const calls = []
  const run = async (command, args) => { calls.push(args); return { stdout: JSON.stringify({ schema: 'throughline.observer_read.v2', status: 'since', turns: [] }) } }
  await readObserverTurns({ project: '/p', afterCursor: 'c1', sinceCompletedAt: 1234 }, { run })
  assert.deepEqual(calls, [['observer-read', '--project', '/p', '--wire', 'v2', '--limit', '100', '--json', '--since-completed-at', '1234']])
})

test('読み・確認の最中にBotがmembersから消えてBOT_NOT_FOUNDになっても診断を出さず、記録だけ残し、次の巡で読み直す（9d0288c9）', async () => {
  let fail = true
  const gone = () => Object.assign(new Error('BOT_NOT_FOUND: bot-r'), { code: 'BOT_NOT_FOUND' })
  const { service, reported, answers, logged, cleanup } = await feed([], {
    state: { 'bot-r': { cursor: 'c1', seen: [], lastCompletedAt: 1000 } },
    read: () => { if (fail) throw gone(); return { status: 'delta', throughCursor: 'c2', page: { complete: true }, turns: [turn('q', 'self', '報告', 3000)] } },
  })
  try {
    await service.poll()
    assert.deepEqual(reported, [])
    assert.deepEqual(logged.map(info => info.action), ['bot-gone'])
    fail = false
    await service.poll()
    assert.deepEqual(answers.map(([, , text]) => text), ['報告'])
    assert.deepEqual(reported, [])
  } finally { await cleanup() }
})

test('読んでいる間にBotが外れた時は診断を出さず、記録だけ残し、戻れば同じターンを1回だけ出す（9d0288c9）', async () => {
  const bot = bots.get('bot-r')
  let leave = true
  const { service, reported, answers, logged, cleanup } = await feed([], {
    state: { 'bot-r': { cursor: 'c1', seen: [], lastCompletedAt: 1000 } },
    read: () => {
      if (leave) bots.delete('bot-r')
      return { status: 'delta', throughCursor: 'c2', page: { complete: true }, turns: [turn('p', 'self', '報告', 3000)] }
    },
  })
  try {
    await service.poll()
    assert.deepEqual(reported, [])
    assert.deepEqual(answers, [])
    assert.deepEqual(logged.map(info => info.action), ['project-changed'])
    assert.equal(service.pending.has('bot-r'), false) // left the set: nothing to read
    bots.set('bot-r', bot); leave = false
    await service.poll(); await service.poll()
    assert.deepEqual(answers.map(([, , text]) => text), ['報告'])
    assert.deepEqual(reported, [])
  } finally { bots.set('bot-r', bot); await cleanup() }
})
