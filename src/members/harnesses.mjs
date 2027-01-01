// Bot harness ids. ALL_ is what the wire and stored data may carry (structure only); MEMBER_ is this module's own profile list, which hides the
// developer-only harnesses (gemini-web README §6, docs/architecture/opencode-seat.md). A published members archive carries the public profile (false)
// while its Body may be developer, so the child never trusts its own list for them: createHarnessGate asks the parent, the only holder of the Body's profile.
import { developerAccessAllowed } from '../distribution-profile.mjs'

const BASE = ['claude', 'codex', 'grok', 'cursor', 'antigravity', 'opencode']
const DEVELOPER = ['gemini-web']
export const ALL_MEMBER_HARNESSES = Object.freeze([...BASE, ...DEVELOPER])
export const MEMBER_HARNESSES = Object.freeze([...BASE, ...(developerAccessAllowed ? DEVELOPER : [])])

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
