import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { renderFeatureMap } from '../scripts/render-feature-map.mjs'

test('workspace / browser / chrome-ops を含む全 module.json の接続が整合し feature-map.md と一致する', async () => {
  const root = fileURLToPath(new URL('../docs/architecture', import.meta.url))
  const entries = await readdir(join(root, 'modules'), { withFileTypes: true })
  const modules = Object.fromEntries(await Promise.all(entries.filter(entry => entry.isDirectory()).map(async entry =>
    [entry.name, JSON.parse(await readFile(join(root, 'modules', entry.name, 'module.json'), 'utf8'))])))
  assert.ok(modules.workspace, 'workspace module exists')
  assert.ok(modules.browser, 'browser module exists')
  assert.ok(modules['chrome-ops'], 'chrome-ops external product module exists')
  const rendered = renderFeatureMap(modules)
  const current = await readFile(join(root, 'feature-map.md'), 'utf8')
  assert.equal(current, rendered)
})
