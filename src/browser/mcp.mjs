import { objectSchema } from '../mcp-schema.mjs'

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
    description: '現在のページのURL・タイトル・本文抜粋・操作可能な要素一覧（ボタン・リンク・入力欄）を取得する。',
    inputSchema: objectSchema({
      sessionId: { type: 'string', minLength: 1 },
    }, ['sessionId']),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'browser_interact',
    description: 'ブラウザセッション内の要素をクリック・文字入力・キー押下・スクロールする。',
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
    description: '現在のブラウザ画面のJPEGスクリーンショット（base64）を取得する。',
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

export async function callBrowserTool({ name, args, from, browser }) {
  if (!browser) throw Object.assign(new Error('BROWSER_UNAVAILABLE'), { code: 'BROWSER_UNAVAILABLE', status: 503 })
  switch (name) {
    case 'browser_open':
      return browser.openSession({ actorKind: 'bot', botId: from, url: args.url, profileMode: args.profileMode, engine: args.engine })
    case 'browser_navigate':
      return browser.navigate({ actorKind: 'bot', botId: from, sessionId: args.sessionId, url: args.url })
    case 'browser_snapshot':
      return browser.snapshot({ actorKind: 'bot', botId: from, sessionId: args.sessionId })
    case 'browser_interact':
      return browser.interact({ actorKind: 'bot', botId: from, ...args })
    case 'browser_screenshot': {
      const shot = await browser.screenshot({ actorKind: 'bot', botId: from, sessionId: args.sessionId })
      return { sessionId: args.sessionId, mime: shot.mime, bytes: Math.floor((shot.base64?.length ?? 0) * 0.75) }
    }
    case 'browser_handoff_to_owner':
      return browser.handoffToOwner({ botId: from, sessionId: args.sessionId, reason: args.reason })
    case 'browser_close':
      return browser.closeSession({ actorKind: 'bot', botId: from, sessionId: args.sessionId })
    default:
      throw new Error(`TOOL_NOT_FOUND: ${name}`)
  }
}
