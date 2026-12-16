// `schedules.read` effect (README L28, dead schedule 接続): every Bot's schedules as {id, name, enabled, nextRunAt}, never the command.
// `waits` (README L30, optional): a function returning the members process-wait store's active waits; each live one is one more row marked source 'process_wait'.
// Any failure throws, so the child treats the read as unknown, never as "gone".
const LIVE = ['connecting', 'running', 'needs_decision', 'settling']
export async function readSchedules(bots, waits = null) {
  if (typeof bots?.listSchedules !== 'function') throw Object.assign(new Error('LATTICE_UNAVAILABLE'), { code: 'LATTICE_UNAVAILABLE', status: 503 })
  const text = value => value == null ? '' : String(value), out = []
  for (const bot of await bots.listForClient()) for (const item of await bots.listSchedules(bot.id)) out.push({ id: text(item.id), name: text(item.name), enabled: item.enabled !== false, nextRunAt: item.nextRunAt ?? null })
  // enabled: true and a non-null nextRunAt keep an older child from judging a live wait dead; never the command or the output tail (spec R5).
  if (typeof waits === 'function') for (const wait of await waits()) if (LIVE.includes(wait.status)) out.push({ id: text(wait.id), name: text(wait.name), enabled: true, nextRunAt: text(wait.checkAfter),
    source: 'process_wait', waitState: wait.status, ownerId: text(wait.ownerId), leaseCount: wait.leaseCount, startedAt: text(wait.startedAt),
    connect: { project: text(wait.connect?.project), plan: text(wait.connect?.plan), task: text(wait.connect?.task) } })
  return { schedules: out }
}
