# delivery — 会話・履歴

[担当と公開契約](README.md) / [全体図](../diagrams/README.md)。章を旧詳細図から移管した。

## 入口が違っても、受付と終了は別の時点

```mermaid
flowchart TD
  Entry["直接会話・通話・部屋の投稿"] --> Prepare["会話側で検証<br/>本文と画像を保存"]
  Prepare --> Job["配送jobを登録"]
  Job --> Gate["停止と設定変更の完了を待つ<br/>受付条件を再確認"]
  Gate --> Order["同じBotへの送信順序を守る"]
  Order --> Native["Aitermへ入力を要求"]
  Native --> Receipt["返却された受付をjobへ結ぶ<br/>停止結果と照合"]
  Receipt --> Owner["観測者と回答担当を決める"]
  Owner --> Status["runningを記録<br/>停止条件を再確認"]
  Status --> Accepted["受付Promiseを返す"]
  Accepted --> Wait["背景でターン終了を追う"]
  Wait -->|"実追跡故障・受付根拠あり"| Tracking["failedと受付済み/完了不明を別々に保存"]
  Tracking --> Projection["直接item / 部屋の宛先別deliveryTracking"]
  Wait --> Result["担当する回答と配送結果を記録"]
  Result --> Cleanup["一時画像とjobを片付ける"]
```

| 入口/caller | 会話側の実関数 | 受付後の仕事と失敗の返し先 |
| --- | --- | --- |
| HTTPの利用者送信・初期会話 | `prepareUserTurn → startUserTurn → enqueueUserTurn` | 利用者発言を先に保存。`completion.accepted`だけをHTTPへ返し、背景の`finishUserTurn`が回答を保存。後の失敗は状態記録とstderrであり、返却済みHTTPを変更しない |
| 完了まで必要なcaller | `userTurn` | 同じ準備後、completionと回答保存まで待つ。受付だけのAPIへ置換しない |
| MCP/内部HTTPのBot間送信・予定 | `sendmessage → notificationCallbacks → transport.notify` | direct記録を先に保存。通知の最終回答は送信元へ自動返信せず、宛先BotとOwnerの会話へ表示 |
| 通話bridge | `receiveCallBridge` | call session/event/seqを記録。失敗時も元記録を残しfailed/stoppedを追記。通話の戻り先は保存metadataで指定 |
| BotからOwnerへの送信 | `sendmessage`のtarget=user分岐 | native処理なし。画像はこの入口の一枚契約、直接記録と通知で完了 |
| Ownerの返信（任意`reply_to`） | `prepareUserTurn`/`receive`が原本を同じ会話から引いて引用snapshotを行に保存し、`userEnvelope`が同じsnapshotから本文へ足す。部屋の投稿はこの直接送信を宛先ごとに行う | 原本が無くても受付する。契約・図は[reply.md](reply.md) |
| 部屋 | `RoomMessenger.sendroommessage` | 宛先を選び、宛先ごとに通常の直接送信。部屋には何も保存しない（統合ログは各メンバーの行の書込みで増える）。下図へ |

`recordUserReply`は、そのターンの空でない最終回答を新しい返信として一度保存する。ターン中にBotがOwnerへ送った行（`sendmessage` target=user、規範承認の通知）は独立した発言で、最終回答を置き換えない。以前の「明示返信を優先」はsend_user_message廃止（a116）で根拠を失い、承認通知が最終回答を消していた（a148、Z26 lab）。空回答を新しい発言にしない。この処理は通知の単なる表示callbackとは責務が違う。

### members予定から配送への既受付lease

```mermaid
flowchart LR
  Scheduler["親scheduler: 同membersLeaseでclaim成功"] --> Messenger["sendmessage(input, {membersLease})"]
  Scheduler --> Room["sendroommessage(input)"]
  Room --> Messenger
  Messenger --> Fresh["bots.refresh({membersLease}) / 同既受付profiles.read"]
  Messenger --> Notify
  Notify --> Execution["execution: live lease検証・既受付の継続"]
```

第2内部引数の`membersLease`だけを呼出時に捕捉し、同じ参照をnotify optionsへ渡す。部屋の投稿は宛先ごとの通常の直接送信になるので、同じ規則に従う。入力本文/会話record/queue/通知文/返却へleaseを保存せず、第1引数の同名fieldから権限を作らない。第2引数省略時は従来のoptionsを保つ。leaseの実在/世代/相関と継続・終端はexecution/runtimeが検証し、会話はclone/再入場/finish/再送を行わない。既全体停止のadmitWork/requireAccessも維持する。ユーザーturn/過去配送の再開/通話の意味をこの予定接点で拡張しない。

