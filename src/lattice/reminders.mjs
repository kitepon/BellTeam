import { readFile } from 'node:fs/promises'
import { writeAtomic } from '../json-file.mjs'
import { LATTICE_PROJECT_ID } from '../lattice-protocol.mjs'

// Owner 2026-12-05 (R4): a chart with no setting of its own follows `default` (ON until the Owner turns it off); `charts` holds the explicit per-chart values.
// The first file was a JSON array of the enabled chart IDs (absent = OFF): it reads as default ON with those charts explicitly ON.
export const REMINDERS_SCHEMA = 'bellteam.lattice-reminders-store.v2'

export function createLatticeReminders(path) {
  const invalid = () => new Error('LATTICE_REMINDERS_INVALID')
  async function read() {
    const value = await readFile(path, 'utf8').then(JSON.parse, error => {
      if (error.code === 'ENOENT') return { schema: REMINDERS_SCHEMA, default: true, charts: {} }
      throw error
    })
    if (Array.isArray(value)) {
      if (value.some(id => typeof id !== 'string' || !LATTICE_PROJECT_ID.test(id)) || new Set(value).size !== value.length) throw invalid()
      return { schema: REMINDERS_SCHEMA, default: true, charts: Object.fromEntries(value.map(id => [id, true])) }
    }
    const { schema, charts } = value ?? {}
    if (schema !== REMINDERS_SCHEMA || typeof value.default !== 'boolean' || !charts || typeof charts !== 'object' || Array.isArray(charts)
      || Object.entries(charts).some(([id, on]) => !LATTICE_PROJECT_ID.test(id) || typeof on !== 'boolean')) throw invalid()
    return value
  }
  const effective = (store, projectId) => store.charts[projectId] ?? store.default

  // Serialize read-modify-write so saves for different charts cannot overwrite each other.
  let queue = Promise.resolve()
  function save(change) {
    const saved = queue.then(async () => {
      const store = await read(), updated = change(store)
      if (JSON.stringify(updated) !== JSON.stringify(store)) await writeAtomic(path, updated)
      return updated
    })
    queue = saved.catch(() => {})
    return saved
  }

  return {
    read,
    effective,
    // The chart IDs of `projectIds` whose sweep is ON.
    async enabledOf(projectIds) { const store = await read(); return projectIds.filter(id => effective(store, id)) },
    set: (projectId, enabled) => save(store => ({ ...store, charts: { ...store.charts, [projectId]: enabled } })).then(store => effective(store, projectId)),
    setDefault: enabled => save(store => ({ ...store, default: enabled })).then(store => store.default),
  }
}
