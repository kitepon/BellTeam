import { objectSchema } from './mcp-schema.mjs'

// Wave 2 (integration README, show_image): a tool image the model must see reaches a gemini-web seat only as composer attachments of a follow-up message.
// show_image queues that message to the calling seat over the conversation port (messenger.sendmessage, sender 'scheduler').
// Trony ruling 2026-12-19 (image path guards): no count, per-image or per-call cap here. The only bound is the one in-memory ceiling of the entrance that reads the body (seat-mcp.mjs SEAT_MCP_BODY_BYTES); what Gemini Web accepts as an attachment is its own error.
const MIMES = ['image/png', 'image/jpeg', 'image/webp']
const BASE64 = /^[a-z0-9+/]+={0,2}$/iu

export const showImageTools = Object.freeze([{
  name: 'show_image',
  description: '画像を、呼び出した席自身への次のメッセージに添付して届ける。結果は文字だけで、何枚が次のメッセージで届くかを返す。席のターン中に呼んだ画像は貯められ、ターンの終わりにまとめて1通の次のメッセージで届く（staged / pendingTotal）。png/jpeg/webpのbase64だけ。',
  inputSchema: objectSchema({
    images: {
      type: 'array', minItems: 1,
      items: objectSchema({
        data: { type: 'string', minLength: 1, description: 'base64（data: 接頭辞なし）' },
        mime: { type: 'string', enum: MIMES },
        label: { type: 'string', maxLength: 200, description: '画像の名前や出所。次のメッセージの本文に並べる' },
      }, ['data', 'mime']),
    },
  }, ['images']),
}])

// The caller is the seat the MCP entrance resolved (never an argument); a fork cannot receive a later message.
export async function callShowImage({ args, from, fork = false, deliverMessage, tray = null }) {
  if (fork) throw Object.assign(new Error('SHOW_IMAGE_NOT_ALLOWED: a fork seat cannot receive a follow-up message'), { code: 'SHOW_IMAGE_NOT_ALLOWED', status: 403 })
  const { images } = args
  if (!Array.isArray(images) || images.length === 0) throw new Error('IMAGE_INVALID: images must be a non-empty array')
  const sent = images.map((image, index) => {
    if (!image || typeof image !== 'object' || !MIMES.includes(image.mime) || typeof image.data !== 'string' || !BASE64.test(image.data)
      || (image.label !== undefined && (typeof image.label !== 'string' || image.label.length > 200))) throw new Error(`IMAGE_INVALID: image ${index + 1}`)
    return { mime: image.mime, data: image.data }
  })
  // IT-01: the seat's tray decides between staging for the turn end and an immediate single message.
  if (tray) return tray.stage(from, images.map((image, index) => ({ ...sent[index], label: image.label?.trim() || '(no label)' })))
  const lines = images.map((image, index) => `${index + 1}. ${image.label?.trim() || '(no label)'}`)
  const receipt = await deliverMessage({ from: 'scheduler', target: from,
    message: `${images.length} image${images.length === 1 ? '' : 's'} from your show_image call, attached in this order:\n${lines.join('\n')}`, images: sent })
  return { queued: images.length, deliveryId: receipt?.delivery_id ?? receipt?.deliveryId ?? null }
}
