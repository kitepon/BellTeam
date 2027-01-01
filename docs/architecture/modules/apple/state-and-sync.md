# 状態の所有とHTTP・SSE同期

[全体図](overview.md) / [メンバー・ルーム](members-and-rooms.md) / [設定・プロフィール](settings-and-profile.md) / [関数索引](function-index.md)。sourceは全体図と同じ固定HEAD。型や関数の位置は索引から辿れる。

## 状態の所有者

| 所有者 | 保持するもの | 読込・更新の返却先 |
| --- | --- | --- |
| `Core/Models.swift`の値型 | Bot/Room/Owner/RecentMessage、TimelineMessage/QueueItem、予定、初回認証、追加機能、質問、秘密要求、API応答 | Decodableで応答を値にする。自分で通信・保存・再取得しない。preview、status、path等は入力値から算出 |
| `Core/GoalModels.swift:3`の値型16個 | GoalSnapshot、capabilities・fieldCapabilities・binding、各harnessのgoalと履歴 | Decodableで応答を値にし、表示用の値を算出する。自分で通信・保存・再取得しない |
| `AppStore`、MainActor | phase/serverURL/authMode、setup/featureSettings、bots/rooms/owner、AI全体停止、接続エラー、タブ/chatPath、削除待ちID | Publishedを画面が購読。宛先変更は`conversationChanges`、予定変更は`scheduleChanges`。全更新通知は`eventRevision` |
| `AppStore`内の辞書 | 宛先別ConversationDraft、既存Bot編集draft、画像選択draft、会話の前回ページ | `draft(for:)`は同じ宛先に同じ参照を返す。文字入力はAppStoreのPublishedにしない。ページは世代が同じ応答だけ`remember` |
| `BellAPI` | baseURL、専用URLSession、cookieStorage、JSONDecoder、diagnostics | HTTPを型付きの戻り値・Data・Errorでcallerへ返す。AppStoreや画面へ直接代入しない。SSEは`onEvent` callback |
| 各画面 | 会話の履歴/pending送信/queue/カード、一覧の検索、編集フォーム、予定entries、`Core/GoalViewModel.swift:89`のGoalViewModel | HTTPの結果をローカル状態へ適用。共通一覧の更新はAppStoreへ返す。編集draftの例外は上の辞書 |
| `BillingStore` | 本体購読status、StoreKit entitlement/product/currentTransaction、照会・復元中、エラー | AppStoreが所有し、購読画面がObservedObjectで購読。権利変更callbackは通知登録へ |
| `BellNotifications.shared` | APNs token、登録API、署名取引、表示中会話、通知route、登録状況 | 通知タップはAppStoreのonOpen、OS delegateはsingletonへ返す |

下書きは`Core/ConversationDraft.swift:6`の`ConversationDraft`、添付値は同`:51`の`PendingImage`（`init(data:)`は`:56`、`init(fileURL:)`は`:63`）に置く。入力欄は`Views/ConversationInput.swift:5`の`ConversationInput`だけがdraftを観測し、同`:69`のprivateな`MessageInput`と`:135`の`MessageTextView`がUIKitの編集を扱う。会話画像の表示とcacheは`Views/ConversationImages.swift`に置く。状態の所有と寿命は変えない。

goalのGoalLoadCallContextとGoalForegroundLoadは`Core/GoalViewModel.swift:4,28`、通信専用型とGoalViewErrorは同`:57–86`に置く。`Views/GoalsView.swift:14,153`のStateObjectは一覧と会話barで独立したGoalViewModelを生成し、同`:15,154`のStateがGoalForegroundLoadを保持する。状態の生成位置と寿命は変えない。

## 初回読込と共通一覧の適用

