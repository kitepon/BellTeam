# 箱に同梱するmodule導入プログラム

担当エピネル。Rootの2026-11-04 12:30裁定。source実装の契約。正式main/imageと公開Docker製品受入は各版の別結果で確認する。

標準Dockerと公開install.shだけで同imageの専用Compose serviceを導入する。別Host-image/sourceの選択、Host sudo/package/unit/daemon変更、Docker socketは要求しない。本体container全体更新は[専用service](container-update-bundled.md)へ分け、このmodule serviceへDocker socketを与えない。

```mermaid
flowchart TD
  Install[公開install.sh / .env / Compose標準追加構成] --> Normal[通常bellteamと追加service / 既control RO]
  Install --> Backend[同imageのmodule-installer service]
  Normal --> Socket[同projectのsocket volume / normal RO]
  Socket --> Capacity[Shared Server / 16 active handlers / wait for slot]
  Capacity --> Backend
  Backend --> Ledger[root private ledger / 同UUID plan-start-get]
  Backend --> Get[get / ledger排他解放後の原本再読]
  Get --> Ledger
  Backend --> Catalog[公式catalog取得 / 既verifier・鮮度・失効]
  Ledger --> Worker[独立process / 実PID出生・元要求claim]
  Worker --> Verify[公式archive / 既署名・runtime・inventory検証]
  Image[選択した正式同source image / app reader] --> Verify
  Verify --> Store[同private volume RW / code・receipt配置]
  Store --> Normal
  Normal --> Exchange[親prepareRelease / 対象moduleだけ交換]
```

公開NDJSONのcapabilities/catalog/plan/start/getとmoduleInstallProtocol:1を維持する。capabilitiesのsupportedはcontainer全体更新用でfalse、moduleInstallSupportedでmodule能力を明示する。runtime clientは新しい明示値を優先し、旧Hostのみsupportedへfallbackする。HTTP/operation ledgerを新しく二重実装しない。

root専用永続volumeはcatalog/plan/operation/incomingを持つ。socket volumeの親inodeは維持しleafだけ更新。private state volumeは既通常Composeで選んだ同じものを専用serviceへRW公開し、normal control ROを保持。他projectのvolumeや任意path/URL/env/entryはRPC入力にしない。module planはroot自身のsource/platformと実private mountの本人性に束縛し、Dockerから得ていないCID/imageIdを捏造しない。親prepareReleaseは同volumeの正式receipt/互換を再検査する。

workerは同IDを一回claimし、実process出生と永続ACK後だけaccepted。副作用の欠測/worker消失はunknown、元operation GETへ戻して再実行しない。受付寿命と独立のworker processを使い、service全体消失は耐久unknownとして残す。本体の停止/更新を行う機構ではない。

