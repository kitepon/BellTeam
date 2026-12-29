# 固有channelを載せる共通child世代controller

## Current conversation lifecycle (Owner ruling 2026-11-07)

This replaces the conversation admission close/drain/adopt/recover ceremony described in the older sections below. Usage and diagnostics keep their own contracts. Conversation operation references retain actual target/actor/callback identity and completion facts; they do not gate new operations on a ticket, failed generation, active count, or unconfirmed outcome. The current live child receives new operations. Child loss fails only that child's pending callers with unknown outcome and records the fact; recovery never replays their business requests. Observed writer death permits the next child without waiting for native references or acceptance proofs. A planned exchange still quiesces the actual live writer before replacing it to prevent concurrent file writers.

Planned conversation exchange (2026-12-16, bug-5f3567ae4b16-r12 t00a0): `drain` sends `quiesceWriter` (not `quiesce`, which awaits native deliveries and pinned the exchange for the fixed 60 s behind any running Bot turn) and `finishExit` sends `exitWriter` for a sealed writer. A sealed writer rejects `resume` (`CONVERSATION_WRITER_SEALED`), so a failed recheck after the seal retires it and restores the old version from durable state instead of resuming it. Native references and pending callers of the old writer gate nothing; they end with the lost-channel unknown outcome.

```mermaid
flowchart LR
  Read[Authenticated Bot/profile display] --> Reader[Existing parent direct ConversationStore reader]
  Reader --> Log[Same direct JSONL / read only]
  Write[New conversation operation / validated target and actor] --> Live[Currently live child]
  Live -->|dies| Unknown[Only its pending callers: outcome unknown / recorded fact]
  Live -->|observed OS death| Recovery[Shared lifecycle / selected source restart]
  Recovery --> Live
  Native[Old actual native completion references] --> Facts[Recorded outcomes / no admission or recovery lock]
```

## Shared automatic lifecycle recovery (Owner 2026-11-07)

This is the single recovery contract for common module-process, members, notifications, memory, and execution-generation. The existing `module-child-restart` lifecycle owns one cancellable timer: 1/2/4/8/16/30 seconds, capped at30 seconds without an attempt limit; a healthy minute resets the delay. Initial failure also enables recovery. Public start waits for that same actor to become available, keeping parent bootstrap from tearing down the graph on a transient child failure, except for the optional notifications module: its start returns the unavailable snapshot after the first failed attempt (every failure stage registers recovery) so a child that cannot start never holds the body (a500, 2026-11-22); internal retry attempts release their operation before the next backoff. Close releases startup waiters without reopening a controller. An unavailable snapshot is transient: it always registers lifecycle recovery, including when an instance is retained. Closing cancels recovery and never reopens the controller.

```mermaid
stateDiagram-v2
  [*] --> Starting
  Starting --> Available: initialize / ready / restore succeeds
  Starting --> Unavailable: lifecycle failure
  Available --> Unavailable: exit / exchange or resume failure
  Unavailable --> Backoff: register retained generation or lost child
  Backoff --> Recovering: one timer / local and shared exchange ownership
  Recovering --> Backoff: failure / keep the same lifecycle work
  Recovering --> Available: resume/probe completes and controller is initialized
  Starting --> Closed: close
  Available --> Closed: close
  Backoff --> Closed: close cancels timer
  Recovering --> Closed: close cancels future work
```

```mermaid
flowchart LR
  Failure[Lifecycle failure / unavailable] --> Shared[One shared module-child-restart lifecycle]
  Shared --> Ownership[Wait controller operation / existing exchange mutex]
  Ownership --> Retained{Retained generation exists?}
  Retained -->|alive| Resume[Retry same generation resume / pending lifecycle termination]
  Retained -->|OS closed| Reap[Retry unfinished incoming / reaped stages]
  Retained -->|absent| Restore[Existing selected-source launch / restore]
  Reap --> Restore
  Restore --> Configuration[Latest configuration epochs / same business data]
  Configuration --> Ready[Ready / resume ACK and actual completion]
  Resume --> Ready
  Ready --> Available[Publish available / mark initialized after successful resume]
  Shared --> Diagnostic[One fixed diagnostic on lifecycle state transition]
```

Child and memory controllers reread normal adoption before recovery, so a failed adoption save cannot leave the running source and persisted selection inconsistent. A retained writer whose selected source changed is drained through its existing lifecycle before replacement. Only lifecycle work is retried. No memory mutation, notification send, delivery, or accepted business request is replayed. Invalid output fails that request without latching the module. Memory start is coalesced only while starting, not cached forever; recovery rereads normal selection and probes its source without rolling back business data. Execution retains engine/handoff ownership and retries resume or actual cleanup before reconstructing its selected generation; native jobs, shared SDKs, and conversation identity are not reset. Conversation writer retirement continues to require its actual writer/effect protections. Retained OS-closed children retry the failed termination stage instead of awaiting a permanently rejected `end` promise. A live writer is resumed, never killed as an unavailable shortcut.

Conversation protocol failure uses this same actor. The existing admission failure notification enters writer retirement; an issued retirement failure registers backoff before it can return. A retained live failed writer retries its same-generation quiesceWriter/exitWriter lifecycle stages; validated quiescence is required before requesting its exit. An already OS-closed writer with drained parent effects and completed reaping is observed gone, so an absent exit ACK cannot permanently block the new generation. `recoverFailedGeneration` preserves the retired native references and prevents old callbacks from contaminating the new generation. Delivery-release/background peer failures close their IPC peer and follow the same actual-child-loss path. Per-frame/target identity validation remains unchanged.

Lifecycle diagnostics report backoff/available/closed transitions once; retry attempts do not repeat records. Existing termination evidence remains bounded and stage-specific. Parent assembly and public module-update APIs stay unchanged; recovery restores availability before normal update availability checks. The shared implementation is reused rather than adding per-module timers or public recovery APIs. The specialized failure text below is governed by this contract; unavailable is never an indefinite terminal latch.

runtimeエピネル。既members交換手順の共通機構を`src/module-process.mjs`へ接続し、conversation/usage/diagnosticsの固定3componentだけを扱う。業務DTO/actor/opaque lease/stream/投影ACKは各作者のclosed channel、親facade/実サービス組立はMolly、固定資材と署名はCenti。先行members/通知controllerをこの変更で置換しない。

