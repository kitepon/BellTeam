// SessionStore (README §4): per-seat chat URL and usage, one JSON file in the seat's project, read and written as the seat user (runtime seat-process).
import { join } from 'node:path'

const write = async (run, file, state) => {
  const r = await run('sh', ['-c', 'mkdir -p -- "${1%/*}" && cat > "$1.tmp" && mv -- "$1.tmp" "$1"', 'sh', file], { input: JSON.stringify(state) })
  if (r.code !== 0) throw new Error('GEMINI_WEB_SESSION_SAVE_FAILED')
}

// One clone's record under its own folder (README "分身"). Only a missing file means "no record": any other read failure is an error.
export function createCloneStore(cwd, run) {
  const dir = join(cwd, '.gemini-web'), file = join(dir, 'session.json')
  return {
    async load() {
      const r = await run('sh', ['-c', '[ -e "$1" ] || exit 3; cat -- "$1"', 'sh', file])
      if (r.code === 3) return null
      if (r.code !== 0) throw Object.assign(new Error('GEMINI_WEB_CLONE_RECORD_UNREADABLE'), { code: 'GEMINI_WEB_CLONE_RECORD_UNREADABLE', status: 503, effect: 'not_started' })
      return JSON.parse(r.stdout)
    },
    save: state => write(run, file, state),
    async remove() { if ((await run('rm', ['-rf', '--', dir])).code !== 0) throw new Error('GEMINI_WEB_CLONE_DELETE_FAILED') }, // the whole folder: a leftover would count as a clone artifact
  }
}

// projectOf(botId) -> the seat's project directory; runFor(botId) -> run(command, args, { input? }) -> { stdout, code } as the seat user.
export function createSessionStore(projectOf, runFor) {
  const fileOf = botId => join(projectOf(botId), '.gemini-web', 'session.json')
  return {
    async load(botId) {
      const r = await runFor(botId)('cat', ['--', fileOf(botId)])
      if (r.code !== 0) return { chatUrl: null, chars: 0, turns: 0 } // no file yet
      return JSON.parse(r.stdout)
    },
    save: (botId, state) => write(runFor(botId), fileOf(botId), state),
  }
}
