# 内蔵ブラウザ（browser）

担当：インク（`bot-16925e6c`）。BellTeam のオンデマンド隔離 Chromium サイドカー制御、`builtin` / `external` 切替、プロファイル＆プロセス分離（`per_bot`＝Bot ごとに独立した Xvfb ＋ Chromium プロセス `seat-<botId>` でフォーカス・描画・クラッシュ競合を防止／`shared`＝共有プロセス `shared`／`owner`＝オーナー常駐プロセス `owner`、Gemini 席は席ごとの独立プロセス `gemini-<botId>`、保存先 `/srv/bellteam/state/browser-profiles/<slot>`）、Bot 向けブラウザ操作 MCP（`seat-mcp` 相乗り）、および指揮官向けライブ映像配信・操作引き継ぎ（案A：CDP Screencast ＋ パネル側アドレスバー・タブ切替・OAuth ポップアップ自動追従）を所有する。

全体計画とデータフローは [workspace-files-and-html-preview-plan.md](../../workspace-files-and-html-preview-plan.md) を参照。接続情報は [module.json](module.json) から [全体機能図](../../feature-map.md) へ合成する。

## 公開窓口（`provides`）

| 公開窓口 | 入力 | 出力・所有 |
| --- | --- | --- |
| `browser-mcp` | 内部 `seat-mcp` 経由の `browser_open`, `browser_navigate`, `browser_snapshot`, `browser_interact`, `browser_wait_for`, `browser_upload`, `browser_download`, `browser_read_download`, `browser_screenshot`, `browser_ux_audit`, `browser_handoff_to_owner`, `browser_close` | `builtin \| external` と `profileMode`（`per_bot` 既定→`seat-<botId>`、`shared`→`shared`、`owner`→`owner`）を解決し、独立 Xvfb＋Chromium プロセスとタブ所有権バインディングの下で AX ツリー `uid` 操作・ファイル入出力（リモート端末席向けの Base64 アップロード／チャンク回収含む）を実行。非 `owner` スロットは最後のセッション終了時にサイドカープロセスごと自動回収。`browser_snapshot` の `<input type=password>` は AX ツリーに型が無いため裏の DOM ノード（`DOM.describeNode`）で判定し、値を空にして名前だけ返す。`browser_download` は自分のタブ（メインフレーム＋子フレーム）のダウンロードだけ取れ、フォーク席は呼べない（`PROJECT_WRITERS`） |
| `browser-mcp` の `browser_sign_in`（資格情報ポートの配線は integration） | `{sessionId, login}`（自分の `builtin`×`per_bot` セッション） | `{status}` だけ。値は返さない。契約・状態・配線は [sign-in.md](sign-in.md) |
| `browser-live-ws` | オーナー認証済み `/api/browser/sessions*` および `WS /api/browser/sessions/:id/ws` | CDP Screencast フレーム配信、マウス／キー／タッチ／1行テキスト流し込み入力、URL・戻る/進む・タブ切替（OAuth ポップアップ追従）、プロファイル 1（`owner`）の直接ログイン起動を提供。ルーム右ペイン（`roomId` 付きパネル）では workspace がメンバー Bot の `ownerBotId` を持つセッションとオーナー/共有セッションをセッションタブに並べ、WS は選択中の1本だけを開く（切替で前の WS を閉じ、サーバーは購読者0で screencast を止める。Chromium・メモリは増えない）。公開契約・データの流れは不変。クライアントは WS が開いている間、約20秒ごとに `{type:"ping"}` を送り、サーバーは `{type:"pong"}` を返して活動として数える（途中のプロキシ・ゲートウェイの遊休切断を防ぐ。切れた時の同一セッションへの再接続と「再接続中」表示はパネル側の責務）。各セッションは直近の1フレーム（`lastFrame`）を持ち、後から接続した端末へ接続直後に送る（静止ページでも空白にならない）。アクティブなタブが変わった時・購読者が0になった時・セッション終了時に破棄し、古い絵は出さない。セッション開始時は既存のオーナー通知ストリーム（`GET /api/events`、`event: messages`）へ `type: "browser_session_opened"` を足すだけの追加通知を流す（`sessionId` / `ownerBotId` / `currentUrl` / `previousCountForBot` / `activeCountForBot` / `previousTotalCount` / `activeTotalCount`。Botごとの 0→1 が自動表示の合図）。流す口は `application-services` の既存 `notify` で、ストリーム自体は会話モジュールのもの |
| `browser-cookie-export` | In-process facade `src/browser/cookie-export.mjs` (no route, no MCP tool, no seat surface; built only when `developerAccessAllowed === true`). Contract and diagrams: [cookie-export.md](cookie-export.md). `exportGoogleSession({requestId}) -> {ok:true,count,expiresAt} \| {ok:false,reason}` runs only when a consumer creates `export-request` in the inbox directory (`cookieInboxDir(root)`: `<root>/shared/tools/internal-extras/cookie-inbox` of the Body's own install, env `BELLTEAM_COOKIE_EXPORT_INBOX`; polled every 30 s; no autonomous export; the marker's optional second line `host=<name>.google.com` makes the fork visit that host first, waiting out redirects and sign-in hops). It reads the profile's cookies (`Storage.getCookies`, else `Network.getCookies` over `www.google.com`, `accounts.google.com` and the named host; kept: `.google.com`, `google.com`, `accounts.google.com` host cookies and the named host and the host it settles on; expired ones dropped) from the signed-in reserved `gemini-web-models` profile through `acquireFork` and writes `google-session.json` (allowlisted CDP cookie array, 0600) and `last-export.json` (`requestId` echoed, `ok`, `reason`, `count`, `expiresAt`, and diagnostics: `finalHost` hostname and `cookies: [{name, domain}]`, no values and no URL paths), both as the user place (uid 1000) through the seat runner with the bytes on stdin, temp file + rename, symlinks never followed. Reasons: `login_required`, `slot_unavailable`, `cdp_failed`, `write_failed`, `disabled` | No cookie value in any result, log or status; cookie names and domains only in `last-export.json`. The consumer deletes `google-session.json` after import |
| `ws-binary-upgrade` | `acceptWebSocketUpgrade(request, socket, head, { binary, maxPayload })` in `src/browser/ws-protocol.mjs` (Integration uses it for the private auth-mediation provider route) | With `binary: true` the endpoint is binary-only: text frames close the socket, records over `maxPayload` close it, `message` events carry Buffers, `send()` writes opcode 0x02. Without it the text behavior the live viewer uses is unchanged |
| `browser-gemini-tab` | 本体内のファサード `src/browser/gemini-tab.mjs`（HTTP/MCP ではなく同一プロセス呼び出し。呼び出し元は `gemini-web` だけ、`developerAccessAllowed === true` の時だけ登録）。`acquire({botId}) -> {tabId, cdp}`（botId 専用のスロット `gemini-<botId>`（席ごとの Xvfb + Chromium）に専用タブを 1 つ作る。冪等、死んだタブは作り直す。URL は `https://gemini.google.com/app` 固定で呼び出し側は渡せない）、`cdp: {send, onEvent, dispose}`（そのタブの targetId だけに限定。`Target.*` や他タブは拒否）、`acquireFork({botId, forkId}) -> {tabId, cdp, close}`（botId のスロットに、使い捨てのタブを 1 枚足す。メインのタブ表 `tabs.get(botId)` には触れない。`cdp` はそのタブだけに限定。`cdp.send` は席の最終使用時刻を更新する。`close()` は冪等で、そのタブだけを閉じる。同じ `forkId` を取り直すと前のタブを先に閉じる。**スロット解放による自己復帰はメインのタブが生きている間・オーナーのログイン中・兄弟のフォークがある間は行わない**（スロットの解放は中の全タブを殺す）。フォークが 1 枚でもある席はアイドル停止しない。`release`・席の削除は全フォークを閉じる。スロットの最後の 1 枚を閉じた時はスロットも解放し、次の `acquire` / `acquireFork` がきれいに起こし直す（`gt-fork-*`））、`release({botId})`、`requestOwnerLogin({botId}) -> {ok}`（ログイン・CAPTCHA 時にタブを `ownerBotId=null` のオーナーセッションとして `browser-live-ws` に出し、既存の `browser_session_opened` 通知を流す。呼ぶたびにオーナーセッションの `handoffReason` を更新して状態を配信し、`onHandoff`（`browser_handoff_to_owner` と同じ質問通知、`botId` は席の Bot）を鳴らす。同じタブへの2回目以降はセッションを増やさず、`browser_session_opened` も流さない） | ページ内容・cookie・スクリーンショットは返さない。**タブ表 `Map<botId,{targetId}>` と CDP 接続（`createCdpSidecarDriver` 再利用）は browser が持つ**。会話・turn の状態は gemini-web が持つ。Gemini タブはエンジンのセッション表（`engine.mjs` の sessions / allowedTargets）へ入れないため、`browser_navigate` 等は `BROWSER_SESSION_NOT_FOUND` になる（これは分離の保証ではない。`browser_open` の `profileMode: owner` で Bot が `owner` プロファイルの新しいセッションを開ける既存の境界は不変）。失敗：`GEMINI_TAB_UNAVAILABLE`（開発者環境以外、403）／`BROWSER_SIDECAR_INVALID`・`UNAVAILABLE`（サイドカー停止。ポート内で再試行しない）／`GEMINI_TAB_GONE`（呼び出し側が `acquire` し直す）／`BROWSER_CDP_CLOSED`（閉じている CDP WebSocket への送信または途中の切断で即時失敗し、20 秒の `BROWSER_CDP_TIMEOUT` を待たない）。自己復帰（`gt-wedge-recover`）：`acquire` がドライバー初期化・死活確認・`createTab` で `BROWSER_CDP_TIMEOUT` または `BROWSER_CDP_CLOSED` に当たった時は、その席の `gemini-<botId>` スロットを `/v1/profiles/release` で 1 回だけ解放して新しい Chromium で再試行する（プロファイルはディスクに残るのでログインは保たれる）。アイドル停止：席の `acquire` / タブへの CDP 呼び出しが `idleMs`（既定 10 分、60 秒ごとの見回りで判定）なく、オーナーがそのタブでログイン操作中でもなければ、タブを閉じてから席のスロット（Xvfb + Chromium）を止める（プロファイルはディスクに残るので Google ログインは保たれ、次の `acquire` がスロットを起こし直す。停止中の `acquire` は停止の完了を待つ。起こし直したタブは `https://gemini.google.com/app` で始まるので、同じ会話へ戻すのは `gemini-web` が保存した URL へ移動して行う）。またサイドカー側（`launcher.mjs`）でも、本体再起動でドライバー表から外れた非 `owner` スロットを、CDP 接続 0 本が `BELLTEAM_BROWSER_IDLE_PROFILE_MS`（既定 10 分）続いた時点で解放する（`sc-idle-reclaim`）。終了：`release`、席の削除（`seatExists(botId)` が偽になった他の席のタブを、次の `acquire`（driver 取得より前、取得中の `botId` は除外）と約60秒ごとの見回りが閉じる。予約 ID `MODELS_TAB`（`gemini-web-models`）は `application-services` が `seatExists` に含めるため削除扱いにならず、ログイン引き継ぎを保ったまま 10 分の遊休停止に従う）、オーナーがログイン用セッションを閉じた時（タブも閉じ、次の `acquire` が作り直す）、サイドカーの遊休回収。**漏れの止め方**：`acquire` が表の項目を捨てる時（死活確認の失敗・`BROWSER_CDP_TIMEOUT` を含む、またはサイドカー接続の差し替え）は、捨てる前にそのタブを閉じる（閉じずに作り直すと Chromium にタブが溜まる）。本体再起動で表は空になるが、サイドカーの Chromium はタブを持ち続ける。そのため、本体がサイドカーへ接続し直すたびに（`engine.mjs` の driver 生成時、他の誰も driver を使う前）、`driver.sweepTabs(keepIds)`（CDP `Target.getTargets` の page を、今のセッション表が持つ targetId 以外すべて閉じる。全部が孤児なら Chromium が最後のウィンドウで終了するので、1枚だけ `about:blank` にして残す）を呼ぶ。外部（chrome-ops）ドライバーは `sweepTabs` を持たず何もしない。サイドカーの SSRF iptables は変更しない。Google 自動再ログインの入口 `ensureGoogleLogin({ botId })` を持つ（「Google 自動再ログイン」）|
| `browser-settings` | `GET/PATCH /api/settings/browser` および Bot 個別 `browser` 上書き設定 | 共通ブラウザ設定（既定 `builtin` × `per_bot`、`maxConcurrentSessions: 8`）と Bot 単位の上書き（`owner` / `shared` / `per_bot`）スキーマ・検証 |

開発者専用の `Gemini` 席ハーネス（`developerAccessAllowed === true` 限定、担当：フリージア）が席ごとの `gemini-<botId>` スロットの CDP 中継を使う設計と責任境界は [gemini-web/README.md](../gemini-web/README.md) を参照（サイドカーの `entrypoint.sh` SSRF 防御は変更しない）。

[接続情報](module.json) / [共通の変更手順](../../module-ownership.md)

## 操作引き継ぎの完了（`POST /api/browser/sessions/:id/handoff-complete`）

Bot への通知が受け付けられてから状態を移す。セッションに `ownerBotId` が無ければ通知せず完了する（200）。

| 状態 | 事象 | 次の状態 |
| --- | --- | --- |
| 引き継ぎ待ち（`handoffReason` あり） | 完了操作・通知の受付成功 | 完了（`handoffReason` を消して状態配信、認証ページは再読込。200） |
| 引き継ぎ待ち | 完了操作・通知が例外／`failed`／`refused`（502）、または送信口なし（503） | 引き継ぎ待ちのまま（`BROWSER_HANDOFF_NOTIFY_FAILED`、`message` は利用者向けの短文、原因は stderr）。出口は押し直しかセッション終了 |
| 通知待ちの間にセッション終了、または Bot が次の引き継ぎを依頼 | 通知の受付成功 | 何も消さず 200 |

通知待ちの状態は保存しない（本体再起動でセッションごと消える）。

## Abandoned sessions (handovers and external Chrome)

Sessions live only in Body memory. Two ways out exist for the ones the idle reaper leaves behind.

- A handover (`handoffReason` set) has a fixed bound of 24 h without activity instead of `idleTimeoutSec`. Activity is any Bot or Owner call, a repeated handover request, or a live-ws message. A session with any subscriber is never expired, so a login in progress is not cut. Expiry is the ordinary session close, run by the same 30 s reaper and by the capacity check; early eviction for capacity still never takes a handover. A subscriber leaving also counts as activity. A Gemini slot whose login tab is closed this way is stopped by the gemini-tab reconcile. The Bot's next call gets `BROWSER_SESSION_NOT_FOUND` and it may open and hand over again.
- An external Chrome session is bound to its `chrome-ops-mcp` transport. When the transport closes, the driver is evicted exactly like a closed sidecar CDP socket (`lf-cdp-close`), and the next `browser_open` connects again. The SSH transport sends `ServerAliveInterval=30` / `ServerAliveCountMax=3`, so a dead network closes it within about 90 s.

```mermaid
flowchart LR
  T[reaper 30 s / capacity check] -->|no subscriber, idle 24 h| S[engine sessions]
  C[chrome-ops-mcp transport over ssh] -->|closed| D[external driver] -->|type closed| E[evictDriver] --> S
```

## Live view flow control (`browser-live-ws`)

Client messages added for hidden or slow viewers. A client that sends none of them behaves as before.

Attaching sends `state` to the newly attached subscriber only; the others are sent nothing.

