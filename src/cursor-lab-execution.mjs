import { lstat, mkdir } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { runtimeEnvironment } from './runtime-home.mjs'

const unavailable = () => Object.assign(new Error('CURSOR_LAB_EXECUTION_UNAVAILABLE'),
  { code: 'CURSOR_LAB_EXECUTION_UNAVAILABLE', status: 503, effect: 'not_started' })

export async function createCursorLabExecution({ privateDirectory, selection, bots, keyReader, environment }) {
  const { memberId, terminalId, projectRoot } = selection
  const matches = () => {
    const bot = bots.get(memberId)
    return bot?.harness === 'cursor' && bot.terminalId === terminalId && bot.projectRoot === projectRoot
  }
  if (!privateDirectory || typeof projectRoot !== 'string' || !isAbsolute(projectRoot)
    || !terminalId || !matches() || !keyReader?.owns?.(terminalId)
    || typeof keyReader.available !== 'function' || typeof keyReader.agentSocket !== 'function') throw unavailable()

  const runtimeDirectory = dirname(privateDirectory)
  const parent = await lstat(runtimeDirectory)
  if (!parent.isDirectory() || parent.uid !== process.getuid() || (parent.mode & 0o777) !== 0o700) throw unavailable()
  const home = join(runtimeDirectory, 'cursor-execution')
  await mkdir(home, { mode: 0o700, recursive: true })
  const directory = await lstat(home)
  if (!directory.isDirectory() || directory.uid !== process.getuid() || (directory.mode & 0o777) !== 0o700) throw unavailable()

  const socket = join(home, 'signer.sock')
  const owns = candidate => candidate === terminalId && matches()
  const checkAgent = async () => {
    try {
      const info = await lstat(socket)
      return info.isSocket() && info.uid === process.getuid() && (info.mode & 0o777) === 0o600
        && keyReader.agentSocket(terminalId) === socket
    } catch { return false }
  }
  return {
    nativeOptions: { seatProject: null, env: runtimeEnvironment({ ...environment, AITERM_STATE_BASE: join(home, 'aiterm-state') }, home) },
    requireMember(candidate) { if (candidate !== memberId || !matches()) throw unavailable() },
    requireRoute(candidate, terminal, session = memberId) {
      if (candidate !== memberId || terminal !== terminalId || session !== memberId || !matches()) throw unavailable()
    },
    keyReader: {
      owns,
      async available(candidate) {
        if (!owns(candidate) || !await checkAgent()) return { available: false }
        const result = await keyReader.available(candidate)
        return owns(candidate) && await checkAgent() ? result : { available: false }
      },
      agentSocket(candidate) {
        if (!owns(candidate)) throw unavailable()
        return socket
      },
    },
  }
}
