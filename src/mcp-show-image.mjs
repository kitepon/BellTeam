import { objectSchema } from './mcp-schema.mjs'

// Wave 2 (integration README, show_image): a tool image the model must see reaches a gemini-web seat only as composer attachments of a follow-up message.
// show_image queues that message to the calling seat over the conversation port (messenger.sendmessage, sender 'scheduler').
// Trony ruling 2026-12-19 (g3): every image read_evidence_image can return (EVIDENCE_IMAGE_MAX, 10 MiB) passes at full resolution, never downscaled.
// shortcut: totalBytes is two such images per call; re-set it after the gemini-web composer attachment measurement.
export const SHOW_IMAGE_LIMITS = Object.freeze({ count: 8, imageBytes: 10 * 1024 * 1024, totalBytes: 20 * 1024 * 1024 })
// The Bearer bridge body that carries a full call: totalBytes as base64 (x4/3) plus 1 MiB of JSON around it.
export const SHOW_IMAGE_BODY_BYTES = Math.ceil(SHOW_IMAGE_LIMITS.totalBytes / 3) * 4 + 1024 * 1024
const MIMES = ['image/png', 'image/jpeg', 'image/webp']
const BASE64 = /^[a-z0-9+/]+={0,2}$/iu

export const showImageTools = Object.freeze([{
  name: 'show_image',
  description: '画像を、呼び出した席自身への次のメッセージに添付して届ける。結果は文字だけで、何枚が次のメッセージで届くかを返す。1回の上限: 8枚、1枚10MiB、合計20MiB（超えるとIMAGE_LIMIT）。png/jpeg/webpのbase64だけ。',
  inputSchema: objectSchema({
    images: {
      type: 'array', minItems: 1, maxItems: SHOW_IMAGE_LIMITS.count,
      items: objectSchema({
        data: { type: 'string', minLength: 1, description: 'base64（data: 接頭辞なし）' },
        mime: { type: 'string', enum: MIMES },
        label: { type: 'string', maxLength: 200, description: '画像の名前や出所。次のメッセージの本文に並べる' },
      }, ['data', 'mime']),
    },
  }, ['images']),
}])

const limitError = detail => Object.assign(new Error(`IMAGE_LIMIT: ${detail} (cap: ${SHOW_IMAGE_LIMITS.count} images, ${SHOW_IMAGE_LIMITS.imageBytes} bytes each, ${SHOW_IMAGE_LIMITS.totalBytes} bytes total)`), { code: 'IMAGE_LIMIT', status: 413 })
const decodedBytes = data => Math.floor(data.length * 3 / 4) - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0)

// The caller is the seat the MCP entrance resolved (never an argument); a fork cannot receive a later message.
export async function callShowImage({ args, from, fork = false, deliverMessage }) {
  if (fork) throw Object.assign(new Error('SHOW_IMAGE_NOT_ALLOWED: a fork seat cannot receive a follow-up message'), { code: 'SHOW_IMAGE_NOT_ALLOWED', status: 403 })
  const { images } = args
  if (!Array.isArray(images) || images.length === 0) throw new Error('IMAGE_INVALID: images must be a non-empty array')
  if (images.length > SHOW_IMAGE_LIMITS.count) throw limitError(`${images.length} images`)
  let total = 0
  const sent = images.map((image, index) => {
    if (!image || typeof image !== 'object' || !MIMES.includes(image.mime) || typeof image.data !== 'string' || !BASE64.test(image.data)
      || (image.label !== undefined && (typeof image.label !== 'string' || image.label.length > 200))) throw new Error(`IMAGE_INVALID: image ${index + 1}`)
    const bytes = decodedBytes(image.data)
    if (bytes > SHOW_IMAGE_LIMITS.imageBytes) throw limitError(`image ${index + 1} is ${bytes} bytes`)
    total += bytes
    return { mime: image.mime, data: image.data }
  })
  if (total > SHOW_IMAGE_LIMITS.totalBytes) throw limitError(`total ${total} bytes`)
  const lines = images.map((image, index) => `${index + 1}. ${image.label?.trim() || '(no label)'}`)
  const receipt = await deliverMessage({ from: 'scheduler', target: from,
    message: `${images.length} image${images.length === 1 ? '' : 's'} from your show_image call, attached in this order:\n${lines.join('\n')}`, images: sent })
  return { queued: images.length, deliveryId: receipt?.delivery_id ?? receipt?.deliveryId ?? null }
}
