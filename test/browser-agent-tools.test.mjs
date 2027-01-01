import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { parseKeyCombo } from '../src/browser/ax-snapshot.mjs'
import { createCdpSidecarDriver } from '../src/browser/drivers.mjs'
import { EXIT_WITH_LAUNCHER, FAKE_XVFB } from './fixtures/browser/cdp-harness.mjs'
import { createBrowserService } from '../src/browser/engine.mjs'
import { allocateBotDownloadPath, decodeInlineUploadPayload, MAX_INLINE_UPLOAD_BYTES, readBotDownloadChunk } from '../src/browser/file-transfer.mjs'
import { browserTools, callBrowserTool } from '../src/browser/mcp.mjs'
import { acceptWebSocketUpgrade } from '../src/browser/ws-protocol.mjs'

const root = new URL('..', import.meta.url).pathname
const freePort = () => new Promise(resolve => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) }) })

// Shipped tool text reaches every installation: it names no internal host.
test('up-inline-cap dl-collect-ok tool texts name no internal host', () => {
  assert.doesNotMatch(JSON.stringify(browserTools), /\bfox\b/iu)
})

test('parseKeyCombo maps modifiers, letters, digits, and special keys cleanly', () => {
  assert.deepEqual(parseKeyCombo('Enter'), { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers: 0, text: '\r' })
  assert.deepEqual(parseKeyCombo('Control+A'), { key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 })
  assert.deepEqual(parseKeyCombo('Shift+Tab'), { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, modifiers: 8 })
})

