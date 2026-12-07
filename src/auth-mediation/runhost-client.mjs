import { connect as netConnect } from 'node:net'
import { RUN_HOST_PROTOCOL, RUN_HOST_SOCKET } from '../auth-mediation-runhost.mjs'

// The module child's side of the run host (README F25). One short connection per call: hello (version) then the request.
const refuse = message => Object.assign(new Error(message), { code: 'RUN_REFUSED' })
export function createRunHostClient({ path = RUN_HOST_SOCKET, connect = netConnect, timeoutMs = 20000 } = {}) {
  const call = request => new Promise((resolve, reject) => {
    const socket = connect({ path }); let buffer = '', answers = []
    const fail = error => { clearTimeout(timer); socket.destroy(); reject(error) }
    const timer = setTimeout(() => fail(refuse('The run host does not answer.')), timeoutMs)
    socket.setEncoding('utf8')
    socket.once('connect', () => socket.write(JSON.stringify({ op: 'hello', version: RUN_HOST_PROTOCOL }) + '\n' + JSON.stringify(request) + '\n'))
    socket.on('error', error => fail(['ENOENT', 'ECONNREFUSED', 'ENOTDIR', 'EACCES'].includes(error.code) ? Object.assign(refuse('The run host is not running.'), { unreachable: true }) : refuse('The run host failed.')))
    socket.on('data', chunk => {
      buffer += chunk; let at
      while ((at = buffer.indexOf('\n')) >= 0) { try { answers.push(JSON.parse(buffer.slice(0, at))) } catch { return fail(refuse('The run host failed.')) } buffer = buffer.slice(at + 1) }
      if (answers.length < 2) return
      clearTimeout(timer); socket.end()
      // A stop is answered even on a version mismatch; everything else needs the same protocol.
      if (answers[0].outcome !== 'ok' && request.op !== 'stop') return reject(refuse(String(answers[0].error ?? 'The run host failed.')))
      resolve(answers[1])
    })
  })
  return {
    run: ({ item, fields, stream, holder }) => call({ op: 'run', item, fields, stream, holder }).then(a => { if (a.outcome === 'started' || a.outcome === 'attached') return a; throw refuse(a.outcome === 'refused' ? a.error : 'The run failed.') }),
    stop: item => call({ op: 'stop', item }).catch(error => { if (error.unreachable) return { outcome: 'ok', stopped: 0 }; throw error }), // no host = no survive run to stop
    list: () => call({ op: 'list' }).then(a => a.runs ?? []).catch(error => { if (error.unreachable) return []; throw error }),
    drain: () => call({ op: 'drain' }).then(a => a.ended ?? []).catch(error => { if (error.unreachable) return []; throw error }),
  }
}
