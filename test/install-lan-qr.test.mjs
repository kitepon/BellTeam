import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const installScript = readFileSync(new URL('../distribution/server/install.sh', import.meta.url), 'utf8')
const match = installScript.match(/# BELLTEAM_INSTALL_LAN_OUTPUT_START\n([\s\S]*?)# BELLTEAM_INSTALL_LAN_OUTPUT_END/)
assert.ok(match, 'LAN output block must exist in distribution/server/install.sh')
const snippet = `set -eu\nport="\${TEST_PORT:-18891}"\n${match[1]}`

function runSnippet(env = {}) {
  return execFileSync('sh', ['-c', snippet], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, ...env },
  })
}

test('install.sh LAN出力: BELLTEAM_INSTALL_LAN_IP指定時に候補URLを出し、qrencode・TTY無しでもexit 0で完了行を保つ', () => {
  const out = runSnippet({
    PATH: '/usr/bin:/bin',
    BELLTEAM_INSTALL_LAN_IP: '192.168.1.50',
  })
  assert.match(out, /LANアドレスの18891番へ接続できます。/)
  assert.match(out, /このマシンのLAN接続先候補: http:\/\/192\.168\.1\.50:18891/)
  assert.doesNotMatch(out, /下のQRコードも使えます/)
})

test('install.sh LAN出力: BELLTEAM_INSTALL_QR=0はqrencodeがあってもQRを出さず、=1はQRを出す', t => {
  const dir = mkdtempSync(join(tmpdir(), 'bellteam-install-qr-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const fakeQr = join(dir, 'qrencode')
  writeFileSync(fakeQr, '#!/bin/sh\nprintf "FAKE-QR:%s\\n" "$*"\n')
  chmodSync(fakeQr, 0o755)
  const pathWithQr = `${dir}:/usr/bin:/bin`

  const disabled = runSnippet({
    PATH: pathWithQr,
    BELLTEAM_INSTALL_LAN_IP: '192.168.1.50',
    BELLTEAM_INSTALL_QR: '0',
  })
  assert.match(disabled, /このマシンのLAN接続先候補: http:\/\/192\.168\.1\.50:18891/)
  assert.doesNotMatch(disabled, /FAKE-QR:/)

  const enabled = runSnippet({
    PATH: pathWithQr,
    BELLTEAM_INSTALL_LAN_IP: '192.168.1.50',
    BELLTEAM_INSTALL_QR: '1',
  })
  assert.match(enabled, /下のQRコードも使えます（http:\/\/192\.168\.1\.50:18891）:/)
  assert.match(enabled, /FAKE-QR:-t ANSIUTF8 http:\/\/192\.168\.1\.50:18891/)
})

test('install.sh LAN出力: 不正IP・loopback・link-local(169.254.*)は候補URLを出さず正常終了する', () => {
  for (const invalid of ['1.2.3.4abc', '127.0.0.1', '0.0.0.0', '169.254.10.20', '999.1.2.3', '192.168.1', '192.168.1.2.3']) {
    const out = runSnippet({
      PATH: '/usr/bin:/bin',
      BELLTEAM_INSTALL_LAN_IP: invalid,
      BELLTEAM_INSTALL_QR: '1',
    })
    assert.match(out, /LANアドレスの18891番へ接続できます。/, invalid)
    assert.doesNotMatch(out, /このマシンのLAN接続先候補:/, invalid)
  }
})
