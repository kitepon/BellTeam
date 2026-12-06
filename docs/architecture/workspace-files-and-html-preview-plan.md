# BellTeam ワークスペース（T3 Code 対抗エディタ・Diff・隔離HTMLプレビュー）＆ 内蔵ブラウザ 設計計画書（改訂版）

## 1. 目的と背景

現在の BellTeam には次の 2 つの機能空白がある。
1. **コード検品・ファイル編集・HTML 資料閲覧の欠如**：T3 Code 等の開発ハーネス UI と比べ、Bot が作成・変更したファイルを BellTeam アプリから高速検索・シンタックスハイライト閲覧・直接編集・Side-by-Side Diff 検品する仕組みがなく、選択行や Diff ハンクから直接 Bot へ修正指示を飛ばす導線や、相対 CSS / JS / 画像を含む HTML 資料・Mermaid 図をその場で安全に表示するプレビュー機能もない。
2. **Bot 用ビルトインブラウザの欠如**：メインサーバー上の Bot（120体超）が自分で使える内蔵ブラウザが存在せず、ブラウザ操作のたびにオーナーの手元端末の Chrome を借りる形になっており、オーナーの作業に干渉する。

本計画では、BellTeam 本体のネイティブ UI（チャット・メンバー・設定・決裁箱・相関図・工程表）を維持したまま、次の **2 つの新モジュール** と **1 つの標準外部製品連携** を導入し、iPhone / iPad / Mac / Windows / Linux / Android の全プラットフォームへ一貫した公開契約で届ける。

- **`workspace` モジュール（担当：ミルク `bot-52cb0967`）**：ファイルツリー・閲覧・直接編集（ETag 楽観ロック・アトミック保存）、`ripgrep` 全文検索＆ファジーファイルジャンプ、Git status / Diff（Side-by-Side / Unified）・Discard、選択行／Diff ハンクからの Bot チャット直接指示送信、隔離 HTML / Markdown / Mermaid プレビュー、および全クライアント共通のワークスペース Web パネル。
- **`browser` モジュール（担当：インク `bot-16925e6c`）**：サーバー側ビルトイン隔離 Chromium サイドカー制御、外部ブラウザ切替、3 種のプロファイル管理（`owner` 直接ログイン / `shared` / `per_bot`）、`seat-mcp` 経由の Bot 向けブラウザ操作 MCP、指揮官向けライブ映像配信＆操作引き継ぎ（案A：CDP Screencast ＋ パネル側自前アドレスバー・タブ切替・OAuth ポップアップ自動追従）。
- **`chrome-ops-mcp`（担当：イサベル `bot-2e8ca15c`・標準外部製品）**：Lattice・Aiterm と同様に BellTeam の標準外部製品として公開契約ポート経由で接続し、`external` モード時の実 Chrome ページ操作および Chrome 拡張開発・DevTools 監査を担う。

---

## 2. オーナー確定方針（Locked Decisions）

