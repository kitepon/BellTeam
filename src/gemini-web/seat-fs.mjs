// SeatFs (README §5): the seat's local file and image tools. Every file read and command runs through the runtime `seat-process` runner
// (the seat user, uid 1000, the seat's own environment); the body process (uid 1001) never reads a project file or runs a seat command itself.
import { isAbsolute, resolve } from 'node:path'

export const BASH_TIMEOUT_SEC = 180
export const BASH_TIMEOUT_MAX_SEC = 1800
const obj = (properties, required = []) => ({ type: 'object', properties, required })
const str = description => ({ type: 'string', description })
export const SEAT_FS_SCHEMAS = {
  list_dir: { description: 'ディレクトリの一覧', inputSchema: obj({ path: str('省略時は席の作業ディレクトリ') }) },
  find_files: { description: 'ファイル名の glob で探す（ripgrep）', inputSchema: obj({ pattern: str('glob'), path: str('探す場所') }, ['pattern']) },
  grep: { description: '内容の検索（ripgrep、行番号付き）', inputSchema: obj({ pattern: str('正規表現'), path: str('探す場所') }, ['pattern']) },
  read_file: { description: '行番号付きでファイルを読む', inputSchema: obj({ path: str('ファイル'), start: { type: 'number' }, end: { type: 'number' } }, ['path']) },
  read_image: { description: '画像を読み、次の送信で実画像として貼る', inputSchema: obj({ path: str('画像ファイル') }, ['path']) },
  write_file: { description: 'ファイルを作る・上書きする（親ディレクトリも作る。fork 席では使えない。書き込み前に Ratchet が確認する）', inputSchema: obj({ path: str('ファイル'), content: str('ファイルの全内容') }, ['path', 'content']) },
  edit_file: { description: 'ファイルの old_text をちょうど 1 か所だけ new_text に置き換える（0 か所・2 か所以上はエラーで何も書かない。fork 席では使えない。書き込み前に Ratchet が確認する）', inputSchema: obj({ path: str('ファイル'), old_text: str('置き換える元の文字列（ファイル内で 1 か所だけ）'), new_text: str('置き換えた後の文字列') }, ['path', 'old_text', 'new_text']) },
  bash: { description: 'シェルコマンドを実行（fork 席では使えない。書き込み前に Ratchet が確認する）', inputSchema: obj({ command: str('実行するコマンド'), timeout_sec: { type: 'number', description: `制限時間（秒）。既定 ${BASH_TIMEOUT_SEC}、上限 ${BASH_TIMEOUT_MAX_SEC}` } }, ['command']) },
}
const READ_TOOLS = ['list_dir', 'find_files', 'grep', 'read_file', 'read_image']
// The tools that change the seat's world: not offered to a fork seat, and held back by runtimeMode 'supervised' (tool-hub).
export const SEAT_FS_MUTATING = ['bash', 'write_file', 'edit_file']
export const seatFsToolNames = mode => (mode === 'fork' ? READ_TOOLS : [...READ_TOOLS, ...SEAT_FS_MUTATING])

