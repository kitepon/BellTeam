import assert from 'node:assert/strict'
import test from 'node:test'
import { callShowImage, showImageTools } from '../src/mcp-show-image.mjs'
import { bellTeamTools, callBellTeamTool } from '../src/mcp-tools.mjs'

const png = Buffer.from('png-bytes').toString('base64')
const sent = []
const deliverMessage = async value => { sent.push(value); return { delivery: 'running', delivery_id: 'd-1' } }
const call = (args, extra = {}) => callShowImage({ args, from: 'bot-aaaaaaaa', deliverMessage, ...extra })
const rejects = (args, code, extra) => assert.rejects(() => call(args, extra), error => error.message.startsWith(code))

test('show_image queues one scheduler message with the images to the calling seat only', async () => {
  sent.length = 0
  const result = await call({ images: [{ data: png, mime: 'image/png', label: 'a' }, { data: png, mime: 'image/webp' }] })
  assert.deepEqual(result, { queued: 2, deliveryId: 'd-1' })
  assert.equal(sent.length, 1)
  assert.equal(sent[0].from, 'scheduler')
  assert.equal(sent[0].target, 'bot-aaaaaaaa')
  assert.deepEqual(sent[0].images, [{ mime: 'image/png', data: png }, { mime: 'image/webp', data: png }])
  assert.match(sent[0].message, /1\. a\n2\. \(no label\)/u)
})

test('show_image refuses malformed and fork calls without queuing, and has no count or size cap of its own', async () => {
  sent.length = 0
  await rejects({ images: [{ data: png, mime: 'image/gif' }] }, 'IMAGE_INVALID')
  await rejects({ images: [{ data: 'not base64!', mime: 'image/png' }] }, 'IMAGE_INVALID')
  await rejects({ images: [{ data: png, mime: 'image/png', label: 1 }] }, 'IMAGE_INVALID')
  await rejects({ images: [] }, 'IMAGE_INVALID')
  await rejects({ images: [{ data: png, mime: 'image/png' }] }, 'SHOW_IMAGE_NOT_ALLOWED', { fork: true })
  assert.equal(sent.length, 0)
  const big = Buffer.alloc(15 * 1024 * 1024).toString('base64')
  assert.equal((await call({ images: Array(12).fill({ data: big, mime: 'image/png' }) })).queued, 12)
})

test('show_image is listed and routed by the MCP tool entrance with the resolved seat', async () => {
  assert.ok(bellTeamTools.some(tool => tool.name === showImageTools[0].name))
  sent.length = 0
  const registry = { refresh: async () => {}, get: id => (id === 'bot-aaaaaaaa' ? { id } : undefined) }
  const result = await callBellTeamTool({ registry, name: 'show_image', from: 'bot-aaaaaaaa', arguments: { images: [{ data: png, mime: 'image/png' }] }, scheduledMessage: deliverMessage })
  assert.equal(result.queued, 1)
  assert.equal(sent[0].target, 'bot-aaaaaaaa')
  await assert.rejects(() => callBellTeamTool({ registry, name: 'show_image', from: 'bot-aaaaaaaa', arguments: { images: [{ data: png, mime: 'image/png' }], target: 'bot-bbbbbbbb' }, scheduledMessage: deliverMessage }), /TOOL_ARGUMENT_INVALID/u)
})

test('every entrance takes a body above 4 MiB', async t => {
  const { createServer } = await import('node:http')
  const { once } = await import('node:events')
  const { createSeatMcp, SEAT_HEADER } = await import('../src/seat-mcp.mjs')
  const bots = new Map([['bot-fixture', { id: 'bot-fixture' }]])
  const handle = createSeatMcp({ bots, tools: { registry: { async refresh() {}, get: id => bots.get(id) } } })
  const open = grant => {
    const server = createServer(async (request, response) => {
      try { await handle(request, response, new URL(request.url, 'http://x'), null, grant) } catch (error) { response.writeHead(error.status ?? 500).end() }
    })
    server.listen(0, '127.0.0.1')
    t.after(() => new Promise(resolve => server.close(resolve)))
    return once(server, 'listening').then(() => body => fetch(`http://127.0.0.1:${server.address().port}/mcp`, { method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', [SEAT_HEADER]: 'bot-fixture' }, body }))
  }
  const big = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_self', arguments: { text: 'x'.repeat(5 * 1024 * 1024) } } })
  for (const grant of [null, { bridge: true }]) assert.notEqual((await (await open(grant))(big)).status, 413)
})

test('show_image through the seat-mcp body of every entrance: a 15 MiB image and the 4,766,447 B Retina image queue, whole', async t => {
  const { createServer } = await import('node:http')
  const { once } = await import('node:events')
  const { createSeatMcp, SEAT_HEADER } = await import('../src/seat-mcp.mjs')
  const bots = new Map([['bot-fixture', { id: 'bot-fixture' }]])
  const got = []
  const handle = createSeatMcp({ bots, tools: { registry: { async refresh() {}, get: id => bots.get(id) }, scheduledMessage: async value => { got.push(value.images.map(image => image.data.length)); return { delivery_id: 'd-big' } } } })
  const server = createServer(async (request, response) => {
    try { await handle(request, response, new URL(request.url, 'http://x'), null, null) } catch (error) { response.writeHead(error.status ?? 500).end() }
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }))
  const send = sizes => fetch('http://127.0.0.1:' + server.address().port + '/mcp', { method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', [SEAT_HEADER]: 'bot-fixture' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'show_image', arguments: { images: sizes.map(size => ({ data: Buffer.alloc(size, 7).toString('base64'), mime: 'image/png' })) } } }) })
  for (const sizes of [[4766447], [15 * 1024 * 1024], Array(12).fill(1024 * 1024)]) {
    const result = await (await send(sizes)).json()
    assert.equal(result.error, undefined)
    assert.match(result.result.content[0].text, /"queued":/u)
  }
  assert.equal(got.length, 3)
})
