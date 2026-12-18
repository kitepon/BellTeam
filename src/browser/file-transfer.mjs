// Strict Bot-workspace file confinement for browser_upload and browser_download (zero host/other-Bot traversal).
import { lstat, mkdir, open, realpath, stat } from 'node:fs/promises'
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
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

export async function resolveBotWorkspaceRoot(bots, botId, { allowRemoteSeat = false, create = false } = {}) {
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
  if (bot.terminalId && create) { // only write paths create the remote seat's workspace; reads never touch the filesystem layout
    await mkdir(bot.project, { recursive: true, mode: 0o700 })
  }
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

export async function allocateBotDownloadPath(bots, botId, { saveDir = 'work/downloads', fileName = 'download.bin' } = {}) {
  const rootReal = await resolveBotWorkspaceRoot(bots, botId, { allowRemoteSeat: true, create: true })
  const isRemoteSeat = Boolean(bots?.get?.(botId)?.terminalId)
  const dirText = typeof saveDir === 'string' && saveDir.trim() ? saveDir.trim() : 'work/downloads'
  const dirCandidate = isAbsolute(dirText) ? resolve(dirText) : resolve(rootReal, dirText)
  if (!insideRoot(rootReal, dirCandidate)) {
    throw browserError('BROWSER_FILE_PATH_FORBIDDEN', 403, 'Download saveDir must reside inside your Bot workspace')
  }
  // Reject an existing symlink component before mkdir creates directories through it.
  const relParts = relative(rootReal, dirCandidate).split(sep).filter(Boolean)
  let walk = rootReal
  for (const part of relParts) {
    walk = join(walk, part)
    const ls = await lstat(walk).catch(() => null)
    if (!ls) break // first missing component: mkdir creates the rest as real directories
    // A dangling symlink has no realpath, yet mkdir/open would follow it to its target: treat it as an escape.
    const existingReal = ls.isSymbolicLink() ? await realpath(walk).catch(() => null) : walk
    if (!existingReal || !insideRoot(rootReal, existingReal)) {
      throw browserError('BROWSER_FILE_PATH_FORBIDDEN', 403, 'Download saveDir symlink escapes your Bot workspace')
    }
  }
  await mkdir(dirCandidate, { recursive: true, mode: 0o700 })
  const dirReal = await realpath(dirCandidate)
  if (!insideRoot(rootReal, dirReal)) {
    throw browserError('BROWSER_FILE_PATH_FORBIDDEN', 403, 'Download saveDir symlink escapes your Bot workspace')
  }
  const safeName = sanitizeTransferFileName(fileName, 'download.bin')
  const ext = extname(safeName)
  const stem = ext ? safeName.slice(0, -ext.length) : safeName
  let destPath = join(dirReal, safeName)
  for (let n = 1; n < 1000; n++) {
    const exists = await lstat(destPath).then(() => true, () => false) // lstat: a dangling symlink counts as taken
    if (!exists) break
    destPath = join(dirReal, `${stem} (${n})${ext}`)
  }
  return {
    rootReal,
    destPath,
    relativePath: relative(rootReal, destPath).replaceAll('\\', '/'),
    fileName: basename(destPath),
    remoteSeat: isRemoteSeat,
  }
}

export async function readBotDownloadChunk(bots, botId, { relativePath, offset = 0, maxBytes = 2 * 1024 * 1024 } = {}) {
  if (typeof relativePath !== 'string' || !relativePath.trim()) {
    throw browserError('BROWSER_FILE_PATH_INVALID', 400, 'relativePath is required')
  }
  const rootReal = await resolveBotWorkspaceRoot(bots, botId, { allowRemoteSeat: true })
  const candidate = isAbsolute(relativePath.trim()) ? resolve(relativePath.trim()) : resolve(rootReal, relativePath.trim())
  if (!insideRoot(rootReal, candidate)) {
    throw browserError('BROWSER_FILE_PATH_FORBIDDEN', 403, 'Download read path must reside inside your Bot workspace')
  }
  let targetReal
  try {
    targetReal = await realpath(candidate)
  } catch {
    throw browserError('BROWSER_FILE_NOT_FOUND', 404, `Downloaded file not found: ${relativePath}`)
  }
  if (!insideRoot(rootReal, targetReal)) {
    throw browserError('BROWSER_FILE_PATH_FORBIDDEN', 403, 'Download read symlink escapes your Bot workspace')
  }
  const st = await stat(targetReal)
  if (!st.isFile()) {
    throw browserError('BROWSER_FILE_PATH_INVALID', 400, 'relativePath must point to a regular file')
  }
  const start = Math.max(0, Math.floor(Number(offset) || 0))
  const cap = Math.min(MAX_DOWNLOAD_CHUNK_BYTES, Math.max(1024, Math.floor(Number(maxBytes) || 2 * 1024 * 1024)))
  if (start >= st.size) {
    return { relativePath: relative(rootReal, targetReal).replaceAll('\\', '/'), offset: start, bytesRead: 0, totalBytes: st.size, eof: true, base64: '' }
  }
  const toRead = Math.min(cap, st.size - start)
  const fh = await open(targetReal, 'r')
  try {
    const buf = Buffer.allocUnsafe(toRead)
    const { bytesRead } = await fh.read(buf, 0, toRead, start)
    const slice = bytesRead === buf.length ? buf : buf.subarray(0, bytesRead)
    const nextOffset = start + bytesRead
    return {
      relativePath: relative(rootReal, targetReal).replaceAll('\\', '/'),
      offset: start,
      nextOffset,
      bytesRead,
      totalBytes: st.size,
      eof: nextOffset >= st.size,
      base64: slice.toString('base64'),
    }
  } finally {
    await fh.close()
  }
}
