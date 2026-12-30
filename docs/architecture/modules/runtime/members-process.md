# membersの起動・排他・固定逆effect

Startup, exchange, and retained-child failures use the [single module lifecycle recovery contract](module-process.md#shared-automatic-lifecycle-recovery-owner-2026-11-07). Recovery retries lifecycle work only, retaining generation authority and pending effects.

runtime所有エピネル。Root members-update-contract-20261103.mdを実装する担当図。基準9e83の業務意味を維持し、通常main34496e43から実装する。機構sourceの成立と通常配線/実物/本番は別記録。

```mermaid
flowchart TD
  Root[親の新root admission / Kiro live lease] --> Channel[匿名IPC / root64 / 16MiB本文]
  Channel --> Child[members唯一writer / Belorta dispatcher]
  Child --> Effect[同leaseの固定effect64 / 先にcallback64確保]
  Effect --> Parent[固定parent adapter / 相関・generation検証]
  Parent --> Seat[既base runner / CでUID1000 / 固定file種別]
  Parent --> CLI[親同一SeatRuntimeの唯一CLI queue]
  Parent --> External[execution・conversation・memoryの公開窓口]
  External --> Callback[同lease専用保存callback / 新root不要]
  Callback --> Child
  Control[prepare→新root閉鎖 / 旧lease継続] --> Drain[旧子quiesce: 進行中のroot/effect/callback終端60秒<br/>lease完了は待たない（a149b）]
  Drain -->|quiesce後に届く旧lease root・callback| Hold[旧子は断る／親がwhenOpenでresumeまで待たせ新子で1回実行]
  Mutex[親の共有exchangeMutex.runExclusive] --> Control
  Drain --> Exit[quiesced後exit5秒 / OS・pipe close]
  Drain -->|"60秒超・quiesce失敗"| Back[旧resumeで受付を開く / 失敗は呼出元へ<br/>次のreplace・reserveを断らない（a149b）]
  Exit --> C[固定C / IPC3 / 子新privateSH4・membersEX5]
  C --> Restore[同state読取restore / ready45秒]
  Restore --> Adopt[投影全件採用 / adoption保存 / resumeACK]
```

固定rootは/app builtin又は/run/bellteam-maintenance/members/releases/SHA/payload、entry src/members-entry.mjs、UID1001、state/members.lockとmembers-release.json。親lock FD3/4を継承せず子が新SH/EXを取り、OS終了と全pipe close前の新子0。stateはBot8/schedule1/既Owner/deletion形式、compatibilityは作者の実在形式へ固定しmigrationを交換readyへ入れない。

席writerは親root/bots＋botId、固定homeのCLI AGENTSだけ。本文生成はmembers版。claim/initialize/remove/readPreviousSession/writeInstructions/prepareStartupContext/appendInstructions/global.writeInstructionsの閉集合で任意path/env/UID/関数methodを受けない。操作をUID1000入口でも再検証しsymlink/別owner/link fileを拒否する。CLAUDEは固定@AGENTS.md、previous-session600、個別AGENTS644/global600。複数file同時transactionへ保証を拡張しない。CLI設定は既SeatRuntime一実体の唯一Promiseを使い、子へaiterm/設定JSON/秘密を渡さない。

権限は親の認証済みleaseから注入。Owner grantは既専用登録の固定根拠だけからprovision、一般caller自己申告や任意CLI JSONから作らない。同UID内秘密隔離は未提供。未供給grantだけ拒否し、他担当の独立実装を止めない。

容量/期限/unknown/交換・戻しはRoot固定値。送信後期限や断線は取消証明ではなくactiveを実終端まで維持し、別ID再送0。新root閉鎖で旧lease/callbackを拒否しない（下の表）。親effect中の同Bot保存callbackがmutation lockを待つ循環を作らない。control/診断別枠は常時残す。

## 交換中のlease付きroot・callback（r18、監査済み）

「閉鎖中」= `membersAdmission.exchanging`。親の待たせる条件は root と callback で同じ一つ: `!closed && 閉鎖中 && (子が無い || 子がresume前 || 子がquiesce済み)`。

| members の状態 | 扱い | 出口 |
|---|---|---|
| 稼働中・受付中 | 送る | 応答 |
| 旧子がdrain中（計画quiesce、ready probe失敗後の回復、close） | その子へ送る（drain中の子のeffectがcallbackを待つことがある） | 応答 |
| 旧子がseal済みで quiesce 応答前 | 子が実行前に `MEMBERS_NOT_ACCEPTING`、親が待たせる | resume |
| quiesce応答後、旧子が消えるまで | 送らず待たせる | resume |
| 子が無い／新子がresume前（戻し・回復も同じ） | 待たせ、resume後に1回送る | resume、又は60秒で `MEMBERS_NOT_ACCEPTED`（以後送らない） |
| 子が異常終了し終端前 | 待たせず即拒否 | 呼出元へ拒否 |
| quiesceの失敗・期限切れで旧子をresume | 送る。待たせた分は旧子で実行 | 応答 |
| `closed` | 待たせない | close完了 |

## 公開接点と固定schema

createMembersProcess({root,membersAdmission,onEffect,onProjection,onGeneration,onDiagnostic,onState,onModuleChildExit?,authorizeOwner,prepareRelease,exchangeMutex?})→start/close/request/callback/snapshot/replace/reserve。同executionのmembers-admissionを一実体で使い、入場後に送信前trackCompletionを登録する。deadline後もactual completion/親effect終端まではgateをlive保持。root/effect/callback各8、受理済返却/control/診断は新rootで塞がない。未送信/受信待ち業務buffer64MiB/control1MiB、payload16MiB＋envelope64KiB。初期snapshotは一profileごとACK、avatar無し、半端な投影を採用しない。rootIdは単調IDの文字列。

contextはgeneration/leaseId/rootId/ownerWrite/continuationの固定5field。Owner booleanは親opaque認証資料から、continuationは親assertLease後のlease.epochと現在epochの差だけから生成する。child自己申告やbody/paramsを権限にしない。child新root受付はaccepting又は検証済continuation、callbackは同live leaseのみ。callbackからの汎用effect再帰を拒否する。CLI同期はprofiles.cli専用callbackでqueue実開始時の最新IDsを取得し親固定projectへ解決する。

readyとmanifest.runtimeは作者MEMBERS_STATE_COMPATIBILITYの実6値exact。members catalogだけ5key compatibility（26/1/null/null/実6値）、他3componentは4keyのまま。prepareMembersRelease/replaceのexpectedReleaseを通しcatalog/source/platform/digestとarchive/runtime/consumerを計画時と旧子交換直前に照合する。署名済宣言とquiesceの実state read-restore検証は別。root Host catalog selectionの閉集合にもmembersだけ追加、未知component許可を緩めない。

署名前probeはscripts/probe-members-runtime.mjs、引数0/root Node26→固定非特権Cの実1001。空state/bots+.initializedと既Owner schema/user-rulesをdisposable runnerだけで準備、ready→resume→quiesce→exit、親effect/実席/予定0、全OS/IPC/pipe close後だけ固定成功JSON。初期通常bootstrapのseed/migration/cleanup/setupはMolly/Belortaが一回区切り、交換read-restoreで呼ばない。

親onEffectのcontextにはwire5fieldに加えてopaque membersLease/membersEffectがある。runtime adapterのDTO検証はwire5fieldだけへ射影し、CLI callbackへは同じ親context objectを保持する。これは既固定wire/親権限境界内の修理で機能線は変えない。

固定semantic code/statusの正規化はmembers作者errors.mjsが所有し、runtimeは自由message/stackを通さない。実IPCで確定404/既入力400、保存後generation失敗の最新metadata投影とunknown維持、親Room正規化404を確認する。本文/秘密や旧成功群を採取・再走しない。

profiles.readはfresh ACK snapshotを全件送った後の小さい{revision}だけを返す。runtimeは配列の一括frameを仮定しない。実IPCの601profile/metadata合計16MiB超・各record64KiB未満・result100B未満と確定revisionを照合し、新しい件数上限やpaging RPCを追加しない。

## readonly世代pinの分離

```mermaid
flowchart LR
  Fresh[共通facade: 固定read method] --> Pin[execution: enterReadPin / method固定の親opaque]
  AI[既AI logical lease / 件数上限なし] --> Channel[既IPC root64 / 同wire5field]
  Pin --> Channel
  Channel --> Snapshot[profiles.readだけprojection許可]
  Channel --> Room[schedules.list roomだけroom.schedules.list effect]
  Channel --> Workspace["profiles.read / profile.read: terminals.workspaceRoot only"]
  Channel --> Complete[送信前にactual completionを追跡]
  Room --> Complete
  Workspace --> Complete
  Complete --> Drain[shared close/drain/adopt / timeout解放0]
```

Root採用の`MEMBERS_READ_PIN_METHODS`6methodだけを`options.membersReadPin`で渡す。channelはgate公開`assertReadPin({method,generation})`で本人性を検査し、AIleaseやcallback/別read/mutationへ転用しない。pendingにはAIleaseと別にpinを保持、wireは既generation/leaseId/rootId/ownerWrite/continuationのまま、ownerWriteは常にfalse。controllerはpinをwithLeaseへ入れ直さない。AI logical64と既IPC root64/effect64/callback64の上限は不変。

pinの親projectionは同pendingのprofiles.readだけ受ける。親effectは同schedules.listのownerKind=roomかつ同ownerIdに対するroom.schedules.list、または同profiles.read/profile.readに対するterminals.workspaceRootを受ける。親contextはmembersReadPinを持ち、一般membersLease branchへ入れない。Mollyの専用readonly effect adapterが同pinを再確認する。terminals.workspaceはlive leaseを持つprofile.create/profile.updateだけが使う。

送信前にroot actual completion、親readonly effect開始前にeffect実終端を`trackReadCompletion`へ登録する。caller期限/断線だけで解放せず、finish要請と両completion終端後にのみ解放。既pinはclose後も同generationの元methodだけ継続、新pinは閉鎖中拒否。drain/adoptはKiroのAIleaseとreadpinの双方を待つ。固定readのfresh結果を採用し、投影を認可の代用にしない。

交換・回復・起動は`membersAdmission.drain`（lease完了待ち）を呼ばない。live lease/pinは`adopt`で新generationへ持ち越す（execution/members-admission.md、a149b、キロ合意）。quiesceが進行中の仕事を出し切った時点から（quiesce応答の前から）、旧子はcontinuation rootも`MEMBERS_NOT_ACCEPTING`で断り、resumeまで続ける（members-ipcの`sealed`）。親の`request`（lease/pin付き）と`callback`は、上の表の条件で、又は旧子に断られたら、既存の`whenOpen`で待たせて新子で実行する。これで旧子が静かになった後に届いた要求で、旧子がSIGKILLされない。

失敗した入れ替え（MEMBERS_DRAIN_TIMEOUT・quiesce失敗）は旧子をresumeし、受付を開いて終わる。旧leaseの完了待ちやquiesceの残りを理由に、次の`replace`/`reserve`を`MEMBERS_NOT_ACCEPTING`で断らない。次の試行は新しいticketでもう一度drainする（2026-11-15 a149b: 本番で失敗直後の再試行が0.1秒で断られた）。二重の入れ替えは既存の`operation`（MEMBERS_UPDATE_IN_PROGRESS）と共有exchangeMutexが防ぐ。

親の同exchangeMutex.runExclusiveはreplaceのprepare前からdrain/旧OS終端/保存ACK/失敗復旧まで保持する。共有競合は受付閉鎖・prepare前にMODULE_EXCHANGE_BUSYで拒否する。signal/実completion/readonly pin/root64とclose時の取消は既契約を維持し、新mutexは作らない。親assemblyの同一体DIはintegrationが所有する。


異常終了時は[module-processの自動再生成](module-process.md#子だけの自動再生成)と同じtimerを使い、固有の採用版・初期化・意図停止・実終端を保持する。

子終了の`onModuleChildExit`は[共通観測](module-process.md#子終了診断のcallback)へ接続し、既異常終了条件・実pipe終端・再生成を維持する。
