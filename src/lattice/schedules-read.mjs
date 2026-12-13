// `schedules.read` effect (README L28, dead schedule 接続): every Bot's schedules as {id, name, enabled, nextRunAt}, never the command.
// Any failure throws, so the child treats the read as unknown, never as "gone".
export async function readSchedules(bots) {
  if (typeof bots?.listSchedules !== 'function') throw Object.assign(new Error('LATTICE_UNAVAILABLE'), { code: 'LATTICE_UNAVAILABLE', status: 503 })
  const text = value => value == null ? '' : String(value), out = []
  for (const bot of await bots.listForClient()) for (const item of await bots.listSchedules(bot.id)) out.push({ id: text(item.id), name: text(item.name), enabled: item.enabled !== false, nextRunAt: item.nextRunAt ?? null })
  return { schedules: out }
}
