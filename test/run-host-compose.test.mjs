import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

// Opt-in run host: a sibling service of the body; the body gets no new mount or environment value (updater verify_model_mounts reads only the bellteam service).
const compose = readFileSync(new URL('../distribution/server/compose.run-host.yaml', import.meta.url), 'utf8')
const service = name => new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  \\S|^\\S|(?![\\s\\S]))`, 'mu').exec(compose)?.[1] ?? ''
const host = service('run-host'), prepare = service('run-host-prepare')

test('the body is not part of the file at all: no new mount, port or environment for it', () => {
  assert.ok(!/^  bellteam:/mu.test(compose))
})

test('the run host is pinned down: own uid, no capability, read-only, nothing published, restarts on its own', () => {
  assert.match(host, /user: "1001:1001"/u)
  assert.match(host, /cap_drop: \[ALL\]/u)
  assert.match(host, /no-new-privileges:true/u)
  assert.match(host, /read_only: true/u)
  assert.match(host, /restart: unless-stopped/u)
  assert.match(host, /entrypoint: \["\/usr\/local\/bin\/node", "\/app\/src\/auth-mediation-runhost\.mjs"\]/u)
  assert.ok(!/container_name:|ports:|privileged:|network_mode:|cap_add:/u.test(host))
  assert.ok(!/^\s+- (\.|\/)/mu.test(host.replace(/^\s+- \/(?:tmp|run)\b.*$/gmu, '')), 'every mount is typed, none is a bare host path')
})

test('mounts: tools read-only, only the folders the code writes are writable, never the whole state or policy.json', () => {
  assert.match(host, /source: \.\/runtime\/data\/shared\/tools\n\s+target: \/srv\/bellteam\/shared\/tools\n\s+read_only: true/u)
  for (const path of ['auth-mediation/run-sockets']) assert.match(host, new RegExp(`target: /srv/bellteam/shared/tools/${path}\\n\\s+bind:`, 'u'))
  for (const path of ['run-state', 'run-host-control']) assert.match(host, new RegExp(`target: /srv/bellteam/state/auth-mediation/${path}\\n[\\s\\S]*?subpath: state/auth-mediation/${path}\\n`, 'u'))
  assert.ok(!/auth-mediation\/runs/u.test(host.replace(/^#.*$/gmu, '')), 'runs/ is made by the relay on its first run: no separate bind that would need it at start')
  assert.ok(!/subpath: state\n/u.test(host) && !/target: \/srv\/bellteam(\/state)?\n/u.test(host), 'neither the data root nor the whole state is mounted')
  assert.match(host, /\/run\/bellteam-server:uid=1001,gid=1001,mode=0700/u)
})

test('the prepare step creates exactly the two state folders, as 1001, and the host waits for it', () => {
  assert.match(prepare, /user: "1001:1001"/u)
  assert.match(prepare, /'run-state', 'run-host-control'/u)
  assert.match(prepare, /mode: 0o700/u)
  assert.match(host, /run-host-prepare:\n\s+condition: service_completed_successfully/u)
})
