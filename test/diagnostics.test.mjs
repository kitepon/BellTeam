import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { Diagnostics, createDiagnosticsAdminServer } from '../src/diagnostics.mjs'
import { createBellTeamServer } from '../src/http-server.mjs'
import { attachOlrwOwnerQuestion } from '../src/olrw-management-caller.mjs'
import { createOlrwAuthConsumer } from '../src/usage/olrw-auth-consumer.mjs'

const root = await mkdtemp(join(tmpdir(), 'bellteam-diagnostics-'))
after(() => rm(root, { recursive: true, force: true }))

test('execution diagnostic registry persists and restores the execution reports', async () => {
  const file = join(root, 'execution-registry.json')
  const diagnostics = new Diagnostics(file)
  await diagnostics.initialize()
  const codes = ['REMOTE_SEAT_RESUME_REFUSED', 'RUNNING_EXCLUSIONS_UNAVAILABLE', 'RESTART_ACTIVITY_UNAVAILABLE', 'RUNTIME_LAUNCH_RECORD_UNAVAILABLE', 'FORK_LAUNCH_REFUSED']
  const rows = []
  for (const code of codes) {
    const row = await diagnostics.record({ code, module: 'execution', diagnostic_log: `reason=${code}` })
    assert.equal(row.severity, 'warn')
    assert.equal(row.module, 'execution')
    assert.equal(row.category, code)
    assert.equal(row.diagnostic_log, `reason=${code}`)
    rows.push(row)
  }
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), rows)
  const restored = new Diagnostics(file)
  await restored.initialize({ mode: 'restore' })
  assert.deepEqual(restored.list().sort((a, b) => a.category.localeCompare(b.category)), rows.sort((a, b) => a.category.localeCompare(b.category)))
})

test('the integration remote-seat listener failure is a registered warn report', async () => {
  const diagnostics = new Diagnostics(join(root, 'integration-registry.json'))
  await diagnostics.initialize()
  const row = await diagnostics.record({ code: 'REMOTE_SEAT_LISTEN_FAILED', module: 'integration', diagnostic_log: 'EADDRINUSE' })
  assert.equal(row.severity, 'warn'); assert.equal(row.module, 'integration'); assert.equal(row.diagnostic_log, 'EADDRINUSE')
})

test('the facade\'s LATTICE_UNAVAILABLE cause row is a registered warn report', async () => {
  const diagnostics = new Diagnostics(join(root, 'lattice-unavailable-registry.json'))
  await diagnostics.initialize()
  const row = await diagnostics.record({ code: 'LATTICE_UNAVAILABLE', module: 'integration', diagnostic_log: 'CHILD_UNAVAILABLE charts' })
  assert.equal(row.severity, 'warn'); assert.equal(row.diagnostic_log, 'CHILD_UNAVAILABLE charts')
})

test('an unconfirmed OLRW run of the real caller and consumer is recorded', async t => {
  const diagnostics = new Diagnostics(join(root, 'olrw-registry.json'))
  await diagnostics.initialize()
  const item = { botId: 'bot', question: 'synthetic?', options: ['yes', 'no'], allowOther: false, status: 'open' }
  let listener
  const caller = attachOlrwOwnerQuestion({
    plan: { questionId: 'q', requesterBotId: 'bot', question: item.question, options: item.options, answer: 'yes' },
    ownerQuestions: { get: () => ({ ...item }), watch: fn => { listener = fn; return () => {} } },
    aiControl: { admit: () => () => {} }, assertAuthorized: async () => {},
    createConsumer: ({ assertAuthorized }) => createOlrwAuthConsumer({ secretRequests: {}, runDirectory: join(root, 'olrw-run'), assertAuthorized,
      context: { runId: 'run', requesterBotId: 'bot', toolId: 'olrw-auth', sessionId: 'session', protectedHosted: 'other', roomId: null, expiresAt: new Date(Date.now() + 60000).toISOString() },
      auth: { start: async () => { throw new Error('secret text') }, status: async () => {}, respond: async () => {}, cleanup: async () => {} } }),
    reportFailure: (code, diagnostic_log) => diagnostics.record({ code, module: 'integration', diagnostic_log }),
  })
  t.after(() => caller.close())
  item.status = 'answered'; item.answer = 'yes'
  listener(); await caller.result
  const [row] = diagnostics.list()
  assert.equal(row.category, 'OLRW_MANAGEMENT_EXECUTION_UNCONFIRMED')
  assert.equal(row.severity, 'warn')
  assert.equal(row.diagnostic_log, 'unknown native_unconfirmed')
})