- `{type:"visibility", visible:boolean}`, or `?visible=0` on the WS URL: a paused subscriber gets no `frame` / `dom_snapshot` / `dom_patch` / `dom_scroll`, and its WebRTC peer is closed silently. It still gets `state`, `renderMode`, `pong` and errors, and its input, resize and navigate still apply. Screencast and DOM watch run only while at least one subscriber is Active.
- `{type:"domPatch", baseSeq?}`, or `?domPatch=1`: later mirrors to this subscriber are splices against the last mirror actually written to it. The first message on a socket only opts in; `baseSeq: null`, or a repeat whose `baseSeq` differs from that mirror (or is absent), gets the full `dom_snapshot` again. A mirror equal to the last written one (tab, HTML, viewport) is not sent to anyone; a changed scroll position goes as `dom_scroll`.
- `dom_patch` carries the `dom_snapshot` fields without `html`, plus `baseSeq`, `prefix`, `suffix` (UTF-16 units kept from each end of the base, never overlapping, never splitting a surrogate pair) and `insert`: `html = base.slice(0, prefix) + insert + base.slice(base.length - suffix)`.
- Slow peer: while the socket is congested only the newest `frame` or mirror is held, and it is written on drain (the splice is computed then). Other messages are never dropped.
- Sidecar CDP connection: replies up to 64 MiB (the app-facing socket keeps 2 MiB).

## 表示方式（既定は video、DOM ミラーは切り替え）

この節と次の WebRTC の節が正本。`browser-live-ws` への追加メッセージだけで、既存の `state` / `frame` / `mouse` / `wheel` / `key` / `insertText` は変えない。既定の表示方式はこの節が正本（オーナー指示 2026-12-29：DOM の品質が悪いので映像を既定にする）。ページの文字の選択とコピーは DOM でしかできない（映像は文字を持たず、ポインタの移動も送らない）ので、`DOM` ボタンは残す。

新しいセッションは `pinned: video`・`renderMode: video`（理由 `default`。`domSnapshot` を持たないドライバーは `dom_unsupported`）で始まる。DOM の見張りも取り込みも、`setRenderMode` で `dom` か `auto` を受けるまで動かない。映像の実体は JPEG Screencast（WebRTC は下の節のとおり既定オフのまま）。`pinned` はセッションの寿命だけ持ち、保存しない（本体再起動でセッションごと消える）。

```mermaid
stateDiagram-v2
  [*] --> Video: session created (pinned video)
  Video --> Video: navigate / canvas / login page / domFallback (no change)
  Video --> DOM: setRenderMode dom (pinned dom, user)
  Video --> AutoDOM: setRenderMode auto (pinned auto)
  DOM --> Video: setRenderMode video
  DOM --> AutoDOM: setRenderMode auto
  DOM --> DOM: snapshot failure / canvas / login page (pinned, no fallback)
  AutoDOM --> AutoVideo: signal / size / failure / login page / domFallback
  AutoVideo --> AutoDOM: URL changed (not an auth host) / setRenderMode auto
  AutoDOM --> Video: setRenderMode video
  AutoVideo --> Video: setRenderMode video
  AutoDOM --> DOM: setRenderMode dom
  AutoVideo --> DOM: setRenderMode dom
  Video --> [*]: session closed
  DOM --> [*]: session closed
  AutoDOM --> [*]: session closed
  AutoVideo --> [*]: session closed
```

購読者が0・全員が非表示の時の停止と再開は、どの状態でも同じ（状態は変えず、配信だけ止める）。`domSnapshot` を持たないドライバーは `dom` / `auto` を `BROWSER_DOM_UNSUPPORTED` で断り、`Video` のまま。パネルの切り替えは `DOM` と `映像` だけで、`auto` を送る自社クライアントは無い（公開契約としては残す）。

クライアント側：iOS / macOS・Windows・Linux・Android は自前の表示を持たず、サーバーのパネル（`src/workspace/panel-client.mjs`）を使う。パネルは `renderMode` を受ける前は方式なし（canvas 表示、`frame` を描く）で、`dom` を仮定しない。ネイティブアプリとサーバー API の変更は不要。

パネル側は変更が要る（担当 workspace、同じ PR に入れる）：映像では指のスワイプでスクロールできないので、動いた touch ポインタは既存の `wheel` メッセージを移動量で送り、動かなかった touch だけをクリックにする（焦点を当てた試験を付け、本番確認で実機のスクロールを見る）。

| 部品 | 内容 |
| --- | --- |
| `dom-mirror.mjs` | ページ内で動く取り込み式（複製したDOMから script/noscript/object/embed・`on*` を除き、入力値・CSSOM（`<style>` と adoptedStyleSheets）を書き出し、操作できる要素へ `data-bt-id` を付ける。password の値は空）と、本体側の2段目の洗浄 `sanitizeMirrorHtml`（script 類・`on*`・`javascript:`・`srcdoc` を除き、CSP の meta と `<base>` を入れる）。変更の知らせは CDP バインディング（`btDomChanged`）で、見ている間だけ鳴る |
| `drivers.mjs`（sidecar） | `startDomWatch` / `stopDomWatch` / `domSnapshot` / `domInput`。外部（chrome-ops）のドライバーは持たないので `renderMode=video`（理由 `dom_unsupported`）のまま |
| `engine.mjs` | セッションごとに `pinned`（auto/dom/video）・`renderMode`・直近の `dom_snapshot`。`startStream` / `stopStreams` / `setMode` が dom と video の**どちらか一方だけ**を動かす（二重配信なし） |

状態の移り方（自分で抜けられる）:

| 起点 | 結果 |
| --- | --- |
| 接続（新しいセッション） | `renderMode: video, default, pinned: video` を送り、Screencast を始める。直近の絵があれば即送る |
| `dom` / `auto` で接続・切り替え、ドライバーが対応 | `renderMode: dom` を送り、`dom_snapshot` を送る。2台目以降は取り込み済みの絵を即送る |
| 取り込みの合図（`large_canvas_or_webgl` 15%・`active_video` 10%・`large_cross_origin_iframe` 15%）／洗浄後 1.5MiB 超（`dom_size_limit`）／取り込み失敗（`dom_render_error`）／クライアントの `domFallback`（auto の時だけ） | `renderMode: video, <reason>`。DOM の見張りを止め、Screencast を始める |
| `setRenderMode` `pinned: dom|video` | その方式に固定（理由 `user`）。固定中は自動で動かない（下の自動の行は `auto` の時だけ）。`auto` は DOM を試し直す |
| auto で video に落ちた後に URL が変わる | もう一度 DOM を試す（ページごとの再判定） |
| 購読者が0 | DOM の見張りも Screencast も止め、直近の絵も捨てる（再接続で再開） |

メッセージ（追加分）: サーバー→クライアント `renderMode` / `dom_snapshot`（`seq` は増える一方、変化は約150msまとめて再取得）/ `dom_scroll`（ページのスクロール。Bot の `browser_interact` の結果も含む）。クライアント→サーバー `setRenderMode` / `domFallback` / `domInput`（`click`・`input`・`key`・`scroll`。`btId` の要素を本物のページで先に探し、無ければ `x,y`）。`dom_unsupported` は外部ドライバー向けの理由。

## WebRTC 映像（Phase 2、既定オフ）

`video` 表示のうち JPEG Screencast を WebRTC に置き換える追加経路。追加メッセージだけで、既存の `frame` 経路は残る（クライアントが3秒で諦めたら戻る先）。

| 部品 | 内容 |
| --- | --- |
| `webrtc.mjs` | `webrtcConfig(env)`（`BELLTEAM_BROWSER_WEBRTC=1` と `BELLTEAM_BROWSER_ICE_SERVERS`（JSON 配列）。宣言が無ければ無効）と、タブの**隔離ワールド**で動く peer（`getDisplayMedia` の `preferCurrentTab` でタブ自身を映像にする。ページのスクリプトは触れない） |
| `drivers.mjs`（sidecar） | `webrtcAnswer` / `webrtcIce` / `webrtcClose`。サーバー側の ICE 候補は CDP バインディング `btRtc` で受ける。ページが遷移したら peer を捨て `webrtcLost` |
| `engine.mjs` | 購読者ごとに peer を1つ。`renderMode` と `state` に `webrtcAvailable` / `iceServers` を足す。`webrtc_offer`→`webrtc_answer`、`webrtc_ice` は双方向、クライアントの `webrtc_fallback` / `webrtc_close` はその peer だけ壊す |
| `launcher.mjs` | `BELLTEAM_BROWSER_WEBRTC=1` の時だけ Chromium に `--auto-accept-this-tab-capture` を足す |

動き:

| 起点 | 結果 |
| --- | --- |
| `webrtcAvailable=false`（宣言なし・外部ドライバー）／`video` 以外／不正な `peerId`（8〜64 文字の英数とハイフン）・SDP が大きい・peer が4を超える | `webrtc_close`（`reason`: `unavailable` / `invalid_offer`）で断る。クライアントは待たずに JPEG |
| `webrtc_offer`（`video` 中） | peer を作り `webrtc_answer`。**その購読者へは JPEG の `frame` を送らない**。全員が WebRTC なら Screencast も止める（二重の映像なし） |
| `webrtc_fallback` / `webrtc_close`／offer 失敗（`offer_failed`）／ページ遷移（`navigated`） | その peer だけ壊す。JPEG が要る購読者がいれば Screencast を再開し、直近の絵を送り直す |
| `dom` へ戻る／タブ切替／購読者が0／セッション終了 | 全 peer を壊す（通知は `reason: stream_stopped`）。エンコードもキャプチャも止まる |

### ICE の到達性（ネットワークの正直な評価）

**今の標準構成では届かない。だから既定は `webrtcAvailable=false` で、待たずに JPEG になる。** サーバーはクライアントの到達性を調べられないので「届く」と推測しない。

- サイドカーの `entrypoint.sh` は OUTPUT で 10/8・172.16/12・192.168/16・169.254/16・100.64/10（Tailscale）・127/8 などへ**新規の通信を拒否**する（SSRF の守り。許すのは lo と確立済み）。LAN・Tailscale のクライアントへ UDP を送り出す WebRTC は、この守りに止められる。
- サイドカーは Docker のブリッジ網の中にあり、Chromium が出す host 候補はコンテナ内のアドレス。LAN・Tailscale のクライアントからは届かない。Chromium は ICE-TCP の host 候補も既定では出さない。
- 使うために要るもの（モリーとトロニーの調整事項。オーナーの判断が要る）: ① サイドカーの UDP をクライアントから届くようにする（`network_mode: host`、または UDP 範囲の公開と、その公開アドレスを候補に載せる設定／TURN サーバー）② クライアントのネットワークへの送出を許す例外（SSRF の守りを弱めるので、宛先を TURN/クライアント網に絞る）③ `BELLTEAM_BROWSER_WEBRTC=1` と必要なら `BELLTEAM_BROWSER_ICE_SERVERS`。
- 実機の確認は未了。ページ内の peer（隔離ワールド＋ `getDisplayMedia`）は実 Chromium で動かしていない。

## ビューポートの実寸追従

クライアントは `{ type: 'resize', width, height }` を送る（追加メッセージ。既存は変えない）。`engine.mjs` は 360..1920 × 400..1600 の整数へ丸め、約200ms まとめて最後の大きさだけを `setViewport`（CDP `Emulation.setDeviceMetricsOverride`、`deviceScaleFactor: 1`、幅600未満は `mobile: true`）で本物のページへ適用する。同じ大きさは再適用しない。適用後は `session.viewport` を更新して `state` の `viewport` へ流し、`dom` 中は新しい `dom_snapshot`（`viewport` はページの実寸）、`video` 中は Screencast をその大きさで撮り直す（WebRTC 中の購読者は撮り直しの対象外で、タブそのものが映る）。複数のパネルがつながっている時は最後に送った大きさが勝つ。`resize` を一度も受けていないセッションは従来どおり 1280×800 のまま。`setViewport` を持たない外部（chrome-ops）ドライバーでは何も変えない。

## ログインページ（パスキーと自動 video）

| 部品 | 内容 |
| --- | --- |
| `login.mjs` | パスキーの shim `PASSKEY_SHIM_SOURCE` と、認証ホストの判定 `isAuthUrl`（accounts.google.com・appleid.apple.com・idmsa.apple.com・login.microsoftonline.com・github.com/login） |
| `drivers.mjs`（sidecar） | 接続した全タブへ `Page.addScriptToEvaluateOnNewDocument` で shim を入れる。`createTab` は about:blank で開いて shim を入れてから `Page.navigate`（最初のページが shim より先に読み込まれて固まるのを防ぐ） |

shim は読み込み前に動き、`PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable` / `isConditionalMediationAvailable` を `false` にし、`navigator.credentials.get` / `create` は `publicKey` 付きなら即 `NotAllowedError` で断る（それ以外は素通し）。サイドカーの Chromium には認証器が無く、ネイティブのパスキー画面がページの操作を全部止めるため。これで Google などはパスキーを飛ばして、パスワード・電話の確認へ進む。

自動 video（`auto` を指定したセッションだけ。既定は最初から video）: `auto` で認証ホスト（`appstoreconnect.apple.com/login` も含む。ここは `idmsa.apple.com` を別オリジンの iframe に埋めるので、DOM だと最初から空になる）、またはページに見えている `input[type=password]` がある時は、DOM を取らずに `renderMode: video`、理由 `login_page`（サーバー専用の理由。`dom_unsupported` と同じで、パネルの固定一覧 `DOM_FALLBACK_REASONS` には入れず、`FALLBACK_REASONS` も変えない）。パスワード欄をミラーに載せない。同じ認証ホストの中の遷移では戻らず、認証ホストを離れると DOM を試し直す。ユーザーが `dom` に固定した時は従わない。

## Google 自動再ログイン（内部ポート `google-autologin`）

`builtin` の各プロファイルスロット（`owner`・`shared`・`seat-<botId>`）で Google セッションが未ログインまたは切れた時、パスワード（と任意の TOTP）で `accounts.google.com` へ入り直す。**公開面ではない**。`browser-mcp`・HTTP API・`browser-live-ws` には出さない。

| 部品 | 内容 |
| --- | --- |
| 入口（本体内の呼び出しだけ） | `browser.ensureGoogleLogin({ targetId, cdp })`（engine）、`geminiTab.ensureGoogleLogin({ botId })`（`browser-gemini-tab`。そのタブの `cdp` と `targetId` で engine を呼ぶ）。戻り値 `{ ok, reason }`。`reason` は `already_signed_in` / `logged_in` / `captcha_or_human_required` / `totp_required` / `credentials_unavailable` / `failed` |
| 親が注入する資格情報 | `createBrowserService({ googleAutoLogin })`。`() => Promise<{ ok: true, username, password, totpCode: string \| null } \| { ok: false, outcome }>`。持ち主は auth-mediation（親が配線する。browser は秘密を保存・記録しない）。注入が無い、reject した（子の error code、`AUTH_MEDIATION_UNAVAILABLE`）、または `ok:false` なら `credentials_unavailable`。呼び出し側（gemini-web）はこれを受けて従来のオーナーハンドオフへ進む |
| `google-login.mjs` | 手順の本体。タブの CDP ハンドルだけに触る（`Target.*` は元々拒否される） |

