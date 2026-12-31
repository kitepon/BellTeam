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
| 操作名（メンバー保存） | `BellDiagnostics.requestContextLog` | 3区切りの `PATCH /api/bots/<id>`（生成ID `bot-xxxxxxxx` はそのまま、他は `:id`）は `operation=member_save`・`expected_result=save_acknowledged`。設定保存・ピン留め・モデル保存を含む。端末の `diagnostic_log` だけの名前で、サーバー側の集約（`src/diagnostic-report-context.mjs`）は変えない |
| module | `BellDiagnostics.module(for:)` | 経路の型から決める。`/api/harness-auth/:id` は `/api/harness-auth` と同じ session |
| サーバーの失敗符号 | `BellRequestTrace.serverErrorCode(from:)` を `BellAPI.traced` が失敗応答の本文から付け、`BellDiagnostics.errorLog` が書く | 応答本文の `error` が値全体で `[A-Z0-9_]{1,100}` の時だけ `http_error_code=` に残す。人向けの `message`・自由文・`BOT_NOT_FOUND: <id>` のような値付きの文は残さない。画面の文と失敗の扱いは変えない。集約の単位（`src/diagnostic-report-context.mjs`）には入れない |

サーバー側の分類（`src/diagnostic-request-context.mjs`、担当モリー）も同じ3本を `/api/other` にしている。名前の揃え方はモリーと合わせる。

通知登録の失敗（`BellDiagnostics.reportPush`、`IOS_PUSH_FAILED`）も、要求の失敗なら`report`と同じ要求記録（`BellRequestTrace.log`：経路の型、方式、試行、プロトコル、接続の再利用、サーバー診断）を付ける。トークンとURLは入れない。

## 確認済みと未確認

確認済み（直接試験）：3本のGETの失敗が、値を含まない経路の型・module・操作名で送られる。`/api/harness-auth/<種類>/input` など、表にない経路は従来どおり `/api/other`。

未確認：過去の記録（f6c057c6・88564ff5）の原因や経路は、この修理で後から決めない。iPhone・iPad・Macの実画面。

## 開発の実行は本番へ送らない（05541b84）

`BellDiagnostics.configure`の送信先とMetricKit購読：

| 実行 | 送信先 | MetricKit購読 |
| --- | --- | --- |
| Releaseの実機・Mac | 設定した接続先 | する |
| DEBUG、またはsimulator | なし | しない |
| 同上＋`-bellbot-preview-reporting`（UI試験のfixture。unit試験の本体では無効） | 設定した接続先 | しない |
| 同上＋`onReport`を注入した試験 | 注入先 | しない |

### 別の実行から届くMetricKit診断（05541b84）

`metrickitd`はMac上で同じbundle IDの診断を、別の実行（Xcode Previewsやsimulator）の分もRelease版へ渡す。開発の実行がクラッシュしても本番の障害にしないよう、受け取り側で落とす。

```mermaid
flowchart TD
  MK["MetricKit didReceive<br/>hang / crash の各診断"] --> Dev{"isDevelopmentStack<br/>libPlaygrounds / PreviewsFoundationOS / dyld_sim<br/>XCTestCore / libXCTestBundleInject / .debug.dylib を含む"}
  Dev -->|はい| Drop["送らない"]
  Dev -->|いいえ| Send["send(IOS_HANG / IOS_CRASH)"]
```

- 所有者: `BellDiagnostics`（入力は`callStackTree.jsonRepresentation()`、状態は持たない）。このJSONのフレームはファイル名（`binaryName`）だけでパスを持たないので、名前で見分ける。印のないスタックと読めないJSONは今までどおり送る。
- 試験: `BellDiagnosticsTests.testPreviewsAndSimulatorStacksAreDroppedAndAppStacksKept`。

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

### LayoutWatch function

記録（下の収集と読み出し）と、次の起動の1回の送信だけを持つ。画面の動きは変えない。