```mermaid
flowchart TD
  Entry["bootstrap / completeWebLogin"] --> Cookie["WK cookieをHTTP cookieへ同期"]
  Cookie --> Session["GET /api/session<br/>認証・authModeを確認"]
  Session --> Initial["loadInitialState<br/>GET settings → GET setup"]
  Initial -->|"setup.phaseがready以外"| Onboard["phase = onboarding"]
  Initial -->|"ready"| Refresh["refresh(includeRooms: false)<br/>bots / owner を並列GET（roomsは待たない）"]
  Refresh --> Avatar["画像version照合<br/>前回値・Bot cache・個別avatar GET"]
  Avatar --> Apply["全結果と取消を確認<br/>applyFetchedBots / rooms / owner / queue適用"]
  Apply --> Cache["通知用Botアバターcache保存<br/>失敗は診断、取得適用は戻さない"]
  Cache --> Ready["phase = ready<br/>必要ならguideへ移動"]
  Ready --> Rooms["loadRoomsAfterStart<br/>GET /api/rooms"]
  Rooms -->|"Read failure"| RoomRecovery["Report automatic_retry_in_progress<br/>Double the wait up to 60 seconds and retry while ready"]
  Fail -->|"View or SSE list recovery scheduled"| ListRecovery["Report automatic_retry_in_progress<br/>Retry while ready, up to 30 seconds between attempts"]
  Ready --> Connect["SSE開始 → billing.connect<br/>保留通知を開く → 通知登録"]
  Session -->|"認証失敗"| Login["requireLogin<br/>Cloudflareログインまたは設定失敗画面"]
  Refresh -->|"途中失敗"| Fail["callerへthrow<br/>bootstrapはfailure、画面更新は既存一覧とエラー"]
  Avatar -->|"途中失敗"| Fail
  Refresh -->|"iPhone・iPadで裏に回った間の時間切れ・接続切断・取消・-1009"| Suspended["エラー表示も診断もしない<br/>前面へ戻った時のsceneForeground再取得が読み直す"]
```

`BellDiagnostics.isSuspendedTimeout`：iPhone・iPadで、裏で始まった、または要求の途中に裏へ回った（`BellAppStateSnapshot.backgroundEntries`が開始と終了で違う）`URLError.timedOut`・`URLError.networkConnectionLost`・`URLError.cancelled`・`URLError.notConnectedToInternet`。OSがアプリを止めている間も60秒の計時は進み、戻った時にまとめて切れる。止めている間にOSが接続を閉じれば接続切断になる。止められていた要求が戻った直後に取り消されることもある（fe1024fb：裏で始まって12.4秒後、取得開始の7 ms後に-999。Swiftのタスクが取り消されていれば`BellAPI`が`CancellationError`にするので、`URLError.cancelled`のまま届くのはタスクの取消ではない）。復帰の直後は回線がまだ起きておらず、裏で始めた要求が-1009で切れることがある（049d8b06：裏で始めて48.9秒後、前面に戻った1.3秒後に-1009、接続の再利用なし）。端末が本当に圏外なら、前面へ戻った時の再取得（前面で始まる）が同じ-1009を表示・報告するので、裏の-1009を黙らせても圏外の表示は失われない。いずれも通信の失敗とは扱わない。`refreshFromView`と`refreshResourcesFromEvent`は取消と同じく何も表示せず、`BellDiagnostics.report`も報告しない。Macは裏に回っても止められないので、今までどおり時間切れとして扱う。裏に回った後に届いたSSEの知らせ（`requestRefreshFromEvent`・`requestSideRefresh`）は読み取りを始めず、前面へ戻った時の再取得に任せる。

`refresh`は3応答（bots・rooms・owner）と必要な画像解決が揃うまで共通一覧を書き換えない。Bot cacheの保存は適用後。対象限定の`refreshResourcesFromEvent`は指定資源だけGETし、画像を解決してから適用する。一覧の「仕事中」は`Bot.isWorking`（`currentWork.state == working`）だけで決め、AppStoreは`/api/queue`を読まない。「処理中」の行は会話画面が対象の`/queue`から作る。

`AppStore.applyFetchedBots`は前の一覧から消えたIDについてナビゲーション、会話draft、Bot編集draft、画像選択draftを消す。`applySavedRoom`は保存応答のroomを入れ替えるが、`recent`は前回一覧の値を保持してID順に並べる。両者とも画面状態への適用であり、本体の処理実行を担わない。

## SSEの適用

```mermaid
flowchart TD
  Wire["BellAPI.events<br/>GET /api/events・byte列"] --> Parser["SSEParser.feed<br/>空行でJSONを確定、コメントは無視"]
  Parser --> Event["BellEvent<br/>typeと対象範囲を解釈"]
  Event --> Simple["settings / setup / ai-control / updates<br/>requestSideRefreshへ積むだけ（受信は待たない）"]
  Event --> All["ready / bots / 非対象messages / その他<br/>共通一覧再取得"]
  All --> Revision["ready / 非対象messages / その他は<br/>eventRevisionも増加"]
  Event -->|"ready"| Connection["eventConnectionRevision<br/>Refresh the active seat capability reader"]
  Event --> Target["messagesの対象topicとID<br/>applyTargetedEvent"]
  Target --> View["conversationChanges / scheduleChanges<br/>対象画面が自分の状態をGET"]
  Target --> Resources["bots / rooms / owner / queue<br/>資源をまとめて再取得"]
  Resources --> Merge["eventRefreshResourcesをunion<br/>進行中取得の次に残りを処理"]
  All --> Merge
```