```mermaid
flowchart LR
  Caller[親安定facade / 固有authority] --> Channel[固有ParentChannel / 実completion]
  Controller[createModuleProcess] --> Channel
  Mutex[親の共有exchangeMutex.runExclusive] --> Prepare
  Prepare[固定prepareRelease / catalogと互換検証] --> Closed[新受付閉鎖 / 既lease継続だけ]
  Closed --> Drain[実completion＋外部admission drain / 60秒]
  Drain --> Quiesce[child quiesce / 保存・stream・callback終端]
  Quiesce --> Handoff[固有private export / 必要moduleだけ]
  Handoff --> Recheck[prepareReleaseを再照合]
  Drain -->|drainまたはhandoff失敗| Recheck
  Recheck -->|照合失敗| ResumeOld[交換中フラグ解除 / 開いていれば旧子をresume]
  ResumeOld -->|resume失敗| Recovery[unavailable / 共通復旧]
  ResumeOld -->|resume成功| Caller
  Recheck -->|一致| Exit[exit / OS・IPC・pipe全close]
  Exit --> ChildClosed[固有childClosed / 発行済callbackと自身の保存effect終端]
  ChildClosed --> Reaped[親incoming完了 / reaped]
  Reaped --> Launch[固定C / advanced IPC / 新generation]
  Launch --> Init[initializeParams / restore・投影ACK / ready45秒]
  Init --> Record[private adoption / 同stateデータ維持]
  Record --> Resume[resume ACK / 親新受付公開]
  Resume --> Caller
  Launch -->|通常の起動失敗| Cleanup[未resumeの候補を回収]
  Init -->|通常の初期化・ready失敗| Cleanup
  Record -->|保存失敗| Cleanup
  Resume -->|resume失敗| Cleanup
  Resume -->|公開readiness probe失敗| Recovery
  Cleanup --> Rollback[旧固定版とhandoffから復元 / 旧採用記録の保存 / resume]
  Rollback -->|成功| Initialized[初期化済み / 交換中フラグ解除]
  Rollback -->|失敗| Release[交換中フラグ解除 / closedまたはunavailable]
  Release -->|開いたcontroller| Recovery
```

`createModuleProcess({component,root,createChannel,prepareRelease,validateReady,initializeParams?,exportHandoff?,admission?,canContinue?,onGeneration?,onState?,onModuleChildExit?,investigationsFile?,exchangeMutex?,spawnProcess?})`はstart/close/request/callback/initialize/replace/reserve/snapshotと会話限定retireProtocolFailedWriterを返す。spawnProcessは実起動の試験DI、通常はNode spawn。component/実行path/argvは固定、envは空又はdiagnosticsの既notes設定一変数だけ。createChannel(child,{generation})は本人のready/request/callback/control/reapedを供給する。descriptorの固定appRootを共通検査し、prepareReleaseとvalidateReadyが作者の署名済版・protocol・実stateCompatibilityを検査する。

usage固有のstartPaused:trueはstartをsettings ready後のinitializingで返し、親がinitializeで既3段を進めた後activate()の実resume ACKで新rootを開く。他componentへのstartPausedは拒否する。初回順序/secret/private snapshotの意味は[module readerとwrapper](module-release.md)と業務正本に従う。

usage/conversationのparent channelは共通endpointの`drainIncoming()`も公開する。childのOS/pipe終了後に親effect/保存/投影commitが残る場合、その実終端を待ってからreapedと次子を許す。親effect無しのdiagnosticsは同portを省略可能。outgoing RPCのreaped待ちcompletionをdrainIncomingへ含めない。

固有channelの任意口`childClosed():Promise<void>`は実OS/IPC/全pipe終了後、`drainIncoming()`前にawaitする。会話は発行済callbackだけを各callback自身の保存effect終端後に失敗終端させ、incoming→callback completion→reaped→incomingの循環を解く。root/control/背景ACK/nativeは既reapedまで保持する。A rejected hook remains the pending incoming stage and is retried by the shared lifecycle before reaping or relaunch. 未提供channelの既順序は同じ。

admissionを使うmoduleは同親のclose/drain/adopt/resumeを注入する。canContinueは同親が元opaque leaseとgenerationを照合する関数で、既受付の継続だけを閉鎖中に通す。既定は拒否。callbackの本人性/相関は固有channelが毎回検査し、新root枠へ転用しない。requestと後続initializeはcaller Promiseだけでなく`.completion`を追跡する。quiesce期限も実completionを切らず保持する。既子の全OS/IPC/pipe終了後だけreapedを通知し、次子を起こす。

initializeParams({generation,mode,handoff})は初回bootstrap、採用済起動/交換はrestoreを固有paramsへ変換する。usageのsettings/subscriptions/services段階は同親がinitialize(stage)で進め、交換はexportHandoff(channel)から得た同private handoffを一回のrestoreへ渡す。snapshot start/end/abort・権限はcreateChannelの閉closureへ注入する。本文/path/envをHTTPや更新DTOへ追加しない。

If drain, quiesce, or handoff export fails, the exchange drops the handoff and rechecks the candidate. A failed recheck clears `exchanging` before attempting to resume the retained child. If the recheck succeeds, the old child exits and the candidate restores from durable state. If old-child termination fails, shared recovery retries the unfinished termination stage. The exchange's five-second kill timer starts when exit is requested. Explicit controller close waits for its existing operation and prevents a new child from launching.

After the old child has been reaped, an ordinary candidate launch, initialization, adoption-write, or resume failure reaps the unresumed candidate, then restores the previous fixed release and adoption record with the same handoff. A successful resume and probe marks the controller initialized, including when an exchange began before initial startup completed. A failed rollback reports its own stage and leaves the controller closed or unavailable with a lifecycle retry. The candidate/rollback `finally` clears `exchanging` in either case. Failed candidate public readiness uses the selected-release recovery path. A resumed writer on that path goes through drain and exit. A child restored successfully by that recovery path is treated as initialized so its later unexpected exit starts normal recovery. Recovery retries lifecycle work only.

The quiesce RPC uses the remaining drain deadline. Channel ACKs or progress do not extend it. On timeout the controller keeps the underlying control completion in its active set. The selected lifecycle path retains ownership of that work and does not replay it.

## Adopted release from another body's state format (2026-11-09, K-36W2AY)

A body swap can change a component's stateCompatibility (5b404cf0 usage `secretEncoding`). The adopted release was signed for the previous body, so `prepareRelease` rejects it with `<COMPONENT>_STATE_INCOMPATIBLE`, and before this fix that failed start and the whole body boot. Now `start` checks the adopted current and previous versions first. Each one rejected with exactly that code becomes builtin (`null`). The rewritten private record is saved before launch, and stderr gets one `MODULE_ADOPTION_INCOMPATIBLE` line with only component and versionId. Builtin is this body's own bundled module, so it matches the body by construction. It reads the old state the same way an upgrade with no adoption always has. Any other prepare failure (signature, inventory, content) still fails as before. Recovery rereads the rewritten record. The catalog filter already hides the incompatible release as an update target. A compatible release built for this body is adopted later by a normal exchange.

