import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

// Default-on sidecar packaging: the body reaches the sidecar only over the browser-control socket volume (SEC-359), image by env.
const compose = readFileSync(new URL('../distribution/server/compose.yaml', import.meta.url), 'utf8')
const bellteam = /^  bellteam:\n([\s\S]*?)^  # Built-in browser/mu.exec(compose)?.[1] ?? ''
const sidecar = /^  bellteam-browser:\n([\s\S]*?)^volumes:/mu.exec(compose)?.[1] ?? ''
const pin = JSON.parse(readFileSync(new URL('../scripts/browser-sidecar-service.json', import.meta.url), 'utf8'))

test('the body service gets the socket endpoint and its volume, and no profile, network or port', () => {
  assert.match(bellteam, /BELLTEAM_BROWSER_SIDECAR: \/run\/bellteam-browser\/sidecar\.sock/u)
  assert.match(bellteam, /source: browser-control\n\s+target: \/run\/bellteam-browser\n\s+volume:\n\s+nocopy: true/u)
  assert.match(compose, /^  browser-control:\n(?!    )/mu) // no driver options: the Body swap check rejects them
  for (const key of ['browser-profiles', 'networks:', 'cap_add:', 'privileged:', 'BELLTEAM_BROWSER_IMAGE_DIGEST']) assert.ok(!bellteam.includes(key), key)
})

test('the sidecar is pinned down: image by env, NET_ADMIN only to install the guard, nothing published, no host mount', () => {
  assert.ok(sidecar.includes('image: ${BELLTEAM_BROWSER_IMAGE:-' + pin.image + '}'), 'the default image is the pinned digest')
  assert.ok(!sidecar.includes('BELLTEAM_BROWSER_IMAGE_DIGEST'), 'the digest is derived from the reference actually installed')
  assert.match(sidecar, /cap_drop: \[ALL\]/u)
  assert.match(sidecar, /cap_add: \[NET_ADMIN, SETUID, SETGID, SETPCAP\]/u) // setpriv --bounding-set=-all needs CAP_SETPCAP (Centi lab: restart loop without it)
  assert.ok(!/container_name:/u.test(sidecar), 'a fixed name collides when two installs share a Docker host')
  assert.match(sidecar, /no-new-privileges:true/u)
  assert.match(sidecar, /read_only: true/u)
  assert.match(sidecar, /BELLTEAM_BROWSER_LISTEN: 127\.0\.0\.1:7788/u)
  assert.match(sidecar, /source: browser-control\n\s+target: \/run\/bellteam-browser\n(?!\s+volume:)/u) // copy-up seeds the directory owner
  assert.ok(!/- \/run\/bellteam-browser:/u.test(sidecar), 'no tmpfs may shadow the shared socket volume')
  assert.ok(!/^\s+ports:/mu.test(sidecar), 'the control port is never published to the host')
  assert.ok(!/type: bind|- \.\/|- \//u.test(sidecar.replace(/- \/(?:tmp|run|home)\b/gu, '')), 'no host path is mounted')
})