状態 × 事象の遷移表（正本。CI が `scripts/validate-stateful-tables.mjs` で検査する：Row ID は一意、非終端の状態ごとに停止・失敗・時間切れの出口、Test ID は `test/browser-*.test.mjs` の `test(...)` の題に含まれる）。状態は系ごとに名前を分ける。`Autologin.*`（`Start`＝最初の読み取り／`Transient`＝読み込み中・読み取り不能／`Field`＝メール・パスワード・TOTP 欄（送信前）／`Submitting`＝欄を送信した直後（`submittedField`）／`Chooser`／`Another`／`Selection`）、`Sidecar.*`（サイドカーのスロット）、`Driver.*`（本体の driver）、`GeminiTab.*`（Gemini タブ表）、`GeminiFork.*`（同じスロットの使い捨てタブ）、`CookieExport.*`（`browser-cookie-export`）、`Cdp.*`（`browser-cdp` の1接続）、`Slot.Held`（`browser-cdp` が押さえるスロット）。再起動・永続状態からの回復は `sc-ensure-launch`（`Singleton*` の掃除）と `drv-sweep`（`sweepTabs`）の行。終端は `module.json` の `stateful.terminals`（`Done`・`Failed`・`Stopped`・`AwaitingLogin`＝Owner ハンドオフ・`Running`・`Ready`＝この表の外で動く定常状態・`Idle`）。`Next State` が `Done` の行は `reason` を `Exit/Abort` に書く。実際の Google の /challenge/pwd の構造は `test/fixtures/browser/` に取り込み済み（`extract-dom-structure.mjs` で作る）で、本物の `STATE_EXPR` に当てて確かめる（`gl-fixture-pwd-passkey`・`gl-fixture-pwd-invalid`）。

