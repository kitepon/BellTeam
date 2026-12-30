import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { VENDOR_SOCKET } from '../src/auth-mediation/vendor-contract.mjs'

const compose = readFileSync(new URL('../distribution/server/compose.vendor-host.yaml', import.meta.url), 'utf8')
const service = name => new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  \\S|^\\S|(?![\\s\\S]))`, 'mu').exec(compose)?.[1] ?? ''
const host = service('vendor-host'), prepare = service('vendor-host-prepare')

test('vendor host service: the body is untouched, one mount that holds the socket, its own entrypoint', () => {
  assert.ok(!/^  bellteam:/mu.test(compose))
  assert.match(host, /user: "0:0"/u)
  assert.match(host, /cap_drop: \[ALL\]\n\s+cap_add: \[NET_ADMIN, SETUID, SETGID, SETPCAP\]/u)
  assert.match(host, /no-new-privileges:true/u)
  assert.match(host, /read_only: true/u)
  assert.match(host, /disable_ipv6: "1"/u)
  assert.match(host, /vendor-host-start\.sh/u)
  assert.equal(host.match(/- type: (volume|bind)/gu).length, 1)
  assert.ok(VENDOR_SOCKET.startsWith('/srv/bellteam/state/auth-mediation/vendor-socket/'))
  assert.match(host, /subpath: state\/auth-mediation\/vendor-socket\n/u)
  assert.ok(!/container_name:|ports:|privileged:|network_mode:|group_add:/u.test(compose))
  assert.match(prepare, /chmodSync\(dir, 0o770\)/u)
})

test('packaged server: every /app file a compose service starts is in the build context', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vendor-package-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const output = join(dir, 'context')
  const packed = spawnSync(process.execPath, ['scripts/package-server.mjs', output], { encoding: 'utf8' })
  assert.equal(packed.status, 0, packed.stderr)
  const paths = readdirSync(output).filter(name => /^compose.*\.yaml$/u.test(name))
    .flatMap(name => [...readFileSync(join(output, name), 'utf8').matchAll(/["' ]\/app\/([\w./-]+\.(?:sh|mjs|py))/gu)].map(match => match[1]))
  assert.ok(paths.includes('scripts/auth-mediation/vendor-host-start.sh'))
  for (const path of paths) assert.ok(existsSync(join(output, path)), path)
})

test('start script: a failed rule exits before anything runs; all rules pass, then 1003:1001 with no capability', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vendor-start-')), log = join(dir, 'log')
  t.after(() => rm(dir, { recursive: true, force: true }))
  for (const name of ['iptables', 'ip6tables', 'setpriv']) {
    await writeFile(join(dir, name), `#!/bin/sh\necho "${name} $*" >> "${log}"\ncase "$*" in *"$STUB_FAIL"*) exit 1;; esac\n`)
    await chmod(join(dir, name), 0o755)
  }
  const run = fail => spawnSync('sh', ['scripts/auth-mediation/vendor-host-start.sh'], { env: { PATH: `${dir}:/usr/bin:/bin`, STUB_FAIL: fail } })
  assert.notEqual(run('192.168.0.0/16').status, 0)
  assert.ok(!(await readFile(log, 'utf8')).includes('setpriv'))
  await rm(log)
  assert.equal(run('no-such-rule').status, 0)
  const lines = (await readFile(log, 'utf8')).trim().split('\n')
  const at = text => lines.findIndex(line => line.includes(text))
  assert.ok(at('-d 192.168.0.0/16 -j REJECT') < at('--dport 443 -j ACCEPT') && at('--dport 443 -j ACCEPT') < at('-A OUTPUT -j REJECT'))
  assert.match(lines.at(-1), /^setpriv --reuid=1003 --regid=1001 --clear-groups --bounding-set=-all .*--no-new-privs node \/app\/src\/auth-mediation-vendorhost\.mjs$/u)
})