| 入力 | 適用先とHTTP再取得 |
| --- | --- |
| `ready` | Advance both `eventRevision` and `eventConnectionRevision`. Refresh common lists and the open seat capability section after the connection becomes ready. Broad message and unknown events advance only `eventRevision`. |
| イベント名/type `settings`・`setup`・`ai-control` | `requestSideRefresh`へ積み、受信ループは取得を待たない。別の1本の作業が`refreshSettings`・`refreshSetup`・`refreshAIControl`を順に行い、実行中に届いた分は終了後の1回にまとめる。settings/setupの失敗は診断へ報告し、認証失敗はrequireLogin。この分岐でeventRevisionは増やさない |
| イベント名/type `browser_session_opened` | 再取得も `eventRevision` も動かさず、`AppStore.browserSessionOpened`（ownerBotId・previousCountForBot・activeCountForBot）だけを更新する。`DesktopWorkspaceView` が、その Bot（またはメンバーに含む部屋）の会話を開いていて、`previousCountForBot == 0 && activeCountForBot == 1` で、ワークスペースが閉じている時だけ、右ペインを `tab=browser` 付きで開く（iPhone は開かない）。閉じた後は同じセッションで開き直さない（イベントが最初の1回だけ来るため） |
| イベント名/type `updates` | `requestSideRefresh([.updates])`で`UpdateStore.refresh`（`GET /api/updates`と保存requestIdの照会）を積むだけ。`all:true`でも共通一覧とeventRevisionは動かさない。通知が毎秒何件届いても、取得は実行中の1本と次の1回だけ。会話の`messages`は受信ループで先に処理される。`ready`でも同じ取り直しを積む。詳細は[Update画面](update.md) |
| イベント名/type `bots` | 共通一覧全取得。この分岐でeventRevisionは増やさない |
| `messages`の`.all`、その他イベント | eventRevision増加と共通一覧全取得 |
| topic `timeline`・`queue`・`requests`・`questions` | botIds/roomIdsの全宛先へconversationChanges。timeline/requests/questionsは該当種別の名簿も再取得 |
| topic `schedules` | IDからChatTarget集合を作りscheduleChangesへ。予定画面が対象分を取得 |
| topic `bots`・`rooms`・`owner`・`queue` | 対応する共通資源を再取得。現在の仕事の変化はbotIds付きqueueで届くため、queueはbotIdsがあればbotsを再取得する |
| topic `settings`・`setup`・`ai-control`・`updates` | 上のイベント単体の分岐と同じく`requestSideRefresh`へ積む |
| topic `job-titles` | `AppStore.jobTitleChanges`へ流す（役職ページ・設定ホームの承認待ち件数・役職ピッカーが読み直す）。`ready`と全更新でも流す |
| 対象指定messagesを受けた時にrefreshErrorが残っている | 対象更新に進まずeventRevision増加と全取得 |
| type不正、allがfalseでない、未知/空topic、ID配列不正、宛先が必要なのに無い | BellEvent.scopeをallにする。型列挙はBellEventTopicの11値 |

本体が送信する全イベントの仕様をここでは検証していない。表はAppleが受信後に行う分岐だけを示す。

## HTTPの受付と操作の完了

