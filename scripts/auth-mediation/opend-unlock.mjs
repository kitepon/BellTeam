#!/usr/bin/env node
// Fixed helper of the `run moomoo-opend-unlock` item (README F22). The module starts it with the trade password as the first stdin line (item field run_stdin_prefix) and
// accepts no caller input (run_stdin 0). It unlocks trade on one fixed OpenD with the JSON form of OpenD's TCP API and prints one status line.
// Only a status ever leaves: never the password, its MD5, or OpenD's text. The destination is the fixed `opend:11111` default (the item may set run_env_OPEND_ADDR).
// Transport: OpenD's own protocol encryption, as the SDK does it (SysConfig.enable_proto_encrypt): InitConnect (1001) is RSA-1024 PKCS#1 v1.5 with the key shared with OpenD
// (item field run_file_OPEND_RSA_KEY, a PKCS#1 private key file), every later request is AES-CBC (key and iv from the InitConnect answer, PKCS#7). Without that key nothing is sent;
// the unencrypted form needs the explicit run_env_OPEND_PLAIN=1 and exists only for a mock peer.
// shortcut: raw BigInt RSA for the answer (Node refuses PKCS#1 v1.5 private decryption), not constant-time; the peer is the fixed OpenD on the internal bridge, upgrade if that peer ever varies.
import { createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, publicEncrypt, constants } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { connect } from 'node:net'

const FUTU_JP = 7 // SecurityFirm.FUTUJP, the only firm of our OpenD
const HEADER = 44, AES_CBC = 2, NO_ENC = -1
const status = (value, extra = {}) => process.stdout.write(JSON.stringify({ status: value, ...extra }) + '\n', () => process.exit(value === 'unlocked' ? 0 : 1))

// A 1024-bit RSA key: the SDK encrypts 100-byte chunks into 128-byte blocks.
export function rsaFor(pem) {
  const key = createPrivateKey(pem), jwk = key.export({ format: 'jwk' })
  if (key.asymmetricKeyType !== 'rsa' || key.asymmetricKeyDetails.modulusLength !== 1024) throw new Error('key')
  return { pub: createPublicKey(key), n: BigInt('0x' + Buffer.from(jwk.n, 'base64url').toString('hex')), d: BigInt('0x' + Buffer.from(jwk.d, 'base64url').toString('hex')) }
}
const modpow = (base, exp, mod) => { let r = 1n; base %= mod; while (exp > 0n) { if (exp & 1n) r = r * base % mod; base = base * base % mod; exp >>= 1n } return r }
export const rsaEncrypt = (rsa, data) => Buffer.concat(Array.from({ length: Math.ceil(data.length / 100) }, (_, i) => publicEncrypt({ key: rsa.pub, padding: constants.RSA_PKCS1_PADDING }, data.subarray(i * 100, i * 100 + 100))))
export function rsaDecrypt(rsa, data) {
  if (data.length === 0 || data.length % 128) throw new Error('rsa')
  const parts = []
  for (let i = 0; i < data.length; i += 128) {
    const block = Buffer.from(modpow(BigInt('0x' + data.subarray(i, i + 128).toString('hex')), rsa.d, rsa.n).toString(16).padStart(256, '0'), 'hex')
    if (block[0] !== 0 || block[1] !== 2) throw new Error('rsa')
    const end = block.indexOf(0, 2)
    if (end < 10) throw new Error('rsa')
    parts.push(block.subarray(end + 1))
  }
  return Buffer.concat(parts)
}

// The SHA-1 in the header is always over the plain body; only the body on the wire is encrypted.
export function frame(protoId, serial, body, seal = data => data) {
  const data = Buffer.from(JSON.stringify(body)), wire = seal(data), head = Buffer.alloc(HEADER)
  head.write('FT', 0, 'latin1'); head.writeUInt32LE(protoId, 2); head[6] = 1 /* JSON */; head[7] = 0; head.writeUInt32LE(serial, 8); head.writeUInt32LE(wire.length, 12)
  createHash('sha1').update(data).digest().copy(head, 16)
  return Buffer.concat([head, wire])
}

