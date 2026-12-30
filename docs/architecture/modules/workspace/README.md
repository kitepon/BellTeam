# ワークスペース（workspace）

担当：ミルク（`bot-52cb0967`）。Bot ワークスペースのファイル一覧・閲覧・直接編集（ETag 楽観ロック）、`ripgrep` 全文検索・ファジーファイル検索、Git status / Diff / Discard、選択行・Diff ハンクからの Bot 直接指示送信、隔離 HTML / Markdown / Mermaid プレビュー、および全クライアント（Apple / Windows / Android / Linux）共通のワークスペース Web パネルを所有する。

上部の構成（URL欄の中に ↻ ↵、副次操作は `…`）と、アプリ枠の閉じるボタンの契約（`panel-ticket` の `hostClose`、`close=1`、`/api/workspace/panel/close` への遷移をアプリが受けて閉じる）は共通パネル README の "Compact chrome" が正本。

「変更ファイル」欄はワークスペースのトップ（ウェルカム画面）だけに出し、ファイル・内蔵ブラウザ・Diff を開くと自動で隠す（共通パネル内の規則で、4OSのアプリ側に変更はない）。

パネルの状態遷移（タブ・空状態・右端レール・変更ファイル欄）は [src/workspace/README.md](../../../../src/workspace/README.md) が正本。全体計画とデータフローは [workspace-files-and-html-preview-plan.md](../../workspace-files-and-html-preview-plan.md) を参照。接続情報は [module.json](module.json) から [全体機能図](../../feature-map.md) へ合成する。

## 公開窓口（`provides`）

| 公開窓口 | 入力 | 出力・所有 |
| --- | --- | --- |
| `workspace-http` | オーナー認証済み HTTP（`/api/workspace/tree`, `/content`, `/entry`, `/search`, `/files`（`all=1` はファイル名を 20,000 件まで返し、超えれば `truncated: true`。`query=` は全ファイルから上位を返す）, `/diff`（一覧は件数だけ、`file=` でその1件の差分）, `/git-discard`, `/instruct`） | ローカル席は `seat-process`（`uid 1000`）でファイル操作・検索・Diff を実行。リモート席は一覧・文章の閲覧・保存だけを、`terminals :: connection.runOnTerminalStdin`（`python3 -c` と stdin の JSON、応答は 1 MiB まで、Windows 端末は `501 TERMINAL_OS_UNSUPPORTED`）で実行し、ほかの操作は `501`。Bot への抜粋付き指示送信は席を問わず本体が行う。内部入口（Bot）は `403` |
| `workspace-panel` | `POST /api/workspace/panel-ticket` および `GET /api/workspace/panel/*` | `roomId`（任意）を受けると、conversation の `room-access`（`requireRoom`）でルームのメンバーBotを解決し、`botId` をメンバーへ限定、`GET /api/workspace/room-members?roomId=` で登録済みメンバーを返す。パネルはメンバー切替ストリップを出し、メンバーごとの開いたタブを画面内だけで保持する（保存・記憶なし）。30 秒有効・単発の起動チケットを `/api/` 限定 `HttpOnly; SameSite=Strict` 短命セッションへ交換し、T3 Code 対抗の共通 Web パネル（エディタ・Diff・プレビュー・ライブブラウザ表示枠）を配信 |
| `workspace-html-preview` | `POST /api/workspace/preview-token` および `GET /api/workspace/preview/:token/*` | 短命スコープトークンを発行し、`sandbox="allow-scripts allow-downloads"`（不透明オリジン `null`）＋ `Access-Control-Allow-Origin: *` ＋ `Referrer-Policy: no-referrer` で相対 CSS / JS / 画像を含む HTML 資料を安全に描画 |

[接続情報](module.json) / [共通の変更手順](../../module-ownership.md)
