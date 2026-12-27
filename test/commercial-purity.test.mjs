import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { mergeProducts } from '../src/harness-entries.mjs'

// MI-01(c): the image carries commercial standard products only; host-only tools come from the optional overlay.
test('config/harness-products.json names no internal product, and an absent overlay leaves it as it is', async () => {
  const text = await readFile(new URL('../config/harness-products.json', import.meta.url), 'utf8')
  assert.doesNotMatch(text, /xarticle|typesafe|caveat|notebooklm|internal-extras|shared\/tools/iu)
  const products = JSON.parse(text)
  assert.deepEqual(products.map(item => item.product), ['lattice', 'kitetab', 'throughline', 'rtk', 'approval-box', 'aiterm', 'ratchet'])
  assert.deepEqual(mergeProducts(products, null), products)
})