```mermaid
flowchart LR
  Collect["会話一覧・ホスト・経路・フェーズの数値を受ける"] --> Keep["共有メモリのファイルに保つ"]
  Probe["主キューを1秒おきに探る"] --> Keep
  Keep --> Report["次の起動で行を作り1回送る"]
```

### LayoutWatch data flow

```mermaid
flowchart TD
  Layout["ConversationCollectionView.layoutSubviews&lt;br/&gt;enter（行数・内容高さ・位置・境界・下余白＝反転した一覧の contentInset.top。位置は最新の端から過去へ増える）→ super → exit"] --> Rec["LayoutWatch 記録&lt;br/&gt;Caches/layout-watch.bin（mmap共有）"]
  Host["ConversationListView.layoutSubviews / safeAreaInsetsDidChange<br/>ホストの配置回数・大きさの変化、安全域、窓の大きさ、遷移中か（VC は didMoveToWindow で1回だけ解決し、読み出しは autoreleasepool で包む。didMoveToWindow と safeAreaInsetsDidChange でも見て、animate が受け付けた遷移を数え、完了（取り消しを含む）・窓から外れた時・チケットの解放で1回だけ減らす）"] --> Rec
  Offset["ConversationCollectionView.contentOffset didSet と scrollViewDidScroll<br/>記録済みの値（1/100pt）と違う時だけ回数を+1"] --> Rec
  Cell["ConversationCell.apply / preferredLayoutAttributesFitting&lt;br/&gt;配置中の属性適用数・測定数を+1"] --> Rec
  Timer["1秒おきのタイマー（全フェーズ）&lt;br/&gt;主キューへ1行投げ、返った時刻（mainAliveTick）と自分の起床時刻（watcherTick）を書く。配置が1秒以上続く間は heartbeat も書く"] --> Rec
  Phase["UIApplication の willResignActive / didEnterBackground / didBecomeActive 通知（LayoutWatch が自分で購読）&lt;br/&gt;phase = active / inactive / background。SwiftUI の scenePhase は使わない（同じ主スレッドが塞がると届かない）"] --> Rec
  Route["AppStore.selectedTab / chatPath の didSet&lt;br/&gt;LayoutWatch.route(tab, depth, top)"] --> Rec
  Inset["ConversationCollectionView.adjustedContentInsetDidChange&lt;br/&gt;LayoutWatch.topInset（画面上の上余白。反転した一覧では adjustedContentInset.bottom）"] --> Rec
  Rec -->|"終了（強制終了を含む）後の次の起動"| Open["LayoutWatch.init が前回の記録を previous に退避し新しい記録で始める"]
  Open --> Rep["LayoutWatch.report&lt;br/&gt;主キュー停止 / 未完 / 連続 / 多すぎる / 遅い配置の時だけ数値の行を作る"]
  Rep --> Pend["Caches/layout-watch.bin.pending に1枠だけ保存（次の起動が空の記録で始まっても残る）"]
  Pend --> Conf["BellDiagnostics.configure が、接続先（または onReport）がある起動で send(IOS_HANG, app) を1回呼び、保存を消す"]
  Conf --> Srv["POST /api/diagnostics（既存のcode。サーバーの変更なし）"]
  MK["MetricKit MXDiagnosticPayload（既存）&lt;br/&gt;次の起動後〜約24時間・スレッドごとに1フレーム1行へ平らにして24KBで切る（BellDiagnostics.stackLog）"] --> Srv
```

