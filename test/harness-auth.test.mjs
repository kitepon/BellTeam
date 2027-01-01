import assert from 'node:assert/strict'
import { once } from 'node:events'
import test from 'node:test'

import { HarnessAuth } from '../src/harness-auth.mjs'
import { createBellTeamServer } from '../src/http-server.mjs'

const legacy = value => { const { session_id, auth_ui, ...auth } = value.auth; const { removable, startWarning, ...rest } = value; return { ...rest, auth } }
const receipt = value => ({ structuredContent: { schema: 'aiterm.agent-auth-result.v1', session_id: null, url: null, user_code: null, input_required: false, message: null, ...value } })

// Aitermの agent_auth の代わり。relogin を知っている版（true）と、引数を捨てる古い版（false）。
function aiterm({ relogin = true, official = 'authenticated' } = {}) {
  const calls = []
  const state = { official, session: null }
  return { calls, state, async call(name, args) {
    calls.push([name, args])
    if (name === 'pty_send' || name === 'pty_key') return { structuredContent: {} }
    if (name !== 'agent_auth') throw new Error(`unexpected ${name}`)
    if (args.action === 'cancel') { state.session = null; return receipt({ status: state.official }) }
    if (args.action === 'logout') {
      if (state.logout === 'old') throw new Error('invalid action: logout')
      state.official = state.logout === 'fail' ? 'authenticated' : 'blocked'
      return receipt({ status: state.logout === 'fail' ? 'failed' : 'blocked', message: state.logout === 'fail' ? 'logout failed' : null })
    }
    if (args.action === 'start') {
      if (state.official === 'authenticated' && !(relogin && args.relogin)) return receipt({ status: 'authenticated' })
      state.session = 'auth-1'
      state.official = 'waiting'
      return receipt({ status: 'waiting', session_id: 'auth-1', url: 'https://auth.example.com/device', user_code: 'ABCD-1234' })
    }
    return receipt({ status: state.official, ...(state.session ? { session_id: state.session } : {}) })
  } }
}

const bots = new Map([
  ['bot-a', { id: 'bot-a', harness: 'codex', project: '/srv/bellteam/bots/bot-a' }],
  ['bot-b', { id: 'bot-b', harness: 'codex', project: '/srv/bellteam/bots/bot-b' }],
  ['bot-c', { id: 'bot-c', harness: 'claude', project: '/srv/bellteam/bots/bot-c' }],
])

test('gemini-web の行は、親が許した時だけ HarnessAuth が作り、一覧には入らず、操作は断る', async () => {
  const auth = new HarnessAuth({ bots: new Map([...bots, ['bot-g', { id: 'bot-g', harness: 'gemini-web', project: '/srv/bellteam/bots/bot-g' }]]), client: aiterm() })
  assert.ok(!auth.list().harnesses.some(item => item.id === 'gemini-web'))
  assert.deepEqual(auth.buildGeminiWebRow(), { id: 'gemini-web', name: 'Gemini Web', members: 1, startWarning: null, reloginSupported: false })
  assert.deepEqual(auth.buildGeminiWebRow({ state: 'ready', notice: null }).login, { state: 'ready', notice: null })
  assert.equal(auth.buildGeminiWebRow(null, 4).members, 4)
  await assert.rejects(auth.start('gemini-web'), { code: 'HARNESS_AUTH_HARNESS_INVALID' })
})

test('AIの種類と、それを使うメンバーの数を返す。公式の状態は見に行かない', () => {
  const client = aiterm()
  const { harnesses } = new HarnessAuth({ bots, client }).list()
  assert.deepEqual(harnesses.map(({ id, name, members }) => ({ id, name, members })), [
    { id: 'claude', name: 'Claude', members: 1 }, { id: 'codex', name: 'Codex', members: 2 },
    { id: 'grok', name: 'Grok', members: 0 }, { id: 'cursor', name: 'Cursor', members: 0 },
  ])
  // 始めた時点で今の認証が消えるAI（Codex）には始める前の知らせを付ける。Grokは途中でやめても残ると確かめた（1.0.106）ので付けない。
  assert.match(harnesses.find(item => item.id === 'codex').startWarning, /始めた時点で今の認証が消えます。途中でやめても元に戻りません。/u)
  assert.deepEqual(harnesses.filter(item => item.startWarning === null).map(item => item.id), ['claude', 'grok', 'cursor'])
  // 削除できる行: Claudeは口座の部品が無い所では出来ない。他は公式のログアウト。
  assert.deepEqual(harnesses.map(item => item.removable), [false, true, true, true])
  assert.deepEqual(client.calls, [])
})

