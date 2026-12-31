# 通知の独立process化：現行境界と契約への入力

2026-11-03 JST、ミカ。読取基準は通常main `03c952bf33b58b4eff322a8514f5448336c1a5be`。
本書は通知内部の正本。以下の現行境界と準備時の提案を保持し、実装では「固定契約v1の実装接点」を優先する。実装・実物受入の成立は別に記録する。
全体は[機能図](../../feature-map.md)、現行usageは[処理と保存順序](flows.md#通知と購読サーバー会話の成功とは別の機能)。
Root正本は自席 `docs/module-expansion-20261103.md`、runtime案はエピネル自席 `docs/notification-module-runtime-20261103.md`。

## 固定契約v1の実装接点

Root正本 `/srv/bellteam/bots/bot-7b140b27/docs/notification-update-contract-20261103.md` 全文を読み、準備待ちを終了した。state/pathは据置、UID1001協調writer、config存在accessは親に残す。通常quiesce60秒超過は旧子resume ACK後に受付を戻し、quiesced後だけclose5秒有限回収、新ready45秒。disabled/relay適用失敗はreadyとstatusを分け、state/鍵不正はfatal。下の旧提案との未確定差分はこの裁定で解消する。

```mermaid
flowchart LR
  Callbacks[保存後の同期void callback] --> Facade[usage createNotifications: filter / 名前射影]
  Facade --> Buffer[交換中だけ未送信256件かつ1MiB]
  Buffer -->|送信を試みるのは一度| Process[runtime controller: 匿名IPC / 相関 / timeout]
  Facade --> Process
  Process --> Dispatch[usage dispatcher: 5method / DTO検証]
  Dispatch --> Push[唯一のPushNotifications: provider / devices / saving / inflight]
  Process --> Controls[initialize / quiesce / resume / exit]
  Controls --> Drain[全accepted操作→inflight→saving→quiesced]
  Dispatch --> Diag[IPC診断→親共通writer]
```

- `src/usage/notifications.mjs:createNotifications({root,bots,diagnostics,configuration,prepareRelease,createProcess,onState})` はruntime factoryを注入してcontroller一実体を生成。initialize/close/status/configure/register/unregister/4通知とcontroller/initialStatusを返す。statusは非同期。初回features.initializeはinitialStatusで二重configureを避け、後の明示configureは既設定反映経路を保つ。
- 親bufferはplanned exchange中の未送信だけ、256件/1MiB。ACK不明・送信試行済みは再送0。overflowはPUSH_UPDATE_BUFFER_FULLの固定通知診断。停止・不正入力・IPC失敗を4callbackの外へthrow/rejectしない。
- bufferの送出は一件のrequest結果を待ってから次を試みる。channelの同時未終端64件をflush自身で超えない。送信を試みる直前にbufferから除き、交換が再び始まった時の未試行分は件数/bytes制限に含めたまま保持する。
- `src/usage/notifications-dispatcher.mjs:createNotificationsDispatcher` はDTO検証/5method dispatchと4controlを持つ。親の名簿や設定全体を読まない。runtime ChildChannelはquiesce受信時に同期でgateを閉じ、accepted送信待ちを含むdispatchを待ってからusageのquiesceへ入る。resumeは並行して旧quiesce世代を取り消す。
- `src/notifications-entry.mjs` はruntimeのverifyNotificationsLocks/CreateChildChannelを使い、一度だけready。exit結果のIPC送信完了後のafterControlでchannel.close。親切断の最大60秒回収と固定lock/FDはruntimeが持つ。
- 起動時の通知適用が`PUSH_RELAY_RESPONSE_INVALID`または`PUSH_RELAY_CONNECTION_FAILED`で失敗した時は、保存済みの設定は有効のまま、`application-features`が同じ`notifications.configure`を30秒から5分の間隔で再適用して機能を戻す（Ownerが設定を保存して世代が変われば止める。その他のcodeは再試行しない）。再適用が成功したら`settings.setError`の`recovered:true`で、その保存設定（同じepoch）の同じcodeの初期化errorだけを消す（別の新しいerrorと編集後の設定は残る）。中継のstatus失敗の診断`diagnostic_log`は、codeに`_HTTP_<状態>_<NOT_JSON|NO_ERROR_CODE|STATUS_SHAPE>`だけを足す（送信の応答が200のJSONでも`accepted:true`が無い時は`_HTTP_200_NOT_ACCEPTED_<NOT_OBJECT|ACCEPTED_MISSING|ACCEPTED_FALSE|ACCEPTED_OTHER>`。接続そのものが失敗した時（fetchの拒否・30秒の時間切れ）は`PUSH_RELAY_CONNECTION_FAILED_<クラス>`で、クラスはNodeのerror code/nameの固定語（ECONNRESET・UND_ERR_CONNECT_TIMEOUT・TIMEOUTERROR等、取れなければUNKNOWN）だけ。素のcodeだけの診断は、この区別を持たない旧版が出したもの）（応答本文・URL・資格・通知内容は残さない）。
- 通知provider/保存は既PushNotificationsを使用。state配列/端末形式の不正は固定PUSH_STATE_INVALIDで初期化失敗とし、空状態へ置換しない。APNs/relayの既exportと外部callerは保持する。
- 交換中の別設定保存によるFEATURE_APPLY_FAILEDは、後のready applyError=nullで消さない。共通onStateはapplyErrorがある時だけ設定errorへ投影し、clearは既明示設定applyが持つ。

The Android (FCM) provider added beside APNs and Web push (a378) is described in [fcm-push](fcm-push.md); its `register` / `unregister` / `status` use `provider:'fcm'` on the same IPC and `publish` fans the same four events out to it.

## Kの子終了診断callbackの転送

The 2026-11-08 additive APNs status and saved update-attempt state contract is canonical in [update-push.md](update-push.md#saved-apns-update-attempt-receipts-2026-11-08). The selected notification child owns its new receipt directory and existing inflight/saving drain. The existing parent IPC status validator is closed and MUST be extended compatibly in an authorized body release before this module can expose receipts; authenticated HTTP forwarding needs no new route. Molly owns the parent contact. This supersedes the historical preparation note below that excluded a persistent receipt ledger for update notifications.

```mermaid
flowchart LR
  Assembly[integration application-services] -->|同じonModuleChildExit関数| Facade[usage createNotifications]
  Facade -->|同じ関数を一field転送| Process[runtime createNotificationsProcess]
  Process -->|既閉DTOの観測結果| Callback[integrationの同callback / diagnostics唯一writer]
```

親から任意注入される`onModuleChildExit`を、通知facadeは既`createProcess`へ同identityで渡す。呼出し・変換・保存・失敗処理を追加しない。runtimeの終了観測/DTO生成とintegrationの登録・有限保留/flushは各担当の既契約を使う。通知業務、publishの新旧kind、交換buffer、診断writerと状態所有、既再送0は不変。親の登録はintegration、runtime factoryはruntimeの正本を参照する。

## 現行の全callerと所有

```mermaid
flowchart TD
  Assembly[application-services: 同じ親processで生成・initialize] --> Push[PushNotifications]
  Saved[ConversationWriter.append: JSONL保存後] --> Direct[conversation-services: direct]
  RoomSaved[RoomMessenger.send: 部屋保存後] --> Room[conversation-services: room]
  Cards[SecretRequests / OwnerQuestions: 新規item保存後] --> Requests[application-services: secret / question]
  Direct --> Push
  Room --> Push
  Requests --> Push
  HTTP[usage HTTP: status / register / unregister] --> Push
  Settings[FeatureSettings保存後 / 初回features.initialize] --> Configure[usage application-features: configure]
  Configure --> Push
  Bots[members.registry: getで名前だけを参照] --> Push
  Push --> Devices[devices Map / saving: push-devices.json]
  Push --> Sending[provider / inflight / error]
  Sending --> Provider[外部relay]
  Provider --> Expired[APNS_UNREGISTERED・DEVICETOKENNOTFORTOPICだけ登録を除く<br/>後者は診断にも1回残す]
  Expired --> Devices
  Sending --> Diagnostics[integration Diagnostics.record: 唯一の診断writer]
  Shutdown[application-runtime全体close] --> Close[送信待ち→現在provider.close]
  Close --> Push
```

| 接点 | 基準sourceと関数 | 現行入出力・順序 |
| --- | --- | --- |
| 構築/初期化 | `src/notifications-entry.mjs` → `createNotificationsDispatcher` → `src/push-notifications.mjs` `initialize` / `loadDirect` | root/diagnosticsを共有。APNs設定を読み、鍵ごとに`.p8`ファイルか1Password参照から鍵を得てdirectProviderを保持、端末fileをMapへ読む。起動時設定applyは後段。直送のconfigureは2回目以降に設定を読み直す。詳細は[APNs鍵の1Password参照](#apns鍵の取得元fileか1password参照2026-11-11-セキュリティ事故) |
| status | `src/usage/http-api.mjs:63` → Push `:37` | GET `/api/notifications`。同期で `{configured,environments,error?}`。token/取引/鍵を返さない |
| configure | `src/usage/application-features.mjs:47,73` → Push `:42` | `{enabled,relayUrl}`。providerを外す→現inflight待ち→旧provider.close→OFF/直送復帰/relay status実照会。成功時status、失敗時診断後throw |
| register | usage HTTP `:65` → Push `:66` | `{token,environment,server,previousToken?}（a540：古いアプリのsignedTransactionは受けて捨てる。確認も保存もしない）`、32,768 byte上限。検証・環境照合→旧token除去/Map更新→save→`{registered:true}` |
| unregister | usage HTTP `:67` / Push `publish:119` → `:77` | HTTPは `{token}`、4,096 byte上限。失効時はdeviceを渡す。削除/save後 `{registered:false}` |
| direct | `src/conversation-services.mjs:25`、`src/conversation-writer.mjs:25` → Push `:84` | 保存recordのschemaがdirect-message.v1、target=user、fromがuser/scheduler以外だけ。delivery_id/from、親bots.getのnameを使用。interim/status/Bot間連絡は通知しない |
| room | `src/conversation-services.mjs:58`、`src/room-messenger.mjs:80` → Push `:91` | 保存済み投稿のid/sender.id/name/room.id/nameだけ。user/schedulerを除く |
| secret | `src/application-services.mjs:91`、`src/secret-requests.mjs:55` → Push `:98` | 新規item保存後、一度のonRequest。id/botId/roomIdと名前だけ。submit/cancel完了のnotifyは会話への案内であり、別処理 |
| question | application-services `:97`、`src/owner-questions.mjs:53` → Push `:104` | 新規item保存後のonRequest。id/botIdと名前だけ。回答保存後notifyはBot会話への案内であり、別処理 |
| publish | Push `:110` | providerなしは送らない。端末snapshotごとsendを一度。返却はvoid、inflightを自分で保持。全端末配信/表示完了のACKはない |
| save | Push `:138` | saving Promiseでfile書込を直列化、0600 `.tmp`→rename。保存時点のMap全体を読む。失敗後も次saveは進む。fsync/rollbackは現行契約にない |
| close | `src/application-runtime.mjs:116` → Push `:148` | 現inflightだけ待って現在provider.close。新規受付停止、saving/configure/register待ち、writer排他解放の契約はない |
| diagnostics | Push `:131` → `src/diagnostics.mjs:79` | 固定通知code/moduleと英大文字等の原因符号だけ。共通writerはlogs/diagnostics.jsonを保存。通知はこのfileを書かない |

公開HTTPの認証とエラー変換は共通側に残る。`src/http-errors.mjs:18`はPUSH_DEVICE_INVALIDを400、PUSH_NOT_CONFIGURED/PUSH_ENVIRONMENT_UNAVAILABLEを503へ変換する。statusを非同期化する時はusage handlerのawaitが必要。

| 状態 | 現所有と独立後の移動単位 |
| --- | --- |
| `state/push-devices.json` と `.tmp` | 通知だけが書く。devices Mapとsavingを同じ子へ移す。親の新旧Push実体を同時に残さない |
| provider/request/error/inflight | 通知だけが保持。relay URL/environmentsも子内。MapやPromiseを親へ投影しない |
| `shared/tools/apns/`・`shared/tools/fcm/` | 通知は読まない（2026-11-27）。古い設定が残っていても無視する |
| `shared/tools/bellteam-settings/settings.json` | FeatureSettingsのwriterを親へ残す。通知設定の保存と子への適用は別結果 |
| botsとroom、質問/秘密のitem/file | 元所有者に残す。通知は表示名と既IDだけを入力で受ける |
| `logs/diagnostics.json` | integrationの唯一writerを維持。子は最小診断DTOを送る |

## 最小DTO案：Rootの横断契約固定待ち

名前・transport・timeout値・版schemaはRoot/runtimeの確定契約に合わせる。本表は必要な情報を示す。新RPC基盤や任意method呼出しを先行実装しない。

| 操作 | 子へ渡す値の全候補 | 返却する必要値 |
| --- | --- | --- |
| status | なし | 現行 `{configured:boolean,environments:('development'\|'production')[],error?:{code,message}}`。process利用不能をconfigured=falseの成功に隠さない |
| configure | `{enabled:boolean,relayUrl:string}` | 現行status、または固定codeの失敗。保存済み設定は親が維持。設定全体/environment/秘密入力objectは渡さない |
| register | 現行device DTO、previousTokenとsignedTransactionは任意 | `{registered:true}`は保存完了後。token・署名付き取引を応答/診断へ反射しない |
| unregister | `{token:string}` | `{registered:false}`は保存完了後 |
| 通知イベント | 下記の限定union | 受付前拒否と受付済みを区別する最小ACK。受付は送信完了を意味しない。永続結果照会や配信台帳は足さない |
| ready/close | runtimeからの固定lifecycle接点のみ | readyはwriter取得/読取/設定apply後。closeは受付停止と全処理の区切り後。通常呼出しの任意公開methodにしない |
| 診断（子→親） | `{code:'SERVER_PUSH_SEND_FAILED'\|'SERVER_PUSH_UNAVAILABLE',module:'notifications',diagnostic_log:安全な符号}` | 親writerで保存が完了したか/失敗したか。送信を再発行する意味を持たない |

通知イベントは次だけとする案。type名は仮置きで、既message/request IDをそのまま使う。

```text
direct   {type:'direct',   id:delivery_id, botId:from, senderName}
room     {type:'room',     id:record.id, botId:sender.id, senderName, roomId, roomName}
secret   {type:'secret',   id:item.id, botId:item.botId, senderName, roomId:null|string}
question {type:'question', id:item.id, botId:item.botId, senderName}
```

親に残すusageアダプタで既filterを適用してから限定fieldを取り出す。direct/secret/questionは既bots.getの名前、欠落時は「メンバー」。roomは保存recordの名前snapshotを保つ。子へregistry読取RPCを追加しない。任意title/body/payloadや完全record/itemの受取りを増やさず、子が現行の固定文言と`notificationPayload`を作る。questionのroomIdは現行どおり付けない。

本文、label、question/options/answer、toolId、秘密値/path、ownerGuide URL、画像、tokensの一覧はイベントに含めない。serverは端末登録側にだけ必要。APNs-collapse-idやrelay idは既idを保持し、再送抑止の永続保証へ読み替えない。型/既callerのID形式・長さ/表示名の上限等のtrust boundary検証は固定契約のschemaで具体化する。

```mermaid
flowchart LR
  subgraph Parent[既業務process]
    Saved[会話 / カード保存済み] --> Adapter[usage adapter: 既filter / 名簿の名前 / field選択]
    Settings[FeatureSettings: 設定唯一writer] --> Apply[通知設定だけ適用]
    HTTP[認証済み既HTTP] --> Endpoint[usage handler]
    Diag[Diagnostics唯一writer]
  end
  Adapter -->|既IDと表示名だけ| Child[通知process: 固定窓口]
  Apply --> Child
  Endpoint -->|status / device操作| Child
  Child --> Writer[devices / saving: 専用writer]
  Child --> Provider[provider / inflight / relay]
  Child -->|安全な診断DTO| Diag
  Runtime[runtime: 固定起動 / 専用排他 / 版交換] --> Child
```

## 設定の起動順で必要な接点

2026-11-27：旧APNs設定の有無確認（`src/feature-settings.mjs` のaccess）は無くなった。通知のON/OFFと `relayUrl` は保存された設定だけで決まり、空 `relayUrl` は未設定（直送は無い）。`src/bootstrap.mjs` は従来どおりservices構築前にFeatureSettings.initializeを呼ぶ。

通知子へ渡す秘密は無い（2026-11-27）。鍵は外部relayだけが持つ。検証は既外部通知relayが持つ。settingsの他機能secret、BELLTEAM_WEB_TOKEN、席の資格、process.env全体を渡さない。

## 停止・唯一writer・結果不明

現行のsavingはprocess内の順序制御で、process間排他ではない。`state`directoryへのrename権限を新旧二者へ残すと、fileだけ所有者を変えても唯一writerにならない。専用directory/固定file配置と旧path互換の選択、専用UID/mount/排他の具体値はruntime/配布担当へ渡す。現行`server-state-{ownership,writers,transfer}.mjs`もstateとAPNs領域を扱うため、通常保守時の全writer停止と通知だけの排他を両立させる。担当内で勝手に移設しない。

```mermaid
sequenceDiagram
  participant R as runtime
  participant O as 旧通知writer
  participant N as 新通知writer
  R->>O: 新規受付停止（publish/configure/register/unregister）
  O->>O: 受付済み操作/configureとinflightを完了まで待つ
  O->>O: APNS失効に伴うsaveを含めsaving完了待ち
  O->>O: provider終了・状態書込み終了
  O-->>R: close結果
  R->>R: 旧process終了と排他解放を確認
  R->>N: 対象writer排他取得後だけ起動
  N->>N: 端末状態読取・固定鍵読取・通知設定apply
  N-->>R: ready（固定版/契約版と実際の通知status）
  R->>N: 公開受付再開
```

これは必要な停止順の提案。close ACKだけで旧writer終了を推測しない。ready前には業務要求を受けない。OFFまたはprovider設定失敗で通知だけ利用不能のreadyを許すか、子の起動失敗とするかはRootが確定する。破損した端末状態を空Mapに置換してreadyを返さない。期限までに区切れなければ交換失敗、旧writerが生きている間は新writerを起動しない。強制終了・他業務停止・自動再送を追加しない。

### runtime提案db16d36との照合

エピネル正本 `docs/architecture/modules/runtime/notifications-release.md`（本人checkout、commit `db16d36`）を読取った。子自身のprivate SH/通知専用EX、状態読取り前の取得とprocess生存中の保持、親全体state EX/FDを子へ流用しない案、旧child close/stdio回収後だけ次を起動する案は上の必要条件と整合する。

停止期限超過は要裁定。本書は既全体設計の「区切れなければ交換延期・旧受付へ戻す」を基にする。runtime案は対象子だけKILL→close後に交換を続ける。後者はregister保存中の結果不明/一部端末への送信可能性を残し、旧processへ戻して未受付へ変換できない。どちらでも自動再送0・新旧writer同時起動0を保つ。決定前に実装しない。

runtime案のUID1001固定は寿命/協調writerの分離を提供する。同UIDの他領域へのOS権限隔離は未提供と明記されている。専用UIDまで要求する旧全体設計との到達範囲もRootで明示する。provider利用不能readyと初回state read/write互換、旧APNs存在確認、HTTP statusのawait化を合わせて契約固定する。

| 失敗/切断点 | 必要な扱い |
| --- | --- |
| 子への未受付が確定 | 未受付として通知だけ利用不能。保存済み会話・カードを成功から戻さない |
| 子受付ACK取得 | メモリ受付済み。端末送信/表示成功や永続受付ではない |
| 親子要求送信後、ACK前に切断 | 受付・外部送信の有無が不明。自動再送しない。statusはprovider状態であり既idの送信履歴ではない |
| ACK後に子死亡 / APNs timeout / relay切断 | 一部端末へ届いた可能性を残す。新processへinflightや本文を再投影しない |
| register/unregisterの応答喪失 | 保存が済んだ可能性がある。成功/未変更を推測しない。新しい結果照会/自動再試行を足さない |
| register/unregister保存失敗 | 現行はMap更新後にthrow、メモリだけ変わり得る。成功ACKを返さず、rollbackしたと表示しない |
| 設定apply失敗/返却喪失 | 親の保存値は残る。既FEATURE_APPLY_FAILEDと設定通知を保つ。configureを自動再発行しない |
| 通知診断の保存失敗 | 固定符号だけstderr等へ残し、会話の再送理由にしない。外部送信完了と診断保存は別 |

親のonMessage/onRequestは現行同期voidで、保存後に呼ばれる。新adapterは非同期のIPC失敗を自分で回収し、通知停止/子死亡で会話append、room routing、秘密/質問createの既保存成功を失敗にしない。永続通知queueや無制限の親内滞留は作らない。受理容量と停止符号はRootの最小共通契約で決める。診断の親向け返却がdrainと相互待ちしないよう、通知close中も共通診断窓口を残す必要がある。

## 契約固定後の実装範囲と受入

- ミカ：通知内部のDTO検証/イベント組立て、provider/端末writer、限定親adapter、usage HTTPのawait、通知設定applyの接点と関係する図/試験。source分離だけを独立更新の完了にしない。
- モリー：application-services/conversation-services/runtimeの公開組立て・共通診断接続・必要な結合・通常main統合。N102の会話内部へ新しい待機を入れず、公開callbackの接続で分ける。
- エピネル：固定子起動・lifecycle/専用writer排他・版交換/ready/停止結果と通常保守排他への接続。センチ：固定資材の収録/署名・配置の受入。Root：公開契約/優先順位/本番。

維持するexportはPushNotifications/APNsProvider/NotificationRelayProvider/notificationPayload/validatePushDevice/APNS_IDLE_TIMEOUT_MS。`services/notifications/index.mjs:5`はAPNsProvider、同`relay.mjs:2`はvalidatePushDeviceの実caller。外部通知relayを通知子と取り違えず、移動時は互換exportを保つ。server-address/jose/http2等の既依存を使い、独自実装へ置換しない。

最小の直接受入は、DTOに本文/秘密/任意fieldが渡らないこと、既4イベントfilterとpayload一致、端末保存/reloadとpreviousToken、APNs失効保存、停止中の受付拒否とinflight/save完了、旧writer終了前の新writer拒否、ACK前後切断で再送0、通知停止中も実会話/カード保存とAI実行が続くこと。status/register/unregisterのHTTP互換、設定保存済み+apply失敗、共通診断失敗時の結果分離も変更境界だけ確認する。

既試験の読取対象はpush-notifications/notification-relay/feature-settings/application-runtime/usage-module/secret-requests/owner-questionsと、共通servicesを使うexecution-diagnostics-integration/goal-diagnostics-integration。source変更後に必要な試験だけ選び、全成功群の再走を要件にしない。独立完了には別process/唯一writer/通知だけ交換・旧版復帰/他業務保持と、固定資材・権限の実物受入が必要。本書作成段階でこれらは未実施。

今回の読取りで先行させる致命的バグは確定していない。close/saving等の欠落は独立化のための差分として記載し、既本番の障害再現と混同しない。独自RPC、コード変更、試験実行、配布、Host/本番、APNs/relay実送信は行っていない。

## 実装と直接検証

上の末尾までの「未実施」は準備commit6e585241時点。固定契約受領後に、親facade、子dispatcher/entry、HTTP status await、初回設定適用結果の再利用を実装した。dispatcherはinitializeもactive管理し、切断時に初期設定の処理をdrainから漏らさない。保存失敗は成功ACKを返さず、既Mapのrollbackを追加しない。PUSH_DEVICE_INVALID/PUSH_NOT_CONFIGURED/PUSH_ENVIRONMENT_UNAVAILABLEは既messageにcodeを加えてIPCでも保持し、facadeで既HTTP400/503とbodyへ戻す。

直接試験は `test/notifications-usage.test.mjs` と `test/notifications-usage-ipc.test.mjs`。Epi固定e206b062の実channelとusageの実dispatcherを別Node processで接続し、未設定ready、resume前拒否、provider送信終端までquiesce、端末保存、診断ACK失敗でも設定元エラーを保つこと、正常exitを確認する。fixtureのroot/provider注入は試験専用であり、製品entryは固定root/lockを使う。

追加のEpi f02e958にあるOS exit/IPC切断/所有pipe回収のbarrierへ試験も接続し、親からIPC切断後にusage送信をdrainして終了する実process反例を加えた。親切断後60秒はNode event loopが進む場合の上限であり、停止したevent loopを保証するものではない（Root追補・runtime担当境界）。

新単体試験ではfield射影/既filter、DTO拒否、4payload、保存/reload/失効保存、送信中quiesce/resume、保存失敗、実ConversationWriter/SecretRequests/OwnerQuestionsの保存継続、disabled/設定適用失敗とstate/鍵不正、buffer件数/bytes、ACK不明再送0、HTTP互換を扱う。既直接のpush/usage module/application runtimeは初回21件を継承し、code補完後に影響するpush/外部relayだけ再確認する。実UID1001/正規C entry/署名archiveのprobe・固定版交換と共通assemblyの受入はEpi/Centi/Mollyの工程へ接続する。

## 通知の送り先は外部relayだけ（2026-11-27 トロニー裁定）

依頼：トロニー。Owner（同日）「BellTeamにサービスアカウントや直の1Password読取を置かない」。Ownerのサーバーも、ほかの利用者のサーバーと同じく外部relay（`bellteam-push`）を通して送る。サーバーの通知子はAPNs/FCMの鍵を持たず、読まず、1Passwordにも触れない。旧い「APNs鍵の取得元：fileか1Password参照」（2026-11-11）と、その読取の覚え・止めの状態遷移（a507c）は、この裁定で消えた。

```mermaid
flowchart LR
  Settings[通知設定: enabled / relayUrl] --> Configure[PushNotifications.configure]
  Configure -->|enabled かつ relayUrl あり| Relay[NotificationRelayProvider.initialize: GET /v1/notifications/status]
  Relay -->|configured=true・environments あり| Ready[provider 有り: POST /v1/notifications/send]
  Relay -->|届かない・形が違う| Unavailable[provider 無し + PUSH_RELAY_* code: status.error平易文は即時、SERVER_PUSH_UNAVAILABLE診断は同じ失敗が3回続いた時（本体が30秒〜5分で再適用する間に戻る一時的な不通は行を作らない）。URL不正など戻らない失敗は初回から診断]
  Configure -->|enabled かつ relayUrl 空| NotConfigured[provider 無し + PUSH_NOT_CONFIGURED]
  Configure -->|enabled=false| Off[provider 無し・エラー無し]
  Unavailable --> Configure
  NotConfigured --> Configure
```

| 項目 | 契約 |
| --- | --- |
| 送信 | `relayUrl` が設定され、relayの `GET /v1/notifications/status` が `configured:true` を返した時だけ送る。relayUrlが空なら送らない（直送は無い）。端末登録・更新通知・取消の扱いは変えない |
| 鍵 | サーバーの通知子は鍵を扱わない。`onePasswordKeyReader`・`loadDirect`・`directProvider`・`keyError`・`APNS_KEY_*` は無い |
| 旧い設定 | `shared/tools/apns/`・`shared/tools/fcm/` と、`settings.json` の `onePassword` は読まない。残っていても無視し、落ちない。旧い `onePassword` の保存値は読み込み時に捨てる（`src/usage/state-compatibility.mjs` の互換） |
| 初回の移行 | 旧「APNs設定がある個人環境は、初回だけ通知ONへ移行する」は無い。通知のON/OFFと `relayUrl` は保存された設定だけで決まる |
| 外部relayの鍵 | `services/notifications/index.mjs` は鍵を持たない（2026-11-28）。`keys.<env>` は `{keyId, sign}` で、署名の入力（JWTのheader.claims）を認証仲介の呼び出し元ソケット（`callers/bellteam-push`）へ `sign <項目名>` で渡し、64 byteの署名だけを受けてJWTを組む。鍵のfile・tmpfs・起動前の鍵手順は無い（[relay README](../../../../services/notifications/README.md)「本番の鍵の渡り方」）。署名が断られる・失敗すると、起動時は起動しない、起動後はその送信が `APNS_SIGN_REFUSED` / `APNS_SIGN_FAILED` で失敗して次の送信がもう一度署名する。relayはsettings.jsonも1Passwordも触らない |
| 自力の出口 | relayに届かない時は、relayが戻れば次の `configure`（通知設定の保存し直し・子の再起動）で provider 有りに戻る。relayUrlが空の時は、設定にURLを入れれば戻る |
| 秘密の扱い | 通知子には秘密が渡らない。端末tokenと通知の文面だけがrelayへ行く。診断・statusへ鍵や参照は出さない（持たない） |
| 配布 | 通知子：変更fileは `src/push-notifications.mjs`・`src/fcm-notifications.mjs`（notifications module archive、全src）。IPC・state・parentProtocolは不変。設定側（usage module）は `onePassword` 機能を外す。通知moduleとusage moduleを1回のリリースで入れる。外部relayの `services/notifications/index.mjs` は `readKeys` を外すだけで、運営が再配置した時に入れ替わる（急がない） |

部品の再起動と制限行の状態（a503）:

```mermaid
stateDiagram-v2
  [*] --> backoff
  backoff --> available: ready（running）
  available --> backoff: 子が落ちた・probe失敗（lost）
  available --> available: 1800秒続けて元気 → 閉じる合図を1回（このプロセスで未送信なら、他プロセスが残した行のため）
  backoff --> backoff: 再起動を5回/1800秒 → 制限行を開く（1回だけ）
  available --> closed: close
  backoff --> closed: close
```

| 行（診断） | 入力 | 次 |
| --- | --- | --- |
| 無し | 5回目の再起動（1800秒窓） | 開く |
| 開く | 同じ部品の追加の再起動 | 開くまま（同じ行・回数は増えない） |
| 開く | 閉じる合図（このプロセスで1800秒続けて元気） | 解決済み |
| 解決済み | 5回目の再起動 | 開く（回数+1） |
| 解決済み/無し | 閉じる合図 | 何も書かない |

自力の出口は時間（1800秒の元気）だけで、行を出したプロセスでも、本体の再起動・入れ替えの後の新しいプロセスでも働く（a503）。

## Repeating a push the relay did not take (2026-12-31, design, not yet implemented)

Fact: `publish` sends once per device. A push caused while the relay could not be reached is lost (BugHub b5960e3f: HTTP 502 on 2026-12-17, EAI_AGAIN on 2026-12-29, HTTP 530 on 2026-12-31 20:31:29 JST, two seconds before the home network outage of 20:29:38-20:31:29 had cleared at the relay).

### Failure classes

One POST to `/v1/notifications/send` (APNs) or `/v1/notifications/fcm/send` (FCM). One POST-send method of `NotificationRelayProvider` holds the `accepted === true` check (`HTTP_200_NOT_ACCEPTED_*`), the classification and the repeat loop; `NotificationRelayProvider.send` and `FcmRelayProvider.send` both use it (today the FCM send reads an HTTP 200 `{accepted:false}` as success). `call` stays single-shot, so both status `GET`s are never repeated.

A failure while connecting means the relay got nothing, whatever its code. It is read from the underlying errors (`error.cause.errors` of a dual-stack `AggregateError`, else `error.cause`): "Connection never made" means **every** one has `syscall` `connect` or `getaddrinfo`, or code `UND_ERR_CONNECT_TIMEOUT`. The diagnostic keeps `error.cause.code` (an `AggregateError` carries its first address's code).

| Failure | Can the relay have taken it? | Then |
| --- | --- | --- |
| Connection never made: name lookup or connect failed, any code (`ENOTFOUND`, `EAI_AGAIN`, `ECONNREFUSED`, `ENETUNREACH`, `EHOSTUNREACH`, `EADDRNOTAVAIL`, connect-phase `ETIMEDOUT`), or `UND_ERR_CONNECT_TIMEOUT` | No | Send again |
| HTTP 530, not JSON (Cloudflare has no tunnel to the relay) | No | Send again |
| HTTP 502, not JSON (a gateway got no usable answer) | Usually not (relay down); possible if it died mid-answer | Send again; the device merges by id (below) |
| Connection broke or timed out after it was made (`ECONNRESET`, `UND_ERR_SOCKET`, `TIMEOUTERROR`, `ETIMEDOUT` on an established connection, any other failure after connecting) | Yes | Do not send again |
| Any other non-JSON status (500, 503, 504, 520-524, 200) | Yes or unknown | Do not send again |
| JSON with the relay's own error code, including 424 (`APNS_*`, `FCM_*`, `PUSH_*`) | Yes, the relay answered | Do not send again; existing unregister and diagnostic handling |
| 200 JSON without `accepted:true` | Yes | Do not send again |

The bound is six repeats after waits of 5, 10, 20, 40, 60 and 60 seconds (195 s of waiting), same id, same body. The relay is unchanged; an old relay behaves the same.

Never twice on the device: every class but 502 is repeated only when nothing reached the relay. For a 502 that the relay had in fact passed on, APNs `apns-collapse-id = id` and the FCM notification `tag = id` keep one entry on screen. Limit: if the user dismisses that first notification within the few seconds before the repeat, it appears again (and Android may sound twice). Accepted to not lose the 502 case.

### Function

```mermaid
flowchart TD
  Goal[A push is not lost because the relay was away for a moment] --> Send[Send one push per device]
  Send --> Classify[Decide whether the relay can have taken it]
  Classify -->|it cannot| Wait[Wait, at most six times]
  Wait --> Send
  Classify -->|taken or unknown| Record[Record the result once]
  Stop[Drain or OFF] -->|end waits at once| Wait
```

### Data flow

```mermaid
flowchart LR
  Publish[PushNotifications.publish / publishUpdate / FcmNotifications.publish] --> Send[provider.send per device]
  Send --> Repeat[NotificationRelayProvider POST-send: check accepted, classify, wait, send again]
  Repeat -->|POST same id and body| Relay[operator relay]
  Relay --> Device[APNs collapse-id / FCM tag = id]
  Repeat -->|accepted| Result[existing result handling / update receipt]
  Repeat -->|not repeatable, bound reached, or stopped| Fail[existing recordFailure, once, with the last error]
  Drain[dispatcher quiesce / disconnect; configure OFF or URL change] -->|stopRetries| Repeat
  Resume[dispatcher resume] -->|resumeRetries| Repeat
```

The wait state is memory only, inside the provider, part of the push's existing `inflight` task. No queue, file or parent IPC change. The parent buffer's "one attempt, no resend on unknown ACK" rule is about parent-to-child IPC and is unchanged. Status GET (`initialize`) is not repeated here; `application-features` already re-applies it.

### State per device and push

| State \ event | accepted | repeatable failure | other failure | wait elapsed | stopRetries |
| --- | --- | --- | --- | --- | --- |
| sending (attempt n of 7) | done | n<7 and not stopped: waiting; else failed | failed | - | keeps sending; no further wait |
| waiting | - | - | - | sending n+1 | failed (last error) |

```mermaid
stateDiagram-v2
  [*] --> sending
  sending --> done: accepted
  sending --> waiting: repeatable failure, attempt under 7, not stopped
  sending --> failed: other failure, attempt 7, or stopped
  waiting --> sending: wait elapsed
  waiting --> failed: stopRetries (timer cleared at once)
  done --> [*]
  failed --> [*]
```

`done` and `failed` are terminal, so every push ends without outside help. Process exit or crash while waiting drops the push; a saved update receipt still `pending` is read as `unknown` and never resent (existing rule).

Stopping: `stopRetries` clears any running backoff timer immediately, so a drain never waits for a backoff (only for a POST already in flight, as today; the 60 s quiesce limit is unchanged). `quiesce` and `disconnect` call it on both providers before draining; `resume` calls `resumeRetries` on the current providers only.

`PushNotifications.configure` and `FcmNotifications.configure` retire a provider the same way: detach it, `stopRetries`, await `inflight`, `close`. A retired provider is detached, so `resumeRetries` never re-enables it. With `enabled: false`, `error` is cleared **after** the drain, because a woken push records its failure while draining. FCM retires on OFF and on a relay URL change (today it closes without waiting and keeps the provider on OFF).

Update-push receipts keep their meaning: one row per device holding the final result of that push; `pending` while repeating; `sentAt`/`apnsStatus`/`apnsId` come from the answer that ended it. A repeat is not a new attempt and adds no row.

Not covered: a server restarted while the relay is away has no provider until the re-apply succeeds, and pushes caused then are still dropped; a push being repeated at a module exchange or restart is dropped and recorded.

Verification for the coding task: a test that fails today (stand-in relay answers 530, then accepts: one delivery); one case per table row for repeat or not; quiesce during a wait returns promptly; an FCM 200 `{accepted:false}` fails; an `AggregateError` of connect failures is repeated; `configure` OFF during a wait leaves no error.