test('AX-tree uid snapshot, focus emulation, hover, drag, controlled fill, stale uid error, and waitFor work over CDP', async t => {
  const log = []
  let waitReady = false
  const server = createServer((req, res) => {
    req.resume()
    req.on('end', () => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ wsEndpoint: 'ws://sidecar/v1/cdp/seat-bot-a' })) })
  })
  server.on('upgrade', (req, socket, head) => {
    const conn = acceptWebSocketUpgrade(req, socket, head)
    conn.on('message', raw => {
      const msg = JSON.parse(raw)
      log.push(msg)
      if (msg.method === 'Target.createTarget') return conn.send({ id: msg.id, result: { targetId: 'T1' } })
      if (msg.method === 'Target.attachToTarget') return conn.send({ id: msg.id, result: { sessionId: 'S1' } })
      if (msg.method === 'Runtime.evaluate') {
        if (String(msg.params?.expression).includes('satisfied')) {
          return conn.send({ id: msg.id, result: { result: { value: { satisfied: waitReady, matchedBy: waitReady ? 'Render complete' : null } } } })
        }
        return conn.send({ id: msg.id, result: { result: { value: { url: 'https://flow.google.com/', title: 'Flow', text: 'Shadow prompt box', totalInteractive: 0, interactive: [] } } } })
      }
      if (msg.method === 'Accessibility.getFullAXTree') {
        return conn.send({
          id: msg.id,
          result: {
            nodes: [
              { backendDOMNodeId: 101, role: { value: 'button' }, name: { value: 'Generate video' }, properties: [] },
              { backendDOMNodeId: 102, role: { value: 'slider' }, name: { value: 'Duration' }, value: { value: '5' }, properties: [] },
              { backendDOMNodeId: 103, role: { value: 'textbox' }, name: { value: 'Secret' }, value: { value: 'hunter2' }, properties: [] },
              { backendDOMNodeId: 104, role: { value: 'textbox' }, name: { value: '' }, value: { value: 'unlabeled-secret' }, properties: [] },
              { backendDOMNodeId: 105, role: { value: 'textbox' }, name: { value: '' }, value: { value: 'plain text' }, properties: [] },
            ],
          },
        })
      }
      if (msg.method === 'DOM.getBoxModel') {
        const b = msg.params.backendNodeId
        const quad = b === 101 ? [100, 200, 200, 200, 200, 240, 100, 240]
          : b === 102 ? [300, 400, 500, 400, 500, 420, 300, 420]
            : [10, 10, 90, 10, 90, 30, 10, 30]
        return conn.send({ id: msg.id, result: { model: { content: quad } } })
      }
      if (msg.method === 'DOM.describeNode') {
        const pw = msg.params.backendNodeId === 103 || msg.params.backendNodeId === 104
        return conn.send({ id: msg.id, result: { node: { nodeName: 'INPUT', attributes: ['id', 'x', 'TYPE', pw ? 'Password' : 'text'] } } })
      }
      if (msg.method === 'DOM.resolveNode') return conn.send({ id: msg.id, result: { object: { objectId: 'obj-102' } } })
      if (msg.method === 'Runtime.callFunctionOn') return conn.send({ id: msg.id, result: { result: { value: { ok: true, kind: 'input' } } } })
      conn.send({ id: msg.id, result: {} })
    })
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  t.after(() => { server.closeAllConnections?.(); server.close() })

  const driver = await createCdpSidecarDriver({ sidecarEndpoint: `http://127.0.0.1:${server.address().port}`, profileSlot: 'seat-bot-a' })
  t.after(() => driver.close())
  await driver.createTab('https://flow.google.com/')

  assert.ok(log.some(m => m.method === 'Emulation.setFocusEmulationEnabled' && m.params.enabled === true))

  const snap = await driver.snapshot('T1', { includeBoxes: true })
  assert.equal(snap.interactive.length, 5)
  assert.deepEqual(snap.interactive[0], {
    index: 0, uid: 'e1', tag: 'button', role: 'button', type: '', text: 'Generate video', id: '', name: '', visible: true,
    box: { x: 100, y: 200, width: 100, height: 40 },
  })
  // Password values in AX tree are redacted.
  assert.equal(snap.interactive[2].value, undefined)
  assert.equal(snap.interactive[2].text, 'Secret')
  assert.equal(snap.interactive[3].value, undefined)
  assert.equal(snap.interactive[3].text, '')
  assert.ok(!JSON.stringify(snap).includes('secret'), 'no password value anywhere in the snapshot')
  assert.equal(snap.interactive[4].text, 'plain text') // non-password unlabeled textbox keeps the value fallback

  await driver.interact('T1', { action: 'hover', uid: 'e1' })
  assert.deepEqual(log.filter(m => m.method === 'Input.dispatchMouseEvent').at(-1).params, { type: 'mouseMoved', x: 150, y: 220, button: 'none' })

  await driver.interact('T1', { action: 'drag', uid: 'e2', toX: 480, toY: 410 })
  const dragEvents = log.filter(m => m.method === 'Input.dispatchMouseEvent').slice(-11)
  assert.equal(dragEvents[1].params.type, 'mousePressed')
  assert.equal(dragEvents.at(-1).params.type, 'mouseReleased')
  assert.equal(dragEvents.at(-1).params.x, 480)

  await driver.interact('T1', { action: 'fill', uid: 'e2', value: '8s prompt' })
  assert.equal(log.find(m => m.method === 'Runtime.callFunctionOn')?.params.arguments[0].value, '8s prompt')

  await assert.rejects(driver.interact('T1', { action: 'click', uid: 'e999' }), { code: 'BROWSER_UID_STALE', status: 409 })

  setTimeout(() => { waitReady = true }, 120)
  const waited = await driver.waitFor('T1', { texts: ['Render complete'], timeoutMs: 2000 })
  assert.deepEqual(waited, { ok: true, state: 'visible', matchedBy: 'Render complete' })
})

