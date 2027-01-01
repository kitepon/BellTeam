// Bot harness ids. ALL_ is what the wire and stored data may carry (structure only); MEMBER_ is this module's own profile list, which hides the
// developer-only harnesses (gemini-web README §6, docs/architecture/opencode-seat.md). A published members archive carries the public profile (false)
// while its Body may be developer, so the child never trusts its own list for them: createHarnessGate asks the parent, the only holder of the Body's profile.
import { developerAccessAllowed } from '../distribution-profile.mjs'
import { HARNESS_TABLE } from './harness-table.mjs'

export { HARNESS_TABLE }
export const ALL_MEMBER_HARNESSES = Object.freeze(Object.keys(HARNESS_TABLE))
export const MEMBER_HARNESSES = Object.freeze(ALL_MEMBER_HARNESSES.filter(id => developerAccessAllowed || !HARNESS_TABLE[id].developerOnly))

// app-harness-list.md: one row per harness this distribution serves and the members child accepts, in table order.
export const appHarnessRows = accepted => MEMBER_HARNESSES.filter(id => accepted.includes(id)).map(id => {
  const { name, planMode, fallbackTarget, background } = HARNESS_TABLE[id]
  return { id, name, uses: ['member', 'fallbackHome', ...(fallbackTarget ? ['fallbackTarget'] : []), ...(background ? ['background'] : [])], planMode }
})

const refused = () => Object.assign(new Error('MEMBERS_INPUT_INVALID'), { code: 'MEMBERS_INPUT_INVALID', outcome: 'not_accepted', status: 400 })

// ask: () => parent's { harnesses }. Only a harness outside own is ever asked about (an old parent does not know the effect); a failed ask is not remembered.
export function createHarnessGate({ own = MEMBER_HARNESSES, ask }) {
  let learned = null
  return async harness => {
    if (harness === undefined || own.includes(harness)) return
    learned ??= (await ask()).harnesses
    if (!learned.includes(harness)) throw refused()
  }
}
