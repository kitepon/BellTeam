# 予定の公開受付・定義・発行

[担当の正本](README.md)。部屋定義/参加者/targetsの正本は[conversation](../conversation/rooms.md)。 **Room v2（2026-12-04）：部屋専用の予定のMCP 3道具とscheduler発行は撤去した。出荷済みクライアント（Apple/Windows）が部屋を対象に出すため、HTTPだけ不活性の互換を残す：GET /api/schedulesは部屋をschedules:[]のsourceとして含め、GET /api/rooms/:id/schedulesは{schedules:[]}、POST/PUT/DELETE/runは410 ROOM_SCHEDULES_RETIRED、部屋不在は404。クライアントが部屋対象を外したら削除する。**

## 予定：定義、発行、実行結果は別

```mermaid
flowchart TD
  Input["予定の編集"] --> Entry["共通MCP入力/席の検証<br/>またはHTTP認証"]
  Entry --> BotMcp["members.schedules-mcp<br/>Botの3道具"]
  Entry --> Http["members.schedules-http<br/>Bot/全覧/手動run（部屋は不活性互換）"]
  BotMcp --> Normalize["定義を検証・次回を計算"]
  Access --> Normalize
  Http --> Normalize
  Normalize --> Mutate["Registry別・owner別に<br/>予定文書を更新"]
  Mutate --> File["各ownerのschedule.json"]
  File --> Due["runDue<br/>enabled・期限・停止を確認"]
  Due -->|"polling deadline reached, even before nextRunAt"| Expire["Dispatch expiration without claiming a command run"]
  Expire -->|"no process spawn"| Disable["Disable the matching schedule revision"]
  Disable -->|"saved disabled"| ExpiryNotice["One notice to connected task lane or owning Bot"]
  Disable -->|"write failed"| Due
  Due -->|"command or prompt is due"| Claim["claimDue: 同tupleを検証して消化保存"]
  Claim -->|"成功の最新snapshotだけ"| Prompt["Botへpromptを発行"]
  Claim --> Command["Bot projectでcommandを開始"]
  Claim --> NoGrant["null/応答不明は発行0・再送0"]
  Command --> Finish["背景の終了<br/>中断は通知0"]
  Finish -->|"notify=result かつ 0"| Result["結果文を予定ownerBotだけへ<br/>既配送・Ownerへは出さない"]
  Finish -->|"notify=result かつ 75"| Pending["未完: 通知0<br/>次回の確認を待つ"]
  Finish -->|"既定の0"| Quiet["通知0"]
  Finish -->|"既定の非0/実行例外"| Failure["同じ失敗結果を既配送へ"]
  Finish -->|"notify=result の非0(75を除く)/実行例外"| ResultFail["予定ownerBotだけへ失敗文&lt;br/&gt;Ownerへは出さない"]
  Failure --> OwnerBot["scheduler → 予定ownerBot<br/>既配送で修理開始"]
  Failure --> Owner["予定ownerBot → Owner<br/>既通知を保持"]
  OwnerBot --> Delivery["両受付の成功/失敗を回収<br/>片方失敗でも他方を試す"]
  Owner --> Delivery
  File --> Manual["手動run<br/>予定時刻は変えない"]
  Manual --> ManualRun["配送 / commandの同じ窓口へ<br/>発行の記録は更新しない"]
```

