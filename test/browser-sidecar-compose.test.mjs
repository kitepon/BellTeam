import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

// Default-on sidecar packaging: no new mount in the body (updater verify_model_mounts reads only the bellteam service), image by env, TCP on the project network.
const compose = readFileSync(new URL('../distribution/server/compose.yaml', import.meta.url), 'utf8')
const bellteam = /^  bellteam:\n([\s\S]*?)^  # Built-in browser/mu.exec(compose)?.[1] ?? ''
const sidecar = /^  bellteam-browser:\n([\s\S]*?)^volumes:/mu.exec(compose)?.[1] ?? ''
const pin = JSON.parse(readFileSync(new URL('../scripts/browser-sidecar-service.json', import.meta.url), 'utf8'))

test('the body service gets the endpoint and no sidecar mount, network or port', () => {
  assert.match(bellteam, /BELLTEAM_BROWSER_SIDECAR: http:\/\/bellteam-browser:7788/u)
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
  assert.match(sidecar, /BELLTEAM_BROWSER_LISTEN: 0\.0\.0\.0:7788/u)
  assert.ok(!/^\s+ports:/mu.test(sidecar), 'the control port is never published to the host')
  assert.ok(!/type: bind|- \.\/|- \//u.test(sidecar.replace(/- \/(?:tmp|run|home)\b/gu, '')), 'no host path is mounted')
})
