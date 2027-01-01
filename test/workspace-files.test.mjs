import { createRunner } from '../src/diagrams/runner.mjs'
import textRowMachine from '../src/workspace/text-row.machine.json' with { type: 'json' }
import touchMachine from '../src/workspace/touch.machine.json' with { type: 'json' }
import assert from 'node:assert/strict'
import { execFile as execFileCb } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { createBellTeamServer } from '../src/http-server.mjs'
import { createWorkspaceService } from '../src/workspace/http-api.mjs'
import { WORKSPACE_PANEL_CSS } from '../src/workspace/panel-html.mjs'
import { JA } from '../src/workspace/i18n-ja.mjs'
import { format } from '../src/workspace/i18n.mjs'

// Stand-in for the panel's t() when a test evals a function out of WORKSPACE_PANEL_JS.
const tFn = (key, params) => format(JA[key] ?? key, params)

const execFile = promisify(execFileCb)

async function setupServer(t) {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-workspace-test-'))
  const botDir = join(root, 'bots', 'bot-cinderella')
  await mkdir(join(botDir, 'docs', 'assets'), { recursive: true })
  await writeFile(join(botDir, 'docs', 'report.html'), '<!doctype html><link rel="stylesheet" href="./assets/style.css"><h1>MMOBank Report</h1>')
  await writeFile(join(botDir, 'docs', 'assets', 'style.css'), 'body { color: navy; }')
  await writeFile(join(botDir, 'docs', '.env.secret'), 'TOP_SECRET=1')
  await writeFile(join(botDir, 'hello.mjs'), 'export const answer = 42\n')

  const bots = new Map([
    ['bot-cinderella', { id: 'bot-cinderella', name: 'シンデレラ', position: 'MMOBank統括', project: botDir, projectRoot: botDir }],
  ])
  bots.refresh = async () => {}

  const sentTurns = []
  const messenger = {
    async enqueueUserTurn(item) {
      sentTurns.push(item)
      return { delivery: 'queued' }
    },
  }
  const rooms = new Map([['room-1', { id: 'room-1', memberIds: ['bot-cinderella', 'bot-gone'] }]])
  const workspace = createWorkspaceService({ bots, rooms: () => rooms, messenger })
  const ownerServer = createBellTeamServer({
    bots,
    rooms: new Map(),
    authorize: async req => req.headers.authorization === 'Bearer owner-token',
    workspace,
  })
  const internalServer = createBellTeamServer({
    bots,
    rooms: new Map(),
    authorize: async () => true,
    internal: true,
    workspace,
  })
  ownerServer.listen(0, '127.0.0.1'); await once(ownerServer, 'listening')
  internalServer.listen(0, '127.0.0.1'); await once(internalServer, 'listening')
  t.after(async () => {
    await new Promise(r => ownerServer.close(r))
    await new Promise(r => internalServer.close(r))
    await rm(root, { recursive: true, force: true })
  })
  return {
    root,
    botDir,
    sentTurns,
    ownerBase: `http://127.0.0.1:${ownerServer.address().port}`,
    internalBase: `http://127.0.0.1:${internalServer.address().port}`,
    authHeaders: { authorization: 'Bearer owner-token', 'content-type': 'application/json' },
  }
}

test('Bot内部リスナーからのワークスペースAPIアクセスは全て403で遮断し、ワンタイムチケットは単発かつスコープ限定で動作する', async t => {
  const { ownerBase, internalBase, authHeaders } = await setupServer(t)

  const forbidden = await fetch(`${internalBase}/api/workspace/tree?botId=bot-cinderella`)
  assert.equal(forbidden.status, 403)
  assert.equal((await forbidden.json()).error, 'WORKSPACE_OWNER_REQUIRED')

  // Unauthenticated owner access -> 401
  assert.equal((await fetch(`${ownerBase}/api/workspace/tree`)).status, 401)

  // Issue one-time ticket with Owner Bearer token
  const ticketRes = await fetch(`${ownerBase}/api/workspace/panel-ticket`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ botId: 'bot-cinderella' }),
  })
  assert.equal(ticketRes.status, 200)
  const { ticket, openPath } = await ticketRes.json()
  assert.ok(ticket)

  // Exchange ticket -> 303 redirect + HttpOnly SameSite=Strict Cookie
  const openRes = await fetch(`${ownerBase}${openPath}`, { redirect: 'manual' })
  assert.equal(openRes.status, 303)
  const setCookie = openRes.headers.get('set-cookie') ?? ''
  assert.match(setCookie, /HttpOnly/i)
  assert.match(setCookie, /SameSite=Strict/i)
  const cookiePair = setCookie.split(';')[0]

  // Replaying the same one-time ticket MUST fail with 401
  const replay = await fetch(`${ownerBase}${openPath}`, { redirect: 'manual' })
  assert.equal(replay.status, 401)

  // Panel Cookie grants access to /api/workspace/*
  const panelHtml = await fetch(`${ownerBase}/api/workspace/panel/`, { headers: { cookie: cookiePair } })
  assert.equal(panelHtml.status, 200)
  assert.match(await panelHtml.text(), /id="toggleSidebarBtn"/)

  // The state machine runner the page imports, under the panel cookie and CSP
  for (const name of ['runner.mjs', 'definition.mjs', 'xstate/xstate.esm.js', 'machines/rtc.mjs', 'machines/render-mode.mjs', 'machines/view.mjs', 'machines/text-row.mjs', 'machines/search.mjs', 'machines/touch.mjs', 'machines/composition.mjs', 'machines/dom-patch.mjs']) {
    const script = await fetch(`${ownerBase}/api/workspace/panel/${name}`, { headers: { cookie: cookiePair } })
    assert.equal(script.status, 200, name)
    assert.match(script.headers.get('content-security-policy'), /script-src 'self'/)
  }
  assert.equal((await fetch(`${ownerBase}/api/workspace/panel/xstate/xstate.development.esm.js`, { headers: { cookie: cookiePair } })).status, 404)

  const treeRes = await fetch(`${ownerBase}/api/workspace/tree?botId=bot-cinderella`, { headers: { cookie: cookiePair } })
  assert.equal(treeRes.status, 200)

  // Panel Cookie MUST NOT authenticate non-workspace endpoints like /api/updates
  const updatesRes = await fetch(`${ownerBase}/api/updates`, { headers: { cookie: cookiePair } })
  assert.equal(updatesRes.status, 403)
})

