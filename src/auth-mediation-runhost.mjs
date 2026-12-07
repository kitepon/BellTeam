import { createServer } from 'node:net'
import { appendFile, chmod, mkdir, readFile, rename, rm } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { attachRun, liveRuns, planRun, startRun, stopAllRuns, stopRuns, sweepStaleRuns } from './auth-mediation/run.mjs'

// The run host (README F25): a small long-lived process in its own container that runs the run_survive items, so a Body swap does not end them.
// It never reads 1Password or policy.json: the module child authorizes, resolves the item and sends the run fields; the host plans and supervises the run.
export const RUN_HOST_PROTOCOL = 1
export const RUN_HOST_DIR = '/srv/bellteam/state/auth-mediation/run-host-control' // folder 0700 uid 1001, mounted only into the Body and the run host: the folder is the access check (node has no peer uid)
export const RUN_HOST_SOCKET = RUN_HOST_DIR + '/run-host.sock', RUN_HOST_SPOOL = RUN_HOST_DIR + '/ended.jsonl'
const TOOLS = '/srv/bellteam/shared/tools/', MAX_LINE = 1 << 20, LINE_MS = 10000
const ITEM = /^run [A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u, RUN_FIELD = /^run_[a-z0-9_A-Z]+$/u

export function createRunHost({ socketPath = RUN_HOST_SOCKET, spoolPath = RUN_HOST_SPOOL, tools = TOOLS, startRunImpl = startRun, runOptions = {} } = {}) {
  let server = null
  const spool = async (item, holder, summary) => { try { await appendFile(spoolPath, JSON.stringify({ item, holder, at: new Date().toISOString(), summary }) + '\n', { mode: 0o600 }) } catch {} }
  async function handle(request, state) {
    if (request?.op === 'hello') {
      state.hello = true; state.stopOnly = request.version !== RUN_HOST_PROTOCOL
      return state.stopOnly ? { outcome: 'error', error: `RUN_HOST_VERSION: host speaks ${RUN_HOST_PROTOCOL}, caller ${request.version}; swap the run host first` } : { outcome: 'ok', version: RUN_HOST_PROTOCOL }
    }
    if (!state.hello) return { outcome: 'error', error: 'RUN_HOST_HELLO_REQUIRED' }
    if (request.op === 'stop') { // always allowed, also across a version mismatch: a stop must never be refused
      if (!ITEM.test(request.item)) return { outcome: 'error', error: 'Bad request.' }
      const stopped = liveRuns().filter(r => r.item === request.item).length; stopRuns(request.item); return { outcome: 'ok', stopped }
    }
    if (state.stopOnly) return { outcome: 'error', error: 'RUN_HOST_VERSION' }
    if (request.op === 'list') return { outcome: 'ok', runs: liveRuns() }
    if (request.op === 'drain') {
      const tmp = spoolPath + '.' + process.pid
      try { await rename(spoolPath, tmp) } catch { return { outcome: 'ok', ended: [] } }
      const ended = (await readFile(tmp, 'utf8')).split('\n').filter(Boolean).map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
      await rm(tmp, { force: true }); return { outcome: 'ok', ended }
    }
    if (request.op === 'run') {
      const { item, fields, stream, holder } = request
      if (!ITEM.test(item) || typeof holder !== 'string' || typeof stream !== 'string' || !stream.startsWith('/') || !stream.endsWith('.sock') || !fields || typeof fields !== 'object'
        || !Object.entries(fields).every(([k, v]) => RUN_FIELD.test(k) && typeof v === 'string')) return { outcome: 'error', error: 'Bad request.' }
      try {
        const plan = planRun(fields)
        if (!plan.survive) throw Object.assign(new Error('This item is not a survive run.'), { code: 'RUN_REFUSED' })
        if (!plan.argv[0].startsWith(tools)) throw Object.assign(new Error('The run host runs only commands under the shared tools folder.'), { code: 'RUN_REFUSED' })
        if (await attachRun(item, holder, stream)) return { outcome: 'attached' }
        await startRunImpl(plan, { item, stream, holder, onEnd: summary => void spool(item, holder, summary), ...runOptions })
        return { outcome: 'started' }
      } catch (error) { return error?.code === 'RUN_REFUSED' ? { outcome: 'refused', error: error.message } : { outcome: 'error', error: 'The run failed.' } }
    }
    return { outcome: 'error', error: 'Bad request.' }
  }
  function serve(socket) {
    const state = { hello: false, stopOnly: false }; let buffer = ''
    const timer = setTimeout(() => socket.destroy(), LINE_MS); socket.setEncoding('utf8'); socket.on('error', () => socket.destroy())
    let chain = Promise.resolve()
    socket.on('data', chunk => {
      buffer += chunk
      if (buffer.length > MAX_LINE) return socket.destroy()
      let at; while ((at = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, at); buffer = buffer.slice(at + 1)
        chain = chain.then(async () => { let request; try { request = JSON.parse(line) } catch { request = null } socket.write(JSON.stringify(request && typeof request === 'object' ? await handle(request, state) : { outcome: 'error', error: 'Bad request.' }) + '\n') })
      }
    })
    socket.on('close', () => clearTimeout(timer))
  }
  return {
    async start() {
      await mkdir(dirname(socketPath), { recursive: true, mode: 0o700 }); await rm(socketPath, { force: true })
      await sweepStaleRuns() // a host killed hard leaves commands and secret files behind: they go first
      server = createServer(serve); await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve) }); await chmod(socketPath, 0o600)
    },
    async close() { server?.close(); await stopAllRuns() },
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const host = createRunHost()
  const leave = () => void host.close().finally(() => process.exit(0))
  process.on('SIGTERM', leave); process.on('SIGINT', leave)
  host.start().catch(() => { process.stderr.write('RUN_HOST_START_FAILED\n'); process.exit(1) })
}
