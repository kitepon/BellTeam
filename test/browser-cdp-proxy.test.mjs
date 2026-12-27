import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { connectClient, fakeChromium, startStack } from './fixtures/browser/cdp-harness.mjs'

const stack = (t, options = {}) => { const chrome = fakeChromium(); return startStack(t, { cdp: chrome.serve, ...options }).then(s => ({ ...s, chrome })) }
const settled = async check => { for (let i = 0; i < 200 && !check(); i++) await new Promise(r => setTimeout(r, 25)); assert.ok(check()) }

test('pc-refuse owner profile, external engine, unnamed seat and full capacity are refused before the upgrade and hold nothing', async t => {
  const refused = (url, botId) => connectClient(url, botId).then(() => assert.fail('upgraded'), err => err.status)
  const owner = await stack(t, { settings: { profileMode: 'owner' } })
  assert.equal(await refused(owner.url, 'bot-a'), 403)
  assert.equal(await refused(owner.url, null), 403)
  const external = await stack(t, { settings: { engine: 'external' } })
  assert.equal(await refused(external.url, 'bot-a'), 409)
  const full = await stack(t, { settings: { maxConcurrentSessions: 1 } })
  await full.connect('bot-a')
  assert.equal(await refused(full.url, 'bot-b'), 429)
  await full.connect('bot-a') // joining a held slot adds no unit
  assert.deepEqual([owner.calls.ensure, external.calls.ensure], [[], []])
  assert.ok(!full.calls.ensure.includes('seat-bot-b'))
})

test('pc-open pc-client-close a connection opens its slot with one blank page; closing closes its own tabs and releases the slot (pc-slot-release)', async t => {
  const s = await stack(t)
  const client = await s.connect('bot-a')
  const { targetId } = await client.send('Target.createTarget', { url: 'https://example.org/' })
  assert.deepEqual(s.chrome.pages('seat-bot-a').map(p => p.url), ['about:blank', 'https://example.org/'])
  client.close()
  await settled(() => s.calls.release.includes('seat-bot-a'))
  assert.ok(!s.chrome.slot('seat-bot-a').targets.has(targetId))
})

test('pc-client-close Browser.close closes only own tabs and ends the connection', async t => {
  const s = await stack(t, { settings: { profileMode: 'shared' } })
  const a = await s.connect('bot-a'), b = await s.connect('bot-b')
  const mine = await a.send('Target.createTarget', { url: 'https://a.example/' })
  const theirs = await b.send('Target.createTarget', { url: 'https://b.example/' })
  assert.deepEqual((await a.send('Target.getTargets')).targetInfos.map(i => i.targetId), [mine.targetId])
  await assert.rejects(a.send('Target.closeTarget', { targetId: theirs.targetId }), /not a target of this connection/u)
  await assert.rejects(a.send('Target.attachToTarget', { targetId: theirs.targetId }), /not a target/u)
  await a.send('Browser.close')
  await a.closed
  const left = s.chrome.pages('shared').map(p => p.url)
  assert.deepEqual(left, ['about:blank', 'https://b.example/'])
  assert.deepEqual(s.calls.release, [])
})

