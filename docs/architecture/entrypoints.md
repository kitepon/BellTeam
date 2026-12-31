# 利用機能の入口と処理先

本branchの入口索引。[全体図](modules/diagrams/README.md)から具体的な操作へ降りるために使う。これは全関数の調査完了表ではない。下の各処理先を詳細図へ接続する進捗は[detail-status](detail-status.md)で管理する。

## どの入口でも同じ本体サービスへ届く

```mermaid
flowchart TB
  Web["Web / Apple"] --> Gateway["別processの公開TCP受付・Web資材"]
  Gateway -->|"private Unix socket"| Public["既業務HTTP<br/>認証→要求の受付"]
  CLI["BotのMCP"] --> Seat["内部MCP<br/>席の名札とtool引数"]
  Seat --> Direct["台帳・部屋・記憶など<br/>共有serviceへ直接"]
  Seat --> Loop["配送・稼働設定など<br/>内部HTTPへ中継"]
  Public --> API["HTTP機能別handler"]
  Loop --> API
  Direct --> Service["会話・台帳・制御・利用支援"]
  API --> Service
  Service --> Result["結果・状態・例外<br/>通った窓口から呼出元へ返す"]
```

組立ては`createApplicationRuntime`。公開受付のprocess境界は[integrationの正本](modules/integration/README.md#公開web受付の二プロセス化初回差分)に従う。非公開の公開API handlerと内部HTTPは同じ`serverOptions`内のサービス実体を使う。公開認証は`createApplicationFeatures.authMode/authorize`、内部HTTPはloopbackで開く。内部MCPは`seatBotId`で既存Botを選び、`seatExecutionSource`はヘッダ由来の主張を記録する。これはnative実行本人性を検証済みとする値ではない。

HTTPでは`healthz`だけ先に返し、`session`は認証判定を返す。その他は認証後、control API→台帳refresh→各feature API→404の順。staticも認証後に配信する。tool側は`runBellTeamTool`がtool名・引数のキー・callerの存在・台帳を確認する。HTTPとMCPが同じ制限を全く同じ場所で検証するわけではないため、入口を一括置換しない。

## HTTPから辿る

`/api`を省略した表記。`:bot`、`:room`、`:id`は既存識別子。bodyの厳密な契約は各handlerと[現行設計](../current-design.md)を参照する。

| 利用機能 / 入口 | 処理先 | 書込・実行・観測の区別 |
| --- | --- | --- |
| GET `/session`、`/healthz`、Web static | `createBellTeamServer` / `staticFile` | 接続・認証・稼働応答。AI回答の成功を示さない |
| GET/PATCH `/ai-control` | `createControlApi` → `AiControl.snapshot/update` | 全体の受付抑止・停止意図と実行結果 |
| GET `/setup`、POST `/setup/{harness,auth/input,start,complete}` | `Onboarding` | 認証案内・案内Botの開始と完了。harness/inputは内部から拒否 |
| GET `/harness-auth`、GET `/:harness`、POST `/:harness/{start,input,cancel,remove}` | `HarnessAuth` | 公式認証。内部はGETのみ。`remove`はClaude以外の公式ログアウト（Aiterm `agent_auth` `logout`、aiterm-mcp 0.70.153以降、Owner 2026-12-06）。Claudeは`DELETE /api/accounts/claude/:slot/login`（integration）で、`remove`は400 `HARNESS_AUTH_REMOVE_CLAUDE`。登録済み端末へのログインは`?terminalId=<id>`（Ownerのみ、`?slot=`と同時に使えない、installとremoveには付けない。2026-12-08裁定）。 |
| GET `/settings`、PATCH `/settings/:feature` | `FeatureSettings` → `application-features` | 設定保存と適用。内部は秘密直値を許さない |
| GET `/subscription`、POST `/subscription/{verify,refresh,setup-test}` | `Subscriptions` / `transport.setupTest` | 購読検証と旧初回動作確認。AI全体の利用制約にしない |
| GET `/notifications`、POST `/notifications/{devices,unregister}` | `PushNotifications` | 端末登録と通知providerの公開状態 |
| POST `/secret-requests`、GET `/:id`、POST `/:id/{submit,cancel}` | `SecretRequests` | 作成はinternal、提出はpublic、internal cancelは所有Botのwithdraw |
| POST `/owner-questions`、GET `/:id`、POST `/:id/answer` | `OwnerQuestions` | 作成はinternal、回答はpublic |
| POST `/diagnostics` | `Diagnostics.record` | IOS_診断を受付。観測の保存であり故障の回復ではない |
| GET `/models` | `LiveModelCatalog.list` | Aitermの現モデル一覧を取得。席は起動しない |
| GET/PATCH `/owner`、GET `/owner/avatar` | `members.createOwnerApi` → OwnerProfile | [個別規範の正本](modules/members/instructions.md)。保存後に指示生成 |
| GET/PUT `/user-rules` | `members.createOwnerApi` → UserRules | 全文正本の更新と指示生成の失敗を分ける |
| GET `/events` | `createMessageEvents.connect` | SSEで変更箇所を通知。履歴本文は別GET |
| GET `/message-images/:owner/:file` | `createConversationAssetsApi` → `assets.open`（本体は`createConversationAssetReader`） | [保存画像streamの寿命](modules/conversation/delivery.md#保存画像getの読取り寿命)。応答切断時にもreaderを閉じる。通常会話のファイルパスを外へ返さない |
| GET/POST `/bots` | `BotRegistry` / 一覧projection / `memory.ensureScope` | 作成時は台帳→personal記憶準備。一覧は稼働・履歴・設定反映を合成 |
| GET/PATCH `/bots/:bot` | `members.createMemberProfileApi` → Administration/view | [プロフィール正本](modules/members/profiles.md)。設定保存と稼働反映を分ける |
| DELETE `/bots/:bot` | `members.createMemberDeletionApi` → `BotAdministration.remove`委譲 | [削除契約](modules/members/deletion.md)。既pendingも同じ入口で再開、202は受付 |
| POST `/bots/:bot/{stop,restart}` | `BotAdministration` → transport | 停止結果は確認して返す。restartも新しい席の起動まで待ち、200 `{restarted, session}`、できなければ`BOT_RESTART_FAILED`と理由（旧席を閉じられなかった時は`RESTART_CLOSE_FAILED`、起動0）を返す |
| GET `/bots/:bot/screen` | `transport.screen` | 既存席の観測。本文履歴と別 |
| GET `/bots/:bot/{avatar,avatar-large,avatar-source,avatar-large-source}` | `sendAvatar` | 保存画像・版とcache応答 |
| GET `/bots/:bot/character-sheet[/:file]` | `CharacterSheets`または席proxy | 正本の一覧・stream。HTTP切断時にreaderも止める |
| GET/POST `/bots/:bot/memory`、PATCH `/:id`、POST `/:id/pin`、POST `/consolidate-growth` | `BellTeamMemory`または席proxy | scope内の記憶・履歴・pin・統合 |
| GET/POST `/bots/:bot/knowledge` | `BellTeamMemory`または席proxy | scope内の知識と索引 |
| GET/POST `/bots/:bot/messages` | `messagePage` / `messenger.enqueueUserTurn` | ページ取得 / Owner発言の受付 |
| GET `/bots/:bot/queue` | `transport.queueItems` | 進行中作業の投影。各項目は `id/botId/botName/status/startedAt/context/contextId/groupId/from/fromName/target/message/image` に加え `steered`（動いていたターンへ差し込まれた文なら true）。端末は「処理中」をBotのターンにつき一つだけ出し、steered 項目で増やさない（2026-11-07） |
| GET/POST `/rooms`、GET/PATCH/DELETE `/rooms/:room` | `RoomRegistry` | 部屋定義・参加者・削除。room DELETEは完了後204 |
| GET `/rooms/:room/avatar` | `sendAvatar` | 部屋画像 |
| GET/POST `/rooms/:room/messages`、GET `/rooms/:room/queue` | `messagePage/RoomMessenger/transport` | 部屋の投稿・参加者別配送と表示 |
| POST `/deliveries/{direct,fork,room}` | `Messenger/RoomMessenger` | 内部入口（席MCP）だけ。Owner入口では404。送り主は解決した席のactorで、bodyの`from`はactorと一致しなければ403（監査H2） |
| POST `/deliveries/direct/:id/{resume,close-launch}` | `Messenger` | 保存済み配送を検証する明示操作。自動再送ではない |
| GET `/queue` | `transport.queueItems` | 全進行中配送の投影 |
| GET `/schedules`、GET/POST `/{bots,rooms}/:id/schedules`、PUT/DELETE `/:schedule` | `members/schedules-http` → 各Registry | [予定正本](modules/members/schedules.md)の一覧・変更・削除。既http-schedule-api exportを保持 |
| POST `/bots/:id/schedules/:schedule/run` | `BotScheduler.runBotSchedule` | 手動発行。次回時刻・enabledは変えない |
| GET `/{bots,rooms}/:id/export` | `createConversationApi` → `timeline/webMessage` | 履歴projectionを書き出す。実行・原本変更なし |
| GET `/goals`、GET/POST `/bots/:bot/goal` | `BotGoals` → Aiterm | nativeが正本。内部HTTPからmutationを許さない。unavailableの`reason`で休止中（`seat_idle`）と取得失敗（`read_failed`）を分ける（[Goal](control-details.md#goalは本体に複製せずnativeの対象を確認する)） |

制御系は[利用支援詳細](support-details.md)、台帳と予定は[台帳・予定詳細](registry-details.md)、会話画面は[Web詳細](web-details.md)へ続く。

## MCPから辿る

| tool群 | 実際の処理先 | HTTPとの違い / actor |
| --- | --- | --- |
| `list_models/get_settings/update_settings/complete_setup` | `internalApi` → control API | 設定/初期完了にはfromをbotIdとして確定 |
| `request_secret/get_secret_request/cancel_secret_request/use_secret/ask_owner` | `internalApi` → 専用service | 依頼の所有を保持。取得時・使用時も元依頼Botを確認。`use_secret`は値を依頼Bot自身の席コマンドの標準入力へだけ渡す。使用者はinternal HTTPが確定した席で、本文のbotIdではない。分身はMCPとHTTPの両方で拒否（Bot projectへ書かない） |
| `sendmessage` | 宛先名解決・画像path解決→`deliverMessage` | 実行sourceはHTTP ingressで付与。登録名を新IDへ置換しない |
| `list_bots/get_bot/get_self/get_avatar` | `members.callMemberTool` → registry / botView | `list_bots`は既定で運用項目（id/name/assignment/jobTitle/cli/fastMode/role、リモート席はterminalId/projectRoot）だけを返し、任意の`query`（id/name/assignment/jobTitle名/roleの部分一致）と`detail:"full"`（profileText/personality/speechStyleを追加）を受ける。refreshは入口（mcp-tools）が済ませ、callMemberToolは重ねない。MCP共通整形はアバター本体を除きhasAvatar/hasAvatarLargeを返す。get_avatarだけが画像をMCP image blockで返す（fork席可） |
| `create_bot/update_bot/update_self/set_avatar` | `members.callMemberTool` → registry/configure | model/harness/effortは既configure（対象Botが固定中なら`BotAdministration.update`が`BOT_CONFIGURATION_LOCKED`で断る。[control-details](control-details.md)）、プロフィールだけはregistry直通。set_avatarは既画像pathを検証して更新（kind small/largeで別画像） |
| `delete_bot` | `members.runDeleteBotTool` → internalApi.remove | [削除の公開契約](modules/members/deletion.md) |
| `restart_session/set_fast_mode` | executionの既restart/configure | 実行設定と停止・再起動の責任はexecution。restart_sessionはHTTP restartの結果（成功か理由付きの失敗）をそのまま返す |
| `get_owner_profile/get_user_rules` | `members.callMemberTool` → 各正本service | 読取り |
| `update_user_rules` | `members.callMemberTool` → members `rules.botUpdate`（before固定、直前のOwner発言が有れば引用）→ 履歴・global再生成・Ownerへの自動記録（差分） | 承認の手順なしで即保存（Owner命令 2026-11-15 a150）。[instructions](modules/members/instructions.md) |
| `remember/recall_memory/revise_memory/pin_memory/consolidate_growth/record_knowledge/search_knowledge` | memory serviceまたは席proxy | 最終argsのscope/botIdを子へ渡す。検証は記憶側。`recall_memory`/`search_knowledge`のscope enumは`personal`(既定)/`shared`/`both`で、`both`は読み取り2道具だけの明示指定（書き込み側のscopeは`personal`/`shared`のまま）。`both`の検索・返却規則（各項目にscope・store別limit・personalが先）は[記憶側](modules/memory/details.md)が持ち、入口は値を子へ渡すだけ |
| `set_schedule/list_schedules/remove_schedule` | `members/schedules-mcp` → BotRegistry | 省略botIdはfrom |
| `create_room/list_rooms/get_room/update_room/delete_room/invite_to_room/leave_room` | RoomRegistry + MCP権限関数 | 作成者を参加者へ。一覧は参加部屋。更新/削除は部屋の参加者。invite/leaveをその判定と一括化しない |
| `list_messages/list_room_messages/list_queued_messages` | store / rooms / internalApi.queue | MCP直接履歴はHTTPのカード合成と同じではない。`list_messages`・`list_room_messages`は新しい方から1ページ（`limit`既定100・最大500、`before`=行ID、`has_more`）だけを返し、全件は返さない（Jiz F3 2026-12-06）。書き出し`/api/*/export`は全件のまま |
| `bughub_*` | `createBugHubSecurity` | 既存BugHub APIへactor/credentialを付けて中継。SEC所見の正本は外部 |
| 別MCP `update_user_rules` | `callOwnerTool` → `UserRules` → 全体指示更新 | このowner MCPを登録した席だけの窓口。通常toolへ統合しない |

`callBellTeamTool`の整形、`runBellTeamTool`のdispatch、`resolveBotTarget/resolveBotImagePath/requireRoomMember`が接続点。[mcp-tools.mjs](../../src/mcp-tools.mjs)と[seat-mcp.mjs](../../src/seat-mcp.mjs)を参照。

## 会話以外の外部入口

| 入口 | 本体の窓口 | 正本 / 制御の持ち主 |
| --- | --- | --- |
| call-bridge → Unix socket | `createCallBridgeServer` → `receiveCallBridge` | 橋が通話配送、本体が会話保存とBot受付 |
| `/mcp/call-bridge` | `createSeatMcp` → `relayCallBridge` | 本体は席名と資格情報を付けてstream中継、橋がtool契約 |
| 診断管理listener | `createDiagnosticsAdminServer` | 本体診断行の読取・注記・状態更新。公開Webとは別 |
| supervisor起動/終了 | `bootstrap/createApplicationRuntime/start/close` | 組立て・serviceの開始終了。起動前のOS/UID状態検証は既存境界。Botのsetup.shは背景で順に走り、listenと/healthzは待たない。席の起動だけ該当Botのsetup終了を待つ（[CLI登録](modules/runtime/cli-registration.md)） |
| scheduler tick | `runDue` | 期限の発行、command実行、既存maintenance |
| 自主ターン・native進行・idle監視 | `SelfTurns/SeatTurns/IdleSessions` | 各観測sourceから会話・稼働表示・既存席整理へ |
| install/deploy/backup/restore | scriptsとdistribution/server | 本体停止を含む別操作。許可と既存保全手順を維持 |

読み方の注意：API名が似ているから同じ権限や完了時点とは限らない。新しい共通関数を作る際は、この表のcallerを全て確認してから置き換える。

Web受付の固定版選択はOwner向け既認証のGET/POST `/api/web-gateway-release`だけ。POSTは`{versionId:<64hex>}`を202で受け、応答終了後に子だけを交換する。GETで現在版と直近結果を読む。内部HTTP/MCPは403、同時要求409。初回image導入/本番停止や任意path/commandの実行窓口にはしない。詳細と失敗時の意味は[integration正本](modules/integration/README.md#web受付の固定版切替実装中の接続)。
