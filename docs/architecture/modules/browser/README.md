# 内蔵ブラウザ（browser）

担当：インク（`bot-16925e6c`）。BellTeam のオンデマンド隔離 Chromium サイドカー制御、`builtin` / `external` 切替、3 種のプロファイル（`owner` 直接ログイン / `shared` / `per_bot`）分離、Bot 向けブラウザ操作 MCP（`seat-mcp` 相乗り）、および指揮官向けライブ映像配信・操作引き継ぎ（案A：CDP Screencast ＋ パネル側アドレスバー・タブ切替・OAuth ポップアップ自動追従）を所有する。

全体計画とデータフローは [workspace-files-and-html-preview-plan.md](../../workspace-files-and-html-preview-plan.md) を参照。接続情報は [module.json](module.json) から [全体機能図](../../feature-map.md) へ合成する。

## 公開窓口（`provides`）

| 公開窓口 | 入力 | 出力・所有 |
| --- | --- | --- |
| `browser-mcp` | 内部 `seat-mcp` 経由の `browser_open`, `browser_navigate`, `browser_snapshot`, `browser_interact`, `browser_screenshot`, `browser_handoff_to_owner`, `browser_close` | `(builtin \| external) × (owner \| shared \| per_bot)` を解決し、タブ所有権バインディングの下でページ操作を実行 |
| `browser-live-ws` | オーナー認証済み `/api/browser/sessions*` および `WS /api/browser/sessions/:id/ws` | CDP Screencast フレーム配信、マウス／キー／タッチ／1行テキスト流し込み入力、URL・戻る/進む・タブ切替（OAuth ポップアップ追従）、プロファイル 1（`owner`）の直接ログイン起動を提供。ルーム右ペイン（`roomId` 付きパネル）では workspace がメンバー Bot の `ownerBotId` を持つセッションとオーナー/共有セッションをセッションタブに並べ、WS は選択中の1本だけを開く（切替で前の WS を閉じ、サーバーは購読者0で screencast を止める。Chromium・メモリは増えない）。公開契約・データの流れは不変。各セッションは直近の1フレーム（`lastFrame`）を持ち、後から接続した端末へ接続直後に送る（静止ページでも空白にならない）。アクティブなタブが変わった時・購読者が0になった時・セッション終了時に破棄し、古い絵は出さない。セッション開始時は既存のオーナー通知ストリーム（`GET /api/events`、`event: messages`）へ `type: "browser_session_opened"` を足すだけの追加通知を流す（`sessionId` / `ownerBotId` / `currentUrl` / `previousCountForBot` / `activeCountForBot` / `previousTotalCount` / `activeTotalCount`。Botごとの 0→1 が自動表示の合図）。流す口は `application-services` の既存 `notify` で、ストリーム自体は会話モジュールのもの |
| `browser-settings` | `GET/PATCH /api/settings/browser` および Bot 個別 `browser` 上書き設定 | 共通ブラウザ設定（既定 `builtin` × `shared`）と Bot 単位の上書きスキーマ・検証 |

[接続情報](module.json) / [共通の変更手順](../../module-ownership.md)

## DOM ミラー（Phase 1、既定の表示方式）

設計の正本は [browser-dom-webrtc-hybrid-design.md](/srv/bellteam/bots/bot-7b140b27/docs/browser-dom-webrtc-hybrid-design.md)（トロニー）。`browser-live-ws` への追加メッセージだけで、既存の `state` / `frame` / `mouse` / `wheel` / `key` / `insertText` は変えない。