| 段階 | caller → 関数 | 契約 |
| --- | --- | --- |
| 編集 | HTTP/MCP → Registry.setSchedule → `mutateSchedules` | 既存IDの存在を確認しrevisionを増やす。prompt/commandはちょうど一方 |
| 次回計算 | `normalizeSchedule/intervalDaysNext/cronNext` | once/cron/interval_days/interval_hours。timezoneと暦日で計算。disabledはnextRunAtなし |
| 更新の順序 | `mutateSchedules` | registry実体とownerごとの短命Promise。read→edit→write、finallyで解放。配送queueではない |
| 自動発行 | `BotScheduler.runDue` → claimDue → dispatch | 同module leaseでfresh読取/消化保存/発行受付。claim前と発行前に停止世代を検証。null/不明は発行0、消化を戻さない |
| 実行記録 | 各Registry.claimDue/skipDue | revision/nextRunAt/enabled/期限を照合し保存。成功時は消化前の最新snapshot、競合はnull。markScheduleRunは互換用に残し自動発行では使わない |
| command | `runCommandSchedule/performCommandSchedule` | jobを登録しAbortSignalを渡す。発行と終了を分け、成功/中断では失敗通知を出さない。`notify=result`の0は結果配送、75は未完で通知0 |
| command結果配送 | `performCommandSchedule` → 既`Messenger.sendmessage` | `notify=result`かつ0の時だけ、終了コードと既末尾5行（stdout優先）を`from:scheduler,target:bot.id`で一回。Ownerへは送らない。配送失敗は元reportErrorへ。job再実行/再送はしない |
| command失敗配送 | `performCommandSchedule` → 既`Messenger.sendmessage` | 元結果の非0/例外から同じ失敗文を予定所有BotとOwnerへ各一回。両方の受付完了/失敗を回収し、配送失敗を伝播。job再実行/通知再送はしない |
| command停止 | AiControl → `interruptCommands` | 全jobへ先にabortし、completionを集めstopConfirmedを確認 |
| Body停止 | Body close → `shutdownCommands` | 停止flagを先に立て、予定commandと待ちcommandを全てabortして待つ（pause状態は変えない）。以後claim・command開始をしない。中断した`once`は再実行せず、予定所有Bot（接続予定はtaskの担当Bot）へ中断を1通保存。繰り返し予定は次回時刻に実行。手動実行は通知しない（予定は残る） |
| 手動 | HTTP run → `runBotSchedule` | 既存予定を読むがmarkScheduleRunしない。返却202は発行まで |
| 全体再開 | AiControl → `prepareResume` | 進行tickを待ち、同leaseで停止解除要求時刻以前の**反復予定だけ**skipDue（lastRunAtと新revisionを保持）。`once` は触らず、再開後のrunDueが一回実行する（[AI stop and one-time schedules](#ai-stop-and-one-time-schedules)） |
| 定時の席整理・退役予定GC | `pruneRetiredSchedules` / `runNightlySessionRestarts` | 東京03時、当日一回。同じtickの期限予定のclaim/発行のあと、(1) 無効化済みの一回予定（`once` で `lastRunAt ?? at` から24時間経過）・完了済みターン終了継続（`after_turn` で `lastRunAt` から24時間経過）・`until` 期限切れから24時間経過した無効予定・消化後24時間経過（または接続先工程終了済み）の無効 `connect` 予定を revision 一致確認の上で `removeSchedule` で自動削除（`until`/`connect` を持たない通常の休止中反復予定は保持）、(2) idleかつ生きた席（`isRunning(bot,{liveOnly:true})`）でThroughline完了ターン閾値以上の席を最大8並列で再起動する |
| command予定の重複 | `dispatchBotSchedule` | 同じBot・同じ予定の前回commandがcommandJobsに生きている間、予定による発行は飛ばす（stderrへ一度知らせる）。手動の「今すぐ実行」は飛ばさない。席を通さない経路のstdout/stderrは末尾1MiBだけ残す |
| 名簿の読み | `refreshRoster` | tick・after_turnの名簿は`readCached`（無ければ`refresh`）。投影が古い/無い時だけ読み直す |

予定定義と文書共通処理は基底のBotRegistryから`schedule-definition.mjs`と`json-file.mjs`へ移し、Bot/roomが直接使う。BotRegistryの既exportは互換窓口として残す。[整理案D2](../../detail-status.md#d2-機能の所有者を経由している共通処理を分離する)はこの依存方向を対象にする。時刻計算やwriter順序を作り直す必要はない。

## 公開handlerと初回登録

### command結果のデータフローと状態所有

全体DFDの[P4 メンバー・予定](../../data-flow.md)から、既conversation.messagesとruntime.seat-processへ接続する詳細。機能構造は上図、データ方向は次表を正本とする。

| flow | 発信元 → 受信先 / データ | 状態所有・失敗 |
| --- | --- | --- |
| SC1 | Registryの消化済snapshot → scheduler / bot.id・project、schedule.id・name・command | 予定定義/claimはmembers、親commandJobsはscheduler。消化を戻さない |
| SC2 | scheduler → runtime.runShellCommand / command・cwd・AbortSignal | 実process、UID、環境、stdout/stderrの回収と実終了はruntime |
| SC3 | runtime → scheduler / 元code・signal・stdout・stderr又は元実行例外 | 既結果を通知結果で上書きしない。job中断は配送0。既定の正常code0は配送0。`notify=result`の0はSC8、75は配送0 |
| SC4 | scheduler → conversation.messages / 既末尾5行と予定IDを含む失敗文 | `from:scheduler,target:bot.id`で修理担当へ、既`from:bot.id,target:user`でOwnerへ各一回（`notify=result`の予定はBotだけ。Ownerへは出さない）。本文は同じで、新しいincident本文の読取/転送を足さない |
| SC5 | conversation → scheduler / 各既配送の受付結果又は失敗 | `Promise.allSettled`で片方の失敗による短絡を避け、失敗は元のreportError経路へ返す。受付はAI修理完了の証明ではない |
| SC6 | conversation → 既会話writer/通知・execution / 配送記録・Bot起動又は停止拒否 | 会話記録はconversation、Owner可視性/Pushはusage、実AI配送/全体停止はexecution。親の消化済leaseを再利用せず既sendmessageの新受付を使う |
| SC7 | command/backup producer → 既私有incident / 元rc・error・詳細 | incidentはproducer所有のまま。schedulerに新daemon/queue/incident storeを増やさず、元commandも再送しない |

| SC8 | scheduler → conversation.messages / 予定IDと終了コード0、既末尾5行を含む結果文（gemini-web席宛ては予定IDの札・コマンド文字列・終了コードを含まない平文、[README](README.md)）。予定を指す文には平文のID（「（ID: …）」「この予定のID: …」）を添え、remove_scheduleがlist_schedulesなしで使える | `notify=result`のBot予定だけ。`from:scheduler,target:bot.id`で一回、Ownerへは送らない。受付/失敗はSC5と同じく元reportErrorへ。眠っている席を起こすのは既配送(execution)の所有 |
| SC9 | (なし) | 予定は稼働中の判定へ何も渡さない。有効な `notify=result` の予定も実行中のcommand jobも、Botを稼働中にしない（Owner 2026-11-14「予定機能に例外を作りたくない」。自分のscript/CIの待ちはCLIの中で数える）。registry.watch はイベントの botIds（無い・all:true は全Bot）を requestAfterTurn へ渡す。after_turn/currentTurnは変えない |
| SC10 | members child → parent / effect `schedules.connectionRemoved {botId, schedule:{id,name,command,connect}, removedBy?}`, no result | 接続つき予定を共通`removeSchedule`/Bot削除が永続削除した**後**に子が一度送る（`BotRegistry.onScheduleRemoved`、子のdispatcherが設定）。親は`scheduler.releaseConnection(botId, schedule, options, removedBy)`でLatticeの`condition remove`を呼ぶ。`removedBy`は`removeSchedule(id, scheduleId, {removedBy})`の呼び手（`remove_schedule`は呼んだBotのID、Owner画面/HTTPは`owner`）で、省略は不明＝自分ではない扱い。親から子への`schedules.remove`要求も任意の`removedBy`を持ち、子のdispatcherが`removeSchedule`へそのまま渡す。`removedBy === botId`の時だけ親のschedulerがLatticeを呼ぶ前に予定IDを1日・最大1000件だけ記憶し（メモリのみ、親の再起動で消える）、`scheduler.selfRemovedIds()`で読める（読取effect `schedules.selfRemoved`の配線は統合側）。子はLatticeを呼ばない。親へ届かない/失敗は子のstderrに残し予定の削除を戻さない |
| SC11 | members child → members writer / `connect {project,plan,task}`、`template {kind,params,until}` | 保存は子。`connect`はcommand予定だけ（prompt/after_turn/`notify=result`と併用不可）。更新で省略すると保持。`connect`の変更・脱落は`SCHEDULE_CONNECT_CHANGE_REFUSED`（削除して作り直す）。`template`は元commandのままの間だけ保持し、commandを手で直したら捨てる |
| SC12 | scheduler → conversation.messages / 失敗文（接続つき予定） | **接続つき予定だけ**SC4の宛先が変わる：Ownerへ送らず、工程のlane Botへ一回（laneがBotでなければ予定所有Bot）、予定は止める（本体 #1604/#1605）。非接続予定のSC4/SC5は不変 |

配送が失敗した時は両宛先の試行を終えてから一つなら元例外、複数ならAggregateErrorを返す。元command結果は変更せず、別の成功結果へ置換しない。手動runも同じdispatch窓口を通る。予定schema/保存/claim/停止・runShellCommand/親assembly/通知内部に変更はない。

| 所有する窓口 | 入出力と検証 |
| --- | --- |
| `src/members/schedules-mcp.mjs` | botScheduleToolsがBot用3道具の説明とschemaを提供し、scheduleToolHandlersがset/list/removeを処理。入力は`{registry,from,args}`、返却は既`{schedule}`/`{schedules}`/`{removed}`。botId省略はfrom。`set_room_schedule/list_room_schedules/remove_room_schedule`は撤去（呼ぶとTOOL_NOT_FOUND） |
| 共通MCP入口 | tool存在/入力キー/active呼出席/台帳refreshを検証後、3道具を登録・委譲。予定入力を共通入口へ複製しない |
| `src/members/schedules-http.mjs` | createScheduleApi({bots,rooms,scheduler})がBotの予定CRUD、全予定一覧、手動runを担当。既`http-schedule-api.mjs`は同exportの互換re-export。`/api/rooms/*/schedules*`は上記の不活性互換だけ（roomsは存在確認と一覧のsourceにのみ使う） |
| 手動run | POST `/api/bots/:id/schedules/:scheduleId/run`。既scheduler.runBotScheduleへ渡し、202/{ran:id}。scheduler不在503、発行時刻/revisionの記録は更新しない |

Room v2の撤去差分：mcp-toolsのroomScheduleTools登録と`rooms`委譲、schedules-httpの部屋分岐、schedulerのroom source/dispatchRoomSchedule/runRoomScheduleとconstructorの`rooms/roomMessenger`、application-servicesのそれらの受け渡し。RoomRegistry自体の予定保存（conversation所有）は本差分で触れない。

## 名簿と予定の対象集合

```mermaid
flowchart LR
  Active["BotRegistryのactive Map"] --> List["GET /api/bots<br/>利用者向け名簿"]
  Pending["削除未完のreceipt"] -->|"deleting=true"| List
  Active --> Schedules["GET /api/schedules<br/>active Botのsources＋部屋（schedules:[]）"]
  List -->|"既deletingを任意で読む"| Apple["Appleの期待対象<br/>deleting!=trueのBot"]
  Apple --> Check["sourcesとactive期待集合を照合<br/>既検査を維持"]
  Schedules --> Check
```

利用者向け名簿は削除途中のBotを表示に残す。一方、予定の実行対象と全予定のBot所有者集合はactive台帳だけを使い、pending receiptを再採用しない。予定0件のactive Botもsourcesの所有者として含める。部屋は互換のためschedules:[]のsourceとして返す。

[Apple利用側](../apple/README.md)はGET /api/botsの既`deleting`を任意fieldとして読み、trueのBotを期待する予定所有者から除く。fieldが無い従来のBotはactiveとして扱う。active所有者の欠落を含む既検査は維持する。Appleのdecode/表示/照合の内部はApple担当の正本で管理し、ここへ複製しない。

削除未完の修理はmembersの[削除契約](deletion.md)、Appleの期待集合の解釈はApple担当が持つ。名簿件数とsources件数の差だけでHTTP不正や削除完了を判定しない。HTTP200、payloadの意味の検証、実削除の完了は別に扱う。この参照追加は既契約の明記であり、新field/ルート/実削除操作を追加しない。

## 全予定一覧の有限集約

```mermaid
flowchart LR
  HTTP["認証済みGET /api/schedules"] --> Owners["active Bot"]
  Owners --> Read["各Registry.listSchedulesを一件ずつawait"]
  Read --> Sources["空予定も含め全sourcesを同順に保持"]
  Sources --> Next["次の所有者"]
  Next --> Read
  Sources --> Done["全件成功後だけ200"]
  Read --> Error["拒否/読取失敗はそのまま共通HTTPへ伝播"]
```

全予定の集約は既プロフィール一覧と同じ逐次収集を使う。所有者数によるPromise.allの一斉発行で、単一要求だけで[共通IPCのroot64枠](../runtime/module-ipc.md)を超えないようにする。Bot/部屋の返却順・名前・予定0件のsources・JSON形式を保ち、一件失敗した時は部分一覧を返さず後続読取を止める。rooms.refreshの失敗も伝播する。別要求の混雑や交換中の拒否は既公開契約に従う。所有者間の一括snapshot保証は追加しない。

これは予定一覧の既入出力・失敗契約内の修理である。read pin/認可・IPC上限・Registryの保存・予定発行は各担当の既契約を使う。実IPCの64/65所有者反例で単一要求の構造欠陥を確認したが、2026-11-04 13:43の障害原因は当時の件数/live/要求IDが欠測のため未確定。

## 確認範囲

`test/member-schedules.test.mjs`が専用handlerと共通登録、Bot対象省略/指定、Registry例外の同一性、部屋予定道具の不在、互換exportを確認する。`test/http-schedule-list.test.mjs`が全予定一覧（Botのみ）、`test/http-feature-routing.test.mjs`が手動runの経路を確認する。予定発行の実データやnative、本番へ操作しない。

図はhandler所有からroom-access接続を除いた（部屋予定撤去）。予定の入出力・保存・発行・失敗の意味はBot予定について既契約内。

## 独立更新での予定発行

schedulerは親に同じ実体を保持し、membersAdmission（transportの同一実体、又は共通組立から注入）で一tick/手動run/prepareResumeのrootを取る。Botのrefresh/list/claimと配送の第2内部引数に同`{membersLease}`を渡し、Roomの唯一writerへも同contextを渡す。MollyはAiControl.admitをadmitWorkへ注入し、claim前/発行直前に同じ全体停止世代を検証する。03時maintenanceはこのtick leaseの外で既transportの入場を使い、既commandJobs/maintenanceDateは親に残す。

commandは親jobを同期登録し、完走を待たずmodule rootを終える。同leaseのnotify受付までの実completionはKiro transportが追跡し、その後のAI完走はdrainに含めない。

応答不明のclaimは親の短命unconfirmedClaimsで同tupleの再要求を抑制する。新revision/次時刻又は削除を観測すると解除。永続発行台帳や自動再送queueは足さず、親全体再起動の履歴保証へ広げない。保存後・発行前の喪失では未配送が残り、lastRunAtは配送成功ではない。[固定契約](module-update.md)の範囲である。

本差分はN102 020c84→fc7ec352→7e4fb90eのRoom claim/skip・同lease会話adapterが前提。作者席ではこの本人3commitをmergeした隔離開発checkoutで検証する。Molly通常候補は同本人sourceを既に取り込んでおり、N102内部を当席で変更しない。新scheduler境界6件と既関連33件の原本は自席integrations/members-module-update-20261103のscheduler-members-lease-tests.log/scheduler-claim-tests.log。Kiro gate内部/実IPC/実AI/配布成功の証明には使わない。

## conversation子導入のcaller context

```mermaid
flowchart LR
  Reserve[共通moduleOperations.withContext / 両入場] --> Accepted[親schedulerの同opaque context]
  Accepted --> Fresh[Bot refreshとlistSchedules]
  Fresh --> Claim[唯一writer claimDue/skipDue]
  Claim --> Delivery[同contextで既配送]
```

runDueのrefreshは他の読取/claimと同じ内部optionsを受ける。conversation導入時はconstructorのmoduleOperationsへ共通createModuleOperationContextの実体を注入する。tick/prepareResume/手動runはwithContext(operation, context?)で最初のfresh/消化前に両入場を予約し、親opaque contextをcloneせず読取/claim/skip/配送へ渡す。既contextはassertされた継続で、新予約/finishを増やさない。一方拒否なら作用0、accepted後unknownは再送0。provider未注入の既builtinは従来membersAdmissionだけを使う。両入場の原子性・channel逆effect束縛・交換mutexは共通/runtime所有で、このcallerは再実装しない。

直接境界はtest/members-conversation-operation.test.mjsのcaller用providerと、test/members-module-operation-integration.test.mjsで確認する。conversation gateは別MembersAdmissionによる機構fixtureで、Kiro実lifetime gate/実IPC/実予定発行を証明しない。

## Turn-end continuation (`after_turn`)

Owner contract, 2026-11-08. Bot schedules add `kind=after_turn`: one prompt-only delivery, no clock fields. Creation/update binds the owning Bot's current execution turn; with no current turn it becomes eligible immediately. List returns `state: waiting-for-turn-end` while enabled. Removal and replacement use the existing owner writer and revision. Room schedules keep their clock-only contract.

```mermaid
flowchart TD
  Set[Bot set_schedule / HTTP set] --> Snapshot[Execution public currentTurn snapshot]
  Snapshot --> Save[Members writer stores afterTurn + revision]
  Save --> Changed[Existing registry change notification]
  Terminal[Execution public watchCurrentTurn: every state/identity change] --> Reconcile[Scheduler reconcile after_turn]
  Changed --> Reconcile
  Reconcile --> Current[Execution public currentTurn snapshot]
  Current -->|captured turn still current| Wait[waiting-for-turn-end]
  Current -->|no captured turn / captured turn ended| Claim[Members CAS claimAfterTurn]
  Wait -->|public terminal event| Reconcile
  Claim -->|latest enabled revision only, disable before dispatch| Deliver[Ordinary scheduler Messenger delivery]
  Deliver --> Next[Execution queues next turn and wakes dead seat]
```

| Flow | Public handoff / ownership |
| --- | --- |
| AT1 | BotRegistry.setSchedule captures execution's current turn snapshot through an injected public snapshot; members child obtains it through `schedules.currentTurn` parent effect. External input cannot choose a turn ID. Existing execution identities are reused. |
| AT2 | Members schedule.json owns `afterTurn` ({state:working/idle/unknown,turnId:string/null}), revision, enabled, lastRunAt, nextRunAt=null. Definition rejects command and all clock fields. State is waiting-for-turn-end while enabled, completed when consumed, disabled when explicitly disabled. |
| AT3 | Execution owns active-turn identity and all normal/error/stop terminal events. Scheduler uses only public snapshot/subscription, including after an engine change; execution internals remain execution-owned. |
| AT4 | Registry change after save and execution terminal event request reconciliation. Snapshot comparison after the durable save closes the end-during-save race. Startup reconciliation recovers persisted waiters whose captured turn has already ended. No clock tick wakes an after_turn continuation. |
| AT5 | `claimAfterTurn(botId,scheduleId,expectedRevision,expectedAfterTurn,ranAt)` uses the existing per-owner writer. Exactly one caller receives the latest pre-consumption snapshot; replacement/removal/disabled or duplicate event yields null. It disables before ordinary dispatch. |
| AT6 | Scheduler uses the existing module operation context, stop admission, and `dispatchBotSchedule` Messenger path. A prompt enters the ordinary next-turn delivery path; no execution-internal access or separate queue is added. Existing explicit global AI stop remains authoritative. |
| AT7 | A members module exchange closes admission for about a second. The shared module operation context enters members admission directly and was refused at once (`MEMBERS_NOT_ACCEPTED`, nothing started), so the scheduler logged `BellTeam scheduler error` on every members update and dropped the after_turn reconciliation requested in that window (turn-end events and the new generation's registry change), which nothing retried. A fresh scheduler run (runDue, runAfterTurn, prepareResume; no caller context) now passes its context reservation to `MembersAdmission.whenOpen(enter)`, which runs it synchronously while admission is open: at once, or right after `resume` (re-checking, so a new close waits again), with the existing `MEMBERS_EXCHANGE_HOLD_MS` (60 s) self-exit to the existing refusal when no resume comes. There is no await between the open check and the reservation, so a close cannot fall in between. Runs with a caller context keep their lease and never wait. |

Affected scope: schedule-definition, BotRegistry writer/CAS, members request/effect/facade/assembly, parent scheduler wiring, Bot MCP description/schema and HTTP's existing delegated path. The scheduler and parent wiring remain body-resident; members child definition/storage/MCP are distributed in members. The execution handoff is owned and tested by Kiro. A focused schedules test covers binding, delayed/immediate activation, update/remove/duplicate-event races and input rejection. Existing clock schedule behavior is outside this change.

Execution agreement (Kiro): `transport.currentTurn(botId)` returns `{state:working,turnId:opaque}` / `{state:idle,turnId:null}` / `{state:unknown,turnId:null}`. `watchCurrentTurn(listener)` emits every snapshot change, including unknown resolution. Offline/dead seats are idle. Live unknown observations resolve on the existing seat observation poll or seat closure. Unknown at save persists as unknown; first resolved working CAS-binds that identity, first resolved idle consumes it. No timestamp field is used. A stale observation may miss intervening turns; the first resolved working identity is the recoverable binding. Ordinary delivery to another already-started turn can steer it; scheduler does not create a private execution queue.

AI global pause defers after_turn dispatch. The parent subscribes to the existing AiControl change event and reconciles after enable; no timed wake is required. Native turn-change events reconcile only that Bot; startup and registry generation/change events reconcile the current owners.

Released-client edit compatibility: existing Apple/Web editors map an unknown kind to cron. To prevent overwriting the saved continuation, BotRegistry rejects replacing an existing after_turn with another kind (`SCHEDULE_AFTER_TURN_REPLACE_REQUIRED`, 409); after_turn prompt/name/enabled updates remain valid. Clock fields on after_turn remain invalid. An intentional clock schedule is created after deleting the old continuation through the existing remove path. This validation protects the saved definition and adds no runtime waiting state. HTTP PUT checks this before members input normalization so released editors receive the explicit error even when their fallback cron expression is empty. POST/MCP replacement is also protected by the owning writer.

## AI stop and one-time schedules

Owner decision, 2026-12-31 JST: when the AI stop ends, every one-time (`once`) schedule whose time passed during the stop **runs**, command and prompt alike. Repeating schedules skip the missed times (unchanged). `after_turn` has no clock time and is unchanged.

```mermaid
flowchart TD
  Off[AiControl: stop requested off] --> Prep[scheduler.prepareResume: wait for the running tick]
  Prep --> Kind{enabled and nextRunAt <= request time}
  Kind -->|repeating| Skip[skipDue: advance nextRunAt, keep lastRunAt]
  Kind -->|once| Keep[not touched: stays enabled with its past nextRunAt]
  Skip --> Save[save paused=false]
  Keep --> Save
  Save --> Tick[next runDue, within 15 s]
  Tick --> Claim[claimDue: disable and set lastRunAt]
  Claim --> Admit{admission check}
  Admit -->|passes| Dispatch[command job, or prompt to the Bot]
  Admit -->|stop arrived| Restore[enableAfterDisable: same once is due again]
```

No new saved state: a caught-up schedule is an ordinary due `once` (`enabled`, past `nextRunAt`).

| State of a once schedule | Event | Next state |
| --- | --- | --- |
| enabled, not yet due | AI stop | unchanged; nothing is claimed while paused (runDue returns) |
| enabled, not yet due | time passes during the stop | enabled, due |
| enabled, due | Body restarts during the stop | unchanged (saved schedule, saved paused=true) |
| enabled, due | resume succeeds | claimed by the next tick: disabled, run once |
| enabled, due | resume fails (refresh, skip or save) or a new stop arrives before it completes | unchanged; runs at the next successful resume. Repeating schedules may already be skipped |
| enabled, due | removed or disabled during the stop | never runs |
| enabled, due | edited during the stop | the edit wins: a future `at` runs then, a past `at` runs at resume |
| enabled, due | second stop before its claim | unchanged; runs at the next resume |
| claimed, not dispatched | second stop (admission check before dispatch throws `AI_GLOBAL_PAUSED`, or `BOT_STOPPED` when a stop and a resume both happened during the claim) | enabled, due again (restored in the same members lease, only while the saved revision is still the claimed one; an editor wins). Nothing was sent, so it still runs once. A failure after dispatch started is never restored |
| running command | second stop | aborted and **not** run again (it may have acted already). No notice: nothing is delivered while stopped. A connected 接続 stays open until the 03:00 removal of the disabled schedule releases it (the first 03:00 JST pass at least 24 h after `lastRunAt`, so 24 to 48 h) |
| prompt handed to delivery | second stop | the delivery follows execution's stop rule; the schedule does not send it again |
| running or claimed | Body stop | unchanged rules: not run again; a running command sends the interrupted notice |
| connected, due | resume | its command runs; exit 0 resolves the 接続 and releases the task, other exits (75 included) notify the lane once ([Connected schedules](#connected-schedules-connect-a164)) |
| connected, due, task already done / retired / gone | resume | removed without running (unchanged) |
| once with `template.until` already past | resume | settles once as `deadline passed` (exit 1; the check itself is not run, as the hard deadline says): the connected lane, or the owning Bot (`notify=result`, plain command), is told once |

All caught-up schedules are dispatched in the first tick: commands run side by side, prompts are handed over one after another, in no promised time order.

## Command result delivery (`notify=result`)

Owner ruling, 2026-11-12 14:45 JST (via Snow White, Trony a26). A Bot waiting on a script, background job or CI check must be told when it ends, without an in-session watcher and without a fake failure shown to the Owner.

Bot command schedules accept an optional `notify`: `failure` (default, existing behavior) or `result`. `result` requires `command`; prompt and after_turn schedules reject it (`SCHEDULE_NOTIFY_INVALID`). Repeating `notify=result` schedules (`cron`, `interval_days`, `interval_hours`) require a hard deadline `until` (ISO timestamp, or `template.until`; `SCHEDULE_UNTIL_REQUIRED` 400 when omitted on new/command-edited schedules, `SCHEDULE_UNTIL_INVALID` 400 when malformed or passed on non-repeating / non-waiting schedules). Each scheduler tick checks the deadline of enabled repeating `notify=result` and connected command schedules before checking `nextRunAt`. Expiry uses the existing command job path without claiming a regular run or spawning a command. An in-flight command retains the existing job exclusion. After a successful disable, the owning Bot receives one notice, or the connected task's lane Bot receives it if the schedule is connected. A failed disable is retried on a later tick. A `once` schedule with `notify=result` treats exit 75 as a failure. The default `notify` is stored as absent, and legacy stored `notify=result` schedules without `until` still load and accept non-command updates (`name`, `enabled`).

| Exit of the command | Default (`failure`) | `notify=result` |
| --- | --- | --- |
| 0 | no message | result message to the owning Bot only (SC8) |
| 75 (EX_TEMPFAIL, "not finished yet") | failure to Bot + Owner | no message; a repeating check runs again at its next time |
| other non-zero, signal, runner exception | failure to Bot + Owner (SC4) | failure to the owning Bot only (target `bot.id`); never to the Owner (PW9, [process-waits.md](process-waits.md)) |
| aborted by AI stop | no message | no message |

Caller limits (SEC-173(a)): `set_schedule` / `remove_schedule` from a remote seat (the caller Bot has `terminalId`) or a fork act only on the caller's own Bot (`botId` omitted or equal to `from`; else `SCHEDULE_FOREIGN_BOT_FORBIDDEN` 403), and a fork never stores a `command` or `template` (`SCHEDULE_COMMAND_FORK_FORBIDDEN` 403). Read-time checks, no stored state. A container seat is unchanged. A seat clone follows exactly the rules of its local main seat (no clone check). Its schedule is the Bot's schedule, stores no clone identity and outlives the clone; a command runs in `bot.project`, prompt and `notify=result` deliveries go to the main seat, `after_turn` binds to the main seat's turn, and seat-clones counts a schedule as `other_wait`.

Usage: a one-shot job is `kind=once` with `at` now and the job itself as the command. A repeating check is cron/interval whose command exits 75 while pending and 0 with the result text when the awaited thing has ended. The awaited thing's own failure (CI red) is a finished check: exit 0 and say it in the output. Non-zero means the check itself broke, which keeps the existing Owner-visible failure contract. The woken Bot removes its repeating check with remove_schedule.

shortcut: the scheduler does not disable a repeating check after its result; a check still enabled at its next time runs again. Upgrade to a revision-CAS disable on the existing owner writer if Bots miss removals.

Update compatibility: `setSchedule` keeps the stored `notify` when an update omits the key, so released Apple/Web editors that drop unknown fields do not silently turn result delivery off. `notify=failure` turns it off explicitly.

Release order: the parent validates members results with its own `members/protocol.mjs`, so the body that accepts `notify` must be live before or with the members module that lets Bots save it. No new connection, queue, daemon, execution contract or runtime change: SC8 uses the same `Messenger.sendmessage` and scheduler actor as SC4 and prompt schedules.

## Connected schedules (`connect`, a164)

Owner go 2026-11-15 (via Trony, task a164; design: Flora `bot-7e777fe5/docs/a164-schedule-connect-design.md`). A command schedule can be the condition of a Lattice 他条件に接続; it is one one-shot check. The scheduler (body, #1604/#1605) reads `schedule.connect`: exit 0 → `todo connect condition resolve`, then disable; 75 → nothing (a `once` schedule is disabled at claim, so 75 there is a failure); any other exit, signal or a failed resolve → ONE notice to the lane Bot (fallback: owner Bot, never the Owner), schedule disabled, 接続 left open.

```mermaid
flowchart LR
  Save[set_schedule connect / template] --> Expand[members: template expands once to command]
  Expand --> Store[members writer stores connect, template]
  Store --> Add[parent assembly: condition add via BotScheduler.runLattice]
  Add --> Wait[parent facade: waitForCompletion for add only]
  Wait -->|success or unchanged| Saved[Return schedule]
  Wait -->|not_accepted on create| Remove
  Wait -->|unknown| Keep[Keep schedule and report ID]
  Run[body scheduler: each run first reads the task, todo show] -->|task done, retired or gone| Gone
  Run -->|task still open| Deadline[check deadline]
  Deadline -->|expired| Settle[0 resolve+disable / 75 wait / else lane notice+disable]
  Deadline -->|not expired| Cmd[runs command] --> Settle
  Remove[remove_schedule / HTTP DELETE / Bot deletion in the child] --> Gone[members writer: schedule durably gone]
  Gone -->|SC10 effect| Release[parent scheduler.releaseConnection: condition remove]
```

The signed Members child owns definition, storage and removal reports. The Members scheduler runs in the parent. Its three-argument `runLattice(from, projectId, args)` selects the wait option only for `todo connect condition add` and returns the [L21 outcomes](../lattice/README.md#l21-completion) to assembly. Assembly owns rollback. Updates stay stored on refusal. Reads, resolve and remove use the ordinary facade call.

| Rule | Detail |
| --- | --- |
| Fields | `connect` and `template` are optional on Bot command schedules; the hand-written `command` and a `template` cannot be given together. Every repeating waiting schedule (`connect` or `notify=result`, `kind` cron/interval) needs a hard deadline, `until` with a hand-written `command` or `template.until`; otherwise `SCHEDULE_UNTIL_REQUIRED` 400 (table below). A hand-written command is allowed because checks such as store review have no template (the shared `asc-review-state/query.py` exits 0 / 75 / 1 for exactly this use). `kind=once` needs no deadline. `normalizeSchedule` validates `connect`, `template` and `until` (ids are `[a-z0-9-]` for the project, `[\w.-]` for plan/task) and is shared with the body validator, so the body ships first or together with `members`. |
| Templates (`src/schedule-templates.mjs`) | kinds `ci` (repo, run), `pr-merged` (repo, number; MERGED 0, OPEN with auto-merge or on a repo without push permission 75, OPEN on a writable repo without auto-merge 1 = fail-fast, nobody merges it unattended), `npm` (package, version), `url` (url). Params are exact keys, regex-validated, then shell-quoted. Expanded ONCE at save into the stored `command` (cap 8000). Exit 0 done, 75 not yet, 1 failed (`npm` checks `dist.tarball` CDN HTTP 2xx with 404 -> 75, plus `dist-tags.latest === version` -> else 75 for non-prerelease versions without `-`). `until` (ISO) is a hard deadline: after it the command exits 1 before any check. No `time` template: `kind=once` with the command `true` does it. shortcut: `url` has no body filter, 2xx = done, 404 = not yet; add a jq check when a caller needs it. |
| Task ends (2026-11-28, task conn-sched-ends-with-task, Tronie/Owner) | Before each run of a connected command schedule (timer or run-now) the body scheduler reads its task with `todo show` as the owner Bot. Status `done` or `retired`, or `NOTE_TASK_NOT_FOUND`: the command is NOT run, no notice is sent (the task's end is the normal end), and the schedule is removed through the same `removeSchedule` as a Bot's `remove_schedule`, so SC10 and `condition remove` follow (Lattice accepts `remove` on a done or retired task, idempotent; checked on a scratch chart). Any other read result (open task, unreadable, no facade) runs the command as before: an unknown state never stops a check. A schedule whose revision changed since the run was claimed (an editor edit) is not removed; the next run reads the task again. State: enabled -> (exit 0 / failure) disabled; enabled -> (task ended at a run) removed. A connected schedule already disabled (settled or failed) is automatically garbage-collected at the 03:00 JST daily maintenance once 24 h have elapsed since `lastRunAt` / `until` (or once its legacy connected task has ended), triggering SC10 `releaseConnection` on removal. |
| Removal | One report per removed connected schedule (SC10), after the write. A `condition remove` refused because the 接続 is already gone (`CONNECTION_INVALID` + `connection_not_found`) counts as released, with no notice (same rule as process waits). If the report fails the 接続 stays open without a schedule; accepted shortcut (parent down while the child runs is a stop anyway), upgrade only if it recurs. |
| Disable after a run | The body disables through `setSchedule` with editable fields, after its own revision check (an editor change wins). No CAS on the members protocol; the read-to-save window is milliseconds. `connect`/`template` survive because an update that omits them keeps them. |

### Repeating connected schedule: state and self-exit

The deadline is the only requirement on a repeating wait: an open 接続 stops the task's nudges, so a check that answers 75 forever would stall the task silently. With `until` every such schedule leaves the waiting state by itself.

| State | Event | Next state |
| --- | --- | --- |
| none | save with `until` / `template` | enabled, 接続 added (`condition add` refused `not_accepted`: back to none; `unknown`: kept) |
| none | save without a deadline | none (`SCHEDULE_UNTIL_REQUIRED`) |
| enabled | exit 75 before the deadline | enabled |
| enabled | exit 0, resolve succeeds | disabled, 接続 resolved |
| enabled | other exit / signal / failed resolve | disabled, 接続 open, one lane notice |
| enabled | deadline reached (command not run) | disabled, 接続 open, one lane notice |
| enabled | disable fails | enabled, no notice sent, settled again on the next tick |
| enabled | lane notice fails after the disable | enabled again, settled and noticed on the next tick (a `once` stays disabled) |
| enabled | task done, retired or gone | removed, 接続 closed |
| enabled | restart | enabled (`until` is persisted; an expired one is handled on the first tick) |
| disabled | `remove_schedule` / HTTP DELETE | removed, 接続 closed, the task is nudged again |
| disabled | 24 h after `lastRunAt` / `until` (03:00 JST maintenance) | removed, 接続 closed, the task is nudged again |
| stored before the requirement, no deadline | rename / disable / enable, same kind and command | unchanged rules, no deadline asked |

Release order: body first (its `members/protocol.mjs` and `schedule-definition.mjs` accept `connect`/`template` and the `schedules.connectionRemoved` effect, and `members-assembly` calls `scheduler.releaseConnection`), then members. Add-after-save is the parent facade's (Molly).
