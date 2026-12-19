// Strict Bot-workspace file confinement for browser_upload and browser_download (zero host/other-Bot traversal).
import { spawn } from 'node:child_process'
import { mkdir, realpath, stat } from 'node:fs/promises'
import { basename, isAbsolute, relative, resolve, sep } from 'node:path'
import { browserError } from './settings.mjs'

// Named protection: the sidecar stages uploads and holds downloads on its 1 GiB /tmp tmpfs (memory); one file must not fill it.
export const MAX_BROWSER_UPLOAD_BYTES = 64 * 1024 * 1024
// Transport limit: a remote terminal seat reaches seat-mcp through the remote-seat listener, whose request body cap is 4 MiB (src/seat-mcp.mjs readBytes default; only the Bearer bridge has 16 MiB).
// base64 inflates by 4/3, so the decoded file is at most 3 MiB minus the JSON around it. Larger files need a different transport (server-local filePath, or a raised remote-seat body cap), not a bigger number here.
export const MAX_INLINE_UPLOAD_BYTES = 3 * 1024 * 1024 - 4096
// Named protection: Body memory and one MCP result per browser_read_download call; the caller pages through the file with offset.
export const MAX_DOWNLOAD_CHUNK_BYTES = 4 * 1024 * 1024

const insideRoot = (rootReal, targetReal) =>
  targetReal === rootReal || targetReal.startsWith(rootReal.endsWith(sep) ? rootReal : rootReal + sep)

async function botProject(bots, botId, allowRemoteSeat) {
  if (typeof botId !== 'string' || !botId) {
    throw browserError('BROWSER_FILE_WORKSPACE_UNAVAILABLE', 400, 'Bot workspace is required for browser file transfer')
  }
  await bots?.refresh?.()
  const bot = bots?.get?.(botId)
  if (!bot?.project) {
    throw browserError('BROWSER_FILE_WORKSPACE_UNAVAILABLE', 404, `Workspace not found for ${botId}`)
  }
  if (bot.terminalId && !allowRemoteSeat) {
    throw browserError('BROWSER_REMOTE_SEAT_FILE_UNSUPPORTED', 501, 'Remote terminal seats cannot use server-local filePath; pass contentBase64 + fileName instead')
  }
  return bot
}

export async function resolveBotWorkspaceRoot(bots, botId, { allowRemoteSeat = false } = {}) {
  const bot = await botProject(bots, botId, allowRemoteSeat)
  try {
    return await realpath(bot.project)
  } catch {
    throw browserError('BROWSER_FILE_WORKSPACE_UNAVAILABLE', 404, `Workspace directory does not exist for ${botId}`)
  }
}

export function decodeInlineUploadPayload(contentBase64, rawFileName = 'upload.bin') {
  if (typeof contentBase64 !== 'string' || !contentBase64.trim()) {
    throw browserError('BROWSER_FILE_PATH_INVALID', 400, 'filePath or contentBase64 is required')
  }
  const clean = contentBase64.trim().replace(/^data:[^;]+;base64,/iu, '')
  if (!/^[A-Za-z0-9+/=\s]+$/u.test(clean)) {
    throw browserError('BROWSER_FILE_BASE64_INVALID', 400, 'contentBase64 is not valid base64')
  }
  const buffer = Buffer.from(clean, 'base64')
  if (buffer.length === 0) {
    throw browserError('BROWSER_FILE_PATH_INVALID', 400, 'Decoded contentBase64 is empty')
  }
  if (buffer.length > MAX_INLINE_UPLOAD_BYTES) {
    throw browserError('BROWSER_FILE_TOO_LARGE', 413, `Inline upload exceeds ${MAX_INLINE_UPLOAD_BYTES} bytes`)
  }
  return {
    buffer,
    fileName: sanitizeTransferFileName(rawFileName, 'upload.bin'),
    bytes: buffer.length,
  }
}

