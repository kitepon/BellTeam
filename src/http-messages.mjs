import { TimelineIndex, timelinePage, fullTimeline, cardWindow, rowsByIds, compareTime, pageLimit, LIST_MAX_LIMIT } from './timeline-index.mjs'
import { PAGE_IDS_MAX } from './conversation/requests.mjs'
import { plainQuoteText } from './reply-reference.mjs'
import { MESSAGE_MAX_BYTES } from './message-assets.mjs'

const isCloneSeat = seat => Boolean(seat) && seat !== 'main'

export function createMessageViews({ rooms, store, secretRequests, ownerQuestions, machineStream = null, ownerSecretGuide = null }) {
  // withMachine: the machine rows of the window; messagePage asks machineStream.page instead, which also reaches below the window.
  const extras = (kind, id, recent = false, withMachine = true) => {
    const target = kind === 'rooms' ? { roomId: id } : { botId: id }
    const extra = service => service?.timelineView?.(target) ?? new TimelineIndex(service?.timeline(target) ?? [])
    return [extra(secretRequests), ...(kind === 'bots' ? [extra(ownerQuestions), ...(withMachine && machineStream?.timelineView({ botId: id }, { recent }).length ? [machineStream.timelineView({ botId: id }, { recent })] : [])] : [])]
  }
  // recent: the Bot list preview reads only the machine rows the chat draws open (display show), not folded ones.
  const sources = async (kind, id, prepared = null, recent = false, seat = undefined) => {
    const base = prepared ?? (kind === 'rooms'
      ? rooms.messageView ? await rooms.messageView(id) : new TimelineIndex(await rooms.messages(id))
      : store.timelineView ? await store.timelineView(id, seat) : new TimelineIndex(await store.timeline(id)))
    return [base, ...(isCloneSeat(seat) ? [] : extras(kind, id, recent))]
  }
  const messagePage = async (kind, id, url, { guide = true, machine: withMachine = true } = {}) => {
    let page
    // clone-chat.md "Log filter": the route validated it. A clone's page holds no cards or machine rows (they are the main seat's).
    const seat = (kind === 'bots' && url.searchParams.get('seat')) || undefined
    // machine-stream.md "One read by id": the held unfinished rows of an app in one read. Checked here first, so a refusal after it can only be an older child's.
    if (url.searchParams.has('ids')) {
      const ids = url.searchParams.getAll('ids')
      if (ids.length > PAGE_IDS_MAX || ids.some(value => !value || value.length > 200 || value.includes('\0'))
        || ['limit', 'before', 'after', 'before_at', 'after_at'].some(key => url.searchParams.has(key)))
        throw Object.assign(new Error('CONVERSATION_REQUEST_INVALID'), { code: 'CONVERSATION_REQUEST_INVALID', status: 400 })
      if (!store?.messagePage) return { items: rowsByIds((await sources(kind, id, null, false, seat))[0], ids).map(webMessage), by_ids: true }
      try {
        const result = await store.messagePage({ kind, id, query: { ids, ...(seat ? { seat } : {}) }, cards: [] })
        return { items: result.items.map(entry => webMessage(entry.item)), by_ids: true }
      } catch (error) {
        // A conversation child from before this read (rolled back alone) refuses the key: the app gets the newest page, sees no by_ids and keeps its old reads.
        if ((error?.code ?? error?.message) !== 'CONVERSATION_REQUEST_INVALID') throw error
        const plain = new URL(url)
        plain.searchParams.delete('ids')
        return messagePage(kind, id, plain, { guide, machine: withMachine })
      }
    }
    if (store?.messagePage) {
      const query = { ...Object.fromEntries(['limit', 'before', 'after'].map(key => [key, url.searchParams.get(key)])), ...(seat ? { seat } : {}) }
      // a471-page-request-bound: the child gets only the cards that can fall in the page, and how many older ones were left out.
      const hint = query.before ? url.searchParams.get('before_at') : url.searchParams.get('after_at')
      // heap-oom-n102-machine-stream-window: the machine rows come from the window or, below it, from the file (read before the snapshot of the others).
      const paged = withMachine && kind === 'bots' && !isCloneSeat(seat) && typeof machineStream?.page === 'function'
      const machine = paged ? await machineStream.page(id, { ...query, hint }) : null
      // 子へ渡した位置と本文を同じsnapshotに束縛し、待機中のカード更新を混ぜない。
      const cards = isCloneSeat(seat) ? [] : extras(kind, id, false, withMachine && !paged).map(source => source.snapshot())
      const windows = cards.map(rows => cardWindow(rows, { ...query, hint }))
      if (machine && (machine.rows.length || machine.skipped)) windows.push(machine)
      const result = await store.messagePage({ kind, id, query, cards: windows.map(({ rows }) => rows.map(({ id, at }) => ({ id, at }))), skipped: windows.map(({ skipped }) => skipped) })
      page = { ...result, items: result.items.map(entry => entry.source === 0 ? entry.item : windows[entry.source - 1].rows[entry.index]) }
    } else page = timelinePage(await sources(kind, id, null, false, seat), url)
    const items = await Promise.all(page.items.map(async entry => {
      const item = webMessage(entry)
      if (!guide || !ownerSecretGuide || item.kind !== 'secret_request' || !item.secret_request) return item
      try {
        const request = item.secret_request
        const guide = await ownerSecretGuide({ requestId: request.id, botId: request.botId, roomId: request.roomId ?? null })
        if (typeof guide?.url === 'string') return { ...item, secret_request: { ...request, ownerGuide: { url: guide.url } } }
      } catch {
        // 案内の取得失敗で秘密入力カードを失わない。
      }
      return item
    }))
    return { ...page, items }
  }

  // The export holds the whole conversation, oldest first (README.md "メンバーの書き出し"). A member's machine rows are read from their file
  // once, forward; the rest is walked as the chat scrolls (back to the oldest keeping the cursors alone, then forward one page at a time),
  // and the two columns are merged by time, the chat first at the same time.
  const timeline = async (kind, id) => fullTimeline(await sources(kind, id))
  async function* exportRows(kind, id) {
    if (kind !== 'bots' || !store?.messagePage || !machineStream?.exportRows) {
      for (const item of await timeline(kind, id)) yield webMessage(item)
      return
    }
    const chat = chatRows(kind, id), machine = machineStream.exportRows(id)
    try {
      let said = await chat.next(), worked = await machine.next()
      while (!said.done || !worked.done) {
        if (!said.done && (worked.done || compareTime(said.value, worked.value) <= 0)) {
          yield said.value
          said = await chat.next()
        } else {
          yield webMessage(worked.value)
          worked = await machine.next()
        }
      }
    } finally {
      await chat.return()
      await machine.return()
    }
  }
  async function* chatRows(kind, id) {
    const read = before => messagePage(kind, id, new URL(`http://export/?limit=${LIST_MAX_LIMIT}${before ? `&before=${encodeURIComponent(before.id)}&before_at=${encodeURIComponent(before.at)}` : ''}`), { guide: false, machine: false })
    let page = await read()
    const newest = page.items, cursors = [], used = new Set()
    while (page.has_more && page.items.length) {
      const first = page.items[0]
      // A cursor seen twice means the pages do not move back: fail the export, never hand out a part of it as the whole.
      if (used.has(first.id)) throw new Error('CONVERSATION_EXPORT_STALLED')
      used.add(first.id)
      cursors.push(first)
      page = await read(first)
    }
    let previous = new Set()
    for (let i = cursors.length - 1; i >= -1; i--) {
      const items = i < 0 ? newest : (await read(cursors[i])).items
      for (const item of items) if (!previous.has(item.id)) yield item
      previous = new Set(items.map(item => item.id))
    }
  }

  // The export's row stream travels with the full-timeline function the HTTP assembly already hands to the export route.
  timeline.rows = exportRows
  return { sources, timeline, messagePage }
}

