// a451: the AI names and the one plain sentence a member shows. Kept apart so the parent assembly can import it without the rest.
export const CLI_IDS = Object.freeze(['claude', 'codex', 'grok', 'cursor', 'antigravity'])
const NAMES = { claude: 'Claude', codex: 'Codex', grok: 'Grok', cursor: 'Cursor', antigravity: 'Antigravity' }

import { message } from './messages.mjs'

// The one sentence a member (Bot DTO) shows; null while there is nothing to say.
export function cliNotice(id, state) {
  const name = NAMES[id]
  if (state === 'not_installed') return message('cli.notice.notInstalled', { name })
  if (state === 'installing') return message('cli.notice.installing', { name })
  if (state === 'failed') return message('cli.notice.failed', { name })
  return null
}
