import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { access, readdir } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { renderFeatureMap } from '../scripts/render-feature-map.mjs'
import { loadModuleManifests, resolveFileOwners } from '../scripts/who-owns.mjs'
import { validateStateful } from '../scripts/validate-stateful-tables.mjs'

test('個別の接続を本体図と外部接点へ一度ずつ合成し、正本へ辿れる', () => {
  const modules = {
    ui: { title: '画面', owner: 'A', external: false, provides: [], uses: [{ module: 'core', port: 'read' }] },
    core: { title: '本体', owner: 'B', external: false, provides: ['read'], uses: [{ module: 'native', port: 'run' }] },
    native: { title: '外部', owner: 'C', external: true, provides: ['run'], uses: [] },
  }
  const first = renderFeatureMap(modules)
  assert.equal(first.split('m_ui -->|"read"| m_core').length, 2)
  assert.equal(first.split('m_core -->|"run"| m_native').length, 2)
  assert.ok(first.includes('(modules/core/README.md)'))
  modules.core.title = '変更後の本体'
  const next = renderFeatureMap(modules)
  assert.ok(next.includes('変更後の本体'))
  assert.equal(next.includes('[本体]'), false)
})

test('接続先のない図を完成図として出力しない', () => {
  assert.throws(() => renderFeatureMap({ ui: { title: '画面', owner: 'A', provides: [], uses: [{ module: 'missing', port: 'read' }] } }), /Unknown connection: ui -> missing:read/u)
})

async function walkFiles(dir) {
  const entries = await readdir(dir, { withFileTypes: true })
  const files = []
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) files.push(...await walkFiles(full))
    else if (entry.isFile()) files.push(full)
  }
  return files
}

test('src/** と docs/architecture/modules/<mod>/** の全ファイルが所有者に解決され（NO OWNER = 0）、module.json 記載パスが実在する', async () => {
  const repoRoot = fileURLToPath(new URL('..', import.meta.url))
  const manifests = await loadModuleManifests(repoRoot)

  // Individual module design pages resolve automatically to their enclosing module folder's module.json.
  const docOwners = resolveFileOwners('docs/architecture/modules/execution/seat-approvals.md', manifests)
  assert.equal(docOwners.length, 1)
  assert.equal(docOwners[0].module, 'execution')

  // Every tracked file has an owner (night cleanup 2026-12-11: the check used to cover only src/ and module docs).
  const checkedFiles = execFileSync('git', ['ls-files'], { cwd: repoRoot, encoding: 'utf8' }).split('\n').filter(Boolean)
  const unowned = checkedFiles.filter(file => resolveFileOwners(file, manifests).length === 0)
  assert.deepEqual(unowned, [])

  const missing = []
  for (const [mod, manifest] of Object.entries(manifests)) {
    for (const listed of [...(manifest.source ?? []), ...(manifest.parentSource ?? [])]) {
      try { await access(join(repoRoot, listed.replace(/\/+$/u, ''))) }
      catch { missing.push(`${mod}:${listed}`) }
    }
  }
  assert.deepEqual(missing, [])
})

test('"stateful" を宣言する全 module が単一の状態表・有限な脱出行・Test ID の 1 対 1 対応を満たす', async () => {
  const repoRoot = fileURLToPath(new URL('..', import.meta.url))
  assert.deepEqual(await validateStateful(repoRoot), [])
})