export async function resolveBotUploadFile(bots, botId, rawFilePath) {
  if (typeof rawFilePath !== 'string' || !rawFilePath.trim()) {
    throw browserError('BROWSER_FILE_PATH_INVALID', 400, 'filePath is required')
  }
  const rootReal = await resolveBotWorkspaceRoot(bots, botId)
  const candidate = isAbsolute(rawFilePath.trim()) ? resolve(rawFilePath.trim()) : resolve(rootReal, rawFilePath.trim())
  if (!insideRoot(rootReal, candidate)) {
    throw browserError('BROWSER_FILE_PATH_FORBIDDEN', 403, 'Upload file must reside inside your Bot workspace')
  }
  let targetReal
  try {
    targetReal = await realpath(candidate)
  } catch {
    throw browserError('BROWSER_FILE_NOT_FOUND', 404, `Upload file not found: ${rawFilePath}`)
  }
  if (!insideRoot(rootReal, targetReal)) {
    throw browserError('BROWSER_FILE_PATH_FORBIDDEN', 403, 'Upload file symlink escapes your Bot workspace')
  }
  const st = await stat(targetReal)
  if (!st.isFile()) {
    throw browserError('BROWSER_FILE_PATH_INVALID', 400, 'Upload path must point to a regular file')
  }
  if (st.size > MAX_BROWSER_UPLOAD_BYTES) {
    throw browserError('BROWSER_FILE_TOO_LARGE', 413, `Upload file exceeds ${MAX_BROWSER_UPLOAD_BYTES} bytes`)
  }
  return {
    rootReal,
    realPath: targetReal,
    fileName: sanitizeTransferFileName(basename(targetReal), 'upload.bin'),
    bytes: st.size,
  }
}

export function sanitizeTransferFileName(rawName, fallback = 'download.bin') {
  const base = basename(String(rawName ?? '').replaceAll('\\', '/'))
    .replace(/[\u0000-\u001f\u007f/\\]+/gu, '_')
    .replace(/^\.+/u, '')
    .trim()
    .slice(0, 180)
  return base || fallback
}

// The Body (uid 1001) never reads or writes a seat workspace itself: seat workspaces belong to the seat user (uid 1000, mode 755), so the write side of a download
// (create the folder, name the file, store the bytes, read it back) runs through the seat-process runner, like gemini-web/seat-fs.mjs. runFor(project) -> run(command, args, { input, acceptNonzero, maxBuffer }).
// shortcut: without a runner (tests, a dev Body that owns its workspaces) the same scripts run as the Body itself; production always injects the seat runner.
export const localRunFor = () => (command, args = [], { input, maxBuffer = 16 * 1024 * 1024 } = {}) => new Promise((resolveRun, rejectRun) => {
  const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'] })
  const out = []
  const err = []
  let size = 0
  child.stdout.on('data', c => { size += c.length; if (size > maxBuffer) child.kill('SIGTERM'); else out.push(c) })
  child.stderr.on('data', c => err.push(c))
  child.once('error', rejectRun)
  child.stdin.on('error', () => {})
  child.once('close', code => resolveRun({ stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(err).toString(), code }))
  child.stdin.end(input)
})

// A workspace script answers on stdout: the line "ERR <CODE>" when it refuses, else its payload. Any other failure is its stderr.
const SCRIPT_ERRORS = {
  WORKSPACE: ['BROWSER_FILE_WORKSPACE_UNAVAILABLE', 404, 'Workspace directory does not exist'],
  FORBIDDEN: ['BROWSER_FILE_PATH_FORBIDDEN', 403, 'Download path escapes your Bot workspace'],
  NOTFOUND: ['BROWSER_FILE_NOT_FOUND', 404, 'Downloaded file not found'],
  EXISTS: ['BROWSER_FILE_TRANSFER_FAILED', 409, 'Download destination already exists'],
  NOTFILE: ['BROWSER_FILE_PATH_INVALID', 400, 'relativePath must point to a regular file'],
}
async function runScript(run, script, args, input) {
  const res = await run('bash', ['-c', script, '_', ...args], { acceptNonzero: true, maxBuffer: 8 * 1024 * 1024, ...(input === undefined ? {} : { input }) })
  const refusal = /^ERR (\w+)$/mu.exec(res.stdout ?? '')
  if (refusal && SCRIPT_ERRORS[refusal[1]]) throw browserError(...SCRIPT_ERRORS[refusal[1]].slice(0, 2), SCRIPT_ERRORS[refusal[1]][2])
  if (res.code !== 0) throw browserError('BROWSER_FILE_TRANSFER_FAILED', 500, String(res.stderr || 'workspace script failed').trim().slice(0, 300))
  return res.stdout
}
// noclobber is O_EXCL: an existing file or any symlink at destPath is never written through, and only a file this call created is removed when the copy fails.
const WRITE_SCRIPT = 'set -eu; umask 077; (set -C; : > "$1") || { echo "ERR EXISTS"; exit 7; }; cat > "$1" || { rm -f -- "$1"; exit 1; }'
const INSIDE = 'inside() { case "$1/" in "$2"/*) return 0;; esac; return 1; }'

