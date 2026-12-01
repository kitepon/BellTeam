#!/usr/bin/env node
// Fixed helper of the `run moomoo-opend-unlock` item (README F22). The module starts it with the trade password as the first stdin line (item field run_stdin_prefix) and
// accepts no caller input (run_stdin 0). It unlocks trade on one fixed OpenD with the JSON form of OpenD's TCP API (InitConnect 1001, Trd_UnlockTrade 2005) and prints one status line.
// Only a status ever leaves: never the password, its MD5, or OpenD's text. No argument; the destination is the fixed `opend:11111` default (the item may set run_env_OPEND_ADDR).
// shortcut: unencrypted OpenD API (packetEncAlgo -1); upgrade to RSA/AES when the OpenD in use requires an RSA key.
import { createHash } from 'node:crypto'
import { connect } from 'node:net'

const FUTU_JP = 7 // SecurityFirm.FUTUJP, the only firm of our OpenD
const HEADER = 44
const status = (value, extra = {}) => process.stdout.write(JSON.stringify({ status: value, ...extra }) + '\n', () => process.exit(value === 'unlocked' ? 0 : 1))
const fail = (stage, code = 0) => status('failed', { stage, code })

export function frame(protoId, serial, body) {
  const data = Buffer.from(JSON.stringify(body)), head = Buffer.alloc(HEADER)
  head.write('FT', 0, 'latin1'); head.writeUInt32LE(protoId, 2); head[6] = 1 /* JSON */; head[7] = 0; head.writeUInt32LE(serial, 8); head.writeUInt32LE(data.length, 12)
  createHash('sha1').update(data).digest().copy(head, 16)
  return Buffer.concat([head, data])
}

// One request, one answer: reads the header, then the body of the announced length (capped), checks its SHA-1 and the serial.
function exchange(socket, protoId, serial, body) {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0)
    const onData = chunk => {
      buffer = Buffer.concat([buffer, chunk])
      if (buffer.length < HEADER) return
      const length = buffer.readUInt32LE(12)
      if (buffer.toString('latin1', 0, 2) !== 'FT' || length > 65536) return done(new Error('frame'))
      if (buffer.length < HEADER + length) return
      const data = buffer.subarray(HEADER, HEADER + length)
      if (!createHash('sha1').update(data).digest().equals(buffer.subarray(16, 36)) || buffer.readUInt32LE(2) !== protoId || buffer.readUInt32LE(8) !== serial) return done(new Error('frame'))
      try { done(null, JSON.parse(data.toString('utf8'))) } catch { done(new Error('frame')) }
    }
    const done = (error, value) => { socket.off('data', onData); socket.off('error', done); socket.off('close', closed); error ? reject(error) : resolve(value) }
    const closed = () => done(new Error('closed'))
    socket.on('data', onData); socket.once('error', done); socket.once('close', closed)
    socket.write(frame(protoId, serial, body))
  })
}

export async function unlock({ password, address = 'opend:11111', timeoutMs = 15000 }) {
  const m = /^([A-Za-z0-9.-]{1,253}):(\d{1,5})$/u.exec(address)
  if (!m || !password) return { status: 'failed', stage: 'input', code: 0 }
  const socket = await new Promise(resolve => { const s = connect({ host: m[1], port: Number(m[2]) }); s.setTimeout(timeoutMs, () => s.destroy()); s.once('connect', () => resolve(s)); s.once('error', () => resolve(null)) })
  if (!socket) return { status: 'failed', stage: 'connect', code: 0 }
  socket.on('error', () => {})
  try {
    const init = await exchange(socket, 1001, 1, { c2s: { clientVer: 1, clientID: 'bellteam-auth-mediation', recvNotify: false, packetEncAlgo: -1, pushProtoFmt: 1, programmingLanguage: 'nodejs' } })
    if (init.retType !== 0) return { status: 'failed', stage: 'init', code: Number(init.errCode) || 0 }
    const out = await exchange(socket, 2005, 2, { c2s: { unlock: true, pwdMD5: createHash('md5').update(password).digest('hex'), securityFirm: FUTU_JP } })
    return out.retType === 0 ? { status: 'unlocked' } : { status: 'failed', stage: 'unlock', code: Number(out.errCode) || 0 }
  } catch (error) { return { status: 'failed', stage: error.message === 'closed' ? 'closed' : 'frame', code: 0 } }
  finally { socket.destroy() }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  let input = ''
  process.stdin.setEncoding('utf8')
  for await (const chunk of process.stdin) { input += chunk; if (input.length > 1024) break }
  const result = await unlock({ password: input.split('\n')[0], address: process.env.OPEND_ADDR || undefined })
  status(result.status, { ...(result.stage ? { stage: result.stage, code: result.code } : {}) })
}
