// Strict Bot-workspace file confinement for browser_upload and browser_download (zero host/other-Bot traversal).
import { mkdir, realpath, stat } from 'node:fs/promises'
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { browserError } from './settings.mjs'

export const MAX_BROWSER_UPLOAD_BYTES = 64 * 1024 * 1024 // 64 MiB

const insideRoot = (rootReal, targetReal) =>
  targetReal === rootReal || targetReal.startsWith(rootReal.endsWith(sep) ? rootReal : rootReal + sep)

export async function resolveBotWorkspaceRoot(bots, botId) {
  if (typeof botId !== 'string' || !botId) {
    throw browserError('BROWSER_FILE_WORKSPACE_UNAVAILABLE', 400, 'Bot workspace is required for browser file transfer')
  }
  await bots?.refresh?.()
  const bot = bots?.get?.(botId)
  if (!bot?.project) {
    throw browserError('BROWSER_FILE_WORKSPACE_UNAVAILABLE', 404, `Workspace not found for ${botId}`)
  }
  if (bot.terminalId) {
    throw browserError('BROWSER_REMOTE_SEAT_FILE_UNSUPPORTED', 501, 'Remote terminal seats cannot stage files through the server sidecar')
  }
  try {
    return await realpath(bot.project)
  } catch {
    throw browserError('BROWSER_FILE_WORKSPACE_UNAVAILABLE', 404, `Workspace directory does not exist for ${botId}`)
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
  const rootReal = await resolveBotWorkspaceRoot(bots, botId)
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
    const existingReal = await realpath(walk).catch(() => null)
    if (existingReal && !insideRoot(rootReal, existingReal)) {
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
    const exists = await stat(destPath).then(() => true, () => false)
    if (!exists) break
    destPath = join(dirReal, `${stem} (${n})${ext}`)
  }
  return {
    rootReal,
    destPath,
    relativePath: relative(rootReal, destPath).replaceAll('\\', '/'),
    fileName: basename(destPath),
  }
}