```mermaid
flowchart LR
  Start[start / readAdoption] --> Check[prepare current, previous]
  Check -->|ok| Keep[keep version]
  Check -->|COMPONENT_STATE_INCOMPATIBLE| Builtin[null = bundled module / record rewritten / MODULE_ADOPTION_INCOMPATIBLE]
  Check -->|other failure| Fail[start fails as before]
  Keep --> Launch[launch restore]
  Builtin --> Launch
```

### Catalog row built for another body is incompatible, not invalid (2026-11-10, Trony)

Production since 35a96390: the stable catalog's usage rows (source 30b509d8, `secretEncoding: utf8-exclusive-0600`, no `onePassword` feature) differ from this body's `USAGE_STATE_COMPATIBILITY`. `update-module-catalog.mjs selection()` required that equality as row validity, so the row threw `UPDATE_MODULE_CATALOG_INVALID` and the inventory showed usage `unavailable` instead of `incompatible`.

| Step | Contract |
| --- | --- |
| `selection(value, id)` | Validates shape only: closed keys, numeric ranges, and `stateCompatibility` with exactly this body's key set (a string for execution). A well-formed row never fails for its compatibility values (nodeMajor, parentProtocol, stateSchema, containerUpdate, stateCompatibility values). |
| `moduleReleaseCompatible(id, release)` (unchanged) | nodeMajor 26, parentProtocol, stateSchema/containerUpdate null, `stateCompatibility` deep-equal to this body → compatible. |
| Inventory snapshot (unchanged) | incompatible → `comparison {state:'incompatible', reason:'UPDATE_INCOMPATIBLE'}`, `capability.supported=false`; plan → `UPDATE_INCOMPATIBLE` 409. Web shows 「使えない版」 and no 「更新あり」. |

```mermaid
flowchart LR
  Row[catalog row for id] --> Shape{selection: shape valid?}
  Shape -->|no| Invalid[unavailable / UPDATE_MODULE_CATALOG_INVALID]
  Shape -->|yes| Compat{moduleReleaseCompatible with this body?}
  Compat -->|no| Incompatible[incompatible / UPDATE_INCOMPATIBLE]
  Compat -->|yes| Compare[up_to_date / update_available]
```

### A published row is never "new" next to a newer builtin (a518, 2026-11-22)

Found live after Z179: notifications ran the body's builtin (`8904aff7`) and the catalog's notifications row was `a28397fc` (cut at the Z170 train, its files unchanged since). The compare step above called that `update_available` ("新しい版（a28397f）があります"), so the screen offered an OLDER row as an update. Which side is wrong: **the compare**. A row stays at the commit where its module's files last changed on purpose (a module restart for an identical archive is a cost, so unchanged modules are not re-rowed, `integrations/train-rows/rows.py`); a row is not "lagging", and a catalog row carries no time or order of its own (selection() has the catalog's `publishedAt` only). Equality of commit ids is the only test the compare had, so every builtin module whose row was cut before the body would show a false update after each body swap.

The body therefore carries its own commit order: `package-server.mjs` writes `config/source-history.txt` (the newest 5000 commits reachable from the packaged commit, one 40-hex id per line, the packaged commit first) from the full checkout the image build already has (`fetch-depth: 0`). `src/source-history.mjs` reads it once; the file is absent in a repository run, then the compare is unchanged.

```mermaid
flowchart TD
  Pack["package-server.mjs: git rev-list -n 5000 HEAD"] --> File[("config/source-history.txt in the image")]
  File --> Load["source-history.mjs: Set of ids, or null (no file or empty)"]
  Load --> Compare
  Row["selected row: release.sourceCommit"] --> Compare{"current.origin == builtin AND history has current.sourceCommit AND history has release.sourceCommit?"}
  Compare -->|yes| UpToDate["up_to_date: the row was cut at or before the body's own source, so it is not newer than the builtin"]
  Compare -->|no| Old["digest equality, as before: up_to_date / update_available"]
```

Rules: (1) only a builtin current is judged by history; a module running a release is still compared by digest. (2) A row whose commit is NOT in the body's history (published after the body was built) stays `update_available`: it is newer or unknown. (3) The history is trusted only when it contains the builtin's own commit (same build), else it is ignored. (4) `shortcut: 5000 commits back, a row older than that reads update_available; raise the count if a train is ever that old`. State transitions: none added; `comparison.state` of a builtin component moves only when the body or the catalog changes (a body swap changes `current.sourceCommit`, a new catalog changes `release`), as today.

private recordは既0600/no-follow/nlink1/所有/4KiB検査の`bellteam.<component>.adoption.v1`。module/allのdurable requestId ledgerや公開source identityはMollyが所有し、このrecordから捏造しない。reserveはcompletionを返し、実replace終端又はcancelまで同親mutexを保持できる。

このsourceの限定fake-child境界と、各作者の実IPC fixture、Centi同imageの実UID/署名/OS交換は別の証拠。初回親組立とmountはimage導入が必要で、未登録moduleを既imageへ無再起動追加できるとは扱わない。導入後の登録済controller経由コード交換が対象。

親が注入する同exchangeMutexのrunExclusiveでreplace全体（prepare前からdrain/旧OS終端/採用保存ACK/失敗復旧まで）を囲む。mutexが使用中ならMODULE_EXCHANGE_BUSYでprepare・受付閉鎖前に拒否し、子/現在版を変えない。省略時は既個別controller排他だけ。start/close/requestの寿命管理と親の公開Update ledger mutexは変えない。conversation/usage/diagnostics薄wrapperは同identityを転送し、親assemblyの共有一実体DIはintegrationが所有する。

## 交換失敗のprivate診断

既candidate launch/adoption/resume失敗のAggregateErrorに`moduleDiagnostic`を追加する。元code無し/errors/制御は保持。`module-exchange-diagnostic.mjs`の単一validatorは厳密7key schema/component/stage/code/rollback/rollbackStage/rollbackCode、1024 UTF8 bytes以内、固定stageとOS/Node/component code閉集合を検査する。未知codeはnull。候補の最初の失敗段階を固定し、戻しのresumeまで完了した時だけrollback succeeded、戻し失敗は独立stage/codeを保存する。旧子exit前のDRAIN_TIMEOUTは後述のdrain variant、それ以外のprepare/quiesce/export失敗にはDTOを作らない。

Molly共通executorは当該component一致と同validatorで検証したコピーだけを既step.runtimeDiagnosticへ任意保存し、旧ledger field無しを受け入れる。公開error/schema/unknown、同ID非再applyは保持。message/stack/stderr/秘密/本文/環境/PID/任意nested errorsを含めず、過去要求へ欠測を補完しない。