test('ファイル閲覧・ETag楽観ロック保存・新規作成・検索・Git Diff・Botへの選択行指示・隔離HTMLプレビューが動作する', async t => {
  const { botDir, ownerBase, authHeaders, sentTurns } = await setupServer(t)

  // 1. Read + ETag optimistic lock write
  const filePath = join(botDir, 'hello.mjs')
  const read1 = await (await fetch(`${ownerBase}/api/workspace/content?botId=bot-cinderella&path=${encodeURIComponent(filePath)}`, { headers: authHeaders })).json()
  assert.equal(read1.content, 'export const answer = 42\n')
  assert.match(read1.etag, /^sha256:/)

  const writeOk = await fetch(`${ownerBase}/api/workspace/content`, {
    method: 'PUT',
    headers: authHeaders,
    body: JSON.stringify({ botId: 'bot-cinderella', path: filePath, content: 'export const answer = 64\n', expectedEtag: read1.etag }),
  })
  assert.equal(writeOk.status, 200)
  const writeData = await writeOk.json()
  assert.notEqual(writeData.etag, read1.etag)

  // Stale ETag -> 409 FILE_MODIFIED with currentContent
  const stale = await fetch(`${ownerBase}/api/workspace/content`, {
    method: 'PUT',
    headers: authHeaders,
    body: JSON.stringify({ botId: 'bot-cinderella', path: filePath, content: 'export const answer = 99\n', expectedEtag: read1.etag }),
  })
  assert.equal(stale.status, 409)
  const staleBody = await stale.json()
  assert.equal(staleBody.error, 'FILE_MODIFIED')
  assert.equal(staleBody.currentContent, 'export const answer = 64\n')

  // 2. Fuzzy file jump + full-text search
  const jump = await (await fetch(`${ownerBase}/api/workspace/files?botId=bot-cinderella&query=report`, { headers: authHeaders })).json()
  assert.ok(jump.files.some(f => f.relPath.endsWith('report.html')))

  const search = await (await fetch(`${ownerBase}/api/workspace/search?botId=bot-cinderella&q=answer%20%3D%2064`, { headers: authHeaders })).json()
  assert.equal(search.matches.length, 1)
  assert.equal(search.matches[0].line, 1)

  // 3. Git Diff + Discard
  await execFile('git', ['init'], { cwd: botDir })
  await execFile('git', ['config', 'user.email', 'test@kitepon.dev'], { cwd: botDir })
  await execFile('git', ['config', 'user.name', 'Test'], { cwd: botDir })
  await execFile('git', ['add', 'hello.mjs'], { cwd: botDir })
  await execFile('git', ['commit', '-m', 'init'], { cwd: botDir })
  await writeFile(filePath, 'export const answer = 128\n')

  const diff = await (await fetch(`${ownerBase}/api/workspace/diff?botId=bot-cinderella`, { headers: authHeaders })).json()
  assert.equal(diff.isGitRepo, true)
  const helloDiff = diff.files.find(f => f.relPath === 'hello.mjs')
  assert.deepEqual([helloDiff.added, helloDiff.deleted, helloDiff.hunks, helloDiff.patch], [1, 1, undefined, undefined]) // the list is counts only
  const one = await (await fetch(`${ownerBase}/api/workspace/diff?botId=bot-cinderella&file=hello.mjs`, { headers: authHeaders })).json()
  assert.equal(one.files.length, 1)
  assert.equal(one.files[0].hunks.length, 1)

  const discard = await fetch(`${ownerBase}/api/workspace/git-discard`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ botId: 'bot-cinderella', root: botDir, relPath: 'hello.mjs' }),
  })
  assert.equal(discard.status, 200)
  const afterDiscard = await (await fetch(`${ownerBase}/api/workspace/content?botId=bot-cinderella&path=${encodeURIComponent(filePath)}`, { headers: authHeaders })).json()
  assert.equal(afterDiscard.content, 'export const answer = 64\n')

  // 4. Direct line instruction to Bot
  const instruct = await fetch(`${ownerBase}/api/workspace/instruct`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ botId: 'bot-cinderella', path: filePath, startLine: 1, endLine: 1, snippet: 'export const answer = 64', instruction: '定数名を MEMORY_GB に変更して' }),
  })
  assert.equal(instruct.status, 202)
  assert.equal(sentTurns.length, 1)
  assert.equal(sentTurns[0].target, 'bot-cinderella')
  assert.match(sentTurns[0].message, /hello\.mjs:L1/)

  // 5. Isolated HTML preview (no Cookie/Bearer required, CORS *, dotfile blocked)
  const prevRes = await fetch(`${ownerBase}/api/workspace/preview-token`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ botId: 'bot-cinderella', entryPath: join(botDir, 'docs', 'report.html') }),
  })
  assert.equal(prevRes.status, 200)
  const { token, previewUrl } = await prevRes.json()

  const htmlRes = await fetch(`${ownerBase}${previewUrl}`)
  assert.equal(htmlRes.status, 200)
  assert.equal(htmlRes.headers.get('access-control-allow-origin'), '*')
  assert.equal(htmlRes.headers.get('referrer-policy'), 'no-referrer')
  assert.match(await htmlRes.text(), /MMOBank Report/)

  const cssRes = await fetch(`${ownerBase}/api/workspace/preview/${token}/assets/style.css`)
  assert.equal(cssRes.status, 200)
  assert.match(await cssRes.text(), /color: navy/)

  // Dotfile inside preview directory MUST be blocked with 403
  const dotRes = await fetch(`${ownerBase}/api/workspace/preview/${token}/.env.secret`)
  assert.equal(dotRes.status, 403)
})

test('roomId付きチケットはルームのメンバーBotへ限定され、room-membersが登録済みメンバーだけを返す', async t => {
  const { ownerBase, authHeaders } = await setupServer(t)
  const ticket = body => fetch(ownerBase + '/api/workspace/panel-ticket', { method: 'POST', headers: authHeaders, body: JSON.stringify(body) })

  assert.equal((await ticket({ roomId: 'room-nope' })).status, 404)
  const issued = await (await ticket({ roomId: 'room-1', botId: 'bot-outsider' })).json()
  const open = await fetch(ownerBase + issued.openPath, { redirect: 'manual' })
  assert.equal(open.status, 303)
  const location = new URL(open.headers.get('location'), ownerBase)
  assert.equal(location.searchParams.get('roomId'), 'room-1')
  assert.equal(location.searchParams.get('botId'), 'bot-cinderella') // an outsider falls back to the first member
  const cookie = open.headers.get('set-cookie').split(';')[0]

  const members = await (await fetch(ownerBase + '/api/workspace/room-members?roomId=room-1', { headers: { cookie } })).json()
  assert.deepEqual(members.members.map(m => m.id), ['bot-cinderella'])
  assert.equal((await fetch(ownerBase + '/api/workspace/room-members?roomId=nope', { headers: { cookie } })).status, 404)
})

test('長さを送らない(chunked)panel-ticketでもBot・ルーム・パスが残る', async t => {
  const { ownerBase, authHeaders } = await setupServer(t)
  const body = new Blob([JSON.stringify({ roomId: 'room-1', botId: 'bot-cinderella', path: '/srv/a.txt' })]).stream()
  const issued = await (await fetch(ownerBase + '/api/workspace/panel-ticket', { method: 'POST', headers: authHeaders, body, duplex: 'half' })).json()
  const open = await fetch(ownerBase + issued.openPath, { redirect: 'manual' })
  const location = new URL(open.headers.get('location'), ownerBase)
  assert.equal(location.searchParams.get('roomId'), 'room-1')
  assert.equal(location.searchParams.get('botId'), 'bot-cinderella')
  assert.equal(location.searchParams.get('path'), '/srv/a.txt')
})