test('lv-upload-file-survives-submit up-path-forbidden up-direct-input up-chooser-intercept up-chooser-timeout dl-collect-ok dl-timeout dl-transfer-fail end-to-end upload and download over real sidecar launcher', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'sidecar-io-'))
  const uploadsDir = join(dir, 'uploads')
  const downloadsDir = join(dir, 'downloads')
  const bin = join(dir, 'bin'); mkdirSync(bin)
  writeFileSync(join(bin, 'Xvfb'), FAKE_XVFB); chmodSync(join(bin, 'Xvfb'), 0o755)

  // Fake Chromium supporting AX snapshot, direct file input, FileChooser interception, and download events.
  writeFileSync(join(bin, 'chromium'), `#!/usr/bin/env node
import { createServer } from 'node:http'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
const { acceptWebSocketUpgrade } = await import(pathToFileURL(process.env.WS_PROTOCOL).href)
const dataDir = process.argv.find(a => a.startsWith('--user-data-dir=')).slice(16)
let interceptChooser = false
let lastUploadedBytes = ''
const server = createServer((req, res) => {
  if (req.url === '/json/version') { res.end(JSON.stringify({ webSocketDebuggerUrl: 'ws://127.0.0.1:' + server.address().port + '/devtools/browser/fake' })); return }
  res.writeHead(404); res.end()
})
server.on('upgrade', (req, socket, head) => {
  const ws = acceptWebSocketUpgrade(req, socket, head)
  ws?.on('message', text => {
    const msg = JSON.parse(text)
    const reply = result => ws.send(JSON.stringify({ id: msg.id, result }))
    if (msg.method === 'Target.createTarget') return reply({ targetId: 'T1' })
    if (msg.method === 'Target.attachToTarget') return reply({ sessionId: 'S1' })
    if (msg.method === 'Runtime.evaluate') return reply({ result: { value: { url: 'https://flow.google.com/', title: 'Flow', text: lastUploadedBytes, totalInteractive: 0, interactive: [] } } })
    if (msg.method === 'Accessibility.getFullAXTree') {
      return reply({ nodes: [
        { backendDOMNodeId: 10, role: { value: 'button' }, name: { value: 'Direct Input' }, properties: [] },
        { backendDOMNodeId: 20, role: { value: 'button' }, name: { value: 'Open Chooser' }, properties: [] },
        { backendDOMNodeId: 30, role: { value: 'button' }, name: { value: 'Dead Chooser' }, properties: [] },
        { backendDOMNodeId: 40, role: { value: 'button' }, name: { value: 'Download MP4' }, properties: [] },
        { backendDOMNodeId: 41, role: { value: 'button' }, name: { value: 'Ghost Download' }, properties: [] },
      ] })
    }
    if (msg.method === 'DOM.getBoxModel') {
      const y = msg.params.backendNodeId * 10
      return reply({ model: { content: [10, y, 90, y, 90, y + 10, 10, y + 10] } })
    }
    if (msg.method === 'DOM.describeNode') {
      const isInput = msg.params.backendNodeId === 10
      return reply({ node: { nodeName: isInput ? 'INPUT' : 'BUTTON', attributes: isInput ? ['type', 'file'] : [] } })
    }
    if (msg.method === 'Page.setInterceptFileChooserDialog') { interceptChooser = Boolean(msg.params.enabled); return reply({}) }
    if (msg.method === 'Input.dispatchMouseEvent' && msg.params.type === 'mouseReleased') {
      if (interceptChooser && msg.params.y === 205) {
        ws.send(JSON.stringify({ method: 'Page.fileChooserOpened', sessionId: 'S1', params: { backendNodeId: 99, mode: 'selectSingle' } }))
      }
      if (msg.params.y === 405) {
        const guid = 'guid-' + Date.now()
        mkdirSync(process.env.DL_LAST_DIR, { recursive: true })
        writeFileSync(process.env.DL_LAST_DIR + '/' + guid, 'MP4_VIDEO_PAYLOAD')
        ws.send(JSON.stringify({ method: 'Browser.downloadWillBegin', params: { guid, frameId: 'T1', suggestedFilename: 'veo-clip.mp4', url: 'https://flow.google.com/v.mp4' } }))
        ws.send(JSON.stringify({ method: 'Browser.downloadProgress', params: { guid, state: 'completed', totalBytes: 17, receivedBytes: 17 } }))
      }
      if (msg.params.y === 415) {
        const guid = 'missing-guid'
        ws.send(JSON.stringify({ method: 'Browser.downloadWillBegin', params: { guid, frameId: 'T1', suggestedFilename: 'broken.mp4', url: 'https://flow.google.com/b.mp4' } }))
        ws.send(JSON.stringify({ method: 'Browser.downloadProgress', params: { guid, state: 'completed', totalBytes: 5, receivedBytes: 5 } }))
      }
      return reply({})
    }
    if (msg.method === 'Browser.setDownloadBehavior' && msg.params.downloadPath) {
      process.env.DL_LAST_DIR = msg.params.downloadPath
      return reply({})
    }
    if (msg.method === 'DOM.setFileInputFiles') {
      const p = msg.params.files[0]
      lastUploadedBytes = existsSync(p) ? readFileSync(p, 'utf8') : 'MISSING'
      return reply({})
    }
    reply({})
  })
})
server.listen(0, '127.0.0.1', () => writeFileSync(join(dataDir, 'DevToolsActivePort'), server.address().port + '\\n/devtools/browser/fake\\n'))
${EXIT_WITH_LAUNCHER}
`); chmodSync(join(bin, 'chromium'), 0o755)

  const port = await freePort()
  const launcher = spawn(process.execPath, [join(root, 'distribution/browser-sidecar/launcher.mjs')], {
    stdio: 'ignore',
    env: {
      PATH: bin + ':' + process.env.PATH,
      CHROMIUM_BIN: join(bin, 'chromium'),
      WS_PROTOCOL: join(root, 'src/browser/ws-protocol.mjs'),
      BELLTEAM_BROWSER_PROFILES: join(dir, 'profiles'),
      BELLTEAM_BROWSER_UPLOADS: uploadsDir,
      BELLTEAM_BROWSER_DOWNLOADS: downloadsDir,
      DL_SLOT_DIR: join(downloadsDir, 'seat-bot-bei'),
      BELLTEAM_BROWSER_SOCKET: join(dir, 'run/sidecar.sock'),
      BELLTEAM_BROWSER_LISTEN: '127.0.0.1:' + port,
      ...(process.platform === 'linux' ? {} : { BELLTEAM_BROWSER_CDP_SOURCE: '127.0.0.1' }),
    },
  })
  t.after(() => { launcher.kill('SIGKILL') })
  const endpoint = 'http://127.0.0.1:' + port
  // No deadline: a slow host is not a failure, and the runner's --test-timeout ends a hang.
  for (;;) {
    assert.equal(launcher.exitCode, null, 'the sidecar launcher exited before it was ready')
    const ok = await new Promise(resolve => { const r = request(endpoint + '/healthz', res => { res.resume(); resolve(res.statusCode === 200) }); r.on('error', () => resolve(false)); r.end() })
    if (ok) break
    await new Promise(r => setTimeout(r, 80))
  }

  const stateRoot = await mkdtemp(join(tmpdir(), 'bt-agent-io-'))
  t.after(() => rm(stateRoot, { recursive: true, force: true }))
  const beiProject = join(stateRoot, 'bots', 'bot-bei')
  const otherSecret = join(stateRoot, 'outside-secret.txt')
  await mkdir(join(beiProject, 'assets'), { recursive: true })
  await writeFile(join(beiProject, 'assets', 'frame.png'), 'PNG_REFERENCE_FRAME')
  await writeFile(otherSecret, 'TOP_SECRET')
  symlinkSync(otherSecret, join(beiProject, 'assets', 'escape.png'))

  const bots = new Map([
    ['bot-bei', { id: 'bot-bei', project: beiProject }],
    ['bot-remote', { id: 'bot-remote', project: join(stateRoot, 'bots', 'bot-remote'), terminalId: 'fox-windows' }],
  ])
  bots.refresh = async () => {}

  const browser = createBrowserService({ root: stateRoot, bots, sidecarEndpoint: endpoint })
  await browser.initialize()
  t.after(() => browser.close())

  const call = (name, args, from = 'bot-bei') => callBrowserTool({ name, args, from, browser })
  const opened = await call('browser_open', { url: 'https://flow.google.com/' })
  const sid = opened.sessionId

  // Path confinement: ../ escape, symlink escape, and remote seat server-local filePath are rejected before staging.
  await assert.rejects(call('browser_upload', { sessionId: sid, filePath: '../../outside-secret.txt', uid: 'e1' }), { code: 'BROWSER_FILE_PATH_FORBIDDEN' })
  await assert.rejects(call('browser_upload', { sessionId: sid, filePath: 'assets/escape.png', uid: 'e1' }), { code: 'BROWSER_FILE_PATH_FORBIDDEN' })
  const remoteOpen = await call('browser_open', { url: 'https://flow.google.com/' }, 'bot-remote')
  await assert.rejects(call('browser_upload', { sessionId: remoteOpen.sessionId, filePath: 'assets/frame.png', uid: 'e1' }, 'bot-remote'), { code: 'BROWSER_REMOTE_SEAT_FILE_UNSUPPORTED' })

  // Remote terminal seat (e.g. Bei on fox-windows) can upload via contentBase64 and pull downloaded MP4 chunks via browser_read_download!
  const remoteUp = await call('browser_upload', {
    sessionId: remoteOpen.sessionId,
    contentBase64: Buffer.from('FOX_REMOTE_FRAME').toString('base64'),
    fileName: 'fox-frame.png',
    uid: 'e1',
  }, 'bot-remote')
  assert.equal(remoteUp.mode, 'direct_input')
  assert.equal(remoteUp.page.text, 'FOX_REMOTE_FRAME')
  const remoteDl = await call('browser_download', { sessionId: remoteOpen.sessionId, uid: 'e4' }, 'bot-remote')
  assert.equal(remoteDl.remoteSeat, true)
  const chunk = await call('browser_read_download', { relativePath: remoteDl.relativePath, offset: 0, maxBytes: 1024 }, 'bot-remote')
  assert.equal(Buffer.from(chunk.base64, 'base64').toString('utf8'), 'MP4_VIDEO_PAYLOAD')
  assert.equal(chunk.eof, true)
  await assert.rejects(call('browser_read_download', { relativePath: '../../outside-secret.txt' }, 'bot-remote'), { code: 'BROWSER_FILE_PATH_FORBIDDEN' })

  // 1. Direct <input type="file"> upload (e1). The staged file stays: Chromium reads it when the form is submitted (live defect: unstaging here broke the submit with ERR_FILE_NOT_FOUND).
  const up1 = await call('browser_upload', { sessionId: sid, filePath: 'assets/frame.png', uid: 'e1' })
  assert.equal(up1.mode, 'direct_input')
  assert.equal(up1.page.text, 'PNG_REFERENCE_FRAME')
  const staged1 = await readdir(join(uploadsDir, 'seat-bot-bei'))
  assert.equal(staged1.length, 1)
  assert.equal(await readFile(join(uploadsDir, 'seat-bot-bei', staged1[0]), 'utf8'), 'PNG_REFERENCE_FRAME') // still readable when the page submits its form

  // 2. Intercepted FileChooser upload (e2): the next upload on the slot replaces the previous staged file.
  await writeFile(join(beiProject, 'assets', 'frame2.png'), 'CHOOSER_FRAME_DATA')
  const up2 = await call('browser_upload', { sessionId: sid, filePath: 'assets/frame2.png', uid: 'e2' })
  assert.equal(up2.mode, 'file_chooser')
  assert.equal(up2.page.text, 'CHOOSER_FRAME_DATA')
  const staged2 = await readdir(join(uploadsDir, 'seat-bot-bei'))
  assert.equal(staged2.length, 1)
  assert.notEqual(staged2[0], staged1[0])

  // 3. Chooser timeout when button opens no dialog (e3): nothing was attached, so its own staged file and the previous one are both gone.
  await assert.rejects(call('browser_upload', { sessionId: sid, filePath: 'assets/frame2.png', uid: 'e3' }), { code: 'BROWSER_UPLOAD_CHOOSER_TIMEOUT' })
  assert.deepEqual(await readdir(join(uploadsDir, 'seat-bot-bei')), [])

  // 4. Download collection (e4) -> streamed into Bot work/downloads/ and deleted from sidecar tmp; second download deduplicates filename.
  const dl1 = await call('browser_download', { sessionId: sid, uid: 'e4' })
  assert.equal(dl1.relativePath, 'work/downloads/veo-clip.mp4')
  assert.equal(await readFile(dl1.savedPath, 'utf8'), 'MP4_VIDEO_PAYLOAD')
  assert.deepEqual(await readdir(join(downloadsDir, 'seat-bot-bei')), [])

  const dl2 = await call('browser_download', { sessionId: sid, uid: 'e4' })
  assert.equal(dl2.relativePath, 'work/downloads/veo-clip (1).mp4')

  // 5. Download timeout and transfer failure.
  await assert.rejects(call('browser_download', { sessionId: sid, timeoutMs: 600 }), { code: 'BROWSER_DOWNLOAD_TIMEOUT' })
  await assert.rejects(call('browser_download', { sessionId: sid, uid: 'e5', timeoutMs: 2000 }), { code: 'BROWSER_DOWNLOAD_TRANSFER_FAILED' })
})

