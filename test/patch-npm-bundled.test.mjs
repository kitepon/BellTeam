import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const script = new URL('../scripts/patch-npm-bundled.sh', import.meta.url).pathname
const semver = join(process.execPath, '../../lib/node_modules/npm/node_modules/semver')

// Offline check of the guard: copies at or above the pin are left alone and the script needs no network.
test('patch-npm-bundled leaves bundled copies that are already at the pinned versions', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-npm-patch-'))
  for (const [name, version] of [['glob', '15.0.2'], ['minimatch', '11.0.11'], ['tar', '7.5.24'], ['postcss-selector-parser', '7.1.8']]) {
    await mkdir(join(root, 'node_modules', name), { recursive: true })
    await writeFile(join(root, 'node_modules', name, 'package.json'), JSON.stringify({ name, version }))
  }
  try { await symlink(semver, join(root, 'node_modules/semver')) } catch { return t.skip('npm semver not found next to node') }
  const out = execFileSync('sh', [script], { env: { ...process.env, NPM_ROOT: root, GLOB_VERSION: '15.0.2', MINIMATCH_VERSION: '11.0.11', TAR_VERSION: '7.5.24', POSTCSS_SELECTOR_PARSER_VERSION: '7.1.8' }, encoding: 'utf8' })
  assert.match(out, /already current/u)
  assert.throws(() => execFileSync('sh', [script], { env: { ...process.env, NPM_ROOT: root }, stdio: 'pipe' }))
})
