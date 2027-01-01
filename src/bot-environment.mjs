import { execFile, spawn } from 'node:child_process'
import linkMachine from './seat-gitconfig-link.machine.json' with { type: 'json' }
import { access, chmod, lstat, mkdir, mkdtemp, open, readdir, readFile, readlink, realpath, rename, rm, rmdir, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { runtimeEnvironment, runtimeHome } from './runtime-home.mjs'
import { readGitIdentity } from './install-config.mjs'
import { createSeatProcessRunner } from './seat-process.mjs'
import { checkResumeEnvironment } from './resume-policy.mjs'

const root = process.env.BELLTEAM_ROOT ?? '/srv/bellteam'
// GitHubの認証とgit設定は全Botで共有する（オーナー裁定 2026-09-25）。HOMEは再設置で作り直すので永続領域を指す。
const github = join(root, 'shared/tools/github')
// Where the install config names an identity, every Bot commit uses it. Environment variables win over `git -c user.email=...`, which seats
// wrote from the userEmail line their CLI shows them (SEC-111). Without one, git reads the install's own shared gitconfig (GIT_CONFIG_SYSTEM).
export const BOT_GIT_IDENTITY = readGitIdentity()
export { readGitIdentity } // remote seats re-read it at each launch
const identityEnvironment = id => id ? { GIT_AUTHOR_NAME: id.name, GIT_AUTHOR_EMAIL: id.email, GIT_COMMITTER_NAME: id.name, GIT_COMMITTER_EMAIL: id.email } : {}

// A fresh install has neither the folder GIT_CONFIG_SYSTEM points into nor an identity. Only missing keys are written, so what the Owner,
// `gh auth setup-git` or `git config --global` put there stays. Runs as the seat user, which keeps the file writable for seats.
// Seats read the shared file as the system config, so a script with its own HOME cannot write it; in the seat HOME a link keeps
// `git config --global` writing the shared file (docs/architecture/modules/runtime/shared-gitconfig.md). No home given = no link.
export async function ensureSharedGitConfig(installRoot, { home = null, report = message => process.stderr.write(`${message}\n`) } = {}) {
  const directory = join(installRoot, 'shared/tools/github'), file = join(directory, 'gitconfig')
  const git = promisify(execFile)
  try {
    await mkdir(directory, { recursive: true })
    for (const path of [directory, file]) {
      const info = await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error })
      if (info?.isSymbolicLink()) throw Object.assign(new Error('symlink'), { code: 'ELOOP' })
    }
    const missing = []
    for (const [key, value] of [['name', 'BellTeam Bot'], ['email', 'bot@bellteam.invalid']]) {
      // exit 1 = the key is unset
      const current = await git('git', ['config', '--file', file, '--includes', '--get', `user.${key}`]).then(result => result.stdout.trim(), error => { if (error.code !== 1) throw error })
      if (!current) missing.push(`\t${key} = ${value}\n`)
    }
    if (!missing.length) return await linkSeatHome(file, home, report)
    // Git takes the last value, and an includeIf does not match here: defaults go first so anything already in the file wins (F30).
    const old = await readFile(file, 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error; return '' })
    const next = `${file}.${process.pid}.tmp`
    await writeFile(next, `[user]\n${missing.join('')}${old.replace(/^\uFEFF/u, '')}`)
    if (old) await chmod(next, (await lstat(file)).mode & 0o777)
    await rename(next, file)
  } catch (error) { report(`BellTeam git: 共有のgitconfigを用意できませんでした（${error.code ?? 'UNKNOWN'}）`) }
  await linkSeatHome(file, home, report)
}

async function linkSeatHome(file, home, report) {
  if (!home) return
  const absent = error => { if (error.code !== 'ENOENT') throw error; return null }
  try {
    const link = join(home, '.gitconfig'), info = await lstat(link).catch(absent)
    const state = !info ? 'absent' : info.isSymbolicLink() && await readlink(link) === file ? 'linked' : 'own'
    if (state === 'absent') await symlink(file, link)
    else if (!linkMachine.states[state].on?.SEAT_START) report(`BellTeam git: ${link} は共有のgitconfigへのリンクではありません（席ではこちらが優先されます）`)
    // Git writes --global here while a HOME has no .gitconfig, and every seat keeps this XDG_CONFIG_HOME.
    const xdg = join(home, '.config/git/config')
    if (await lstat(xdg).catch(absent)) report(`BellTeam git: ${xdg} があります（自分のHOMEを持つスクリプトの書き込みが全員に効きます）`)
  } catch (error) { report(`BellTeam git: 席のHOMEのgitconfigを確かめられませんでした（${error.code ?? 'UNKNOWN'}）`) }
}

