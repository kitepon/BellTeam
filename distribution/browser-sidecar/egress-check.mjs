#!/usr/bin/env node
// Live check of the sidecar egress rules (README "サイドカーの出口規則"). Run it as the browser user inside the running container:
//   docker exec -u 1002 <sidecar> node /app/egress-check.mjs
// It opens a listener on 127.0.0.1 and connects to it the way page traffic would (default source) and the way the launcher does (source 127.0.0.2).
import { createServer, connect } from 'node:net'
import { lookup } from 'node:dns/promises'

const server = createServer(s => s.destroy())
await new Promise(r => server.listen(0, '127.0.0.1', r))
const { port } = server.address()
const tryConnect = opts => new Promise(resolve => {
  const s = connect({ ...opts, timeout: 1500 }, () => { s.destroy(); resolve(true) })
  s.once('error', () => resolve(false)); s.once('timeout', () => { s.destroy(); resolve(false) })
})
const results = {
  pageToLoopbackRefused: !(await tryConnect({ host: '127.0.0.1', port })),
  pageToOtherLoopbackRefused: !(await tryConnect({ host: '127.0.0.2', port })),
  launcherCdpSourceAllowed: await tryConnect({ host: '127.0.0.1', port, localAddress: '127.0.0.2' }),
  dnsWorks: await lookup('example.com').then(() => true, () => false),
}
server.close()
console.log(JSON.stringify(results))
process.exit(Object.values(results).every(Boolean) ? 0 : 1)
