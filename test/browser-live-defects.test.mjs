import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { waitForConditionExpression } from '../src/browser/ax-snapshot.mjs'
import { createCdpSidecarDriver } from '../src/browser/drivers.mjs'
import { allocateBotDownloadPath, localRunFor, readBotDownloadChunk } from '../src/browser/file-transfer.mjs'
import { acceptWebSocketUpgrade } from '../src/browser/ws-protocol.mjs'

// Live defects of #4476 found on main-server 2026-12-19 (chart browser-per-seat-isolation-20261219 t6).

test('lv-uid-never-reused: a removed element keeps a dead uid and a new element gets a new one (live: second click hit another element)', async t => {
  let nodes = [101, 102, 103]
  const server = createServer((req, res) => {
    req.resume()
    req.on('end', () => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ wsEndpoint: 'ws://sidecar/v1/cdp/seat-bot-a' })) })
  })
  server.on('upgrade', (req, socket, head) => {
    const conn = acceptWebSocketUpgrade(req, socket, head)
    conn.on('message', raw => {
      const msg = JSON.parse(raw)
      if (msg.method === 'Target.createTarget') return conn.send({ id: msg.id, result: { targetId: 'T1' } })
      if (msg.method === 'Target.attachToTarget') return conn.send({ id: msg.id, result: { sessionId: 'S1' } })
      if (msg.method === 'Runtime.evaluate') return conn.send({ id: msg.id, result: { result: { value: { url: 'u', title: 't', text: '', interactive: [] } } } })
      if (msg.method === 'Accessibility.getFullAXTree') return conn.send({ id: msg.id, result: { nodes: nodes.map(n => ({ backendDOMNodeId: n, role: { value: 'button' }, name: { value: 'b' + n }, properties: [] })) } })
      if (msg.method === 'DOM.getBoxModel') return conn.send({ id: msg.id, result: { model: { content: [10, 10, 90, 10, 90, 30, 10, 30] } } })
      conn.send({ id: msg.id, result: {} })
    })
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  t.after(() => { server.closeAllConnections?.(); server.close() })
  const driver = await createCdpSidecarDriver({ sidecarEndpoint: `http://127.0.0.1:${server.address().port}`, profileSlot: 'seat-bot-a' })
  t.after(() => driver.close())
  await driver.createTab('https://example.test/')

  const first = await driver.snapshot('T1')
  assert.deepEqual(first.interactive.map(i => [i.uid, i.text]), [['e1', 'b101'], ['e2', 'b102'], ['e3', 'b103']])
  nodes = [102, 103, 104] // button 101 was removed, 104 appeared
  const second = await driver.snapshot('T1')
  assert.deepEqual(second.interactive.map(i => [i.uid, i.text]), [['e2', 'b102'], ['e3', 'b103'], ['e4', 'b104']])
  await assert.rejects(driver.interact('T1', { action: 'click', uid: 'e1' }), { code: 'BROWSER_UID_STALE', status: 409 })
  await driver.interact('T1', { action: 'click', uid: 'e2' })
})

test('lv-wait-visible-hidden-text: text that exists only inside a display:none descendant is not visible', () => {
  const hiddenInside = { getClientRects: () => [1], getAttribute: () => '', innerText: 'Loading...', textContent: 'Loading... Hello World!' } // shown ancestor, hidden #finish child
  const document = { body: { innerText: 'Loading...' }, querySelectorAll: sel => (sel === '*' ? [] : [hiddenInside]) }
  const run = state => new Function('document', 'getComputedStyle', 'return ' + waitForConditionExpression({ texts: ['Hello World!'], state }))(document, () => ({ visibility: 'visible' }))
  assert.equal(run('visible').satisfied, false)
  assert.equal(run('gone').satisfied, true)
  hiddenInside.innerText = 'Hello World!'
  assert.equal(run('visible').satisfied, true)
})

test('lv-download-via-seat-runner: every workspace read and write of a download goes through the seat runner, never the Body itself', async t => {
  const base = await mkdtemp(join(tmpdir(), 'bt-dl-run-'))
  t.after(async () => { await chmod(base, 0o755).catch(() => {}); await rm(base, { recursive: true, force: true }) })
  const project = join(base, 'bots', 'bot-s')
  await mkdir(project, { recursive: true })
  const bots = new Map([['bot-s', { id: 'bot-s', project }]])
  bots.refresh = async () => {}
  const calls = []
  const runFor = p => { const run = localRunFor(p); return (command, args, options) => { calls.push([p, command]); return run(command, args, options) } }
  const alloc = await allocateBotDownloadPath(bots, 'bot-s', { fileName: 'clip.mp4' }, runFor)
  assert.equal(alloc.relativePath, 'work/downloads/clip.mp4')
  await alloc.write(Buffer.from('MP4_BYTES'))
  assert.equal(await readFile(alloc.destPath, 'utf8'), 'MP4_BYTES')
  const again = await allocateBotDownloadPath(bots, 'bot-s', { fileName: 'clip.mp4' }, runFor)
  assert.equal(again.relativePath, 'work/downloads/clip (1).mp4')
  await assert.rejects(alloc.write(Buffer.from('X')), { code: 'BROWSER_FILE_TRANSFER_FAILED' }) // noclobber: an existing file is never overwritten
  assert.equal(await readFile(alloc.destPath, 'utf8'), 'MP4_BYTES')
  const chunk = await readBotDownloadChunk(bots, 'bot-s', { relativePath: alloc.relativePath, offset: 4, maxBytes: 1024 }, runFor)
  assert.deepEqual([Buffer.from(chunk.base64, 'base64').toString(), chunk.nextOffset, chunk.totalBytes, chunk.eof], ['BYTES', 9, 9, true])
  assert.ok(calls.length >= 5 && calls.every(([p]) => p === project), 'all runs are bound to the seat project')
})
