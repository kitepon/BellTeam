import { objectSchema } from '../mcp-schema.mjs'

// Same symbol seat-mcp reads to attach an image block to a tool result (Symbol.for, so no import from the members module).
const MCP_IMAGE = Symbol.for('bellteam.mcp.image')

export const browserTools = Object.freeze([
  {
    name: 'browser_open',
    description: '内蔵隔離ブラウザ（または設定された外部Chrome）で新しいセッションを開き、指定URLへ移動する。プロファイル省略時はBot個別上書きまたは共通設定（owner/shared/per_bot）に従う。',
    inputSchema: objectSchema({
      url: { type: 'string', minLength: 1, description: '開く http/https URL' },
      profileMode: { type: 'string', enum: ['owner', 'shared', 'per_bot'] },
      engine: { type: 'string', enum: ['builtin', 'external'] },
    }, ['url']),
  },
  {
    name: 'browser_navigate',
    description: '自分が開いたブラウザセッションを指定URLへ遷移させる。',
    inputSchema: objectSchema({
      sessionId: { type: 'string', minLength: 1 },
      url: { type: 'string', minLength: 1 },
    }, ['sessionId', 'url']),
  },
  {
    name: 'browser_snapshot',
    description: '現在のページのURL・タイトル・本文抜粋・操作可能な要素一覧（ボタン・リンク・入力欄。見えている要素が先）を取得する。要素は既定80件まで（maxInteractive で300件まで）、totalInteractive が総数。',
    inputSchema: objectSchema({
      sessionId: { type: 'string', minLength: 1 },
      maxInteractive: { type: 'integer', minimum: 1, maximum: 300 },
      maxText: { type: 'integer', minimum: 200, maximum: 50000 },
    }, ['sessionId']),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'browser_interact',
    description: 'ブラウザセッション内の要素をクリック・文字入力・キー押下・スクロールする。click は selector（CSS、text=表示文字、CSS:has-text("文字")）か text（表示文字・aria-label）か x,y で指定する。見つからない・見えない時はエラーを返す（ok は本当に操作した時だけ）。',
    inputSchema: objectSchema({
      sessionId: { type: 'string', minLength: 1 },
      action: { type: 'string', enum: ['click', 'type', 'press', 'scroll'] },
      selector: { type: 'string' },
      text: { type: 'string' },
      key: { type: 'string' },
      x: { type: 'number' },
      y: { type: 'number' },
      deltaY: { type: 'number' },
    }, ['sessionId', 'action']),
  },
  {
    name: 'browser_screenshot',
    description: '現在のブラウザ画面のJPEGスクリーンショットを画像として取得する（結果の本文には mime と bytes）。',
    inputSchema: objectSchema({
      sessionId: { type: 'string', minLength: 1 },
    }, ['sessionId']),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'browser_handoff_to_owner',
    description: 'ログインや2段階認証・CAPTCHA等でオーナーの手動操作が必要な時、ワークスペースのライブブラウザ枠へ操作引き継ぎを依頼する。',
    inputSchema: objectSchema({
      sessionId: { type: 'string', minLength: 1 },
      reason: { type: 'string', minLength: 1 },
    }, ['sessionId', 'reason']),
  },
  {
    name: 'browser_close',
    description: '自分が開いたブラウザセッションを閉じてリソースを解放する。',
    inputSchema: objectSchema({
      sessionId: { type: 'string', minLength: 1 },
    }, ['sessionId']),
  },
])

// Default snapshot after open/navigate/interact (README "page"): goes through browser.snapshot, so noSecretCapture still refuses; any failure -> page: null.
async function withPage(browser, from, result) {
  const page = await browser.snapshot({ actorKind: 'bot', botId: from, sessionId: result.sessionId }).catch(() => null)
  return { ...result, page }
}

export async function callBrowserTool({ name, args, from, browser }) {
  if (!browser) throw Object.assign(new Error('BROWSER_UNAVAILABLE'), { code: 'BROWSER_UNAVAILABLE', status: 503 })
  switch (name) {
    case 'browser_open':
      return withPage(browser, from, await browser.openSession({ actorKind: 'bot', botId: from, url: args.url, profileMode: args.profileMode, engine: args.engine }))
    case 'browser_navigate':
      return withPage(browser, from, await browser.navigate({ actorKind: 'bot', botId: from, sessionId: args.sessionId, url: args.url }))
    case 'browser_snapshot':
      return browser.snapshot({ actorKind: 'bot', botId: from, sessionId: args.sessionId, maxInteractive: args.maxInteractive, maxText: args.maxText })
    case 'browser_interact':
      return withPage(browser, from, { sessionId: args.sessionId, ...(await browser.interact({ actorKind: 'bot', botId: from, ...args })) })
    case 'browser_screenshot': {
      const shot = await browser.screenshot({ actorKind: 'bot', botId: from, sessionId: args.sessionId })
      return {
        sessionId: args.sessionId, mime: shot.mime, bytes: Math.floor((shot.base64?.length ?? 0) * 0.75),
        ...(shot.base64 ? { [MCP_IMAGE]: { data: shot.base64, mimeType: shot.mime || 'image/jpeg' } } : {}),
      }
    }
    case 'browser_handoff_to_owner':
      return browser.handoffToOwner({ botId: from, sessionId: args.sessionId, reason: args.reason })
    case 'browser_close':
      return browser.closeSession({ actorKind: 'bot', botId: from, sessionId: args.sessionId })
    default:
      throw new Error(`TOOL_NOT_FOUND: ${name}`)
  }
}