```mermaid
flowchart LR
  Failure[candidate launch / adoption / resume失敗] --> Original[元AggregateError / code無し]
  Failure --> Closed[固定stage・閉code・戻し結果の7key]
  Closed --> Validator[runtime単一validator / 1024bytes]
  Validator --> Ledger[Molly既private step.runtimeDiagnostic]
  Original --> Public[既公開unknown / 元安全code処理]
```


## A failed candidate leaves nothing behind (2026-11-18, a399)

Seen on the lab (Z89, Z94): a usage candidate the body refused during `initialize` failed the exchange in under a second, and the old usage then stayed in `backoff` until the body container was restarted. Cause: the candidate's first seed row had been accepted, so the parent's private projection (`createUsageProjection`) kept the candidate's generation as the only one allowed to seed; `commit()` was the only reset, and a killed candidate never commits. The rollback child and every 30 s recovery attempt were refused at their first row (`USAGE_PROJECTION_INVALID`).

```mermaid
stateDiagram-v2
  running --> exchanging: replace(candidate)
  exchanging --> running: candidate ready, probe passed, adoption written
  exchanging --> rollback: candidate refused or dead (killed, nothing adopted)
  rollback --> running: previous version relaunched; its seed replaces the candidate's uncommitted rows
  rollback --> backoff: previous version fails too
  backoff --> running: recovery attempt (1 s doubling to 30 s) succeeds
```

Rule: one child lives at a time, so a seed from another generation means the earlier one died before its snapshot. Its uncommitted rows and the revisions it raised are dropped and the new generation seeds. A committed generation is still never replayed. `test/usage-process.test.mjs` runs the sequence on the real projection. Which records a body refuses at all is in module-ipc.md, "Records between halves that ship apart".

## 子だけの自動再生成

成功稼働子が意図close/交換以外で終了したら新受付を閉じ、OS/IPC/pipe→await channel.childClosed（提供時）→drainIncoming→await channel.reaped→旧要求completion終端を待つ。採用済み同版を再検証し新generationのrestore/ready/resume ACK後だけ再開。旧admissionではrecover(ticket,old,next)で閉鎖採用し、未resume候補再失敗は同ticketの通常adopt。会話の新しい正式口は次段に従う。旧要求や作用不明は再送しない。usageは初回段階順序を保ち、障害復帰ではsettings後subscriptions/servicesも復元する。

会話の故障世代分離はRoot `conversation-failed-generation-contract-20261104.md`とKiro `q-retired-generation-io-20261104.md`を契約正本とする。新しい`admission.recoverFailedGeneration(ticket,previousGeneration,nextGeneration)->void`が提供される場合、会話の異常終了又はその未resume再生成candidateのOS/IPC/全pipe/incoming/effect/reapedを実完了した世代だけを同正式口へ渡す。retiredの元native/watch実参照は終端専用のまま保持し、新currentは閉じた空bucketで同採用版restore/ready/resume ACKを待つ。同ticketのままcandidate再失敗時もそのcandidate実barrier後に新しい未使用nextを採用する。新口未提供の旧admissionは既recover/adoptの互換を保つ。

正常module交換と既recover/adoptの全体active0/未確認検査へ新口を流用しない。旧opaque/authority/実completionは元bucketに残り、旧callbackのfailure/unknownを新writerへ書かず成功ACKも作らない。新gateの空きを同Botの旧native/receipt占有の解除へ変換しない。native実追跡とcallback失敗の分離、現在/退役の実参照routingはKiro、旧writer/restore/ACKはN102、安定admission/moduleOperationsの親組立はMollyが所有する。

会話の全体closeは正式`admission.drainForClose(ticket,{timeoutMs=60000})`を使い、両世代の実参照が残る間は未確認でも待つ。実参照0で元未確認をrejectし、期限のbusyは既DRAIN_TIMEOUTとして失敗する。正常交換は既drainの即時未確認拒否を維持。現在子が無い場合も全体closeは同口で退役実参照を回収し、未確認又はbusyをclosed成功へ変えずunavailableと元例外を返す。既admissionに同口が無い場合のcloseは互換を維持する。

module-child-restartは既controller排他へ接続し初回1秒、連続失敗2/4/8/16/最大30秒、正常60秒で初期化。回数による恒久停止無し、closeでtimer取消。members/notifications/web-gatewayも採用版と固有初期化を保持し同timerを使う。親/他子/Dockerは再起動しない。終了logは固定MODULE_CHILD_EXITED/component/整数exitCode/閉signalのみ、stderrは最大8KiBのrawを全chunkの4KiB区間ごとに処理し、大chunk中央/区間境界の固定4codeも検出する。任意本文を保存/公開しない（伏字済みの有限控えだけは「子のstderrを担当が読める控え」）。常駐子のstdout/stderrはpipeで排出し、inheritで本文を親logへ流さない。

```mermaid
flowchart LR
  Exit[子の異常終了] --> Reap[新受付閉鎖 / 実OS IPC pipe incoming reaped終端]
  Reap --> Timer[1秒から最大30秒]
  Timer --> Gate{会話の正式故障復帰口あり}
  Gate -->|yes| Retire[recoverFailedGeneration / 同ticketで閉鎖採用]
  Gate -->|legacy| Legacy[既recover又はadopt / 全体active0]
  Retire --> Restore[同採用版 新generation restore ready]
  Legacy --> Restore
  Retire --> References[Kiro: 旧native実参照をretiredで保持]
  Restore --> Resume[実resume ACK / 新受付]
  Restore --> Timer
  Close[親close] --> Cancel[timer取消]
  Close --> FullDrain[会話drainForClose / currentとretired実終端]
  References --> FullDrain
```

共通3componentの再生成試行は既consoleへ`MODULE_CHILD_RECOVERY`を記録する。固定component/stage/event、safe整数attempt、既runner/admissionの安全な件数とclosed/unconfirmed、閉failureCode又はnullだけ。operation/mutex/runner/prepare/recover_admission/spawn/channel/initialize/ready/restore/resumeの各待機開始と試行完了・失敗・不要時skipを残し、未完待機は最後の段階として識別する。Recovery evidence is deduplicated by stage/event during one recovery episode, so retry attempts do not repeat it; the shared1–30-second schedule is retained.

`local_mutex`はcontroller内排他の取得/拒否地点、既`mutex`はその取得後の親共有排他を表す。controller排他の競合は既UPDATE_IN_PROGRESSで即時拒否する。両者の間に新しい排他や期限を設けず、元Promise・実completion・例外を保持する。lostはtimer登録呼出への到達で、復旧完了又は全復帰期限ではない。

