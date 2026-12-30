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
    description: '現在のページのURL・タイトル・本文抜粋（Open Shadow DOM含む）・操作可能な要素一覧（アクセシビリティツリー由来の安定した uid 付き、見えている要素が先）を取得する。includeBoxes=true で各要素の座標・サイズ box を返す。',
    inputSchema: objectSchema({
      sessionId: { type: 'string', minLength: 1 },
      maxInteractive: { type: 'integer', minimum: 1, maximum: 300 },
      maxText: { type: 'integer', minimum: 200, maximum: 50000 },
      includeBoxes: { type: 'boolean', description: '各要素の viewport 座標 box ({x,y,width,height}) を含める（既定 false）' },
    }, ['sessionId']),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'browser_interact',
    description: 'ブラウザセッション内の要素をクリック・ホバー・ドラッグ・フォーム入力(fill)・キータイプ(type)・ショートカット押下(press)・スクロールする。対象は snapshot の uid（最優先・Shadow DOM対応）または selector / text / x,y で指定する。drag は uid/x,y から toUid/toX,toY へドラッグする。includeSnapshot=false で応答の自動 snapshot を省略できる。',
    inputSchema: objectSchema({
      sessionId: { type: 'string', minLength: 1 },
      action: { type: 'string', enum: ['click', 'hover', 'drag', 'fill', 'type', 'press', 'scroll'] },
      uid: { type: 'string', description: 'browser_snapshot が返した要素 uid（例: "e1"）' },
      selector: { type: 'string' },
      text: { type: 'string' },
      value: { type: 'string', description: 'fill 時の設定値（input/textarea/select/contenteditable、チェックボックスは "true"/"false"）' },
      key: { type: 'string', description: 'press 時のキーまたは修飾キー組み合わせ（例: "Enter", "Escape", "Control+A", "Shift+Tab"）' },
      submitKey: { type: 'string', description: 'type 後に続けて押すキー（例: "Enter"）' },
      button: { type: 'string', enum: ['left', 'right', 'middle'] },
      dblClick: { type: 'boolean' },
      x: { type: 'number' },
      y: { type: 'number' },
      toUid: { type: 'string', description: 'drag のドロップ先要素 uid' },
      toSelector: { type: 'string' },
      toText: { type: 'string' },
      toX: { type: 'number' },
      toY: { type: 'number' },
      deltaX: { type: 'number' },
      deltaY: { type: 'number' },
      includeSnapshot: { type: 'boolean', description: '操作後の page snapshot を応答に含める（既定 true）' },
    }, ['sessionId', 'action']),
  },
  {
    name: 'browser_wait_for',
    description: '指定したテキスト（文字列または配列）や CSS セレクタが画面上に表示される（state="visible"）か消える（state="gone"）まで最大 timeoutMs 待機する（Open Shadow DOM 対応）。動画生成や非同期描画の完了待ちに使う。',
    inputSchema: objectSchema({
      sessionId: { type: 'string', minLength: 1 },
      text: { anyOf: [{ type: 'string', minLength: 1 }, { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } }] },
      selector: { type: 'string' },
      state: { type: 'string', enum: ['visible', 'gone'], description: '既定 visible' },
      timeoutMs: { type: 'integer', minimum: 200, maximum: 120000, description: '最大待機ミリ秒（既定 15000）' },
      includeSnapshot: { type: 'boolean', description: '完了後の page snapshot を応答に含める（既定 true）' },
    }, ['sessionId']),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'browser_upload',
    description: '自分の Bot ワークスペース内のファイル（filePath、最大 64 MiB）またはインライン Base64 データ（contentBase64 + fileName、リモート端末席対応・最大約 3 MiB: インライン送信の上限。これ以上は本体サーバー上の席の filePath を使う）をブラウザの <input type="file"> またはファイル選択ダイアログを開くボタン（uid / selector / text）へアップロードする。',
    inputSchema: objectSchema({
      sessionId: { type: 'string', minLength: 1 },
      filePath: { type: 'string', minLength: 1, description: 'サーバー上の自席ワークスペース内の相対/絶対パス（リモート端末席は contentBase64 を使う）' },
      contentBase64: { type: 'string', minLength: 1, description: 'リモート端末席などから直接送る場合の Base64 エンコード内容（デコード後 約 3 MiB まで。インライン送信の上限）' },
      fileName: { type: 'string', minLength: 1, description: 'contentBase64 利用時のファイル名（例: "frame.png"）' },
      uid: { type: 'string', description: 'input[type=file] またはアップロードボタンの uid' },
      selector: { type: 'string' },
      text: { type: 'string' },
      includeSnapshot: { type: 'boolean', description: '完了後の page snapshot を応答に含める（既定 true）' },
    }, ['sessionId']),
  },
  {
    name: 'browser_download',
    description: 'ブラウザのダウンロードを実行（uid / selector / text / x,y をクリック、または進行中・完了済みダウンロードを待機）し、完了したファイルをサイドカーから自席サーバーワークスペース（既定 work/downloads/）へ回収する。リモート端末席は返却された relativePath を browser_read_download で手元へ取得できる。',
    inputSchema: objectSchema({
      sessionId: { type: 'string', minLength: 1 },
      uid: { type: 'string', description: 'ダウンロードを開始するボタン・リンクの uid（省略時は既存ダウンロードを回収）' },
      selector: { type: 'string' },
      text: { type: 'string' },
      x: { type: 'number' },
      y: { type: 'number' },
      guid: { type: 'string', description: '特定のダウンロード GUID を指定する場合のみ' },
      saveDir: { type: 'string', description: 'Bot ワークスペース内の保存先フォルダ（既定 "work/downloads"）' },
      fileName: { type: 'string', description: '保存ファイル名の上書き（省略時はブラウザの推奨ファイル名）' },
      timeoutMs: { type: 'integer', minimum: 500, maximum: 300000, description: '完了待機ミリ秒（既定 60000、最大 300000）' },
    }, ['sessionId']),
  },
  {
    name: 'browser_read_download',
    description: 'browser_download が保存したファイルをチャンク単位（Base64、最大 4 MiB/回）で読み出す。リモート端末席が内蔵ブラウザで生成・ダウンロードした MP4 動画や画像を手元マシンへ回収するために使う。',
    inputSchema: objectSchema({
      relativePath: { type: 'string', minLength: 1, description: 'browser_download が返した relativePath（例: "work/downloads/veo-clip.mp4"）' },
      offset: { type: 'integer', minimum: 0, description: '読み出し開始バイト位置（既定 0）' },
      maxBytes: { type: 'integer', minimum: 1024, maximum: 4194304, description: '1回あたりの最大読み出しバイト数（既定 2097152、最大 4194304）' },
    }, ['relativePath']),
    annotations: { readOnlyHint: true },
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
    name: 'browser_ux_audit',
    description: 'URL の画面品質を測る（読み取り専用）。Cookie を持たない使い捨てタブで開き、HTTP status・html lang・title・console/ページエラー・横あふれ・文字のコントラスト比・44x44 未満の操作対象・prefers-reduced-motion の効き・先頭 viewport のスクリーンショット（画像ブロック）を返す。viewports 省略時は 390x844@100% と 320x700@200%。内部ホスト・非 http(s) は拒否する。',
    inputSchema: objectSchema({
      url: { type: 'string', minLength: 1, description: '測る http/https URL' },
      viewports: { type: 'array', minItems: 1, maxItems: 4, items: objectSchema({ width: { type: 'integer', minimum: 200, maximum: 2000 }, height: { type: 'integer', minimum: 200, maximum: 3000 }, zoomPercent: { type: 'integer', minimum: 50, maximum: 500 } }, ['width', 'height']) },
      zoomPercent: { type: 'integer', minimum: 50, maximum: 500, description: 'zoomPercent を持たない viewport の拡大率（既定 100）' },
      reducedMotion: { type: 'boolean', description: 'prefers-reduced-motion: reduce を試す（既定 true）' },
    }, ['url']),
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
    name: 'browser_sign_in',
    description: 'パスワードを見ずに、許可されたサイトへサインインする。自分の per_bot セッションでサインイン画面（https）を開いた状態で呼ぶ。返るのは status だけ（値は返らない）。form_passed は入力欄を通過したことを表すので、browser_snapshot でサインインできたか確かめる。CAPTCHA・拒否・知らない画面は1回で止め、オーナーへの操作引き継ぎ（status: handoff）にする。denied / not_registered / origin_mismatch などは資格情報の管理担当へ伝える。',
    inputSchema: objectSchema({
      sessionId: { type: 'string', minLength: 1 },
      login: { type: 'string', minLength: 1, description: 'ログインの短い名前（例: "moneyforward"）' },
    }, ['sessionId', 'login']),
  },
  {
    name: 'browser_runtime_status',
    description: '内蔵ブラウザの実行環境（Chromiumを動かす別コンテナ）の状態を読む（読み取り専用・引数なし）。state（ready/degraded/unreachable/recovering/updating/unknown）、版と本体の版への一致、枠ごとの状態、直近の詰まりと立て直し、確認時刻を返す。再起動はできない（更新センターの操作だけ）。このインストールにブラウザ実行環境が無ければ state は absent。',
    inputSchema: objectSchema({}, []),
    annotations: { readOnlyHint: true },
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
async function withPage(browser, from, result, includeSnapshot = true) {
  if (includeSnapshot === false) return result
  const page = await browser.snapshot({ actorKind: 'bot', botId: from, sessionId: result.sessionId }).catch(() => null)
  return { ...result, page }
}

export async function callBrowserTool({ name, args, from, browser }) {
  if (!browser) throw Object.assign(new Error('BROWSER_UNAVAILABLE'), { code: 'BROWSER_UNAVAILABLE', status: 503 })
  if (name === 'browser_runtime_status') return (await browser.runtime?.snapshot()) ?? { state: 'absent' }
  browser.assertRuntimeUsable?.() // BROWSER_RUNTIME_UPDATING while the restart job runs: the turn sees a tool error and continues
  switch (name) {
    case 'browser_open':
      return withPage(browser, from, await browser.openSession({ actorKind: 'bot', botId: from, url: args.url, profileMode: args.profileMode, engine: args.engine }))
    case 'browser_navigate':
      return withPage(browser, from, await browser.navigate({ actorKind: 'bot', botId: from, sessionId: args.sessionId, url: args.url }))
    case 'browser_snapshot':
      return browser.snapshot({ actorKind: 'bot', botId: from, sessionId: args.sessionId, maxInteractive: args.maxInteractive, maxText: args.maxText, includeBoxes: args.includeBoxes })
    case 'browser_interact': {
      const { includeSnapshot = true, ...rest } = args
      return withPage(browser, from, { sessionId: args.sessionId, ...(await browser.interact({ actorKind: 'bot', botId: from, ...rest })) }, includeSnapshot)
    }
    case 'browser_wait_for': {
      const { includeSnapshot = true, ...rest } = args
      return withPage(browser, from, { sessionId: args.sessionId, ...(await browser.waitFor({ actorKind: 'bot', botId: from, ...rest })) }, includeSnapshot)
    }
    case 'browser_upload': {
      const { includeSnapshot = true, ...rest } = args
      return withPage(browser, from, { sessionId: args.sessionId, ...(await browser.upload({ actorKind: 'bot', botId: from, ...rest })) }, includeSnapshot)
    }
    case 'browser_download':
      return { sessionId: args.sessionId, ...(await browser.download({ actorKind: 'bot', botId: from, ...args })) }
    case 'browser_read_download':
      return browser.readDownload({ botId: from, relativePath: args.relativePath, offset: args.offset, maxBytes: args.maxBytes })
    case 'browser_screenshot': {
      const shot = await browser.screenshot({ actorKind: 'bot', botId: from, sessionId: args.sessionId })
      return {
        sessionId: args.sessionId, mime: shot.mime, bytes: Math.floor((shot.base64?.length ?? 0) * 0.75),
        ...(shot.base64 ? { [MCP_IMAGE]: { data: shot.base64, mimeType: shot.mime || 'image/jpeg' } } : {}),
      }
    }
    case 'browser_ux_audit': {
      const { screenshot, ...report } = await browser.uxAudit({ botId: from, ...args })
      return { ...report, screenshot: screenshot ? { mime: 'image/png', bytes: Math.floor(screenshot.length * 0.75) } : null, ...(screenshot ? { [MCP_IMAGE]: { data: screenshot, mimeType: 'image/png' } } : {}) }
    }
    case 'browser_sign_in':
      return browser.signIn({ botId: from, sessionId: args.sessionId, login: args.login })
    case 'browser_handoff_to_owner':
      return browser.handoffToOwner({ botId: from, sessionId: args.sessionId, reason: args.reason })
    case 'browser_close':
      return browser.closeSession({ actorKind: 'bot', botId: from, sessionId: args.sessionId })
    default:
      throw new Error(`TOOL_NOT_FOUND: ${name}`)
  }
}