test('up-inline-cap contentBase64 above the inline cap (3 MiB - 4 KiB) is refused before anything is staged', () => {
  const ok = Buffer.alloc(MAX_INLINE_UPLOAD_BYTES, 1).toString('base64')
  assert.equal(decodeInlineUploadPayload(ok, 'a.png').bytes, MAX_INLINE_UPLOAD_BYTES)
  assert.throws(() => decodeInlineUploadPayload(Buffer.alloc(MAX_INLINE_UPLOAD_BYTES + 1, 1).toString('base64'), 'a.png'), { code: 'BROWSER_FILE_TOO_LARGE' })
})

test('dl-own-tab-only downloads of another tab in the same slot are never taken, by guid, trigger or plain wait', async t => {
  const conns = []
  let nextTab = 1
  const server = createServer((req, res) => {
    req.resume()
    req.on('end', () => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ wsEndpoint: 'ws://sidecar/v1/cdp/shared' })) })
  })
  server.on('upgrade', (req, socket, head) => {
    const conn = acceptWebSocketUpgrade(req, socket, head)
    conns.push(conn)
    conn.on('message', raw => {
      const msg = JSON.parse(raw)
      if (msg.method === 'Target.createTarget') return conn.send({ id: msg.id, result: { targetId: 'T' + nextTab++ } })
      if (msg.method === 'Target.attachToTarget') return conn.send({ id: msg.id, result: { sessionId: 'S-' + msg.params.targetId } })
      if (msg.method === 'Page.getFrameTree') {
        const tab = msg.sessionId.slice(2)
        return conn.send({ id: msg.id, result: { frameTree: { frame: { id: tab }, childFrames: [{ frame: { id: tab + '-sub' } }] } } })
      }
      conn.send({ id: msg.id, result: {} })
    })
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  t.after(() => { server.closeAllConnections?.(); server.close() })
  const driver = await createCdpSidecarDriver({ sidecarEndpoint: `http://127.0.0.1:${server.address().port}`, profileSlot: 'shared' })
  t.after(() => driver.close())
  await driver.createTab('https://example.com/a') // T1 (bot-a)
  await driver.createTab('https://example.com/b') // T2 (bot-b)
  const emit = (guid, frameId) => {
    const params = frameId ? { guid, frameId, suggestedFilename: guid + '.bin', url: 'https://example.com/f' } : { guid, suggestedFilename: guid + '.bin', url: 'https://example.com/f' }
    for (const c of conns) { c.send({ method: 'Browser.downloadWillBegin', params }); c.send({ method: 'Browser.downloadProgress', params: { guid, state: 'completed', totalBytes: 1, receivedBytes: 1 } }) }
  }
  const reached = new Error('allocateDest reached')
  const allocateDest = async () => { throw reached }
  emit('t1-main', 'T1'); emit('t1-sub', 'T1-sub'); emit('t2-main', 'T2'); emit('orphan', null)
  await new Promise(r => setTimeout(r, 50))
  const take = (targetId, extra) => driver.downloadFile(targetId, { allocateDest, timeoutMs: 600, allowedTargets: [targetId], ...extra })
  // bot-b (T2) cannot take bot-a's downloads in any of the three pick modes, nor an unattributed one.
  await assert.rejects(take('T2', { guid: 't1-main' }), { code: 'BROWSER_DOWNLOAD_TIMEOUT' })
  await assert.rejects(take('T2', { guid: 't1-sub' }), { code: 'BROWSER_DOWNLOAD_TIMEOUT' })
  await assert.rejects(take('T2', { guid: 'orphan' }), { code: 'BROWSER_DOWNLOAD_TIMEOUT' })
  await assert.rejects(take('T1', { guid: 't2-main' }), { code: 'BROWSER_DOWNLOAD_TIMEOUT' })
  // Plain wait: T1 only ever sees its own (main frame or subframe), never the newest one overall.
  await assert.rejects(take('T1'), reached)
  assert.equal((await take('T1', { guid: 't1-main' }).catch(e => e)), reached)
  // Trigger mode: only a new download of the caller's own tab matches; another tab's new download never does.
  const trigger = { x: 5, y: 5 }
  const foreign = take('T2', { trigger })
  setTimeout(() => emit('t1-late', 'T1'), 80)
  await assert.rejects(foreign, { code: 'BROWSER_DOWNLOAD_TIMEOUT' })
  const own = take('T1', { trigger, timeoutMs: 3000 })
  setTimeout(() => emit('t1-new', 'T1'), 400)
  await assert.rejects(own, reached)
})