<!-- stateful-table:start -->
| Row ID | State | Event | Next State | Exit/Abort | Test ID |
| --- | --- | --- | --- | --- | --- |
| gl-start-signed-in | Autologin.Start | Google page with no sign-in link | Done | already_signed_in (nothing typed, credentials not requested) | gl-start-signed-in |
| gl-start-navigate | Autologin.Start | signed-out Google page with a sign-in link | Autologin.Transient | Page.navigate to sign-in, then wait | gl-start-navigate |
| gl-start-field | Autologin.Start | accounts.google.com page already readable (field, chooser or list) | Autologin.Field | none (the classified state is acted on; chooser, another and selection start the same way) | gl-field-submit |
| gl-start-foreign-origin | Autologin.Start | non-https, non-Google or non-top page | Failed | abort: failed (origin lock, never typed) | gl-start-foreign-origin |
| gl-start-read-timeout | Autologin.Start | first read throws or returns nothing until settleMs | Failed | timeout: failed (stage settle) | gl-start-read-timeout |
| gl-transient-read-null | Autologin.Transient | read throws or returns nothing mid-navigation | Autologin.Transient | none (poll again within settleMs) | gl-transient-read-null |
| gl-transient-loading | Autologin.Transient | readyState not complete, CheckCookie or SetSID | Autologin.Transient | none (poll again within settleMs) | gl-transient-loading |
| gl-transient-render | Autologin.Transient | /challenge/pwd, totp or selection with no field or options rendered yet (the previous chooser rows may still be visible) | Autologin.Transient | none (poll again within settleMs) | gl-transient-render |
| gl-transient-field | Autologin.Transient | settled to a visible email, password or totp field | Autologin.Field | none | gl-transient-render |
| gl-transient-chooser | Autologin.Transient | settled to an account chooser list | Autologin.Chooser | none | gl-chooser-pick |
| gl-transient-another | Autologin.Transient | settled to a challenge page with only a try-another-way button | Autologin.Another | none | gl-another-selection |
| gl-transient-selection | Autologin.Transient | settled to a /challenge/selection list | Autologin.Selection | none | gl-another-selection |
| gl-transient-timeout | Autologin.Transient | settleMs elapsed while still transient | Failed | timeout: failed (stage settle), never already_signed_in | gl-transient-timeout |
| gl-field-submit | Autologin.Field | visible email, password or totp field, value present | Autologin.Submitting | none (typed once via Input.insertText, then Enter) | gl-field-submit |
| gl-field-no-creds | Autologin.Field | credentials missing or acquire rejected | AwaitingLogin | abort: credentials_unavailable (Owner handoff) | gl-field-no-creds |
| gl-field-totp | Autologin.Field | totp field and no totpCode | AwaitingLogin | abort: totp_required | gl-field-totp |
| gl-field-repeat | Autologin.Field | the same field comes back after submit | Failed | failed (second entry refused, never retried) | gl-field-repeat |
| gl-captcha-abort | Autologin.Field | visible CAPTCHA or unknown /challenge/* with no field or list | Stopped | abort: captcha_or_human_required | gl-captcha-abort |
| gl-submit-inflight | Autologin.Submitting | same submitted field stays visible while URL, another-way or spinner mutates | Autologin.Submitting | none (keep waiting, no early return) | gl-submit-inflight |
| gl-submit-next-field | Autologin.Submitting | submitted field gone, the next field is shown (email then password then totp) | Autologin.Field | none | gl-field-submit |
| gl-submit-next | Autologin.Submitting | page left accounts.google.com | Done | logged_in | gl-field-submit |
| gl-submit-invalid | Autologin.Submitting | submitted field has aria-invalid=true | Failed | failed (stage step_field, fast fail, never retyped) | gl-submit-invalid |
| gl-submit-timeout | Autologin.Submitting | submitted field never goes away within settleMs | Failed | timeout: failed (stage settle), no second entry | gl-submit-timeout |
| gl-submit-cdp-error | Autologin.Submitting | CDP error carrying a secret | Failed | error: failed (reason code only, no value in result or log) | gl-submit-cdp-error |
| gl-chooser-pick | Autologin.Chooser | data-identifier row matches username | Autologin.Transient | none (one click, matched in Node) | gl-chooser-pick |
| gl-chooser-fail | Autologin.Chooser | no matching row and no another-account control, or a repeat | Failed | failed (each click once) | gl-chooser-pick |
| gl-another-open | Autologin.Another | challenge page with only a try-another-way button | Autologin.Transient | none (one click) | gl-another-selection |
| gl-another-fail | Autologin.Another | button missing or already clicked | Stopped | abort: captcha_or_human_required | gl-another-selection |
| gl-selection-pick | Autologin.Selection | options list: 1 before password, 6 after | Autologin.Transient | none (one click) | gl-another-selection |
| gl-selection-fail | Autologin.Selection | wanted option absent, repeated, or 6 without totpCode | Stopped | abort: captcha_or_human_required or totp_required | gl-another-selection |
| sc-ensure-launch | Slot.Absent | ensure for a profile slot (first start, or container recreated with Singleton* and DevToolsActivePort left in the persisted profile) | Slot.Starting | none (stale SingletonLock, SingletonSocket, SingletonCookie and DevToolsActivePort removed before Chromium starts) | sc-ensure-launch |
| sc-relay-refused | Slot.Absent | CDP relay for a slot that has no instance | Failed | error: upgrade refused, nothing started | sc-relay-refused |
| sc-stale-sweep | Slot.Ready | a staged upload or an untaken download older than 15 min sits in the sidecar /tmp tmpfs (memory) | Slot.Ready | stop: the file is removed by the sweep (every 60 s), the slot keeps running | sc-stale-sweep |
| sc-idle-reclaim | Slot.Ready | non-owner slot has zero CDP connections for idleProfileMs after a Body restart or disconnect | Stopped | stop: slot Chromium and Xvfb released while profile dir stays on disk; owner and connected slots stay | sc-idle-reclaim |
| sc-release-absent | Slot.Absent | release for a slot with no live instance | Stopped | stop: idempotent released false | sc-release-stop |
| sc-release-stop | Slot.Ready | release for an active non-owner slot | Stopped | stop: terminates the slot Chromium (SIGKILL after 5 s) and its Xvfb, answers only after Chromium exited, and a later ensure for that slot waits for it, so two Chromium never share a profile dir | sc-release-stop |
| drv-sweep | Driver.Connecting | new driver after a Body restart or sidecar reconnect (Chromium kept the old tabs) | Ready | none (sweepTabs closes every page no live session owns, once, before first use) | drv-sweep |
| drv-sweep-last-window | Driver.Connecting | every listed page is an orphan | Ready | limit: one page is navigated to about:blank and kept, because Chromium exits with its last window | drv-sweep-last-window |
| drv-create-fail | Driver.Connecting | driver factory rejects (sidecar unreachable) | Failed | error: rejected, driver dropped from the table so the next call retries | drv-create-fail |
| drv-slot-reclaim | Driver.Ready | last session of a non-owner builtin slot closes or expires while no open is in flight | Stopped | stop: evicts cached driver and releases sidecar profile process while owner stays resident | drv-slot-reclaim |
| drv-cdp-closed | Driver.Ready | CDP call on an already-closed WebSocket or socket closes mid-call | Failed | error: BROWSER_CDP_CLOSED at once without waiting cdpTimeoutMs | drv-cdp-closed |
| gt-acquire | GeminiTab.Absent | acquire for a Bot (developer environment) | GeminiTab.Held | none (idempotent per Bot; a dead tab is recreated) | gt-acquire |
| gt-wedge-recover | GeminiTab.Absent | acquire hits BROWSER_CDP_TIMEOUT or BROWSER_CDP_CLOSED on driver init, liveness probe or createTab | GeminiTab.Held | timeout: releases the wedged gemini slot once and retries on a fresh Chromium; a second failure rejects BROWSER_CDP_TIMEOUT | gt-wedge-recover |
| gt-unavailable | GeminiTab.Absent | call outside a developer environment | Failed | error: GEMINI_TAB_UNAVAILABLE | gt-unavailable |
| gt-dead-recreate | GeminiTab.Held | liveness probe fails or times out on acquire | GeminiTab.Absent | error: the dropped tab is closed first (no leak), then recreated | gt-dead-recreate |
| gt-target-destroyed | GeminiTab.Held | target destroyed, or release | GeminiTab.Absent | stop: table entry dropped, release closes the tab | gt-target-destroyed |
| gt-seat-gone | GeminiTab.Held | seat no longer exists (periodic reconcile, or next acquire of another id; reserved gemini-web-models is kept by seatExists) | GeminiTab.Absent | stop: tab closed and the seat's gemini slot (Xvfb + Chromium) released before the caller acquires its driver | gt-seat-gone |
| gt-release-slot | GeminiTab.Held | release for a Bot | GeminiTab.Absent | stop: tab closed, then only that seat's gemini slot released; the Owner login session closing never stops the slot | gt-seat-slot |
| gt-idle-release | GeminiTab.Held | no acquire or CDP call through the tab handle for idleMs (default 10 min, checked by the 60 s reconcile) and no Owner login open in the tab | GeminiTab.Stopping | stop: tab closed first, then the seat's gemini slot (Xvfb + Chromium) released; the profile dir stays on disk so the Google login survives | gt-idle-release |
| gt-idle-done | GeminiTab.Stopping | slot release finished (a failed release is ignored: the launcher kills Chromium after 5 s) | GeminiTab.Absent | stop: memory returned; the next acquire starts the slot again | gt-idle-release |
| gt-idle-acquire | GeminiTab.Stopping | acquire while the stop is in flight | GeminiTab.Held | none (acquire waits for the stop, then creates the slot and tab again; never two Chromium on one profile dir) | gt-idle-acquire |
| gt-owner-login | GeminiTab.Held | requestOwnerLogin (login or CAPTCHA) | GeminiTab.Held | none (one Owner session per tab; every call updates the handoff reason); closing the Owner session ends it as gt-target-destroyed | gt-owner-login |
| gt-fork-open | GeminiFork.Absent | acquireFork for a Bot and forkId (developer environment) | GeminiFork.Open | none (own page in the seat slot; the main tab entry is never touched; the same forkId closes its previous page first) | gt-fork-open |
| gt-fork-wedge | GeminiFork.Absent | acquireFork hits BROWSER_CDP_TIMEOUT or BROWSER_CDP_CLOSED | GeminiFork.Open | timeout: the slot is released once and retried only when the seat has no live main tab, no Owner handoff and no other fork; otherwise rejects BROWSER_CDP_TIMEOUT without releasing | gt-fork-wedge |
| gt-fork-close | GeminiFork.Open | close(), or the page is destroyed | GeminiFork.Absent | stop: only this page closed, idempotent; the last page of the slot also releases the slot so the next acquire starts clean | gt-fork-open |
| gt-fork-dead | GeminiFork.Open | CDP call on a page Chromium or the Owner already closed | Failed | error: BROWSER_CDP_CLOSED or BROWSER_CDP_TIMEOUT reaches the caller, which calls close(); the main tab and the slot are untouched | gt-fork-open |
| gt-fork-held | GeminiFork.Open | idle reconcile while any fork of the seat is open | GeminiFork.Open | none (idle stop held; cdp.send counts as use) | gt-fork-idle |
| gt-fork-seat-gone | GeminiFork.Open | release for the Bot, or the seat no longer exists | GeminiFork.Absent | stop: every fork page closed, then the slot released | gt-fork-idle |
| ce-disabled | CookieExport.Disabled | factory in a commercial build or without a runner or inbox | Stopped | stop: no timer, no CDP, no file | ce-disabled |
| ce-request | CookieExport.Idle | export-request present in the inbox (polled) | CookieExport.Exporting | none (marker consumed, requestId read, one fork) | ce-request |
| ce-ok | CookieExport.Exporting | the five required cookies present and unexpired | CookieExport.Idle | none (cookie file, then last-export.json; fork closed) | ce-ok |
| ce-login-required | CookieExport.Exporting | a required cookie missing, empty or expired | CookieExport.Idle | error: login_required, no cookie file, fork closed | ce-login-required |
| ce-slot-unavailable | CookieExport.Exporting | acquireFork or Network.getCookies rejects | CookieExport.Idle | error: slot_unavailable (code and message logged) or cdp_failed, fork closed; the consumer times out and asks again | ce-slot-unavailable |
| ce-write-failed | CookieExport.Exporting | inbox missing, symlinked or not writable | CookieExport.Idle | error: write_failed, temp removed, fork closed | ce-write-failed |
| ce-busy | CookieExport.Exporting | second trigger during a flight | CookieExport.Exporting | none (joins the flight, one fork) | ce-busy |
| ce-warm-login-required | CookieExport.Exporting | warm-up page stays on the accounts host or shows a sign-in link | CookieExport.Idle | error: login_required, finalHost recorded, no cookie file, fork closed | ce-warm-login-required |
| ce-warm-timeout | CookieExport.Exporting | warm-up never settles on a google.com host within 15 s, or navigation fails | CookieExport.Idle | timeout: cdp_failed, fork closed | ce-warm-timeout |
| ce-stop | CookieExport.Idle | stop() | Stopped | stop: timer cleared | ce-stop |
| ce-stop-inflight | CookieExport.Exporting | stop() | Stopped | stop: timer cleared, flight finished and fork closed | ce-stop |
| sc-peer-allowed | Sidecar.Listening | TCP request or upgrade from loopback or a resolved Body address | Sidecar.Listening | none (served as today) | sc-peer-allowed |
| sc-peer-refused | Sidecar.Listening | TCP request or upgrade from any other address | Sidecar.Listening | error: 403 PEER_FORBIDDEN, no slot, no relay | sc-peer-refused |
| sc-peer-unresolved | Sidecar.Listening | the Body name does not resolve | Sidecar.Listening | error: 403 for that connection only, the next one resolves again | sc-peer-unresolved |
| ux-invalid | UxAudit.Requested | url, viewports or zoomPercent out of range | Failed | error: BROWSER_UX_AUDIT_INVALID / BROWSER_URL_INVALID (no tab) | ux-input |
| ux-ssrf-refused | UxAudit.Requested | internal host, private IP or non-http(s) URL | Failed | error: BROWSER_SSRF_BLOCKED / BROWSER_URL_SCHEME_FORBIDDEN (refused before any tab) | ux-ssrf-refused |
| ux-unsupported | UxAudit.Requested | external Chrome driver (no isolated tab) | Failed | error: BROWSER_UX_AUDIT_UNSUPPORTED | ux-unsupported |
| ux-capacity | UxAudit.Requested | two audits already running | Failed | limit: BROWSER_CAPACITY_REACHED | ux-unsupported |
| ux-start | UxAudit.Requested | valid, safe URL and a free slot | UxAudit.Running | none (cookie-less tab in a fresh browser context) | ux-isolated-tab |
| ux-ok | UxAudit.Running | every viewport measured, reduced-motion checked, first viewport shot taken | Done | none (tab and context closed, report plus image block) | ux-ok |
| ux-load-timeout | UxAudit.Running | page not loaded within 20 s | Failed | timeout: BROWSER_UX_AUDIT_TIMEOUT (tab closed) | ux-load-timeout |
| ux-total-timeout | UxAudit.Running | audit longer than 60 s (hung CDP call) | Failed | timeout: BROWSER_UX_AUDIT_TIMEOUT (tab closed) | ux-total-timeout |
| ux-final-url-blocked | UxAudit.Running | redirect ended on an internal host | Failed | error: BROWSER_SSRF_BLOCKED (tab closed) | ux-ssrf-refused |
| ux-secret-guard | UxAudit.Running | the tab is a secret-entry tab | Failed | abort: BROWSER_TARGET_SECRET_ENTRY (no measurement, no screenshot) | ux-secret-guard |
| lp-attach | LivePane.Attached | first subscriber attaches to a session tab (the shared owner Chromium window holds the Owner's own tabs) | LivePane.Foreground | none (Page.bringToFront, best effort) | lp-foreground |
| lp-input | LivePane.Foreground | Owner mouse press, key, insertText or domInput on the session tab | LivePane.Foreground | none (tab brought to front first; a failing bringToFront never blocks the input; live inputs keep receipt order) | lp-foreground |
| lp-tab-switch | LivePane.Foreground | activateTab to another tab of the session | LivePane.Foreground | none (the new tab is brought to front) | lp-foreground |
| lp-detach | LivePane.Foreground | last subscriber leaves, session closes or idle reaper fires | Stopped | stop: streams stopped, nothing left in front on purpose | lp-foreground |
| lp-attach-closed | LivePane.Attached | session closed or the only subscriber left before the first bringToFront | Stopped | stop: nothing brought to front | lp-foreground |
| lp-bring-fail | LivePane.Attached | bringToFront fails or the driver has none (external Chrome) | LivePane.Foreground | error: ignored, input still sent to the tab (best effort) | lp-foreground |
| eg-install | Egress.Booting | entrypoint runs as root before Chromium exists | Egress.Guarded | none (OUTPUT flushed; lo open only to root, source 127.0.0.2 to 127.0.0.1 and Docker DNS; private, loopback, link-local, CGNAT, multicast and IPv6 internal ranges rejected; rules read back with iptables -C) | eg-rules |
| eg-install-fail | Egress.Booting | any iptables or ip6tables command or the read-back fails | Failed | error: set -eu exits non-zero, Chromium never starts, the restart policy retries | eg-rules |
| eg-container-stop | Egress.Guarded | container stops or restarts | Stopped | stop: nothing is persisted, the next entrypoint run rebuilds the rules | eg-rules |
| eg-cdp-link | Egress.Guarded | launcher opens its CDP link to Chromium | Egress.Guarded | none (source 127.0.0.2 -> 127.0.0.1 is the one loopback flow of uid 1002) | eg-cdp-source |
| up-path-forbidden | Upload.Requested | file path outside Bot workspace, symlink escape, or remote seat | Failed | error: BROWSER_FILE_PATH_FORBIDDEN (nothing staged) | up-path-forbidden |
| up-inline-cap | Upload.Requested | contentBase64 decodes to more than 3 MiB - 4 KiB (the browser's own inline cap: one MCP call carries the file as base64 and the Body holds it in memory) | Failed | error: BROWSER_FILE_TOO_LARGE (nothing staged); larger files use a server-local filePath | up-inline-cap |
| up-stage | Upload.Requested | valid regular file inside Bot workspace within 64 MiB (protects the 1 GiB sidecar /tmp tmpfs) | Upload.Staging | none (streamed to sidecar tmp) | up-direct-input |
| up-complete | Upload.Staging | direct input or intercepted FileChooser receives staged file | Done | uploaded (the staged file stays: Chromium reads it when the form is submitted; the next upload on the slot or the sidecar's 15 min age sweep removes it) | up-direct-input, up-chooser-intercept, lv-upload-file-survives-submit |
| up-chooser-timeout | Upload.Staging | button opens no FileChooser within 5 s | Failed | timeout: BROWSER_UPLOAD_CHOOSER_TIMEOUT (nothing was attached: staged file removed) | up-chooser-timeout |
| dl-wait | Download.Waiting | trigger clicked or active download reaches completed | Download.Transferring | none (Browser.downloadProgress completed) | dl-collect-ok |
| dl-timeout | Download.Waiting | download does not complete within timeoutMs or is canceled | Failed | timeout: BROWSER_DOWNLOAD_TIMEOUT | dl-timeout |
| dl-collect-ok | Download.Transferring | sidecar streams completed file to Bot workspace and removes tmp file | Done | saved (workspace path returned); the Body holds the bytes (≤128 MiB) and the seat runner (uid 1000) writes them, since the Body (uid 1001) cannot write a seat workspace | dl-collect-ok, lv-download-via-seat-runner |
| dl-transfer-fail | Download.Transferring | sidecar take returns error or stream drops | Failed | error: BROWSER_DOWNLOAD_TRANSFER_FAILED (a destination this call created is removed; an existing file is never touched) | dl-transfer-fail |
| dl-own-tab-only | Download.Waiting | a download whose `frameId` is not a frame of the calling session's own tabs (another seat in `shared`/`owner`, or unattributed) | Download.Waiting | none (never takeable by guid, trigger or plain wait; ends as dl-timeout) | dl-own-tab-only |
| dl-dangling-symlink | Download.Allocating | saveDir component or file name is a symlink whose target is missing or outside the workspace | Failed | error: BROWSER_FILE_PATH_FORBIDDEN (or fresh name `name (n)`); destination opened `wx`; reads never create the workspace | dl-dangling-symlink |
| lv-uid-never-reused | Interact.Requested | uid of an element a later snapshot no longer lists (removed, or renumbered by position before) | Failed | error: BROWSER_UID_STALE (a uid names one element for the life of the tab; new elements get new numbers) | lv-uid-never-reused |
| lv-wait-visible-hidden-text | Wait.Polling | text present only inside a display:none descendant of a shown element | Wait.Polling | none (visibility is judged on innerText, never textContent; ends as BROWSER_WAIT_TIMEOUT) | lv-wait-visible-hidden-text |
| lv-upload-file-survives-submit | Upload.Staging | direct input already holds the staged file and the page form is submitted | Done | the file is read from the sidecar tmp at submit time | up-direct-input |
| rt-absent | Runtime.Absent | any browser call | Runtime.Absent | error: BROWSER_SIDECAR_UNAVAILABLE (503), no probe, nothing else changes | rt-absent |
| rt-unknown-ok | Runtime.Unknown | first /v1/status answers, no slot wedged | Runtime.Ready | projection published | rt-unknown-ok |
| rt-unknown-fail | Runtime.Unknown | 3 probes (15 s apart) fail | Runtime.Unreachable | error: BROWSER_RUNTIME_UNREACHABLE (503) for new work; the Body keeps serving every other module | rt-unknown-fail |
| rt-ready-wedge | Runtime.Ready | status shows a slot wedged, releasing or stuck, or a CDP wedge hint from a driver | Runtime.Degraded | lastWedge recorded; the launcher's L1 already acts | rt-ready-wedge |
| rt-ready-unreach | Runtime.Ready | 3 probes fail | Runtime.Unreachable | error: BROWSER_RUNTIME_UNREACHABLE for new work; open sessions end as today | rt-ready-unreach |
| rt-ready-update | Runtime.Ready | restart job admitted | Runtime.Updating | holdBrowser called, new browser calls refused with BROWSER_RUNTIME_UPDATING | rt-ready-update |
| rt-degraded-heal | Runtime.Degraded | every slot ready again | Runtime.Ready | lastRecovery{rung L1 or L2, at} recorded | rt-degraded-heal |
| rt-degraded-stuck | Runtime.Degraded | same slot wedged or stuck for 10 min | Runtime.Degraded | timeout: actionRequired set, BROWSER_RUNTIME_DEGRADED in the row; the restart operation (Owner, or coordinator after approval) is offered; no automatic restart from the Body | rt-degraded-stuck |
| rt-degraded-unreach | Runtime.Degraded | 3 probes fail | Runtime.Unreachable | error: BROWSER_RUNTIME_UNREACHABLE | rt-degraded-unreach |
| rt-degraded-update | Runtime.Degraded | restart job admitted | Runtime.Updating | holdBrowser called, refusal as rt-ready-update | rt-degraded-update |
| rt-unreach-boot | Runtime.Unreachable | probe ok with a new boot.id | Runtime.Recovering | lastRecovery{rung L3 or unknown} recorded from boot.previous | rt-unreach-boot |
| rt-unreach-ok | Runtime.Unreachable | probe ok, same boot.id | Runtime.Ready | transient network fault ended | rt-unreach-ok |
| rt-unreach-wait | Runtime.Unreachable | probe fails again | Runtime.Unreachable | error: BROWSER_RUNTIME_UNREACHABLE; probes continue every 15 s; actionRequired set at once | rt-unreach-wait |
| rt-unreach-update | Runtime.Unreachable | restart job admitted | Runtime.Updating | holdBrowser called, refusal as rt-ready-update | rt-unreach-update |
| rt-recover-ok | Runtime.Recovering | probe ok | Runtime.Ready | drivers reconnect, sweepTabs on the new drivers (existing) | rt-recover-ok |
| rt-recover-fail | Runtime.Recovering | 3 probes fail | Runtime.Unreachable | timeout: BROWSER_RUNTIME_UNREACHABLE | rt-recover-fail |
| rt-update-ok | Runtime.Updating | job ready and build.imageDigest equals the pin | Runtime.Ready | releaseBrowser called, drivers reconnect | rt-update-ok |
| rt-update-fail-degraded | Runtime.Updating | job failed (health or verify failure), slots not all ready | Runtime.Degraded | error: BROWSER_RUNTIME_UPDATE_FAILED shown from the job record; releaseBrowser called; no automatic retry | rt-update-fail-degraded |
| rt-update-fail-unreach | Runtime.Updating | job failed and probes fail | Runtime.Unreachable | error: BROWSER_RUNTIME_UPDATE_FAILED; releaseBrowser called; no automatic retry | rt-update-fail-unreach |
| rts-start-fail | Slot.Starting | no debugging port within the start limit, or exit | Slot.Absent | error: CHROMIUM_PORT_DISCOVERY_FAILED to the caller | rts-start-fail |
| rts-ready | Slot.Starting | port answers | Slot.Ready | lastCdpOkAt set | rts-ready |
| rts-self-exit | Slot.Ready | Chromium exits by itself | Slot.Absent | stop: next ensure starts it fresh | rts-self-exit |
| rts-probe-miss | Slot.Ready | probe unanswered 5 s | Slot.Ready | miss counted; an answer resets it | rts-probe-miss |
| rts-wedge | Slot.Ready | 3 consecutive misses | Slot.Wedged | lastWedge{slot,at,reason cdp_unanswered} recorded | rts-wedge |
| rts-wedge-release | Slot.Wedged | at once | Slot.Releasing | stop: SIGTERM, SIGKILL after 5 s; open CDP clients get a closed socket, so the Body fails fast with BROWSER_CDP_CLOSED | rts-wedge-release |
| rts-released | Slot.Releasing | Chromium exited | Slot.Absent | stop: profile dir and login kept; the next ensure starts fresh | sc-release-stop |
| rts-kill-fail | Slot.Releasing | alive 30 s after SIGKILL | Slot.Stuck | error: BROWSER_SLOT_STUCK recorded; other slots untouched | rts-kill-fail |
| rts-stuck-ensure | Slot.Stuck | ensure for that slot | Slot.Stuck | error: BROWSER_SLOT_STUCK (503); profile dir stays locked | rts-stuck-ensure |
| rts-stuck-exit | Slot.Stuck | the launcher process exits (L3 with 3 stuck slots, or the restart operation) | Slot.Absent | stop: the recreated container starts with no instances | rts-stuck-exit |
| rt-unknown-wedge | Runtime.Unknown | first /v1/status answers with a slot wedged, releasing or stuck | Runtime.Degraded | lastWedge recorded; the launcher's L1 already acts | rt-unknown-wedge |
| l3-ensure-fail | Launcher.Serving | ensure fails on 3 different slots for launcher-side reasons (CHROMIUM_PORT_DISCOVERY_FAILED, CHROMIUM_CDP_READY_TIMEOUT), or 3 slots are stuck, and the bound allows it (uptime 60 s, no self-exit within 10 min) | Stopped | stop: self_exit:<reason> written to .boot.json, exit 70, the compose policy recreates the process | l3-ensure-fail |
| l3-suppressed | Launcher.Serving | the same condition within 10 min of the previous self-exit, or before 60 s uptime | Launcher.Serving | limit: no exit (l3Suppressed true, status stays Degraded); the restart operation is the way out | l3-suppressed, rts-self-exit-bound |
| l3-sigterm | Launcher.Serving | SIGTERM (operator restart, docker stop) | Stopped | stop: reason sigterm written to .boot.json, exit 0 | l3-sigterm |
| rt-legacy | Runtime.Unknown | first read: /v1/status answers 404 NOT_FOUND while /healthz answers (a runtime image older than the managed runtime, for example after a Body swap by an older updater that did not move the sidecar) | Runtime.Ready | none (build.version legacy, converged false, actionRequired true: the restart pulls the pin; an image that answers neither stays a failed read) | rt-legacy |
| lf-pause | LiveSub.Active | visibility false while another subscriber is Active | LiveSub.Paused | no picture to it; its WebRTC peer closed | lf-pause |
| lf-pause-last | LiveSub.Active | the last Active subscriber pauses or disconnects and only paused ones remain | LiveSub.Paused | stop: screencast and DOM watch stop, the cached picture and the subscriptions stay (not idle-reaped) | lf-pause-last |
| lf-resume | LiveSub.Paused | visibility true | LiveSub.Active | cached picture at once, then the stream restarts if stopped (fresh picture even for a static page) | lf-resume |
| lf-paused-attach | LiveSub.Absent | WS opens with ?visible=0 | LiveSub.Paused | no bringToFront, no stream, no picture | lf-paused-attach |
| lf-paused-change | LiveSub.Paused | navigate, resize or a new URL while nobody is Active | LiveSub.Paused | stale pictures dropped, no stream started; webrtc_offer refused (unavailable) | lf-paused-change |
| lf-slow-peer | LiveSub.Active | pictures while the socket is congested | LiveSub.Active | limit: one held picture, newest wins, written on drain; dropped on pause, tab or mode switch and disconnect | lf-slow-peer |
| lf-base-patch | DomBase.None | domPatch opted in, a full mirror written, then a changed one | DomBase.Ready | dom_patch against the written mirror; tab, mode or stream switch returns to DomBase.None | lf-base-patch |
| lf-base-same | DomBase.Ready | a capture equal to the written mirror | DomBase.Ready | nothing sent (dom_scroll if only the scroll moved) | lf-base-same |
| lf-base-resync | DomBase.Ready | domPatch with baseSeq null, or repeated with a different or no baseSeq | DomBase.Ready | full dom_snapshot again (deferred while Paused) | lf-base-resync |
| lf-cdp-close | Driver.Ready | the sidecar CDP socket closes (Chromium gone, sidecar restart, release, over the cap) | Stopped | stop: every session of that driver instance leaves the list, subscriber sockets close, Bot calls get BROWSER_SESSION_NOT_FOUND; the next browser_open makes a new driver | lf-cdp-close |
| sc-ready-timeout | Slot.Starting | /json/version never answers | Slot.Absent | timeout: Chromium and its Xvfb are both stopped | sc-ready-timeout |
| lf-gone-active | LiveSub.Active | WS closes or errors | Stopped | stop: the subscriber, its peer, its held picture and its base are dropped; with no subscriber left the stream and the cache go too | lf-gone |
| lf-gone-paused | LiveSub.Paused | WS closes or errors | Stopped | stop: as LiveSub.Active; a reconnect starts Active unless it asks ?visible=0 | lf-gone |
| lf-gone-session | LiveSub.Absent | WS opens for a session that is gone | Stopped | error: BROWSER_SESSION_NOT_FOUND, socket closed | lf-gone |
| lf-gone-base-none | DomBase.None | WS closes | Stopped | stop: nothing kept | lf-gone |
| lf-gone-base-ready | DomBase.Ready | WS closes | Stopped | stop: the base goes with the subscriber; a reconnect gets a full mirror | lf-gone |
| ho-expire | Handoff.Waiting | no subscriber and no activity for 24 h (reaper or capacity check) | Stopped | timeout: session closed as by a manual close; its slot and capacity are freed | ho-expire |
| ho-watched | Handoff.Waiting | older than 24 h but a subscriber is attached, or activity within 24 h | Handoff.Waiting | limit: not expired | ho-watched |
| ext-closed | ExternalDriver.Ready | the chrome-ops-mcp transport closes (ssh exit, keepalive lost, server exit) | Stopped | stop: its sessions leave the list and their subscriber sockets close; the next browser_open makes a new driver | ext-closed |
| gt-tabless-slot | GeminiSlot.TabGone | reconcile finds a seat with no tab and no fork, idle for idleMs or deleted | GeminiTab.Absent | stop: the seat's Xvfb and Chromium released | gt-tabless-slot |
| pc-refuse | Cdp.Connecting | no seat, owner profile, external engine, restart job, or capacity full | Done | error: reason returned before the upgrade, nothing held | pc-refuse |
| pc-open | Cdp.Connecting | slot driver ready and upstream CDP open | Cdp.Open | none | pc-open |
| pc-open-fail | Cdp.Connecting | sidecar, driver or upstream failure | Done | error: reason returned, the hold is dropped and an unheld slot released | pc-open-fail |
| pc-client-close | Cdp.Open | client closes or `Browser.close` | Done | stop: own targets closed, hold dropped | pc-client-close |
| pc-idle | Cdp.Open | timeout: no client command for `idleTimeoutSec` (`screencastFrameAck` not counted) | Done | timeout: own targets closed, socket closed with BROWSER_CDP_IDLE | pc-idle |
| pc-evict | Cdp.Open | engine open needs capacity and this is the least recently used P-CDP-only slot | Done | stop: closed with BROWSER_CAPACITY_REACHED, slot released | pc-evict |
| pc-upstream-closed | Cdp.Open | Chromium or sidecar CDP closes, or a restart job starts | Done | abort: client socket closed with the reason, the next connect starts with no tabs | pc-upstream-closed |
| pc-slot-kept | Slot.Held | last `browser-mcp` session closes while a connection is open | Slot.Held | none | pc-slot-kept |
| pc-keeper-close | Slot.Held | last connection ends while a session or opening exists | Running | stop: blank page closed, Chromium stays | pc-keeper-close |
| pc-slot-release | Slot.Held | last connection ends and no session or opening exists | Stopped | stop: blank page and Chromium released, profile dir stays | pc-slot-release |
| rm-default | Idle | a session is created | Render.Video | none (pinned video; no DOM watch or snapshot until setRenderMode dom or auto) | rm-default |
| rm-close | Render.Video | the session closes, or the CDP socket fails | Stopped | stop: every stream and DOM watch of the session stops | rm-close |
<!-- stateful-table:end -->

- **送信後は待つ**: 欄（メール・パスワード・TOTP）を入力して Enter した後は、`settle(before, submittedField)` が、その同じ欄が見えている間、入力不正でも CAPTCHA でもなければ早く返さずに `settleMs` まで待つ。Google は送信の最中にページ（URL・「別の方法」・スピナー）を変えるが、欄は DOM に残る。以前はこの途中の変化で `settle` が返り、次の周で `once('password')` に当たって、ログインが実際には完了する直前に `failed`（段階 `step_field`）になっていた。待つのを終える条件は、送信した欄が消える／CAPTCHA／入力不正／`settleMs` 切れの4つだけ。入力不正（見えている欄の `aria-invalid="true"`）は、誤ったパスワード・メールとして待たずに返す（再入力はしない）。

- **サインアウト中の Google ページ**（`gemini.google.com/app` などは accounts.google.com へ飛ばない）: accounts.google.com 以外の https `*.google.com` で、ログイン用リンク `a[href*="accounts.google.com/ServiceLogin"]` か「Sign in / ログイン」が見えるなら、そのリンク（origin が accounts.google.com の `/ServiceLogin` か `/v3/signin` のものだけ。無ければ `ServiceLogin?continue=<今の URL>`）へ `Page.navigate` し、落ち着くまで待つ。ログイン用の要素が無いページだけ `already_signed_in`（資格情報も取らない）。
- **ページ遷移中の読み取りは失敗にしない**: メール・アカウント選択から `/challenge/pwd` への全面遷移の最中は、古い実行コンテキストが壊れて `Runtime.evaluate` が例外を投げる、または値を返さないことがある。読み取りの例外・値なし（`href` が文字列でない）はその回の確認を飛ばして次の回へ進み（`settle` の持ち時間 `settleMs` の中）、最初の読み取りも同じ扱いにする。入力の前には `Page.bringToFront` を呼んでタブを前面にする（失敗しても続ける）。失敗した時は、理由コードに加えて、どの段階で止まったかを示す固定の段階名（`start`・`read`・`settle`・`type`・`step_field`・`step_chooser`・`step_another`・`step_selection`）だけを `engine.mjs` が `console.warn` に出す（URL・本文・値・エラーメッセージは載せない）。
- **選択直後の古い一覧は読まない**: アカウント選択の行をクリックすると、Google は `/challenge/pwd` へ移るが、入力欄が描画されるまでの間、直前の選択一覧（`[data-identifier]`、可視）が DOM に残る（本番サイドカーで約 0.3〜1.2 秒。実測は進行バーあり・欄なし・一覧可視）。これを選択画面と読むと、1回きりのクリックを使い切っていて `step_chooser` で `failed` になっていた。`/challenge/pwd|totp|selection` で欄・選択肢が無い間は、一覧が見えていても `transient` とする（欄が出れば `field`）。
- **読み込み中は待つ**: ページ読み込みが終わっていない（`document.readyState !== 'complete'`）間、および `/challenge/pwd`・`/challenge/totp`・`/challenge/selection` で入力欄・選択肢がまだ描画されていない間は `transient` とし、`settleMs` まで待つ（以前は欄が出る前の最初の 250ms で `terminal` と判定し、パスワードを打つ前に `captcha_or_human_required` で止まっていた）。見えている CAPTCHA はこの待ちに関係なく即 `terminal`。待ちきれなければ `failed`。失敗の理由コード（列挙値だけ）は `engine.mjs` の `ensureGoogleLogin` が1回だけ `console.warn` に出す（Gemini タブ経由と自動再ログインの両方）。
- **`page`（MCP の応答）**: `browser_open` / `browser_navigate` / `browser_interact` の応答に、既定の `browser_snapshot` と同じ内容を `page` として足す（Bot の呼び出しが `2N+3` から `N+2` に減る）。撮影は `browser.snapshot` を通るので `noSecretCapture`（`BROWSER_TARGET_SECRET_ENTRY`）は変わらず、撮れない時・時間切れの時は `page: null`（操作そのものの失敗にはしない）。入力スキーマと単独の `browser_snapshot` は不変。HTTP API は不変。
- **見えるものだけ**: 入力欄・CAPTCHA の判定は、見えている要素（`getClientRects()` が空でない）だけを数える。本物の Google は通常のパスワード画面にも、隠れた `input[name="ca"]` と隠れた `input[type="email"]` を必ず置き、メール欄そのものも `type="email"` か `type="text" name="identifier"`（新しい Google の見た目）の両方があるので（欄の判定は `input[type="email"], input[name="identifier"]`）、隠れた要素は CAPTCHA にも入力欄にもしない（隠れた欄が先頭にあっても、見えている欄を探す）。送信は `Enter`（`key`・`code`・`windowsVirtualKeyCode: 13`、keyDown に `text: '\r'`）。失敗の理由コード（列挙値だけ。URL・本文・資格情報は載せない）は `engine.mjs` が `console.warn` に1行出す。
- **待つ**: 操作のたびに、`settleMs`（既定 15 秒、`pollMs` 刻み）まで、ページが前と変わり、かつ `transient` でなくなるのを待つ。途中の空白・`CheckCookie` は `captcha_or_human_required` にしない。`settleMs` が尽きても accounts.google.com のままなら `failed`。**accounts.google.com にいる間は `already_signed_in` を返さない**。
- **操作**（資格情報は最初に必要になった時に1回だけ取る）: `field` は入力して Enter（メール→パスワード→TOTP）。`chooser` は `data-identifier` の一覧を読み、Node 側で `username` と大小無視で比べて、その行をインデックスでクリックする（無ければ「別のアカウントを使用」を1回。それも無ければ `failed`）。`another` は「別の方法を試す」を1回だけクリックする（なお、これが無い `/challenge/*` は `captcha_or_human_required`）。`selection` はパスワード未入力なら `data-challengetype="1"`、入力済みなら `"6"`（認証アプリ。`totpCode` が無ければ `totp_required`）を選ぶ。無ければ `captcha_or_human_required`。
- TOTP を求められ `totpCode` が無ければ `totp_required`。同じ欄・同じ選択がもう一度出た（誤入力）時は `failed`（2 回目は打たない）。

**エンジンの自動起動**（`engine.mjs`）: `builtin` の全スロット（`owner`・`shared`・`seat-<botId>`）のセッションで、`handoffReason` が無く、タブが `https://accounts.google.com/` に開いた／遷移した時（`Target.targetInfoChanged`）、そのタブへ `ensureGoogleLogin` を1回だけ呼ぶ（待たずに、`secretTargets` の下で）。タブが accounts.google.com を離れるまで再発火しない（ループ・オーナーの手入力との競合を避ける）。失敗しても何も変えず、オーナーはライブ画面で続ける。

守り（名前付きの保護：秘密の漏えい、誤った相手への入力）:
- 打つ直前に毎回、トップフレームの `location.origin === 'https://accounts.google.com'` を、フォーカスと同じ `Runtime.evaluate` の中で確かめる（iframe・http・別オリジンは打たずに `failed`）。
- 秘密は CDP `Input.insertText` だけで入れる。`Runtime.evaluate` の式には入れない。エラー・戻り値・ログに入力値を載せない（失敗は理由コードだけ）。
- 入力中はそのタブを `secretTargets` に入れ、DOM ミラーの撮影・最初の1枚（`sendFirstFrame`）・Screencast の `frame` イベントの配信・`browser_snapshot`・`browser_screenshot`（`BROWSER_TARGET_SECRET_ENTRY` 409）を止める。認証ホストは、既定では最初から video、`auto` では `login_page` 規則で video（Screencast ではパスワードは点で映る）。
- サイドカー Chromium は `--password-store=basic` に加え `--disable-save-password-bubble` で保存の提案を出さない。

## UX 監査（`browser_ux_audit`、Wave 2）

`browser-mcp` への追加ツール。Gemini Web 席はコネクタ越しの画像ブロックを受け取れないので、画像は seat-mcp / 集約側が `show_image` で席へ届ける（契約: 統括の wave2-image-contract.md）。browser は画像ブロックを返すだけで、届け方は持たない。

| 項目 | 内容 |
| --- | --- |
| 測定の画面 | 拡大率 Z% は「幅 W/Z × 高さ H/Z の CSS 画面を devicePixelRatio Z」で作る。スクロールバーは `Emulation.setScrollbarsHidden` で隠す（サイドカーの Chromium は 15px の従来型バーで画面を狭め、390→375 のように折り返しが変わる）。`mobile` は常に false（Chromium の mobile 表示は内容に合わせて画面を広げ、横あふれが消える。メタ viewport ありなら innerWidth が内容幅、なしなら 980 になる） |
| 入力 | `url`（必須）、`viewports`（1〜4 個の `{width, height, zoomPercent?}`。省略時は 390x844@100% と 320x700@200%）、`zoomPercent`（自分の拡大率を持たない viewport の既定。50〜500）、`reducedMotion`（既定 true） |
| 出力 | `status`（最後の Document 応答）・`lang`・`title`・`errors`（例外・console error・Log error。URL のクエリは落とす）・`failedRequests`・viewport ごとに `overflow`（横あふれと原因要素）・`contrast`（本文の WCAG 比。大きい文字は 3、他は 4.5。グラデーション背景は色の止め位置ごとに重ねて最悪値で判定。`url()` 画像など読めない背景だけ `unknown`）・`targets`（44x44 未満。行内リンクと disabled は除く）・`reducedMotion`（通常と `reduce` の実行中アニメーション数と `honored`）・先頭 viewport の PNG（MCP 画像ブロック。本文には mime と bytes だけ） |
| 拡大率 | W×H の画面を Z% で見る = CSS 幅 W/Z・高さ H/Z、`devicePixelRatio` Z。`Emulation.setDeviceMetricsOverride` で当てる |
| 隔離 | ドライバーの `createIsolatedTab()`（`Target.createBrowserContext` の新しい文脈の空タブ）。Cookie・保存領域・ログインを持たず、`closeTab` が文脈ごと捨てる。セッション表には載せない（パネルにも通知にも出ない）。外部（chrome-ops）ドライバーは持たないので `BROWSER_UX_AUDIT_UNSUPPORTED` |
| SSRF | 既存の `assertSafeNavigationUrl`（navigate と同じ規則）を、タブを作る前と、読み込み後の最終 URL（リダイレクト先）の両方で通す。接続そのものはサイドカーの出口規則が止める |
| 守り | 同時 2 件まで（`BROWSER_CAPACITY_REACHED`）。読み込み 20 秒・全体 60 秒で `BROWSER_UX_AUDIT_TIMEOUT`。測る前と撮る前に `noSecretCapture` を確認。ページの本文は返さず、数値と要素名（タグ・id・先頭の class）だけ |

状態の遷移は、上の正本表の `UxAudit.*` の行。`src/browser/ux-audit.mjs`（測定。`pageAudit` はページ内で動く自己完結の関数）、`engine.uxAudit`（タブの確保と後始末）、`mcp.mjs`（入力スキーマと画像ブロック）。
## ライブ画面のタブを前面に出す（オーナー操作の引き継ぎ）

`owner` プロファイルの Chromium は 1 つのウィンドウを全員で使う（オーナーのタブ・`owner` を選んだ Bot のセッションのタブ。Gemini 席は席ごとの `gemini-<botId>` スロットで、この窓を使わない）。背景のタブは描画されず、Screencast のフレームも止まり、CDP の入力も無視される（Gemini 席側は入力の前に `Page.bringToFront` を呼ぶのはこのため）。以前の browser はセッションのタブを前面に出さなかったので、別のタブが前に出た後は、パネルの絵が固まり、クリックもキーも効かなかった（2026-12-18 Discord ログインの引き継ぎ）。

| 事象 | 動き |
| --- | --- |
| 最初の購読者がつながる／`activateTab` | ドライバーの `bringToFront(targetId)`（CDP `Page.bringToFront`）をそのタブへ。失敗・未対応（外部 Chrome）でも続ける |
| オーナーの `mouse`（`mousePressed`）・`key`・`insertText`・`domInput` | 入力の直前に同じタブを前面へ（毎回。前面なら何も起きない）。`mouseReleased`・`mouseMoved`・`wheel` は呼ばない（同じタブで進行中の前面化は待つ） |

ライブ入力（`insertText`・`key`・`mouse`・`wheel`）は、受けた時点の `activeTargetId` のタブに結び付き、タブごとに受けた順でドライバーへ渡る（離しは押下を追い越さない）。順番待ちに含むのは前面化までで、前の入力への CDP の返事は待たない。`key` は `keyDown` と `keyUp` を続けて送る。前面化を待つ間にタブが閉じた入力は捨てる（`domInput` も同じ）。順番（`inputOrder`）は `browser` のセッションがメモリにだけ持ち、タブ・セッションの終了と本体再起動で消える。

状態の遷移は、正本表の `LivePane.*` の行。他の席が入力の間だけ前に出す短い窓（Gemini 席の foreground lock）とは競合しない: どちらも入力の直前に自分のタブを前へ出す。

## サイドカーの出口規則（ループバックと IPv6、w2b2）

ページの通信は、DNS の答えが何であっても、ループバック・リンクローカル・私的アドレス・内部 IPv6 へ出さない。URL の検査（`assertSafeNavigationUrl`）は名前とリテラルしか見ないので、公開名が 127.0.0.1 に解決されると通ってしまう。以前の `entrypoint.sh` は `-o lo -j ACCEPT` を 127.0.0.0/8 の REJECT より前に置いていたので、その REJECT は届かず、Chromium（uid 1002）はループバックの Chromium デバッグポート（認証なし）と、`0.0.0.0:7788` の launcher の中継（Origin を落とす）へつなげた。launcher の CDP 接続とページの通信は、uid・ポート・インターフェースのどれでも区別できないので、**送信元アドレス**で分ける。

| 流れ | 規則 | 理由 |
| --- | --- | --- |
| 返信（確立済み） | `ESTABLISHED,RELATED` を受ける | Body → launcher の応答、launcher → Chromium の戻り |
| root（docker のヘルスチェック） | `-o lo` かつ `--uid-owner 0` を受ける | Chromium と launcher は 1002 で root ではない |
| launcher → Chromium の CDP | `-o lo -s 127.0.0.2 -d 127.0.0.1` を受ける | launcher は `127.0.0.2` に bind して `127.0.0.1` へつなぐ（`BELLTEAM_BROWSER_CDP_SOURCE`）。ページは送信元を選べず、`127.0.0.1` へつなげば送信元も `127.0.0.1`、`127.0.0.2` へつなげば宛先も `127.0.0.2` なので、どちらも当たらない |
| Docker の DNS | `-o lo -d 127.0.0.11` かつ元の宛先ポート 53（udp・tcp） | 名前解決。元のポートで絞るので `127.0.0.11:7788` は通らない |
| 上記以外のループバック | `127.0.0.0/8` を REJECT | ページ → デバッグポート・launcher を閉じる |
| 私的・内部 | 10/8・172.16/12・192.168/16・169.254/16・100.64/10・0/8・224/4・240/4 を REJECT | 既存に 240/4 を追加 |
| IPv6（スタックが有効な時だけ。無効なら何もしない） | `::/96`・`::ffff:0:0/96`・`64:ff9b::/96`・`2002::/16`・`2001::/32`（IPv4 を埋め込む形）・`fc00::/7`・`fe80::/10`・`fec0::/10`・`ff00::/8` を REJECT。`ip6tables` の失敗も終了 | compose の `disable_ipv6` だけに頼らない |

失敗は `set -eu` で終了し、Chromium は起動しない（再起動方針が再試行する）。読み戻し（`iptables -C`）で 3 つの loopback 例外があること、`-o lo -j ACCEPT`（全部通す規則）が無いことを確かめてから起動する。

URL 側（`settings.mjs`）: IPv6 リテラルは 8 つの 16 ビット群に開いて判定する（`::`・`::1`・`::a.b.c.d`・v4 写像 `::ffff:…`（16 進形も）・`fe80::/10`・`fec0::/10`・`fc00::/7`・`ff00::/8`・NAT64・6to4 は埋め込み IPv4 を私的判定、Teredo は拒否）。IPv4 は 224 以上（マルチキャスト・予約）も拒否する。

実機の確認（デプロイ後）: `docker exec -u 1002 <sidecar> node /app/egress-check.mjs` が `{"pageToLoopbackRefused":true,"pageToOtherLoopbackRefused":true,"launcherCdpSourceAllowed":true,"dnsWorks":true}` を出して終了コード 0。状態の遷移は正本表の `Egress.*` の行。

## 映像に入った直後の1枚目

`Page.startScreencast` は Chromium が再描画するまで最初のフレームを出さず、静止ページでは長く空白のままになる。そこで `engine.mjs` の `beginScreencast` は、Screencast を始める全ての場面（DOM→映像の切替、映像モードでの最初の接続、映像中のリサイズの撮り直し）で、同時に `driver.screenshot(targetId, { quality: 80 })` を1枚撮り、`frame` として配り `lastFrame` に残す（WebRTC 中の購読者には送らない）。撮っている間にモード・タブ・Screencast が変わった時、または本物の Screencast のフレームが先に届いた時（`frameSeq` が進んだ時）は、その1枚を捨てる。`screenshot` を持たないドライバーでは何もしない。

## 固まり・操作の失敗・ハンドオフ後の画面（Play Console 事案）

| 症状 | 原因 | 直し |
| --- | --- | --- |
| `browser_navigate` も続く `browser_snapshot` も60秒で時間切れ | タブに JS ダイアログ（Play Console の「このページを離れますか」＝`beforeunload` 等）が開くと、そのタブへの CDP 呼び出しが全部止まる。サイドカーのドライバーは CDP に時間切れを持たず、ダイアログも誰も閉じなかった | `Page.javascriptDialogOpening` を受けたら自動で答える（`beforeunload`・`alert` は accept、`confirm`・`prompt` は dismiss）。CDP 呼び出しは20秒で `BROWSER_CDP_TIMEOUT`（504）になり、ツール側の60秒を待たずに読める失敗になる |
| `browser_interact` が何も起きないのに `{ok:true}` | click は `text` を見ておらず、`:has-text()` などの不正な CSS は `querySelector` が例外を出すが、ページ内の例外（`exceptionDetails`）を見ていなかった | `interact.mjs` が click 先をページ側で解く（`selector`＝CSS／`text=表示文字`／`CSS:has-text("文字")`、`text`＝表示文字・aria-label）。見えている要素の中心を本物のマウスで押す。見つからない・不正・見えないは `BROWSER_INTERACT_NOT_FOUND` / `_INVALID_SELECTOR` / `_NOT_VISIBLE`、ページ内の例外は `BROWSER_INTERACT_FAILED`、指定なしは `BROWSER_INTERACT_NO_TARGET`。`ok` は本当に操作した時だけ |
| `browser_snapshot` の操作要素が80件で打ち切られ、主要ボタンが入らない | 隠れた要素も数えて先頭80件を切っていた | 見えている要素を先に並べる。`maxInteractive`（〜300）・`maxText` を受け、`totalInteractive` で総数を返す |
| `browser_screenshot` が `{mime, bytes}` だけ | データを本文に入れていなかった | `seat-mcp` が読む `Symbol.for('bellteam.mcp.image')` で画像ブロックを付ける（本文は従来どおり mime と bytes） |
| ハンドオフ完了後も同じセッションがログイン画面のまま | 推定（再現はできていない）: オーナーが同じプロファイルの別のタブ／別セッションでログインすると、Bot のタブは古いログイン画面のまま。パネルは一覧の先頭のセッションへつなぐので、並行セッションがあると別のセッションで操作されやすい | `/api/browser/sessions` はハンドオフ待ちのセッションを先頭にする。`handoff-complete` の時にタブがまだ認証ページなら再読込して、cookie を反映する |

Play Console の「読み込んでいます」が `snapshot.text` の先頭に残る件は、ページ側の表示がそのまま出ているもので、今回は直していない。

## タブを閉じる・セッション一覧の順

- **`closeTab`**（追加の WS メッセージ）: `{ type: 'closeTab', targetId }`。オーナーが1枚のタブを閉じる。`allowedTargets` に無い `targetId` は無視。閉じる時は `driver.closeTab` のあと `dropTarget`（Chromium 側で閉じた時の `destroyed` と同じ処理）で、開き元（`openerId`）があればそこへ、無ければ先頭のタブへ戻し、`state` を配る。**最後の1枚ならセッションごと閉じる**（購読者の WS も閉じる）。
- **`GET /api/browser/sessions`**: `createdAt` を持つ。並びは**ハンドオフ待ちが先頭、そのあとは新しい順**（パネルは先頭へつなぐので、Bot が新しく開いたセッションが選ばれる）。

## Chromium サイドカー（任意の配布、モリー）

> The sidecar is the managed component `browser-runtime` (implemented 2026-12-19, i2): see [Managed browser runtime](#managed-browser-runtime-browser-runtime-design-d1-2026-12-19). This section describes the container itself.

**プロファイルのロックの回復**: プロファイル（`/srv/bellteam/state/browser-profiles/*`）はコンテナを作り直しても残るが、Docker のホスト名は変わる。前のコンテナのホスト名を指す `SingletonLock`・`SingletonSocket`・`SingletonCookie` が残ると、Chromium は起動してすぐ終了し、`CHROMIUM_PORT_DISCOVERY_FAILED`（配送では `BOT_DELIVERY_FAILED`）になる。`launcher.mjs` の `ensureProfileInstance` は、そのスロットを持つ生きたインスタンスが無い時だけ、`DevToolsActivePort` と合わせてこの3つを消してから Chromium を起動する（生きたインスタンスがあれば何も消さず、そのまま返す）。

内蔵ブラウザの `builtin` は、別コンテナ `bellteam-browser`（Xvfb ＋ GUI Chromium）へ `POST /v1/profiles/ensure` して、そのプロファイルの CDP 入口を得る。入れない設置では `BROWSER_SIDECAR_UNAVAILABLE`（503）を返し、他の機能は変わらない。

| 接続 | 内容 |
| --- | --- |
| 本体 → サイドカー | `BELLTEAM_BROWSER_SIDECAR`（unix ソケット `/run/bellteam-browser/sidecar.sock`。コードの既定と商用配布で同じ。下の SEC-359）。`/v1/profiles/ensure`、`/v1/profiles/release`、`/v1/files/stage`、`/v1/files/unstage`、`/v1/downloads/take`、`/healthz`、CDP の WebSocket 中継 `/v1/cdp/<slot>`（Host を loopback に直し、Origin は落とす） |
| サイドカー → 外 | 起動時に `entrypoint.sh` が iptables の OUTPUT で 10/8・172.16/12・192.168/16・169.254/16・100.64/10・127/8（lo 以外）・0/8・multicast を拒否し、確認してから uid 1002・権限なしに落とす。失敗すれば終了する（規則なしで Chromium は起動しない） |
| 配布 | 商用配布の `distribution/server/compose.yaml` に含み、標準で起動する（2026-12-27 Owner指定。既存の設置への追加は[runtime の図](../runtime/container-update-bundled.md)）。画像 `ghcr.io/kitepon/bellteam-browser` は `publish-browser-sidecar.yml`（main の手動実行）。本体のサービスへは制御ソケットの volume `browser-control` と接続先の環境変数を足す。プロファイルは専用 volume `browser-profiles` |

既知の限り：Chromium のサンドボックスは Docker 既定の seccomp で動かないため `--no-sandbox`（コンテナを境界とする）。制御口は `browser-control` volume の unix ソケット。TCP 7788 はサイドカーの loopback だけで聞く（下の SEC-359。反映前の設置は下の「制御口の呼び手の確認」のまま）。

### Control-port caller check (SEC-276)

Applies to installs still on the TCP endpoint (and to an operator's own TCP endpoint); the standard compose now listens on loopback only (SEC-359 below). Real membership of the sidecar's network: the Compose project's default network, shared with `bellteam`, `bellteam-browser` (standard), the opt-in `run-host` / `run-host-prepare`, and anything an installer adds. TCP to 7788 is therefore reachable from all of them.

```
bellteam (Body) --TCP 7788--> launcher --allowed peer--> routes + /v1/cdp relay --> slot Chromium
run-host / other --TCP 7788--> launcher --403 / upgrade closed (no slot, no relay)
healthcheck (same container) --127.0.0.1--> launcher (loopback always allowed)
launcher --DNS 127.0.0.11--> "bellteam" (the Body service name)
```

| Item | Contract |
|---|---|
| Where | `distribution/browser-sidecar/launcher.mjs`, TCP listener only, first thing on every request and on every upgrade. The unix socket listener (file access is the boundary) is unchanged |
| Allowed | Peer address (leading `::ffff:` stripped) is loopback (never touches DNS), or is one of **all** addresses the name `BELLTEAM_BROWSER_PEER_HOST` (default `bellteam`) resolves to **at that moment** (an IP literal is compared as is). No cache; simultaneous connections share one lookup |
| Refused | HTTP `403 {"error":"PEER_FORBIDDEN"}` with `Connection: close`; an upgrade gets `403` and is closed. A socket that closes during the lookup is never counted as a CDP client. Nothing is created, ensured, released or relayed |
| Why not a shared secret or a second network | Existing installs run the saved model (`installation/normal.json`); compose-file changes do not reach them, a sidecar image does (moved with the Body swap by `apply_sidecar`). No secret to provision, no Body or compose change |
| Protection (named) | Privilege escalation: a container with no mount or credential for the profile volume must not drive the Owner's signed-in browser |
| Self-exit | Stateless per connection. Body recreated with a new address: the next connection resolves it. DNS failure: that connection is refused; the Body's existing 15 s probe and next call retry, nothing latches |
| Limit | Trusts the Docker network's name resolution and source addresses; an actor able to create containers or hold NET_ADMIN on the network is outside this check (it already owns the host) |

States and events: rows `sc-peer-*` of the stateful table above.

### Seats cannot reach the control port (SEC-359; sidecar image, compose and updater implemented, live check pending)

The peer check above cannot stop a seat: seats (uid 1000) run inside the `bellteam` container, so they have the Body's address. The boundary between the Body server (uid 1001) and seats is file permission, so the control port moves from TCP to the launcher's existing unix socket in a directory only the Body server user can traverse.

```
Body server (uid 1001, gid 1001) --unix /run/bellteam-browser/sidecar.sock--> launcher (uid 1002, group 1001) --> slot Chromium
seat (uid 1000, gid 1000) --X--> directory 1002:1001 0750 (cannot traverse)
seat / run-host / other container --X--> TCP 7788 (listens on the sidecar's loopback only, for the healthcheck)
```

| Item | Contract |
|---|---|
| Volume | Plain named volume `browser-control` with **no driver options** (the Body swap check `src/server-state-writers.mjs` rejects a `tmpfs` volume, and a rollback runs the previous image's check). Mounted at `/run/bellteam-browser` in `bellteam` (with `nocopy`) and `bellteam-browser` (without it: Docker seeds the empty volume with the image directory's owner, uid 1002) |
| Directory mode (browser module, needs a new sidecar image) | `entrypoint.sh` drops to uid 1002 with supplementary group 1001 (`setpriv --groups=1001` instead of `--clear-groups`). Before listening the launcher sets the socket directory to group 1001, mode 0750, on every start, ignoring a refused change (the mode change is attempted even when the group change is refused): if it is not the owner it cannot create the socket, and if it cannot set the group the 0750 mode locks the Body out, so both fail closed |
| Sidecar | `BELLTEAM_BROWSER_LISTEN=127.0.0.1:7788`. The launcher already removes a stale socket before listening and listens with mode 0666 (the directory is the boundary) |
| Body | `BELLTEAM_BROWSER_SIDECAR=/run/bellteam-browser/sidecar.sock`. Body code is unchanged |
| Order | The sidecar image with the directory step is published first; the same change that adds the volume pins its digest. An older image leaves the seeded directory 1002:1002 0755, which a seat can traverse |
| Existing installs | The host updater (distribution module) rewrites the saved model only when the Body's endpoint is a shipped default, `http://bellteam-browser:7788` or `/run/bellteam-browser/sidecar.sock`; any other value, or no variable, is the operator's (converged, never rewritten). One predicate serves both the converged check and the rewrite, and the rewrite's output must read as converged. The first swap is run by the old updater, which moves only image and limits, so SEC-359 stays open on that install until the converge run. Rollback restores the previous model. Endpoint, Body mount, volume definition and the sidecar's LISTEN, mount and removed `/run/bellteam-browser` tmpfs entry change in one step. A shipped default is converged only when all of those are in place: the old updater's add-missing-sidecar path copies the socket endpoint and the volume but not the Body mount, and that model must read as not converged (the browser is Unreachable until the same-Body converge run; that install had no browser before). Tests: each of old TCP model, endpoint without Body mount, full model, operator endpoint; the rewrite's output is converged |
| Tests before publishing the compose change | `scripts/bundled-swap-real.sh` installs the old Body with the new compose file, so it covers none of these: (a) unit: the state-writer check with a running sidecar on `browser-control`, forward and recovery; (b) real Docker: saved TCP model, swap by the old updater, converge, runtime `ready`, uid 1000 gets `EACCES`; (c) real Docker: a forced failure of the converge run, then recovery returns a healthy Body on the TCP model |
| Same change set | The endpoint default, distribution rows and network-membership text of this README, the compose comment "The body gets no mount from it", `distribution/server/README.md` (storage on the Body), `test/browser-sidecar-compose.test.mjs`, `test/container-update-host.test.py` |
| Known limits | Seats have `sudo NOPASSWD: ALL` in the Body image (the Owner-held limit stated in `auth-mediation/README.md`), and root passes a 0750 directory. Any older sidecar image (an operator's `BELLTEAM_BROWSER_IMAGE`, or the pin of an older Body) can leave or, after Docker seeds an empty volume again, restore a 0755 directory |
| Protection (named) | Privilege escalation: a seat must not drive another profile, the Owner's signed-in browser included |
| Self-exit | No latched state: group and mode are set again at every launcher start, whether the volume kept its owner or Docker seeded it again. A Body or sidecar restart reconnects; while the sidecar is down the Body's existing probe and next call retry |
| Done | On a live install a seat (uid 1000, without sudo) gets `EACCES` on the socket and a refused TCP 7788, and the Body's `/api/browser/runtime` is `ready` |
| Verified | Real Docker 2026-12-27 (GitHub run 52125769844, throwaway branch): a `nocopy` mount created first, then the old-image mount, seeds 1002:1002 0755; after the directory step 1002:1001 0750; volume options `null`; uid 1001 connects, uid 1000 gets `EACCES`, also after restart and recreate; an unseeded root-owned volume yields no socket. Not run: the real images, the updater, a Body swap |

## Analytics opt-out

Every Bot profile slot (`seat-<botId>`, `shared`) gets the cookie `kitepon_analytics_optout=1` on `.kitepon.dev` when its driver connects, before any page (engine and P-CDP alike), and the `browser_ux_audit` context gets it before its navigation. It stops the kitepon.dev counters (`measurement-screen-design.md` section 9 of the measurement project), so Bot visits are not counted as customers. It is the same on every install and is sent to kitepon.dev only. The `owner` profile, Gemini slots and external Chrome are never touched.

## P-CDP `browser-cdp`: filtered CDP for KiteTab (slice I2; audit a5 CONDITIONAL_PASS, C1-C3 adopted; the internal-port route is integration's)

Contract: `isabel-commercial-integration.md` 3.1-3.3 (distribution design, audits a1/a2). This section is how the browser module builds it; the allow list and the filter rules are that contract's 3.2, and only what differs is written here.

```
seat client --WS upgrade, internal port, X-Bellteam-Seat--> integration (resolves botId) --browser.upgradeCdp(request, socket, head, {botId})--> cdp-proxy.mjs
cdp-proxy --engine: admit, hold the slot--> engine.mjs (drivers, sessions, capacity)
cdp-proxy --one upstream CDP WebSocket per client connection, via /v1/cdp/<slot>--> slot Chromium
cdp-proxy --DOM.setFileInputFiles only--> file-transfer.mjs (check) --> sidecar /v1/files/stage
```

| Item | Decision |
|---|---|
| Port | `upgradeCdp(request, socket, head, {botId})`. Refusals are answered before the upgrade as HTTP status + `{"error":CODE}`: `BELLTEAM_SEAT_UNRESOLVED` 403 (no botId, in every profile mode), `BELLTEAM_CDP_OWNER_PROFILE` 403, `BELLTEAM_CDP_ENGINE_EXTERNAL` 409, `BROWSER_CAPACITY_REACHED` 429, the runtime's restart-job error, `BROWSER_SIDECAR_*`. A fork seat is served as its Bot |
| State owner | `cdp-proxy.mjs` (per connection: owned target ids, own CDP sessions, held events) and `engine.mjs` (slot holds), memory only. A Body restart drops all of it and the first slot use sweeps the tabs |
| Upstream | One CDP connection per client, so Chromium itself keeps another connection's session ids unreachable. The proxy's own commands (ownership probe on its own browser session, close) use separate ids and their replies never reach the client |
| Ownership | Own = a target this connection created; a target whose opener is own; a target auto-attached under an own page, tab or child session; the `tab` target whose auto-attached child is own. The root session and a session from `Target.attachToBrowserTarget` confer nothing: they see every target of the slot. Target events that arrive while a `createTarget` reply is pending are held, then judged |
| Foreign auto-attach | On the root and browser-level sessions `waitForDebuggerOnStart` is forced to `false`; a foreign target is resumed (`Runtime.runIfWaitingForDebugger`, always: Chromium holds a popup for each auto-attached client until then, whatever the flag says) and detached, and neither event reaches the client |
| Order | Per connection, events and replies are delivered in the order Chromium sent them, also when judging one needs a probe |
| Commands | A command names no target or session, or an own one; else an error. `flatten` is forced to `true` on `attachToTarget` and `setAutoAttach` (nested messages would pass the filter unread) |
| Cookies | Besides the contract's rules, `hasExtraInfo` / `redirectHasExtraInfo` are set to `false`, or Puppeteer keeps every response pending while it waits for the dropped events |
| Methods added after recording the pinned clients | `Network.overrideNetworkState`, `Network.emulateNetworkConditions`, `Network.setUserAgentOverride`, `Network.emulateNetworkConditionsByRule` (only with an empty `urlPattern`), `Emulation.clear*`: they act on the connection's own page, and `chrome-devtools-mcp` `emulate` needs them |
| Slot hold | Connect goes through the engine's driver for the slot (so the first use sweeps once; later sweeps leave the connection's tabs), then one blank page is kept while any connection is open on the slot |
| Capacity | A slot held only by P-CDP is one unit of `maxConcurrentSessions`; joining a slot already held adds none. An engine open that needs room closes the least recently used of the idle sessions and the P-CDP-only slots |

Recorded on 2026-12-28 (KiteTab 0.1.3 relay, `chrome-devtools-mcp` 1.17.0, `agent-browser` 0.45.1, real Chromium): page open, navigation, snapshot, screenshot, script, console, network list and detail, emulate, click, tab list and close work. `agent-browser cookies` is refused (by design). Still refused with no visible failure: `Debugger.*`, `CSS.enable`, `WebMCP.enable`, `Autofill.*`, `Profiler.enable`, `Storage.getStorageKey`, `Page.getResourceTree`, `Network.setAttachDebugStack`, `Log.startViolationsReport`, `Target.getDevToolsTarget`, `Runtime.getIsolateId`. `resize_page` fails here and without P-CDP (the relay blocks `Browser.setContentsSize`).

Tests: `test/browser-cdp-proxy.test.mjs` (the `pc-*` rows against a stand-in CDP) and `test/browser-cdp-real.test.mjs` (real Chromium, skipped where none is installed: two connections and an engine tab on `shared`, popups with `noopener`, the `tab` probe, no cookie value crossing).

## Managed browser runtime `browser-runtime` (design d1, implemented i2, 2026-12-19; audit BR-01..06 and Trony's BR-06 ruling)

Status: **implemented** (launcher `/v1/status`, slot watchdog, stuck isolation, bounded self-exit, `.boot.json`; Body runtime-monitor, `GET /api/browser/runtime`, MCP `browser_runtime_status`, topic `browser`, refusal and Update Center wiring). Owner ruling 2026-12-19 (relayed by Trony): the browser must not be a separate box a coordinator resets by hand; BellTeam must see and manage its state. The state tables are in the canonical stateful block above (rows `rt-*` Runtime, `rts-*`/`sc-*` Slot, `l3-*` Launcher). Not yet verified on a real host: the host operation `restart_companion` (Centi, rabbit run) and the live probe against real Chromium.

### Facts that force the change (2026-12-19, primary)

| Fact | Evidence |
| --- | --- |
| The sidecar is part of the commercial `compose.yaml` (default-on since 2026-12-27), with a manual image workflow (`publish-browser-sidecar.yml`). The catalog has no sidecar row. | compose file header; update-catalog.md |
| It already moves with the Body swap, but only through the Body image's pin: t2s (2026-12-18) reads `/app/scripts/browser-sidecar-service.json` (`{schema, image@sha256, mem_limit, shm_size}`) and moves `services.bellteam-browser` when the pin differs; the host marks the Body row unconverged (`HostUpdater.sidecar_converged`, `UPDATE_CONVERGE`) while the installed service differs from the pin. On 2026-12-19 the pin equalled the running image (8e35aaaf), so the swap recreated nothing: "Up 17 h" was correct behaviour, not a missed swap. | container-update-bundled.md "Browser sidecar moves with the Body swap (t2s)"; `container-update-host.py` `sidecar_pin` / `apply_sidecar` |
| Nobody sees its state. `/healthz` answers `{ok, activeProfiles}`: no version, no per-slot state, no wedge record. The Body learned of the wedge only as a 20 s `Target.createTarget` timeout inside a model-list request. | `launcher.mjs` `onRequest`; MODEL_CATALOG_UNAVAILABLE |
| The only recovery was a manual `docker restart` by the coordinator (12:36Z), which the Owner rejects. | Owner ruling |

### Decision: (b) external module, controlled by BellTeam through contracted ports

The control plane stays what it already is: the `browser` module is a normal module inside the Body (MCP, live view, drivers, gemini-tab, now also the runtime monitor). The question is only where Chromium runs. Compared:

| Criterion | (a) Chromium inside the Body container (normal module) | (b) Chromium in a separate container that BellTeam owns (external module) |
| --- | --- | --- |
| Egress guard (w2b2, `entrypoint.sh`: deny 10/8, 172.16/12, 192.168/16, loopback, link-local, IPv6 rules) | iptables OUTPUT applies to the whole network namespace. The Body itself must reach other containers, so the guard cannot be applied without cutting the Body's own traffic. A per-process namespace is a container again. | Applied once for a container that only runs Chromium. Unchanged. |
| Trust domain | Chromium runs `--no-sandbox` (Docker seccomp blocks the user-namespace sandbox). A renderer escape lands in the Body's uid with every state volume, Bot data and secret. | Read-only rootfs, cap_drop ALL, uid 1002, no secrets, one volume (profiles). Unchanged. |
| Blast radius | 16 slots at 0.4 GB and up (logged-in Gemini pages more) inside the Body's cgroup: one leak or OOM kills Body processes. Today's 51-process leak would sit in the Body. | Own memory limit (16g); the Body survives a wedged or OOM-killed Chromium. |
| Body deploys | Every Body swap kills every Chromium: in-flight Gemini turns, Owner login sessions, warm Google logins. | Slots survive Body swaps unless the pin changes (sweepTabs reclaims orphan tabs). A runtime restart is one Update Center operation behind the execution hold. |
| Chromium security updates | Each Chromium CVE forces a Body image release and swap. | Phase 1: a new pin ships in the next Body image and t2s moves the sidecar with that Body swap. Phase 2 (below) can decouple it from Body releases. |
| Image and install size | Chromium, Xvfb, fonts, GUI libraries in every Body image, also for installs without a browser (the reason it is a separate container). | Only installs with the component pull it. |

(a) is rejected on structure: it dissolves the egress guard and the trust boundary (rows 1-2) and couples every Body deploy to every browser session (row 4). The module is **managed external**: what is missing is not the box but BellTeam's view of it and a recovery path it owns.

### Version truth (BR-01): one source for the target digest

Phase 1 (this design): **t2s stays the single source of truth.** The target digest is the pin in the Body image. There is no catalog row for the runtime and no second pin; the catalog schema does not change (every validator uses `exact()` field lists). `browser-runtime` in the Update Center is a **projection plus one operation**: the inventory row shows the running sidecar's `build.imageDigest` (from `/v1/status`) against the running Body's pin, and "converged" is the host's existing `sidecar_converged`. The operation `restart` recreates `bellteam-browser` at the **running Body's pin** (never another digest): if the installed image already equals the pin it is a plain force-recreate; if it differs (unconverged) the host pulls the pin by digest first, so one operator action also restores `converged`. A restart therefore cannot downgrade the sidecar: only a Body swap moves the pin, and it moves it forward.

Phase 2 (only if the Owner wants runtime releases independent of Body releases): a catalog row becomes the digest source and t2s's pin read is removed in the same change by Molly, so the dual-pin conflict (`restart`/update vs the next converge) never exists. Not part of this train.

### Boundaries (function diagram)

```mermaid
flowchart LR
  Owner[Owner: update screen in the 4 native apps] -->|operation restart on browser-runtime| UC[Update Center: /api/updates, six job states]
  Coord[Coordinator] -->|Owner Approval Box approval first, then the same operation| UC
  UC -->|parent: holdBrowser, then host step| HU[host updater / container-updater: Docker socket, closed RPC]
  BodySwap[Body swap job] -->|t2s: pin differs| HU
  HU -->|recreate exact service bellteam-browser at the running Body's pin| RT[browser-runtime container: launcher, slots, watchdog]
  subgraph Body[Body: browser module, control plane]
    Mon[runtime-monitor: probe, state, last wedge]
    Eng[engine, drivers, gemini-tab, MCP, live-ws]
  end
  Eng -->|ensure, release, files, downloads, CDP relay| RT
  Mon -->|GET /v1/status every 15 s| RT
  Mon -->|projection: row browser-runtime| UC
  Mon -->|read-only: GET /api/browser/runtime, MCP browser_runtime_status| Coord
  Eng -->|slot wedge: release and retry once| RT
  RT -->|slot watchdog: release wedged slot, record lastWedge| RT
```

| Owner | Part |
| --- | --- |
| Ink (browser) | launcher `/v1/status` + slot watchdog + boot record; runtime-monitor; `GET /api/browser/runtime` and the read-only MCP `browser_runtime_status`; gemini-tab wedge recovery (merged in #4551); this design |
| Molly (runtime / Update Center / container) | component row `browser-runtime` in the inventory and the `bellteam.updates.v1` contract (`src/update-center-contract.mjs`: component, kind, `restart` action, 43-locale messages `src/update-messages/*.json` i02); host operation `restart_companion` (recreate the exact service at the running Body's pin); job-ledger kind; compose default; publish workflow in the release train. Detail: [runtime/browser-runtime-update.md](../runtime/browser-runtime-update.md) (m3, Molly) |
| Kiro (execution) | the scoped browser hold H7-H10 (`holdBrowser` / `releaseBrowser`, lease 180 s) |
| Conversation owner (N102) | add `'browser'` to `knownTopics` in `src/http-events.mjs` (one line) |
| Apple (Rapi), Windows (Anis), Linux/Android (Neon) | the row in the update screen: standard face shows "browser runtime: normal / needs attention", versions and slot details only in the closed "details" section (apple/update.md rule); the `restart` button only while `actionRequired` |
| Trony / Eternity | rulings; audit (a1) after Gemini Web is live again |

The browser Web app was retired 2026-11-22; Milk's Workspace panel has no Update Center screen and is not a surface of this design.

### Contracted ports

**P1 `browser-runtime` (Body to runtime; existing calls unchanged, one added).** `/v1/profiles/ensure|release`, files stage/unstage, `/v1/downloads/take`, CDP relay `/v1/cdp/<slot>`, `/healthz` stay. Added: `GET /v1/status` (project network only, like today's routes):

```json
{ "schema": "bellteam.browser-runtime.status.v1",
  "build": { "version": "string", "imageDigest": "sha256:...", "chromium": "156.x" },
  "boot": { "id": "uuid", "startedAt": "ISO", "previous": { "endedAt": "ISO|null", "reason": "self_exit:<code>|unknown" }, "l3Suppressed": false },
  "limits": { "maxProfiles": 16, "idleProfileMs": 600000 },
  "slots": [ { "slot": "gemini-bot-x", "state": "ready|starting|wedged|releasing|stuck", "pid": 123, "startedAt": "ISO",
               "clients": 1, "lastCdpOkAt": "ISO", "lastWedge": { "at": "ISO", "reason": "cdp_unanswered" } | null } ],
  "lastWedge": { "slot": "string", "at": "ISO", "reason": "string" } | null }
```

Closed enums only; no URLs, tab titles, page text or file names. The boot record is one file on the profiles volume named `.boot.json` (leading dot, so it can never be a slot name: `sanitizeSlot` requires `^[a-z0-9]`), written by temp file and rename. A hard kill leaves `previous.reason` as `unknown`. The installed version shown to the Owner is `build.version` from this status (the source commit, passed as a build argument); a runtime image without `/v1/status` is reported as version `legacy`, never converged, with the restart offered. Build version is the source commit passed as a build argument (`BELLTEAM_BROWSER_BUILD_VERSION`, no network). An image cannot know its own digest, so `build.imageDigest` is `null` unless the host sets `BELLTEAM_BROWSER_IMAGE_DIGEST` on the service; with `null` the Body treats the runtime as converged (it never claims a difference it cannot see) and the host's `sidecar_converged` plus the restart job's `image == pin` check remain the digest truth. When the digest is known and differs from the Body's pin, that is the existing "not converged" fact, never a second target.

**P2 `browser-runtime-status` (browser module provides).** `GET /api/browser/runtime` (Owner-authenticated) and the read-only MCP tool `browser_runtime_status` (no arguments; coordinators and Bots read, nobody can restart through it) return the monitor's projection: `{ state, since, build, converged, actionRequired, job, slots[], lastWedge, lastRecovery, probe: { at, ok } }` (`actionRequired` is the one contract for offering restart, see P3); `state` is one of the Runtime states below. A change publishes one message on the notify stream, topic `browser`, deduplicated by fingerprint; publishing is **forbidden until `knownTopics` lists `browser`** (an unknown topic sets `all: true` and reloads every client). The same projection feeds the Update Center row. A failed status read shows as `Unreachable`, never as a fabricated `Ready`.

**P3 Update Center component `browser-runtime` (confirmed by Molly in m3: [runtime/browser-runtime-update.md](../runtime/browser-runtime-update.md)).** Kind `companion` in `bellteam.updates.v1` (closed enums: add the component id, the kind, and the plan action `restart` next to `update|rollback`; 43 locales) **and in the job ledger** (`kind` in update-jobs.md, `moduleId: browser-runtime`, and `latestJob.kind`); `companion` never reuses `container`, because readers treat `container` as a Body swap. The inventory row: installed digest, pin of the running Body, `converged`, `actionRequired` = state is `Unreachable`, or not `converged`, or `Degraded` for 10 min or more (Trony ruling 2026-12-19; the monitor is the single owner of this fact: the row and `GET /api/browser/runtime` both read it, nothing re-derives it). When everything is current the screen hides buttons (apple/update.md "すべて最新なら押すものは出さない"); the row is the one exception, and only while `actionRequired`. `restart` uses the six job states `queued, downloading, verifying, swapping, ready, failed`: the target is the running Body's pin: when the installed image equals it, downloading/verifying are no-ops; when it differs (unconverged) they pull and verify the pin by digest, so `converged` is restored too. `swapping` is the recreate (deadline 120 s), `ready` requires `/healthz` plus `/v1/status` `build.imageDigest` equal to the pin (probe 30 s). The host step is the new closed operation `restart_companion`: the exact service `bellteam-browser` (no free service, image, path, env or Docker argument), `browser-profiles` volume and stored limits kept. An install whose `normal.json` has no `bellteam-browser` service (created at install by the default compose) does not gain it from a Body swap or a restart: the component is `Absent` and a plan is refused `UPDATE_COMPONENT_NOT_INSTALLED`. One active operation at a time. There is no manual `docker restart` anywhere in the procedure.

**Who may start `restart` (Trony ruling, BR-06).** Only the Update Center operation, by two starters on one path: (1) the Owner from the update screen; (2) a coordinator through the same `/api/updates` operation, only after an Owner Approval Box approval (same rule as a Body restart: it cuts every browser session). No extra token, no coordinator bypass. Automatic recovery L1-L3 needs no approval and is always shown in the status.

### Hold, drain and refusal (BR-04)

The restart is a hold-first operation and never waits for long work (Owner 2026-11-08, update-hold.md H1). The Body stays alive through it, so it does **not** use the Body-swap hold: execution has a second, scoped hold, [update-hold.md H7-H10](../execution/update-hold.md) (Kiro, 2026-12-19; stored in `execution-browser-hold.json`, independent of the Body-swap hold):

1. The parent (Update Center job runner) calls `holdBrowser(jobId, 180 s)` **before** the host step and `releaseBrowser(jobId)` when the job reaches `ready` or `failed` (the one setter and the one clearer; a different jobId is refused `BROWSER_HOLD_BUSY`).
2. While the hold exists, a delivery to a `gemini-web` seat, including a warm turn on a cached driver, is refused `BOT_UPDATE_HOLD` (503, `effect: not_started`): the durable row stays `queued` (no failed row, nothing filed) and drains on release. A `gemini-web` turn already running is stopped (`port.stop`), saved as an interrupted marker and ends accepted/unknown, never `BOT_DELIVERY_FAILED`.
3. Only `gemini-web` seats are held: they are the seats whose turn needs this Chromium. The `builtin` browser tools are tool calls inside another harness's turn: after the hold is saved the browser module refuses new `browser_*` calls and live-ws opens with `BROWSER_RUNTIME_UPDATING` (503, no side effect, the turn sees a tool error and continues) and closes its drivers. Aiterm seats are not held (the broad H1 hold would stop every Bot for a browser restart).
4. Host step recreates the service; the monitor probes until `Ready` (or the job fails). The parent releases the hold and drivers reconnect (`sweepTabs` on the new driver).

Self-exit of the hold: release on every job end, lease expiry at 180 s (the job budget is 150 s: swapping 120 s + ready probe 30 s, so a healthy job always releases first), release at Body start for a crashed parent. A job that overruns 180 s releases the hold; a gemini-web turn started after that meets the recovering runtime and fails visibly at the browser (Kiro's row bh-lease: the accepted cost). During a Body swap that also moves the sidecar (t2s) nothing new is needed: the Body-swap hold covers it.

### Data flow

```mermaid
flowchart TD
  L[launcher: slots, watchdog, boot record] -->|GET /v1/status| Mon[runtime-monitor]
  Eng[drivers: ensure, CDP errors TIMEOUT and CLOSED] -->|wedge hint| Mon
  UCjobs[Update Center ledger: restart job state] --> Mon
  Mon --> Proj[projection: state, converged, slots, lastWedge, lastRecovery]
  Proj --> API[GET /api/browser/runtime and MCP browser_runtime_status]
  Proj --> SSE[notify stream: topic browser, after knownTopics lists it]
  Proj --> Inv[Update Center row browser-runtime in the native apps]
  Proj --> Err[error text of MODEL_CATALOG_UNAVAILABLE and BROWSER_SIDECAR_*: runtime state appended]
```

Single owner of each fact: the launcher owns slot facts and the boot record; the monitor owns the Body's view (state, `lastRecovery`); the Update Center ledger owns job facts; the host owns the pin and `converged`. Nobody re-derives another's fact.

### Self-recovery ladder (each rung bounded, each recorded)

| Rung | Detects | Acts | Limit and record |
| --- | --- | --- | --- |
| L0 tab | tab closed, page busy, orphan after Body restart | `closeTab`, `sweepTabs` at driver creation | existing |
| L1 slot (launcher, new) | a slot's Chromium does not answer the probe within 5 s, 3 probes 15 s apart. The probe is `Target.getTargets` over the slot's browser WebSocket (`entry.wsEndpoint`, from 127.0.0.2 as in `entrypoint.sh`), a command that needs the browser UI thread. The HTTP `/json/version` read the launcher uses at start is **not** the probe: its DevTools HTTP thread can answer while the UI thread is wedged. The launcher gets a minimal zero-dependency WebSocket client (text frames only, about 60 lines) inside `distribution/browser-sidecar/` and the Dockerfile copies it. The probe connection is not counted as a relay client | release the slot (SIGTERM, SIGKILL after 5 s); the next ensure starts it fresh; profile dir and Google login kept | record `lastWedge{slot,at,reason}`; a restarted slot is probed like any new slot; no retry loop |
| L2 Body (gemini-tab) | `BROWSER_CDP_TIMEOUT` or `BROWSER_CDP_CLOSED` on init, probe or createTab | release the slot, retry once on a fresh Chromium (merged in #4551) | second failure rejects; monitor notes the hint |
| L3 launcher self-exit | the launcher itself cannot serve: its ensure path fails 3 times in a row **on different slots for launcher-side reasons** (caller errors such as `INVALID_PROFILE_SLOT` and a corrupt single profile do not count), or 3 slots are `stuck` at once | write `boot.previous.reason = self_exit:<code>` and exit non-zero; the compose policy `unless-stopped` recreates the process | **bounded**: not before 60 s uptime, and not again within 10 min of a previous self-exit (`l3Suppressed` true, status stays `Degraded`, the restart operation is the way out). One stuck slot never restarts the container |
| L4 operator | anything above failed or the Owner wants a clean runtime | Update Center `restart` (P3), after the hold; Owner, or coordinator with an Approval Box approval | job record |

A slot whose SIGKILL has no effect 30 s after the release (kernel D-state) becomes `stuck`: it is recorded, its `ensure` answers `BROWSER_SLOT_STUCK` (503), its profile dir stays locked so no second Chromium shares it, and **every other slot keeps running**. Why self-exit for L3: a Docker healthcheck marks a container unhealthy but never restarts it, so an unresponsive launcher would stay wedged forever; exit is the self-exit the restart policy turns into a restart. Named protection for L1 and L3: a wedged slot holds memory and a profile dir that no other slot may use (two Chromium on one profile dir corrupt it).

### State machines

Runtime state, Body's view (the monitor owns it; one value at a time). `Absent` occurs when `BELLTEAM_BROWSER_SIDECAR` is unset: a non-compose development run, tests, or the `external` engine, or an install without the component.

```mermaid
stateDiagram-v2
  [*] --> Absent: no sidecar endpoint
  [*] --> Unknown: Body start
  Unknown --> Ready: first probe ok
  Unknown --> Unreachable: 3 probes fail
  Ready --> Degraded: slot wedged or stuck
  Degraded --> Ready: all slots ready
  Degraded --> Unreachable: 3 probes fail
  Ready --> Unreachable: 3 probes fail
  Unreachable --> Recovering: boot id changed
  Unreachable --> Ready: probe ok
  Recovering --> Ready: probe ok
  Recovering --> Unreachable: 3 probes fail
  Ready --> Updating: restart job admitted
  Degraded --> Updating: restart job admitted
  Unreachable --> Updating: restart job admitted
  Updating --> Ready: job ready and digest equals the pin
  Updating --> Degraded: job failed and slots not all ready
  Updating --> Unreachable: job failed and probes fail
```


Slot state (the launcher owns it; reported in P1):

```mermaid
stateDiagram-v2
  [*] --> Absent
  Absent --> Starting: ensure
  Starting --> Ready: debugging port answers
  Starting --> Absent: start fails or Chromium exits
  Ready --> Wedged: 3 missed probes
  Wedged --> Releasing: watchdog release
  Ready --> Releasing: release, idle 10 min with 0 clients, eviction at max profiles
  Releasing --> Absent: Chromium exited, SIGKILL after 5 s
  Releasing --> Stuck: still alive 30 s after SIGKILL
  Stuck --> Stuck: ensure refused, other slots unaffected
  Stuck --> Absent: process exits, launcher restarted
  Ready --> Absent: Chromium exits by itself
```


The owner slot is never idle-reclaimed; it is probed like any slot and may be wedge-released (`Slot.Ready` → `Slot.Releasing` by L1).

### Status surface (what "BellTeam sees")

Version (`build.version`, digest, Chromium) and `converged` against the Body's pin; health (Runtime state plus probe time); per slot: state, pid age, clients, `lastCdpOkAt`; last wedge (slot, time, reason); last recovery (rung, time); the running restart job. Standard face of the update screen: one line "normal / needs attention"; all technical values only in the closed "details" section. The text of `MODEL_CATALOG_UNAVAILABLE` and `BROWSER_SIDECAR_*` errors gets the Runtime state appended, so a seat's error tells "runtime wedged and recovering" apart from "Google login needed".

### Restart and update rule

Only Update Center operations restart the runtime (`restart` on `browser-runtime`), and only a Body swap moves its image (t2s). Automatic recovery (L1-L3) is the component's own declared behaviour and is always shown in the status. No document, runbook or tool tells anyone to run `docker restart bellteam-bellteam-browser-1`.

### Implementation train (separate from the wedge-fix train #4551; nothing here holds it)

1. Launcher: `/v1/status`, WebSocket probe + slot watchdog, stuck-slot isolation, bounded self-exit, `.boot.json`, build version from the source commit (Ink, done).
2. Body: runtime-monitor, `GET /api/browser/runtime`, `browser_runtime_status`, refusal during the hold, error text (Ink).
3. Contract and host: `bellteam.updates.v1` component/kind/`restart` + locales; host operation `restart_companion`; job-ledger kind `companion`; sidecar service in the default compose created at install (Molly, m3).
4. Execution: the scoped browser hold H7-H10 (Kiro). Conversation: `knownTopics` gets `browser` (N102).
5. The row in the native apps (Rapi, Anis, Neon).
6. Audit by Eternity after Gemini Web is live again.

### Settled (m3 confirmed 2026-12-19)

Starters of `restart` (Trony ruling above); hold-first drain with Kiro's scoped browser hold (H7-H10), lease 180 s = job budget (swapping 120 s + ready probe 30 s = 150 s; at the deadline the job fails and the parent releases the hold); version truth stays with t2s's pin (phase 1), restart targets the running Body's pin; the Update Center row is a projection; `companion` in the job ledger; `restart_companion`; compose default at install, `Absent` + `UPDATE_COMPONENT_NOT_INSTALLED` for installs without the service. Phase 2 (a catalog row owning the digest, `build.protocol` only if it needs one) is described last in Molly's file and is not part of this train.