// Claude Code の Auto-Memory (~/.claude/projects/<slug>/memory/) は既定ONで、席リセット後も旧規範時代のメモを再注入して4層規範を上書きする。
// グローバル設定やリモート端末の個人設定は書き換えず、Bot 起動プロセス単位の環境変数だけで抑止し、BellTeam 本体の memory/RAG と docs/ へ一本化する。
export const SEAT_HARNESS_MEMORY_ENV = Object.freeze({ CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' })
// Claude Code keeps git snapshots of Bash edits under /tmp until it exits; seats stay open, so they would fill the /tmp all seats share.
const SEAT_TMP_ENV = Object.freeze({ CLAUDE_CODE_BASH_EDIT_DIFF: '0' })

export function baseBotEnvironment(project, inherited = process.env) {
  // A body or parent seat still carrying the old variable must not hand it on.
  const { GIT_CONFIG_GLOBAL: _, ...runtime } = runtimeEnvironment(inherited)
  return {
    ...runtime,
    BELLTEAM_PROJECT: project,
    PATH: [join(project, '.local/bin'), join(project, 'node_modules/.bin'), inherited.PATH].filter(Boolean).join(':'),
    npm_config_prefix: join(project, '.local'),
    npm_config_cache: join(project, '.cache/npm'),
    PIP_CACHE_DIR: join(project, '.cache/pip'),
    // The container root is read-only, so SQLite cannot use /var/tmp and would spill sorts into the /tmp all seats share.
    SQLITE_TMPDIR: join(project, '.cache/sqlite'),
    GH_CONFIG_DIR: join(github, 'gh'),
    GIT_CONFIG_SYSTEM: join(github, 'gitconfig'),
    ...identityEnvironment(readGitIdentity(root)),
    // Claude Codeは自分を更新する時に `npm install -g` を流す。席のnpmの導入先は席の `.local` なので、
    // 席ごとに写しが出来て、席はコンテナの物ではなく写しを使い続ける（2026-10-06、18席に4つの版）。
    // 席では更新させず、全席がコンテナの物を使う。版は、ほかのCLIと同じく反映の時に変わる（オーナーの指摘 2026-10-06）。
    DISABLE_AUTOUPDATER: '1',
    ...SEAT_HARNESS_MEMORY_ENV,
    ...SEAT_TMP_ENV,
  }
}

// Claude Code の project slug 規則（aiterm-mcp claudeProjectSlug と同一：英数字以外を1文字ずつ '-' へ変換）。
export const claudeProjectSlug = projectPath => String(projectPath).replace(/[^a-zA-Z0-9]/gu, '-')

// コンテナ内の Bot 専有フォルダに対応する ~/.claude/projects/<slug>/memory/ だけを消す（同フォルダの <session>.jsonl 会話履歴や他フォルダの記憶は残す）。
export async function purgeSeatClaudeAutoMemory(project, { home = runtimeHome(), botsRoot = null } = {}) {
  if (typeof project !== 'string' || !isAbsolute(project) || typeof home !== 'string' || !isAbsolute(home)) return false
  if (botsRoot !== null && (dirname(project) !== botsRoot || !/^[a-z0-9][a-z0-9-]{0,63}$/u.test(basename(project)))) return false
  const realHome = await realpath(home).catch(() => home)
  if (project === home || project === realHome || project.startsWith(`${home}/`) || project.startsWith(`${realHome}/`)) return false
  let info = null
  try { info = await lstat(project) } catch (error) { if (error.code !== 'ENOENT') throw error }
  const slugs = new Set([claudeProjectSlug(project)])
  if (info) {
    if (!info.isDirectory()) return false
    const realProject = await realpath(project).catch(() => project)
    if (realProject === home || realProject === realHome || realProject.startsWith(`${home}/`) || realProject.startsWith(`${realHome}/`)) return false
    slugs.add(claudeProjectSlug(realProject))
  } else if (botsRoot) {
    const realBotsRoot = await realpath(botsRoot).catch(() => botsRoot)
    slugs.add(claudeProjectSlug(join(realBotsRoot, basename(project))))
  }
  const claudeRoots = [join(home, '.claude'), join(home, '.bellteam-accounts/claude/1st'), join(home, '.bellteam-accounts/claude/2nd')]
  let purged = false
  for (const claudeRoot of claudeRoots) {
    const rootStat = await lstat(claudeRoot).catch(error => { if (error.code === 'ENOENT') return null; throw error })
    if (!rootStat?.isDirectory()) continue
    const projectsDir = join(claudeRoot, 'projects')
    const projectsStat = await lstat(projectsDir).catch(error => { if (error.code === 'ENOENT') return null; throw error })
    if (!projectsStat?.isDirectory()) continue
    for (const slug of slugs) {
      const slugDir = join(projectsDir, slug)
      const slugStat = await lstat(slugDir).catch(error => { if (error.code === 'ENOENT') return null; throw error })
      if (!slugStat?.isDirectory()) continue
      const memoryDir = join(slugDir, 'memory')
      const memoryStat = await lstat(memoryDir).catch(error => { if (error.code === 'ENOENT') return null; throw error })
      if (!memoryStat) continue
      await rm(memoryDir, { recursive: true, force: true })
      purged = true
    }
  }
  return purged
}

export async function purgeBotsClaudeAutoMemory(projects, options = {}) {
  const purged = []
  for (const project of projects) {
    if (await purgeSeatClaudeAutoMemory(project, options)) purged.push(project)
  }
  return purged
}

// docs/architecture/modules/runtime/data-retention.md phase 1: only these two caches, only by age, never through a symlink.
export async function pruneHomeCaches(home, { now = Date.now(), maxAgeMs = 30 * 24 * 60 * 60 * 1000 } = {}) {
  let removed = 0
  const sweep = async dir => {
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) await sweep(path)
      else if (entry.isFile() && await lstat(path).then(info => now - info.mtimeMs > maxAgeMs && unlink(path).then(() => true), () => false).catch(() => false)) removed += 1
    }
  }
  for (const name of ['gh', 'claude-cli-nodejs']) {
    const root = join(home, '.cache', name)
    if ((await lstat(root).catch(() => null))?.isDirectory()) await sweep(root)
  }
  return removed
}

