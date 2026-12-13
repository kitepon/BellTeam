// SessionStore (README §4): per-seat chat URL and usage, one JSON file in the seat's project, read and written as the seat user (runtime seat-process).
import { join } from 'node:path'

// projectOf(botId) -> the seat's project directory; runFor(botId) -> run(command, args, { input? }) -> { stdout, code } as the seat user.
export function createSessionStore(projectOf, runFor) {
  const fileOf = botId => join(projectOf(botId), '.gemini-web', 'session.json')
  return {
    async load(botId) {
      const r = await runFor(botId)('cat', ['--', fileOf(botId)])
      if (r.code !== 0) return { chatUrl: null, chars: 0, turns: 0 } // no file yet
      return JSON.parse(r.stdout)
    },
    async save(botId, state) {
      const file = fileOf(botId)
      const r = await runFor(botId)('sh', ['-c', 'mkdir -p -- "${1%/*}" && cat > "$1.tmp" && mv -- "$1.tmp" "$1"', 'sh', file], { input: JSON.stringify(state) })
      if (r.code !== 0) throw new Error('GEMINI_WEB_SESSION_SAVE_FAILED')
    },
  }
}
