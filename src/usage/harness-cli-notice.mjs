// a451: the AI names and the one plain sentence a member shows. Kept apart so the parent assembly can import it without the rest.
import { HARNESS_TABLE } from '../members/harness-table.mjs'
import { message } from './messages.mjs'

// AIs the install button and the sign-in row serve. An id older modules refuse is not in CLI_IDS: the startup probe uses that list (opencode-seat.md).
export const INSTALL_IDS = Object.freeze(Object.keys(HARNESS_TABLE).filter(id => HARNESS_TABLE[id].runsCli))
export const CLI_IDS = Object.freeze(INSTALL_IDS.filter(id => !HARNESS_TABLE[id].olderUsageRefusesId))

// The one sentence a member (Bot DTO) shows; null while there is nothing to say.
export function cliNotice(id, state) {
  const name = HARNESS_TABLE[id]?.name
  if (state === 'not_installed') return message('cli.notice.notInstalled', { name })
  if (state === 'installing') return message('cli.notice.installing', { name })
  if (state === 'failed') return message('cli.notice.failed', { name })
  return null
}