| 操作 | 応答で確認する段階 | 再取得・画面反映と失敗時 |
| --- | --- | --- |
| メッセージ送信 | Roomはid、BotはdeliveryIdを`messageID(for:)`で要求。受付前submitting、受付後accepted | GET履歴に同IDが来ると仮表示を除く。queued/running/stopped/delivered/failedは履歴値。POSTの受付をAI完了としない |
| メンバー保存 | PATCH成功はBotSaveResult.saved。接続喪失・timeoutは同内容をGET照合しconfirmed/different/unconfirmed | savedの通常経路はAppStore.refresh成功後に閉じる。confirmed等を返した経路はその場で結果を表示。詳細は[編集図](members-and-rooms.md) |
| メンバー削除 | DELETE成功は受付としてpendingBotDeletionIDsへ | GET一覧で消失を確認するまで残す。失敗・結果不明は選択とdraftを保持 |
| ルーム保存・削除 | 保存はRoomResponse、削除はDELETE成功 | 保存はapplySavedRoom、削除はapplyDeletedRoomを直ちに適用。詳細は[編集図](members-and-rooms.md) |
| 個別停止 | `BotStopResponse.outcome`がBot ID、HTTP status、status、sessionPreservedを照合。202/stop_sentはsent、200/interruptedかつsessionPreserved=trueはconfirmed | sentとconfirmedを別表示。失敗はunconfirmed等を表示し履歴を再取得。自動でPOST再送しない |
| 再起動 | `AppStore.restartConversation(target:)`（`Core/AppStore.swift:401`）がauthorizeAIUse後にEmptyBodyを`POST T/restart`し、APIAcknowledgementを受領 | callerはDesktopInspector.profileとConversationDetailView.bodyのonRestart。待つ間は`BotProfileAISection`が「再起動しています…」で無効（要求のtimeoutは180秒、サーバーは席が立ってから200）。開始時に両者がerrorを消し、成功は「会話を再起動しました。」の一行。失敗は元のErrorを返し、画面ごとの表示・診断に委ねる。refresh・再送・完了待ちの照会は追加しない |
| AI全体停止 | PATCH応答のAIControlを適用。stateはenabled/stopping/stopped/unconfirmed | PATCH失敗後はGETのみ。GET失敗ならaiControl=nil、エラーを表示。epoch/sequenceで古い応答を排除。更新中の読取要求は後続GETへ |
| Owner・規範、追加機能 | 個別更新応答の後にもGETがある | Ownerの途中保存、追加機能の反映errorは[設定図](settings-and-profile.md) |
| 予定run・goal・質問・秘密 | 予定runはack、goalはoutcome/snapshot、質問/秘密は更新された要求 | 各画面が保持する。予定runのackから実行終了を判定しない。goalのunconfirmedと変更通信失敗は再取得/明示更新の経路を持つ |

`BellAPIError.operationResultUnconfirmed`はURLError、DecodingError、invalidResponse、backgroundSendExpired、HTTP 5xxを結果不明と分類する。これはAppleの表示判断で、実際に本体で書けたかどうかの判定ではない。

## 送信・停止・取消・途中失敗

```mermaid
flowchart TD
  Send["send<br/>draftと画像を退避して入力を空にする"] --> Pending["timeline.beginSend<br/>仮発言を表示"]
  Pending --> Access["authorizeAIUse<br/>本人権利または初期guide"]
  Access --> Post["BackgroundMessageSend<br/>実行時間を確保してPOST"]
  Post --> Ack["ackのIDを照合<br/>timeline.acceptSend"]
  Ack --> Read["送信ボタンを戻す<br/>activeなら会話・一覧を再取得"]
  Read --> Visible["履歴IDと仮発言を照合<br/>配送状態を画面へ"]
  Access -->|"認証失敗"| AuthFail["仮発言を除去・入力を戻す<br/>requireLoginしてreturn"]
  Access -->|"その他の失敗"| PreFail["仮発言を除去・入力を戻す<br/>送信エラー表示・activeならload・診断<br/>結果不明の判定はしない"]
  Post -->|"取消・期限切れ・通信・応答・ID照合の失敗"| Restore["仮発言を除去・入力を戻す"]
  Restore --> Show["認証失敗以外は送信エラーを表示<br/>（次の送信まで残る）"]
  Show --> Check["SendFailureReconcileObservation<br/>activeかつ結果不明の時だけload"]
  Check --> Report["認証失敗はrequireLogin<br/>reconcileの記録付きで診断、自動再送なし"]
  Post --> Cleanup["defer / 期限通知<br/>背景実行時間を一度だけ終了"]
```

送信前の利用確認（`authorizeAIUse`）の失敗と、POSTの失敗は別の経路になる。前者は `ConversationView.swift` の764〜777行で、認証失敗なら`requireLogin`して戻り、それ以外は結果不明かどうかを問わずactiveなら`load`する。後者は792〜800行で、`SendFailureReconcileObservation.observe`（同31〜37行）がactiveかつ`operationResultUnconfirmed`の時だけ`load`する。