test('診断を署名で集計し、解決後の再発を開き直す', async () => {
  const file = join(root, 'diagnostics.json')
  const diagnostics = new Diagnostics(file)
  await diagnostics.initialize()
  await diagnostics.record({ code: 'IOS_HANG', module: 'app', app_version: '0.1.0(6)' })
  const first = diagnostics.list()[0]
  assert.equal(first.severity, 'high')
  assert.equal(first.occurrence_count, 1)
  await diagnostics.setStatus(first.fingerprint, 'resolved')
  assert.equal(diagnostics.list('open').length, 0)
  await diagnostics.record({ code: 'IOS_HANG', module: 'app', app_version: '0.1.0(6)' })
  assert.equal(diagnostics.list('open')[0].occurrence_count, 2)
  const reloaded = new Diagnostics(file)
  await reloaded.initialize()
  assert.equal(reloaded.list('open')[0].fingerprint, first.fingerprint)
  await assert.rejects(() => diagnostics.record({ code: 'IOS_HANG', module: 'private text' }), /DIAGNOSTIC_INVALID/u)
})

test('管理口はBearerを要求し、BugHubの取得・解決契約を返す', async () => {
  const diagnostics = new Diagnostics(join(root, 'admin.json'))
  await diagnostics.initialize()
  const row = await diagnostics.record({ code: 'IOS_NETWORK_TIMEOUT', module: 'conversation' })
  const server = createDiagnosticsAdminServer({ diagnostics, key: 'test-secret' })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const base = `http://127.0.0.1:${server.address().port}`
    assert.equal((await fetch(`${base}/api/admin/logs`)).status, 401)
    const headers = { authorization: 'Bearer test-secret' }
    const response = await fetch(`${base}/api/admin/logs?status=all&limit=500`, { headers })
    assert.equal(response.status, 200)
    assert.deepEqual((await response.json()).map(item => item.fingerprint), [row.fingerprint])
    const resolved = await fetch(`${base}/api/admin/logs/resolve`, {
      method: 'POST', headers, body: JSON.stringify({ fingerprint: row.fingerprint, note: '確認済み' }),
    })
    assert.equal((await resolved.json()).status, 'resolved')
    const reopened = await fetch(`${base}/api/admin/logs/reopen`, {
      method: 'POST', headers, body: JSON.stringify({ fingerprint: row.fingerprint }),
    })
    assert.equal((await reopened.json()).status, 'open')
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})

test('診断ログを保存して管理口へ渡し、ログなしの続報でも保持する', async () => {
  const diagnostics = new Diagnostics(join(root, 'logs.json'))
  await diagnostics.initialize()
  const log = 'hang_duration_seconds=3\ncall_stack_tree={"callStacks":[]}'
  await diagnostics.record({ code: 'IOS_HANG', module: 'app', app_version: '0.1.0(8)', diagnostic_log: log })
  await diagnostics.record({ code: 'IOS_HANG', module: 'app' })
  const server = createDiagnosticsAdminServer({ diagnostics, key: 'test-secret' })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/logs`, {
      headers: { authorization: 'Bearer test-secret' },
    })
    const [row] = await response.json()
    assert.equal(row.diagnostic_log, log)
    assert.equal(row.diagnostic_log_version, '0.1.0(8)')
    assert.ok(Number.isFinite(Date.parse(row.diagnostic_log_received_at)))
    assert.equal(row.occurrence_count, 2)
    await assert.rejects(() => diagnostics.record({ code: 'IOS_HANG', module: 'app', diagnostic_log: 42 }), /DIAGNOSTIC_INVALID/u)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})

test('iPhone診断の受付はCloudflare認証後に限り、Bot一覧の更新を待たない', async () => {
  const diagnostics = new Diagnostics(join(root, 'intake.json'))
  await diagnostics.initialize()
  const server = createBellTeamServer({
    authorize: async request => request.headers['cf-access-jwt-assertion'] === 'test-assertion',
    bots: { async refresh() { throw new Error('診断受付では呼ばない') } },
    diagnostics,
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const url = `http://127.0.0.1:${server.address().port}/api/diagnostics`
    const body = JSON.stringify({ code: 'IOS_HANG', module: 'app', app_version: '0.1.0(6)', diagnostic_log: 'call_stack_tree={"callStacks":[]}' })
    assert.equal((await fetch(url, { method: 'POST', body })).status, 401)
    const headers = { 'cf-access-jwt-assertion': 'test-assertion' }
    assert.equal((await fetch(url, { method: 'POST', headers, body })).status, 202)
    assert.equal(diagnostics.list()[0].occurrence_count, 1)
    assert.equal(diagnostics.list()[0].diagnostic_log, 'call_stack_tree={"callStacks":[]}')
    assert.equal((await fetch(url, { method: 'POST', headers, body: JSON.stringify({ code: 'SERVER_HTTP_500', module: 'server' }) })).status, 400)
    const handled = JSON.stringify({ code: 'IOS_NETWORK_FAILURE', module: 'queue', app_version: '1.0.1(46)', severity: 'info', diagnostic_log: 'user_impact=none\napp_handling=recovered' })
    assert.equal((await fetch(url, { method: 'POST', headers, body: handled })).status, 202)
    assert.equal(diagnostics.list().find(row => row.category === 'IOS_NETWORK_FAILURE').severity, 'info')
    assert.equal(diagnostics.list().find(row => row.category === 'IOS_NETWORK_FAILURE').status, 'resolved')
    assert.equal((await fetch(url, { method: 'POST', headers, body: JSON.stringify({ code: 'IOS_NETWORK_FAILURE', module: 'queue', severity: 'urgent' }) })).status, 400)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})

