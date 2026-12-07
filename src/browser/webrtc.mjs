// WebRTC video (Phase 2) for the sidecar Chromium: the peer lives in an isolated world of the captured tab (page scripts cannot reach it),
// and the video track is the tab itself (getDisplayMedia preferCurrentTab; the launcher adds --auto-accept-this-tab-capture only when enabled).
// Contract: docs/architecture/modules/browser/README.md ("WebRTC 映像").

// Off unless the deployment declares ICE reachable (see README "ICE の到達性"): the server cannot probe the client, so it never guesses "yes".
export function webrtcConfig(env = process.env) {
  let iceServers = []
  try {
    const parsed = JSON.parse(env.BELLTEAM_BROWSER_ICE_SERVERS || '[]')
    if (Array.isArray(parsed)) iceServers = parsed.filter(s => s && (typeof s.urls === 'string' || Array.isArray(s.urls)))
  } catch {}
  return { enabled: env.BELLTEAM_BROWSER_WEBRTC === '1', iceServers }
}

export const WEBRTC_WORLD = 'bt-rtc'
export const WEBRTC_BINDING = 'btRtc'
export const isPeerId = value => typeof value === 'string' && /^[A-Za-z0-9-]{8,64}$/u.test(value)

function peerHost() {
  if (window.__btRtc) return
  const peers = new Map()
  let stream = null
  window.__btRtc = {
    async offer(peerId, sdp, iceServers) {
      stream ||= await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 30 }, audio: false, preferCurrentTab: true })
      const pc = new RTCPeerConnection({ iceServers })
      peers.set(peerId, pc)
      pc.onicecandidate = e => { if (e.candidate) btRtc(JSON.stringify({ peerId, candidate: e.candidate.toJSON() })) }
      for (const track of stream.getVideoTracks()) pc.addTrack(track, stream)
      await pc.setRemoteDescription({ type: 'offer', sdp })
      await pc.setLocalDescription(await pc.createAnswer())
      return pc.localDescription.sdp
    },
    async ice(peerId, candidate) { await peers.get(peerId)?.addIceCandidate(candidate) },
    close(peerId) {
      peers.get(peerId)?.close()
      peers.delete(peerId)
      if (!peers.size && stream) { for (const t of stream.getTracks()) t.stop(); stream = null }
    },
  }
}
export const WEBRTC_HOST_SOURCE = `(${peerHost.toString()})()`
export const webrtcCall = (method, ...args) => `window.__btRtc.${method}(${args.map(a => JSON.stringify(a)).join(',')})`