配送前のBot台帳refreshにも同じ`{membersLease}`を渡す。integration facadeは同live leaseのfresh profiles.readとしてchannelへ継承し、新root入場/finishを追加しない。context無しrefreshは通常の新rootで、交換中は503。pure projectionを本人性の代用にせず、既受付の名前解決は捕捉identity/親projectionで継続する。RoomRegistryのrefreshは同じ親台帳の読取のまま。

## 会話の保存画像と、nativeへ渡す一時画像を分ける

`prepareUserTurn/sendmessage → MessageAssets.save/saveAll`は画像の実bytesを確認し、ownerごとの保存領域へ0600/wxで作る。`directory`はOwner画像とBot画像を別の保存先へ置く。`readImageBytes/detectMime`はサイズ/形式を検証し、HTTP読取は`open`からstreamを返す。席由来のpath読取はSeatRuntimeの窓口を使う。

`saveAll`は順番に保存するため、後の画像失敗でも先の保存が残り得る。一括rollbackの保証はない。これとtransportのdata→一時file・finally削除は別の寿命である。WebのBlob URLとも共通の削除関数へ統合しない。実装：[message-assets.mjs](../../../../src/message-assets.mjs)、[Webの画像所有](../../web-management-details.md)。

### 保存画像GETの読取り寿命

```mermaid
flowchart LR
  Assembly["conversation-assembly: assets.openを親readerへ接続"] --> Caller["http-application-api.createApplicationApi"]
  Caller --> HTTP["createConversationAssetsApi / GET message-images"]
  HTTP --> Open["createConversationAssetReader / openConversationAsset: owner/file検証・O_NOFOLLOW・stat"]
  Open --> Stream["FileHandle.createReadStream / autoClose: true"]
  Stream --> Active{"responseは未終了か"}
  Active -->|"destroyed / writableEnded"| Destroy
  Active -->|"未終了"| Pipeline["stream.pipeline: sourceとresponseの終了を接続"]
  Pipeline --> Response["HTTP response / 画像bytes"]
  Response -->|"途中close・error"| Destroy["未完了sourceをdestroy"]
  Destroy --> Closed["stream close / FileHandleを閉じる"]
  Stream -->|"正常EOF"| Closed
  Pipeline -->|"read error"| Closed
```

| DFD接点 | データと所有 | 終端 |
| --- | --- | --- |
| client → handler → `assets.open` | 本体は`createConversationAssetReader`へ接続。同じ`{mime,size,stream}`契約の`MessageAssets.open`は親直接読取用。URLのowner/fileを検証し、保存画像を読み取る。開いたFileHandleは返却streamが所有 | open/stat失敗はopen内でcloseし、既存HTTPエラーへ返す |
| 保存領域 → stream → pipeline → response → client | MIME/sizeを応答header、画像bytesを本文へ渡す。handlerがsourceとresponseの寿命を接続 | 正常finishはEOF/autoClose、途中close/errorはpipelineが未完了streamをdestroyしてautoClose。読取り失敗はresponseも破棄し、送信済みheaderへJSONを追記しない |

`assets.open`待機中にresponseが閉じた/終了した場合は、取得後にstreamを破棄し、既終了responseへpipeしない。Node26のpipelineは終了済みresponseに同期例外`ERR_STREAM_UNABLE_TO_PIPE`を投げるため、この分岐がFileHandleの解放を保証する。未終了responseはpipeline完了callbackで転送エラーを受け取り、未処理errorとして本体へ流さない。成功時のURL/headers/bytesと保存領域は維持する。機能固有の実装は[http-conversation-api.mjs](../../../../src/http-conversation-api.mjs)と[親reader](../../../../src/conversation-assets.mjs)、試験は[HTTP画像streamの終端](../../../../test/http-conversation-assets.test.mjs)。試験は本体と同じ親readerを使用する。終端はstream層の契約で確認し、ServerResponseの実socket切断は未検証。

### 対象Bot削除の保存境界

```mermaid
flowchart TD
  Restore["members公開readRemovalStates / removals.read"] --> Ready["MessageAssets.initialize: 既receipt/退役Bot gate復元"]
  Ready --> Admission["Bot save/saveAll受付 / 対象gate検査"]
  Admission --> Accepted["readImageから最終writeまで同ownerの進行保存"]
  Prepare["prepareBotAssetRemoval(botId)"] --> Closed["対象新保存を先に拒否 / 他Bot・user継続"]
  Closed --> Drain["既受付保存を全てsettleまでdrain"]
  Accepted --> Drain
  Drain --> Lease["Bot/gate世代に束縛したopaque lease"]
  Lease --> Rename["members: receipt / 退役rename / cleanup"]
  Lease --> Cancel["同per-Bot直列fresh active/no intent/no retired判定"]
  Cancel --> Same["cancelBotAssetRemoval: 同leaseだけ早期開放"]
```

