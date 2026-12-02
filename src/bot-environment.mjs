import { spawn } from 'node:child_process'
import { access, mkdir, mkdtemp, open, readFile, realpath, rm, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runtimeEnvironment, runtimeHome } from './runtime-home.mjs'
import { createSeatProcessRunner } from './seat-process.mjs'
import { checkResumeEnvironment } from './resume-policy.mjs'

const root = process.env.BELLTEAM_ROOT ?? '/srv/bellteam'
// GitHubの認証とgit設定は全Botで共有する（オーナー裁定 2026-09-25）。HOMEは再設置で作り直すので永続領域を指す。
const github = join(root, 'shared/tools/github')
// The author and committer of every Bot commit are the Owner's noreply identity (same as shared/tools/github/gitconfig).
// Environment variables win over `git -c user.email=...`, which seats wrote from the userEmail line their CLI shows them (SEC-111: 15 public commits carried the Owner's own address).
// shortcut: duplicated from the gitconfig, not read from it; change both when the identity changes.
export const BOT_GIT_IDENTITY = Object.freeze({ name: 'quolu', email: '226230081+quolu@users.noreply.github.com' })

export function baseBotEnvironment(project, inherited = process.env) {
  return {
    ...runtimeEnvironment(inherited),
    BELLTEAM_PROJECT: project,
    PATH: [join(project, '.local/bin'), join(project, 'node_modules/.bin'), inherited.PATH].filter(Boolean).join(':'),
    npm_config_prefix: join(project, '.local'),
    npm_config_cache: join(project, '.cache/npm'),
    PIP_CACHE_DIR: join(project, '.cache/pip'),
    GH_CONFIG_DIR: join(github, 'gh'),
    GIT_CONFIG_GLOBAL: join(github, 'gitconfig'),
    GIT_AUTHOR_NAME: BOT_GIT_IDENTITY.name, GIT_AUTHOR_EMAIL: BOT_GIT_IDENTITY.email,
    GIT_COMMITTER_NAME: BOT_GIT_IDENTITY.name, GIT_COMMITTER_EMAIL: BOT_GIT_IDENTITY.email,
    // Claude Codeは自分を更新する時に `npm install -g` を流す。席のnpmの導入先は席の `.local` なので、
    // 席ごとに写しが出来て、席はコンテナの物ではなく写しを使い続ける（2026-10-06、18席に4つの版）。
    // 席では更新させず、全席がコンテナの物を使う。版は、ほかのCLIと同じく反映の時に変わる（オーナーの指摘 2026-10-06）。
    DISABLE_AUTOUPDATER: '1',
  }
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

// env.shはBot自身が所有するシェル設定。値をツール引数やログへ出さない。
// `. "$1" >&2` で親のstdoutをbashの退避FDへ残すと、env.shが背景子プロセスを起した時にFDが開いたままになりexecFileがEOF待ちで固まる。
// 一時ファイルへ書き出して子プロセスのexitで抜けることで、背景子プロセスがFDを継いでも起動を止めない。
async function runBotEnvironmentScript(project, path, env) {
  const dir = await mkdtemp(join(tmpdir(), 'bellteam-env-'))
  const out = join(dir, 'env.json')
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn('bash', ['--noprofile', '--norc', '-c',
        'set -ae\n. "$1" >&2\nexec "$2" -e \'require("node:fs").writeFileSync(process.argv[1], JSON.stringify(process.env), { mode: 0o600 })\' "$3"',
        'bellteam-environment', path, process.execPath, out,
      ], { cwd: project, env, stdio: ['ignore', 'ignore', 'pipe'] })
      let stderr = ''
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', chunk => { if (stderr.length < 65536) stderr += chunk })
      child.once('error', reject)
      child.once('exit', (code, signal) => {
        setImmediate(async () => {
          child.stderr.destroy()
          if (code !== 0) {
            const detail = stderr.trim()
            return reject(new Error(detail || `env.sh exited with ${signal ? `signal ${signal}` : `code ${code}`}`))
          }
          try { resolve(await readFile(out, 'utf8')) }
          catch (error) { reject(error) }
        })
      })
    })
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

export async function loadBotEnvironment(project, inherited = process.env, { run } = {}) {
  const env = baseBotEnvironment(project, inherited)
  const path = join(project, 'environment/env.sh')
  if (!await exists(path)) return env
  const stdout = run
    ? (await run('bash', ['--noprofile', '--norc', '-c',
      'set -ae\n. "$1" >&2\nexec "$2" -e \'process.stdout.write(JSON.stringify(process.env))\'',
      'bellteam-environment', path, process.execPath,
    ], { cwd: project, env })).stdout
    : await runBotEnvironmentScript(project, path, env)
  return checkResumeEnvironment(runtimeEnvironment(JSON.parse(stdout), env.BELLTEAM_HOME), inherited)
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
