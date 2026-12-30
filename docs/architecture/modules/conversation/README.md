# 会話・履歴

責任者：N102。直接・Bot間・部屋・通話の受付、発言/回答/保存画像、履歴・SSE内容と報告を所有する。native実行の結論は[AI実行制御](../execution/README.md)、表示は[Web](../web/README.md)、Bridge内部は[Bridge製品](../bridge/README.md)の担当。

[接続の正本](module.json) / [全体図](../../feature-map.md) / [担当・変更手順](../../module-ownership.md)。変更前は呼出元のintegration/Bridgeと、使用先execution/members/usage/Throughlineの正本も読む。

## 内部図の正本

- [親安定の耐久受領・保存済ID](durable-receipt.md)

- [独立processの業務境界と状態互換](process.md)（固定契約v1に沿って実装中）
- [会話子channelの機能・データ流・状態遷移](channel.md)（peer/entry/streams/input/callbacks/effects/native/requests）
- [クラッシュ後の直接JSONL追記境界](log-append.md)
- [直接会話ログの読取り: 常駐は索引だけ、本文はfileから読む history-store](history-store.md)（mem-conversation-store、2026-11-26）

- [会話・履歴・SSEの流れ](flow.md)
- [受付と回答所有、保存画像、部屋の配送](delivery.md)
- [部屋定義と履歴](rooms.md)
- [自主回答と報告](observation.md)
- [通話の本体受付](calls.md)
- [機械席のstream-jsonをチャットの記録にする machine-stream](machine-stream.md)（契約と図。a471。AskUserQuestionのカードと答えを含む）
- [保存期間を過ぎた会話の一覧・書き出し・削除 chat-retention](chat-retention.md)（保存期間の実行は[runtime](../runtime/data-retention.md)）
- [sendmessageの二段構えと受け手への一行](send-gate.md)（Owner 2026-11-28。トロニー裁定済み・実装済み。Gemini Web席は2026-12-17から自然文のみ）
- [読み取り専用の分身への問い合わせ ask_readonly](fork-inquiry.md)
- [席分身への返信の道筋 clone-route](clone-route.md)
- [Ownerと分身の会話 clone-chat（設計）](clone-chat.md)
- [選んだ発言への返信 reply_to](reply.md)（契約と図。実装はa265）
- [会話画像の原寸取得・保存・共有 image-original](image-original.md)（契約と図。実装は`Content-Disposition`の追加だけ）
- [転送と他アプリからの共有 forward/share](forward.md)（契約と図。実装は別工程）

旧conversation-flow/delivery-details/observation-details/registry-details/boundary-detailsの担当章は上の正本への参照にした。実行の詳細とidleの判断は[実行担当](../execution/README.md)に残る。

## 公開窓口と契約

| 窓口 | 入力 | 出力と保存責任 | 実装 |
| --- | --- | --- | --- |
| messages | from/target/message/image(s)、room/mode/targetBotId/targets、Owner投稿の任意`reply_to`（[reply.md](reply.md)）、Bridge event | 受付deliveryと既存ID。直接の発言を保存後にtransportへ渡す。部屋の投稿は宛先を選んで直接送信にする（[rooms.md](rooms.md)）。running/steeredを完了へ読み替えない | BellTeamMessenger、RoomMessenger、createCallBridgeServer |
| history | Bot/room、limit/before/after、表示カード | 履歴ページ/export、画像取得URL、SSE topic/対象ID。画像bytesと本文をSSEへ載せない | ConversationStore、RoomTimeline、TimelineIndex、createMessageViews/createMessageEvents |
| membership-cleanup | removeBot(botId) | 部屋参加者/既定の宛先/予定targetsから除く。統合ログの既存行は保持。Bot本体の削除完了を決めない | RoomRegistry.removeBot |
| fork-inquiry | MCP `ask_readonly {target,message}`、内部HTTP `POST /api/deliveries/fork` | 受付`{delivery,delivery_id,fork_id,from,target,seat:'fork'}`。宛先の直接JSONLへ`seat`付きで保存し、分身の回答か`FORK_FAILED`を質問者へ一通だけ中継。本体の列・報告確認へ入れない。詳細は[fork-inquiry.md](fork-inquiry.md) | BellTeamMessenger.askReadonly/relayForkAnswer（prepareDirect/notifyDirectをsendmessageと共有） |
| conversation-read-arm | `sendGate.armRead(from, botIds[])`（integrationが席の`get_bot`/`list_bots`成功後に呼ぶ） | 返り値なし・例外なし。30分の一回分の通行を置く。詳細は[send-gate.md](send-gate.md) | createSendGate |
| machine-stream | execution→`seatStream.ingest/cursor`（席ごとのenvelope）、Ownerの`POST /api/seat-requests/:request_id/answer` | 機械席のstream行を保存・cursor管理し、全種類を`machine_event`として履歴・SSEへ。質問/承認はカード。回答は`streamSend`で席へデータとして返す。本体のメモリには席ごとに直近の窓（2000件）だけを置き、それより古いページ・`line`・`rowSource`はfileから読む（[machine-stream.md](machine-stream.md) 「The body holds a window」）。詳細は[machine-stream.md](machine-stream.md) | MachineStream、createSeatRequestApi |
| room-access | roomsとroom ID、caller ID | 部屋存在/所属の検証。既存ROOM_NOT_FOUND/ROOM_MEMBER_REQUIREDを返す（代表Botは2026-12-04のOwner指示で廃止。代表の検証は無い） | room-access.mjs |