// run(command, args, { input? }) -> { stdout, stderr, code } : createSeatProcessRunner(project)-compatible with acceptNonzero (the caller wraps it, see assemble.mjs).
// Ratchet functions are injected (assemble.mjs binds bellteam-ratchet.mjs to the seat's session ledger): diagramIssue(file), bugLockIssue(file) (kind:"bug" pre-edit lock, per write target), commandIssue(command, cwd) -> deny text or null,
// noteCommand(command) after a bash ran (a `gh pr list` counts as the release sweep), noteRead(text) for every tool call (README reads feed diagram-first).
export function createSeatFs({ cwd, mode = 'normal', run, diagramIssue = () => null, bugLockIssue = () => null, commandIssue = () => null, noteCommand = () => {}, noteRead = () => {} }) {
  // every failing gate in one deny (one reason keeps its exact text; several go one per line), so a blocked write is fixed in one round
  const all = reasons => [...new Set(reasons.filter(Boolean))].join('\n') || null
  const writeIssue = file => { const why = diagramIssue(file); return all([why && `bellteam: [diagram-first] ${why}`, bugLockIssue(file)]) }
  const path = value => { if (typeof value !== 'string' || !value) throw new Error('SEATFS_PATH_REQUIRED'); return isAbsolute(value) ? value : resolve(cwd, value) }
  const must = async (command, args, input) => { const r = await run(command, args, input === undefined ? undefined : { input }); if (r.code !== 0) throw new Error((r.stderr || r.stdout || `exit ${r.code}`).trim()); return r.stdout }
  const tools = {
    async list_dir({ path: p = '.' }) { return (await must('ls', ['-1Ap', '--', path(p)])).trimEnd() },
    async find_files({ pattern, path: p = '.' }) { return (await run('rg', ['--files', '-g', String(pattern ?? '*'), '--', path(p)])).stdout },
    async grep({ pattern, path: p = '.' }) { return (await run('rg', ['-n', '--', String(pattern), path(p)])).stdout },
    async read_file({ path: p, start = 1, end }) {
      const lines = (await must('cat', ['--', path(p)])).split('\n')
      return lines.slice(start - 1, end ?? lines.length).map((line, i) => `${start + i}\t${line}`).join('\n')
    },
    async read_image({ path: p }) { return { image: (await must('base64', ['-w0', '--', path(p)])).trim(), path: path(p) } },
    // The Ratchet gates run before any byte is written; their text is the result, like a denied bash.
    async write_file({ path: p, content }) {
      if (typeof content !== 'string') throw new Error('SEATFS_CONTENT_REQUIRED')
      const file = path(p), denied = writeIssue(file); if (denied) return denied
      await must('bash', ['-c', 'mkdir -p -- "$(dirname -- "$1")" && cat > "$1"', '_', file], content)
      return `wrote ${file} (${content.length} chars)`
    },
    async edit_file({ path: p, old_text: oldText, new_text: newText }) {
      if (typeof oldText !== 'string' || !oldText || typeof newText !== 'string') throw new Error('SEATFS_EDIT_ARGS_REQUIRED')
      const file = path(p), denied = writeIssue(file); if (denied) return denied
      const parts = (await must('cat', ['--', file])).split(oldText)
      if (parts.length !== 2) return `edit_file: old_text matches ${parts.length - 1} places in ${file}; it must match exactly 1, so nothing was written`
      await must('bash', ['-c', 'cat > "$1"', '_', file], parts.join(newText))
      return `edited ${file}`
    },
    async bash({ command, timeout_sec: requested }) {
      if (mode === 'fork') throw new Error('SEATFS_FORK_READ_ONLY')
      // Write targets after > >> tee sed -i; a relative target is resolved against the seat's cwd (a relative path must not skip diagram-first).
      const targets = [...String(command).matchAll(/(?:>>?|tee(?:\s+-a)?|sed\s+-i\S*(?:\s+'[^']*')?)\s+([^\s;|&'"<>]+)/gu)].map(m => m[1]).filter(t => !t.startsWith('&') && t !== '/dev/null')
      const denied = all([...targets.map(target => writeIssue(path(target))), commandIssue(String(command), cwd)]); if (denied) return denied
      const sec = Number.isFinite(Number(requested)) && Number(requested) > 0 ? Math.min(Number(requested), BASH_TIMEOUT_MAX_SEC) : BASH_TIMEOUT_SEC
      const timer = AbortSignal.timeout(sec * 1000)
      let result
      try { result = await run('bash', ['-c', String(command)], { signal: timer }) } catch (error) {
        if (!timer.aborted) throw error // a stop of the turn aborts the runner too and must still end the turn
        noteCommand(String(command))
        return `timed out after ${sec}s (pass timeout_sec up to ${BASH_TIMEOUT_MAX_SEC} for long builds)`
      }
      const { code, stdout, stderr } = result
      noteCommand(String(command))
      const out = stdout + (stderr ? (stdout ? '\n' : '') + stderr : '')
      return code === 0 ? out : `${out}\n[exit ${code}]`
    },
  }
  return { names: seatFsToolNames(mode), describe: () => seatFsToolNames(mode).map(name => ({ name, ...SEAT_FS_SCHEMAS[name] })), call: async (tool, args = {}) => {
    if (!seatFsToolNames(mode).includes(tool)) throw new Error('SEATFS_TOOL_UNAVAILABLE')
    if (!['write_file', 'edit_file'].includes(tool)) noteRead(JSON.stringify(args)) // a written text is not a read (it could name a README)
    return tools[tool](args)
  } }
}