test('pc-filter forbidden methods, URLs, drag files and unknown sessions are refused and never reach Chromium', async t => {
  const s = await stack(t)
  const c = await s.connect('bot-a')
  const { targetId } = await c.send('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await c.send('Target.attachToTarget', { targetId })
  const before = s.chrome.slot('seat-bot-a').commands.length
  for (const [method, params, session] of [
    ['Storage.getCookies'], ['Network.getAllCookies', {}, sessionId], ['Fetch.enable', {}, sessionId], ['Browser.setDownloadBehavior'],
    ['Page.navigate', { url: 'file:///etc/passwd' }, sessionId], ['Target.createTarget', { url: 'file:///etc/passwd' }],
    ['Input.dispatchDragEvent', { data: { files: ['/etc/passwd'] } }, sessionId], ['Runtime.evaluate', { expression: '1' }, 'S-other'],
    ['Target.detachFromTarget', { sessionId: 'S-other' }],
    ['Network.emulateNetworkConditionsByRule', { matchedNetworkConditions: [{ urlPattern: 'https://a.example/*' }] }, sessionId],
  ]) await assert.rejects(c.send(method, params, session), /browser-cdp/u, method)
  assert.deepEqual(await c.send('Audits.enable', {}, sessionId), {})
  assert.deepEqual(await c.send('Target.getBrowserContexts'), { browserContextIds: [] })
  assert.equal(s.chrome.slot('seat-bot-a').commands.length, before)
})

test('pc-filter setFileInputFiles stages workspace files only', async t => {
  const project = await mkdtemp(join(tmpdir(), 'bellteam-cdp-project-'))
  t.after(() => rm(project, { recursive: true, force: true }))
  await mkdir(join(project, 'out'))
  await writeFile(join(project, 'out/a.txt'), 'hello')
  const s = await stack(t, { bots: new Map([['bot-a', { id: 'bot-a', project }]]) })
  const c = await s.connect('bot-a')
  const { targetId } = await c.send('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await c.send('Target.attachToTarget', { targetId })
  await c.send('DOM.setFileInputFiles', { files: ['out/a.txt'], backendNodeId: 1 }, sessionId)
  assert.deepEqual(s.calls.stage, [{ slot: 'seat-bot-a', name: 'a.txt', body: 'hello' }])
  assert.deepEqual(s.chrome.slot('seat-bot-a').commands.at(-1).params.files, ['/staged/a.txt'])
  await assert.rejects(c.send('DOM.setFileInputFiles', { files: ['/etc/passwd'], backendNodeId: 1 }, sessionId), /BROWSER_FILE_PATH_FORBIDDEN/u)
})

test('pc-open-fail a slot that cannot start answers with the reason and keeps no hold', async t => {
  const chrome = fakeChromium()
  let broken = true
  const s = await startStack(t, { cdp: (slot, req, socket, head) => broken ? socket.destroy() : chrome.serve(slot, req, socket, head), settings: { maxConcurrentSessions: 1 } })
  await assert.rejects(s.connect('bot-a'))
  broken = false
  await s.connect('bot-b')
})

test('pc-idle a connection with no client command for idleTimeoutSec is closed and its slot released', async t => {
  const s = await stack(t, { settings: { idleTimeoutSec: 30 } })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const c = await s.connect('bot-a')
  await c.send('Browser.getVersion')
  t.mock.timers.tick(30_000)
  t.mock.timers.reset()
  await c.closed
  await settled(() => s.calls.release.includes('seat-bot-a'))
})

test('pc-upstream-closed losing the CDP link closes the client', async t => {
  const s = await stack(t)
  const c = await s.connect('bot-a')
  for (const link of [...s.chrome.slot('seat-bot-a').links]) link.close()
  await c.closed
})

test('pc-slot-kept pc-keeper-close the slot stays while a connection or a session uses it, and no blank page piles up', async t => {
  const s = await stack(t)
  const session = await s.browser.openSession({ actorKind: 'bot', botId: 'bot-a', url: 'https://example.org/' })
  const c = await s.connect('bot-a')
  c.close()
  await settled(() => s.chrome.pages('seat-bot-a').length === 1)
  const again = await s.connect('bot-a')
  await s.browser.closeSession({ actorKind: 'bot', botId: 'bot-a', sessionId: session.sessionId })
  assert.deepEqual(s.calls.release, [])
  again.close()
  await settled(() => s.calls.release.includes('seat-bot-a'))
})

test('pc-evict a session open that needs room closes the least recently used P-CDP-only slot and releases it', async t => {
  const s = await stack(t, { settings: { maxConcurrentSessions: 1 } })
  const c = await s.connect('bot-a')
  await s.browser.openSession({ actorKind: 'bot', botId: 'bot-b', url: 'https://example.org/' })
  await c.closed
  assert.deepEqual(s.calls.release, ['seat-bot-a'])
})