| 項目 | 契約 |
| --- | --- |
| 受け取る時機 | 配置の記録は終了の次の起動の`configure`で即送る。MetricKitの診断は同じ終了に対して後から（最大約24時間後）届き、スタックの木だけを持つ。両者は同じ `IOS_HANG` に並ぶ。MetricKitの `app_build` と配置記録の `app_build` で突き合わせる |
| 事件ごとの項目 | 記録の行はその1回の終了の値（`shape`・`unfinished_*`・`last_pass_*`・`burst_*`・`max_*`）。MXSignpostMetricなどの集計（回数・分布）は使わず、事件ごとの値と混ぜない |
| `shape` | `unfinished_layout`：配置が戻らないまま終わり、1秒以上走り続けた目印がある。`unfinished_min_ms`が下限、`unfinished_applied`／`unfinished_measured`がその1回の中の進み具合。`sequential_layouts`：250ms未満の間隔で続いた終了済みの配置が20回以上・合計1秒以上（`burst_passes`・`burst_ms`、1回ずつは`max_pass_ms`）。`oversized_pass`：1回の配置で属性を当てたセルが300以上（`max_applied_in_pass`を行数`last_pass_rows`と比べる）。`slow_pass`：1回が1秒以上 |
| 連なりの引き金（`burst_*`、連なり内の回数） | `burst_content_changed`／`burst_bounds_changed`／`burst_offset_changed`：前の周より内容高さ／境界の大きさ／位置が違う状態で始まった周の数。`burst_width_changed`：そのうち幅が違った周の数（幅の変化はセル全部の測り直しを起こし、高さだけの変化（`burst_bounds_changed` − `burst_width_changed`）は起こさない）。`burst_wall_ms`：連なりの最初の配置の開始から最後の配置の終了までの実時間（`burst_ms`との比が主スレッドの塞がり具合）。`burst_measured_passes`：セルを測り直した周の数（内容高さが変わらず測り直しだけが続く＝自己再配置）。いずれも事件の記録に載るだけで、判定や制限には使わない |
| 主キュー停止 | `main_stall`：フェーズを問わず、主キューが2秒以上（1秒おきの探りが2回以上）応答しないまま終わった時（0x8BADF00D）。`phase`＝終わった時のフェーズ（active / inactive / background）、`phase_ms`＝そのフェーズに入ってから最後の起床まで、`main_silent_ms`＝主キューの無応答の長さ、`layout_in_progress`＝その時会話一覧の配置の最中だったか。無応答が短ければ、待ちは主スレッドの外にある。探りは常に動くので、前面での停止も同じ形で残る。配置の外（例：ナビゲーションバーの配置）で止まった時も残る。会話一覧の配置の形（未完など）にも当たる時は、より詳しいそちらを出す |
| 経路と余白（全 shape 共通） | `route_tab`・`route_depth`・`route_top`：その時のタブ番号、会話の積み段数、一番上の会話の種類（0=なし／1=メンバー／2=ルーム）。`route_age_ms`＝最後の変更から記録の最後まで。`top_inset_cpt`・`inset_changes`・`inset_change_age_ms`：会話一覧の上余白（ナビゲーションバーと上の safeAreaInset を含む、1/100pt）の最後の値、変わった回数、最後の変更から記録の最後まで。いずれも数値だけで、事件の記録に載るだけ。判定や制限には使わない |
| 全 shape に載せる項目 | `unfinished_layout`・`sequential_layouts`・`oversized_pass`・`slow_pass`・`main_stall` のどれにも、下の停止・連なり・大きさと位置の項目を載せる（`max_pass_ms` と `max_applied_in_pass` は起動全体の最大値なので、配置の形が優先されても停止の数値を隠さない）。`burst_wall_ms` は終了した配置が連なりの開始より後にある時だけ、無ければ0。`last_pass_age_ms` は終了した配置が無ければ -1 |
| 固まりの中の周回を測る | `host_passes_since_main_alive`・`offset_sets_since_main_alive` も同じ方法。`passes_since_main_alive`＝主キューが最後に探りに応えた後に走った会話一覧の配置回数（探りが返る時に、その時点の `passes` を控える）。起動からの合計 `passes_in_launch` では周回と通常利用を区別できないため、これで区別する。0に近ければ固まりは配置の外、大きければ配置の周回。`last_pass_age_ms`＝最後の配置の終了から記録の最後まで（小さい＝終わる直前まで配置が回っていた） |
| `main_stall` に載せる項目 | 上の2つに加えて、連なり（`burst_passes`・`burst_ms`・`burst_wall_ms`・`burst_content_changed`・`burst_bounds_changed`・`burst_width_changed`・`burst_offset_changed`・`burst_measured_passes`）と、直前の配置の値（`last_pass_*`）。`sequential_layouts` の条件（配置内の合計1秒以上）は変えない：実時間にすると、ふつうのスクロールがすべて該当する |
| 大きさと位置（全 shape 共通、1/100pt と回数） | `list_h_cpt`・`prev_list_h_cpt`・`content_h_cpt`・`prev_content_h_cpt`・`offset_y_cpt`・`prev_offset_y_cpt`：直近の異なる2値（値が変わった時だけ `prev_*` を進めるので、A,A,B の繰り返しでも往復が見える）。`list_w_cpt`・`prev_list_w_cpt` も同じ。`adjusted_top_changes`・`safe_changes` は変わった回数。`offset_sets`：位置が変わった回数。`host_passes`・`host_size_changes`：ホストの配置回数と大きさが変わった回数。`adjusted_top_cpt`（反転した一覧では画面の下余白）・`safe_top_cpt`・`safe_bottom_cpt`・`window_w_pt`・`window_h_pt`（Duo の内外画面の区別）・`in_transition`（画面遷移中なら1。animate が受け付けた遷移の数が1以上の間。完了・取り消し・didMoveToWindow(nil) で抜ける） |
| 固まった主スレッドでの安全 | 書くのは数値だけで、共有メモリの固定位置への代入。確保・錠・入出力はしない。有限でない座標は0にする（整数化の trap を避ける）。記録の形が変わるので `magic` を進め、前の版のファイルは読まない（4096バイトに収まる） |
| 保存と送信 | 読んだ記録の行は `layout-watch.bin.pending` に1枠だけ置く（新しい事件が次の起動までに起きれば置き換わる）。`configure` が接続先または `onReport` を持つ起動で `send` を呼んだ後に消す。接続先が無い早い再起動では消さず、次の起動へ残る。送信の成否は確かめない（従来どおり1回きり） |
| 報告しない時 | 未完でも1秒の目印が付く前の終了、通常の配置だけの起動。読んだ後の起動は新しい記録から始まる |
| 通常経路の重さ | 配置1回に時計1回・数値の書込み十数個、セルごとに加算1回、1秒おきの起床1回。診断の通信・ファイル読込みは配置の中で行わない |
| 限界 | 配置が入れ子で再入すると内側のexitで外側の進行中が閉じる（計測では再入は無かった）。端末が電源断・OS更新で記録が消えた時は送れない |

