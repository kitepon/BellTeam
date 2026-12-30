import assert from 'node:assert/strict'
import test from 'node:test'
import { createCdpSidecarDriver } from '../src/browser/drivers.mjs'
import { chromiumRelay, fakeChromium, findChromium, startChromium, startStack } from './fixtures/browser/cdp-harness.mjs'

const OPT_OUT = 'kitepon_analytics_optout'
const sidecar = async (t, cdp) => {
  const { endpoint } = await startStack(t, { cdp })
  return async slot => {
    const driver = await createCdpSidecarDriver({ sidecarEndpoint: endpoint, profileSlot: slot })
    t.after(() => driver.close())
    return driver
  }
}

test('optout-slots Bot profiles and the UX audit context get the kitepon.dev opt-out before their first page, the owner profile never', async t => {
  const chrome = fakeChromium()
  const open = await sidecar(t, chrome.serve)
  for (const slot of ['seat-bot-a', 'shared', 'owner', 'gemini-bot-a']) await (await open(slot)).createTab('https://kitepon.dev/')
  for (const slot of ['seat-bot-a', 'shared']) {
    const methods = chrome.slot(slot).commands.map(c => c.method)
    assert.ok(methods.includes('Storage.setCookies') && methods.indexOf('Storage.setCookies') < methods.indexOf('Target.createTarget'), slot)
  }
  for (const slot of ['owner', 'gemini-bot-a']) assert.ok(!chrome.slot(slot).commands.some(c => c.method === 'Storage.setCookies'), slot)
  await (await open('owner')).createIsolatedTab()
  const set = chrome.slot('owner').commands.filter(c => c.method === 'Storage.setCookies')
  assert.equal(set.length, 1)
  assert.ok(set[0].params.browserContextId, 'the audit context only, never the owner default context')
})

const binary = findChromium()
test('optout-real Chromium holds the cookie for kitepon.dev and its subdomains', { skip: !binary }, async t => {
  const open = await sidecar(t, chromiumRelay(await startChromium(t, binary)))
  const driver = await open('seat-bot-a')
  const { targetId } = await driver.createTab('about:blank')
  const { cookies } = await (await driver.cdpForTarget(targetId)).send('Network.getCookies', { urls: ['https://kitepon.dev/', 'https://lattice.kitepon.dev/x'] })
  assert.deepEqual(cookies.map(c => [c.name, c.value, c.domain]), [[OPT_OUT, '1', '.kitepon.dev']])
  const { targetId: audit } = await driver.createIsolatedTab()
  const isolated = await (await driver.cdpForTarget(audit)).send('Network.getCookies', { urls: ['https://kitepon.dev/'] })
  assert.deepEqual(isolated.cookies.map(c => c.name), [OPT_OUT])
})