test('状態を見ただけの時は利用者向けの文を返し、認証が進行中の時はAitermの案内をそのまま返す', async () => {
  const jargon = 'Codexのログインの期限が切れています。agent_authのstartで入り直してください。'
  let next = { status: 'blocked', message: jargon }
  const client = { async call(name, args) {
    if (args.action === 'start') return receipt({ status: 'blocked', session_id: 'auth-1', input_required: true, message: '公式の画面で入力してください。' })
    return receipt(next)
  } }
  const auth = new HarnessAuth({ bots, client })
  const message = async harness => (await auth.status(harness)).auth.message
  assert.match(await message('codex'), /認証されていないか、認証の期限が切れています。「認証する」から公式サイトで認証してください。/u)
  assert.equal((await message('codex')).includes('agent_auth'), false)
  next = { status: 'failed', message: 'Cursorのログインを確認できません…relogin:true…' }
  assert.match(await message('cursor'), /認証の状態を確かめられませんでした/u)
  assert.equal((await message('cursor')).includes('relogin'), false)
  // Claudeの公式CLIは期限切れでも認証済みと答えるので、そう見える時にだけ一言添える。
  next = { status: 'authenticated' }
  assert.match(await message('claude'), /期限切れを見分けられない事があります/u)
  assert.equal(await message('codex'), null)
  // 進行中は、公式の画面の案内を落とさない。
  // The last status was authenticated, so an open relogin shows waiting (harness-accounts.md, b69d9d7b).
  assert.deepEqual(legacy(await auth.start('claude')).auth, { status: 'waiting', url: null, user_code: null, input_required: true, message: '公式の画面で入力してください。' })
  next = { status: 'blocked', session_id: 'auth-1', input_required: true, message: '公式の画面で入力してください。' }
  assert.equal(await message('claude'), '公式の画面で入力してください。')
})

test('認証済みに見えるAIでも入り直しを始め、通ったら認証の端末を閉じる', async () => {
  const client = aiterm()
  const auth = new HarnessAuth({ bots, client })

  assert.deepEqual(legacy(await auth.status('codex')), { harness: 'codex', auth: { status: 'authenticated', url: null, user_code: null, input_required: false, message: null } })
  const started = await auth.start('codex')
  assert.deepEqual(legacy(started), { harness: 'codex', auth: { status: 'waiting', url: 'https://auth.example.com/device', user_code: 'ABCD-1234', input_required: false, message: null } })
  assert.deepEqual(client.calls.at(-1), ['agent_auth', { harness: 'codex-cli', action: 'start', relogin: true, cwd: '/srv/bellteam/bots/bot-a' }])

  // 待っている間の確認は、同じ端末の状態を見る。
  assert.equal((await auth.status('codex')).auth.status, 'waiting')
  assert.deepEqual(client.calls.at(-1), ['agent_auth', { harness: 'codex-cli', action: 'status', session_id: 'auth-1', cwd: '/srv/bellteam/bots/bot-a' }])

  // 利用者が公式サイトで認証を済ませた。
  client.state.official = 'authenticated'
  assert.equal((await auth.status('codex')).auth.status, 'authenticated')
  assert.deepEqual(client.calls.slice(-2).map(call => call[1].action), ['status', 'cancel'])
  assert.equal(auth.sessions.has('codex'), false)
})

test('reloginを知らないAitermが何も始めなかった時は、認証済みと取り違えずに断る', async () => {
  const auth = new HarnessAuth({ bots, client: aiterm({ relogin: false }) })
  await assert.rejects(auth.start('codex'), error => error.code === 'HARNESS_AUTH_RELOGIN_UNSUPPORTED' && error.status === 409)
  assert.equal(auth.sessions.has('codex'), false)
})

test('認証が切れたAIは、古いAitermでも入り直しを始められる', async () => {
  const auth = new HarnessAuth({ bots, client: aiterm({ relogin: false, official: 'blocked' }) })
  assert.equal((await auth.start('grok')).auth.status, 'waiting')
})

