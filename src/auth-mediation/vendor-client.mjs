import { connect as netConnect } from 'node:net'
import { VENDOR_PROTOCOL, VENDOR_SOCKET, MAX_REPLY } from './vendor-contract.mjs'

// The module child's side of the vendor host. One connection per call. The error says whether the request left: before = nothing happened, after = not known.
export function createVendorHostClient({ path = VENDOR_SOCKET, connect = netConnect, report = reason => process.stderr.write(JSON.stringify({ component: 'auth-mediation', event: 'VENDOR_HOST_UNAVAILABLE', reason }) + '\n') } = {}) {
  return (request, timeoutMs) => new Promise((resolve, reject) => {
    const socket = connect({ path }); let buffer = '', sent = false, done = false
    const end = (settle, value) => { if (done) return; done = true; clearTimeout(timer); socket.destroy(); settle(value) }
    const lost = reason => { if (done) return; report(reason); end(reject, Object.assign(new Error('VENDOR_HOST'), { sent })) }
    const timer = setTimeout(() => lost('timeout'), timeoutMs)
    socket.setEncoding('utf8')
    socket.once('connect', () => socket.write(JSON.stringify({ op: 'hello', version: VENDOR_PROTOCOL }) + '\n'))
    socket.on('error', error => lost(error.code ?? 'socket'))
    socket.on('close', () => lost('closed'))
    socket.on('data', chunk => {
      buffer += chunk
      if (buffer.length > MAX_REPLY) return lost('too-large')
      let at; while (!done && (at = buffer.indexOf('\n')) >= 0) {
        let line; try { line = JSON.parse(buffer.slice(0, at)) } catch { return lost('reply') }
        buffer = buffer.slice(at + 1)
        if (sent) return end(resolve, line)
        if (line?.outcome !== 'ok') return lost('version')
        sent = true; socket.write(JSON.stringify(request) + '\n') // the request leaves only after the versions agree
      }
    })
  })
}