const insideUserPlace = async path => {
  const place = await realpath(join(runtimeHome(), '.local')).catch(() => null)
  const target = await realpath(path).catch(() => null)
  return Boolean(place && target && (target === place || target.startsWith(`${place}/`)))
}

// 席の `.local` に出来たClaude Codeの写しを片付ける（コンテナ起動ごとに一度、setup.shより前）。
// 消すのはCLIの写しと、それを指す入口だけ。席のほかの物には触らない。
// setup.shが自分で入れ直す席は、その席の版を使い続ける。一席の失敗で起動を止めない。
export async function removeSeatClaudeCopies(bots, { report = message => process.stderr.write(`${message}\n`) } = {}) {
  const removed = []
  for (const bot of bots.values()) {
    const prefix = join(bot.project, '.local')
    const copy = join(prefix, 'lib/node_modules/@anthropic-ai/claude-code')
    try {
      if (!await exists(copy)) continue
      // The user place (/home/bell/.local) holds the one shared copy the user installed (a451); a Bot's own copy never is it.
      if (await insideUserPlace(copy)) { report(`BellTeam environment ${bot.id}: 利用者の置き場の中なので、Claude Codeを片付けません`); continue }
      const entry = join(prefix, 'bin/claude')
      if (await exists(entry) && (await realpath(entry)).startsWith(`${await realpath(copy)}/`)) await rm(entry)
      await rm(copy, { recursive: true })
      await rmdir(join(prefix, 'lib/node_modules/@anthropic-ai')).catch(error => {
        if (error.code !== 'ENOTEMPTY' && error.code !== 'ENOENT') throw error
      })
      removed.push(bot.id)
      report(`BellTeam environment ${bot.id}: 席のClaude Codeの写しを片付けました`)
    } catch (error) {
      report(`BellTeam environment ${bot.id}: 席のClaude Codeの写しを片付けられませんでした（${error.message}）`)
    }
  }
  return removed
}

