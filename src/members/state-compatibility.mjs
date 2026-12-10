import { isDeepStrictEqual } from 'node:util'

// Existing on-disk formats; this declaration does not authorize migration.
export const MEMBERS_STATE_COMPATIBILITY = Object.freeze({
  botProfileSchema: 'bellteam.bot.v9',
  jobTitlesSchema: 'bellteam.job-titles.v1',
  scheduleSchema: 'bellteam.schedule.v1',
  ownerProfileSchema: 'bellteam.owner-profile.v1',
  deletionReceiptSchema: 'bellteam.bot-deletion.v1',
  userRulesEncoding: 'utf8',
  initializedMarker: '.initialized',
})

// The set of the previous members release (bot.v8, no job-titles master). Accepting it means "this members reads v8 files and
// migrates them to v9 at start" (job-titles.md), so the new Body can preflight the INSTALLED release during the transition.
// MEMBERS_STATE_COMPATIBILITY (what the child reports and the catalog row declares) stays the current set.
export const MEMBERS_PREVIOUS_STATE_COMPATIBILITY = Object.freeze({
  botProfileSchema: 'bellteam.bot.v8',
  scheduleSchema: 'bellteam.schedule.v1',
  ownerProfileSchema: 'bellteam.owner-profile.v1',
  deletionReceiptSchema: 'bellteam.bot-deletion.v1',
  userRulesEncoding: 'utf8',
  initializedMarker: '.initialized',
})

// Exactly the current set or exactly the previous set; a mixed or unknown set is refused.
export function assertMembersStateCompatibility(value) {
  if (!isDeepStrictEqual(value, MEMBERS_STATE_COMPATIBILITY) && !isDeepStrictEqual(value, MEMBERS_PREVIOUS_STATE_COMPATIBILITY))
    throw Object.assign(new Error('MEMBERS_STATE_INCOMPATIBLE'), { code: 'MEMBERS_STATE_INCOMPATIBLE' })
}