test('パネルCSSはBellTeamのlight/dark配色を変数で持ち、GitHub配色の直書きを残さない', () => {
  assert.match(WORKSPACE_PANEL_CSS, /color-scheme: light dark/)
  assert.match(WORKSPACE_PANEL_CSS, /@media \(prefers-color-scheme: light\)[\s\S]*--bg: #F8F8FB[\s\S]*--accent: #6147D4[\s\S]*--accent-bg: #E8E0FF/)
  assert.match(WORKSPACE_PANEL_CSS, /--bg: #14161F[\s\S]*--accent: #8A76F2/)
  assert.doesNotMatch(WORKSPACE_PANEL_CSS, /#0d1117|#161b22|#58a6ff|#090d13|#1f6feb|#12131C|#6355E0/i)
})

test('パネルの選択中ラベルと入力欄の案内文字は明暗どちらも4.5:1以上', () => {
  const [dark, light] = WORKSPACE_PANEL_CSS.split('@media (prefers-color-scheme: light)')
  const tokens = css => Object.fromEntries([...css.matchAll(/--([\w-]+): (#[0-9A-Fa-f]{6}|rgba\([^)]*\));/g)].map(m => [m[1], m[2]]))
  const rgba = v => v.startsWith('#') ? [1, 3, 5].map(i => parseInt(v.slice(i, i + 2), 16)).concat(1) : v.match(/[\d.]+/g).map(Number)
  const over = (top, under) => top.slice(0, 3).map((c, i) => c * top[3] + under[i] * (1 - top[3]))
  const lum = c => c.slice(0, 3).map(v => v / 255).map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0)
  const ratio = (a, b) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05)
  for (const selector of ['.tree-row.active', '.tab-chip .x:hover', '.pill button.active', '#homeBtn.active']) {
    assert.ok(WORKSPACE_PANEL_CSS.includes(selector + ' { background: var(--accent-bg); color: var(--bd-violet);'), selector)
  }
  assert.match(WORKSPACE_PANEL_CSS, /input::placeholder, textarea::placeholder \{ color: var\(--muted\); opacity: 1; \}/)
  for (const [theme, t] of [['dark', tokens(dark)], ['light', { ...tokens(dark), ...tokens(light) }]]) {
    for (const under of ['bg', 'panel', 'panel-alt']) {
      const selected = ratio(rgba(t['bd-violet']), over(rgba(t['accent-bg']), rgba(t[under])))
      assert.ok(selected >= 4.5, `${theme} selected on ${under}: ${selected.toFixed(2)}`)
    }
    for (const under of ['inset', 'bg', 'panel']) {
      const hint = ratio(rgba(t.muted), rgba(t[under]))
      assert.ok(hint >= 4.5, `${theme} placeholder on ${under}: ${hint.toFixed(2)}`)
    }
  }
})

test('パネル上部はブラウザ型タブ1本: 固定モード・Jump・全文検索・ブランド名が無く、+メニューは3項目', async () => {
  const { renderWorkspacePanelHtml } = await import('../src/workspace/panel-html.mjs')
  const { WORKSPACE_PANEL_JS } = await import('../src/workspace/panel-client.mjs')
  const html = renderWorkspacePanelHtml()
  const body = html.split('<body')[1]
  const header = /<header[\s\S]*?<\/header>/.exec(body)[0]
  assert.doesNotMatch(body, /BellTeam Workspace|class="brand"|data-mode=|class="mode-tabs"/) // <title> may keep the name
  assert.doesNotMatch(header, /Jump|全文検索|quickOpenBtn|globalSearchBtn/)
  assert.deepEqual([...header.matchAll(/data-add="(\w+)"/g)].map(m => m[1]), ['pick', 'browser', 'diff'])
  assert.match(body, /id="pane-empty"/)
  assert.match(WORKSPACE_PANEL_JS, /sel\.style\.display = state\.roomId \|\| boot\.initialBotId \? 'none' : ''/)
})

test('プレビュー可否: html/htm/md/svg/csv/tsv とPDFが対象で、バイナリのhtmlなどは除く', async () => {
  const { WORKSPACE_PANEL_JS: js } = await import('../src/workspace/panel-client.mjs')
  const src = /function isHtmlTab[^\n]*\nfunction isPdfTab[^\n]*\nfunction isPreviewable[^\n]*\n/.exec(js)[0]
  const { isHtmlTab, isPreviewable } = new Function(src + '; return { isHtmlTab, isPreviewable }')()
  assert.ok(isHtmlTab({ path: '/a/index.HTML' }) && isHtmlTab({ path: 'x.htm' }) && !isHtmlTab({ path: 'a.md' }))
  assert.ok(isPreviewable({ path: 'r.md' }) && isPreviewable({ path: 'r.html' }))
  assert.ok(!isPreviewable({ path: 'app.mjs' }) && !isPreviewable({ path: 'r.html', isBinary: true }))
})

test('rail=rightは右端の縦レール配置にし、既定は横バーのまま。チケット交換でもrailを引き継ぐ', async t => {
  const { renderWorkspacePanelHtml } = await import('../src/workspace/panel-html.mjs')
  assert.match(renderWorkspacePanelHtml({ rail: 'right' }), /<div class="app rail-right">/)
  assert.match(renderWorkspacePanelHtml(), /<div class="app">/)
  assert.match(renderWorkspacePanelHtml({ rail: 'bogus' }), /<div class="app">/)
  const { ownerBase, authHeaders } = await setupServer(t)
  const { openPath } = await (await fetch(ownerBase + '/api/workspace/panel-ticket', { method: 'POST', headers: authHeaders, body: '{}' })).json()
  const open = await fetch(ownerBase + openPath + '&rail=right', { redirect: 'manual' })
  assert.equal(new URL(open.headers.get('location'), ownerBase).searchParams.get('rail'), 'right')
  const cookie = open.headers.get('set-cookie').split(';')[0]
  const page = await (await fetch(ownerBase + '/api/workspace/panel/?rail=right', { headers: { cookie } })).text()
  assert.match(page, /class="app rail-right"/)
})

test('パネルのサイドバーは1行ヘッダー、ルームのメンバー帯は無く、タブ0枚ではツリーが全幅', async () => {
  const { renderWorkspacePanelHtml, WORKSPACE_PANEL_CSS } = await import('../src/workspace/panel-html.mjs')
  const { WORKSPACE_PANEL_JS } = await import('../src/workspace/panel-client.mjs')
  const body = renderWorkspacePanelHtml({ initialRoomId: 'r' }).split('<body')[1]
  const side = /<aside[\s\S]*?<\/aside>/.exec(body)[0]
  assert.equal(side.match(/class="side-header"/g).length, 1)
  assert.doesNotMatch(body, /dirInput|goDirBtn|id="roomMembers"/)
  for (const id of ['upDirBtn', 'refreshTreeBtn', 'newFileBtn', 'newFolderBtn', 'quickOpenBtn', 'globalSearchBtn', 'quickRoots']) assert.match(side, new RegExp('id="' + id + '"'))
  for (const id of ['upDirBtn', 'refreshTreeBtn']) assert.match(side, new RegExp('id="' + id + '"[^>]* aria-label="[^"]+"'))
  assert.match(body, /<summary aria-label="[^"]+">⋯/)
  assert.doesNotMatch(body, /ripgrep/i)
  assert.match(WORKSPACE_PANEL_CSS, /\.app\.is-empty \.sidebar:not\(\.hidden\) \{[^}]*width: 100%/)
  assert.match(WORKSPACE_PANEL_JS, /scrollIntoView\?\.\(\{ block: 'nearest'/)
  assert.doesNotMatch(WORKSPACE_PANEL_JS, /renderRoomMembers|switchBot/)
})

test('ブラウザ/差分タブでも狭幅・レールではツリーを閉じ、既存ブラウザセッションをタブに出し、ブラウザ操作列は1行', async () => {
  const { renderWorkspacePanelHtml } = await import('../src/workspace/panel-html.mjs')
  const { WORKSPACE_PANEL_JS: js } = await import('../src/workspace/panel-client.mjs')
  assert.match(js, /\(curSpecial\(\) \|\| tab\) && \(state\.rail \|\| window\.innerWidth <= 820\)\) \$\('sidebar'\)\.classList\.add\('hidden'\)/)
  assert.match(js, /async function surfaceBrowserTab/)
  assert.match(js, /await surfaceBrowserTab\(\{ atLoad: true \}\)/)
  const bar = /<div class="browser-bar">[\s\S]*?<\/div>\n          <div class="browser-tabs"/.exec(renderWorkspacePanelHtml().split('<body')[1])[0]
  for (const id of ['browserSessionSelect', 'navBackBtn', 'navReloadBtn', 'browserUrlInput', 'browserGoBtn', 'handoffDoneBtn', 'openOwnerBrowserBtn']) assert.match(bar, new RegExp('id="' + id + '"'))
})

test('パネルはチケットを頼んだアプリの言語で出る。cookie以外で認証済みの要求でも同じで、言語なしのチケットはページ要求の言語のまま', async t => {
  const { ownerBase, authHeaders } = await setupServer(t)
  const openPanel = async language => {
    const { openPath } = await (await fetch(ownerBase + '/api/workspace/panel-ticket', { method: 'POST', headers: { ...authHeaders, ...language }, body: '{}' })).json()
    return (await fetch(ownerBase + openPath, { redirect: 'manual' })).headers.get('set-cookie').split(';')[0]
  }
  const langOf = async headers => /<html lang="([^"]+)">/.exec(await (await fetch(ownerBase + '/api/workspace/panel/', { headers: { 'accept-language': 'ja', ...headers } })).text())[1]
  const english = await openPanel({ 'accept-language': 'en-US' })
  assert.equal(await langOf({ cookie: english }), 'en')
  assert.equal(await langOf({ ...authHeaders, cookie: english }), 'en')
  assert.equal(await langOf(authHeaders), 'ja')
  // fetch adds `accept-language: *` when none is given, so "no language" is sent as an empty header.
  const none = await openPanel({ 'accept-language': '' })
  assert.equal(await langOf({ cookie: none }), 'ja')
  assert.equal(await langOf({ cookie: none, 'accept-language': 'ko' }), 'ko')
})

test('tab=browserはチケット交換とパネルbootへ引き継がれ、既定では付かない', async t => {
  const { renderWorkspacePanelHtml } = await import('../src/workspace/panel-html.mjs')
  assert.match(renderWorkspacePanelHtml({ tab: 'browser' }), /"tab":"browser"/)
  assert.match(renderWorkspacePanelHtml({ tab: 'x' }), /"tab":""/)
  const { ownerBase, authHeaders } = await setupServer(t)
  const { openPath } = await (await fetch(ownerBase + '/api/workspace/panel-ticket', { method: 'POST', headers: authHeaders, body: '{}' })).json()
  const open = await fetch(ownerBase + openPath + '&tab=browser&rail=right', { redirect: 'manual' })
  const loc = new URL(open.headers.get('location'), ownerBase)
  assert.equal(loc.searchParams.get('tab'), 'browser'); assert.equal(loc.searchParams.get('rail'), 'right')
  const cookie = open.headers.get('set-cookie').split(';')[0]
  assert.match(await (await fetch(ownerBase + '/api/workspace/panel/?tab=browser', { headers: { cookie } })).text(), /"tab":"browser"/)
})

test('チャットのリンク入力: file:// と #L行、相対パス、ルート外への..を解釈する', async () => {
  const { parseWorkspacePathInput: parse } = await import('../src/workspace/path-input.mjs')
  assert.deepEqual(parse('file:///home/bell/.gemini/antigravity/brain/x/plan.md#L10-L20'), { path: '/home/bell/.gemini/antigravity/brain/x/plan.md', line: 10, endLine: 20 })
  assert.deepEqual(parse('file:///srv/a%20b/notes.md#L7'), { path: '/srv/a b/notes.md', line: 7, endLine: null })
  assert.deepEqual(parse('/srv/x/notes.md#L3C2-L4C9'), { path: '/srv/x/notes.md', line: 3, endLine: 4 })
  assert.equal(parse('/srv/x/a#b.md').path, '/srv/x/a#b.md') // a # that is not a line fragment stays in the name
  assert.equal(parse('docs/plan.md#L5', '/srv/bellteam/bots/bot-1').path, '/srv/bellteam/bots/bot-1/docs/plan.md')
  assert.equal(parse('./src/../src/foo.mjs', '/srv/r').path, '/srv/r/src/foo.mjs')
  for (const bad of ['../x', 'a/../../x', '..', 'docs/../../../etc/passwd']) assert.throws(() => parse(bad, '/srv/r'), { code: 'WORKSPACE_PATH_ESCAPES_ROOT' })
  assert.throws(() => parse('docs/x.md'), { code: 'WORKSPACE_PATH_INVALID' })
  assert.throws(() => parse('file://%E0%A4%A'), { code: 'WORKSPACE_PATH_INVALID' })
  assert.equal(parse('').path, null)
})

test('パネルチケット: 相対パスはBotのprojectRootで解決し、行を引き継ぎ、ルート外は400、/home/bell/.gemini風の絶対パスも開ける', async t => {
  const { ownerBase, authHeaders, botDir, root } = await setupServer(t)
  await mkdir(join(root, 'gem', '.gemini', 'brain'), { recursive: true })
  await writeFile(join(root, 'gem', '.gemini', 'brain', 'plan.md'), '# plan\nline2\n')
  const ticket = body => fetch(ownerBase + '/api/workspace/panel-ticket', { method: 'POST', headers: authHeaders, body: JSON.stringify(body) })
  const open = async body => {
    const { openPath } = await (await ticket(body)).json()
    const res = await fetch(ownerBase + openPath, { redirect: 'manual' })
    return { loc: new URL(res.headers.get('location'), ownerBase), cookie: res.headers.get('set-cookie').split(';')[0] }
  }
  const rel = await open({ botId: 'bot-cinderella', path: 'hello.mjs#L1-L2' })
  assert.equal(rel.loc.searchParams.get('path'), join(botDir, 'hello.mjs')); assert.equal(rel.loc.searchParams.get('line'), '1')
  assert.equal(rel.loc.searchParams.get('botId'), 'bot-cinderella')
  const noBot = await open({ path: 'hello.mjs' }) // no botId: the first Bot's root, and that Bot is pinned
  assert.equal(noBot.loc.searchParams.get('botId'), 'bot-cinderella')
  assert.equal((await ticket({ botId: 'bot-cinderella', path: '../outside.md' })).status, 400)
  const url = 'file://' + join(root, 'gem', '.gemini', 'brain', 'plan.md') + '#L2'
  const abs = await open({ botId: 'bot-cinderella', path: url })
  assert.equal(abs.loc.searchParams.get('line'), '2')
  const content = await (await fetch(ownerBase + '/api/workspace/content?botId=bot-cinderella&path=' + encodeURIComponent(abs.loc.searchParams.get('path')), { headers: { cookie: abs.cookie } })).json()
  assert.match(content.content, /# plan/)
  // the content/tree endpoints accept the same chat-style input
  const viaRel = await (await fetch(ownerBase + '/api/workspace/content?botId=bot-cinderella&path=' + encodeURIComponent('hello.mjs#L1'), { headers: { cookie: rel.cookie } })).json()
  assert.match(viaRel.content, /answer = 42/)
  assert.equal((await fetch(ownerBase + '/api/workspace/content?botId=bot-cinderella&path=' + encodeURIComponent('../x'), { headers: { cookie: rel.cookie } })).status, 400)
  const panel = await (await fetch(ownerBase + '/api/workspace/panel/?path=' + encodeURIComponent('/a/b.md') + '&line=9', { headers: { cookie: rel.cookie } })).text()
  assert.match(panel, /"initialLine":9/)
})

test('/botsの一覧ではbot-<id>フォルダをBot名で表示し、名前順に並べ、パスはそのまま。未登録は生の名前', async t => {
  const { labelBotFolders } = await import('../src/workspace/http-api.mjs')
  const bots = new Map([['bot-0a1', { id: 'bot-0a1', name: 'ミルク' }], ['bot-0b2', { id: 'bot-0b2', name: 'アニス' }]])
  const d = n => ({ name: n, path: '/srv/bellteam/bots/' + n, type: 'dir' })
  const tree = { path: '/srv/bellteam/bots', items: [d('bot-0a1'), d('bot-ffff'), d('bot-0b2'), { name: 'x.txt', path: '/srv/bellteam/bots/x.txt', type: 'file' }] }
  const out = labelBotFolders(tree, bots)
  assert.deepEqual(out.items.map(i => i.label ?? i.name), ['アニス', 'ミルク', 'bot-ffff', 'x.txt'])
  assert.equal(out.items[1].path, '/srv/bellteam/bots/bot-0a1')
  assert.equal(out.items[2].label, undefined)
  assert.equal(labelBotFolders({ path: '/srv/bellteam/bots/bot-0a1', items: [d('bot-0b2')] }, bots).label, 'ミルク')
  assert.equal(labelBotFolders({ path: '/srv/other', items: [d('bot-0a1')] }, bots).items[0].label, undefined) // only under /bots
  assert.equal(labelBotFolders({ path: '/srv/bellteam/bots/bot-0a1/docs', items: [] }, bots).label, undefined)
})

test('treeのHTTP応答でbotsフォルダにlabelが付く', async t => {
  const { ownerBase, authHeaders, root } = await setupServer(t)
  const res = await (await fetch(ownerBase + '/api/workspace/tree?botId=bot-cinderella&path=' + encodeURIComponent(join(root, 'bots')), { headers: authHeaders })).json()
  assert.equal(res.items.find(i => i.name === 'bot-cinderella').label, 'シンデレラ')
  const inner = await (await fetch(ownerBase + '/api/workspace/tree?botId=bot-cinderella&path=' + encodeURIComponent(join(root, 'bots', 'bot-cinderella')), { headers: authHeaders })).json()
  assert.equal(inner.label, 'シンデレラ')
})

test('エクスプローラは/srv/bellteam/botsより上を一覧しない（API）が、パス指定のファイルは開ける', async t => {
  const { ownerBase, authHeaders, root } = await setupServer(t)
  for (const p of ['/', '/srv', '/srv/bellteam', '/srv/bellteam/']) {
    const res = await fetch(ownerBase + '/api/workspace/tree?botId=bot-cinderella&path=' + encodeURIComponent(p), { headers: authHeaders })
    assert.equal(res.status, 403); assert.equal((await res.json()).error, 'WORKSPACE_PATH_ABOVE_ROOT')
  }
  const ok = await fetch(ownerBase + '/api/workspace/tree?botId=bot-cinderella&path=' + encodeURIComponent(join(root, 'bots')), { headers: authHeaders })
  assert.equal(ok.status, 200)
  const quick = (await ok.json()).quickRoots.map(r => r.path)
  assert.ok(!quick.includes('/') && quick.includes('/srv/bellteam/bots'))
  const file = await fetch(ownerBase + '/api/workspace/content?botId=bot-cinderella&path=' + encodeURIComponent(join(root, 'bots', 'bot-cinderella', 'hello.mjs')), { headers: authHeaders })
  assert.equal(file.status, 200)
  const { WORKSPACE_PANEL_JS } = await import('../src/workspace/panel-client.mjs')
  assert.match(WORKSPACE_PANEL_JS, /const ABOVE_BOT_LIST = \['\/', '\/srv', '\/srv\/bellteam'\]/)
})

test('初期画面はウェルカム: ヒーローと見出しだけ・3枚の1行カード・サブタイトルもヒントも無し、絵文字なしのSVGアイコン、ツリーは閉じて始まる', async () => {
  const { renderWorkspacePanelHtml, WORKSPACE_PANEL_CSS } = await import('../src/workspace/panel-html.mjs')
  const { WORKSPACE_PANEL_JS } = await import('../src/workspace/panel-client.mjs')
  const pane = /<div class="pane active" id="pane-empty">[\s\S]*?<\/div>\n        <\/div>/.exec(renderWorkspacePanelHtml().split('<body')[1])[0]
  assert.match(pane, /<h1>ワークスペース<\/h1>/)
  assert.doesNotMatch(pane, /Botと一緒に|class="sub"|class="hint"|チャット内の/)
  assert.deepEqual([...pane.matchAll(/data-welcome="(\w+)"/g)].map(m => m[1]), ['files', 'browser', 'diff'])
  const lines = [...pane.matchAll(/<strong>([^<]+)<\/strong><span>([^<]+)<\/span>/g)].map(m => m[1] + ' ' + m[2])
  assert.deepEqual(lines, ['ファイルを見る 資料やコードを開いて編集', '内蔵ブラウザ AIが操作できるよ', 'Diff 差分が見れるよ'])
  assert.equal(pane.match(/<svg /g).length, 4) // hero + 3 cards
  assert.doesNotMatch(pane, /[\u{1F300}-\u{1FAFF}]/u)
  assert.match(WORKSPACE_PANEL_CSS, /--hero-a: #6147D4; --hero-b: #7C63E6; --bd-violet-bg: #EEEAFF; --bd-violet: #6147D4; --bd-mint-bg: #E3F7F3; --bd-mint: #12695A; --bd-warm-bg: #FFF1E6; --bd-warm: #9A4210/)
  assert.match(WORKSPACE_PANEL_CSS, /@media \(min-width: 900px\) \{ \.welcome-cards \{ grid-template-columns: repeat\(3, 1fr\)/)
  assert.match(WORKSPACE_PANEL_JS, /setMode\('empty'\)\n    \$\('sidebar'\)\.classList\.add\('hidden'\)/)
})

test('mdファイルは既定でプレビュー、行ジャンプはコード表示', async () => {
  const { WORKSPACE_PANEL_JS: js } = await import('../src/workspace/panel-client.mjs')
  assert.match(js, /if \(!tab\.view\) tab\.view = isPreviewable\(tab\) \? 'preview' : 'code'/)
  assert.match(js, /if \(jumpLine\) tab\.view = 'code'/)
  const { isPreviewable } = new Function(/function isPdfTab[^\n]*\nfunction isPreviewable[^\n]*\n/.exec(js)[0] + '; return { isPreviewable }')()
  assert.ok(isPreviewable({ path: '/a/plan.md' }) && isPreviewable({ path: 'x.HTML' }) && !isPreviewable({ path: 'x.mjs' }))
})

test('CSV/TSVはRFC4180どおり解釈し、表は上限で切り、HTMLは無害化する', async () => {
  const { WORKSPACE_PANEL_JS: js } = await import('../src/workspace/panel-client.mjs')
  const src = /function parseDelimited[\s\S]*?\n\}\n/.exec(js)[0].replace(/\\\\/g, '\\')
  const parse = new Function(src + '; return parseDelimited')()
  assert.deepEqual(parse('a,b,c\n1,2,3\n', ','), [['a', 'b', 'c'], ['1', '2', '3']])
  assert.deepEqual(parse('a,"b,1","say ""hi"""\r\n"x\ny",,z', ','), [['a', 'b,1', 'say "hi"'], ['x\ny', '', 'z']])
  assert.deepEqual(parse('﻿h1\th2\nv1\tv2', '\t'), [['h1', 'h2'], ['v1', 'v2']])
  assert.deepEqual(parse('a,b\n\n', ','), [['a', 'b'], ['']]) // a blank line is a one-empty-field row; a final newline adds nothing
  assert.deepEqual(parse('', ','), [])
  assert.deepEqual(parse('a,"', ','), [['a', '']]) // an unterminated quote keeps what it has
  // table rendering (needs escapeHtml from the same source)
  const full = new Function('t',
    /function escapeHtml[\s\S]*?\n\}\n/.exec(js)[0].replace(/\\\\/g, '\\') + src + /const TABLE_MAX_ROWS[^\n]*\n/.exec(js)[0] + /function renderTable[\s\S]*?\n\}\n/.exec(js)[0].replace(/\\\\/g, '\\') + '; return renderTable')(tFn)
  const html = full('n,v\n<img src=x onerror=1>,2\n', ',')
  assert.match(html, /<th style="width:\d+ch">n<\/th><th style="width:\d+ch">v<\/th>/); assert.doesNotMatch(html, /<img/); assert.match(html, /&lt;img/)
  const big = full('h\n' + Array.from({ length: 2500 }, (_, i) => i).join('\n'), ',')
  assert.match(big, /先頭 2000 行のみ表示（全 2501 行）/); assert.equal(big.match(/<tr>/g).length, 2000)
})

test('SVGはimg+data URLで表示し（DOMへインライン展開しない）、PDFはrawで返しPDF以外は断る', async t => {
  const { WORKSPACE_PANEL_JS: js } = await import('../src/workspace/panel-client.mjs')
  assert.match(js, /img\.src = svgDataUrl\(tab\.content\)/)
  assert.doesNotMatch(js, /innerHTML = (?:tab\.content|svg)/)
  const { ownerBase, authHeaders, botDir } = await setupServer(t)
  await writeFile(join(botDir, 'pic.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
  const svg = await (await fetch(ownerBase + '/api/workspace/content?botId=bot-cinderella&path=' + encodeURIComponent('pic.svg'), { headers: authHeaders })).json()
  assert.equal(svg.isBinary, false); assert.match(svg.content, /<svg/) // editable text
  await writeFile(join(botDir, 'doc.pdf'), Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.from([0, 1, 2, 255]), Buffer.from('\n%%EOF')]))
  await writeFile(join(botDir, 'fake.pdf'), '<html><script>alert(1)</script></html>')
  const raw = path => fetch(ownerBase + '/api/workspace/raw?botId=bot-cinderella&path=' + encodeURIComponent(path), { headers: authHeaders })
  const ok = await raw('doc.pdf')
  assert.equal(ok.status, 200); assert.equal(ok.headers.get('content-type'), 'application/pdf'); assert.equal(ok.headers.get('x-content-type-options'), 'nosniff')
  assert.match(ok.headers.get('content-disposition'), /^inline/)
  assert.equal(Buffer.from(await ok.arrayBuffer()).subarray(0, 5).toString(), '%PDF-')
  assert.equal((await raw('fake.pdf')).status, 415) // wrong header: not served
  assert.equal((await raw('hello.mjs')).status, 415) // only .pdf
  assert.equal((await raw('pic.svg')).status, 415) // no raw SVG/HTML in the panel origin
  assert.equal((await raw('../x.pdf')).status, 400)
  assert.equal((await fetch(ownerBase + '/api/workspace/raw?botId=bot-cinderella&path=doc.pdf')).status, 401)
})

test('GET /diffは各ファイルの追加・削除行数を返す（untrackedは全行追加、バイナリはnull）', async t => {
  const { ownerBase, authHeaders, botDir } = await setupServer(t)
  const git = (...a) => execFile('git', ['-C', botDir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a])
  await git('init', '-q'); await writeFile(join(botDir, 'a.txt'), '1\n2\n3\n'); await writeFile(join(botDir, 'gone.txt'), 'x\ny\n')
  await git('add', '-A'); await git('commit', '-q', '-m', 'init')
  await writeFile(join(botDir, 'a.txt'), '1\nTWO\n3\n4\n') // +2 -1
  await rm(join(botDir, 'gone.txt')) // -2
  await writeFile(join(botDir, 'new.txt'), 'p\nq\nr\n') // untracked +3
  await writeFile(join(botDir, 'bin.dat'), Buffer.from([0, 1, 2, 3])) // untracked binary
  await writeFile(join(botDir, 'empty.txt'), '') // untracked empty
  const res = await (await fetch(ownerBase + '/api/workspace/diff?botId=bot-cinderella&path=' + encodeURIComponent(botDir), { headers: authHeaders })).json()
  const by = Object.fromEntries(res.files.map(f => [f.relPath, f]))
  assert.deepEqual([by['a.txt'].added, by['a.txt'].deleted], [2, 1])
  assert.deepEqual([by['gone.txt'].added, by['gone.txt'].deleted], [0, 2])
  assert.deepEqual([by['new.txt'].added, by['new.txt'].deleted], [3, 0])
  assert.deepEqual([by['bin.dat'].added, by['bin.dat'].deleted], [null, null])
  assert.deepEqual([by['empty.txt'].added, by['empty.txt'].deleted], [0, 0])
  const { countDiffLines } = await import('../src/workspace/fs-worker.mjs')
  assert.deepEqual(countDiffLines('Binary files a/x and b/x differ\n', []), { added: null, deleted: null })
})

test('下部の変更ファイルドック: Diffタブ・0件・非git・折りたたみの規則と更新の契機', async () => {
  const { renderWorkspacePanelHtml, WORKSPACE_PANEL_CSS } = await import('../src/workspace/panel-html.mjs')
  const { WORKSPACE_PANEL_JS: js } = await import('../src/workspace/panel-client.mjs')
  const body = renderWorkspacePanelHtml().split('<body')[1]
  assert.match(body, /<div class="change-dock" id="changeDock" style="display:none">/) // hidden until there is something to show
  assert.ok(body.indexOf('id="changeDock"') > body.indexOf('id="pane-browser"') && body.indexOf('id="changeDock"') < body.indexOf('</section>')) // last child of the canvas column
  assert.match(WORKSPACE_PANEL_CSS, /\.change-dock \{[^}]*max-height: 35%/)
  // renderDock runs against stubs: shown on the Welcome (Home with a remembered tab too), hidden under every sub-view
  const renderDock = js.match(/function renderDock\(\) \{[\s\S]*?\n\}\n/)[0]
  const shown = state => {
    const el = () => ({ style: {}, classList: { toggle() {} }, appendChild() {} })
    const els = {}
    new Function('state', '$', 't', 'curSpecial', 'curTab', renderDock.replace(/for \(const f of files\) \{[\s\S]*\n  \}\n/, '') + 'renderDock()')(
      { diffData: { isGitRepo: true, files: [{ added: 1, deleted: 0 }] }, ...state }, id => els[id] ??= el(), () => '',
      () => state.home ? '' : state.activeSpecial, () => state.home ? null : state.tab) // stubs of the two view readers
    return els.changeDock.style.display === 'flex'
  }
  assert.equal(shown({ activeSpecial: '', tab: null }), true)
  assert.equal(shown({ home: true, activeSpecial: '', tab: {} }), true)
  assert.equal(shown({ home: true, activeSpecial: 'browser', tab: null }), true)
  for (const view of [{ activeSpecial: '', tab: {} }, { activeSpecial: 'browser', tab: null }, { activeSpecial: 'diff', tab: null }]) assert.equal(shown(view), false)
  assert.match(js, /state\.diffData\?\.isGitRepo \? state\.diffData\.files : \[\]/)
  assert.match(js, /row\.onclick = \(\) => \{ state\.selectedDiffFile = f\.relPath; addSpecial\('diff'\) \}/)
  for (const trigger of ['void refreshChanges()\n  const tree', "toast(t('toast.saved'))\n    void refreshChanges()"]) assert.ok(js.includes(trigger), trigger)
  assert.match(js, /const data = await refreshChanges\(\)/) // Diff tab load and discard (which calls loadDiff) share the refresh
})

test('ホームボタン: ≡の直下、インラインSVG、Welcomeに戻るがタブは閉じない', async () => {
  const { renderWorkspacePanelHtml } = await import('../src/workspace/panel-html.mjs')
  const { WORKSPACE_PANEL_JS: js } = await import('../src/workspace/panel-client.mjs')
  const header = /<header[\s\S]*?<\/header>/.exec(renderWorkspacePanelHtml().split('<body')[1])[0]
  assert.ok(header.indexOf('id="toggleSidebarBtn"') < header.indexOf('id="homeBtn"') && header.indexOf('id="homeBtn"') < header.indexOf('id="openTabs"'))
  assert.match(/<button id="homeBtn"[\s\S]*?<\/button>/.exec(header)[0], /<svg /)
  assert.match(js, /\$\('homeBtn'\)\.onclick = \(\) => show\('HOME'\)/) // behaviour: workspace-browser-keys.test.mjs
  assert.doesNotMatch(/function showActive[\s\S]*?\n\}\n/.exec(js)[0], /state\.tabs = |state\.special = /) // Home never closes a tab
})

test('DOMミラー: 2枚のスクリプト無しsandbox iframe、判定理由はサーバー契約と一致、パネルCSPは画像/CSS/フォントだけ緩め、スクリプトは許さない', async t => {
  const { renderWorkspacePanelHtml } = await import('../src/workspace/panel-html.mjs')
  const { WORKSPACE_PANEL_JS: js } = await import('../src/workspace/panel-client.mjs')
  const { FALLBACK_REASONS } = await import('../src/browser/dom-mirror.mjs')
  const body = renderWorkspacePanelHtml().split('<body')[1]
  const frames = [...body.matchAll(/<iframe id="domFrame[AB]"[^>]*>/g)].map(m => m[0])
  assert.equal(frames.length, 2)
  for (const f of frames) { assert.match(f, /sandbox="allow-same-origin"/); assert.doesNotMatch(f, /allow-scripts|allow-forms|allow-popups|allow-top-navigation/) }
  // client list == server list, so a reason the client sends is always one the server accepts
  const client = JSON.parse(/const DOM_FALLBACK_REASONS = (\[[^\]]*\])/.exec(js)[1].replaceAll("'", '"'))
  assert.deepEqual(client, FALLBACK_REASONS)
  for (const type of ['renderMode', 'dom_snapshot', 'dom_scroll']) assert.ok(js.includes("msg.type === '" + type + "'"), type)
  for (const sent of ["type: 'setRenderMode'", "type: 'domFallback'", "type: 'domInput', action: 'click'", "action: 'input'", "action: 'key'", "action: 'scroll'"]) assert.ok(js.includes(sent), sent)
  assert.match(js, /Math\.max\(errors, broken\) >= 5/); assert.match(js, /setTimeout\(\(\) => \{[\s\S]*?\}, 2000\)/)
  assert.match(js, /docHeight > 800 && Math\.abs\(height - docHeight\) \/ docHeight > 0\.4/)
  assert.doesNotMatch(js, /\.srcdoc = .*\+/) // the snapshot is assigned as is, never concatenated into markup
  const { ownerBase, authHeaders } = await setupServer(t)
  const { openPath } = await (await fetch(ownerBase + '/api/workspace/panel-ticket', { method: 'POST', headers: authHeaders, body: '{}' })).json()
  const open = await fetch(ownerBase + openPath, { redirect: 'manual' })
  const page = await fetch(ownerBase + '/api/workspace/panel/', { headers: { cookie: open.headers.get('set-cookie').split(';')[0] } })
  const csp = page.headers.get('content-security-policy')
  assert.match(csp, /script-src 'self';/); assert.match(csp, /img-src 'self' data: blob: https: http:;/); assert.match(csp, /font-src 'self' data: https: http:;/)
  assert.doesNotMatch(csp, /script-src[^;]*(https?:|\*|unsafe)/)
})

test('WebRTC受信: メッセージ名・3秒監視・フォールバック理由・<video>の入力・JPEGへの退避の規則', async () => {
  const { renderWorkspacePanelHtml } = await import('../src/workspace/panel-html.mjs')
  const { WORKSPACE_PANEL_JS: js } = await import('../src/workspace/panel-client.mjs')
  const body = renderWorkspacePanelHtml().split('<body')[1]
  assert.match(body, /<video id="rtcVideo"[^>]*\bautoplay\b[^>]*\bplaysinline\b[^>]*\bmuted\b/)
  for (const sent of ["type: 'webrtc_offer'", "type: 'webrtc_ice'", "type: 'webrtc_fallback'", "type: 'webrtc_close'"]) assert.ok(js.includes(sent), sent)
  for (const got of ["msg.type === 'webrtc_answer'", "msg.type === 'webrtc_ice'", "msg.type === 'webrtc_close'"]) assert.ok(js.includes(got), got)
  const { default: machine } = await import('../src/workspace/rtc.machine.json', { with: { type: 'json' } })
  assert.deepEqual(Object.keys(machine.states.negotiating.after), ['3000'])
  for (const reason of ['ice_timeout', 'ice_failed']) assert.ok(JSON.stringify(machine).includes(`"reason":"${reason}"`), reason)
  assert.ok(js.includes("reason: 'unsupported'"))
  assert.match(js, /pc\.addTransceiver\('video', \{ direction: 'recvonly' \}\)/)
  assert.match(js, /new RTCPeerConnection\(\{ iceServers: rtc\.iceServers \}\)/)
  assert.match(js, /btn\.textContent = live \? t\('browser\.videoWebrtc'\) : rtc\.autoLabel \? t\('browser\.videoAuto'\) : t\('browser\.video'\)/)
  assert.match(js, /bindLive\(canvas\)\n  bindLive\(\$\('rtcVideo'\)\)/) // same input path for canvas and video
  // peerId rule from the server contract (8-64 of [A-Za-z0-9-]): a UUID and the fallback id both satisfy it
  const { isPeerId } = await import('../src/browser/webrtc.mjs')
  const src = /function newPeerId\(\) \{[\s\S]*?\n\}\n/.exec(js)[0]
  assert.ok(isPeerId(new Function('crypto', 'return (' + src.replace('function newPeerId', 'function') + ')')({ randomUUID: () => crypto.randomUUID() })()))
  assert.ok(isPeerId(new Function('globalThis', 'return (' + src.replace('function newPeerId', 'function') + ')')({})()))
})

test('映像ビューの指: 動けばwheel、動かなければクリック、マウスは今まで通り', async () => {
  const { WORKSPACE_PANEL_JS: js } = await import('../src/workspace/panel-client.mjs')
  const src = js.match(/const bindLive = el => \{[\s\S]*?\n  \}\n  bindLive\(canvas\)/)[0].replace(/\n  bindLive\(canvas\)$/, '')
  const sent = [], on = {}
  const el = { addEventListener: (type, fn) => { on[type] = fn }, focus() {}, getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 300 }) }
  new Function('canvas', 'sendBrowserWs', 'keysLive', 'createRunner', 'touchMachine', src + '\nreturn bindLive')({ width: 800, height: 600 }, msg => sent.push(msg), () => false, createRunner, touchMachine)(el)
  const fire = (type, x, y, pointerType = 'touch', pointerId = 1) => on[type]?.({ clientX: x, clientY: y, pointerType, pointerId })
  const take = () => sent.splice(0).map(m => m.type === 'wheel' ? ['wheel', m.deltaX, m.deltaY] : [m.action, m.x, m.y])

  fire('pointerdown', 100, 200); fire('pointermove', 100, 195)
  assert.deepEqual(take(), [])
  fire('pointermove', 100, 150); fire('pointermove', 100, 140)
  assert.deepEqual(take(), [['wheel', 0, 100], ['wheel', 0, 20]]) // finger up = page scrolls down, in viewport pixels
  fire('pointerup', 100, 140)
  assert.deepEqual(take(), [])
  fire('pointerdown', 10, 20); fire('pointerdown', 50, 50, 'touch', 2); fire('pointerup', 50, 50, 'touch', 2); fire('pointerup', 12, 21)
  assert.deepEqual(take(), [['mousePressed', 24, 42], ['mouseReleased', 24, 42]])
  fire('pointerdown', 10, 20); fire('pointercancel', 10, 20); fire('pointerup', 10, 20)
  assert.deepEqual(take(), [])
  fire('pointerdown', 10, 20, 'mouse'); fire('pointermove', 90, 90, 'mouse'); fire('pointerup', 90, 90, 'mouse')
  assert.deepEqual(take(), [['mousePressed', 20, 40], ['mouseReleased', 180, 180]])
})

test('アプリ枠の×: hostClose → close=1 の時だけ出て、閉じる先は204', async (t) => {
  const { ownerBase, authHeaders } = await setupServer(t)
  const issue = async () => (await fetch(ownerBase + '/api/workspace/panel-ticket', { method: 'POST', headers: authHeaders, body: '{}' })).json()
  assert.equal((await issue()).hostClose, true)
  for (const [extra, shown] of [['&close=1', true], ['', false]]) {
    const open = await fetch(ownerBase + (await issue()).openPath + extra, { redirect: 'manual' })
    const location = open.headers.get('location')
    assert.equal(new URL(location, ownerBase).searchParams.get('close'), shown ? '1' : null)
    const page = await (await fetch(ownerBase + location, { headers: { cookie: open.headers.get('set-cookie').split(';')[0] } })).text()
    assert.equal(page.includes('<a id="hostCloseBtn" href="/api/workspace/panel/close"'), shown)
  }
  assert.equal((await fetch(ownerBase + '/api/workspace/panel/close')).status, 204)
})

test('文字送信の行: 頼むまで隠し、指の端末の映像では「文字」ボタンを出す', async () => {
  const { WORKSPACE_PANEL_JS: js } = await import('../src/workspace/panel-client.mjs')
  const src = js.match(/function syncTextBar\(\) \{[\s\S]*?\n\}\n/)[0]
  const run = ({ session = 's1', textBar = false, mode = 'video', coarse = true } = {}) => {
    const els = {}, state = { browserSessionId: session }, textRow = createRunner(textRowMachine)
    if (textBar) textRow.send({ type: 'SHOW' })
    new Function('state', '$', 'dom', 'globalThis', 'syncKeys', 'textRow', src + 'syncTextBar()')(state, id => els[id] ??= { style: {} }, { mode }, { matchMedia: () => ({ matches: coarse }) }, () => {}, textRow)
    return [els.textBar.style.display === '', els.textBarBtn.style.display === '', els.textBarToggle.disabled, textRow.value === 'shown']
  }
  assert.deepEqual(run(), [false, true, false, false])
  assert.deepEqual(run({ textBar: true }), [true, false, false, true])
  assert.deepEqual(run({ coarse: false }), [false, false, false, false])
  assert.deepEqual(run({ mode: 'dom' }), [false, false, false, false])
  assert.deepEqual(run({ session: '', textBar: true }), [false, false, true, false])
})

test('指の端末の入力欄は16px（iOSのフォーカス拡大を防ぐ）、セッションが無くなれば映像を消す', async () => {
  const { WORKSPACE_PANEL_CSS } = await import('../src/workspace/panel-html.mjs')
  const { WORKSPACE_PANEL_JS: js } = await import('../src/workspace/panel-client.mjs')
  assert.match(WORKSPACE_PANEL_CSS, /@media \(pointer: coarse\) \{ input, select \{ font-size: 16px; \} \}/)
  const src = js.match(/function connectBrowserSession\([\s\S]*?\n\}\n/)[0]
  let cleared = 0
  const state = { browserWs: null }
  new Function('state', '$', 'clearBrowserWsTimers', 'setBrowserConn', 'syncTextBar', 'clearBrowserPicture', src + "connectBrowserSession('')")(
    state, () => ({}), () => {}, () => {}, () => {}, () => cleared++)
  assert.equal(cleared, 1)
})

test('URL欄の確定: セッション中は移動、無ければ開く、空なら何もしない', async () => {
  const { WORKSPACE_PANEL_JS: js } = await import('../src/workspace/panel-client.mjs')
  const src = js.match(/function commitAddress\(\) \{[\s\S]*?\n\}\n/)[0]
  const run = (value, browserSessionId) => {
    const did = []
    new Function('state', '$', 'sendBrowserWs', 'openBrowser', 'takeKeys', src + 'commitAddress()')(
      { browserSessionId }, () => ({ value, blur: () => did.push('blur') }), m => did.push(m.url), kind => did.push('open:' + kind), () => {})
    return did
  }
  assert.deepEqual(run(' https://a.example ', 's1'), ['blur', 'https://a.example'])
  assert.deepEqual(run('https://a.example', ''), ['blur', 'open:url'])
  assert.deepEqual(run('  ', ''), [])
  assert.match(js, /ev\.key !== 'Enter' \|\| ev\.isComposing \|\| ev\.keyCode === 229 \|\| ev\.repeat/)
  assert.match(js, /\['BROWSER_URL_INVALID', 'BROWSER_URL_SCHEME_FORBIDDEN', 'BROWSER_SSRF_BLOCKED'\]\.includes\(msg\.code\)/)
})

test('state の受信で、大きさが同じ映像キャンバスは消さない', async () => {
  const { WORKSPACE_PANEL_JS: js } = await import('../src/workspace/panel-client.mjs')
  const src = js.match(/if \(canvas\.width !== msg\.viewport\.width\).*\n.*canvas\.height = msg\.viewport\.height/)[0]
  const writes = []
  const canvas = { get width() { return 390 }, set width(v) { writes.push(v) }, get height() { return 600 }, set height(v) { writes.push(v) } }
  const apply = new Function('canvas', 'msg', src)
  apply(canvas, { viewport: { width: 390, height: 600 } })
  assert.deepEqual(writes, [])
  apply(canvas, { viewport: { width: 800, height: 700 } })
  assert.deepEqual(writes, [800, 700])
})

test('初期HTMLでツリーは閉じ（ちらつき防止）、ビューポートはペインに追従して送る', async () => {
  const { renderWorkspacePanelHtml, WORKSPACE_PANEL_CSS } = await import('../src/workspace/panel-html.mjs')
  const { WORKSPACE_PANEL_JS: js } = await import('../src/workspace/panel-client.mjs')
  const body = renderWorkspacePanelHtml().split('<body')[1]
  assert.match(body, /<aside class="sidebar hidden" id="sidebar">/)
  assert.match(WORKSPACE_PANEL_CSS, /\.sidebar\.hidden \{ display: none; \}/)
  assert.match(js, /sendBrowserWs\(\{ type: 'resize', width, height \}\)/)
  assert.match(js, /setTimeout\(\(\) => \{[\s\S]*?\}, 200\)/)
  assert.match(js, /new ResizeObserver\(\(\) => reportViewport\(\)\)\.observe\(document\.querySelector\('\.browser-stage'\)\)/)
  assert.match(js, /ws\.onopen = \(\) => \{[\s\S]*?reportViewport\(\{ force: true \}\)/)
  assert.match(js, /if \(curSpecial\(\) === 'browser'\) reportViewport\(\)/)
  assert.match(js, /\(atLoad && !boot\.initialPath && !state\.activeSpecial\)/)
  assert.match(WORKSPACE_PANEL_CSS, /\.browser-canvas \{[^}]*border: 0;/) // no border: the box is the video box, so coordinates map exactly
})

test('フォルダのリンク: 読めるフォルダはエクスプローラを開き、開けない理由は日本語で出す（黙ってホームへ戻さない）', async () => {
  const { WORKSPACE_PANEL_JS: js } = await import('../src/workspace/panel-client.mjs')
  assert.match(js, /if \(boot\.initialPath && !opened && treeOk\) \$\('sidebar'\)\.classList\.remove\('hidden'\)/)
  assert.match(js, /if \(boot\.initialPath && !opened\) toast\(openFailureMessage\(/) // a file that opened never toasts about its folder
  const src = /function openFailureMessage[\s\S]*?\n\}\n/.exec(js)[0]
  const msg = new Function('t', src + '; return openFailureMessage')(tFn)
  assert.equal(msg({ status: 403, data: { error: 'WORKSPACE_PERMISSION_DENIED' } }), 'このフォルダは権限がないため開けません')
  assert.equal(msg({ status: 403, data: { error: 'WORKSPACE_PATH_ABOVE_ROOT' } }), 'このフォルダはここからは開けません')
  assert.equal(msg({ status: 404, data: { error: 'WORKSPACE_NOT_FOUND' } }), 'パスが見つかりません')
  assert.equal(msg({ status: 413, data: { error: 'FILE_TOO_LARGE' } }), 'ファイルが大きすぎて開けません')
  assert.equal(msg({ status: 500, message: 'boom' }), '開けませんでした: boom')
  assert.equal(msg(null), '開けませんでした: 不明なエラー')
  assert.match(js, /treeErr\.data\?\.error === 'WORKSPACE_NOT_DIRECTORY' && fileErr && !isFolder \? fileErr : treeErr/) // a failed file reports its own error, not 'not a directory'
})

test('フォルダへのAPI応答: 読めないフォルダは403+コード、無い所は404、フォルダをcontentで開くと400 IS_DIRECTORY', async t => {
  const { ownerBase, authHeaders, botDir } = await setupServer(t)
  const get = path => fetch(ownerBase + '/api/workspace/' + path, { headers: authHeaders })
  const dir = await get('content?botId=bot-cinderella&path=' + encodeURIComponent(join(botDir, 'docs')))
  assert.equal(dir.status, 400); assert.equal((await dir.json()).error, 'WORKSPACE_IS_DIRECTORY')
  const none = await get('tree?botId=bot-cinderella&path=' + encodeURIComponent(join(botDir, 'nope')))
  assert.equal(none.status, 404); assert.equal((await none.json()).error, 'WORKSPACE_NOT_FOUND')
  const asFile = await get('tree?botId=bot-cinderella&path=' + encodeURIComponent(join(botDir, 'hello.mjs')))
  assert.equal(asFile.status, 400); assert.equal((await asFile.json()).error, 'WORKSPACE_NOT_DIRECTORY')
  const above = await get('tree?botId=bot-cinderella&path=/srv')
  assert.equal(above.status, 403); assert.equal((await above.json()).error, 'WORKSPACE_PATH_ABOVE_ROOT')
})

test('ブラウザのログイン方式UI: PATCH+revision、開く時に選択中の方式を使う（ownerを固定しない）、パネルcookieは設定APIだけ追加', async () => {
  const { renderWorkspacePanelHtml } = await import('../src/workspace/panel-html.mjs')
  const { WORKSPACE_PANEL_JS: js } = await import('../src/workspace/panel-client.mjs')
  const { isPanelCookieAllowedPath } = await import('../src/workspace/tickets.mjs')
  const { BROWSER_PROFILE_MODES } = await import('../src/browser/settings.mjs')
  const body = renderWorkspacePanelHtml().split('<body')[1]
  assert.equal(body.match(/class="profile-select"/g).length, 2) // the ... menu and the empty Browser view
  assert.match(/<div id="browserEmptyHint"[\s\S]*?class="profile-select"/.exec(body)[0], /./)
  assert.deepEqual([...body.matchAll(/data-open="(\w+)"/g)].map(m => m[1]).sort(), ['google', 'google', 'url', 'url'])
  // the three modes in the UI are exactly the server's
  const labels = new Function('t', 'return ' + /const PROFILE_LABELS = (\{[^}]*\})/.exec(js)[1])(tFn)
  assert.deepEqual(Object.keys(labels).sort(), [...BROWSER_PROFILE_MODES].sort())
  assert.deepEqual(Object.values(labels), ['共有（全Bot共通）', 'オーナー専用', 'Botごと'])
  assert.match(js, /api\('\/api\/settings\/browser', \{ method: 'PATCH', body: JSON\.stringify\(\{ expectedRevision: profile\.revision, profileMode: mode \}\) \}\)/)
  assert.match(js, /if \(err\.status !== 409\) throw err/)
  assert.match(js, /if \(profile\.mode\) \{ body\.profileMode = profile\.mode; if \(profile\.mode === 'per_bot'\) body\.botId = state\.botId \}/)
  assert.doesNotMatch(js, /profileMode: 'owner'/) // no hardcoded owner any more
  assert.match(js, /body\.url = 'https:\/\/accounts\.google\.com\/'/)
  // the panel cookie reaches the settings endpoint and nothing else new
  assert.ok(isPanelCookieAllowedPath('/api/settings/browser'))
  for (const p of ['/api/settings', '/api/settings/browser/x', '/api/settings/cloudflare', '/api/bots/b1/browser', '/api/updates', '/api/session']) assert.ok(!isPanelCookieAllowedPath(p), p)
})

test('GUARD: panel a11y — pinch-zoom allowed, 36x40 toolbar targets, labelled icon buttons, URL/code inputs without autocorrect', async () => {
  const { renderWorkspacePanelHtml } = await import('../src/workspace/panel-html.mjs')
  const html = renderWorkspacePanelHtml({})
  assert.doesNotMatch(html, /maximum-scale|user-scalable=no/)
  assert.match(WORKSPACE_PANEL_CSS, /\.topbar > button \{[^}]*min-width: 36px; height: 40px/)
  assert.doesNotMatch(WORKSPACE_PANEL_CSS, /font-size: (9|10|11)px; line-height: 1\.2/)
  const tag = (id) => html.match(new RegExp('<[a-z]+ id="' + id + '"[^>]*>'))?.[0] ?? ''
  for (const id of ['toggleSidebarBtn', 'addTabBtn', 'reloadPreviewBtn', 'navBackBtn', 'navForwardBtn', 'navReloadBtn', 'browserGoBtn', 'browserUrlInput', 'browserInsertText']) {
    assert.match(tag(id), /aria-label="[^"]+"/, id)
  }
  for (const id of ['browserUrlInput', 'browserInsertText']) {
    assert.match(tag(id), /autocapitalize="off"[^>]*autocorrect="off"[^>]*spellcheck="false"/, id)
  }
  assert.match(tag('browserUrlInput'), /type="url"/)
})

test('GUARD: live browser ws — heartbeat ping, same-session reconnect with visible status, stale ws never reconnects', async () => {
  const src = await readFile(new URL('../src/workspace/panel-client.mjs', import.meta.url), 'utf8')
  assert.match(src, /type: 'ping'/)
  assert.match(src, /WS_PING_MS = 20000/)
  assert.match(src, /if \(state\.browserWs !== ws\) return/)
  assert.match(src, /connectBrowserSession\(sessionId, next\)/)
  assert.doesNotMatch(src, /ws\.onclose = \(\) => \{ if \(state\.browserWs === ws\) rtcPeer/)
})