// 席の `.local` に自分で入れたThroughlineを片付ける（container-update-bundled.md "Bot-local copies"）。
// 古い写しは、素の名前で呼ぶ席の手で共有DBを古いschemaのまま読み書きする。
// 親のどれかがリンクなら触らない（リンク先は席の外かもしれない）。写しがリンクならリンクだけを外す。
export async function removeSeatThroughlineCopies(bots, { report = message => process.stderr.write(`${message}\n`) } = {}) {
  const removed = []
  const stat = path => lstat(path).catch(error => { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null; throw error })
  for (const bot of bots.values()) {
    const prefix = join(bot.project, '.local')
    const copy = join(prefix, 'lib/node_modules/throughline')
    const entry = join(prefix, 'bin/throughline')
    try {
      let linkedParent = false
      for (const dir of [prefix, join(prefix, 'lib'), join(prefix, 'lib/node_modules'), join(prefix, 'bin')]) if ((await stat(dir))?.isSymbolicLink()) linkedParent = true
      if (linkedParent) continue
      // Only a link into the copy (also a dangling one) is the copy's entry; a file the seat put there stays.
      const link = (await stat(entry))?.isSymbolicLink() ? resolve(dirname(entry), await readlink(entry)) : null
      const ownEntry = link?.startsWith(`${copy}/`)
      const found = await stat(copy)
      if (!found && !ownEntry) continue
      if (found && !found.isSymbolicLink() && await insideUserPlace(copy)) { report(`BellTeam environment ${bot.id}: 利用者の置き場の中なので、Throughlineを片付けません`); continue }
      if (ownEntry) await unlink(entry)
      if (found) await (found.isSymbolicLink() ? unlink(copy) : rm(copy, { recursive: true }))
      removed.push(bot.id)
      report(`BellTeam environment ${bot.id}: 席のThroughlineの写しを片付けました`)
    } catch (error) {
      report(`BellTeam environment ${bot.id}: 席のThroughlineの写しを片付けられませんでした（${error.message}）`)
    }
  }
  return removed
}

// env.shはBot自身が所有するシェル設定。値をツール引数やログへ出さない。
// run(command, args, { cwd, env, stdio }) resolves { code } when the process EXITS (not when its pipes close); the seat wrapper passes its own
// that also kills the process group on cancel.
const exitOf = (command, args, options) => new Promise((resolve, reject) => {
  const child = spawn(command, args, options)
  child.once('error', reject)
  child.once('exit', (code, signal) => resolve({ code: code ?? signal }))
})

export async function loadBotEnvironment(project, inherited = process.env, { run = exitOf } = {}) {
  const env = baseBotEnvironment(project, inherited)
  // SQLite ignores a missing SQLITE_TMPDIR. A failed mkdir only means /tmp as before, so it must not stop the launch.
  if (await exists(project)) await mkdir(env.SQLITE_TMPDIR, { recursive: true }).catch(() => {})
  const path = join(project, 'environment/env.sh')
  if (!await exists(path)) return env
  // Files, not pipes: an env.sh that leaves a background job (`( cd d && cmd & )` keeps a subshell holding stdout/stderr) kept execFile
  // waiting for the pipes to close, so the wake never reached agent_launch (Rapunzel 2026-12-02). Wait for the shell's exit only.
  const dir = await mkdtemp(join(tmpdir(), 'bellteam-env-'))
  const result = join(dir, 'env.json'), errors = join(dir, 'stderr')
  try {
    const log = await open(errors, 'w', 0o600)
    let code
    try {
      code = (await run('bash', ['--noprofile', '--norc', '-c',
        'set -ae\n. "$1" >&2\nexec "$2" -e \'require("node:fs").writeFileSync(process.argv[1], JSON.stringify(process.env))\' "$3"',
        'bellteam-environment', path, process.execPath, result,
      ], { cwd: project, env, stdio: ['ignore', 'ignore', log.fd] })).code
    } finally { await log.close() }
    if (code !== 0) throw new Error(`Command failed: bellteam-environment (${code})\n${(await readFile(errors, 'utf8')).slice(-4096)}`)
    // CLAUDE_CODE_DISABLE_AUTO_MEMORY=0 は逆に強制有効化として働くため、env.sh の後でも常に無効化値を維持する。
    return Object.assign(checkResumeEnvironment(runtimeEnvironment(JSON.parse(await readFile(result, 'utf8')), env.BELLTEAM_HOME), inherited), SEAT_HARNESS_MEMORY_ENV, SEAT_TMP_ENV)
  } finally { await rm(dir, { recursive: true, force: true }) }
}