| 項目 | 確定内容 |
|---|---|
| **UI 構成（ハイブリッド）** | BellTeam 本体はネイティブのまま。**ワークスペース枠（ツリー・マルチタブハイライトエディタ・検索・Git Diff・隔離プレビュー・ライブブラウザ枠）のみ共通 Web パネル 1 本**（ビルド不要の自己完結 ESM）で構築し、Apple（`WKWebView`）・Windows（`WebView2`）・Android（`Android.Webkit.WebView`）に埋め込む。Linux は初日から既定ブラウザで全機能を利用可（WebKitGTK 埋め込みも同契約で対応可）。 |
| **Web パネル＆WS 認証** | ネイティブアプリが既存のオーナー認証で `POST /api/workspace/panel-ticket` を呼び、30 秒有効・単発の `ticket` を取得。初回 `GET /api/workspace/panel/open?ticket=...` で `/api/` スコープ限定の `HttpOnly; SameSite=Strict` 短命セッションへ交換して URL から `ticket` を消去する。全 OS の WebView・Linux 既定ブラウザ・WebSocket 接続を単一経路に統一する。ルーム右ペインは `panel-ticket` に任意の `roomId` を付ける。workspace は conversation の `room-access` でメンバーBotを解決し（`GET /api/workspace/room-members`）、パネル上部のメンバー切替でメンバー全員の開いたファイル/HTML/ブラウザ枠を軽く切り替える（タブは画面内保持のみ・記憶なし。ブラウザ枠はインクの `browser-live-ws` の既存経路）。 |
| **モジュール分担** | **ミルク（`workspace`）** と **インク（`browser`）** の 2 モジュール完全分離。接点はライブブラウザ WS と設定参照の公開契約のみ。 |
| **ファイル閲覧・編集・検品（T3 Code 対抗）** | セルフホスト前提で **OS 権限（`bell` / `uid 1000`）で読み書き可能な範囲を閲覧・編集可**（リモート席は `terminals` の固定 SSH 経由で透過実行）。開き始めは対象 Bot の `projectRoot`、ワンタップで `/srv/bellteam/shared` や `/` へ移動可。シンタックスハイライト、マルチタブ、`Cmd/Ctrl+P` ジャンプ、`ripgrep` 全文検索、Side-by-Side / Unified Git Diff、Discard、および **選択行・Diff ハンクから対象 Bot へ抜粋付きで直接指示を送信する連携** を標準搭載する。 |
| **ブラウザ実行エンジン（軸1）** | 共通設定で **`builtin`（サーバー側ビルトインブラウザ・既定）** と **`external`（登録端末の外部 Chrome：`chrome-ops-mcp` 経由）** を選択可能。Bot 個別設定で上書き可。 |
| **ブラウザプロファイル（軸2・直接ログイン方式）** | 共通設定で **`owner`（プロファイル1：オーナーが内蔵ブラウザのライブ画面から Google アカウント等へ直接ログインして永続保持）**／**`shared`（プロファイル2：BellTeam 共通・既定）**／**`per_bot`（プロファイル3：Bot 個別）** を選択可能。Bot 個別設定で上書き可。OS 鍵によるローカル Chrome DB 復号・コピーは行わない（Windows `v20` App-Bound Encryption・Mac App Store 審査・DBSC 失効を回避）。 |
| **ライブブラウザ UI（案A 採用）** | CDP `Page.startScreencast` ＋ **Web パネル上部の自前アドレスバー・戻る/進む/再読込・タブ切替バー（OAuth ポップアップ自動追従＆認証後自動復帰）・iPhone 用 1 行テキスト流し込みバー** で構成する。追加 npm 依存ゼロ（Node 標準 RFC6455 実装）で複数 Bot 同居時のタブ所有権を厳格分離する。 |
| **内蔵ブラウザの資源・起動構成** | メインサーバー（64 GiB）上に専用サイドカーコンテナ（`mem_limit: 4g`, `shm_size: 1gb`, `init: true`）を配置。極小ランチャーのみ常駐し、`Xvfb` 上の通常 GUI モード Chromium（自動化フラグ抑制・`--password-store=basic`）をオンデマンド起動・アイドル自動回収する。 |
| **イサベル製品の扱い** | `chrome-ops-mcp` はコード吸収せず標準外部製品として公開契約で接続。`external` 用のページ操作口を追加しつつ、拡張開発席向けの `extension_dev_*`・DevTools 観測ツールも隠さず維持する。 |

---

## 3. モジュール境界・所有権と公開契約

| モジュール | 担当 Bot | 種別 | 提供ポート (`provides`) | 主な利用ポート (`uses`) |
|---|---|---|---|---|
| `workspace` | ミルク (`bot-52cb0967`) | 新規・内部 | `workspace-http`, `workspace-panel`, `workspace-html-preview` | `members:registry`, `runtime:seat-process`, `terminals:connection`, `conversation:messages`, `usage:auth`, `browser:browser-live-ws`, `browser:browser-settings` |
| `browser` | インク (`bot-16925e6c`) | 新規・内部 | `browser-mcp`, `browser-live-ws`, `browser-settings` | `members:registry`, `usage:settings`, `usage:notify`, `runtime:seat-process`, `terminals:connection`, `integration:HTTP/MCP`, `web:ws-upgrade`, `chrome-ops:chrome-ops.mcp (...)` |
| `chrome-ops` | イサベル (`bot-2e8ca15c`) | 外部製品 | `chrome-ops.mcp (page/snapshot/interact/devtools/extensions)` | —（単独製品として独立保守） |
| `web` | アドミ (`bot-1f622329`) | 既存・内部 | `gateway`, `ratchet-rules-api`, `ws-upgrade` | `/api/*` と `/healthz` 以外の `410` 契約を維持したまま、`/api/browser/sessions/:id/ws` の WebSocket `Upgrade` を業務プロセスへ中継 |
| `integration` / `runtime` | モリー (`bot-39be7047`) | 既存・内部 | `HTTP/MCP`, `HTTP/SSE`, `seat-process` | `workspace`・`browser` の親配線、`seat-mcp` 登録、Chromium サイドカー Compose 構成 |
| `apple` / `windows` / `linux` / `android` | ラピ / アニス / ネオン | クライアント | `public` | `workspace:workspace-panel`（ワンタイムチケット発行＋WebView / 既定ブラウザ起動＋チャット内パス直開き） |

---

## 4. アーキテクチャとデータフロー