会話子の終了理由は既bounded stderr observerへ接続する。固有peerが一回だけ出すexact3key `{code:'CONVERSATION_CHILD_EXIT_ORIGIN',origin,failureCode}` を、1024文字以内の未切断JSON行で検証し最初の有効値だけ保持する。originはpeer_failure/parent_disconnect/exit_control/exit_writer_control、failureCodeはCONVERSATION_接頭のIPC_INVALID/IPC_DISCONNECTED/IPC_TIMEOUT/IPC_ACK_TIMEOUT/IPC_SEND_FAILED/CHILD_EXITED/BACKGROUND_UNCONFIRMED/DELIVERY_RELEASE_UNCONFIRMED/PROTOCOL_UNCONFIRMED又はnull。未知field/code/origin・長行/切断行を証拠にしない。親peerの失敗は親console自身が `CONVERSATION_PARENT_PEER_FAILED`（conversation/process.md）の一行で残し、この観測器は読まない（診断schemaは不変）。

```mermaid
flowchart LR
  Peer[N102 固有peer / 最初の閉終了理由] --> Stderr[既stderr pipe / 本文は排出]
  Stderr --> Observe[runtime bounded observer / 厳密行検証]
  Observe --> Closed[OS IPC pipe完了 / 同childSequence]
  Closed --> Log[MODULE_CHILD_EXIT_ORIGIN / 親console一回]
  Closed --> Barrier[os_closedとlostを即記録 / incoming reapedは待たず失敗時だけ記録 / 制御は不変]
```

親は同childのOS/IPC/全pipe終了後、正常closeや未受付candidateを含む会話子の各終了にexact6key `MODULE_CHILD_EXIT_ORIGIN/component:'conversation'/childSequence/observedAt/origin/failureCode`を一回記録する。未取得originはunknown/failureCode=null。console失敗はbarrierへ伝播しない。childSequenceは親process内の相関値であり、Centiは親CID/StartedAt/sourceと一組で扱い、再起動後の同整数を同世代にしない。この記録は固有peerが選んだ終了経路で、実OS終了原因・過去事故の根因・native終端の証明ではない。既`bellteam.module-child-exit.v1`、診断writer/HTTP/ledgerと再生成条件は変更しない。

admission snapshot不在/失敗とconsole失敗は観測欠測になり、元制御へ伝播しない。自由error/message/stack/本文/lease/generation/pathは渡さない。このconsole envelopeは公開DTO/既private exchange又はdrain ledgerのvariantを追加せず、Signalの診断writerや親登録を増やさない。意図close/交換は既recovery条件で除外し、実処理終端・gate active=0・世代recover/adopt・元要求非再送を変えない。旧事故の未保存段階/根因/19:38復帰を後付けしない。


## 子終了診断のcallback

共通3componentとmembers/notifications/web-gatewayの6常駐子factoryは`onModuleChildExit(dto)`を受ける。usage/conversation/diagnosticsの薄wrapperも同identityで転送する。既OS/IPC/pipe終了後の異常終了条件から一回だけ通知し、意図close/交換・未resume候補は報告しない。callbackの同期throw/戻りPromise失敗は再起動・元completionへ伝播しない。初回1秒/最大30秒の再生成、incoming/reaped待ちと元要求非再送は維持する。

`observeModuleChild()`の内部snapshotは固定4code、既Node heap OOM marker、GCのbeforeMiB/afterMiB/capacityMiB/pauseMsだけを返す。rawは8KiB以内でpipe close時に破棄する。最大8件の末尾証拠は`heap_oom`又は`gc`の有限0..1e9数値。stderrBytesは非負safe整数で飽和、raw/evidence上限超過はstderrTruncated=true。不明なstderrやOSのSIGKILLからOOM原因を推定しない。既固定console出力は維持する。

`reportModuleChildExit()`は、componentが`conversation`で、かつ`observeModuleChild()`が会話子の閉形式`CONVERSATION_CHILD_EXIT_ORIGIN`行を取得した時だけ、同じ閉pair `childExitOrigin:{origin,failureCode}`をDTOへ加える（2026-11-08 I-5）。未取得、又は他componentのstderrに同形の行があってもkeyを付けない（他componentのDTOは従来形のまま有効）。