// コンテナ起動ごとに一度、順番に復元する。aptなどの共有インストーラを並走させない。
// 一席の失敗で全員の会話を止めない。本人がログを読んで修正し、同じスクリプトを手動実行する。
// 背景化後は一つのsetup.shが固まると、そのBotと後続Botの席がhealthyのまま起動しない。一席ごとに期限を置き、既存のSIGTERM→SIGKILL回収で止めて失敗扱いにする。
export const SETUP_DEADLINE_MS = 600_000

export async function restoreBotEnvironments(bots, { report = message => process.stderr.write(`${message}\n`), seatCommands = false, deadlineMs = SETUP_DEADLINE_MS } = {}) {
  if (typeof seatCommands !== 'boolean') throw Object.assign(new Error('SEAT_COMMAND_MODE_INVALID'), { code: 'SEAT_COMMAND_MODE_INVALID' })
  const results = []
  for (const bot of bots.values()) {
    const directory = join(bot.project, 'environment')
    if (seatCommands) {
      let result
      try {
        const { stdout } = await createSeatProcessRunner(bot.project, { environment: 'base' })(process.execPath,
          [fileURLToPath(new URL('./run-seat-setup.mjs', import.meta.url)), bot.project], { signal: AbortSignal.timeout(deadlineMs) })
        result = JSON.parse(stdout)
        if (result.present === false) continue
        if (result.present !== true || !(result.code === null || Number.isInteger(result.code))) throw Error('SETUP_RESULT_INVALID')
      } catch (error) {
        result = { code: null, deadline: error?.name === 'TimeoutError' || error?.name === 'AbortError' }
      }
      results.push({ botId: bot.id, code: result.code })
      report(`BellTeam environment ${bot.id}: ${result.code === 0 ? 'restored' : `failed (${result.deadline ? `deadline ${deadlineMs / 1000}s` : result.code}); ${join(directory, 'setup.log')}`}`)
      continue
    }
    await mkdir(directory, { recursive: true })
    const script = join(directory, 'setup.sh')
    if (!await exists(script)) continue
    const log = await open(join(directory, 'setup.log'), 'w', 0o600)
    let code
    try {
      await log.write(`[${new Date().toISOString()}] ${script}\n`)
      code = await new Promise((resolve, reject) => {
        const child = spawn('bash', ['--noprofile', '--norc', '-e', script], {
          cwd: bot.project, env: baseBotEnvironment(bot.project),
          stdio: ['ignore', log.fd, log.fd],
        })
        child.once('error', reject)
        child.once('close', value => resolve(value))
      })
      await log.write(`\n終了コード: ${code}\n`)
    } catch (error) {
      code = null
      await log.write(`\n${error.message}\n`)
    } finally {
      await log.close()
    }
    results.push({ botId: bot.id, code })
    report(`BellTeam environment ${bot.id}: ${code === 0 ? 'restored' : `failed (${code}); ${join(directory, 'setup.log')}`}`)
  }
  return results
}

// restoreBotEnvironmentsを背景で一席ずつ順に走らせ、席ごとの完了を返す。bootstrapはこれを待たない。
// ready(project)は、そのBotのsetupが終わる（成功も失敗も）まで待つ。登録の無いBot（起動後の作成）はundefinedで待たない。
export function restoreBotEnvironmentsInBackground(bots, { restore = restoreBotEnvironments, ...options } = {}) {
  const entries = [...bots.values()]
  const gates = new Map(entries.map(bot => [bot.project, Promise.withResolvers()]))
  const finished = (async () => {
    // A Bot with no environment/setup.sh has nothing to wait for: open its gate before the serial walk, so it never waits behind
    // other Bots' setup.sh (Z30 lab 11/15: no-setup seats waited 44 s). An unreadable path keeps the gate for the walk.
    await Promise.all(entries.map(async bot => {
      try { await access(join(bot.project, 'environment', 'setup.sh')) }
      catch (error) { if (error.code === 'ENOENT') gates.get(bot.project).resolve() }
    }))
    for (const bot of entries) {
      try { await restore(new Map([[bot.id, bot]]), options) }
      catch (error) { process.stderr.write(`BellTeam environment ${bot.id}: failed (${error.message})\n`) }
      finally { gates.get(bot.project).resolve() }
    }
  })()
  return { ready: project => gates.get(project)?.promise, finished }
}

async function exists(path) {
  try { await access(path); return true }
  catch (error) { if (error.code === 'ENOENT') return false; throw error }
}
