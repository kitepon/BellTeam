// SeatFs (README §5): the seat's local file and image tools. Runs inside the seat's project; Ratchet diagram-first guards writes.
import { spawn } from 'node:child_process'
import { readFile, readdir } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'

const READ_TOOLS = ['list_dir', 'find_files', 'grep', 'read_file', 'read_image']
const obj = (properties, required = []) => ({ type: 'object', properties, required })
const str = description => ({ type: 'string', description })
export const SEAT_FS_SCHEMAS = {
  list_dir: { description: 'ディレクトリの一覧', inputSchema: obj({ path: str('省略時は席の作業ディレクトリ') }) },
  find_files: { description: 'ファイル名の glob で探す（ripgrep）', inputSchema: obj({ pattern: str('glob'), path: str('探す場所') }, ['pattern']) },
  grep: { description: '内容の検索（ripgrep、行番号付き）', inputSchema: obj({ pattern: str('正規表現'), path: str('探す場所') }, ['pattern']) },
  read_file: { description: '行番号付きでファイルを読む', inputSchema: obj({ path: str('ファイル'), start: { type: 'number' }, end: { type: 'number' } }, ['path']) },
  read_image: { description: '画像を読み、次の送信で実画像として貼る', inputSchema: obj({ path: str('画像ファイル') }, ['path']) },
  bash: { description: 'シェルコマンドを実行（fork 席では使えない。書き込み前に Ratchet が確認する）', inputSchema: obj({ command: str('実行するコマンド') }, ['command']) },
}
export const seatFsToolNames = mode => (mode === 'fork' ? READ_TOOLS : [...READ_TOOLS, 'bash'])

const run = (command, args, { cwd, timeout = 60000 }) => new Promise(resolveRun => {
  const child = spawn(command, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  const timer = setTimeout(() => child.kill('SIGKILL'), timeout)
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { if (out.length < 1_000_000) out += chunk })
  child.on('error', error => { clearTimeout(timer); resolveRun({ code: -1, out: error.message }) })
  child.on('close', code => { clearTimeout(timer); resolveRun({ code, out }) })
})

// Ratchet functions are injected (assemble.mjs binds bellteam-ratchet.mjs to the seat's session ledger): diagramIssue(file), commandIssue(command, cwd) -> deny text or null,
// noteCommand(command) after a bash ran (a `gh pr list` counts as the release sweep), noteRead(text) for every tool call (README reads feed diagram-first). `exec` is injectable for tests.
export function createSeatFs({ cwd, mode = 'normal', diagramIssue = () => null, commandIssue = () => null, noteCommand = () => {}, noteRead = () => {}, exec = run }) {
  const path = value => { if (typeof value !== 'string' || !value) throw new Error('SEATFS_PATH_REQUIRED'); return isAbsolute(value) ? value : resolve(cwd, value) }
  const tools = {
    async list_dir({ path: p = '.' }) { return (await readdir(path(p), { withFileTypes: true })).map(e => e.name + (e.isDirectory() ? '/' : '')).join('\n') },
    async find_files({ pattern, path: p = '.' }) { return (await exec('rg', ['--files', '-g', String(pattern ?? '*'), '--', path(p)], { cwd })).out },
    async grep({ pattern, path: p = '.' }) { return (await exec('rg', ['-n', '--', String(pattern), path(p)], { cwd })).out },
    async read_file({ path: p, start = 1, end }) {
      const lines = (await readFile(path(p), 'utf8')).split('\n')
      return lines.slice(start - 1, end ?? lines.length).map((line, i) => `${start + i}\t${line}`).join('\n')
    },
    async read_image({ path: p }) { return { image: (await readFile(path(p))).toString('base64'), path: path(p) } },
    async bash({ command }) {
      if (mode === 'fork') throw new Error('SEATFS_FORK_READ_ONLY')
      const files = [...String(command).matchAll(/(?:>>?|tee(?:\s+-a)?|sed\s+-i\S*(?:\s+'[^']*')?)\s+(\/[^\s;|&'"]+)/gu)].map(m => m[1])
      for (const file of files) { const why = diagramIssue(file); if (why) return `bellteam: [diagram-first] ${why}` }
      const denied = commandIssue(String(command), cwd); if (denied) return denied
      const { code, out } = await exec('bash', ['-c', String(command)], { cwd })
      noteCommand(String(command))
      return code === 0 ? out : `${out}\n[exit ${code}]`
    },
  }
  return { names: seatFsToolNames(mode), describe: () => seatFsToolNames(mode).map(name => ({ name, ...SEAT_FS_SCHEMAS[name] })), call: async (tool, args = {}) => {
    if (!seatFsToolNames(mode).includes(tool)) throw new Error('SEATFS_TOOL_UNAVAILABLE')
    noteRead(JSON.stringify(args))
    return tools[tool](args)
  } }
}