test('サーバーの500エラーはメッセージを除いたスタックを保存する', async () => {
  const diagnostics = new Diagnostics(join(root, 'server-error.json'))
  await diagnostics.initialize()
  const server = createBellTeamServer({
    authorize: async () => true,
    bots: { async refresh() { throw new Error('private response content') } },
    diagnostics,
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/bots`)
    assert.equal(response.status, 500)
    const row = diagnostics.list()[0]
    assert.equal(row.category, 'SERVER_HTTP_500')
    assert.match(row.diagnostic_log, /^Error\n\s+at /u)
    assert.match(row.diagnostic_log, /^operation=member_list_read$/mu)
    assert.match(row.diagnostic_log, /^trigger=unknown$/mu)
    assert.match(row.diagnostic_log, /^expected_result=bot_list_response$/mu)
    assert.match(row.diagnostic_log, /^result_basis=server_observation$/mu)
    assert.match(row.diagnostic_log, /^screen_observation=not_observed$/mu)
    assert.doesNotMatch(row.diagnostic_log, /private response content/u)
    assert.equal(row.diagnostic_log.includes(process.cwd()), false)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})

test('根拠付き調査注記は管理GETだけへ添え、診断原本と集計を変更せず設置間で共有しない', async () => {
  const file = join(root, 'investigated.json')
  const investigationsFile = join(root, 'investigations.json')
  const raw = new Diagnostics(file)
  await raw.initialize()
  const original = await raw.record({ code: 'IOS_HTTP_5XX', module: 'conversation', app_version: '1.0(35)', diagnostic_log: 'module=conversation\nhttp_status=500' })
  const before = await readFile(file, 'utf8')
  const investigation = { summary: '最新35は操作復元不能。過去のPOST失敗は別条件。', evidence: ['fixture/historical.json#POST'], updated_at: '2026-10-16T03:25:00Z' }
  await writeFile(investigationsFile, JSON.stringify({ [original.fingerprint]: investigation }))
  const diagnostics = new Diagnostics(file, { investigationsFile })
  await diagnostics.initialize()
  const server = createDiagnosticsAdminServer({ diagnostics, key: 'synthetic-admin-key' })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const url = `http://127.0.0.1:${server.address().port}/api/admin/logs`
    assert.equal((await fetch(url)).status, 401)
    const [annotated] = await (await fetch(url, { headers: { authorization: 'Bearer synthetic-admin-key' } })).json()
    assert.deepEqual(annotated, { ...original, investigation })
    diagnostics.list()[0].investigation.summary = '呼出元の書換え'
    assert.deepEqual(diagnostics.list()[0].investigation, investigation)
    assert.equal(await readFile(file, 'utf8'), before)
    assert.deepEqual(diagnostics.rows.get(original.fingerprint), original)
    await diagnostics.record({ code: 'IOS_HTTP_5XX', module: 'conversation' })
    const [saved] = JSON.parse(await readFile(file, 'utf8'))
    assert.equal(saved.occurrence_count, 2)
    assert.equal(saved.diagnostic_log, original.diagnostic_log)
    assert.equal(saved.severity, original.severity)
    assert.equal(saved.status, original.status)
    assert.equal(Object.hasOwn(saved, 'investigation'), false)
    const otherInstallation = new Diagnostics(file)
    await otherInstallation.initialize()
    assert.equal(Object.hasOwn(otherInstallation.list()[0], 'investigation'), false)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})

test('明示した調査注記fileの欠落・不正は値を含めず警告し、診断原本は取得できる', async () => {
  const file = join(root, 'notes-optional.json')
  const investigationsFile = join(root, 'notes-private-file.json')
  const diagnostics = new Diagnostics(file, { investigationsFile })
  const warnings = []
  const stderr = process.stderr.write
  process.stderr.write = chunk => { warnings.push(String(chunk)); return true }
  try {
    await diagnostics.initialize()
    const original = await diagnostics.record({ code: 'IOS_HTTP_5XX', module: 'conversation' })
    assert.deepEqual(diagnostics.list(), [original])
    for (const invalid of ['not JSON', JSON.stringify({ [original.fingerprint]: { summary: 'synthetic-private-note' } })]) {
      await writeFile(investigationsFile, invalid)
      await diagnostics.initialize()
      assert.deepEqual(diagnostics.list(), [original])
    }
    assert.equal(warnings.length, 3)
    assert.ok(warnings.every(line => line === 'BellTeam: 診断の調査注記を読み込めませんでした。診断原本はそのまま返します。\n'))
    assert.doesNotMatch(warnings.join(''), /notes-private-file|synthetic-private-note|not JSON/u)
  } finally {
    process.stderr.write = stderr
  }
})

test('通信の失敗は、送信元が付けた重大度で登録する。付いていない報告は未評価として今までの重大度を保つ', async () => {
  const diagnostics = new Diagnostics(join(root, 'network.json'))
  await diagnostics.initialize()
  const unassessed = await diagnostics.record({ code: 'IOS_NETWORK_TIMEOUT', module: 'conversation', app_version: '1.0.1(45)' })
  assert.equal(unassessed.severity, 'high')
  assert.equal(unassessed.status, 'open')
  assert.equal(unassessed.message_template, 'Appleアプリの通信が時間切れになった（重大度は旧契約の暫定。影響とアプリの対処は未評価）')
  assert.equal((await diagnostics.record({ code: 'IOS_NETWORK_FAILURE', module: 'conversation' })).severity, 'warn')
  // 解決済みの旧形式の行は、次の旧形式の報告で同じ署名・同じ重大度のまま開く。
  await diagnostics.setStatus(unassessed.fingerprint, 'resolved')
  const reopened = await diagnostics.record({ code: 'IOS_NETWORK_TIMEOUT', module: 'conversation', app_version: '1.0.1(45)' })
  assert.deepEqual([reopened.fingerprint, reopened.severity, reopened.status, reopened.occurrence_count], [unassessed.fingerprint, 'high', 'open', 2])
  const harmed = await diagnostics.record({ code: 'IOS_NETWORK_TIMEOUT', module: 'conversation', severity: 'warn', diagnostic_log: 'user_impact=result_unknown' })
  assert.equal(harmed.severity, 'warn')
  assert.equal(harmed.message_template, 'Appleアプリの通信が時間切れになった（影響あり）')
  assert.notEqual(harmed.fingerprint, unassessed.fingerprint)
  assert.equal(diagnostics.list().find(row => row.fingerprint === unassessed.fingerprint).severity, 'high')
  await assert.rejects(() => diagnostics.record({ code: 'IOS_NETWORK_TIMEOUT', module: 'conversation', severity: 'critical' }), /DIAGNOSTIC_INVALID/u)
  await assert.rejects(() => diagnostics.record({ code: 'IOS_HTTP_5XX', module: 'bots', severity: 3 }), /DIAGNOSTIC_INVALID/u)
  // アプリ自身の異常（ハング・クラッシュ）は、送信元の重大度を読まない。
  assert.equal((await diagnostics.record({ code: 'IOS_CRASH', module: 'app', severity: 'info' })).severity, 'fatal')
})

test('適切に処理した通信の失敗（info）は、根拠の行がある時だけ参考として残し、修理の対象（open）にしない', async () => {
  const diagnostics = new Diagnostics(join(root, 'reference.json'))
  await diagnostics.initialize()
  const report = { code: 'IOS_NETWORK_TIMEOUT', module: 'queue', severity: 'info', diagnostic_log: 'error_code=-1001\nuser_impact=none\napp_handling=recovered' }
  const first = await diagnostics.record(report)
  assert.equal(first.severity, 'info')
  assert.equal(first.status, 'resolved')
  assert.equal(first.message_template, 'Appleアプリの通信が時間切れになった（適切に処理した参考記録）')
  const again = await diagnostics.record(report)
  assert.equal(again.status, 'resolved')
  assert.equal(again.occurrence_count, 2)
  assert.equal(diagnostics.list('open').length, 0)
  // 根拠の無いinfoは参考として扱わない。未評価として、今までの重大度でopenにする。
  for (const log of [undefined, 'error_code=-1001', 'user_impact=none', 'user_impact=none\napp_handling=', 'user_impact=input_lost\napp_handling=recovered']) {
    const ungrounded = await diagnostics.record({ ...report, diagnostic_log: log })
    assert.deepEqual([ungrounded.severity, ungrounded.status], ['high', 'open'])
    assert.notEqual(ungrounded.fingerprint, first.fingerprint)
    assert.match(ungrounded.message_template, /未評価/u)
  }
  assert.equal(diagnostics.list().find(row => row.fingerprint === first.fingerprint).occurrence_count, 2)
  // 管理口で開いた参考の行は、次の報告でも開いたままにする。
  await diagnostics.setStatus(first.fingerprint, 'open')
  assert.equal((await diagnostics.record(report)).status, 'open')
  // 影響のあった報告は別の行で、解決済みでも開き直す。
  const harmed = await diagnostics.record({ ...report, severity: 'warn' })
  assert.equal(harmed.status, 'open')
  await diagnostics.setStatus(harmed.fingerprint, 'resolved')
  assert.equal((await diagnostics.record({ ...report, severity: 'warn' })).status, 'open')
})

test('サーバーの通知と設定の失敗は、影響ごとのcodeで登録する', async () => {
  const diagnostics = new Diagnostics(join(root, 'server-reports.json'))
  await diagnostics.initialize()
  assert.equal((await diagnostics.record({ code: 'SERVER_PUSH_SEND_FAILED', module: 'notifications', diagnostic_log: 'APNS_TIMEOUT' })).severity, 'warn')
  assert.equal((await diagnostics.record({ code: 'SERVER_PUSH_UNAVAILABLE', module: 'notifications', diagnostic_log: 'PUSH_RELAY_CONNECTION_FAILED' })).severity, 'high')
  // 分ける前の記録（SERVER_PUSH_FAILED）は、保存済みの行の重大度のまま読める。
  assert.equal((await diagnostics.record({ code: 'SERVER_PUSH_FAILED', module: 'notifications' })).severity, 'high')
  // 起動時の記録が弾かれると、設定を反映できなかった機能があるだけでサーバーが起動できなくなる。
  assert.equal((await diagnostics.record({ code: 'SERVER_FEATURE_CONFIGURATION_FAILED', module: 'server', diagnostic_log: 'notifications' })).severity, 'high')
  assert.equal((await diagnostics.record({ code: 'SERVER_CALL_CONFIGURATION_FAILED', module: 'server', diagnostic_log: 'CALL_CONFIGURATION_FAILED' })).severity, 'warn')
})

test('同時に来た記録の保存は1回にまとめ、返事は保存のあとにする', async () => {
  const path = join(root, 'group-commit.json')
  const diagnostics = new Diagnostics(path)
  await diagnostics.initialize()
  const writes = new Set()
  const save = diagnostics.save.bind(diagnostics)
  diagnostics.save = () => { const done = save(); writes.add(done); return done }
  const rows = await Promise.all(Array.from({ length: 50 }, (_, i) => diagnostics.record({ code: 'SERVER_HTTP_503', module: 'server', diagnostic_log: `n=${i}` })))
  assert.equal(rows.length, 50)
  assert.ok(writes.size < 10, `writes=${writes.size}`)
  assert.equal(JSON.parse(await readFile(path, 'utf8'))[0].occurrence_count, 50)
})

test('pendingは受け付けた記録の保存が済むまで解決しない', async () => {
  const path = join(root, 'pending-covers-save.json')
  const diagnostics = new Diagnostics(path)
  await diagnostics.initialize()
  void diagnostics.record({ code: 'SERVER_HTTP_503', module: 'server' })
  await diagnostics.pending
  assert.equal(JSON.parse(await readFile(path, 'utf8')).length, 1)
})
