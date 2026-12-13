# 通信失敗の診断で残す経路の型

[担当の正本](README.md)。Apple全体の図ではなく、修理の範囲だけを示す。

対応版：base `19e739e5` に対する修理。1.0.5 (100)以前は、予定の一括取得、会話の画像、ハーネス認証の個別状態のGETが失敗すると、どれも `/api/other`・`operation=unknown`・module `app` として送られ、記録から見分けられない。

## 流れ

```mermaid
flowchart TD
  Req["BellAPI の要求<br/>実際のpath"] --> Route["BellRequestTrace.route(for:)<br/>値を落として経路の型にする"]
  Route -->|"/api/schedules"| Sch["/api/schedules<br/>operation schedule_read・module schedules"]
  Route -->|"/api/message-images/所有者/ファイル"| Img["/api/message-images/:id/:id<br/>module image"]
  Route -->|"/api/harness-auth/種類"| Auth["/api/harness-auth/:id<br/>module session"]
  Route -->|"上の表と既存の型にないもの"| Other["/api/other<br/>module app"]
  Sch --> Report["BellDiagnostics.report<br/>IOS_HTTP_5XXなどを /api/diagnostics へ"]
  Img --> Report
  Auth --> Report
  Other --> Report
```

## 責任と受渡し

| 段階 | 所有者と場所 | 契約 |
| --- | --- | --- |
| 経路の型 | `BellRequestTrace.route(for:)`（`Core/BellDiagnostics.swift`） | 所有者・ファイル名・認証の種類などの値は残さない。既存の型（bots・rooms・settingsなど）は変えない |
| 操作名 | `BellDiagnostics.requestContextLog` | 経路の型から決める。`/api/schedules` は既存の `/schedules` 末尾の規則で `schedule_read` になる |
| module | `BellDiagnostics.module(for:)` | 経路の型から決める。`/api/harness-auth/:id` は `/api/harness-auth` と同じ session |
| サーバーの失敗符号 | `BellRequestTrace.serverErrorCode(from:)` を `BellAPI.traced` が失敗応答の本文から付け、`BellDiagnostics.errorLog` が書く | 応答本文の `error` が値全体で `[A-Z0-9_]{1,100}` の時だけ `http_error_code=` に残す。人向けの `message`・自由文・`BOT_NOT_FOUND: <id>` のような値付きの文は残さない。画面の文と失敗の扱いは変えない。集約の単位（`src/diagnostic-report-context.mjs`）には入れない |

サーバー側の分類（`src/diagnostic-request-context.mjs`、担当モリー）も同じ3本を `/api/other` にしている。名前の揃え方はモリーと合わせる。

## 確認済みと未確認

確認済み（直接試験）：3本のGETの失敗が、値を含まない経路の型・module・操作名で送られる。`/api/harness-auth/<種類>/input` など、表にない経路は従来どおり `/api/other`。

未確認：過去の記録（f6c057c6・88564ff5）の原因や経路は、この修理で後から決めない。iPhone・iPad・Macの実画面。

## 診断送信のBearer（監査 H-08）

`BellAPI.sessionToken`の`didSet`が`BellDiagnostics.updateSessionToken`へ同じ値を渡す。診断は`send`が`serverURL`と`sessionToken`を同じ錠の中で一緒に読み、`BellDiagnostics.request(baseURL:token:)`が`<設定した接続先>/api/diagnostics`へのPOSTを作る。トークンがあれば`Authorization: Bearer`を付ける。

```mermaid
flowchart TD
  Tok["BellAPI.sessionToken 変更<br/>（ログイン・サインアウト・接続先変更・401）"] -->|didSet| Upd["BellDiagnostics.updateSessionToken"]
  Srv["AppStore.setServerAddress / changeServer<br/>BellDiagnostics.configure(serverURL:)"] -->|"接続先が前と違う（nilを含む）"| Drop["sessionTokenを捨てる"]
  Srv -->|"初回 nil→url"| Keep["復元済みのトークンを残す"]
  Upd --> Send["BellDiagnostics.send<br/>serverURLとtokenを同じ錠で読む"]
  Drop --> Send
  Keep --> Send
  Send --> Req["request(baseURL:token:)<br/>POST 設定した接続先/api/diagnostics"]
  Req --> Net["URLSession.shared + SecretRedirectDelegate"]
  Net -->|"リダイレクト"| Refuse["拒否（completionHandler(nil)）。別オリジンへ再送しない"]
  Net -->|"202"| Done["完了"]
```

