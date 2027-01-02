import { spawn } from 'node:child_process'

const failure = (code, fields = {}) => Object.assign(new Error(code), { code, ...fields })
const aborted = () => failure('ABORT_ERR', { name: 'AbortError' })
const MAX_LINE = 1_048_576

// On-demand worker pool (current-work.md "Summary workers"): at most `max` live processes in total, none while idle.
// A worker returns to the pool after a run and is closed after `idleMs` unused; a run for another key evicts the oldest idle one.
export function createWorkerPool({ max = 2, idleMs = 180_000 } = {}) {
  const idle = [], waiting = []
  let live = 0, epoch = 0
  const free = worker => { Promise.resolve().then(() => worker.close()).catch(() => {}).finally(() => { live--; grant() }) }
  function grant() {
    for (let index = 0; index < waiting.length;) {
      const entry = waiting[index], position = idle.findIndex(item => item.key === entry.key)
      if (position >= 0) {
        const [item] = idle.splice(position, 1); clearTimeout(item.timer)
        waiting.splice(index, 1); entry.resolve({ worker: item.worker }); continue
      }
      if (live < max) { live++; waiting.splice(index, 1); entry.resolve({ worker: null }); continue }
      if (idle.length) { const item = idle.shift(); clearTimeout(item.timer); free(item.worker) }
      break
    }
  }
  return {
    get live() { return live },
    async acquire(key, signal) {
      if (signal?.aborted) throw aborted()
      const taken = epoch
      const grantResult = await new Promise((resolve, reject) => {
        const entry = { key, resolve: value => { signal?.removeEventListener('abort', onAbort); resolve(value) },
          reject: error => { signal?.removeEventListener('abort', onAbort); reject(error) } }
        const onAbort = () => { const index = waiting.indexOf(entry); if (index >= 0) { waiting.splice(index, 1); reject(aborted()) } }
        signal?.addEventListener('abort', onAbort, { once: true })
        waiting.push(entry); grant()
      })
      let released = false
      return { worker: grantResult.worker, release(worker = null, { keep = true } = {}) {
        if (released) return
        released = true
        if (!worker) { live--; grant(); return }
        if (!keep || taken !== epoch) return free(worker)
        const item = { key, worker, timer: setTimeout(() => { idle.splice(idle.indexOf(item), 1); free(worker) }, idleMs) }
        item.timer.unref?.(); idle.push(item); grant()
      } }
    },
    // A configuration change or a close: idle workers go now, a running one is closed when its run ends.
    recycle() { epoch++; for (const item of idle.splice(0)) { clearTimeout(item.timer); free(item.worker) } },
    async close() {
      this.recycle()
      for (const entry of waiting.splice(0)) entry.reject(aborted())
      while (live > 0) await new Promise(resolve => setTimeout(resolve, 5))
    },
  }
}

// One persistent Claude CLI (--input-format stream-json): each ask writes one user line and reads to that turn's result event.
export function createClaudeWorker({ spec, spawnProcess = spawn, turnLimit = 30 }) {
  const child = spawnProcess(spec.command, spec.args, { env: spec.env, stdio: ['pipe', 'pipe', 'pipe'] })
  let exited = false, broken = false, turns = 0, pending = null, buffer = ''
  const closed = new Promise(resolve => {
    child.once('error', () => {})
    child.once('close', () => { exited = true; pending?.reject(failure('BACKGROUND_SUMMARY_WORKER_EXIT')); pending = null; resolve() })
  })
  child.stderr.resume()
  child.stdin.on('error', () => {})
  child.stdout.setEncoding('utf8')
  const stop = () => { broken = true; if (!exited) child.kill('SIGTERM') }
  child.stdout.on('data', chunk => {
    buffer += chunk
    for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1)
      let value
      try { value = JSON.parse(line) } catch { continue }
      if (value?.type !== 'result' || !pending) continue
      const settle = pending; pending = null
      if (value.subtype === 'success' && value.is_error === false && typeof value.result === 'string') settle.resolve(value.result)
      else { broken = true; settle.reject(Object.assign(failure('BACKGROUND_SUMMARY_RESULT_INVALID'), value.is_error === true ? { reply: String(value.result ?? '') } : {})) }
    }
    if (buffer.length > MAX_LINE) { buffer = ''; pending?.reject(failure('BACKGROUND_SUMMARY_RESULT_INVALID')); pending = null; stop() }
  })
  return {
    // A worker that failed, timed out or reached its turn limit is not reused (the next run starts a fresh one).
    get usable() { return !exited && !broken && turns < turnLimit && !pending },
    ask(prompt, signal) {
      if (exited) return Promise.reject(failure('BACKGROUND_SUMMARY_WORKER_EXIT'))
      if (signal?.aborted) return Promise.reject(aborted())
      turns++
      return new Promise((resolve, reject) => {
        const onAbort = () => { pending = null; stop(); reject(aborted()) }
        signal?.addEventListener('abort', onAbort, { once: true })
        pending = { resolve: value => { signal?.removeEventListener('abort', onAbort); resolve(value) },
          reject: error => { signal?.removeEventListener('abort', onAbort); reject(error) } }
        child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: prompt } }) + '\n')
      })
    },
    close() { stop(); return closed },
  }
}
