# 設定・初期設定・認証・質問・秘密・購読の単体更新

所有ミカ。[usage](README.md)/[保存順序](flows.md)が既業務契約の正本。本図は親内で動いていた残る6serviceを単独交換する接点を定める。base bf5d84bcでは親writerであり、新factoryを追加しただけでは通常assemblyや実物受入済みにはならない。

```mermaid
flowchart LR
  HTTP[既親HTTP認証/HTTPS/入力上限] --> Authority[親method限定opaque authority]
  MCP[既席本人確認] --> Authority
  Authority --> Facade[安定usage facade / ACK済みprivate投影]
  Facade --> Channel[Epi同generation channel/controller]
  Channel --> Factory[usage factory / 閉method dispatcher]
  Factory --> Writers[唯一6service writer / 既stateと形式]
  Factory --> Effects[固定親effects / 実completion]
  Effects --> Native[同native認証端末とclient]
  Effects --> Other[同members/conversation/notifications/CLI/listener]
  Factory --> Transfer[quiesced後volatile handoff / read-only restore]
  Transfer --> Channel
```

## 公開接点

factory `createUsageServices` は親固定rootと既公開依存だけを受ける。初期settingsと残serviceを段階初期化する。`request(method, params, actor)` は閉methodと型付きparam、channelが検証後に注入したactorだけを受ける。URL/path/env/任意method/functionを業務requestに通さない。HTTP/MCPのroute/status/JSON/秘密専用エラー変換は既callerの契約を保つ。

安定親facadeの同期configuration/list/get/timelineはprivate projectionであり、認可を確定しない。Owner権限は同親capture/authorizeActorのopaque同一性・method・Bot束縛で確認し、要求終端と実callback終端を結ぶ。bodyや子からOwner/system権限を作らない。秘密値/TypeSafe資格/購読transaction/auth promptはprivate通信だけで、公開snapshot・SSE・診断に投影しない。

## writerと引渡し

settings/onboarding/secret requests+values/questions/subscriptionは既path/JSON/0600と秘密値wxのまま一processだけが持つ。カード索引は正本から再構成する。settings errors、HarnessAuth sessions/receipts、Onboarding.authはquiesced後のprivate memory handoffに含め、native認証端末は親同clientで保持する。Map/Promise/EventEmitterや全envを汎用serializeしない。pending/busyと親effectの実終端を待つ前のexportを拒否する。

restoreは保存状態をread-onlyで読む。欠測/破損を初期stateやenvへfallbackしない。復元readyからauth開始/外部購読検証/設定apply/案内配送は発行しない。新writerを始める前に旧writer OS終端/排他をEpiが確認する。旧resumeと新ready/採用の機構はruntime正本に従う。unknown後の再送0。

## 保存後の意味

FeatureSettings.updateは保存→onChange実completionをawaitし、失敗でも保存値を保持する。APNs/Web設定は同snapshot、feature別sticky errorを保持する。secret提出は値作成→submitted保存→会話callback→sent/failed保存、質問はanswered保存後のcallback失敗を公開エラーへ渡す。callbackは旧live要求の終端まで通し、新業務入場はquiesce中に拒否する。

## 初期組立てと担当

settings先行initializeから始め、subscriptions/members→notifications/transport/conversation/assets→onboarding/cards→features applyの現順序をMollyが接続する。親native/job/receipt・公開socket/SSE・共通認証・他module controllerを交換で作り直さない。usage業務はミカ、runtime機構はEpi、共通assemblyはMolly、署名/同source実物はCenti。全体再起動は単体交換の代用にしない。

## 固定関数と初期化順序

`createUsageServices({root,bots,rooms,effect,onProjection,bridgeHeadersPath,environment,seatRuntime,subscription})`が一組を生成する。root/bridgeHeadersPath（旧い`headers`を消すためだけに残る。合言葉のfileは書かない、2026-11-28）はruntimeの固定bootstrap値で、業務paramsにはない。environmentは初回settings importの既5変数（TypeSafe/callBridge URL/Cloudflare team+audience/BugHub）だけを親が選択する。native envや資格全部は渡さない。