test('dl-dangling-symlink saveDir and file name symlinks are never followed; reads never create the workspace', async t => {
  const base = await mkdtemp(join(tmpdir(), 'bt-dl-sym-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const project = join(base, 'bots', 'bot-r')
  const outside = join(base, 'outside')
  await mkdir(join(project, 'work'), { recursive: true })
  await symlink(join(outside, 'nowhere'), join(project, 'work', 'dangling')) // target missing
  const bots = new Map([['bot-r', { id: 'bot-r', project, terminalId: 'fox-windows' }]])
  bots.refresh = async () => {}
  await assert.rejects(allocateBotDownloadPath(bots, 'bot-r', { saveDir: 'work/dangling/sub' }), { code: 'BROWSER_FILE_PATH_FORBIDDEN' })
  await assert.rejects(readFile(join(outside, 'nowhere', 'sub')), { code: 'ENOENT' }) // mkdir did not create anything through the link
  // A dangling symlink as the file itself counts as taken, so the download gets a fresh name.
  await mkdir(join(project, 'work', 'downloads'), { recursive: true })
  await symlink(join(outside, 'victim.bin'), join(project, 'work', 'downloads', 'a.bin'))
  const alloc = await allocateBotDownloadPath(bots, 'bot-r', { fileName: 'a.bin' })
  assert.equal(alloc.relativePath, 'work/downloads/a (1).bin')
  // Reads do not create the remote seat's workspace.
  const ghost = new Map([['bot-g', { id: 'bot-g', project: join(base, 'bots', 'bot-g'), terminalId: 'fox-windows' }]])
  ghost.refresh = async () => {}
  await assert.rejects(readBotDownloadChunk(ghost, 'bot-g', { relativePath: 'work/downloads/x.bin' }), { code: 'BROWSER_FILE_WORKSPACE_UNAVAILABLE' })
  await assert.rejects(readdir(join(base, 'bots', 'bot-g')), { code: 'ENOENT' })
})
