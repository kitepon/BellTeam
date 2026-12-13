// SessionStore (README §4): per-seat chat URL and usage, one JSON file in the seat's project.
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

// projectOf(botId) -> the seat's project directory
export function createSessionStore(projectOf) {
  const fileOf = botId => join(projectOf(botId), '.gemini-web', 'session.json')
  return {
    async load(botId) { try { return JSON.parse(await readFile(fileOf(botId), 'utf8')) } catch (error) { if (error.code === 'ENOENT') return { chatUrl: null, chars: 0, turns: 0 }; throw error } },
    async save(botId, state) { const file = fileOf(botId); await mkdir(dirname(file), { recursive: true }); await writeFile(file + '.tmp', JSON.stringify(state)); await rename(file + '.tmp', file) },
  }
}