getは[既HostUpdaterの台帳待機契約](container-update.md#実行保存と異常)を共用する。正常なworker書込みとの短い競合では排他解放を待ち、最新原本を読む。既通信期限やworker消失によるunknownと、設置後の親module交換は分けて保持する。

catalog/署名/公開codeの既verifierと既固定component installerを使い、全体保守の排他やroot所有境界を保持する。まず既正式usage1249の導入/交換までを先行受入し、全module/3OS全群を待ち条件にしない。局所試験は新しいbackendと直結client/installer/Composeだけ、Docker製品受入はセンチが公開導入→通常利用→module単品更新で確認する。


固定entryは`/app/scripts/module-update-service.py`、モデル生成は`/app/scripts/module-update-compose.mjs`。backendモデルは凍結normalのbellteamから同image ID・同project・選択private volumeだけを使って生成し、利用者の任意service/command/envをroot serviceへ転送しない。normalの追加serviceは保持し、生成する`module-installer`名との衝突を拒否する。保守/Cursorのimage選択はbellteamを明示する。package-serverの明示収録と既image CIのpath filterに含める。

archive readerは選択した正式image内の`/app/scripts/install-web-gateway-release.py`→隣接`web_gateway_artifact.py`で固定し、incoming archiveから選ばない。executionの非node_modules inventoryは、既署名47件、automatic-configuration-application.mjsを加えた旧48件、aiterm-hooks.mjsとmodel-handoff.mjsを両方加えた新50件の各完全閉集合だけを受入する。任意extra/他の必須欠落や片方だけの49件は拒否し、producerは50件を必須とする。旧署名47/48の選択・既配置を維持しつつ新50を導入するには、このreaderと必要な親配線を含む同source正式imageを標準導入/本体更新で供給する。module単品交換だけではreader imageは更新されず、別source backendだけの差し替えは行わない。

実装は既HostUpdaterの署名catalog/plan/start/get/元worker台帳を使う。code_root/worker_identity/worker_aliveの内部差し替え点だけを設け、既Hostのroot code配置とsystemmanager unit本人性は同じ既定を維持する。同梱側のexpectedは実source/platform・private root dev/inoであり、workerは実PID/birth/pidnamespaceを記録する。clientは同梱sourceと自身のdistribution sourceを照合し、異なる箱のprogramを利用可能へ投影しない。公開DTOに架空CID/image IDを加えない。

初回起動で公式catalogを既verifierへ渡して受入し、成功後にsocketを公開する。以後15分間隔で取得し、失敗は既refresh.jsonへ保存する。同じ取得は共通Hostの`checkCatalog`（params `{}`、直列化lock・失敗はstatus:failed記録で返却）でも要求でき、Owner画面の「状態を再取得」が先に呼ぶ。旧installerは`HOST_UPDATE_ARGUMENTS`で拒否し、画面は従来の読み直しだけを行う。受入catalogの鮮度/失効はplan/start/workerとhealthで再確認する。healthはstale socket fileだけを成功にせず実listenへ接続する。専用serviceの失敗はinstaller非0、normalの既到達点と保存設定を保持する。正常本体が起動しただけでmodule導入可能とはしない。

## 元install-IDの追補照合・明示解決

Root横断契約 `same-install-id-reconciliation-contract-20261104.md`の意味で、元operationのunknownとは別にroot-owned追補receiptを持つ。commonの既Owner認証→private client→peer1001の既Unix境界だけから明示inspect/closeを受け、通常get/readは既耐久結果だけを返す。元planはID/target/storage証拠で、期限切れplanを権限にしない。親のfresh認可/decisionとclosed証拠を照合し、本番は別正式供給/製品/Root発行を要する。

```mermaid
flowchart LR
  Common[共通Owner認可と同public-ID decision] --> Inspect[元IDと原unknown SHA / 既排他下の検査と追補保存]
  Inspect --> Receipt[root追補receipt / content hash / 原本不変]
  Receipt --> Read[readInstallReconciliation / 既receipt読取だけ]
  Read --> Common
  Common --> Fence[close_without_activation / 原作用発行不明0を検査]
  Fence --> Store[元IDの耐久fence / 旧Start再発行不可]
```

inspectionはworker/ledger/private保守/component installer排他と元storage本人性を検査し、固定execution targetだけのroot immutable receipt/manifest/payload inventory/hashを読取る。既component直下に未所有stageがあれば削除せずunconfirmed。incoming cacheの存在を設置成功にしない。placement verified_present/absent/unconfirmed、quiescence confirmed/busy/unconfirmedを分ける。原operation/install receiptのbytes・理由・時刻を保持し、照合をcompletedへ投影しない。新口未完成の間は公開capabilityを広告しない。commonだけが別の明示consumeと公開副資源/busy解消を所有する。

### inspection先行I/O v1

private clientは`inspectModuleInstall({requestId,originalOperationSha256})`と`readInstallReconciliation({requestId,originalOperationSha256})`を分離し、両方とも`{receiptSha256,receipt}`を返す。read未発行は`HOST_MODULE_RECONCILIATION_NOT_FOUND`。receiptはschema=`bellteam.module-install-inspection.v1`と次の閉keyだけ：requestId/planId/componentId/versionId/sourceCommit/originalOperationSha256/planSha256/targetSha256/storageBindingSha256/runtimeCurrentSha256/inspectionTime/placement/quiescence/stageState/manifestSha256/recoveryState/fence/evidenceSha256/reason。componentは初回executionのみ。

placement=`verified_present|absent|unconfirmed`、quiescence=`confirmed|busy|unconfirmed`、stageState=`clear|unconfirmed`、recoveryState=`not_issued|verified|unknown`、fence=`open|closed`。manifestSha256はverified_presentだけ64hex、他はnull。reasonはnull又は固定HOST_UPDATE_BUSY/HOST_MODULE_UNOWNED_STAGE/HOST_MODULE_RECOVERY_UNCONFIRMED/HOST_MODULE_INSPECTION_UNCONFIRMEDだけ。各SHAは小文字64hex、IDはUUIDv4、sourceは40hex。再検査は別inspectionTimeを持ち、元完了時刻にしない。

hashは全階層のobject keyを辞書順へ整列し、compact JSON/UTF-8/非ASCII非escape/末尾LF一つをSHA256する。target hashは元plan.target全体、storage hashは元plan.expected.privateVolumeと実bindingの一致したobject、runtime current hashは検査時のinspect_current object。`src/container-update-client.mjs`は`validateInstallReconciliation(envelope)->boolean`と`installReconciliationHash(value)`をexportし、共通が閉validator/hashを再利用できる。これは入力DTO/hashからOwner権限を作る口ではない。

初回版はinspect/readと以下のclose/fenceだけを実装し、recover/consumeは未提供。normal read/get/snapshotが検査を起動せず、原unknown/receiptを変更しない条件は全工程で維持する。


### fresh明示close/fence I/O v1

`finalizeInstallReconciliation({requestId,originalOperationSha256,decision,commonProof})`は`close_without_activation`だけを受理する。`readInstallReconciliationFence({requestId,originalOperationSha256})`は既fenceの読取だけで、未発行はNOT_FOUND。restore_placement/consume/独立回復workerは未提供・広告0。配置やengine applyを起動しない。

decisionは`{decisionSha256,decision}`、本体は閉key `schema,publicRequestId,publicPlanId,requestId,planId,originalOperationSha256,publicOperationSha256,inspectionSha256,targetSha256,storageBindingSha256,runtimeCurrentSha256,currentSha256,catalogSha256,action,issuedAt,expiresAt,ownerGrantRef`。schema=`bellteam.module-install-decision.v1`。commonProofは`{proofSha256,proof}`、本体は閉key `schema,publicRequestId,publicPlanId,requestId,planId,originalOperationSha256,publicOperationSha256,decisionSha256,currentSha256,applyState,applyClaimSha256,resultSha256,claimedAt,verifiedAt,ownerGrantRef`、schema=`bellteam.module-install-common-proof.v1`。ID/hash/canonical規則はinspectionと同じ。applyState=not_issued、applyClaimSha256/resultSha256=nullだけ許す。

共通の既Owner fresh認可・私有grant・原apply未発行/同ID close claim/current検証を、信頼済peer1001の同source私有clientから受ける。runtimeは公開body/hashから権限を作らない。受付から最大600秒、原target/storage/runtime current/inspection/現有効catalogと元IDへ束縛し、最終排他内でも期限/本人性を再確認する。旧targetが現catalogに無くてもcloseは復活配置をしないため検証済現catalog自体を要求し、旧targetの許可を捏造しない。

worker/ledger/private保守/component installerの排他内で、実元worker終端・未所有stage無し・回復claim無し・現在配置absent又は固定inventory検証済みを再確認する。元workerのPID namespaceが現在と違う/本人情報不足/proc読取不能なら、以下の検証済み終端bridge又はそのcurrent-bound successorが必要であり、process世代変更を終端証拠にしない。元workerと同namespaceで元PID出生が既に存在しない場合だけ実終端の候補とする。

Root's Nov7 close-only contract replaces the old all-native/writer drain requirement for `close_without_activation`: common owns the original operation/claim and apply-not-issued boundary; runtime owns the actual original worker/storage/fence locks. This bookkeeping action does not require quiescing unrelated Bot/native/conversation work. Normal actual module exchange/lifecycle is unchanged. Parent local ownership and its public ledger projection are integration-owned.

### Current-bound successor of an immutable termination record

The strict same-source termination reader retains its original receiver-source equality. A different current official installer may accept that stopped-worker fact only through a distinct root-private successor; original operation/plan/prepare/termination bytes, hashes and original target source/image remain unchanged. No new stop, namespace inference or public receipt input is allowed.

Only existing Owner-authorized `inspectModuleInstall` through the trusted peer1001 service can mint the successor. It holds worker -> ledger -> private(shared) -> execution .install locks, verifies original raw hash/plan/target/storage/ledger/worker/CID/namespace/source/time bindings, and rejects transactions, unowned stages or recovery claims first. Current source/platform/private binding come from the running official image's validated distribution/config and `inspect_current`. Finalize's internal reinspection and final check read an existing successor only; startup, GET/readFence/read/--read do not mint it.

Fixed file: `state/operations/<original UUID>/worker-termination-successor-<current40hexSource>.json`; its envelope is exactly `{successorSha256,successor}`. Canonical hashing uses the existing sorted compact UTF-8/one-LF rule. Body has exactly15 keys:

| Keys | Binding |
| --- | --- |
| schema, action | `bellteam.module-worker-termination-successor.v1`, `close_without_activation` |
| requestId, planId, originalOperationSha256 | Same original UUIDs and exact raw operation SHA |
| predecessorSha256, predecessorSourceCommit | Complete immutable termination envelope canonical SHA and original prepare.target source |
| currentSourceCommit, runtimeCurrentSha256 | Actual official installer source and canonical current source/platform/private-volume object |
| planSha256, targetSha256 | Exact saved plan raw SHA and canonical original target SHA |
| storageBindingSha256, ledgerBindingSha256, workerSha256 | Original private volume/updater-prefix identity/worker, each equal to fresh actual or original verified binding |
| issuedAt | Local timezone-bearing publication time >= stoppedAt; not authorization or historical install completion |

The source-specific filename and its `.pending` staging alias are owned solely by this issuer. Write/fsync0600 complete pending bytes, link exclusively to final, remove pending and fsync the directory. Under the same locks, a later explicit inspect can remove only this reserved trusted pending alias: if linked to final both must identify the same inode with exactly two links; otherwise pending has one link. This recovers an interrupted publication without partial final bytes or overwriting any immutable record. Read/finalize paths never perform that recovery or write. Existing final records are validated/reused with their original issuedAt and directory fsynced by inspect.

```mermaid
flowchart LR
  Inspect[Fresh authorized inspect / original locks] --> Original[Validate complete immutable predecessor]
  Current[Trusted official source / actual storage] --> Original
  Original --> Successor[Separate immutable current-bound successor]
  Successor --> Evidence[Existing20-key receipt / predecessor+successor commitment]
  Evidence --> Claim[Common original-ID close ownership / one claim]
  Claim --> Final[Runtime final locks / existing successor read only]
  Final --> Fence[Original-ID durable fence]
  Fence --> Save[Common matching completion / history stays unknown]
```

The existing receipt's evidenceSha256 commits `workerTerminationSha256 = hash({predecessorSha256,successorSha256})` on the successor path; same-source evidence remains unchanged. Public20-key receipts and exact2-/3-key POST bodies do not change. Final checks revalidate existing successor, original/current/storage/placement, decision/catalog/recovery absence and one fence. These Python files require a new formal server image and matching module-installer adoption; no live source patch or implicit full-install termination-helper replay is part of this contact.

```mermaid
stateDiagram-v2
  [*] --> NoSuccessor
  NoSuccessor --> Pending: authorized inspect / full original+current checks
  Pending --> Published: complete file fsync / exclusive final link
  Pending --> NoSuccessor: explicit inspect recovers owned unlinked pending
  Published --> Valid: remove owned pending alias / directory fsync
  Published --> Valid: next explicit inspect validates linked alias and final
  Valid --> Valid: inspect reuses or finalize reads / no new successor
```

成功時は元operationと別のroot-owned一回fenceをO_EXCL/file fsync/directory fsyncで保存する。閉返値は`{fenceSha256,fence}`、fence本体は`schema,requestId,planId,originalOperationSha256,decisionSha256,commonProofSha256,action,closedAt`、schema=`bellteam.module-install-fence.v1`/action=close_without_activation。`validateInstallReconciliationFence`を共通へexportする。応答不明/再起動後は同ID readだけで、別decisionでも再発行しない。

### Fence read and plan retention (B-1, 2026-11-08)

```mermaid
flowchart LR
  Plan[plan: prune expired plans] --> Keep[keep plans of pointer ops AND every non-terminal op]
  Switch[termination bridge: scan all ops] --> Fenced{unknown + fence?}
  Fenced -- yes --> Read[read fence: original operation bytes/hash + fence envelope; plan not read]
  Fenced -- no, unknown --> Origin[reconciliation_origin: plan retained above]
  Read --> Skip[closed op excluded from pending]
```

Termination locks (a114f, 2026-11-19): after the walk the switch takes `worker.lock` without waiting (held = a worker job or a reconciliation inspection/proof is running: refuse `HOST_UPDATE_BUSY`, nothing stopped), then `ledger.lock` **waiting**. Every ledger reader (the module service's job and status reads behind `GET /api/updates`) holds `ledger.lock` exclusively for a few milliseconds, and the switch runs while the old body still serves; a non-blocking take there failed the production Z114 body swap with `HOST_UPDATE_BUSY` although no module job was open. Lock order stays worker → ledger, the same as the module worker and the inspection, so the wait cannot deadlock; the installer's 1800 s deadline bounds it.

```mermaid
flowchart LR
  Walk[ledger walk: a non-terminal op that is not unknown+fenced] -->|HOST_UPDATE_BUSY| Refuse[refuse, nothing stopped]
  Walk --> Worker{worker.lock free?}
  Worker -- no: job or inspection --> Refuse
  Worker -- yes --> Ledger[ledger.lock: wait for the short reader]
  Ledger --> Same{operations unchanged?}
  Same -- no --> Changed[HOST_MODULE_ORIGINAL_CHANGED]
  Same -- yes --> Stop[stop and remove the old module-installer]
```

A durable fence is bound to the original operation raw SHA, requestId and planId (taken from the operation itself), so `read_install_reconciliation_fence` validates it without the saved plan. Plan pruning keeps every plan referenced by a non-terminal (unknown) operation, since reconciliation and the termination bridge read it. Cause: production op 53d582f5 had a fence, but its expired plan 5cd4bfd1 had been pruned by a later module plan. The bridge's fence read then raised an uncoded FileNotFoundError (`HOST_MODULE_TERMINATION_UNCONFIRMED`), which blocked the body swap before any stop.

共通HostUpdaterにoperation_pendingという内部判定点を設け、既Host/本体serviceの挙動は従来どおり、同梱moduleだけ検証済同ID fenceをbusy集計から除外する。原unknown/get/台帳pointerは保持し、別要求/in-flightのbusyは保持する。同IDのstartは既原本を返すだけで、旧workerやwork(entry)を再発行しない。共通公開busy解除は有効fence＋共通終端記録の両方を要求する。runtimeだけのfenceを公開成功にしない。

## 正規切替時の元worker終端bridge

Root 2026-11-05採用契約。旧worker namespaceを新版namespace不一致だけで終端扱いしない。公開install.shが選択した同正式imageのmodule-worker-termination.pyだけを短命helperとして起動する。固定helper modelはmodule-update-compose.mjs --termination-helperがnormalのproject/image/private volumeと検証済data/home同親runtimeから導出し、ledger/privateと固定Docker socketだけをmountする。通常module-installer/本体にはDocker socketを追加しない。helperのDocker権限は既公開installerと同等であり、一般利用者向けRPCは追加しない。

```mermaid
flowchart LR
  Public[新正式公開install.sh + 同source image] --> Storage[凍結normalの同親data/homeからprivate device固定]
  Storage --> Lock[固定helper / worker ledger private component排他]
  Lock --> Bind[元unknown hash plan storage worker と実旧CID namespaceを照合]
  Bind --> Prepare[元ID prepare O_EXCL + file dir fsync]
  Prepare --> Stop[同CID restart no / stop / wait / 最終実停止確認]
  Stop --> Record[prepare hash束縛 完全root receipt / O_EXCL fsync]
  Record --> Remove[同CIDだけ削除 / 新版service起動]
  Record --> Inspect[新版inspect/finalize 最終排他で再検証]
  Inspect --> Evidence[既20key receipt / evidenceSha256へのcommitment]
```

helperは対象namespace内で固定readonly Python probeを実行し、元workerのPID出生が不在/別出生でnamespaceが元記録と一致することを停止前に確認する。probeは新正式helper内の固定codeで、旧serviceの/appを差し替えず、本文/資格を読まない。旧serviceのproject/service/image/StartedAt・固定entrypoint/root/read-only/private PID namespaceと3volumeを照合する。正常な初回導入は旧service/未完operationが共に無い場合だけskip。通常切替もworker/ledger排他を維持し、他の未完workerを停止してprepare条件を作らない。

prepareの閉schema bellteam.module-worker-prepare.v1はschema/requestId/planId/originalOperationSha256/planSha256/targetSha256/storageBindingSha256/ledgerBinding/worker/oldService/target/preparedAt。oldServiceはcontainerId/imageId/sourceCommit/startedAt/pidNamespace/modelSha256/project、targetはsourceCommit/imageId。ledgerBindingはdevice/inode、workerは元pid/birth/pidNamespace。元IDのoperations/<requestId>/worker-termination-prepare.jsonにroot-onlyで一回保存する。

完全receiptは閉{prepareSha256,prepare,terminationSha256,termination}でworker-termination.jsonへroot-only保存する。terminationの閉schema bellteam.module-worker-termination.v1はschema/requestId/originalOperationSha256/prepareSha256/oldContainerId/status/running/restarting/pid/finishedAt/exitCode/stoppedAt。status=stopped、running/restarting=false、pid=0、同CIDのStartedAt/image/再起動禁止/stop-wait結果を最終照合する。完全保存後だけ同CIDを削除し、service名を引き直して別CIDを停止/削除しない。

prepare保存不明・stop応答不明・途中record・hash不一致はunconfirmed。再試行でprepareやstopを再発行せず、同IDの既完全recordを読む。完全recordと同停止済みCIDが一致する場合の削除収束、および既削除CIDについて完全record読取だけによる新版起動の再開は可能。不明中は通常installerの保守/起動も非0で止める。対応helperが同imageに無い場合も旧stop/rmへfallbackせず停止前に拒否する。record保存前に旧CIDを削除しない。旧namespaceが事前に失われた場合は拒否し、歴史的な無作用/成功や元unknownを変更しない。

新版backendは既排他内で元operation生bytes/plan/target/storage/ledger/worker/旧service namespaceと切替sourceを完全recordへ再照合する。同namespaceが残っていても途中prepareがあれば完全recordを要求する。recordはroot所有・祖先・mode/nlink/no-follow・canonical hashを検査し、公開JSONを証拠化しない。完全record hashは既evidenceSha256のworkerTerminationSha256へ含め、既公開20key/decision/claim/fenceのDTOを変更しない。Common close-only ownership and normal reception follow the [common contract](../integration/update-jobs.md#close-only-function-and-data-flow-delta); this runtime record does not require common execution/conversation drains.

privileged private readの固定口は同正式imageの `/app/scripts/module-worker-termination.py --read <元UUID>`。既worker/ledger/private/component排他内で保存recordだけを検証し、閉code MODULE_WORKER_TERMINATION_READ/requestId/originalOperationSha256/oldContainerId/worker/receiptSha256/statusをstdoutへ返す。Docker操作/inspect作用/record書込は行わない。Centiは保存済みmodule modelでentrypointをこの固定scriptへ指定した短命読取を使える。通常RPCや利用者bodyからこの私有証拠を渡す口は無い。

切替consoleは閉code MODULE_WORKER_SWITCH/stage/requestId/receiptSha256/oldContainerIdだけ。stageはnot_needed/prepared/stop_returned/recorded/removed/already_stopped。未適用fieldはnull、本文/自由error/環境は出さない。実stop/waitとroot耐久recordは標準Docker製品側で別確認し、fixtureのcommand注入結果を本番成功へ流用しない。

shortcut: 完全receiptは初回切替先sourceへ固定、別sourceへの再切替は元intentのfence完了後か別の明示契約が必要。namespace再生成を自動追認しない。

### 正規private volumeのstorage照合

固定helperの第4引数は凍結normalの同親data/home bindから導出したruntime/server-only/state-dataだけ。既installerのpermission probeが選ぶEngine内local volume（Options null/{}）又は同project label＋exact Options {type:none,o:bind,device:固定device}のprivate volumeを受け入れる。module-updaterはlocal/noOptionsだけ。任意device/driver/追加Optionsを許可せず、private bindの正規形を一般bind許可へ広げない。Old installer mounts (2026-11-08 fix): every mount must be a volume (no Host bind), and the module-updater, private and module-socket mounts must be present with their names. Extra volumes are not refused: the Z-b2 runtime-code volume made the live installer have 4 mounts, and the former exact count of 3 stopped the final body swap with HOST_MODULE_SWITCH_STORAGE.Docker socket以外のHost bindをhelperへ増設しない。公開20key/元worker namespace/排他/prepareと完全receiptの意味は同じ。

The socket capacity and safe exception logging contract is owned by [the shared runtime Server](container-update.md#socket-capacity-and-diagnostics). Module installation uses that same handler; source supply and parent apply remain separate.

## Runtime targets (Z-b2)

The same service also installs the four fixed runtime targets (`kind:"runtime"`): `install_runtime` verifies with `verify-runtime.py`, stages and commits the next-launch selection on the `runtime-code` volume, and sets the job ready itself. Canonical contract: [runtime-updates.md](runtime-updates.md#updater-job-and-supply-contract-slice-b).

## 起動時の公式catalog確認が失敗しても止まらない（2026-11-08）

`serve`は起動時に公式catalogを一回確認する（GitHub APIとRelease）。この確認が失敗しても、serviceは止まらずにsocketを開く。失敗は`catalog/refresh.json`のstatus `failed`として残り、受理済みのcatalogがあればそれで計画を受け付け続ける。再確認は成功するまで60秒ごと、成功後は900秒ごと。初回でcatalogが一つも無い間は`--health`が失敗する（catalogが無ければ計画できないため）。次の確認が成功すれば、その時点でhealthyになる。

原因：以前は起動時の確認の失敗がそのまま例外になった。serviceは`MODULE_INSTALLER_STOPPED`で終了し、再起動を繰り返していた。2026-11-08のCI（arm64、run 42478770320）では、共有IPのGitHub API回数制限でこの状態になり、`MODULE_INSTALLER_START_FAILED`で失敗した。本番でも、本体の入れ替えの瞬間にGitHubへつながらないと、同じ理由で入れ替えが失敗し得た。この停止は何も守っていなかったので外した。

## モジュール別 install plan（2026-12-10 割り当て）

src/execution-install-plan.mjs、src/diagnostics-install-plan.mjs、src/memory-install-plan.mjs、src/usage-install-plan.mjs は、runtime の webGatewayInstallPlan へ「どの部品か」を名乗るだけの固定入口で、このモジュールが持つ（notifications-install-plan.mjs と同じ形）。置き換え手順・検証・権限は web-gateway-release.md と notifications-release.md が正本。試験は test/web-gateway-install-plan.test.mjs だけ。各部品の担当は、自分のモジュールからこれらを外している。
