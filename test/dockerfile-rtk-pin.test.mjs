import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

// SEC-170: the RTK install step verifies a recorded sha256 of the pinned Release archive; it never pipes a third-party script into sh.
const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8')
const run = /^RUN set -eu; arch=\$\{TARGETARCH[\s\S]*?grep -F "\$\{RTK_VERSION#v\}"$/mu.exec(dockerfile.replace(/\\\n/gu, ' \\\n'))?.[0]
const script = run?.replace(/^RUN /u, '').replace(/ \\\n/gu, '\n')

test('the Dockerfile pins RTK by sha256 and does not execute a remote script', () => {
  assert.ok(script, 'RTK RUN step found')
  assert.doesNotMatch(dockerfile, /rtk-ai\/rtk\/[^\s]*install\.sh/u)
  assert.doesNotMatch(dockerfile, /curl[^\n]*\|\s*(?:sh|bash)/u)
  for (const name of ['RTK_SHA256_AMD64', 'RTK_SHA256_ARM64']) assert.match(dockerfile, new RegExp(`ARG ${name}=[0-9a-f]{64}$`, 'mu'))
})

function install(shaOverride) {
  const dir = mkdtempSync(join(tmpdir(), 'rtk-pin-')), bin = join(dir, 'bin'), dest = join(dir, 'dest')
  mkdirSync(bin); mkdirSync(dest)
  writeFileSync(join(dir, 'rtk'), '#!/bin/sh\necho "rtk 1.2.1"\n'); chmodSync(join(dir, 'rtk'), 0o755)
  execFileSync('tar', ['-czf', join(dir, 'fixture.tar.gz'), '-C', dir, 'rtk'])
  const sha = createHash('sha256').update(readFileSync(join(dir, 'fixture.tar.gz'))).digest('hex')
  // The stub curl serves the fixture archive instead of the network; only the download is faked.
  writeFileSync(join(bin, 'curl'), `#!/bin/sh\nwhile [ "$1" != -o ]; do shift; done; cp "${join(dir, 'fixture.tar.gz')}" "$2"\n`); chmodSync(join(bin, 'curl'), 0o755)
  const alter = s => (s[0] === '0' ? '1' : '0') + s.slice(1)
  const result = spawnSync('sh', ['-c', script], { env: { PATH: `${bin}:${dest}:${process.env.PATH}`, TARGETARCH: 'amd64', RTK_VERSION: 'v1.2.1', RTK_INSTALL_DIR: dest,
    RTK_SHA256_AMD64: shaOverride ? alter(sha) : sha, RTK_SHA256_ARM64: sha }, encoding: 'utf8' })
  return { result, installed: spawnSync(join(dest, 'rtk'), { encoding: 'utf8' }) }
}

test('normal: the recorded sha256 matches, rtk is installed and reports 1.2.1', () => {
  const { result, installed } = install(false)
  assert.equal(result.status, 0, result.stderr)
  assert.match(installed.stdout, /rtk 1\.2\.1/u)
})

test('boundary: a 1-character altered sha256 fails the step and installs nothing', () => {
  const { result, installed } = install(true)
  assert.notEqual(result.status, 0)
  assert.notEqual(installed.status, 0)
})