test('一般の端末キーや本文を認証入力として受け付けず、取消は所有する端末だけを閉じる', async () => {
  const client = aiterm(), auth = new HarnessAuth({ bots, client })
  await assert.rejects(auth.input('codex', { text: 'x' }), { code: 'HARNESS_AUTH_NOT_RUNNING' })
  await auth.start('codex')
  for (const input of [{ text: 'secret' }, { key: 'Enter' }, { text: 'x', key: 'Enter' }])
    await assert.rejects(auth.input('codex', input), { code: 'AUTH_RESPONSE_INVALID' })
  assert.equal(client.calls.some(([name]) => name === 'pty_send' || name === 'pty_key'), false)
  assert.deepEqual(await auth.cancel('codex'), { harness: 'codex', auth: null })
  assert.equal(client.calls.at(-1)[1].action, 'cancel')
  assert.equal(auth.sessions.has('codex'), false)
  await assert.rejects(auth.status('gpt'), error => error.code === 'HARNESS_AUTH_HARNESS_INVALID' && error.status === 400)
})

test('やり直しを押し直した時は、前の認証の端末を閉じてから始める', async () => {
  const client = aiterm()
  const auth = new HarnessAuth({ bots, client })
  await auth.start('codex')
  client.state.official = 'authenticated'
  await auth.start('codex')
  assert.deepEqual(client.calls.map(call => call[1].action), ['start', 'cancel', 'start'])
})

test('Aitermが値を省いた時も、無い値はnull、入力の要否は真偽で返す', async () => {
  const client = { async call() { return { structuredContent: { schema: 'aiterm.agent-auth-result.v1', status: 'blocked' } } } }
  assert.deepEqual(legacy(await new HarnessAuth({ bots, client }).status('cursor')), {
    harness: 'cursor', auth: { status: 'blocked', url: null, user_code: null, input_required: false, message: 'このAIは認証されていないか、認証の期限が切れています。「認証する」から公式サイトで認証してください。' },
  })
})

test('Aitermの応答を読めない時は、認証済みとも未認証とも決めない', async () => {
  const auth = new HarnessAuth({ bots, client: { async call() { return { structuredContent: { schema: 'other' } } } } })
  await assert.rejects(auth.status('codex'), error => error.code === 'HARNESS_AUTH_RESPONSE_INVALID' && error.status === 502)
})

test('認証のやり直しのAPIは、認可の後で進行を渡し、失敗は理由の文つきで返す', async t => {
  const client = aiterm()
  let allowed = false
  const server = createBellTeamServer({ bots, authorize: () => allowed, harnessAuth: new HarnessAuth({ bots, client }) })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const base = `http://127.0.0.1:${server.address().port}/api/harness-auth`
  assert.equal((await fetch(base)).status, 401)
  allowed = true

  assert.equal((await (await fetch(base)).json()).harnesses.find(item => item.id === 'codex').members, 2)
  assert.equal((await (await fetch(`${base}/codex`)).json()).auth.status, 'authenticated')
  const started = await fetch(`${base}/codex/start`, { method: 'POST' })
  assert.equal(started.status, 200)
  assert.equal((await started.json()).auth.user_code, 'ABCD-1234')
  const input = await fetch(`${base}/codex/input`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: 'Enter' }) })
  assert.equal(input.status, 409)
  assert.equal(client.calls.some(([name]) => name === 'pty_key'), false)
  assert.deepEqual(await (await fetch(`${base}/codex/cancel`, { method: 'POST' })).json(), { harness: 'codex', auth: null })

  const invalid = await fetch(`${base}/gpt`)
  assert.equal(invalid.status, 400)
  assert.deepEqual(await invalid.json(), { error: 'HARNESS_AUTH_HARNESS_INVALID', message: 'AIの種類を選んでください。' })
  assert.equal((await fetch(`${base}/codex/start`)).status, 405)
  assert.equal((await fetch(`${base}/codex/unknown`, { method: 'POST' })).status, 404)
})

test('認証のやり直しを持たないサーバーでは、その道は無い', async t => {
  const server = createBellTeamServer({ bots, authorize: () => true })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  assert.equal((await fetch(`http://127.0.0.1:${server.address().port}/api/harness-auth`)).status, 404)
})


test('選べなくなったAntigravityは認証も状態の取得も受け付けない（a353）', async () => {
  const client = aiterm()
  const auth = new HarnessAuth({ bots, client })
  await assert.rejects(auth.start('antigravity'), { code: 'HARNESS_AUTH_HARNESS_INVALID' })
  await assert.rejects(auth.status('antigravity'), { code: 'HARNESS_AUTH_HARNESS_INVALID' })
  assert.deepEqual(client.calls, [])
  assert.ok(auth.list().harnesses.every(x => x.reloginSupported === true))
})