// Folder, symlink and name checks all happen as the seat user in one script: an existing symlink component (or a dangling one) that leaves the workspace is refused before mkdir follows it.
const ALLOCATE_SCRIPT = `set -eu; umask 077; ${INSIDE}
root=$(realpath -e -- "$1") || { echo "ERR WORKSPACE"; exit 3; }
dir=$2; case "$dir" in /*) ;; *) dir=$root/$dir;; esac
dir=$(realpath -sm -- "$dir")
inside "$dir" "$root" || { echo "ERR FORBIDDEN"; exit 4; }
walk=$root; rel=\${dir#"$root"}; old=$IFS; IFS=/
for part in $rel; do
  [ -n "$part" ] || continue
  walk=$walk/$part
  if [ -L "$walk" ]; then real=$(realpath -e -- "$walk" 2>/dev/null) || { echo "ERR FORBIDDEN"; exit 4; }; inside "$real" "$root" || { echo "ERR FORBIDDEN"; exit 4; }
  elif [ ! -e "$walk" ]; then break; fi
done
IFS=$old
mkdir -p -- "$dir"
dirreal=$(realpath -e -- "$dir"); inside "$dirreal" "$root" || { echo "ERR FORBIDDEN"; exit 4; }
name=$3; case "$name" in *.*) stem=\${name%.*}; ext=.\${name##*.};; *) stem=$name; ext=;; esac
dest=$dirreal/$name; n=1
while [ -e "$dest" ] || [ -L "$dest" ]; do [ "$n" -lt 1000 ] || break; dest="$dirreal/$stem ($n)$ext"; n=$((n+1)); done
printf '%s\n%s\n' "$root" "$dest"`

export async function allocateBotDownloadPath(bots, botId, { saveDir = 'work/downloads', fileName = 'download.bin' } = {}, runFor = localRunFor) {
  const bot = await botProject(bots, botId, true)
  const run = runFor(bot.project)
  const dirText = typeof saveDir === 'string' && saveDir.trim() ? saveDir.trim() : 'work/downloads'
  if (bot.terminalId) await run('mkdir', ['-p', '-m', '700', '--', bot.project]) // only write paths create a remote seat's workspace
  const [rootReal, destPath] = (await runScript(run, ALLOCATE_SCRIPT, [bot.project, dirText, sanitizeTransferFileName(fileName, 'download.bin')])).trimEnd().split('\n')
  return {
    rootReal,
    destPath,
    relativePath: relative(rootReal, destPath).replaceAll('\\', '/'),
    fileName: basename(destPath),
    remoteSeat: Boolean(bot.terminalId),
    write: async buffer => {
      await runScript(run, WRITE_SCRIPT, [destPath], buffer)
    },
  }
}

// Reads one chunk as the seat user. The page of the file comes back base64 on stdout (the runner decodes stdout as text); size and the resolved path come first.
const READ_SCRIPT = `set -eu; ${INSIDE}
root=$(realpath -e -- "$1") || { echo "ERR WORKSPACE"; exit 3; }
c=$2; case "$c" in /*) ;; *) c=$root/$c;; esac
c=$(realpath -sm -- "$c")
inside "$c" "$root" || { echo "ERR FORBIDDEN"; exit 4; }
real=$(realpath -e -- "$c" 2>/dev/null) || { echo "ERR NOTFOUND"; exit 5; }
inside "$real" "$root" || { echo "ERR FORBIDDEN"; exit 4; }
[ -f "$real" ] || { echo "ERR NOTFILE"; exit 6; }
printf '%s\n%s\n' "$real" "$(stat -c %s -- "$real")"
tail -c +$(($3 + 1)) -- "$real" | head -c "$4" | base64 -w0`

export async function readBotDownloadChunk(bots, botId, { relativePath, offset = 0, maxBytes = 2 * 1024 * 1024 } = {}, runFor = localRunFor) {
  if (typeof relativePath !== 'string' || !relativePath.trim()) {
    throw browserError('BROWSER_FILE_PATH_INVALID', 400, 'relativePath is required')
  }
  const bot = await botProject(bots, botId, true)
  const start = Math.max(0, Math.floor(Number(offset) || 0))
  const cap = Math.min(MAX_DOWNLOAD_CHUNK_BYTES, Math.max(1024, Math.floor(Number(maxBytes) || 2 * 1024 * 1024)))
  const [targetReal, size, base64 = ''] = (await runScript(runFor(bot.project), READ_SCRIPT, [bot.project, relativePath.trim(), String(start), String(cap)])).split('\n')
  const totalBytes = Number(size)
  const rootReal = await realpath(bot.project).catch(() => bot.project)
  const relative_ = relative(rootReal, targetReal).replaceAll('\\', '/')
  if (start >= totalBytes) return { relativePath: relative_, offset: start, bytesRead: 0, totalBytes, eof: true, base64: '' }
  const bytesRead = Buffer.from(base64, 'base64').length
  const nextOffset = start + bytesRead
  return { relativePath: relative_, offset: start, nextOffset, bytesRead, totalBytes, eof: nextOffset >= totalBytes, base64 }
}