factory option `readRemovalStates: () => Promise<{removals:[{botId:string,active:boolean,hasIntent:true,retired:boolean}]}>`をmembers facadeへ接続する。省略時も`bots.readRemovalStates()`を呼び、空一覧へ失敗を丸めない。構築時に一度読取りを開始し、`assets.initialize(): Promise<void>`とconversation.initializeが復元完了を待つ。初回読取前/失敗時はBot画像を受付せず、userは継続。restoreは既receipt/退役の読取結果だけでgateを閉じ、新しいtombstoneや削除副作用を作らない。active+retired/不正DTOは失敗。親の同じMessageAssetsをmodule交換で保持し、復元を繰り返して開けない。

`prepareBotAssetRemoval(botId): Promise<string>`は新保存を同期的に閉じ、save/saveAllのreadImage前から最終write/failureまで待つ。同じgateのprepareは同じleaseへ合流する。`cancelBotAssetRemoval(botId,lease,{active,hasIntent,retired}): boolean`は同leaseと厳密なtrue/false/falseだけで開放する。判定はmembersの同per-Bot直列化内の専用fresh判定から渡し、read一覧の不在を許可へ変換しない。旧lease/不明/receipt残存/rename済みでは開けない。削除失敗の結論、既receiptの寿命とcleanupはmembersが所有する。

## 部屋の投稿は宛先を選んで通常の直接送信にする（ルームv2）

```mermaid
flowchart TD
  Post["room.post (Owner / 予定)"] --> Check["部屋・送信者・本文・modeを検証<br/>全体停止ならここで止める"]
  Check --> Mode{"mode"}
  Mode -->|default| D["room.defaultBotId"]
  Mode -->|member| M["targetBotId / targets (部屋のメンバーだけ)"]
  Mode -->|all| A["memberIds全員"]
  Mode -->|auto| J["room-routing: Jev(役割が一人に決まる時だけ)<br/>曖昧・低確信・エラー・OFF → defaultBotId"]
  D --> Send["宛先ごとに通常の直接送信"]
  M --> Send
  A --> Send
  J --> Send
  Send --> Result["{ok, mode, recipients, routedBy, deliveries, failed?}"]
```