`ConversationContent.load`は非activeと送信応答待ちで取得を始めない。進行中readerがあれば次の読取要求をまとめ、まとめた分を続けて読む時は`ConversationHistoryPage.repeatInterval`（1秒）あけてから読む。初回本文とqueueは並列に取り、本文を先に表示するので、queueだけが失敗しても本文を残せる。初回は`ConversationHistoryPage.firstPage`の1000件、過去取得は`pageSize`の1000件（`before`＋`before_at`）。更新は最新`refreshPage`の10件とafter取得を併合する。会話を出る時と最初の頁を読めた時に、持っている最新の側（最大`firstPage`行）を`AppStore.conversationPages`へ控える。控えは最後に控えた`conversationPageLimit`（8）件の会話だけで、古い順に捨てる（捨てた会話は開き直すと控え無しの初回読み込みと同じ表示になる）。SSEの知らせを受けた読み直しは、読んでいる間に溜まった分を次の1回にまとめ、続けて読む時は`eventRefreshInterval`（1秒）あけてから読む。最初の知らせはすぐ読む。控えを出し、開き直しでは控えを出してから最初の頁を重なる所から後ろだけ足す（`mergeLatestPage`。a471-iphone-flash-jump-177）。

| 場面 | 停止・後始末・返却先 |
| --- | --- |
| AppStoreがbackgroundへ | foregroundTaskをcancel、stopEventsでSSE task・資源再取得taskをcancelして保留集合を消す |
| activeへ復帰してready | SSE taskが生きていれば（inactiveから戻っただけ。Macの窓のフォーカス復帰を含む）`resetConnections`だけを行い、SSEと読込済みの値は保つ。無ければ（backgroundから戻った）前のforegroundTaskをcancel、session.flush、すぐSSEを開始し、本体の購読状態・AI停止・Apple権利（→役割の確認）を並行で読む。一覧はSSEのreadyが一度読み、2秒たってもreadyが無い時だけ直接読む。役割の確認後、親に外された端末はSSEを止めて通知登録しない（確認が終わるまでの短い間はイベントを受ける＝起動時と同じ）。それ以外は取消を確認して通知登録 |
| 会話が非activeまたは非表示 | readerと過去読取taskをcancel、世代を増加。背景送信は専用の実行時間管理を通る |
| SSE終了・通信失敗・HTTP429/5xx | 画面へ再接続中と表示。1秒から倍増し最大30秒。30秒超の接続後は遅延・連続失敗数をリセット（その接続を終えた切断は新しい連続の1回目：`AppStore.eventsFailures`）。URLError連続5回目に診断 |
| SSE認証失敗 | requireLoginへ渡して再接続loopを終了 |
| SSEのその他の応答（404など）/復号等の異常 | 理由を表示し、同じ間隔（1秒から倍増・最大30秒）で再接続を続ける。診断は失敗の連続の初回だけ。止めるのは取消と認証拒否だけ |
| 通常HTTPのGETでnetworkConnectionLost、要求の計時（`timeoutInterval`）より早いtimedOut、または再利用した接続の上でのtimedOut・secureConnectionFailed（-1200） | BellAPI.loadが一度だけGETを取り直す。再利用接続の-1200は、TLSを確認済みの接続が応答の途中で切れたもの（b043a77c）で、新しい接続の-1200は本物のTLS失敗として取り直さない。早いtimedOutと再利用接続のtimedOutは、共有の接続が死んだ時に出る（相手のいない接続で待ち続けた）ので、接続切断と同じ扱い。取り直しは同じ設定・delegateの専用セッション（空の接続プール）で行い、必ず新しい接続に載せる（サーバーの入れ替え後は、使い済みの死んだ接続が共有プールに複数残り、共有セッションでの取り直しは別の死んだ接続に当たる：2026-12-13 16:58 の 52b5ec54 は2回目も再利用接続で15秒待ってから切れた。`session.flush`でも直らなかった。`DeadConnectionTests`）。専用セッションは取り直しの後に`finishTasksAndInvalidate`で捨てる。会話の本文・queue読取は`ConversationHistoryPage.readTimeout`（15秒）で切るので、死んだ接続の待ちは最長15秒。新しい接続の上で計時を使い切ったtimedOut、他のGET失敗、POST/PATCH/PUT/DELETEはここでは再送しない |
| `BellAPI.load` を通るGET以外（POST/PUT/PATCH/DELETE、ログイン呼び出しのPOSTを含む） | 要求ごとに同じ設定・delegateの専用セッション（空の接続プール）で1回だけ送り、終わったら `finishTasksAndInvalidate` する。再利用した死んだ接続に書込みを載せない。再送はしない（失敗時の読み戻しは従来どおり） |
| JSON/画像/HTTP検証の失敗 | throwしてcallerが表示・診断を決める。認証用保護sessionはredirectを拒否し、deferでinvalidateAndCancel |
| 会話ページを消した後の初回読取応答 | conversationGeneration不一致なら成功/失敗を適用しない。rememberも世代を検査 |
| requireLogin | foreground/SSEを停止、AI停止状態と接続エラーを消す。下書き辞書は保持。CloudflareはsignIn、local拒否はfailure |