### LayoutWatch state

| 状態（`phase`／探り） | イベント | 次の状態・書き込み |
| --- | --- | --- |
| 起動直後（active、`mainAliveTick`=`watcherTick`=起動時刻） | タイマー1秒 | `watcherTick`=今、主キューへ探りを1つ投げる。主キューが空いていれば`mainAliveTick`=その時刻 |
| active | willResignActive | inactive、`phaseTick`=今 |
| inactive | didEnterBackground | background、`phaseTick`=今 |
| inactive / background | didBecomeActive | active、`phaseTick`=今 |
| 任意 | 主キューが塞がる（配置・ナビゲーションバー・その他） | 探りが返らず`mainAliveTick`が止まる。`watcherTick`だけ進む（別スレッド） |
| 任意 | OSが強制終了（0x8BADF00D） | 何も走らない。ファイルに最後の値が残る |
| 次の起動 | `LayoutWatch.init` | 前回の記録を`previous`へ退避。`report(previous)`が行を作れば`.pending`へ置き、新しい記録で始める |
| 次の起動 | `configure`（接続先または`onReport`あり） | `.pending`を読み`send(IOS_HANG)`を呼んで消す |
| 次の起動 | `configure`（接続先なし） | 何もしない。`.pending`は残る |

```mermaid
stateDiagram-v2
  [*] --> Recording: init（前回を読み、新しい記録）
  Recording --> Recording: 配置・位置・余白・経路（数値を代入）
  Recording --> Silent: 主キューが応えない
  Silent --> Recording: 探りが返る（mainAliveTick と passes の控えを更新）
  Silent --> Silent: 配置が走る（passes だけ増える）
  Recording --> Ended: プロセス終了
  Silent --> Ended: 強制終了（0x8BADF00D）
  Ended --> Recording: 次の起動（2秒以上の無応答・配置の形なら .pending へ）
```

