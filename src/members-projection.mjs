import { isDeepStrictEqual } from 'node:util'
import { validateMembersProjection } from './members/protocol.mjs'

const invalid = () => Object.assign(new Error('MEMBERS_PROJECTION_INVALID'), { code: 'MEMBERS_PROJECTION_INVALID', status: 503 })
// Every read hands out the stored row itself, so it is frozen: a reader that changes one copies it first.
const freeze = value => {
  if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value) }
  return value
}

// The channel validates live lease/initialize authority before forwarding a record.
export function createMembersProjection({ onChange = () => {} } = {}) {
  let generation = null, targetGeneration = null, revision = null, available = false, pending = null
  let profiles = new Map()
  return {
    begin(nextGeneration) {
      if (typeof nextGeneration !== 'string' || !nextGeneration || nextGeneration === targetGeneration) throw invalid()
      targetGeneration = nextGeneration; available = false; pending = null
    },
    accept(record, context) {
      let changed = false
      try {
        validateMembersProjection(record, context)
        if (context.leaseId === null && context.continuation !== false) throw invalid()
        if (context.generation !== targetGeneration) throw invalid()
        if (record.type === 'snapshot-start') {
          // The child runs one snapshot at a time: a newer start supersedes one the child abandoned unfinished.
          if (pending && record.revision <= pending.revision || generation === targetGeneration && revision !== null && record.revision <= revision) throw invalid()
          pending = { revision: record.revision, profiles: new Map() }
          return
        }
        if (!pending || pending.revision !== record.revision) throw invalid()
        if (record.type === 'profile') {
          if (pending.profiles.has(record.bot.id) || ['avatar', 'avatarLarge', 'avatarSource', 'avatarLargeSource'].some(key => Object.hasOwn(record.bot, key))) throw invalid()
          pending.profiles.set(record.bot.id, freeze(structuredClone(record.bot)))
          return
        }
        changed = !available || generation !== targetGeneration || !isDeepStrictEqual(profiles, pending.profiles)
        profiles = pending.profiles; generation = targetGeneration; revision = pending.revision; pending = null; available = true
      } catch (error) {
        pending = null; available = false
        throw error
      }
      if (changed) onChange()
    },
    unavailable() { pending = null; available = false },
    invalidate() { available = false },
    // The revision a members child may leave unsent (profiles.md "Unchanged snapshot"), null when this view is not that generation's confirmed one.
    held(current) { return available && generation === current ? revision : null },
    snapshot() { return { generation, revision, available, stale: !available, profiles: [...profiles.values()] } },
    get(id) { return profiles.get(id) },
    has(id) { return profiles.has(id) },
    keys() { return profiles.keys() },
    values() { return [...profiles.values()].values() },
  }
}
