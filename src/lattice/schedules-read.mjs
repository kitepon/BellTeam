// `schedules.read` effect (README L28, dead schedule 接続): every Bot's schedules as {id, name, enabled, nextRunAt, kind, at, until, templateKind}, never the command or template params.
// `waits` (README L30, optional): the rows ProcessWaitHost.readSchedules() already projects (an array, or a function returning it); each live one is one more row marked source 'process_wait'.
// Any failure throws, so the child treats the read as unknown, never as "gone".
const LIVE = ['connecting', 'running', 'needs_decision', 'settling']
export async function readSchedules(bots, waits = null) {
  if (typeof bots?.listSchedules !== 'function') throw Object.assign(new Error('LATTICE_UNAVAILABLE'), { code: 'LATTICE_UNAVAILABLE', status: 503 })
  const text = value => value == null ? '' : String(value), out = []
  // One members read for every Bot; a Bot it leaves out is read alone, so a failed read still throws.
  const listed = new Map((await bots.listAllSchedules?.() ?? []).map(item => [item.id, item.schedules]))
  for (const bot of await bots.listForClient()) for (const item of listed.get(bot.id) ?? await bots.listSchedules(bot.id)) out.push({ id: text(item.id), name: text(item.name), enabled: item.enabled !== false, nextRunAt: item.nextRunAt ?? null,
    kind: item.kind ?? null, at: item.at ?? null, until: item.template?.until ?? item.until ?? null, templateKind: item.template?.kind ?? null })
  // enabled: true and a non-null nextRunAt keep an older child from judging a live wait dead; never the command or the output tail (spec R5).
  const rows = typeof waits === 'function' ? await waits() : waits
  // Rows that are not the port's projection would be dropped as "not live" and read as deleted waits: throw, so the child reads unknown.
  const bad = () => Object.assign(new Error('LATTICE_EFFECT_FAILED'), { code: 'LATTICE_EFFECT_FAILED', status: 503 })
  if (rows != null && !Array.isArray(rows)) throw bad()
  for (const wait of rows ?? []) {
    if (typeof wait?.waitState !== 'string') throw bad()
    if (LIVE.includes(wait.waitState)) out.push({ id: text(wait.id), name: text(wait.name), enabled: true, nextRunAt: text(wait.nextRunAt),
    source: 'process_wait', waitState: wait.waitState, ownerId: text(wait.ownerId), leaseCount: wait.leaseCount, startedAt: text(wait.startedAt),
    connect: { project: text(wait.connect?.project), plan: text(wait.connect?.plan), task: text(wait.connect?.task) }, ...(wait.cloneId != null && { cloneId: text(wait.cloneId) }) })
  }
  return { schedules: out }
}