`main_stall`の条件は「`watcherTick` − `mainAliveTick` ≥ 2秒」。プロセスが中断された時は両方が同時に止まるので差は1秒余りで、条件に当たらない。

試験：[LayoutWatchTests.swift](../../../../ios/BellBot/BellBotTests/LayoutWatchTests.swift)（合成入力）、[ConversationScrollUITests.testKilledStalledLayoutIsReportedNumericOnlyAtTheNextLaunch](../../../../ios/BellBot/BellBotUITests/ConversationScrollUITests.swift)（Debug専用の起動引数 `-bellbot-preview-layout-hang` で配置を止め、アプリを終了させ、再起動で送信を確認）。

### MetricKit のコールスタックの記録形（IOS_CRASH / IOS_HANG）

`BellDiagnostics.stackLog`が`MXCallStackTree.jsonRepresentation()`を、1スレッド1見出し＋1フレーム1行の`call_stacks=`へ平らにする。見出しは`thread <番号> attributed`（原因のスレッド）か`thread <番号>`。フレーム行は`<深さ> <binaryUUID>+<offsetIntoBinaryTextSegment> x<sampleCount>`。原因のスレッドを先に出し、全体を24KBで切る（切れた時は末尾に`[truncated]`）。JSONが読めない時は`call_stacks=unreadable`と生JSONの先頭を残す（黙って空にしない）。

- 理由（build 271・0x8BADF00D・scene-update の記録）: 整形済みJSONでは24KBがロックで止まった1スレッドの41フレームで尽き、ロックを握っている側の別スレッドと根元側が記録に残らなかった。平らにすると同じ24KBに全スレッドが入る。
- 契約: 記録の他の行（termination_reason・meta）と`send`の経路は変えない。サーバー（`/api/diagnostics`）はログを不透明な文字列として保存するので変更なし。以前の保存分（`call_stack_tree=`のJSON）は読み替えない。
- 試験: `BellDiagnosticsTests.testStackLogKeepsEveryThreadWithinTheLimit`。

## Per-attempt network fields (bug-01bfcafc95a9)

The cause of the repeating timeout is not proven. These lines record what the next occurrence needs. Nothing else changes: no retry change, no `user_impact` change, no new request id, no extra report, no server change (`/api/diagnostics` stores `diagnostic_log` as an opaque string).

```mermaid
flowchart TD
  Load["BellAPI.load<br/>attempt 1 and the one GET retry"] --> Att["BellNetworkAttempt<br/>BellRequestTrace.networkAttempts"]
  Ev["BellAPI.events<br/>one attempt"] --> Att
  TM["URLSessionTaskMetrics.transactionMetrics.last<br/>(and its response)"] --> Att
  Err["thrown NSError.userInfo"] --> Att
  Mon["NWPathMonitor"] --> Diag["BellDiagnostics<br/>owner of the latest path snapshot"]
  Diag -->|"snapshot at attempt start and end"| Att
  Att --> Log["BellRequestTrace.log<br/>attempt_N_* lines"]
  Dev["OS version, hardware model"] --> Log
  Log --> Rep["BellDiagnostics.report -> POST /api/diagnostics"]
```

### Fields

`BellNetworkAttempt` is a type of its own. `BellRequestAttempt` decides in `isSuspendedTimeout` whether a suspended request is reported, and `events()` adds none, so a stream failure is reported as before.