test('認証の削除：Claude以外は公式のログアウトを呼び、Claudeと古いAitermと失敗は平易に断る', async () => {
  const client = aiterm(), auth = new HarnessAuth({ bots, client })
  const removed = await auth.remove('codex')
  assert.deepEqual(client.calls.at(-1)[1].action, 'logout')
  assert.equal(removed.harness, 'codex')
  assert.equal(removed.auth.status, 'blocked')
  await assert.rejects(auth.remove('claude'), { code: 'HARNESS_AUTH_ACCOUNTS_UNAVAILABLE', status: 503 })
  client.state.logout = 'old'
  await assert.rejects(auth.remove('codex'), { code: 'HARNESS_AUTH_LOGOUT_UNSUPPORTED', status: 409 })
  client.state.logout = 'fail'
  await assert.rejects(auth.remove('codex'), { code: 'HARNESS_AUTH_LOGOUT_FAILED', status: 502 })
})

test('Claudeの削除は口座の部品が持つ認証ファイルを消し、削除後の状態を返す。端末のClaudeは端末のCLIでログアウトする', async () => {
  const client = aiterm(), removed = []
  const accounts = { prepare: async () => ({ configurationRoot: '/srv/claude-1st', tokenFile: '/srv/claude-1st/oauth-token' }), list: async () => ({ harnesses: [] }),
    removeLogin: async (harness, slot) => { removed.push([harness, slot]); return { harness, slot, loggedIn: false } } }
  const auth = new HarnessAuth({ bots, client, accounts })
  assert.equal(auth.list().harnesses.find(item => item.id === 'claude').removable, true)
  const snapshot = await auth.remove('claude', { slot: '2nd' })
  assert.deepEqual(removed, [['claude', '2nd']])
  assert.deepEqual([snapshot.slot, snapshot.auth.status, snapshot.removable], ['2nd', 'blocked', false])
  assert.equal(client.calls.some(call => call[1].action === 'logout'), false)
  // A terminal's Claude logs in with the terminal's own CLI: the same logout as every other AI, never the server's token file.
  const terminal = await auth.remove('claude', { terminalId: 'term-1' })
  assert.equal(client.calls.at(-1)[1].action, 'logout')
  assert.equal(client.calls.at(-1)[1].terminalId, 'term-1')
  assert.equal(terminal.terminalId, 'term-1')
  assert.equal(removed.length, 1)
})

test('生の端末の入力は、走っているsession_idだけを門にして一回送る。別のsessionは送らず、形が違えば断る', async () => {
  const sent = []
  let screen = 'Paste code here:'
  const client = { async call(name, args) {
    sent.push(args)
    if (args.action === 'start') return receipt({ status: 'waiting', session_id: 'live-1', terminal: { screen, cols: 120, rows: 40, seq: 1, alive: true, redacted: false } })
    if (args.action === 'input') { screen = 'checking'; return receipt({ status: 'waiting', session_id: 'live-1', terminal: { screen, cols: 120, rows: 40, seq: 2, alive: true, redacted: false } }) }
    return receipt({ status: 'waiting', session_id: 'live-1' })
  } }
  const auth = new HarnessAuth({ bots, client })
  const started = await auth.start('codex')
  assert.equal(started.auth.terminal.screen, 'Paste code here:')
  const typed = await auth.input('codex', { session_id: 'live-1', text: 'abc-123', submit: true })
  assert.deepEqual(sent.at(-1), { harness: 'codex-cli', action: 'input', text: 'abc-123', submit: true, session_id: 'live-1', cwd: '/srv/bellteam/bots/bot-a' })
  assert.equal(typed.auth.terminal.seq, 2)
  await auth.input('codex', { session_id: 'live-1', key: 'Ctrl+C' })
  assert.deepEqual([sent.at(-1).action, sent.at(-1).key, Object.hasOwn(sent.at(-1), 'text')], ['input', 'Ctrl+C', false])
  const before = sent.length
  await assert.rejects(auth.input('codex', { session_id: 'other', key: 'Enter' }), { code: 'AUTH_RESPONSE_NOT_ISSUED', status: 409 })
  for (const bad of [{ session_id: 'live-1' }, { session_id: 'live-1', text: 'a', key: 'Enter' }, { session_id: 'live-1', key: 'F5' }, { session_id: 'live-1', key: 'Enter', submit: true },
    { session_id: 'live-1', text: 'a\nb' }, { session_id: 'live-1', text: '' }, { session_id: 'live-1', text: 'x'.repeat(8193) }, { session_id: 'live-1', text: 'a', submit: 'yes' }, { text: 'a' }]) {
    await assert.rejects(auth.input('codex', bad), { code: 'AUTH_RESPONSE_INVALID', status: 409 })
  }
  assert.equal(sent.length, before)
})