| 部品 | 内容 |
| --- | --- |
| `dom-mirror.mjs` | ページ内で動く取り込み式（複製したDOMから script/noscript/object/embed・`on*` を除き、入力値・CSSOM（`<style>` と adoptedStyleSheets）を書き出し、操作できる要素へ `data-bt-id` を付ける。password の値は空）と、本体側の2段目の洗浄 `sanitizeMirrorHtml`（script 類・`on*`・`javascript:`・`srcdoc` を除き、CSP の meta と `<base>` を入れる）。変更の知らせは CDP バインディング（`btDomChanged`）で、見ている間だけ鳴る |
| `drivers.mjs`（sidecar） | `startDomWatch` / `stopDomWatch` / `domSnapshot` / `domInput`。外部（chrome-ops）のドライバーは持たないので `renderMode=video`（理由 `dom_unsupported`）のまま |
| `engine.mjs` | セッションごとに `pinned`（auto/dom/video）・`renderMode`・直近の `dom_snapshot`。`startStream` / `stopStreams` / `setMode` が dom と video の**どちらか一方だけ**を動かす（二重配信なし） |

状態の移り方（自分で抜けられる）:

| 起点 | 結果 |
| --- | --- |
| 接続（auto）かつドライバーが対応 | `renderMode: dom, default` を送り、`dom_snapshot` を送る。2台目以降は取り込み済みの絵を即送る |
| 取り込みの合図（`large_canvas_or_webgl` 15%・`active_video` 10%・`large_cross_origin_iframe` 15%）／洗浄後 1.5MiB 超（`dom_size_limit`）／取り込み失敗（`dom_render_error`）／クライアントの `domFallback`（auto の時だけ） | `renderMode: video, <reason>`。DOM の見張りを止め、Screencast を始める |
| `setRenderMode` `pinned: dom|video` | その方式に固定（理由 `user`）。固定中は自動で動かない。`auto` は DOM を試し直す |
| auto で video に落ちた後に URL が変わる | もう一度 DOM を試す（ページごとの再判定） |
| 購読者が0 | DOM の見張りも Screencast も止め、直近の絵も捨てる（再接続で再開） |

メッセージ（追加分）: サーバー→クライアント `renderMode` / `dom_snapshot`（`seq` は増える一方、変化は約150msまとめて再取得）/ `dom_scroll`（ページのスクロール。Bot の `browser_interact` の結果も含む）。クライアント→サーバー `setRenderMode` / `domFallback` / `domInput`（`click`・`input`・`key`・`scroll`。`btId` の要素を本物のページで先に探し、無ければ `x,y`）。形は設計書 §5 のとおり。`dom_unsupported` は設計書の理由一覧への追加（外部ドライバー向け）。

## Chromium サイドカー（任意の配布、モリー）

内蔵ブラウザの `builtin` は、別コンテナ `bellteam-browser`（Xvfb ＋ GUI Chromium）へ `POST /v1/profiles/ensure` して、そのプロファイルの CDP 入口を得る。入れない設置では `BROWSER_SIDECAR_UNAVAILABLE`（503）を返し、他の機能は変わらない。

| 接続 | 内容 |
| --- | --- |
| 本体 → サイドカー | `BELLTEAM_BROWSER_SIDECAR`（既定 unix ソケット `/run/bellteam-browser/sidecar.sock`、任意配布では `http://bellteam-browser:7788`）。`/v1/profiles/ensure`、`/healthz`、CDP の WebSocket 中継 `/v1/cdp/<slot>`（Host を loopback に直し、Origin は落とす） |
| サイドカー → 外 | 起動時に `entrypoint.sh` が iptables の OUTPUT で 10/8・172.16/12・192.168/16・169.254/16・100.64/10・127/8（lo 以外）・0/8・multicast を拒否し、確認してから uid 1002・権限なしに落とす。失敗すれば終了する（規則なしで Chromium は起動しない） |
| 配布 | `distribution/server/compose.browser-sidecar.yaml` を `COMPOSE_FILE` へ足す（既定オフ）。画像 `ghcr.io/kitepon/bellteam-browser` は `publish-browser-sidecar.yml`（main の手動実行）。本体のサービスへは環境変数1つだけで、保存先は足さない（更新側の保存先検査は `bellteam` サービスだけを読む）。プロファイルは専用 volume `browser-profiles` |

既知の限り：Chromium のサンドボックスは Docker 既定の seccomp で動かないため `--no-sandbox`（コンテナを境界とする）。同じ Compose ネットワーク上の他コンテナは制御口へ届く（本体とサイドカーだけの網）。