通常JSON通信は2xx・最終接続先・認証・Content-Typeを検査し、JSONDecoderはsnake_caseを変換する。imageResponseはimage MIME、SSEはtext/event-streamを検査する。`exportConversation`も通常の`data`経路を通る。

## 端末保存と後始末

| 保存場所・状態 | 書込 | 明示logout時の扱い |
| --- | --- | --- |
| UserDefaults `bellbot.serverURL` | setServerAddress | signOutでは残す。changeServerがsignOut後に削除しserverURL/baseURLをnilにする |
| UserDefaults `bellbot.pushToken` | デバイス登録成功後 | detachの解除HTTP成功後に消す。解除失敗ではtokenを残して診断 |
| AppStorage `conversationOpening` | SettingsViewのPicker | signOutで削除する処理なし |
| HTTP cookieStorage / WK httpCookieStore | syncCookies・Webログイン | signOutは指定された両storeのcookieを全て削除する |
| App Group `avatars/<origin>/`とversions.json | BotAvatarCache.storeVersioned、前回名簿に無い画像は整理 | signOutでディスクcacheを削除する呼出しなし |
| drafts・Bot編集draft・profileImageDrafts | AppStore内のメモリ | 保持中ConversationDraftをclearして辞書も削除。会話ページも世代を増やして削除 |
| 履歴・画像・日付・色のメモリcache | conversationPages、`Views/ConversationImages.swift:198`のConversationImageCache、AvatarPortraitCache、BellDate、AvatarTone | signOutはconversationPagesを消す。後4つのstatic cacheを消す呼出しはない |
| BillingStore・通知 | 取引監視・登録状態・route | billing.stop、BellNotifications.detach、配信済み通知削除、route/表示中会話/secretを消す |
| 共通一覧bots/rooms/owner・setup・settings | GETの結果 | signOut自身では空にしない。changeServerが名簿・Owner・setup・settings等を消す |

端末内の下書き・会話ページをディスクへ保存する処理は、読んだ製品Swiftには無い。logoutの削除範囲をアプリ内の全cacheや全設定へ広げて記述しない。

## 整理候補

- **A-S1**：`ios/BellBot/BellBot/Core/BellAPI+BotSettings.swift:3`。BellAPIの保存・保存照合4関数を専用ファイルのextensionに定義する。値型とencodeは`Core/BotSettings.swift:3–150`、一般HTTP処理は`Core/BellAPI.swift:97`に残す。
- **A-S2**：`ios/BellBot/BellBot/Core/BellDiagnostics.swift:400`。診断送信はURLRequest、cookie付与、URLSession.shared、HTTP202確認を直接持ち、`Core/BellAPI.swift:416`にもrequest作成とcookie付与がある。

## 未調査

- 本体内部の状態writer、SSE発行とHTTP受付後の処理、実際の配送・停止完了。
- 実行時の競合・取消タイミング、複数window、長時間background、OSのcookie/cacheの保持。ビルド・試験は未実行。
- 関連XCTestのassertion・fixture本文。索引の試験対応は宣言だけの確認。

## 生きた接続の付け替え（監査 H-09）

作業グラフ（`WorkGraphView`）・Lattice一覧（`LatticeHomeView`）・Lattice工程表（`LatticeChartScreen`）の`.task`は、前面かどうか・`store.serverURL`・トークンの有無をまとめたidで動く。どれかが変わると旧SSEを閉じて新しい接続先・資格で張り直す。

```mermaid
flowchart TD
  Ev["前面/背面 ・ serverURL変更 ・ サインアウト（トークン消去） ・ 再ログイン"] --> Id["task id = 前面-serverURL-トークン有無"]
  Id -->|"id変更"| Cancel["旧taskを取消し、旧SSE（model.run / list.run）を閉じる"]
  Cancel -->|"前面でない"| Idle["何もしない"]
  Cancel -->|"前面"| Run["新しいtaskが現在のapi（baseURL・トークン）でSSEを張る"]
```

旧接続先・旧トークンのSSEは、id変更の取消で必ず終わる。再ログインで同じ接続先に戻っても、トークン有無が変わるので張り直す。