- トークンが出る先は、設定した接続先のオリジンだけ。接続先の変更・サインアウトでは`BellAPI`が先にトークンを消し（`AppStore`の接続先変更は`api.sessionToken = nil`の後に`configure`）、`configure`も前と違う接続先でトークンを捨てる。リダイレクトは`SecretRedirectDelegate`が拒否するので、302の先へ`Authorization`が付くことはない。
- 試験：`BellDiagnosticsTests.testDiagnosticsBearerStaysOnTheConfiguredOrigin`。

## 会話一覧の配置記録（LayoutWatch）

前面で終了を求められても配置が戻らない時（0x8BADF00D）、コードは最後まで走らないので、配置の後に出す行では残らない。数値だけを、配置の進行中に共有メモリのファイルへ書き、次の起動が読む。会話の中身・名前・識別子は書かない。

```mermaid
flowchart TD
  Layout["ConversationCollectionView.layoutSubviews&lt;br/&gt;enter（行数・内容高さ・位置・境界・下余白）→ super → exit"] --> Rec["LayoutWatch 記録&lt;br/&gt;Caches/layout-watch.bin（mmap共有）"]
  Cell["ConversationCell.apply / preferredLayoutAttributesFitting&lt;br/&gt;配置中の属性適用数・測定数を+1"] --> Rec
  Pin["ConversationList.Coordinator.schedulePinIfNeeded → ConversationCollectionView.pinToBottom&lt;br/&gt;layoutSubviews の外（次の主キュー）で1回へ束ねて移動。同一の(内容高さ・下余白・移動先)への再移動は行わず、動いた時だけ pinMoved(distance)"] --> Rec
  Timer["1秒おきのタイマー&lt;br/&gt;配置が1秒以上続く間だけ heartbeat を書く。背景の間は主キューへ1行投げ、返った時刻（mainAliveTick）も書く"] --> Rec
  Phase["BellDiagnostics.updateAppState（scenePhase）&lt;br/&gt;LayoutWatch.phase(background:)"] --> Rec
  Rec -->|"終了（強制終了を含む）後の次の起動"| Open["LayoutWatch.init が前回の記録を previous に退避し新しい記録で始める"]
  Open --> Rep["LayoutWatch.report&lt;br/&gt;未完 / 連続 / 多すぎる / 遅い配置の時だけ数値の行を作る"]
  Rep --> Conf["BellDiagnostics.configure が1起動1回 send(IOS_HANG, app)"]
  Conf --> Srv["POST /api/diagnostics（既存のcode。サーバーの変更なし）"]
  MK["MetricKit MXDiagnosticPayload（既存）&lt;br/&gt;次の起動後〜約24時間・スレッドごとに1フレーム1行へ平らにして24KBで切る（BellDiagnostics.stackLog）"] --> Srv
```

