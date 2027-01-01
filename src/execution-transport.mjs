// The stop-button path and the helpers every delivery shares. a532b2 stage 1: the older execution-registration adapter
// (reserveExecution, dispatchExecution, interruptExecutions) is gone; production never used it.

export { applyExecutionStop, applyExecutionCancellation, finishExecution } from './delivery-job.mjs'


// 停止操作の骨格。経路（停止ボタンの一括停止と、実行登録ごとの中断）で共通: 根のBotの停止世代を進め、
// 配送jobへ停止要求を付け、進行中の停止として公開し、終わったら止まらなかったjobを解放して一覧を更新する。
// 送り方と結果の読み方だけが経路ごとに違い、runが持つ。
function stopOperation({ sessionState, activity }, bots, run, { acceptedOnly = false } = {}) {
  const roots = [...new Map(bots.map(bot => [bot.id, bot])).values()]
  const rootIds = new Set(roots.map(bot => bot.id))
  const jobs = activity.stopTargets()
  for (const bot of roots) sessionState.invalidate(bot.id)
  const operation = run({ roots, rootIds, jobs }).finally(() => {
    for (const job of jobs) job.release({ acceptedOnly })
    if (sessionState.stopping === operation) sessionState.stopping = null
    activity.emit()
  })
  operation.rootIds = rootIds
  sessionState.stopping = operation
  for (const job of jobs) if (rootIds.has(job.bot.id)) job.requestStop(operation)
  return operation
}

export function sendStopOperations(seat, bots, options = {}) {
  return stopOperation(seat, bots, ({ rootIds, roots, jobs }) => {
    // Start the actual stop RPC before any relation/status/disk read.
    let sent
    try { sent = seat.requestStop(roots.map(bot => seat.session(bot)), options) }
    catch (error) { sent = Promise.reject(error) }
    return Promise.resolve(sent).then(cascade => {
      const sentSessions = new Set(cascade.targets.filter(target => ['sent', 'idle'].includes(target.status)).map(target => target.session_id))
      for (const job of jobs) if (sentSessions.has(seat.session(job.bot))) job.markStopped()
      // Descendants can be BellTeam members too. Cancel only preparations that
      // existed when the owner clicked Stop; a new owner input is still allowed.
      seat.sessionState.invalidateReached(session => sentSessions.has(session), rootIds)
      return { requestSent: true, cascade, unconfirmedBotIds: unconfirmedRoots(cascade, roots, bot => seat.session(bot), options) }
    })
  })
}

// Each root is judged by its own target. The answer does not say whose callee another target is, so an unconfirmed one can belong
// to any root. A partial/failed answer that no target explains (unread relation graph, every seat idle) leaves every root unconfirmed.
function unconfirmedRoots({ status, targets }, roots, sessionOf, { pauseGoals = false } = {}) {
  const ok = target => ['sent', 'idle'].includes(target.status) && !target.error
    && (!pauseGoals || ['paused', 'already_inactive', 'no_goal'].includes(target.goal_pause))
  const bad = new Set(targets.filter(target => !ok(target)).map(target => target.session_id))
  const rootSessions = new Set(roots.map(sessionOf))
  const all = [...bad].some(session => !rootSessions.has(session))
    || !bad.size && (status === 'failed' || status === 'partial' && !targets.some(target => target.status === 'sent'))
  const confirmed = session => !bad.has(session) && targets.some(target => target.session_id === session)
  return roots.filter(bot => all || !confirmed(sessionOf(bot))).map(bot => bot.id)
}

// One temporary list holds images and attached files; only images go to Aiterm's `image`, files reach the seat as paths in the text.
export const imagePaths = files => files.filter(file => !file.attachment).map(file => file.path)
// a521: Aiterm refuses an image for a remote seat before typing (REMOTE_IMAGE_UNSUPPORTED). The same text goes once more without the image and says so.
// shortcut: retire this and its caller when Aiterm accepts images for remote seats (Elegg a521-aiterm-remote-image).
export const IMAGE_NOT_DELIVERED_LINE = '（画像が添付されましたが、この席は別の端末にあるため、まだ画像を届けられません。）'
// i02: Aiterm refuses an image file over its image size limit before typing (the 2026-12-13 delivery 5708731f lost its whole text).
export const IMAGE_TOO_LARGE_LINE = '（画像が大きさの上限を超えているため、届けられませんでした。）'
export const withoutImageText = (text, refusal) => `${text}\n\n${refusal === 'too-large' ? IMAGE_TOO_LARGE_LINE : IMAGE_NOT_DELIVERED_LINE}`
export const plainLine = (value, max) => String(value ?? '').replace(/[\u0000-\u001f\u007f]/gu, ' ').slice(0, max)
// paths:false is the Gemini Web seat: the file itself is attached through the port, so the text names it in plain words and never shows a container path (Owner 2026-12-17).
// The gemini-web port's file entries: bytes in memory, because its uid cannot read our 0600 temporary copies.
export const portFiles = files => files.map(file => {
  if (typeof file?.name !== 'string' || !file.name || typeof file.data !== 'string') throw new Error('FILE_INVALID')
  return { name: plainLine(file.name, 200), mime: plainLine(file.mime, 100), size: Buffer.from(file.data, 'base64').length, data: file.data }
})

export function sendText(message, files, { paths = true } = {}) {
  const attached = files.filter(file => file.attachment)
  if (!attached.length) return message
  const lines = attached.map(({ path, attachment: { name, mime, size } }) => `- ${name}（${mime || '種類不明'}、${size}バイト）${paths ? `: ${path}` : ''}`)
  return `${message}\n\n${paths ? '添付ファイル（次のパスで読めます。今回のやりとりのあとで消えます）' : '添付ファイル（このメッセージに添付されています）'}:\n${lines.join('\n')}`
}