1. `initializeSettings({restore})`→private settings record。Mollyの既bootstrapへ接続。
2. `initializeSubscriptions({restore})`→private subscription record。members起動より前の現順序へ。
3. members/notifications/transport/conversation/assetsを親で構築後、`initialize({restore,handoff})`。membersのmetadataをfresh読取してonboarding/cardsを初期化する。2を未実行なら内部で一度だけ行う。
4. `snapshot()`の同期Iterableを一件ずつprivate channelへ送り、`createUsageProjection.begin(generation)`→accept→全件ACK後commit。公開snapshotへ流用しない。
5. `request(method,params,actor)`。method/actorは`process-schema.mjs`、actorをparent-captured authorityから注入するのはEpi channelだけ。

`createUsageAuthority`のcapture(method,actor)→opaque、authorizeActor(method,opaque)→actor、release(opaque)は親だけに置く。`createUsageFacade({request,projection,toolsDirectory})`のrequestは(method,params,context)。settings.updateのcontextはoptions.usageContext、他の書込み/fresh readは末尾引数。HTTPの秘密/質問GETはgetの投影でなくread(id,context)をawaitする。同期get/watch/toolsDirectoryは既OLRW consumerの参照として保持し、OLRW再実行/自動復旧を追加しない。

## 固定親effect（methodとresult）

全effectは同じroot要求/actor/generationに束縛し、任意の親methodへ転送しない。結果のないeffectはnull ACK、例外は固定code/status/effectだけをruntimeが返す。実処理と派生callbackの終端まで親opaqueをreleaseしない。factory側もAsyncLocalStorageで同要求のeffect実completionを待つ。

