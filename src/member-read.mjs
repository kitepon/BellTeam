// Batch and line-range input shared by read_member_work and read_shared_tool (docs/architecture/modules/members/work-reader.md).
import { createHash } from 'node:crypto'
import { MAX_IMAGE_BYTES } from './message-assets.mjs'

export const READ_MAX_BYTES = MAX_IMAGE_BYTES
export const PATHS_MAX = 20

export const refusal = prefix => (code, detail, status = 400) => Object.assign(new Error(detail ? `${prefix}_${code}: ${detail}` : `${prefix}_${code}`), { code: `${prefix}_${code}`, status })

// Whole-file facts plus the asked line slice (1-based, inclusive, end clamped).
export function describeText(data, { start_line, end_line } = {}, refuse) {
  const content = data.toString('utf8')
  const lines = content.match(/[^\n]*\n|[^\n]+$/gu) ?? []
  const out = { content, sha256: createHash('sha256').update(data).digest('hex'), totalLines: lines.length }
  if (start_line === undefined && end_line === undefined) return out
  const start = start_line ?? 1
  if (![start, end_line ?? start].every(n => Number.isInteger(n) && n >= 1) || start > lines.length || start > (end_line ?? lines.length)) throw refuse('ARGS_INVALID', `lines ${start}..${end_line ?? ''} of ${lines.length}`)
  const end = Math.min(end_line ?? lines.length, lines.length)
  return { ...out, content: lines.slice(start - 1, end).join(''), startLine: start, endLine: end }
}

// readOne(path, range, budget) returns a result with `size`. One path throws; `paths` reports per file within one total ceiling.
export async function readBatch(args, refuse, readOne) {
  const { path, paths, start_line, end_line } = args
  const ranged = start_line !== undefined || end_line !== undefined
  if ((path === undefined) === (paths === undefined) || (paths !== undefined && ranged)) throw refuse('ARGS_INVALID', 'give exactly one of path or paths; start_line/end_line go with path or inside a paths item')
  if (paths === undefined) return { single: await readOne(path, { start_line, end_line }, READ_MAX_BYTES) }
  if (!Array.isArray(paths) || !paths.length || paths.length > PATHS_MAX) throw refuse('ARGS_INVALID', 'paths 1..' + PATHS_MAX)
  const files = []
  let budget = READ_MAX_BYTES
  for (const item of paths) {
    const entry = typeof item === 'string' ? { path: item } : item ?? {}
    try {
      const result = await readOne(entry.path, entry, budget)
      budget -= result.size
      files.push(result)
    } catch (error) { files.push({ path: entry.path ?? null, error: { code: error.code ?? refuse('PATH_INVALID').code, message: error.message } }) }
  }
  return { files }
}