| 段階 | caller/実関数 | 保存と失敗 |
| --- | --- | --- |
| 検証 | `RoomMessenger.sendroommessage` | 部屋なし404、Bot投稿は`ROOM_SENDER_INVALID`、本文が文字列でなければ`MESSAGE_REQUIRED`、modeが不正/memberで宛先なしは`ROOM_MODE_INVALID`、メンバー外は`ROOM_TARGET_INVALID`、メンバー無しは409 `ROOM_NO_RECIPIENT`。旧`kind`/`schedule`は受けて無視する（予定投稿の廃止まで） |
| 宛先 | 同上 | 省略は`default`（旧`targets`は`member`）。`auto`は自動選択が無効でも既定の宛先へ送る（止めない） |
| 送信 | 親の`sendroommessage`（Ownerは宛先ごとに親の`DurableMessageReceipts.enqueueUserTurn`、予定は子の`room.post`→`sendmessage`） | Ownerの宛先は直接チャットと同じ耐久受領（画像・返信・転送・ファイルも同じ検証）。宛先ごとに独立。2件以上なら同じ`roomSend`の印を各受領へ渡す（[rooms.md](rooms.md#一回の送信は一行owner決定-k-vrq7g22026-12-31設計)）。一部の失敗は`failed`に残し、全員失敗の時だけ最初の拒否を返す。席が使用中・ログイン待ちでも受領は`queued`のまま（`failed`にしない） |
| 選定 | `chooseRoomMember` | 問いは「担当が一人に決まるか」と「誰の役割か」の二つだけ。決まらない/確信0.6未満/不正な答え/HTTPや例外/キー無し/メンバー一人は`jev-fallback` |

部屋専用の返信担当・silent・routing状態・部屋ごとの配送状態行は無い。各宛先の配送結果は、その宛先の通常の会話の配送状態である。

### Ownerの部屋投稿は親の耐久受領へ通す（BOT_AWAITING_USER、2026-12-20）

原因（Enikk、トロニー再確認）: Ownerの部屋投稿は子の `userPost('user.post')` → 子の`messenger.userTurn`を通り、耐久受領が無かった。席が使用中（`BOT_AWAITING_USER` / `SEAT_TURN_RUNNING`、`not_started`）で断ると、execution が `failed` を書き、`queued`へ戻す持ち主が無く、行は配達失敗のまま残った（Marianへの01:04:21 JSTの投稿）。直接チャットの`user.post`は親の受領を通るので戻る。契約: Ownerのメッセージは、直接でも部屋でも、席が使用中という理由では`failed`にしない。`queued`のまま、実行中のターンの後、Body交換をまたいで届ける。

```mermaid
flowchart LR
  Http["POST /api/rooms/:id/messages (Owner)"] --> Facade["親 roomMessenger.sendroommessage (directMessages.messenger を持つ層)"]
  Facade -->|"from=scheduler"| Old["子 room.post (従来どおり)"]
  Facade -->|"from=user"| Route["子 room.route: 検証・宛先・Jev (保存も送信もしない)"]
  Route --> Each["宛先ごと: directMessages.messenger.enqueueUserTurn (executionSource捕捉)"]
  Each --> Rcpt["DurableMessageReceipts.receive: 同ID direct JSONL queued + fsync"]
  Rcpt --> Drain["drainTarget → dispatch (既存)"]
  Drain -->|"BOT_AWAITING_USER not_started"| Wait["queued のまま; awaiting[target]; 失敗行0"]
  Wait -->|"席のqueue change / 60秒 / Body swap後の起動"| Drain
  Facade --> Result["postResult(route, 受領結果) = {ok, room, id, mode, recipients, routedBy, deliveries, failed?}"]
```

| 口 | 所有者 | 入力 → 出力・状態 | 失敗 |
| --- | --- | --- | --- |
| 子 `room.route`（新・Ownerのみ。入力は`from`/`room`/`message`/`mode`/`targetBotId`/`targets`。`images`/`files`は持たない） | N102（`RoomMessenger.route`） | 検証・宛先選定（Jev含む）だけ行う → `{room, mode, recipients, routedBy}`。行も送信も作らない | `room.post`と同じコード（`ROOM_NOT_FOUND`等）。AI全体停止では止めない（直接投稿と同じく`queued`で受け、再開後に配送）。`auto`のJevは`usage.routing.read`を使うので、`conversation-ipc.mjs`の許可（モリー）に`room.route`が要る |
| `postResult(route, results)`（`room-messenger.mjs`の公開関数） | N102 | 宛先ごとの受領結果の配列 → `room.post`と同じ形の返却。`id`は最初に保存できた宛先の`<botId>:<delivery_id>` | 全員失敗の時だけ最初の拒否を投げる（従来どおり） |
| 親 `sendroommessage`（Ownerの経路） | モリー（親の組立） | `route`の後、宛先ごとに既存の`messenger.enqueueUserTurn({target,message,images,replyTo,replyQuote,forward,share,files})`（`capture('user.post')`を含む）→ `postResult`。予定は従来の子`room.post` | 受領保存失敗はその宛先の`failed`。受領は`delivery:'queued'`（`running`を捏造しない） |
| execution の断り（キロ） | キロ | `turn`/`notify`/`submit`の新オプション`durableReceipt`（既定false）。trueの時、`BOT_AWAITING_USER`（`not_started`、入力0）は`onStatus`を一度も呼ばず、同じエラーを投げる（`failed`行・通知・起票0。`BOT_RATE_LIMIT_WAIT`と同じ早期脱出）。親の`dispatch()`のoptionsへ`durableReceipt: true`を足すのはモリー | オプション無し（他の`notify`・resume等）は従来どおり一時的な`failed`。席のターン終了の`emitQueue`は変わらない（branch `kilo/i2-awaiting-durable` 564862c2） |

状態×事象（宛先ごとの受領。既存の[親安定の耐久受領](durable-receipt.md#a-seat-awaiting-its-user-a413-bughub-7681-follow-up-trony-2026-11-18)と同じ表）:

| 状態 \ 事象 | 席が`BOT_AWAITING_USER` | 席のターン終了（queue change）/ 60秒 | Body交換・再起動 | 宛先Bot削除 | 受理（accepted） |
| --- | --- | --- | --- | --- | --- |
| queued | queued（`awaiting`で60秒skip、失敗行0） | drain → dispatching | queued のまま。起動後の最初のdrainで再送 | `BOT_NOT_FOUND`で`failed`を一度 | — |
| dispatching | queued（not_started） | — | unknown相当（自動再入力0。既存規則） | failed（一度） | running / steered |
| running | — | — | 既存の追跡不明の規則 | — | — |

Self-exit: 席のqueue change、60秒の再確認、受理、終端状態、宛先削除のどれかで`awaiting`は消える。席が開いたままのダイアログ・ログイン待ちは、受領が`queued`のまま「待ち」として見え、1分に1回だけ断られる。守るもの（named protection）は、入力の二重送信（unknownは再送しない）だけ。

Not done: 予定の部屋投稿（`scheduler`）は従来の子の経路のまま（Ownerの文ではない）。

## Saved image and call delivery recovery

The owner-only `delivery.resume` and `delivery.closeLaunch` entries use the saved failed or unknown row and expected target launch. Content type and sender category do not determine recoverability: image, user, scheduler and call rows use the same saved-ID lookup. Authentication and actor capture stay in the parent; bridge peers gain no recovery authority. A missing row, any other status, or a missing target remains invalid. Resume is an explicit owner operation: it may send the saved input again even when execution cannot prove whether the earlier send was issued. With no execution bridge, an explicit resume dispatches the saved input through ordinary notify; that does not prove the earlier send was never issued. Legacy adapters retain their own execution-owned checks; conversation does not make those checks a universal no-replay precondition. The concrete parent receipt handling for this path is part of the execution integration contract.

```mermaid
flowchart LR
  Owner[Authenticated owner / saved delivery ID and expected launch] --> Row[Messenger: original failed or unknown row and current target]
  Row --> Close[closeDeliveryLaunch: same-ID execution close / no input or asset read]
  Row --> Assets[resumeDelivery: load original saved image bytes]
  Assets --> Reconcile[Execution: original request and expected generation]
  Reconcile --> Notify[Normal notify / same delivery ID / saved envelope and call metadata]
  Notify --> Status[Original row status and existing callbacks]
  Close --> Original[Original failed or unknown row retained]
```

| Function / DFD edge | Ownership and contract |
| --- | --- |
| `resumableDelivery` → saved row | Conversation selects the original failed or unknown row and existing target. Keep the blanket content-type and sender-category exclusions absent; the persisted sender is not a new caller-supplied identity. |
| Saved assets → `resumeDelivery` → execution | Load `image_assets` or the legacy `image_asset` through the existing bounded no-follow reader, before reconciliation. Pass `{mime,data}` bytes, never a private saved path. A record claiming an attachment without any saved reference is incomplete input (`IMAGE_ASSET_NOT_FOUND`); never silently omit it. Existing filesystem errors remain input-read failures. Future legacy Bot-to-Bot sends save their attachments as well; the ordinary durable parent receipt already does so. |
| Saved call metadata → `callEnvelope` / `queue.call` | Keep the original session/event/seq, sender label and `call_reply_required`. Initial call receipt and recovery use the same envelope builder. Earlier rows without `call_reply_required` retain the previous default of requesting a reply. |
| Reconcile → notify | Keep the existing closed effect wire and opaque recovery handle. Explicit owner recovery dispatches the original saved input through ordinary notify; this can retype an earlier input whose outcome is unknown. Without a bridge, execution returns a truthy `ordinary` value with the original reservation request and requested launch binding, so the existing parent target check succeeds. The engine consumes that value as ordinary dispatch, without installing it as a legacy execution request. This is Kiro's execution contract; it requires no parent migration. Do not require proof that the earlier input was never issued. Legacy adapter-specific checks remain execution-owned. |
| `closeDeliveryLaunch` → execution | Do not read, resend or reconstruct attachments. Closing the matching launch retains the original failed/unknown history and original ID. |

No new retry limit, queue, watcher, guard or stored schema is introduced. Image references and `call_reply_required` are existing optional fields. Missing source bytes cannot be reconstructed from an old image flag; that is missing required input, not a reason to exclude all image deliveries. The changed Messenger executes in the conversation child and is in the existing signed conversation archive. The existing parent HTTP/facade/effect signatures remain unchanged; activate the conversation module together with Kiro's compatible execution module through the normal signed module-update path. Source adoption and archive membership alone do not prove production activation.

## 受付済みの追跡中断

executionの[待機契約](../execution/wait-contract.md)が既onStatus(status,error)の第3引数へ渡す既知3値を、直接user/Bot/通話/復旧と部屋で同じ意味のまま転送する。delivery-tracking.mjsはfailedかつschema=bellteam.delivery-tracking.v1/admission=accepted/completion=unknownだけを固定3値へ作り直す。余分なfieldと任意error本文は保存しない。

保存JSONLの任意delivery_trackingは、直接ではConversationWriter、部屋はメンバーの通常の行を統合ログへ写すので同じ。ConversationStoreは同配送の最新statusと根拠を一緒に選び、後続statusで古い根拠を残さない。公開HTTPページ/MCP履歴の直接item.deliveryTrackingへ返す（部屋の行も同じ項目）。入力schema・URL/status・SSEのtopic/対象ID・既failed/stopped値は変えない。過去のfield無しfailedへ根拠を後付けしない。

表示は直接『受付済み・完了未確認』。部屋のrouting失敗/根拠なしfailedを優先し、それ以外に根拠付きfailedがある場合『完了未確認の宛先あり』とし、混在する他宛先の受付/成功を補完しない。Web/Apple/Windows各担当が表示する。未知/不正tupleでは従来の表示を保つ。

検証はconversation-tracking.test.mjs。実executionの人工wait故障→Messenger→JSONL→Store、user/通知/部屋callback、HTTPページとMCP投影、後続状態/不正任意fieldを確認する。test/fixtures/delivery-tracking-wire.jsonは保存経路から得た直接/混在部屋の公開ページと一致を固定する。native/実席・実DB・本番の受入を代用しない。


## D1: closed delivery failure reason

Conversation owner: N102. Observation/configuration/launch/send, callback-before-acceptance-rejection ordering and the single integrated writer/readback case: Kiro. Web wording: Admi. Root's final amendment supersedes the earlier refusal-only proposal; no uncertainty gate or new refusal state is introduced here.

| Function | Input / output and ownership | Failure rule |
| --- | --- | --- |
| Existing deliveryFailureFields | Runtime error → optional stored delivery_error:{code} | Fixed codes: BOT_OBSERVATION_FAILED, BOT_CONFIGURATION_FAILED, BOT_LAUNCH_FAILED, BOT_SEND_FAILED, BOT_DELIVERY_FAILED (fallback), FORK_UNAVAILABLE (fork refused before accept; its `reason` token stays on the callback error) and FORK_FAILED (fork failed after accept). A fork code is never coerced to BOT_DELIVERY_FAILED (GF-04). BOT_SESSION_UNCONFIRMED remains legacy-compatible display data. Never copy message/stack or infer no-input proof from a code |
| Callback/channel and direct-log validators | Existing delivery.status error and channel error → same closed optional delivery_error | Allow these fixed callback codes and validate the nested code-only tuple. Reject unknown/extra nested fields. Preserve same delivery ID, outcome and delivery_tracking |
| ConversationStore | Latest same-ID status → direct item.delivery_error (a room shows the member's row as written to the unified log) | Expose only failed plus the canonical code. A later status clears an old reason |

Data flow: Kiro's actual observation/configuration/launch/send failure → existing failure callback → callback normalization and existing same-generation channel when used → shared deliveryFailureFields → existing direct/room status JSONL at original ID → latest-status selection → closed delivery_error on existing history/UI. Kiro saves the callback before rejecting acceptance. Accepted-but-unknown remains existing deliveryTracking and never becomes proof of no input. No queue, replay, HTTP route, schema family or lifecycle action is added.

Only a new pure normalization/closed-validator assertion runs locally. Kiro's assigned unit covers the full writer/readback once; old tests, peer artifact comparisons and duplicate integrated cases are omitted.

## Steered input stays delivered (Trony ruling 2026-11-12)

An input taken into a running turn ends with final status `delivered`. Its record gains an additive `steered: true`. Execution owner: Kiro. Conversation owner: N102. No client change.

| Function | Input / output | Rule |
| --- | --- | --- |
| `delivery.status` callback params (`callbacks.mjs` validate/normalize) | `{delivery, error, tracking, steered?}` | `steered` is optional, only `true`, and only with `delivery:'delivered'`; anything else is refused. Absent means not steered. Normalize keeps it only as `true` |
| `native.mjs` → `onStatus(delivery, error, tracking, {steered})` | Fourth argument present only when steered | Every pass-through (`messenger` notificationCallbacks and fork onStatus, `direct-receipt-assembly`, `durable-message-receipts`, `room-messenger`) forwards it unchanged |
| `ConversationWriter.appendDeliveryStatus` | Existing `bellteam.delivery-status.v1` row + optional `steered: true` | Written only with `delivered`. Same schema names; old rows simply lack the key. `direct-log-record.mjs` accepts it under the same rule |
| `ConversationStore` | Latest same-ID status → direct item `steered: true` | Exposed only while the latest status is `delivered` with the key; a later status clears it. `list_messages` and history pages use these items |

Deployment order: the conversation module child accepts the key before any body forwards it. A body built from this source normalizes the callback and validates `direct.log.append` in the parent, so it must not go live before a conversation module from the same or a later source. An older body drops the key in normalize, and nothing changes. Kiro's execution may go live first: today's normalize drops the key.

## Images between the Owner and a remote seat (a521-remote-seat-images)

Reported by Rapi (remote seat on a Mac), 2026-11-22. Trony asked that an image travels both ways between the Owner and every seat, local or remote, on every OS and harness. Conversation owner: N102. Moving bytes to and from a terminal belongs to Aiterm (Elegg, `terminal-bound` calls); the Aiterm client call is execution's (Kiro); the parent effect wiring is Molly's. Nothing here changes a message, a tool argument or an app: `image` stays a path in `sendmessage`, the Owner still sends `images[{mime,data}]`, rows stay `image: true` with `image_assets`.

Two defects, two owners of the fix:

| Direction | Today | Cause | Fix |
| --- | --- | --- | --- |
| Owner → remote seat | 配達失敗, text lost too | Text and image travel in one `pty_send`; Aiterm refuses `image` for a terminal session (`REMOTE_IMAGE_UNSUPPORTED`, nothing typed), execution rethrows it as `BOT_IMAGE_UNSUPPORTED` and the receipt ends `failed` (a463). It protects no data and the text alone could be delivered, so it is a give-up guard (common rule `guards.remove-unnamed`). | Execution resends the same turn once without `image`, with one note line, until Aiterm lifts the refusal (task `a521-exec-image-fallback`, Kiro). Aiterm uploads the saved image to the terminal's temp folder and attaches it there, as for a local seat (task `a521-aiterm-remote-image`, Elegg). Conversation sends the same `{mime,data}` bytes as today; nothing changes in the saved record. |
| Remote seat → Owner | `IMAGE_FILE_NOT_FOUND` | `callConversationTool` resolves the `image` path on the body (`resolveBotImagePath`) and `readImageBytes` opens it on the container's disk; a Mac path is not there. | A caller that is a remote seat (`isRemoteBot(bot)`: `terminalId` and `projectRoot`) names a path on its own terminal. the three conversation tools (`sendmessage`, `sendroommessage`, `respond_to_room`) skip `resolveBotImagePath` for such a caller and keep the path as given (the terminal's own form; a Windows `C:\x.png` is not absolute on the body). The shared resolver is unchanged, so `set_avatar`, which reads the body's disk, keeps its relative-path guard. The tool sends `image: { path }` as before: no new field. Every `MessageAssets` that saves a seat's image reads through one function, `seatImageReader` (`bot-image-path.mjs`; `MessageAssets` passes the saving owner to `readImage`): the parent's direct receipts (a seat's `sendmessage` takes this path, built in `conversation-assembly.mjs`), the legacy `conversation-services.mjs`, and the module child's effect `runtime.image.read`. It decides by the saving owner: a path image whose owner is a remote seat is not opened on the body but read on that seat's terminal: the effect calls `services.transport.readSeatImage(bot, path, 100 MiB)` (execution's Aiterm client call, task `a521-exec-image-read`), which uses Aiterm 0.70.97 `image_read` (aiterm-mcp `remote-terminal.md` R24: absolute path inside the seat's folder, the OS temp folder, `/tmp` or the uploaded-image folder; png/jpeg/gif/webp; chunked by `offset`/`length` <= 6 MiB because one MCP message must stay under 10 MiB; sha256 checked); the bytes then go through the existing `MessageAssets` save (type from magic bytes, 100 MiB cap, 0600/wx). Data images (`{mime,data}`) and local seats are untouched. |

```mermaid
flowchart LR
  Owner["Owner app: images [{mime,data}]"] -->|POST /api/bots/:id/messages| Save["receive: MessageAssets.saveAll (body disk)"]
  Save --> Run["runSaved: dispatch images {mime,data}"]
  Run --> Exec["execution: temp file, pty_send image [server path]"]
  Exec -->|"local seat"| Local["seat reads the path"]
  Exec -->|"remote seat, Aiterm lifted (Elegg)"| Put["Aiterm: upload to the terminal temp folder, attach the remote path"]
  Exec -.->|"old Aiterm: REMOTE_IMAGE_UNSUPPORTED"| Fallback["execution: resend once without image + note line (Kiro); no failed status"]
  Seat["seat: sendmessage image=path"] --> Tool["callConversationTool"]
  Tool -->|"local seat"| Read["resolveBotImagePath + readImageBytes on the body"]
  Tool -->|"remote seat: image {path}, path on the terminal"| Eff["parent effect runtime.image.read: owner is a remote seat (Molly wires)"]
  Eff -->|"transport.readSeatImage: Aiterm image_read on the seat's terminal (Elegg 0.70.97; client Kiro)"| Bytes["bytes"]
  Read --> Assets["MessageAssets: magic bytes, 100 MiB, 0600/wx"]
  Bytes --> Assets
  Assets --> Row["row image:true, image_assets: apps unchanged"]
```

Data flow: bytes live on the body (saved assets) or on the terminal (the seat's own file); they cross only through Aiterm's terminal-bound calls, never through the seat MCP (4 MiB body, no base64 from the model) and never by the body reading a terminal path directly. Failure handling: an Aiterm read refusal (not found, too large, not an image, not readable by the seat) is returned to the calling seat as the coded tool error (`IMAGE_FILE_NOT_FOUND`, `IMAGE_FILE_TOO_LARGE`, `IMAGE_FILE_INVALID`) with nothing stored; a body whose transport has no `readSeatImage` (or an Aiterm older than 0.70.97) answers `IMAGE_REMOTE_READ_UNAVAILABLE` (`conversation-parent-effects.mjs`); the transport maps Aiterm's `IMAGE_NOT_FOUND`/`IMAGE_TOO_LARGE`/`IMAGE_NOT_AN_IMAGE`/`IMAGE_PATH_INVALID`/`IMAGE_PATH_NOT_ALLOWED` to those names (the seat is told to ask the Owner, not told the file is missing). This changes no delivery state and adds no guard: nothing was accepted, so nothing is given up.

Product boundary (both products' diagrams): Conversation → Aiterm: `pty_send image` (existing call) and the terminal-bound image read (new). The conversation module reads no terminal path itself.

## Bot間の依頼の要約を、peer行へ付ける（peer-summary、Ownerの許可 2026-12-04）

peer行（`kind: "peer"`、ラベル「送り手 → 宛先」）の下に、相関図の線と同じ日本語の依頼要約を出す。要約は実行側（Kiro、`TeamBackgroundSummary`）が作る。会話はそれを peer 行へ保存して配るだけで、作らない。実行側の線は[current-work.md「Request summary」](../execution/current-work.md)。

```mermaid
flowchart LR
  Send["messenger.notificationCallbacks(context=direct)<br/>即時の sendmessage / 持久受付 runSaved / resume が共通で onSummary を渡す"] --> Reg["native.#register: kinds に delivery.summary"]
  Ready["実行: 要約が出来た (groupId = deliveryId)"] -->|"callback delivery.summary {text 1..200字、一行}<br/>配送ごとに高々一回"| Cb["native.dispatchCallback → onSummary"]
  Reg --> Cb
  Cb --> Rec["appendDeliverySummary: direct log に<br/>bellteam.delivery-summary.v1 {delivery_id, at, request_summary}"]
  Rec --> Store["ConversationStore: summaries(delivery_id) 最初の一つ<br/>peerItem.requestSummary、両Botの画面"]
  Rec --> Emit["dispatcher emit: all:true の timeline 通知"]
  Rec --> Fan["RoomFanIn.record: rowsOf(summary) = その配送のpeer行<br/>同じ行IDで置き換え"]
  Store --> Read["履歴 / SSE: requestSummary（無ければ項目なし）"]
```

| 項目 | 内容 |
| --- | --- |
| 公開口（実行→会話） | callback `delivery.summary` `{text}`。`text`は1〜200字・一行（`validateConversationCallback`）。登録の`kinds`に無い配送には呼ばれない |
| 記録 | `bellteam.delivery-summary.v1`（`direct-log-record.mjs`、`state-compatibility.mjs`の`directRecordSchemas`へ追加）。読み手は最初の一つだけを使う |
| 表示 | peer行（送る側・受ける側の両方）に`requestSummary`。要約が無い間・失敗・古い本体では項目なし。Ownerの行・interim・分身の行には付かない |
| 範囲 | 新しい行だけ。取り込み直しはしない |
| 失敗 | callbackの失敗は配送を変えない（実行側が無視する）。部屋の書き込み失敗は診断のみ |

## 再起動で切れた配送の終端

| 状態 | 事象 | 次の状態 |
| --- | --- | --- |
| direct行 `running`/`steered`（前のprocessのcallbackが所有） | 本体/会話子のprocessが替わる | 新processの最初の`fork.sweep`（`Messenger.sweepForkNotices`の初回走査）が、このprocessの開始時刻より前の行だけを`failed` + `delivery_tracking{admission:'accepted',completion:'unknown'}`で終える（`ConversationStore.unsettledBefore`）。`delivered`にはしない（届いたか不明のため） |
| 同process内の行 | 初回走査 | 触らない（callbackが生きている） |
| 終えた行 | 次の走査 | `failed`は対象外なので再書込みなし |

分身の問い合わせ（fork）の行は[fork-inquiry.md](fork-inquiry.md)の既存の終端が先に処理する。execution側のupdate-holdの`interrupted`一覧は、この終端の入力にしない（行の状態が正本）。