These are `attempt_N_` lines only, not in the whole-request metrics. Every line is prefixed `attempt_N_` and is **always written**; a missing source gives `unknown`, never a guess. `T` = `metrics.transactionMetrics.last`. With no metrics (`task_metrics_available=false`) every `T` field is `unknown`. The waiting check matches the substring `network_protocol=`, so that name must stay.

| Line | Source API | Value when unknown / notes |
| --- | --- | --- |
| `network_protocol` | `T.networkProtocolName` (`h3`, `h2`, `http/1.1`) | `unknown` for nil or any other value |
| `underlying_error_domain`, `underlying_error_code` | `userInfo[NSUnderlyingErrorKey]` as `NSError`: `domain`, `code` | `unknown`; domain kept only if it matches `[A-Za-z0-9._]{1,100}`. No description, userInfo or URL |
| `cfstream_error_domain`, `cfstream_error_code` | `userInfo["_kCFStreamErrorDomainKey"]`, `userInfo["_kCFStreamErrorCodeKey"]` of the thrown error | `unknown`. These keys are undocumented by Apple and may be absent |
| `response_body_bytes_received` | `T.countOfResponseBodyBytesReceived` (bytes on the wire, before decompression) | `unknown` without `T` |
| `response_body_bytes_expected` | `T.response` header `Content-Length` (encoded length, same unit as received) | `unknown` without a response or unless digits only (e.g. chunked) |
| `cellular`, `expensive`, `constrained`, `multipath`, `proxy` | `T.isCellular`, `isExpensive`, `isConstrained`, `isMultipath`, `isProxyConnection` | `true`/`false`; `unknown` when `T.remoteAddress` is nil (no connection, so `false` would mislead) |
| `address_family` | `T.remoteAddress`, reduced at once: contains `:` = `ipv6`, else `ipv4` | `unknown` when nil. The address is never stored or logged. Behind a proxy it is the proxy's family |
| `metrics_dns_start_ms`, `metrics_dns_end_ms` | `T.domainLookupStartDate`, `domainLookupEndDate` | `unknown`: not performed (see `metrics_reused_connection`) or not completed (end only) |
| `metrics_tls_start_ms`, `metrics_tls_end_ms` | `T.secureConnectionStartDate`, `secureConnectionEndDate` | same as DNS |
| `cf_ray` | `T.response` header `cf-ray` | `unknown` without headers or unless it matches `[0-9a-f]{16}-[A-Z]{3}` |
| `path_interface_at_start`, `path_interface_at_end` | `NWPath.availableInterfaces.first?.type` when `status == .satisfied` (`wifi`, `cellular`, `wired`, `loopback`, `other`); `none` when not satisfied | `unknown` before the first path update. It is the system's preferred path, not proof of the interface this connection used (a VPN may show `other`) |
| `path_changed_ms_before_end` | continuous tick at attempt end minus the tick of the last observed change | `unknown` before the first update; `no_change_observed` if none since the observer started. A change made while the app was suspended is stamped when delivered |

Once per report, not per attempt (constant for the process):

| Line | Source API | Value when unknown |
| --- | --- | --- |
| `os_version` | `ProcessInfo.processInfo.operatingSystemVersion` | always available |
| `device_model` | iPhone/iPad: `uname().machine`; Mac Catalyst: `sysctlbyname("hw.model")` | `unknown` if the call fails |

Not covered: `BellAPI.eventStream(path:)` (work graph and Lattice chart streams) has no trace; the protected secret session (`makeProtectedSession`) collects no metrics and keeps its current trace. Errors with no request trace (decoding) get no attempt lines.

### Path observer

Owner: each `BellDiagnostics` instance (same lock as the app state), with its own started flag, at its first `configure`, in every build. It is cancelled only by `deinit` (a cancelled `NWPathMonitor` cannot restart); `.shared` lives until the process ends, tests and previews make other instances. The handler holds the instance weakly. It sends nothing and persists nothing.