test('Aitermがもう持たない認証（期限切れ・失敗）は忘れ、同じidを二度と呼ばない。通れば端末を閉じる', async () => {
  let answer = { status: 'waiting', session_id: 'live-1' }
  const calls = []
  const client = { async call(name, args) { calls.push(args.action); return args.action === 'start' ? receipt({ status: 'waiting', session_id: 'live-1' }) : receipt(answer) } }
  const auth = new HarnessAuth({ bots, client })
  await auth.start('codex')
  assert.equal((await auth.status('codex')).auth.session_id, 'live-1')
  answer = { status: 'blocked', session_id: null, message: 'timed out' }
  const expired = await auth.status('codex')
  assert.deepEqual([expired.auth.status, expired.auth.session_id], ['blocked', null])
  await assert.rejects(auth.input('codex', { session_id: 'live-1', key: 'Enter' }), { code: 'HARNESS_AUTH_NOT_RUNNING' })
  await auth.start('codex')
  answer = { status: 'failed', session_id: null }
  assert.equal((await auth.status('codex')).auth.status, 'failed')
  await assert.rejects(auth.input('codex', { session_id: 'live-1', key: 'Enter' }), { code: 'HARNESS_AUTH_NOT_RUNNING' })
  await auth.start('codex')
  answer = { status: 'authenticated', session_id: null }
  await auth.status('codex')
  assert.equal(calls.at(-1), 'cancel')
})

test('Codexの始める前の知らせは、Aitermのrelogin_safetyがあればそれに従い、無い古いAitermでは従来どおり付ける', async () => {
  let safety
  const client = { async call() { return receipt({ status: 'authenticated', ...(safety ? { relogin_safety: safety } : {}) }) } }
  const auth = new HarnessAuth({ bots, client })
  assert.match((await auth.status('codex')).startWarning, /認証が消えます/u)
  safety = 'non_destructive'
  assert.equal((await auth.status('codex')).startWarning, null)
  assert.equal(auth.list().harnesses.find(item => item.id === 'codex').startWarning, null)
  safety = 'destructive'
  assert.match((await auth.status('codex')).startWarning, /認証が消えます/u)
  assert.equal((await auth.status('grok')).startWarning, null)
})

test('初期設定のrelogin: falseは、認証済みの所からログインを始め直さない', async () => {
  const client = aiterm()
  const auth = new HarnessAuth({ bots, client })
  const snapshot = await auth.start('codex', { slot: '1st', relogin: false })
  assert.equal(snapshot.auth.status, 'authenticated')
  assert.equal(Object.hasOwn(client.calls.at(-1)[1], 'relogin'), false)
})

test('同じキーの状態の確認は、まだ始まっていない読み取りを分け合い、始まった読み取りと変更の後には乗らない', async () => {
  const reads = []
  let official = 'authenticated'
  const client = { async call(name, args) {
    if (args.action !== 'status') return receipt({ status: official })
    const answer = official
    return new Promise((resolve, reject) => reads.push({ done: () => resolve(receipt({ status: answer })), fail: () => reject(new Error('down')) }))
  } }
  const auth = new HarnessAuth({ bots, client })
  const turn = () => new Promise(resolve => setImmediate(resolve))

  const first = [auth.status('codex'), auth.status('codex')], other = auth.status('grok')
  await turn()
  assert.equal(reads.length, 2) // one codex read for two callers; grok reads on its own
  official = 'blocked' // changes outside the queue while the read runs
  const late = [auth.status('codex'), auth.status('codex')]
  reads[0].done(); reads[1].done()
  assert.deepEqual((await Promise.all(first)).map(value => value.auth.status), ['authenticated', 'authenticated'])
  await other; await turn()
  assert.equal(reads.length, 3)
  reads[2].done()
  assert.deepEqual((await Promise.all(late)).map(value => value.auth.status), ['blocked', 'blocked'])

  const before = auth.status('codex'), cancelled = auth.cancel('codex'), after = auth.status('codex')
  await turn(); reads[3].done(); await before; await cancelled; await turn()
  assert.equal(reads.length, 5) // the status behind the change reads anew
  reads[4].done(); await after

  const failed = [auth.status('codex'), auth.status('codex')]
  await turn(); reads[5].fail()
  for (const result of failed) await assert.rejects(result, /down/u)
  const again = auth.status('codex')
  await turn(); assert.equal(reads.length, 7); reads[6].done(); await again
})

