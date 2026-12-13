import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const conf = new URL('../config/ssh/90-bellteam-timeout.conf', import.meta.url)

test('the Dockerfile installs the seat ssh timeout defaults into ssh_config.d', async () => {
  const dockerfile = await readFile(new URL('../Dockerfile', import.meta.url), 'utf8')
  assert.match(dockerfile, /^RUN install -D -o root -g root -m 0644 config\/ssh\/90-bellteam-timeout\.conf \/etc\/ssh\/ssh_config\.d\/90-bellteam-timeout\.conf$/mu)
})

test('the ssh defaults set the three timeouts and never StdinNull', async () => {
  const text = await readFile(conf, 'utf8')
  const keys = Object.fromEntries(text.split('\n').filter(l => /^\s+\w/u.test(l)).map(l => l.trim().split(/\s+/u)))
  assert.deepEqual(keys, { ConnectTimeout: '10', ServerAliveInterval: '15', ServerAliveCountMax: '2' })
  assert.doesNotMatch(text.replace(/^#.*$/gmu, ''), /StdinNull/iu)
})

test('ssh -G resolves the three timeouts from the file', { skip: spawnSync('ssh', ['-V']).error ? 'no ssh client' : false }, () => {
  const out = spawnSync('ssh', ['-G', '-F', conf.pathname, 'example.invalid'], { encoding: 'utf8' }).stdout
  assert.match(out, /^connecttimeout 10$/mu)
  assert.match(out, /^serveraliveinterval 15$/mu)
  assert.match(out, /^serveralivecountmax 2$/mu)
  assert.match(out, /^stdinnull no$/mu)
})