| 項目 | 契約 |
| --- | --- |
| 受け取る時機 | 配置の記録は終了の次の起動の`configure`で即送る。MetricKitの診断は同じ終了に対して後から（最大約24時間後）届き、スタックの木だけを持つ。両者は同じ `IOS_HANG` に並ぶ。MetricKitの `app_build` と配置記録の `app_build` で突き合わせる |
| 事件ごとの項目 | 記録の行はその1回の終了の値（`shape`・`unfinished_*`・`last_pass_*`・`burst_*`・`max_*`）。MXSignpostMetricなどの集計（回数・分布）は使わず、事件ごとの値と混ぜない |
| `shape` | `unfinished_layout`：配置が戻らないまま終わり、1秒以上走り続けた目印がある。`unfinished_min_ms`が下限、`unfinished_applied`／`unfinished_measured`がその1回の中の進み具合。`sequential_layouts`：250ms未満の間隔で続いた終了済みの配置が20回以上・合計1秒以上（`burst_passes`・`burst_ms`、1回ずつは`max_pass_ms`）。`oversized_pass`：1回の配置で属性を当てたセルが300以上（`max_applied_in_pass`を行数`last_pass_rows`と比べる）。`slow_pass`：1回が1秒以上 |
| 連なりの引き金（`burst_*`、連なり内の回数） | `burst_content_changed`／`burst_bounds_changed`／`burst_offset_changed`：前の周より内容高さ／境界の大きさ／位置が違う状態で始まった周の数。`burst_pin_moves`：末尾へ寄せる処理が位置を動かした回数（`last_pin_distance_cpt`はその時の末尾までの距離、1/100pt）。位置の変化のうちピン以外（`burst_offset_changed` − `burst_pin_moves`）はレイアウト自身の補正か利用者の操作。`burst_width_changed`：そのうち幅が違った周の数（幅の変化はセル全部の測り直しを起こし、高さだけの変化（`burst_bounds_changed` − `burst_width_changed`）は起こさない）。`burst_wall_ms`：連なりの最初の配置の開始から最後の配置の終了までの実時間（`burst_ms`との比が主スレッドの塞がり具合）。`burst_measured_passes`：セルを測り直した周の数（内容高さが変わらず測り直しだけが続く＝自己再配置）。いずれも事件の記録に載るだけで、判定や制限には使わない |
| 背景での主キュー停止 | `background_main_stall`：背景へ入った後に主キューが1秒以上応答しないまま終わった時（0x8BADF00D「終了を5秒待った」）。`background_ms`＝背景に入ってから最後の起床まで、`background_main_silent_ms`＝主キューの無応答の長さ、`layout_in_progress`＝その時配置の最中だったか。無応答が短ければ、待ちは主スレッドの外にある。前面へ戻ると記録を外す |
| 報告しない時 | 未完でも1秒の目印が付く前の終了、通常の配置だけの起動。読んだ後の起動は新しい記録から始まる |
| 通常経路の重さ | 配置1回に時計1回・数値の書込み十数個、セルごとに加算1回、1秒おきの起床1回。診断の通信・ファイル読込みは配置の中で行わない |
| 限界 | 配置が入れ子で再入すると内側のexitで外側の進行中が閉じる（計測では再入は無かった）。端末が電源断・OS更新で記録が消えた時は送れない |

試験：[LayoutWatchTests.swift](../../../../ios/BellBot/BellBotTests/LayoutWatchTests.swift)（合成入力）、[ConversationScrollUITests.testKilledStalledLayoutIsReportedNumericOnlyAtTheNextLaunch](../../../../ios/BellBot/BellBotUITests/ConversationScrollUITests.swift)（Debug専用の起動引数 `-bellbot-preview-layout-hang` で配置を止め、アプリを終了させ、再起動で送信を確認）。

### MetricKit のコールスタックの記録形（IOS_CRASH / IOS_HANG）

`BellDiagnostics.stackLog`が`MXCallStackTree.jsonRepresentation()`を、1スレッド1見出し＋1フレーム1行の`call_stacks=`へ平らにする。見出しは`thread <番号> attributed`（原因のスレッド）か`thread <番号>`。フレーム行は`<深さ> <binaryUUID>+<offsetIntoBinaryTextSegment> x<sampleCount>`。原因のスレッドを先に出し、全体を24KBで切る（切れた時は末尾に`[truncated]`）。JSONが読めない時は`call_stacks=unreadable`と生JSONの先頭を残す（黙って空にしない）。

- 理由（build 271・0x8BADF00D・scene-update の記録）: 整形済みJSONでは24KBがロックで止まった1スレッドの41フレームで尽き、ロックを握っている側の別スレッドと根元側が記録に残らなかった。平らにすると同じ24KBに全スレッドが入る。
- 契約: 記録の他の行（termination_reason・meta）と`send`の経路は変えない。サーバー（`/api/diagnostics`）はログを不透明な文字列として保存するので変更なし。以前の保存分（`call_stack_tree=`のJSON）は読み替えない。
- 試験: `BellDiagnosticsTests.testStackLogKeepsEveryThreadWithinTheLimit`。