const laneReply = { structuredContent: { schema: 'aiterm.agent-auth-result.v1', status: 'authenticated' } }
const tick = () => new Promise(resolve => setImmediate(resolve))

test('a slow terminal delays no other login (F63)', async () => {
  const auth = new HarnessAuth({ bots: new Map(), client: { call: (_name, args) =>
    args.terminalId === 'slow' ? new Promise(() => {}) : Promise.resolve(laneReply) } })
  auth.status('codex', { terminalId: 'slow' })
  // claude:2nd has no accounts port here, so it rejects; it only has to settle.
  await Promise.all([auth.status('claude'), auth.status('claude', { slot: '2nd' }).catch(() => {}),
    auth.status('codex'), auth.status('codex', { terminalId: 'fast' })])
})

test('same login stays in order past a rejection, and settled lanes are dropped (F63)', async () => {
  const calls = []
  const auth = new HarnessAuth({ bots: new Map(), client: { call: () => new Promise((resolve, reject) => calls.push({ resolve, reject })) } })
  // A start between two reads keeps all three as separate entries (equal waiting reads would share one).
  const first = auth.status('claude'), second = auth.start('claude', { slot: '1st' }), third = auth.status('claude', { slot: undefined })
  const failed = assert.rejects(first, /first/u)
  await tick(); assert.equal(calls.length, 1)
  calls[0].reject(new Error('first')); await failed
  await tick(); assert.equal(calls.length, 2)
  calls[1].resolve({ structuredContent: { ...laneReply.structuredContent, status: 'waiting' } }); await second
  await tick(); assert.equal(calls.length, 3)
  calls[2].resolve(laneReply); await third
  await assert.rejects(auth.status('codex', { terminalId: 5 }), { code: 'HARNESS_AUTH_TERMINAL_INVALID' })
  await assert.rejects(auth.status('nope'), { code: 'HARNESS_AUTH_HARNESS_INVALID' })
  assert.equal(auth.pending.size, 0)
})

test('auth-login: every row of the machine, seen through what HarnessAuth answers', async () => {
  const client = aiterm(), auth = new HarnessAuth({ bots, client })
  const session = async () => (await auth.status('codex')).auth.session_id
  const enter = () => auth.input('codex', { session_id: 'auth-1', key: 'Enter' })
  await assert.rejects(enter(), { code: 'HARNESS_AUTH_NOT_RUNNING' }) // idle
  client.state.official = 'authenticated'
  assert.equal((await auth.start('codex', { relogin: false })).auth.session_id, null) // no session id: stays idle
  client.state.official = 'blocked'
  assert.equal((await auth.start('codex')).auth.session_id, 'auth-1') // idle -> running
  await enter() // running -> running
  assert.equal((await auth.start('codex')).auth.session_id, 'auth-1') // running: ended, then started
  await auth.cancel('codex'); await assert.rejects(enter(), { code: 'HARNESS_AUTH_NOT_RUNNING' })
  for (const end of ['authenticated', 'failed']) {
    await auth.start('codex'); assert.equal(await session(), 'auth-1')
    client.state.official = end; await auth.status('codex')
    await assert.rejects(enter(), { code: 'HARNESS_AUTH_NOT_RUNNING' })
    client.state.official = 'blocked'; client.state.session = null
  }
  await auth.start('codex'); client.state.session = null; client.state.official = 'blocked'
  await auth.status('codex'); await assert.rejects(enter(), { code: 'HARNESS_AUTH_NOT_RUNNING' }) // blocked without a session
  auth.adopt('codex', 'auth-1'); await enter() // idle -> running
  await auth.remove('codex'); await assert.rejects(enter(), { code: 'HARNESS_AUTH_NOT_RUNNING' })
  await auth.start('codex')
  const answer = client.call
  client.call = async () => { throw Object.assign(new Error('changed'), { code: 'HARNESS_AUTH_REMOTE_TARGET_CHANGED' }) }
  await assert.rejects(auth.status('codex'), { code: 'HARNESS_AUTH_REMOTE_TARGET_CHANGED' })
  client.call = answer; await assert.rejects(enter(), { code: 'HARNESS_AUTH_NOT_RUNNING' })
})