A "change" is any update whose `NWPath` differs from the previous one (`Equatable`), so Wi-Fi to Wi-Fi or a new gateway counts. The previous path is kept in memory only. A change delivered after an attempt ended is not in that attempt: after attempt 1 it shows in attempt 2, after the last attempt it is lost. The report does not wait for it.

| State | Event | Next state |
| --- | --- | --- |
| not started | first `configure` | waiting; snapshot `unknown` |
| not started / waiting | attempt start or end | same; `unknown` (the request proceeds, never waits) |
| waiting | first path update | observed(pair), no change tick |
| observed | update with a different path | observed(new path), change tick = now |
| observed | update with an equal path | unchanged |
| observed | attempt start or end | unchanged; current values copied |
| any | `configure` again (server switched or nil) | unchanged |
| observed | app suspended / resumed | unchanged until the OS delivers an update |
| any | process ends | gone; the next launch starts at not started |

## Crash context: open screen, last action, last form swap

The crash report carries four lines: three fixed words and one number of milliseconds. No text, decision ids, names or paths are written. `BellCrashContext` is in `Core/LayoutWatch.swift`.

```mermaid
flowchart TD
  UI["Screens and actions<br/>AppStore / ApprovalsModel / composer"] -->|"note(screen) / note(action) / note(swap), enum only"| Ctx["BellCrashContext<br/>Caches/crash-context.bin (mmap, one slot per run, last 32 runs)"]
  Trap["SIGTRAP handler (arm64 release, not under a debugger)<br/>restores SIG_DFL itself, stores the monotonic time, returns; the trap re-runs"] --> Ctx
  MK["MetricKit didReceive (next launch or later)<br/>crash diagnostic, metaData.pid"] --> Join["BellDiagnostics.crashLog<br/>newest slot with the same pid (> 0) and app build string"]
  Ctx --> Join
  Join -->|"existing IOS_CRASH record, same code and fingerprint"| Send["send"]
```

Added lines, after the crash fields and before the stack:

| Line | Values |
| --- | --- |
| `crash_screen` | chats, conversation, approvals, lattice, settings, other, unknown |
| `last_action` | approval_send, approval_hold, approval_secret, message_send, settings_save, none, unknown |
| `last_action_age_ms` | trap time minus action time in ms; unknown without an action or a SIGTRAP |
| `last_form_swap` | approval_sending, approval_answered, approval_selected, none, unknown |

Ports: `BellCrashContext.note(_:)` (entry, any thread, owns the file); `BellCrashContext.lines(pid:build:)` (read, used only by `BellDiagnostics`).

| State of a run's slot | Event | Next state |
| --- | --- | --- |
| none | launch | open (screen chats, action none, swap none); the oldest of 32 slots is reused |
| open | screen / action / swap | open, fields replaced |
| open | (Mac) another window becomes key | screen is that window's; back on the main window it is the main route's |
| open | SIGTRAP | trapped (time stored), then the default crash |
| open / trapped | crash diagnostic with this pid and build | lines added; the slot stays until reused |
| (no matching slot) | crash diagnostic | all four lines unknown; the record is sent as today |
| any | file unreadable or write fails | no lines beyond unknown; nothing else changes |
| any | simulator, DEBUG | the slot is written; MetricKit is not subscribed and the handler is installed only with `-bellbot-crash-context-trap` |

Darwin ignores `SA_RESETHAND` for SIGTRAP, so the handler restores the default itself; a kept handler re-runs the trap forever and the app freezes instead of crashing.

Check: unit test of `lines(pid:build:)`; a throwaway simulator build that traps on purpose with fake data, then on relaunch composes the record from the trapped pid and posts it to a local fixture server. MetricKit delivery itself is not exercised.

Privacy: the public policy text has to name the open screen category, the last action kind with its elapsed time and the last form change before this ships.