書き出し（`GET /api/{bots|rooms}/{id}/export`）は会話の全件を古い順に持つ。`createMessageViews().timeline(kind,id)`は1行ずつ返し、席の記録はメモリの窓より古い分もファイルから読む: まず画面と同じ`messagePage`を最古まで戻ってカーソルだけを残し、次に古いページから順に返す（メモリはページ単位）。本文も1行ずつ送る。ページが戻らなくなった時は途中の分を全件として渡さず失敗する。

membership-cleanupの対象Bot画像prepare/drain/opaque lease/cancelと初回readRemovalStates providerは[保存画像の削除境界](delivery.md#対象bot削除の保存境界)、RoomRegistryのclaimDue/skipDueは[予定の消化保存](rooms.md#部屋予定の消化保存)を正本とする。両方とも同じ親実体を保持し、membersは公開窓口だけを呼ぶ。

HTTPの機能固有handlerは`http-conversation-api.mjs`（Bot履歴/投稿/queue、export、SSE/保存画像）。queueの`running`行へ作業中の言葉`workingWord`を付ける契約は[working-word.md](working-word.md)が正本、`http-room-api.mjs`、`http-delivery-api.mjs`に置く。MCPの会話/部屋toolは`mcp-conversation-tools.mjs`のconversationTools/callConversationToolにschema・説明・処理をまとめる。部屋予定のMCP schema/handlerはmembersが持ち、room-accessを使う。

**画像の上限（100 MiB）**: 画像（`image`/`images`の path・data、リモート席の path、転送で複製する画像、保存済み画像の読取り）は1枚100 MiB（104,857,600 bytes）まで。Ownerの裁定（2026-12-13）で、先にあった4 MiBの受付拒否（PR #4205）は取り消した。超える画像は保存前に`IMAGE_FILE_TOO_LARGE`で呼び手へ返し、何も保存・配送しない。画像でないファイルは従来どおり1つ20 MiB（[forward.md](forward.md)）。上限は`MessageAssets`の1つの定数で、受付と読取りで同じ。Aitermの画像上限（`ACP_IMAGE_MAX_BYTES`）は実行担当が同じ100 MiBへ合わせる。web/appの送信本文（JSON）の予算`MESSAGE_MAX_BYTES`は、base64にした100 MiB画像（139,810,136文字）＋JSONの枠4 MiB＝143,810,136 bytes（約137.1 MiB。`message-assets.mjs`の`MESSAGE_MAX_BYTES`1つで、`http-messages.mjs`が再公開）。base64の`data`画像は100 MiBで約133.3 MiB（104,857,600 bytes→139,810,136文字）になり、この予算に収まるので、100 MiBちょうどまで`MessageAssets`へ届き、1 byte超えは本文の大きさで断られず`IMAGE_FILE_TOO_LARGE`になる。この予算は、body側の入口（`conversation-input.mjs`の1本あたり上限と、`conversation-channel.mjs`が`createModuleStreams`へ渡す`maxBody`）も同じ値にそろえる。`module-streams.mjs`の既定`MAX_BODY`（96 MiB）は、usage・diagnosticsなど他の利用者のためそのまま。BellTeam自身の本文予算とは別に、外部のCloudflare無料プランのプロキシは本文100 MB（104,857,600 bytes）までしか通さない（BellTeamの設定ではない）。その経路では約75 MiB超の`data`画像が届く前に断られるので、大きい画像は`path`（リモート席/Bot席）で渡す。

保存画像GETの関数接続・DFD・FileHandleの所有と終端は[保存画像GETの読取り寿命](delivery.md#保存画像getの読取り寿命)を正本とする。

`createMessageViews`は任意`ownerSecretGuide({requestId,botId,roomId}) -> Promise<null|{url:string}>`を受け、選択済みBot/roomページの秘密カードだけへ`secret_request.ownerGuide.url`を複製して付ける。RootがOwner向けHTTPにだけusageの同一getterを渡し、internalはnullとする。URL取得失敗はカードを保持。索引/元row/本文/一般export/recent/receipt/通知/SSE payloadは変えない。usageのrun・許可/停止/期限・公式origin検証とWebの固定文言/URL再検証は各担当。具体順序は[履歴表示図](flow.md#履歴を画面へ戻す)を正本とする。

共通MCP入口がtool存在・引数キー・呼出席の存在・台帳refreshを確認してから専用handlerへ渡す。部屋台帳(`rooms.refresh`)は、部屋定義を読む道具（`get_room/create_room/update_room/delete_room/invite_to_room/leave_room/list_room_messages`）の呼出しの前だけ入口が行う。`list_rooms`はhandlerが自分でrefreshし、`sendmessage`は`RoomMessenger`が配送前にrefreshする。部屋を読まない道具（記憶・Lattice・BugHub・予定など）は部屋台帳を触らない（2026-12-17 C9: 全道具の前refreshは部屋を読まない呼出しにも毎回かかっていた。部屋を読む道具の鮮度は変えない）。handlerの入力は`{name,args,from,registry,messenger,store,rooms,roomMessenger,deliverMessage,deliverRoomMessage,listQueued}`。内部HTTPへの配送窓口を注入した場合はその窓口を優先する。avatar本文を返却から外す表現処理と認証・共通エラーは統合が持つ。`mcp-tools.mjs`からの既存resolveBotImagePath exportは維持する。`resolveBotImagePath`のGrok session保存先の読取りは第三者製品への非公式な依存で、機能・DFDは[flow](flow.md#第三者grok-cliへの非公式な依存)を正本とする。

`conversation-services.mjs:createConversationServices`は`{root,bots,transport,notifications,aiControl,settings,seatRuntime?,readRemovalStates?}`を受け、同じstore/assets/messenger実体とinitializeを返す。構築時からassetsの初回削除状態読取が始まる。共通組立ては初期案内のinitialize後にこのinitializeを呼び、assets復元完了後にselfTurns/seatTurns/rooms/roomMessengerを受け取る。factoryの構築だけでHTTPやtimerを起動しない。start/stop順はapplication-runtimeが登録する。

## 保存と実行結果の変換

```mermaid
flowchart TD
  Transport["実行担当の公開callback<br/>status / interim / answer / turn-end"] --> Messenger["Messenger<br/>配送ID・配送先へ対応付け"]
  Messenger --> Fields["deliveryFailureFields<br/>許可した失敗fieldだけへ変換"]
  Fields --> Direct["ConversationWriter<br/>直接JSONLへ追記後に通知"]
  Direct --> FanIn["RoomFanIn<br/>メンバーの行を所属する部屋の統合ログへ追記"]
  FanIn --> Room["RoomRegistry.appendEntries<br/>rooms/ID/timeline.jsonl"]
  Messenger --> Answer["回答所有・明示返信の照合"]
  Answer --> Direct
  Self["SelfTurns / TurnReports / SeatTurnsの表示callback"] --> Direct
  Direct --> Index["ConversationStore / RoomTimeline<br/>保存記録から表示用に読む（部屋は統合ログ一本）<br/>interim-word(kind=answer)はkind=message/incoming"]
  Room --> Index
  Index --> HTTP["履歴 / ページ / export"]
  Index --> SSE["変更topic / 対象ID"]
```

[受付後の追跡中断](delivery.md#受付済みの追跡中断)は任意deliveryTrackingとして公開し、元failedと受付済み/完了不明の根拠を分ける。

`ConversationWriter`だけが直接JSONLのappend/配送状態/途中経過を実装する。Messengerはwriterを継承してappend系の互換窓口を保つ。既callerがappendを差し替えた場合も状態/途中経過の保存を同じ窓口へ通す。直接/部屋のmcp_errorとnative_launchは同fileのdeliveryFailureFieldsで変換し、任意例外本文やnative内部情報を新しい保存fieldへ流さない。失敗/停止の結論はtransportが渡した値を保ち、会話側で成功へ変えない。

利用者の回答保存はMessenger.recordUserReplyが持つ。ターンの空でない最終回答は必ず返信として保存する。ターン中にBotがOwnerへ送った行（sendmessage target=user、規範承認の通知など）は別の発言で、最終回答の代わりにしない（a148）。差し込み・空回答の既契約を維持する。通知で始まったターンの最終回答はOwner画面用のinterim-word(kind=answer)として残し、送信元や部屋への新投稿にしない。表示projectionではこの最終回答をkind=message/direction=incomingの返信として返し、途中経過のkind=interimと分ける。Web/Apple/Windowsの返信表示・一覧の最新・並び順・Windows通知は開始元に関係なく同じ返信として扱う。保存記録・配送・push通知・送信元/部屋への投稿は変えない。SelfTurnsの重複抑止とcursorの順序は[自主回答の図](observation.md)に従う。

| 所有データ | writer / 読取 |
| --- | --- |
| logs/direct-messages.jsonl | ConversationWriter / ConversationStore |
| rooms/id/room.json、timeline.jsonl（統合ログ） | RoomRegistry / RoomRegistry・RoomTimeline（書き手はRoomFanInだけ） |
| rooms/id/timeline.index.json（索引の控え、真実ではない） | RoomTimeline / RoomTimeline |
| 保存画像のowner別領域 | MessageAssets.save/saveAll/open。席path読取はruntimeの公開窓口。ownerは送り主のBot ID／`user`。送り主が`scheduler`（show_image等）のときは宛先Botをownerにする（`state/bots/scheduler`を作らない。旧BotRegistryはstate/bots配下の全BOT_ID名dirをBotとして読み、bot.json無しでENOENTになる）。読取は記録のdescriptorの`owner`をそのまま使う |
| logs/self-turns.json | SelfTurns。cursor/seen/pendingはこの機能が持つ |
| rooms/id/schedule.json | 親RoomRegistryが唯一writer。membersの予定定義を使い、targets/command拒否/資格とclaim/skip消化保存はconversation |

RoomRegistryのlist/set/remove/mark/read/write予定窓口、schedule-definitionのnormalizeSchedule/scheduleDocument、schedule-mutationsのmutateSchedules/nextScheduleRevision/scheduleRevisionは維持する。保存済みfailed配送の明示closeは元配送の状態を変更しない。新会話の復旧は旧配送の成功証明にしない。

## 変更の範囲と検証

初回分離ではMCPの説明/schema/handler、HTTPの会話handler、writer/失敗変換、会話callbackの組立てを専用fileへ移した。初回共有差分はmcp-tools/http-bot-api/http-application-api/application-servicesの登録・呼出で、統合担当が取り込む。公開HTTP経路/status/JSON、MCP入力schema、JSONLの形式、実行callbackの意味と初期化順は保つ。各機能の内部変更はこれらの登録を再編集せず行える。共用mcp-schemaの構文補助とHTTPの認証/dispatchは統合が持つ。

直接境界の確認先はconversation-module、messenger、mcp-tools/seat-mcp、room-messenger/routing/registry、delivery-recovery、call-bridge-server、message-assets、conversation-store/export、http-server/events、server-history-performance、self-turns/turn-reports、application-runtime、launch-action-required、execution-source。全試験と実席操作を定型の完了条件に加えない。

SelfTurnsの変更検知はThroughline公開observer-checkと既observer-readを使用する。project/checkToken/read cursor/seen/pendingと保存/取消の正本は[自主回答の図](observation.md)。席側runtimeの旧DB/WAL署名窓口もruntime担当の差分で除去し、consumerと同時結合した。Throughline内部のsource解析は製品が所有する。
