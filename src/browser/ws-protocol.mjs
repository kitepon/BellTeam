import { createHash, randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const MAX_WS_PAYLOAD_BYTES = 2 * 1024 * 1024

export function computeWebSocketAccept(key) {
  return createHash('sha1').update(String(key).trim() + WS_GUID).digest('base64')
}

function encodeFrame(opcode, payloadBuf, mask = false) {
  const len = payloadBuf.length
  const headLen = (len < 126 ? 2 : len < 65536 ? 4 : 10) + (mask ? 4 : 0)
  const frame = Buffer.allocUnsafe(headLen + len)
  frame[0] = 0x80 | (opcode & 0x0f)
  let offset = 2
  const maskBit = mask ? 0x80 : 0
  if (len < 126) {
    frame[1] = maskBit | len
  } else if (len < 65536) {
    frame[1] = maskBit | 126
    frame.writeUInt16BE(len, 2)
    offset = 4
  } else {
    frame[1] = maskBit | 127
    frame.writeBigUInt64BE(BigInt(len), 2)
    offset = 10
  }
  if (mask) {
    const maskKey = randomBytes(4)
    maskKey.copy(frame, offset)
    offset += 4
    for (let i = 0; i < len; i++) frame[offset + i] = payloadBuf[i] ^ maskKey[i & 3]
  } else {
    payloadBuf.copy(frame, offset)
  }
  return frame
}

function attachFrameParser(socket, { expectMasked, onText, onBinary, onClose, onPing, maxPayload = MAX_WS_PAYLOAD_BYTES }) {
  let buffer = Buffer.alloc(0)
  let fragments = []
  let fragmentBytes = 0

  // Join chunks only once the next frame is complete: a multi-MiB reply would otherwise be copied once per TCP chunk.
  let chunks = [], chunkBytes = 0, need = 0
  socket.on('data', chunk => {
    chunks.push(chunk)
    chunkBytes += chunk.length
    if (buffer.length + chunkBytes < need) return
    buffer = buffer.length === 0 && chunks.length === 1 ? chunk : Buffer.concat([buffer, ...chunks])
    chunks = []
    chunkBytes = 0
    need = 0
    while (buffer.length >= 2) {
      const first = buffer[0], second = buffer[1]
      const fin = (first & 0x80) !== 0
      const opcode = first & 0x0f
      const masked = (second & 0x80) !== 0
      if (expectMasked && !masked) {
        socket.destroy()
        return
      }
      let len = second & 0x7f
      let offset = 2
      if (len === 126) {
        if (buffer.length < 4) return
        len = buffer.readUInt16BE(2)
        offset = 4
      } else if (len === 127) {
        if (buffer.length < 10) return
        const big = buffer.readBigUInt64BE(2)
        if (big > BigInt(maxPayload)) { socket.destroy(); return }
        len = Number(big)
        offset = 10
      }
      if (len > maxPayload) { socket.destroy(); return }
      const maskBytes = masked ? 4 : 0
      if (buffer.length < offset + maskBytes + len) { need = offset + maskBytes + len; return }
      let payload = buffer.subarray(offset + maskBytes, offset + maskBytes + len)
      if (masked) {
        const maskKey = buffer.subarray(offset, offset + 4)
        const unmasked = Buffer.allocUnsafe(len)
        for (let i = 0; i < len; i++) unmasked[i] = payload[i] ^ maskKey[i & 3]
        payload = unmasked
      } else {
        payload = Buffer.from(payload)
      }
      const end = offset + maskBytes + len
      buffer = end === buffer.length ? Buffer.alloc(0) : buffer.subarray(end) // an empty view would still pin a multi-MiB reply

      if (opcode === 0x8) { onClose?.(); return }
      if (opcode === 0x9) { onPing?.(payload); continue }
      if (opcode === 0xa) continue

      if (onBinary && opcode === 0x1) { socket.destroy(); return } // a binary endpoint takes no text
      if (opcode === 0x1 || opcode === 0x0 || (onBinary && opcode === 0x2)) {
        fragments.push(payload)
        fragmentBytes += payload.length
        if (fragmentBytes > maxPayload) { socket.destroy(); return }
        if (fin) {
          const whole = Buffer.concat(fragments)
          fragments = []
          fragmentBytes = 0
          if (onBinary) onBinary(whole)
          else onText?.(whole.toString('utf8'))
        }
      }
    }
  })
}

// binary: true makes a binary-only endpoint (message events carry Buffers, no text accepted, records capped at maxPayload).
export function acceptWebSocketUpgrade(request, socket, head = Buffer.alloc(0), { binary = false, maxPayload } = {}) {
  const key = request.headers['sec-websocket-key']
  const upgrade = String(request.headers.upgrade ?? '').toLowerCase()
  if (!key || upgrade !== 'websocket') {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
    socket.destroy()
    return null
  }
  const accept = computeWebSocketAccept(key)
  socket.write([
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${accept}`,
    '\r\n',
  ].join('\r\n'))
  socket.setNoDelay?.(true)

  const emitter = new EventEmitter()
  let closed = false
  const finishClose = () => {
    if (closed) return
    closed = true
    emitter.emit('close')
  }

  attachFrameParser(socket, {
    expectMasked: true, maxPayload,
    ...(binary ? { onBinary: bytes => emitter.emit('message', bytes) } : { onText: text => emitter.emit('message', text) }),
    onPing: payload => { if (!closed && !socket.destroyed) socket.write(encodeFrame(0x0a, payload, false)) },
    onClose: () => {
      if (!closed && !socket.destroyed) socket.end(encodeFrame(0x08, Buffer.alloc(0), false))
      finishClose()
    },
  })
  socket.once('close', finishClose)
  socket.once('error', () => finishClose())
  socket.on('drain', () => { if (!closed && !socket.destroyed) emitter.emit('drain') })
  if (head?.length) queueMicrotask(() => { if (!closed && !socket.destroyed) socket.emit('data', head) })

  // defineProperty, not getters in Object.assign (assign would copy each value once)
  Object.defineProperties(emitter, {
    closed: { get: () => closed || socket.destroyed },
    congested: { get: () => socket.writableNeedDrain === true },
  })
  return Object.assign(emitter, {
    send(data) {
      if (closed || socket.destroyed) return false
      if (binary) return socket.write(encodeFrame(0x02, Buffer.from(data), false))
      const raw = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(JSON.stringify(data), 'utf8')
      return socket.write(encodeFrame(0x01, raw, false))
    },
    close(code, reason = '') {
      if (closed) return
      // A close frame holds at most 125 bytes: 2 of status code, the rest the reason.
      const payload = code ? Buffer.concat([Buffer.from([code >> 8, code & 0xff]), Buffer.from(String(reason)).subarray(0, 123)]) : Buffer.alloc(0)
      if (!socket.destroyed) socket.end(encodeFrame(0x08, payload, false))
      finishClose()
    },
  })
}

export function connectWebSocketClient(wsUrl, { headers = {}, socketPath = null, maxPayload } = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(wsUrl)
    const isSecure = parsed.protocol === 'wss:'
    const reqFn = isSecure ? httpsRequest : httpRequest
    const key = randomBytes(16).toString('base64')
    const req = reqFn({
      protocol: isSecure ? 'https:' : 'http:',
      ...(socketPath ? { socketPath } : { hostname: parsed.hostname, port: parsed.port || (isSecure ? 443 : 80) }),
      path: parsed.pathname + parsed.search,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': key,
        ...headers,
      },
    })
    req.once('error', reject)
    req.once('response', res => {
      res.resume()
      reject(Object.assign(new Error(`WebSocket upgrade failed with status ${res.statusCode}`), { status: res.statusCode }))
    })
    req.once('upgrade', (res, socket, head) => {
      if (res.headers['sec-websocket-accept'] !== computeWebSocketAccept(key)) {
        socket.destroy()
        return reject(new Error('Invalid Sec-WebSocket-Accept'))
      }
      socket.setNoDelay?.(true)
      const emitter = new EventEmitter()
      let closed = false
      const finishClose = () => {
        if (closed) return
        closed = true
        emitter.emit('close')
      }
      attachFrameParser(socket, {
        expectMasked: false, maxPayload,
        onText: text => emitter.emit('message', text),
        onPing: payload => { if (!closed && !socket.destroyed) socket.write(encodeFrame(0x0a, payload, true)) },
        onClose: () => {
          if (!closed && !socket.destroyed) socket.end(encodeFrame(0x08, Buffer.alloc(0), true))
          finishClose()
        },
      })
      socket.once('close', finishClose)
      socket.once('error', err => { if (emitter.listenerCount('error') > 0) emitter.emit('error', err); finishClose() })
      resolve(Object.assign(emitter, {
        send(data) {
          if (closed || socket.destroyed) return false
          const raw = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(JSON.stringify(data), 'utf8')
          return socket.write(encodeFrame(0x01, raw, true))
        },
        close() {
          if (closed) return
          if (!socket.destroyed) socket.end(encodeFrame(0x08, Buffer.alloc(0), true))
          finishClose()
        },
      }))
      // defineProperty, not a getter in Object.assign (assign would copy the value once, false forever)
      Object.defineProperty(emitter, 'closed', { get: () => closed || socket.destroyed })
      // frames that arrive in the same chunk as the 101 must not be parsed before the caller has attached its 'message' listener
      if (head?.length) queueMicrotask(() => { if (!closed && !socket.destroyed) socket.emit('data', head) })
    })
    req.end()
  })
}