閉DTO `bellteam.module-child-exit.v1`と単一validator/formatter/保存/取得は[diagnostics正本](../diagnostics/README.md#子終了の有限診断)。親登録と診断停止中の最大6最新値・ready時flushは[integration](../integration/README.md)。runtimeは新しいwriter/queue/再送機構を持たない。

```mermaid
flowchart LR
  Stderr[全stderr chunk / raw8KiB上限] --> Evidence[固定OOM・4code / GC数値末尾8件]
  Close[既OS IPC pipe終端 / 異常終了だけ] --> Report[一回report / 既console固定出力]
  Evidence --> Report
  Report --> Callback[onModuleChildExit / 非待機・失敗隔離]
  Callback --> Parent[Molly親登録 / Signal単一writer]
  Close --> Existing[既incoming reaped待ち・同採用版の再生成]
```


## 子のstderrを担当が読める控え（2026-11-12 a03）

子の中のエラー（例：会話子の`BellTeam fork relay error: <stack>`）は、上の観察が固定codeだけを拾って本文を捨てるので、誰も読めなかった（a01の原因はコードを読んで探した）。module-processが持つ5子（conversation/usage/diagnostics/work-graph/lattice）について、stderrの完全な行を有限・伏字済みで控える。上の固定code観察・終了DTO・console固定出力は変えない。

```mermaid
flowchart LR
  Child[子のstderr pipe] --> Observe[observeModuleChild / 4KiB区間・完全な行]
  Observe --> Mask[1行300字まで / 引用の中身と40字以上の連続英数字を伏せる]
  Mask --> Ring[componentごとの末尾200行 / 記憶]
  Ring --> File["logs/module-stderr/<component>.log / 0644 / 最大1回/秒 tmp→rename"]
  File --> Readers[担当のBot / トロニー / 同じコンテナの読取]
```

| 項目 | 契約 |
| --- | --- |
| ML01 | 行は`{"at":ISO,"child":childSequence,"line":伏字済み}`のJSON。空行は控えない。8KiBを超えて頭を捨てた行は、引用の始まりが失われているので本文を書かず`[line truncated]`だけを控える。 |
| ML02 | 伏字：`'…'` `"…"` `` `…` ``の中身を`…`（`\`で逃がした区切りは中身。閉じない引用は行末まで中身）、`[A-Za-z0-9+=_-]`の40字以上の連続を`[redacted]`。そのあと300字で切る。会話本文・JSON値・token・鍵・hashは残らない。UUID（36字）とファイル位置は残る。 |
| ML03 | 控えは子のprocessをまたいで同じファイルの末尾200行。本体の再起動では前の内容を読み直さず、最初の書込で置き換わる。 |
| ML04 | 書込の失敗は捨てる（子・交換・再起動・終了報告へ伝えない）。書く場所は`<root>/logs/module-stderr/`（0755）。`logs/`は0711のままで、ファイル名を知る者だけが読む。 |
| ML05 | 守るもの：秘密と本文の露出（ML02）。止まる仕組みは無い。 |
| ML07 | membersの子（`members-process.mjs`）も同じ控え（`logs/module-stderr/members.log`、ML01〜ML05）を書く。子を起動できない・起動後に用意できない時は、`MODULE_RESTART_FAILED`（component、reason＝errorのcode、message＝ML02の伏字済み）を1回ごとにconsole行へ出す（`module-child-restart.mjs`の再起動と`members-process.mjs`の初回起動）。判断は変えない。 |
| ML06 | 予期しない終了のconsole行`MODULE_CHILD_EXITED`は、閉じた値として`parentSignal`（親自身が送ったsignal。無ければnull＝終了は外から来た）と`uptimeMs`（起動から終了まで）も持つ。BugHub行（診断DTO）は変えない。親が送るsignalはSIGKILLの2か所（交換の未採用停止と終了の5秒後）だけなので、SIGTERMで終わった子は、親が送ったものではない。 |

shortcut: ML02の伏字は形で判断する。子が引用なしの本文や40字未満の秘密をstderrへ出すようになったら、子の側でcode化する。

## 旧exit前のdrain timeout

**Superseded 2026-11-08** by [the old module cannot veto its replacement](#the-old-module-cannot-veto-its-replacement-owner-2026-11-08): DRAIN_TIMEOUT no longer resumes the old child or fails the update, so this diagnostic is no longer attached. The validator still accepts saved drain-v1 rows.

更新のDRAIN_TIMEOUTだけ既error.moduleDiagnosticへ`bellteam.module-drain-diagnostic.v1`を付ける。schema/component/stage/runnerActive/admissionActive/admissionClosed/admissionUnconfirmedの閉7key・1024 bytes以内。stageはparent_drain/child_quiesce/handoff。activeは非負safe整数又は欠測null、boolも欠測null可。既admission.snapshotからactive/closed/unconfirmedだけを選び、generation/lease/correlation・自由error・本文・stackを含めない。snapshot失敗は欠測にし、元error/code/60秒/旧resume/非再送を変えない。

診断は旧resumeの前に捕捉し、親は既private step.runtimeDiagnosticへ保存する。validateModuleExchangeDiagnosticは旧exchange-v1又は新drain-v1の閉variantだけを許可し、既7key exchangeの検査と過去field無しledgerを維持。公開Operation DTOへ追加しない。現在の本番f3f098bbの段階/activeを新sourceから後付けせず、元欠測を保持する。

```mermaid
flowchart LR
  Parent[親実completion + admission drain] --> Busy{明示busyか}
  Busy -->|yes| Old[同DRAIN_TIMEOUT / 旧resume / 元要求保持]
  Busy -->|no| Quiesce[残り60秒内の子quiesce]
  Quiesce --> Export[handoff実completion]
  Parent -->|timeout| Private[固定stage / runner件数 / 既admissionの3scalar]
  Quiesce -->|timeout| Private
  Export -->|timeout| Private
  Private --> Ledger[既moduleDiagnostic / private runtimeDiagnostic]
  Private --> Old
```

## T：終了report後の段階診断

既consoleのMODULE_CHILD_TERMINATIONは異常稼働子と未resume回復candidateのOS/IPC/pipe終了後だけ発行する。閉keyはcode/component/stage/event/childSequence/observedAt/failureCode/runnerActive/admissionActive/admissionClosed/admissionUnconfirmed。stageはos_closed/incoming/reaped/lost、eventはwaiting/completed/failed。childSequenceはcontroller内起動順の非負safe整数で、生generation/lease/本文は含めない。時刻はISO UTC（収集者がJSTへ変換）、不明code/件数/状態はnull。標準Docker logの固定JSONをread契約とし、新HTTP/別writerを作らない。

os_closed completed→incoming waiting/completed→reaped waiting/completed→lost completedの順は、conversation以外のcreateModuleProcess利用component（usage、diagnostics、lattice、work-graph、approval-box-extension）が保つ。conversationは待たない（オーナー裁定2026-11-07「Current conversation lifecycle」、src/module-process.mjsのfinishTermination）：OS終了を観測したらos_closed completedを記録し、incomingとreapedは待たずに起動して（失敗した時だけその段階のfailedを記録）、そのままlost completedを記録する。conversationにincoming waiting/completedとreaped waiting/completedは出ない。lostは既recovery.lostの呼出完了であり、新子readyやtimer実発火の証明ではない。後続のMODULE_CHILD_RECOVERYを同container/親process/component/時刻で結ぶ。incoming/reapedが未完なら次段階へ進まない（conversation以外）。拒否はその段階のfailedを残して元例外を保持。console/snapshot失敗は診断欠測として元制御を変えない。close/交換の意図終了はこの診断の対象外。欠測やsequenceを実終端証明にしない。

注入admission.close(source)は既引数無し互換のKiro契約で、module_start/module_replace/module_close/module_child_exit/module_recoveryを各既callerから渡す。ticket/failed/閉鎖主体の保持とinspectAdmissionの単一validatorはexecution担当。共通は既snapshotの安全な3scalarだけを投影し、生存gateの強制再開は行わない。

## 同ID closeの会話writer保持

conversationのwithInstallReconciliationProof(operation)はlocal operation排他だけを保持する。親integrationが同共有exchangeMutex.runExclusiveを一回外側で保持し、execution proof→conversation proof→両assert合成operationの順へ接続する。共有mutex再入やbypass tokenを受け付けず、通常交換は既共有排他を維持。conversation側のlocal排他は順番待ちで、保持中のproofへ重ねたproofはUPDATE_IN_PROGRESSで断らず、前のproofの後に順に走る（オーナー2026-11-08。UPDATE_IN_PROGRESSは交換の予約中だけ）。provider単体を全writer証明にしない。

利用可能でopenな同instance/generationだけを捕捉し、実runnerと両世代実drain（conversationはadmissionを閉じない: オーナー2026-11-07「Current conversation lifecycle」、closeAdmissionはconversationで何もしない）→child quiesce ACKとcompletion→incoming/effectの実完了後だけcallback(assertQuiescent)を呼ぶ。callback前後と親のclaim/RPC前後に同じassertを使う。assertはcallback寿命外/instance変化/子終了/親closeで拒否。snapshot/診断で実終端を代用しない。生存子のquiescenceでありOS/reaped終端を主張せず、旧子終端不明は拒否する。

callback成功/失敗後とも同子の実resumeを試み、元失敗とresume失敗はAggregateErrorで両方保持する。親closeが始まった場合は再開しない。旧unknown/原Start/台帳作用はproviderに持ち込まない。会話固有drain/唯一writer意味とwrapperはN102、engine実参照はKiro、認可・同ID・共有排他と集約はMollyが所有する。

callbackのcaller結果と任意.completionを両方settleまで保持する。callback期間のcontroller request/callbackはconversationでは拒否しない（拒否するのはconversation以外のcomponentだけ。オーナー2026-11-07）。ただしproof中に実作業が入るとactiveが残り、assertQuiescentがPROOF_UNAVAILABLEで拒否する。終了後assertは失効。finallyのresume ACKと実completionの両方が終わり、同instance/generation/生存を再検査してからだけadmissionを開く。開始時のassertOpenはconversationではgeneration不一致だけを拒否する（閉ticketという状態はconversationに無く、借用の問いが起きない）。親は自身の会話leaseを持ってこの口へ入らず、callbackからwriterへ再入場しない。snapshotのactive/unconfirmedは拒否の追加guardだけで、実drain/quiesceの代用にはしない。

## 生存protocol-failed writerの正式退役

Owner K-PEJQSP v3 / Root protocol-failed-writer-retirement-proposal-20261105契約。親内部の`retireProtocolFailedWriter({generation})`はexact1keyだけを受け、conversationの同instance/current generationと同admissionのcapture/inspectAdmission.failedを同期再検査する。任意PID/子/target/停止signalを受ける口ではない。親assemblyが既共有exchangeMutexを外側で一回保持し、controllerは既local operation排他だけを使う。通常replace/既close/finishExitは流用しない。

```mermaid
flowchart LR
  Failed[Molly: 同assembly初回protocol通知] --> Shared[親共有exchangeMutex一回]
  Shared --> Local[同controller local排他 / 同instance世代failed再検査]
  Local --> Quiesce[N102 quiesceWriter / writer保存effect実終端ACK＋completion]
  Quiesce --> Incoming[親drainIncoming / 同identity再検査]
  Incoming --> Exit[N102 exitWriter / writerClosed ACK＋completion]
  Exit --> OS[実OS IPC 全owned pipe終端]
  OS --> Parent[親incoming effect reaped終端]
  Parent --> Lost[failedWriterReaped / 共通lifecycle lost]
  Quiesce -->|生存子への失敗| Backoff[共通backoff / 同世代の退役stage再試行]
  Backoff --> Quiesce
  Lost --> Return[available false snapshotを返し共有mutex解放]
  Return --> Q[既Q timer / 同採用版restore ready resume]
  Native[Kiro: 元native watch opaque 同Bot占有] --> Retained[元実参照のまま保持]
  Retained --> Q
```

N102正式channel.control('quiesceWriter',{},60000)はexact {writerQuiesced:true}と同Promiseの実.completionを要求する。既受付writer保存とreverse effect/event終端だけを待ち、全native/global admission drainや全runner drainに読み替えない。親drainIncomingも実完了し、同target/current failedを再検査後だけcontrol('exitWriter',{},5000)へ進む。exitWriterにはexact {writerClosed:true}と実.completionを検証し、復帰には実OS/IPC/pipe/incoming/reaped完了を要する。ACK欠測を成功ACKへ補完せず、子の実終了と親effects/reaped完了は別の実観測として復帰に使う。

同instanceの退役は直列化し、失敗したlifecycle stageだけ再試行できる。開始後の新request/callbackは拒否する。生存writerは同世代のquiesceWriter実ACKと保存/effect終端を確認してからexitWriterを要求し、失敗は共通backoffで同じ退役stageを再試行する。実OS/IPC/pipe終了と親incoming/reaped完了を観測済みなら、exit ACKの欠測だけで新世代への復帰を止めない。caller期限が先にrejectしても実.completionまでlocal排他を保持し、期限kill/強制resume/failed手消去/偽native finish/元要求再送はない。親closeは従来の全体close契約を維持する。

返値は旧writerの全barrierと既Q lost接続時の既snapshotでavailable=false。同共有mutexを解放してから既Qが同mutexを取得して新子を作るため、新readyを退役callback内で待たない。admission.snapshot.unconfirmedは旧retiredFailed/nativeUnknownを含むので新resumeの追加拒否に使わず、既recoverFailedGeneration/resumeのcurrent failed検査と元native/watch実参照を保持する。writer専用保存/effect分類と二control/子ACKは[conversation正本](../conversation/process.md)、通知/同親bindingはintegration、元native/同Bot占有は[execution正本](../execution/conversation-lifetimes.md)が所有する。


The 2026-11-07 durable job / real readiness / restart-limit contract is canonical in [update-jobs.md](update-jobs.md). It supersedes unknown-as-job-state and worker-bound-only acceptance text for new jobs. Legacy historical receipts remain unchanged.

## The old module cannot veto its replacement (Owner 2026-11-08)

`replace`: a drain, quiesce or handoff-export failure or timeout no longer resumes the old child and fails the job. The old child is stopped like a crash (`finishExit`: exit, then SIGKILL after 5 s), and the candidate launches with `handoff: undefined`, i.e. the existing restore path used after an unexpected exit (durable state). Only a candidate `prepare` failure still resumes the old child, because nothing was replaced. A stopped or never-started module is replaceable (no `available`/`initialized` precondition; a missing or ended old child is skipped); success sets `initialized`. `exclusive` queues behind recovery instead of answering UPDATE_IN_PROGRESS; `reserve` refuses only a second reservation (two exchanges at once), which exits when that reservation's completion settles. The `moduleDrainDiagnostic` on DRAIN_TIMEOUT is gone with the refusal it explained. Sweep table: [update-jobs.md](../integration/update-jobs.md#update-path-guard-sweep-owner-2026-11-08-ハッシュで確認してるんだから止める必要ない).

```mermaid
flowchart LR
  R[replace version] --> P[prepare candidate]
  P -->|fail| Old[old resumed, error]
  P --> D[drain + quiesce + export, bounded]
  D -->|ok| H[launch with handoff]
  D -->|refused / timeout / no old| K[stop old like a crash] --> C[launch restore, no handoff]
  H --> A[adopt + resume]
  C --> A
```

## Requests between children wait instead of 503 (2026-11-08, Molly; Epinel runtime / Kiro execution OK)

Owner: a module exchange or a child loss must be invisible to callers. Members got this in #603 (`MembersAdmission`, [execution/members-admission.md](../execution/members-admission.md)). The other controllers share one wait primitive in the recovery controller.

| Function | Input | Behaviour |
| --- | --- | --- |
| `createModuleChildRestart(...).hold(retry, refuse, waitMs)` (`src/module-child-restart.mjs`) | a request that found no usable child | waits for the next `running()` (exchange success, rollback, recovery) or `close()`, then runs `retry` once. Closed: `refuse()` at once. No `running()` within the supplied admission budget (default `MODULE_HOLD_MS` = 60 s): `refuse()` (the old 503) and the waiter is removed, so a later `running()` never runs a request whose caller already got the refusal (same for members `#afterExchange`). The timer is unref'd; waiters hold no lease or active entry, so drain/quiesce never wait for them |
| `module-process` `invoke('request')` | No usable child under the existing admission rules | A single five-second admission budget begins when waiting starts. Availability within budget sends the request once. Otherwise the controller returns its existing 503 / `not_accepted`; the expired request is removed and never reaches a later child. A wake followed by another unavailable state uses the remaining budget. Callback leases retain their existing contract. |
| `memory-process` `request` | `!available` or `changing` (exchange in progress) | hold; the replace `finally` calls `recovery.running()` when the module is still available, so waiters resume after the exchange |
| `notifications-process` `request` | `!available`, `exchanging` or no instance | hold for reads; a captured `configure` stays epoch-bound and keeps `PUSH_CONFIGURATION_BUSY` + `PUSH_NOT_ACCEPTING` |
| `execution-generation` `dispatch` | `!available` (except the existing `transport.runningBots` read from the readable previous engine) | hold, then dispatch to the new engine. `project` stays synchronous and unchanged |

```mermaid
flowchart LR
  Req[request] -->|usable child| Send[child / engine]
  Req -->|between children, not closed| Hold[Shared controller waits up to 5 s; lattice up to MODULE_HOLD_MS (60 s)]
  Hold -->|running: exchange done, rollback, recovered| Send
  Hold -->|close or admission budget exhausted| Refuse[503 / not_accepted]
  Refuse -->|a subsequent caller request| Req
```

The request wait holds no active writer reference. The old generation drains accepted work before the next writer starts.

`module-process.replace` logs one `MODULE_EXCHANGE_TIMING` summary with the component and monotonic elapsed milliseconds at each stage boundary (queue, prepare, parent drain, child quiesce, handoff, retirement, candidate and any rollback stages). Use these timings alongside the installer job timestamps to diagnose where a slow exchange spent its time. The log contains no request parameters, state payloads or error messages.

## Lattice: reads stay on the old child while writes drain

Bug `bug-5f3567ae4b16-r18` (Enikk `e1`): during a lattice exchange, `replace()` closes admission first and then drains up to 60 s for calls already running; every new call waits in `hold()` (60 s, the client's own limit). One running call therefore stalls every new `GET /api/lattice/*` until the client gives up. Which call held the 2026-12-28 drain is not proven (its log left with the container); the design does not depend on it. Audit `a1` (Eternity) CONDITIONAL_PASS; conditions 1-3 are folded in, no re-audit.

Only `lattice` changes. Every other component keeps the current order.

Required result: a new read's wait does not depend on how long an old read takes.

```mermaid
flowchart LR
  R[replace] --> A[A: drain writes; reads still go to the old child]
  A -->|no write running| B[seal reads; retire the old child; its CLI reads end with it]
  A -->|60 s budget spent| K[seal reads; stop old child like a crash, as today]
  B --> N[start candidate; unfinished reads are sent again, held calls follow]
  K --> N
```

| State | New read | New write | Next |
|---|---|---|---|
| running | old child | old child | `replace` -> A |
| A: writes draining | old child (tracked) | held | last write settled -> retiring; budget spent -> stopping |
| retiring (quiesce, export, retire) | held | held | old child gone -> starting candidate |
| budget spent, old child being stopped | held | held | old child gone -> success or failure of A continues as today; never admitted to the dying child |
| candidate start | held; unfinished old reads queued | held | candidate resumed, or rollback resumed -> running |
| candidate `prepare` fails before retirement | old child | old child | old resumed -> running |
| parent close during A | refused | refused | A ends first, then the close rule below |
| old child dies during A | held | held | existing recovery; the exchange continues |

Contract:

- `createModuleProcess` takes one optional `readOnly(method, params): boolean`. Without it, A is empty and behaviour is exactly as today. `lattice-process.mjs` passes the classification the facade already uses (`LATTICE_READ_METHODS`, and `latticeRunReads(args)` for `run`); anything not proven a read is a write.
- A tracked call remembers whether it is a read. A waits only for non-reads, so continuous polling cannot extend it. The existing 60 s drain budget is unchanged; no new timeout.
- Reads are admitted only in A, only to the same live, connected instance. They are sealed when A ends, on success and on a spent budget.
- Once writes have settled, the exchange does not wait for reads. It retires the old child at once; a read still unanswered is not failed to its caller but sent to the new child (or the resumed old version after rollback). Its running CLI reads end with the old child: the lattice child is spawned as its own process group, and a child retired with reads unanswered and no write running is killed as a group instead of quiesced. Two children never run together: each needs the exclusive `state/lattice.lock`.
- Exception to "accepted requests are never replayed": only a call `readOnly` proves to be a read is sent again, because it writes nothing. Writes are never replayed.
- An effect served inside a lattice root call must not wait for a new lattice write: the exchange holds that write and the root call never settles. The one known case is `processWaits.taskEnded` (fixed at its source in process-waits: kill the command, save `settling`, answer; the existing `tick()` does the Lattice write).
- `MODULE_EXCHANGE_TIMING` gains the `reads_sealed` stage, so the length of the hold is visible: it runs from there through resume.

At `close()` (body-shutdown.md C):

- If `beforeExchange` is given, it runs after any operation in progress and before the child stops accepting requests, so its own requests reach the child.
- A module with `readOnly` or `abandonOnClose(method, params)` waits only for calls that are neither. No new read is admitted. If a read or an abandonable call is still running after that, the child's process group is killed instead of quiesce/exit. Such a child is spawned as its own process group.
- `abandonOnClose` changes nothing in `replace`: the call is waited for as a write and never replayed. Lattice passes `nudge`.

Remaining cost: a read that was already slow starts again and may still reach its own limit; new reads do not wait for it. Writes are still held for the whole exchange; seat writes already answer PENDING at 40 s. The candidate start time is the hold that remains and is not measured here.

Test: (a) one slow write and a polling read during `replace`: reads answer from the old child and the exchange retires it right after the write settles; (b) a new read behind a slow old read does not wait for it, and the old read is answered by the new child; (c) a read arriving after the budget is spent is held, not sent to the dying child; (d) a nudge that reports an ended wait during `replace` does not use the full budget.