```mermaid
flowchart TB
  subgraph Clients["4 クライアント（ラピ / アニス / ネオン）"]
    App["Apple WKWebView / Windows WebView2 / Android WebView / Linux 既定ブラウザ"]
  end

  subgraph Gateway["web-gateway（アドミ）"]
    GW["/api/* 転送 + WS Upgrade 中継（非 /api/* は 410 維持）"]
  end

  subgraph Workspace["workspace モジュール（ミルク）"]
    Ticket["ワンタイム panel-ticket -> HttpOnly 短命セッション"]
    Panel["共通 Web パネル（マルチタブ ハイライトエディタ / Diff / 検索 / ライブ枠）"]
    FilesAPI["Workspace Files / Search / Git Diff API"]
    Preview["隔離 HTML プレビュー (/api/workspace/preview/:token/*, sandbox opaque origin)"]
    SendLine["選択行・Diff ハンク -> Bot 直接指示送信"]
  end

  subgraph Browser["browser モジュール（インク）"]
    Router["Engine Router: (builtin | external) × (owner | shared | per_bot)"]
    LiveWS["案A Live WS: Screencast + URLバー + タブ切替 + OAuth追従 + 文字流し込み"]
    BMCP["seat-mcp: browser_* ツール（128席 待機メモリ増ゼロ）"]
  end

  subgraph Exec["実行・外部境界"]
    LocalFS["ローカル: bellteam-seat-exec (uid 1000)"]
    RemoteFS["リモート: terminals.runRemote (固定 SSH)"]
    Sidecar["Chromium サイドカー (Xvfb + GUI Chromium, 4GiB, shm 1GiB, RFC1918遮断)"]
    ChromeOps["chrome-ops-mcp（イサベル・外部実 Chrome）"]
  end

  App -->|"POST /api/workspace/panel-ticket -> open"| GW --> Ticket --> Panel
  Panel --> FilesAPI --> LocalFS & RemoteFS
  Panel -->|"sandbox='allow-scripts allow-downloads'"| Preview
  Panel --> SendLine
  Panel <-->|"WS /api/browser/sessions/:id/ws"| LiveWS --> Router
  BMCP --> Router
  Router -->|"builtin"| Sidecar
  Router -->|"external"| ChromeOps
```

---

## 5. 安全装置と自己復帰（Guards & Self-Exit）

1. **オーナー認証強制（Bot 内部入口 `403`）**：`/api/workspace/*`（プレビュー単発トークン口を除く）および `/api/browser/sessions/*` は内部リスナー（`internal: true`）からの呼び出しをすべて `403` で遮断する。
2. **HTML プレビューの不透明オリジン隔離＋浅階層保護＋CORS 対応**：
   - `iframe` は `sandbox="allow-scripts allow-downloads"`（`allow-same-origin` なし＝`null` オリジン）で描画し、BellTeam 本体の Cookie やストレージへ一切触れさせない。
   - `Access-Control-Allow-Origin: *` を付与して `null` オリジン内の ES Modules / 相対 `fetch` / Web フォントを正常動作させつつ、`Referrer-Policy: no-referrer`・`X-Content-Type-Options: nosniff`・CSP `form-action 'none'` でトークン漏洩を遮断する。
   - `/`・`/home/bell` 直下・`/srv/bellteam` 直下・`/srv/bellteam/bots` 直下など浅い階層のプレビューと、`.env*` / `.git` / `.claude` / `.ssh` 等の秘密ドットファイル配信を拒否する。
3. **保存時 `expectedEtag` 楽観ロック＋サイズ上限＋アトミック書込**：ファイル読込・保存に上限（8 MiB）を設け、不一致時は `409 FILE_MODIFIED` と最新 ETag を返してパネル上で差分確認・再読込・強制上書きを選択可能にする。
4. **`shared` / `owner` プロファイルのタブ所有権バインディング**：同一 Chromium プロセス内の複数タブ利用時、`sessionId` ごとに許可された `targetId`（およびその `openerId` 子ポップアップ）のみ操作・閲覧を許可し、他 Bot の作業中タブへの干渉を防ぐ。
5. **サイドカーの資源上限と内部網遮断**：`mem_limit: 4g`・`shm_size: 1gb`・`init: true`・同時セッション上限・アイドル自動終了に加え、サイドカーから `host.docker.internal`・RFC1918 プライベート帯・リンクローカル・CGNAT（Tailscale）帯への直接接続を遮断する。

---

## 6. 段階的 PR 構成と展開計画

※現在進行中の総合監査（`comprehensive-audit/bellteam-20261206`）と干渉しないよう、すべて非デフォルトブランチ上の Draft PR として先行整備し、`main` 採用時期はトロニーが監査区切りと調整する。

1. **PR 1（本 PR）**：`workspace` / `browser` / `chrome-ops` のモジュール定義（`module.json`・`README.md`）、`web` / `integration` / 4 クライアントの接続更新、`feature-map.md` 再生成、本計画書の登録。
2. **PR 2**：`workspace` モジュール本体（ワンタイムチケット認証、ローカル／リモート透過 FS・`ripgrep`・Git Diff/Discard、隔離 HTML プレビュー、選択行→Bot 指示送信、T3 Code 対抗共通 Web パネル）＋単体テスト。
3. **PR 3**：`browser` モジュール本体（設定スキーマ、プロファイル 1/2/3 ルーター、案A ライブ画面＆OAuth ポップアップ追従 WS、`seat-mcp` ツール群、`chrome-ops-mcp` アダプタ、`http-gateway.mjs` WS Upgrade 中継、`Xvfb`＋Chromium サイドカー構成）＋単体テスト。
4. **Phase 2（各担当並列）**：ラピ（Apple `WKWebView` 枠）・アニス（Windows `WebView2` 枠）・ネオン（Android `WebView` 枠＋Linux 既定ブラウザ起動）・イサベル（`chrome-ops-mcp` ページ操作契約追加）→ センチ受入試験 → 本番反映・一斉配布。