// One request, one answer: reads the header, then the body of the announced length (capped), opens it, checks its SHA-1 and the serial.
function exchange(socket, protoId, serial, body, { seal, open = data => data }) {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0)
    const onData = chunk => {
      buffer = Buffer.concat([buffer, chunk])
      if (buffer.length < HEADER) return
      const length = buffer.readUInt32LE(12)
      if (buffer.toString('latin1', 0, 2) !== 'FT' || length > 65536) return done(new Error('frame'))
      if (buffer.length < HEADER + length) return
      try {
        const data = open(buffer.subarray(HEADER, HEADER + length))
        if (!createHash('sha1').update(data).digest().equals(buffer.subarray(16, 36)) || buffer.readUInt32LE(2) !== protoId || buffer.readUInt32LE(8) !== serial) return done(new Error('frame'))
        done(null, JSON.parse(data.toString('utf8')))
      } catch { done(new Error('frame')) }
    }
    const done = (error, value) => { socket.off('data', onData); socket.off('error', done); socket.off('close', closed); error ? reject(error) : resolve(value) }
    const closed = () => done(new Error('closed'))
    socket.on('data', onData); socket.once('error', done); socket.once('close', closed)
    socket.write(frame(protoId, serial, body, seal))
  })
}

// rsaKey: PEM text of the key shared with OpenD; plain: the mock-only unencrypted form.
export async function unlock({ password, address = 'opend:11111', rsaKey, plain = false, timeoutMs = 15000 }) {
  const m = /^([A-Za-z0-9.-]{1,253}):(\d{1,5})$/u.exec(address)
  if (!m || !password) return { status: 'failed', stage: 'input', code: 0 }
  let rsa = null
  if (!plain) { try { rsa = rsaFor(rsaKey) } catch { return { status: 'failed', stage: 'input', code: 0 } } }
  const socket = await new Promise(resolve => { const s = connect({ host: m[1], port: Number(m[2]) }); s.setTimeout(timeoutMs, () => s.destroy()); s.once('connect', () => resolve(s)); s.once('error', () => resolve(null)) })
  if (!socket) return { status: 'failed', stage: 'connect', code: 0 }
  socket.on('error', () => {})
  try {
    const init = await exchange(socket, 1001, 1, { c2s: { clientVer: 1, clientID: 'bellteam-auth-mediation', recvNotify: false, packetEncAlgo: plain ? NO_ENC : AES_CBC, pushProtoFmt: 1, programmingLanguage: 'nodejs' } },
      plain ? {} : { seal: data => rsaEncrypt(rsa, data), open: data => rsaDecrypt(rsa, data) })
    if (init.retType !== 0) return { status: 'failed', stage: 'init', code: Number(init.errCode) || 0 }
    let crypt = {}
    if (!plain) {
      const key = Buffer.from(String(init.s2c?.connAESKey ?? ''), 'utf8'), iv = Buffer.from(String(init.s2c?.aesCBCiv ?? ''), 'utf8')
      if (key.length !== 16 || iv.length !== 16) return { status: 'failed', stage: 'init', code: 0 } // an OpenD that did not agree on AES-CBC
      crypt = { seal: data => { const c = createCipheriv('aes-128-cbc', key, iv); return Buffer.concat([c.update(data), c.final()]) },
        open: data => { const c = createDecipheriv('aes-128-cbc', key, iv); return Buffer.concat([c.update(data), c.final()]) } }
    }
    const out = await exchange(socket, 2005, 2, { c2s: { unlock: true, pwdMD5: createHash('md5').update(password).digest('hex'), securityFirm: FUTU_JP } }, crypt)
    return out.retType === 0 ? { status: 'unlocked' } : { status: 'failed', stage: 'unlock', code: Number(out.errCode) || 0 }
  } catch (error) { return { status: 'failed', stage: error.message === 'closed' ? 'closed' : 'frame', code: 0 } }
  finally { socket.destroy() }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  let input = ''
  process.stdin.setEncoding('utf8')
  for await (const chunk of process.stdin) { input += chunk; if (input.length > 1024) break }
  const plain = process.env.OPEND_PLAIN === '1'
  const rsaKey = plain || !process.env.OPEND_RSA_KEY ? undefined : await readFile(process.env.OPEND_RSA_KEY, 'utf8').catch(() => undefined)
  const result = await unlock({ password: input.split('\n')[0], address: process.env.OPEND_ADDR || undefined, rsaKey, plain })
  status(result.status, { ...(result.stage ? { stage: result.stage, code: result.code } : {}) })
}
