import { createThroughlineRunner } from './throughline-runner.mjs'

export const NIGHTLY_RESTART_TURNS = 20

export async function throughlineActivity(project, { root, seatCommands = false, run = createThroughlineRunner({ root, seatCommands }) } = {}) {
  const { stdout } = await run([
    'observer-read', '--project', project, '--limit', String(NIGHTLY_RESTART_TURNS), '--json',
  ])
  const result = JSON.parse(stdout)
  if (result.schema !== 'throughline.observer_read.v1' || !Array.isArray(result.turns))
    throw new Error('THROUGHLINE_OBSERVER_READ_INVALID')
  const times = result.turns.map(turn => turn?.completed_at).filter(Number.isFinite)
  return { turns: result.turns.length, lastCompletedAt: times.length ? Math.max(...times) : null }
}

export const completedThroughlineTurns = async (project, options) => (await throughlineActivity(project, options)).turns

// 短期記憶は、直前の1セッションだけでなく直近の複数セッションから作る（オーナー裁定 2026-10-05、Approval Box K-8GPX8C）。
// `--sessions recent` は Throughline 0.15.0 から。それより前の版は終了コード2で止まり、席が起きない。
export async function latestThroughlineHandoffContext(project, { root, seatCommands = false, run = createThroughlineRunner({ root, seatCommands }) } = {}) {
  const { stdout } = await run([
    'handoff-context', '--project', project, '--json', '--disclosure', 'silent', '--sessions', 'recent',
  ])
  const result = JSON.parse(stdout)
  if (result.schema !== 'throughline.handoff_context.v1')
    throw new Error('THROUGHLINE_HANDOFF_CONTEXT_INVALID')
  if (result.status === 'empty' && result.sessionId === null && result.context === '') return ''
  if (result.status !== 'ready'
    || typeof result.sessionId !== 'string'
    || !result.sessionId
    || typeof result.context !== 'string'
    || !result.context.trim()) throw new Error('THROUGHLINE_HANDOFF_CONTEXT_INVALID')
  return result.context.trim()
}
