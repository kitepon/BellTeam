import { randomUUID } from 'node:crypto'
import { mkdir, readdir, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { MAX_IMAGE_BYTES } from './message-assets.mjs'
import machine from './seat-image-tray.machine.json' with { type: 'json' }

// IT-01..IT-03 (integration README "Seat image tray"): tool images (show_image, read_evidence_image) of one seat turn are staged here and
// leave as ONE follow-up message when the turn ends, instead of one wake-up message per tool call. Memory only except the spooled bytes.
export const GEMINI_WEB_MAX_IMAGES_PER_MESSAGE = 10
const ABORT_MS = Number(Object.keys(machine.states.aborted.after)[0])
const NUMBER = /^\d+\.\s+/u
const sizeOf = item => item.bytes ?? 0

// Labels of a messenger-shaped attachment (read_evidence_image): "N. text" lines, or "Evidence image text, attached." for one file; numbering is dropped so the tray numbers 1..N itself.
export function attachmentLabels(message, count) {
  const numbered = String(message ?? '').split('\n').filter(line => NUMBER.test(line)).map(line => line.replace(NUMBER, ''))
  if (numbered.length === count) return numbered
  if (count === 1) return [String(message ?? '').replace(/^Evidence image /u, '').replace(/, attached\.$/u, '') || '(no label)']
  return Array.from({ length: count }, () => '(no label)')
}

// Whole tray port. deliver(input) is the scheduler message sender; spoolDir (0700) holds show_image bytes as 0600 files, none = memory (unit tests).
export function createSeatImageTray({ deliver, spoolDir = null, now = Date.now, maxImages = GEMINI_WEB_MAX_IMAGES_PER_MESSAGE, maxBytes = MAX_IMAGE_BYTES }) {
  const turns = new Map(), abortedUntil = new Map()
  let sequence = 0
  // The machine decides per Bot; the maps hold which state it is in. No target = the event changes nothing.
  const stateOf = botId => turns.has(botId) ? 'open' : (abortedUntil.get(botId) ?? 0) > now() ? 'aborted' : 'closed'
  const targetOf = (botId, event) => machine.states[stateOf(botId)].on[event]?.target
  // The spool belongs to this process: whatever an earlier process left is swept before the first stage.
  const ready = spoolDir
    ? readdir(spoolDir).then(names => Promise.all(names.map(name => unlink(join(spoolDir, name)).catch(() => {})))).catch(error => { if (error.code !== 'ENOENT') throw error })
    : Promise.resolve()

  const drop = items => Promise.all(items.filter(item => item.temp).map(item => unlink(item.path).catch(() => {})))
  async function spool(image) {
    if (!spoolDir || image.data === undefined) return image
    await mkdir(spoolDir, { recursive: true, mode: 0o700 })
    const path = join(spoolDir, randomUUID())
    const bytes = Buffer.from(image.data, 'base64')
    await writeFile(path, bytes, { flag: 'wx', mode: 0o600 })
    return { path, bytes: bytes.length, label: image.label, temp: true }
  }
  async function measure(image) {
    if (image.bytes !== undefined) return image
    if (image.data !== undefined) return { ...image, bytes: Buffer.byteLength(image.data, 'base64') }
    // shortcut: a vanished file counts 0 bytes here, delivery then reports its own IMAGE_FILE_NOT_FOUND; upgrade if chunking must be exact for deleted files.
    return { ...image, bytes: (await stat(image.path).catch(() => null))?.size ?? 0 }
  }
  const toImage = item => (item.path ? { path: item.path } : { mime: item.mime, data: item.data })

  // IT-02: 1..maxImages images and at most maxBytes go as one message; beyond either, consecutive batches.
  function chunks(items) {
    const out = []
    for (const item of items) {
      const last = out.at(-1)
      if (last && last.items.length < maxImages && last.bytes + sizeOf(item) <= maxBytes) { last.items.push(item); last.bytes += sizeOf(item) }
      else out.push({ items: [item], bytes: sizeOf(item) })
    }
    return out
  }
  async function send(botId, items) {
    const groups = chunks(items), ids = []
    let first = 0
    try {
      for (const [index, group] of groups.entries()) {
        const lines = group.items.map((item, i) => `${first + i + 1}. ${item.label || '(no label)'}`)
        const head = groups.length === 1
          ? `${items.length} image${items.length === 1 ? '' : 's'} from your tool calls, attached in this order:`
          : `Batch ${index + 1} of ${groups.length}: images ${first + 1}–${first + group.items.length}`
        const receipt = await deliver({ from: 'scheduler', target: botId, message: `${head}\n${lines.join('\n')}`, images: group.items.map(toImage) })
        ids.push(receipt?.delivery_id ?? receipt?.deliveryId ?? null)
        first += group.items.length
      }
    } finally { await drop(items) }
    return ids
  }

  const tray = {
    beginTurn(botId) {
      const turn = { token: ++sequence, items: turns.get(botId)?.items ?? [] }
      turns.set(botId, turn)
      abortedUntil.delete(botId)
      return turn.token
    },
    // images: [{mime, data(base64), label}] (spooled) or [{path, label}] (already a file); returns the show_image result shape (IT-05).
    async stage(botId, images) {
      await ready
      const open = targetOf(botId, 'STAGE') === 'open'
      const items = await Promise.all(images.map(async image => measure(open ? await spool(image) : image)))
      const target = targetOf(botId, 'STAGE'), turn = turns.get(botId)
      if (target === 'open') {
        turn.items.push(...items)
        return { queued: items.length, staged: items.length, pendingTotal: turn.items.length, deliveryId: null }
      }
      if (target === 'aborted') { await drop(items); return { queued: 0, staged: 0, dropped: true, deliveryId: null } }
      const [deliveryId] = await send(botId, items)
      return { queued: items.length, deliveryId: deliveryId ?? null }
    },
    // The messenger-shaped sender read_evidence_image already uses (deliverAttachment).
    async stageDelivery({ target, message, images }) {
      const labels = attachmentLabels(message, images.length)
      const result = await tray.stage(target, images.map((image, i) => ({ ...image, label: labels[i] })))
      return { delivery_id: result.deliveryId, ...result }
    },
    async flushTurn(botId, token) {
      const turn = turns.get(botId)
      if (!targetOf(botId, 'FLUSH') || turn.token !== token) return { delivered: 0, stale: true }
      turns.delete(botId)
      if (!turn.items.length) return { delivered: 0, deliveryIds: [] }
      return { delivered: turn.items.length, deliveryIds: await send(botId, turn.items) }
    },
    async discardTurn(botId, token) {
      const turn = turns.get(botId)
      if (!targetOf(botId, 'DISCARD') || turn.token !== token) return { discarded: 0 }
      turns.delete(botId)
      abortedUntil.set(botId, now() + ABORT_MS)
      await drop(turn.items)
      return { discarded: turn.items.length }
    },
    async forget(botId) {
      const turn = turns.get(botId)
      turns.delete(botId); abortedUntil.delete(botId)
      if (turn) await drop(turn.items)
    },
    ready: () => ready,
  }
  return tray
}
