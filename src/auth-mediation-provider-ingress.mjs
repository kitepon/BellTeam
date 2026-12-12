// Body side of the private provider ingress (docs/architecture/modules/runtime/auth-mediation-child.md, "Private provider ingress").
// One WSS connection = one child session. The handle is a local integer; F26 in the child owns every byte's meaning, this only relays opaque records.
export const PROVIDER_PATH = '/api/auth-mediation/provider'
export const PROVIDER_MAX_RECORD = 64 * 1024
const MAX_SESSIONS = 8

export function createProviderIngress({ facade }) {
  const sessions = new Map()
  let next = 0
  // end(tell): leave the table once; the socket closes; the child is told only when the end came from this side (its own close needs no echo).
  const end = (handle, tell) => {
    const session = sessions.get(handle)
    if (!session) return null
    sessions.delete(handle); session.ws.close()
    return tell ? Promise.resolve().then(() => facade()?.providerClose({ handle })).catch(() => {}) : null
  }
  return {
    // Called with an accepted binary WebSocket. No child, or too many sessions: close without a payload.
    accept(ws) {
      const f = facade()
      if (!f || sessions.size >= MAX_SESSIONS) return ws.close()
      const handle = ++next
      let queue = Promise.resolve()
      sessions.set(handle, { ws })
      // provider-open ends when F26 or the child closes the session, or when the child is gone: every case closes the socket.
      f.providerOpen({ handle }).then(() => end(handle, false), () => end(handle, false))
      // Records go to the child one at a time in arrival order; a refused or oversized one ends the session.
      ws.on('message', bytes => {
        queue = queue.then(async () => {
          if (!sessions.has(handle)) return
          if (bytes.length > PROVIDER_MAX_RECORD) return void end(handle, true)
          const result = await f.providerData({ handle, bytes: bytes.toString('base64') })
          if (result?.accepted !== true) end(handle, true)
        }).catch(() => { end(handle, true) })
      })
      ws.on('close', () => { end(handle, true) })
    },
    // Effect provider.frame from the child: one record to the extension. A frame for an ended session is dropped (never replayed).
    frame({ handle, bytes }) {
      sessions.get(handle)?.ws.send(Buffer.from(bytes, 'base64'))
      return { accepted: true }
    },
    // Before an exchange or restart drains the child: provider-open calls are open requests, so end them first.
    closeAll: () => Promise.allSettled([...sessions.keys()].map(handle => end(handle, true))),
  }
}
