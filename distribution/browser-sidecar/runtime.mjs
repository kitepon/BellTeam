// Zero-dependency helpers of the launcher (copied into the image next to launcher.mjs): the UI-thread probe, the boot record and the L3 bound.
import { createHash, randomBytes } from 'node:crypto'
import { connect, isIP } from 'node:net'
import { lookup } from 'node:dns/promises'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

// Probe = Target.getTargets over the slot's browser WebSocket: it needs the browser UI thread, which the HTTP /json/version read does not (browser README, L1).
// Resolves true only when the reply with our id arrives; any error, close or timeout resolves false. Text frames only (the reply is small and unfragmented).
export function probeBrowserWs({ port, path, source = null, timeoutMs = 5000 }) {
  return new Promise(resolve => {
    const key = randomBytes(16).toString('base64')
    const socket = connect({ port, host: '127.0.0.1', ...(source ? { localAddress: source } : {}) })
    let buf = Buffer.alloc(0), upgraded = false, done = false
    const finish = ok => { if (done) return; done = true; clearTimeout(timer); socket.destroy(); resolve(ok) }
    const timer = setTimeout(() => finish(false), timeoutMs)
    socket.once('error', () => finish(false))
    socket.once('close', () => finish(false))
    socket.once('connect', () => socket.write(['GET ' + path + ' HTTP/1.1', 'Host: 127.0.0.1:' + port, 'Upgrade: websocket', 'Connection: Upgrade', 'Sec-WebSocket-Key: ' + key, 'Sec-WebSocket-Version: 13', '', ''].join('\r\n')))
    socket.on('data', chunk => {
      buf = Buffer.concat([buf, chunk])
      if (!upgraded) {
        const end = buf.indexOf('\r\n\r\n')
        if (end < 0) return
        const head = buf.subarray(0, end).toString('latin1')
        const accept = createHash('sha1').update(key + GUID).digest('base64')
        if (!/^HTTP\/1\.1 101/u.test(head) || !head.includes(accept)) return finish(false)
        upgraded = true
        buf = buf.subarray(end + 4)
        const payload = Buffer.from(JSON.stringify({ id: 1, method: 'Target.getTargets' }))
        const mask = randomBytes(4), masked = Buffer.from(payload.map((b, i) => b ^ mask[i % 4]))
        socket.write(Buffer.concat([Buffer.from([0x81, 0x80 | payload.length]), mask, masked])) // payload is 38 bytes: the short length form
      }
      while (buf.length >= 2) {
        let len = buf[1] & 0x7f, off = 2
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4 } else if (len === 127) return finish(false)
        if (buf.length < off + len) return
        const opcode = buf[0] & 0x0f, body = buf.subarray(off, off + len)
        buf = buf.subarray(off + len)
        if (opcode === 8) return finish(false)
        if (opcode !== 1) continue
        try { if (JSON.parse(body.toString('utf8')).id === 1) return finish(true) } catch {}
      }
    })
  })
}

// The boot record: one JSON file on the profiles volume (leading dot: never a slot name). Temp file + rename, so a hard kill leaves the old or the new one, never half.
export async function readBootRecord(path) {
  try { const r = JSON.parse(await readFile(path, 'utf8')); return r && typeof r === 'object' ? r : null } catch { return null }
}
export async function writeBootRecord(path, record) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = path + '.tmp'
  await writeFile(tmp, JSON.stringify(record), { mode: 0o600 })
  await rename(tmp, path)
}

// Slots whose Chromium survived SIGKILL (kernel D-state). Named protection: its profile dir stays locked so no second Chromium shares it; other slots keep running.
export function createStuckSlots() {
  const slots = new Map()
  return {
    has: slot => slots.has(slot), size: () => slots.size, keys: () => [...slots.keys()],
    mark: slot => slots.set(slot, new Date().toISOString()), clear: slot => slots.delete(slot),
    assertFree(slot) { if (slots.has(slot)) throw Object.assign(new Error('BROWSER_SLOT_STUCK'), { statusCode: 503 }) },
  }
}

// SIGTERM now, SIGKILL after killAfterMs; resolves {stuck:false} when the process exited, or {stuck:true} (onStuck first) when it is still alive giveUpMs after SIGKILL.
// A late exit after giving up still calls onExit, so the slot can come back.
export function stopProcess(proc, { killAfterMs = 5000, giveUpMs = 30_000, onStuck = () => {}, onExit = () => {} } = {}) {
  return new Promise(resolve => {
    let giveUp = null, gaveUp = false
    const kill = setTimeout(() => {
      try { proc.kill('SIGKILL') } catch {}
      giveUp = setTimeout(() => { gaveUp = true; onStuck(); resolve({ stuck: true }) }, giveUpMs)
    }, killAfterMs)
    const finish = () => { clearTimeout(kill); clearTimeout(giveUp); onExit(); if (!gaveUp) resolve({ stuck: false }) }
    if (proc.exitCode !== null && proc.exitCode !== undefined) return finish()
    proc.once('exit', finish)
    try { proc.kill('SIGTERM') } catch { finish() }
  })
}

// previous = what the last boot recorded about its end; a record that never got endedAt was a hard kill ('unknown').
export const previousBoot = record => ({ endedAt: record?.endedAt ?? null, reason: typeof record?.reason === 'string' ? record.reason : 'unknown' })

// L3 bound (named protection: a self-exit loop would take every slot down repeatedly): not before minUptimeMs of uptime, not again within cooldownMs of the previous self-exit.
export function selfExitAllowed({ now, startedAtMs, previous, minUptimeMs = 60_000, cooldownMs = 600_000 }) {
  if (now - startedAtMs < minUptimeMs) return false
  const last = previous?.reason?.startsWith('self_exit:') ? Date.parse(previous.endedAt ?? '') : NaN
  return !(Number.isFinite(last) && now - last < cooldownMs)
}

// Named protection: a container of the project network without the profile volume must not drive the Owner's browser (browser README "Control-port caller check").
// Allowed: loopback, or an address the Body's name resolves to right now. No cache; simultaneous connections share one lookup so a flood cannot starve the fs threadpool.
const plain = address => String(address ?? '').replace(/^::ffff:/iu, '')
export function createPeerCheck(peerHost, resolve = host => lookup(host, { all: true, verbatim: true })) {
  let inflight = null
  return async remoteAddress => {
    const peer = plain(remoteAddress)
    if (peer === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/u.test(peer)) return true
    if (isIP(peerHost)) return peer === peerHost
    inflight ??= Promise.resolve().then(() => resolve(peerHost)).finally(() => { inflight = null })
    try { return (await inflight).some(entry => plain(entry.address) === peer) } catch { return false }
  }
}