| method | params | 成功result/親が保持するもの |
| --- | --- | --- |
| settings.changed | id, configuration, epoch | null。既onChange/listener/CLI/通知applyの実completionをawait。configurationは当該featureだけprivate |
| auth.removeAccountLogin | {harness:claude,slot} (Owner `auth.remove` root, the root's own slot) -> {harness,slot,loggedIn:false} | [Slot authentication](harness-accounts.md): execution accounts.removeLogin deletes the slot's token file |
| auth.prepareAccount / auth.listAccounts (also from `onboarding.*` roots, slot 1st) | selected slot / {} | [Slot authentication](harness-accounts.md) owns the closed private execution-root and login-metadata projections; native roots and credential files never enter public account cards. |
| auth.call | harness(native enum。`antigravity-cli`は`auth.*`と`onboarding.*`の根から受け（再認証`relogin`は`auth.start`だけ）、Aitermの`antigravity`へ渡す。action `input`は`auth.input`/`onboarding.input`の根だけで、session_idと{text,submit?}か{key}のどちらか一つ), action、必要session/relogin/binding/digest/response | `{structuredContent,isError?}`だけ。content/log/envは渡さず、同parent client/authOptionsと固定projectからcwdを解決 |
| onboarding.prepareStartup | botId, text | null。親はlive contextと正規projectFilesでappend。任意pathなし |
| onboarding.startConversation | botId, message | null。既recordUser:falseの同messenger受付をawait |
| secret.created / question.created | item（保存済みmetadataだけ） | null。既notifications facadeへ渡す。秘密値を含めない |
| secret.completed / question.answered | botId, message | null。同messenger.enqueueUserTurnの実受付。秘密は場所と結果だけ |
| subscription.setupTest | botId | reply:string。親はfresh member/idleを確認し、同transport.setupTestを実行 |
| members.read | {} | `{id,name,harness}`だけの配列。parentの同members fresh口。usageが知らないharness(gemini-web等)はparentが`harness: null`にして行を残す(そのままだと全回答が無効になる。行を落とすと、そのBotのフォールバック席の`onboarding.prepareStartup`がBOT_NOT_FOUNDになる)。profile本文/path/画像なし |
| onboarding.ensureGuide | harness | 同3fieldのbot-guide一件。親はGUIDE_BOT_IDだけ既create/update |
| rooms.read | {} | `{id,memberIds}`だけの配列。既room fresh読取、本文/pathなし |

`createUsageRegistryPorts({effect,initialMembers})`でこれらのmetadataから既bots/rooms公開形を作る。初期ガイド以外のcreate/updateと未知fieldは拒否する。これがnative/clientや会話graphを二重構築することはない。

## 固定親effectsの接続helper

`src/usage-parent-effects.mjs:createUsageParentEffects({getServices,getFeatures,seatRuntime})`をMollyの親assemblyが呼ぶ。返却する(method,params,context)はusage channelで検証済みの検証済みの閉effectだけを同servicesへ接続する。ALS/authority/callback lifetimeは呼出元assemblyが所有し、helperはactorやleaseを生成しない。settings.changedはgetFeatures().onChangeの既apply参照を毎回取得し、未初期化ならUSAGE_EFFECT_UNAVAILABLE。settings.updateへ再入しない。

```mermaid
flowchart LR
  Channel[usage channel 検証済みeffect] --> Assembly[Molly ALS / opaque実context]
  Assembly --> Adapter[usage-parent-effects 閉method]
  Adapter --> Apply[getFeatures onChange / epoch]
  Adapter --> Registry[同bots / rooms fresh公開口]
  Adapter --> Accounts[execution.accounts prepare / list]
  Adapter --> Parent[同native client / messenger / notifications / transport]
  Adapter --> Project[固定seatRuntime membersProject / projectFiles]
```

auth.callは閉auth fieldだけを既client.agent_authへ渡し、親fresh Bot情報の固定projectと同authOptionsを使う。onboardingはbot-guide、通常authは選択harnessの最初のBotを使う。親resultのcontent/log/envは返さずstructuredContent/isErrorだけ。guide作成は既setup-guide JSONと固定GUIDE_BOT_IDだけ、prepareStartupは同親project口、seatRuntime無しでは親bot.projectのAGENTS.mdへ従来通り追記する。members/roomsはid/name/harnessとid/memberIdsだけを返す。subscription.setupTestはfresh Bot存在とidleを確認し既transport.setupTestをawaitする。購読writerは子に残す。

既公開Promiseの実completionが別にある場合も終端まで保持し、失敗は元code/status/effectを上流へ返す。helperの直接検証と親assembly/実C/署名native受入は分離する。

## 設定の保存世代と遅着error

private settings recordは`{type:'settings',revision,list,configurations,epochs}`。epochsは6featureごとの保存世代で、当該保存成功→onChangeの前に増加し、同recordを先に送ってから`settings.changed`へ渡す。これは未採用会話95a7のroutingEpochの成立を主張するものではない。共通integrationで会話sourceが入る場合は既routingStateとの一writer接続を保つ。

`settings.setError`はsystem専用`{id,epoch,error:{code,recovered?}}`。古いepochは409、nullclearは拒否する。保存済みerrorは明示updateか、`recovered:true`（起動時applyが再試行で成功した時だけ。同じepochかつ同じcodeのerrorだけを消し、別codeの新しいerrorは残す）で消す。親apply callbackは受け取ったepochを保持して返し、送信時の最新epochに付け替えない。初回applyはsettings private projectionのepoch=0を捕捉する。

quiesceは新requestを閉じ、処理中と同root effectの実終端まで待つ。親onChange中の遅着設定errorはEpiがlive root/effect相関を確認した後、`callback('settings.setError',params,system)`へ通す。pendingが無い/すでにquiescedのcallbackは拒否する。単なるcallback自己申告を根拠にしない。60秒不成立時のresumeにより古いquiesce結果は無効になる。

`exportState()`はquiesced/pending0だけで`bellteam.usage-volatile.v1`（epochs/errors/sessions/receipts/onboardingAuth）を返す。秘密値や全settingsをhandoffへ重複させない。native auth端末はcancelせず、closeは子の参照だけを破棄する。新子/戻しは同diskをread-onlyで読み、private handoffからメモリだけ復元する。


## 実装済みの受渡し上の注意

初回private投影は`projection.seed(initializeSettings返却,generation)`と`seed(initializeSubscriptions返却,generation)`で先行利用し、完全snapshotのcommitまでbootstrap順序を止めない。別の世代のseedが来た時は、commitしていない前の世代（途中で止まった候補）の仮置きと、その世代が進めたrevisionを捨てて受ける（a399。子は同時に一つ。commit済みの世代のやり直しは断る。状態図は`runtime/module-process.md`）。記録の読み方は`runtime/module-ipc.md`の「Records between halves that ship apart」に従う。`subscription`・`onboarding`・`auth`・`event`・`credentialRecovery`の行は、使う項目の有無と型だけを見て、知らない項目を断らない。`secret`・`question`・`settings`・`credential`の行は、親が保存した形のまま返すので、項目の一覧を閉じたままにする（秘密の近くへ余分な値を通さない）。full ready前に許すのはsystemによるsettings読取/epoch付きerror記録だけ。Owner/Bot業務はready後。

`onProjection(record)`はprivate ACK完了までのPromiseを返す。factoryはrevision順に公開し、ACK前の親effect発行と要求成功を抑止する。投影失敗は保存済み状態を巻戻さず、USAGE_PROJECTION_UNAVAILABLEで新入場を閉じる。閉じる理由は、親の写しが落ちた行の分だけ古いこと。出口は次の入場が行う全状態の再公開である（a500）: `snapshot()`と同じ行（settings・onboarding・auth・subscription・未決のsecret・question）を新しいrevisionでliveに公開し、全行のACKが揃った時だけ閉じを解く。途中で1行でも失敗すれば閉じたまま、次の入場がもう一度やり直す。再公開は同時に一つだけで、閉じていない時と、静止中・停止後には走らない。`usageResultValid(method,result,params)`と`usageProjectionRecordValid`をchannelの成功判定に再利用する。

createApplicationFeaturesは追加usageContext(method)を親capture factoryへ接続し、settings.onChange(id,config,{epoch})を呼ぶ。callBridgeは席の有無を`transport.runningBots(全メンバー)`の1回のpty_listで読み（Botごとに読むと人数分のtmux起動が保存の返事に乗る。本番140人で49.5秒、2026-11-14）、動いている各メンバーのstopForConfigurationを予約した後、ターン終了を待たずに保存結果を返す（保存を流したBot自身のターンは結果が返るまで終わらないため、待つと必ずUSAGE_IPC_TIMEOUTになる）。席を閉じられなかった遅着失敗（例: 配送の結末が不明な席のAITERM_TURN_NOT_TAKEN）は、その席の状態であって設定の失敗ではない。設定は保存・反映済みで、その席は次のcloseIdle/再起動で新しい登録を読むので、設定のerror（FEATURE_APPLY_FAILED「再度保存してください」）には書かず、stderrと診断SERVER_CALL_CONFIGURATION_FAILED（diagnostic_log=error code）だけに残す（本番2026-11-14で1席の失敗が設定errorとして残った）。将来のnative実終端を同Promiseが表しているかはexecution/共通接続の本人結果で確認する。

未採用会話作者95a7を同通常差分へ合わせる時は、factoryのrouting保存世代と既FeatureSettings.routingEpoch（同じrouting保存時に+1）を同じ値でhandoffする。facade.routingState()を既3effectへ接続する。会話readyで資格読取/全settings供給を追加しない。95a7採用や会話実結合の成立を本sourceから補完しない。

Onboarding.authの任意scalarは既HarnessAuth同様null/booleanへ正規化し、JSON IPCでundefinedが消えて公開型が崩れないようにした。外部認証の開始/入力や資格発行を試験していない。

## 入場と投影の状態遷移（a500 / a507c）

状態はusage子のメモリだけにある。`accepting`・`quiesced`・`stopped`は入場の状態、`projectionFailed`（閉じ）は親の写しが古い印で、別の軸。

```mermaid
stateDiagram-v2
  [*] --> 初期化中
  初期化中 --> 受付中: initialize完了（accepting）
  受付中 --> 静止: quiesce（新入場を閉じ、処理中を待つ）
  静止 --> 受付中: resume
  静止 --> 停止: close（pendingが0）

  state "投影の状態" as Projection {
    [*] --> 同期済み
    同期済み --> 閉じ: 公開が1行失敗（ACK無し）
    閉じ --> 再公開中: 受付中で停止前のrequestが来た（同時に1つ）
    再公開中 --> 同期済み: 全行のACKが揃い、その間に別の失敗が無い
    再公開中 --> 閉じ: 1行でも失敗、または別の公開が失敗
    閉じ --> 閉じ: 静止中・停止後（再公開しない）
  }
```

| 投影の状態 | 入力 | 次の状態 / 応答 |
| --- | --- | --- |
| 同期済み | 公開（settings・onboarding・auth・subscription・secret・question・event）がACKされる | 同期済み |
| 同期済み | 公開が1行失敗 | 閉じ。保存済み状態は巻戻さない。その要求は`USAGE_PROJECTION_UNAVAILABLE` |
| 閉じ | 受付中で停止前のrequest | 再公開中（settings・onboarding・auth・subscriptionと未決のsecret・questionを新しいrevisionでliveに全て公開） |
| 再公開中 | 全行ACK、かつ再公開の間に他の公開失敗が無い | 同期済み。その要求はそのまま通る |
| 再公開中 | 1行でも失敗 | 閉じのまま。その要求は`USAGE_PROJECTION_UNAVAILABLE`、次のrequestがもう一度やり直す |
| 閉じ | quiesce・resume・close・callback | 再公開しない（入場が閉じているか停止後、callbackは入場ではない）。閉じの間のcallbackも、終わりに`USAGE_PROJECTION_UNAVAILABLE`で終わる |

閉じの自力の出口は「次の入場による全状態の再公開」で、時間もプロセスの死も要らない（以前は出口が無く、利用量のプロセスが死ぬまで配達・起動・設定が全て断られた）。閉じが守るのは「親の写しが落ちた行の分だけ古いこと」で、再公開が全行ACKされるまで入場を閉じたままにすることでそれを保つ。

## usage固有channel/薄entry/probe（追加実装）

Root21:55の並行分担で、closed parent/child adapterと`src/usage-entry.mjs`/`scripts/probe-usage-runtime.mjs`をミカが所有する。既factory/DTOを再利用し、parent公開口ready/request/callback/control/drainIncoming/reaped/snapshotを共通runnerへ接続する。C/固定FD3,4,5/排他/世代controllerはEpiの公開窓口に従う。membersの共通MODULE_CONCURRENCYのroot/effect/callback各64・実completionを再利用し、private大snapshotはconversation-streamsのcredit/chunkを使う。actorは親opaqueから同channelが閉actorへ写し、子の自己申告や診断への秘密反射を認めない。

## 固有adapterの実接続

```mermaid
sequenceDiagram
  participant Parent as 親opaque/同usage admission
  participant Endpoint as runtime共通endpoint
  participant Stream as runtime共通stream/credit
  participant Child as usage child adapter
  participant Factory as 既usage factory
  Parent->>Endpoint: initialize generation/mode + private body marker
  Parent->>Stream: 同control IDのbootstrap/handoff body
  Stream->>Child: credit付きprivate body
  alt initial parent startup
    Child->>Factory: settings/subscriptions/services（既初期化）
  else cold parent restart
    Child->>Factory: read-only settings/subscriptions/services（handoff無し）
  else hot swap
    Child->>Factory: read-only restore（実handoff必須）
  end
  Factory->>Endpoint: seed/update projection + private ACK
  Factory->>Stream: snapshot recordを一件ずつ
  Stream->>Parent: onSnapshotStart→accept→commit ACK
  Child->>Endpoint: stateCompatibility / ready
  Parent->>Endpoint: captured actor付きroot又はlive effect callback
  Child->>Factory: 閉methodをdispatch
  Factory->>Endpoint: 12固定effect・実completion
  Child->>Stream: replyを逐次転送（callback予約laneを保持）
  Endpoint->>Parent: wire metadata後もbody/commit終端までcredit/completion保持
  Parent->>Parent: 子OS/IPC/pipe終端を確認
  Parent->>Endpoint: drainIncoming()
  Endpoint-->>Parent: 親effect/commit実終端
  Parent->>Endpoint: reaped()の後に次子
```

`createUsageParentChannel(child,{generation,admission,authorizeActor,onEffect,onProjection,onSnapshotStart,onSnapshotEnd,onSnapshotAbort,onDiagnostic})`はready/request/callback/control/drainIncoming/reaped/snapshotを公開する。optionsは`{usageLease,capturedAuthorization,usageEffect}`で、他moduleのopaqueや偽effectは拒否する。generationはruntimeの不透明文字列。初期controlはmode=settings（bootstrap/restore:false）→subscriptions→services。交換はmode=restore（bootstrap/handoff）一回で全復元を終える。controlの引数はgeneration/mode/streamed markerだけを小さい封筒へ、private bodyを同ID root streamへ送る。

onProjection(row,context)のphase=seedはprojection.seed、phase=updateはfacade.accept、phase=snapshotはprojection.accept。onSnapshotStartでbegin、onSnapshotEndでcommitし、完了PromiseをACKとして返す。初期readyはsettingsのprivate seed ACK後で、Owner/Bot業務はservices後だけ。交換のreadyは全restore/snapshot commit終端後。既graphの初回先行読取を、新子の完全業務readyと混同しない。

reply/control exportはstreamed markerと個別JSON recordを分け、`usageResultValid`とhandoff検証後の実body終端まで.completionを保持する。大snapshotを一つの巨大JSON配列へ組み立てず、record単位で既16MiB payload枠とcreditを使い、全件数/集計サイズの上限を新設しない。root replyの送信待ちは一列にし、callback予約laneを通常replyが消費しない。切断/metadata後body失敗はunknownで、OS/pipe終端のreaped前にroot/effect/callbackを解放しない。

親effectは同generation/root/actor/実leaseへ照合し、initialize controlから許すのはmembers.readだけ。callbackは親effectの実capabilityへ束縛し再帰effectを拒否する。診断は固定codeだけ、自由message/stack/body/秘密を渡さない。既HTTPの秘密/質問のknown errorを固定code/statusへ写し、authのAUTH_RESPONSE_NOT_ISSUEDだけは同codeからeffect=not_issuedを復元する。

entryはverifyUsageLocks()を通過後、固定rootのdispatcher/factoryだけを組む。probeはroot/Node26/fixed builtin C入口でstaged init→quiesce/export/resume→exit→OS終端を確認する。probeの正規UID/FD/mount成功はCentiの同source実物工程であり、当席のdirect Node IPC fixtureを代用しない。

共通endpoint/streamsはEpi f0588a34、lock verifierはEpi cc6ded63からのforeign input。独立した当席作者成果へ混ぜず原本を参照し、共通C/controller/readerの実装を複製しない。

切断時onSnapshotAbort(context)で未採用stagingをdiscardする。afterResult/commit callbackが遅着しても投影を採用せず、成功/.completionはreapedまで未確認のまま保持する。


parent channelのdrainIncoming()は共通endpointへ直接委譲する。controllerは子OS/IPC/pipe終端→受信済み親effect/afterResult commitの実終端→reaped→次子の順を必須とする。outgoingのreaped待ちcredit/.completionはdrainIncomingに含めず、子終了後も残る親処理を待つために循環を作らない。wire/業務は維持し、件数は共通MODULE_CONCURRENCYへ従う。


cold parent restartは既adoptionと保存済diskを読み、settings({restore:true})→subscriptions→servicesをhandoff無しで初期化する。volatile stateは新規のまま、保存値/依頼/秘密値のbytesと形式を保持する。mode=restoreのhotswapは実private handoffを必須とする。認証開始・入力、設定apply、通知の再発行を初期化に加えない。runtimeのstartPaused/activateはEpiの責任で、親private seed後に段階初期化し、activateで実resume/同admissionを再開する。

## installed reader/wrapperと安定facadeの結合

Epi固定`00a0dd59`の`createUsageProcess`/`prepareModuleRelease`を親公開口として使う。初期private seedからcreateApplicationFeaturesを構築し、subscriptions/services完了→activateの実resume後に既applyを初期化する。usage側の業務や親native graphを再構築しない。

親onEffectで受け取る同root contextはAsyncLocalStorage等の親closureで保持する。設定applyからのusageContext(method)は、live effect中かつmethodがeffectのcallback（`USAGE_CALLBACK_METHODS`=`settings.setError`、channelのcallback検査と同じ定数）の時だけ同usageLease/usageEffect＋system method限定opaqueを返し、controller.callbackへ渡す。それ以外のsystem method（例`onboarding.prepareStartup`）はeffectの文脈が残っていても新しいrootの通常入口へ進む（2026-11-15 a132: settings apply中に作られたcallBridgeの受け口がeffectのAsyncLocalStorage文脈を持ち続け、止まった席への通話配送の起動準備がcallbackとして送られ、`MEMBERS_NOT_ACCEPTED`/`USAGE_CALLBACK_UNAVAILABLE`で常に断られていた）。親admission閉鎖中に別rootを作らない。通常入口は新opaqueを同admissionのrootへ結び、実completion後にreleaseする。usage交換中（同admissionの`exchanging`）に届いた新root（effect callbackでない呼び出し）は拒否せず、actor認可だけをその場で同期に確かめてから、入場（同期`enter()`）を含む開始処理を`whenOpen`へ渡し、resume直後に同期で入場して始める（[members-admission.md](../execution/members-admission.md)のa127と同じ口、同じ`MEMBERS_EXCHANGE_HOLD_MS`=60秒の出口。出口では従来の`MEMBERS_NOT_ACCEPTED`を返し、捕えた認可を解放する）。開いている時とeffect callbackは従来どおりその場で同期に始める。戻り値の`completion`は保つ（2026-11-15 a133、Owner 11/08裁定：部品の交換は呼び手に見えない）。effect終了後に届くcallBridge停止失敗は設定のerrorに書かない（診断のみ。上記）。effect終了後やeffect外の仕事がsystem methodを呼ぶ時は、上の規則で新しいrootになる。結合試験は実createApplicationFeaturesでsettings.updateが停止の終了前に返ること、停止失敗が診断に残り設定errorが無いままhot handoffを越えることを確認する。

検証のinstalled reader正例/署名配置はCentiの実物工程に残す。新試験で実readerを呼ぶのは未配置版の拒否境界であり、旧process/PIDとavailableを保持する。正例の交換・戻しは明示descriptor DIと実Node IPC/既factory/親facadeで行い、固定C/UID1001/実署名/本番の成立に補完しない。

## 同image交換のusage業務fixture

Centiの限定handoffで`test/helpers/usage-native-business.mjs:createUsageNativeFixture({root,spawnProcess})`をusageが所有する。返却はcontroller/start/replace/verify/close/snapshot。既createUsageAssembly→実createUsageProcess/default prepareModuleReleaseを使い、署名descriptorやprovider/path/envの製品DIを追加しない。人工の閉effectだけが認証receipt/設定適用/通知受付を担当する。

```mermaid
sequenceDiagram
  participant Outer as Centi root配置 / 固定C観測 / driver
  participant Fixture as usage業務fixture / 安定facade
  participant Runtime as 同controller / default reader
  participant Child as 同source usage writer
  Outer->>Fixture: start（settings→subscriptions→services→activate）
  Fixture->>Child: 人工設定 / 秘密提出 / auth session
  Outer->>Fixture: replace（署名SHA、後にbuiltin）
  Fixture->>Child: 設定保存 / 親effectを保留
  Fixture->>Runtime: 同controller.replace(target)
  Runtime->>Runtime: default reader→quiescing
  Fixture->>Child: 同lease callbackでcaptured epoch error保存
  Fixture->>Runtime: effect / root実completion終端
  Runtime->>Child: export→旧OS/IPC/pipe終端→restore
  Fixture->>Fixture: 最新設定/epoch/error/秘密値/通知一回/session保持をassert
  Outer->>Outer: root/UID1001/C/lock/readonly/親gateway保持/cleanupを検査
```

snapshot/verifyの返却は有限のassert結果・counterだけで秘密値/path/auth receiptを含めない。ローカル直接試験は実Node IPCとdefault reader未配置拒否まで。signed正例と固定C/両native受入をその試験から主張しない。外側workflow/driver/署名fetch/rootprepare/cleanupはCentiが所有する。

fixtureは通常nativeと同じseatRuntime:trueでonboarding/subscriptionをstateへ保存する。各replaceの設定更新は旧世代で受付し、quiescing中に同lease error callbackまで終端する。新世代restore後に行うのは同期投影/秘密ファイルreadと人工auth.status（メモリreceiptだけ）で、追加業務保存を発行しない。外側が旧close時のregular file bytes/mode/mtimeをreplace返却直後に照合する。

## 交換時の購読認可

署名usageはpublic distribution profileを持つ。親は自身のprofileから得た既許可をprivate `bootstrap.subscription.developerAccessAllowed`（任意boolean）で渡せる。dispatcherは未知key/非booleanを拒否し、servicesからSubscriptionsの同名内部optionへ渡す。未指定は各版の既profileに従う。public親が環境変数だけで開発者免除を作ることや、HTTP/MCP要求からこの値を指定することはできない。runtimeは初回bootstrapのcloneを交換・cold restoreへ渡し、認可を作らない。保存形式・volatile handoff・唯一writerとread-only restoreは維持する。

```mermaid
flowchart LR
  Parent[親自身のdistribution profile] --> Bootstrap[信頼済private bootstrap]
  Bootstrap --> Runtime[runtime 保持済clone]
  Runtime --> Closed[dispatcher 閉keyとboolean検査]
  Closed --> Factory[usage services]
  Factory --> Subscription[Subscriptions 内部許可 / 未指定は既profile]
```

a540（#2431）以後のusageは購読を確かめず、この値を読まない。ただしa540より前のusage releaseは、`accessMode: developer` を受けてこの値が無いと自分のpublic profile（false）に従い、起動を断る（`SUBSCRIPTION_DEVELOPER_ACCESS_UNAVAILABLE`）。本体はusageの行より先に入れ替わるので、親は `accessMode: developer` の時、自身のprofileの値を渡し続ける（2026-11-24 Z188：渡さない本体が本番で起動1秒後に終了し、入れ替えが2回戻された）。a540より前のusage releaseへ戻せるサーバーが無くなったら、親から外す。

旧archiveは未知bootstrap keyを拒否する。親の入力生成・旧版への交換/戻しの互換条件は親assembly担当が保持し、旧public archiveへdeveloper認可を渡せば動くとは扱わない。新許可の保持には対応済親とusageが必要で、旧版の公開購読制限を解除しない。

## Fresh member identity at ordinary startup (2026-11-06)

Root appoints Molly temporarily for this two-contact correction; permanent owner Mica.

| Function | Public input/output | Failure boundary |
| --- | --- | --- |
| onboarding.prepareStartup | Existing system-authorized `{botId}` → await existing registry refresh → exact current identity lookup → existing onboarding instruction append | Fresh absent target remains BOT_NOT_FOUND; refresh failure propagates without cached fallback. No native/config/delivery state changes. |
| members.read effect admission | Existing closed empty params/root context additionally permits ONLY onboarding.prepareStartup | Existing context, actor authority, inherited members lease and result validation remain mandatory. Other root methods gain no permission. |

## Files registered to usage (2026-12-10, Trony ruling base-gaps t14)

`src/card-timelines.mjs` (card display rows for owner questions and secret requests; see support-and-runtime.md), `src/server-address.mjs` (server URL validation for subscriptions and notifications; also used by integration), `src/usage/vendor/login-billing-home.mjs` (vendored home part, see app-sessions.md). `src/usage-install-plan.mjs` is runtime's installer plan (same family as every other <module>-install-plan.mjs), not usage's.