// 会話は最新から読む。limit=最新からの件数、before=そのIDより前、after=そのIDより後（差分）。
export function pageItems(items, url) {
  const limit = pageLimit(url.searchParams.get('limit'))
  const before = url.searchParams.get('before')
  const after = url.searchParams.get('after')
  if (after) {
    const index = items.findIndex(item => item.id === after)
    return { items: index < 0 ? items.slice(-limit) : items.slice(index + 1), has_more: false }
  }
  let end = items.length
  if (before) {
    const index = items.findIndex(item => item.id === before)
    if (index >= 0) end = index
  }
  const start = Math.max(0, end - limit)
  return { items: items.slice(start, end), has_more: start > 0, remaining_before: Math.trunc(start) }
}

// 画像の保存先は記録に残し、画面へは取得用のURLだけを渡す。`image_url` は1枚しか読まない古いアプリ向けに1枚目を入れる。
// forward.md "Files": the saved files of a message are listed with a name, a type, a size and a download URL (never the stored path).
export function webMessage(item) {
  const { file_assets: fileAssets = [], ...rest } = item
  // reply.md: the quote is served as plain text (Markdown marks removed) on every read.
  const message = imageMessage(typeof rest.reply_to?.text === 'string' ? { ...rest, reply_to: { ...rest.reply_to, text: plainQuoteText(rest.reply_to.text) } } : rest)
  return fileAssets.length ? { ...message, files: fileAssets.map(file => ({ name: file.name, mime: file.mime, size: file.size,
    url: `/api/message-files/${encodeURIComponent(file.owner)}/${encodeURIComponent(file.file)}` })) } : message
}

function imageMessage(item) {
  const imageAsset = item.imageAsset ?? item.image_asset ?? null
  const { imageAsset: _camelAsset, image_asset: _snakeAsset, imageAssets: camelAssets, image_assets: snakeAssets, ...visible } = item
  const imageAssets = camelAssets ?? snakeAssets ?? []
  const assets = imageAssets.length ? imageAssets : imageAsset ? [imageAsset] : []
  if (!assets.length) return visible
  const urls = assets.map(asset => `/api/message-images/${encodeURIComponent(asset.owner)}/${encodeURIComponent(asset.file)}`)
  return { ...visible, image: true, image_url: urls[0], image_urls: urls }
}

// README.md "画像の上限": 100 MiBの画像1枚をbase64で付けた本文が届く大きさ。外部のCloudflare無料プランの100MB上限はBellTeamの外で、ここでは見ない。
export { MESSAGE_MAX_BYTES }

// 送信の画像は `images`（複数）で受ける。1枚の `image` しか送らない古いアプリの送信も受ける。
export function messageImages(body) {
  if (Array.isArray(body.images)) {
    if (body.images.some(image => !image || typeof image !== 'object')) throw new Error('IMAGE_INVALID')
    return body.images
  }
  if (body.images !== undefined) throw new Error('IMAGE_INVALID')
  return body.image ? [body.image] : []
}
