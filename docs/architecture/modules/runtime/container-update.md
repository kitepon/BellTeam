# container更新の限定受付と停止を跨ぐworker

runtime所有エピネル。Root container-update-host-contract/update-center-api/update-catalog-root-contract（2026-11-03）を実装する。OS条件はEmma container-update-host-source-conditions-20261103。この文書はHost版source契約で、各設置先の配置・稼働は固定版の導入原本で確認する。

```mermaid
flowchart TD
  UI[認証済みアプリ / 同じ許可済みBot運用] --> Common[Molly: plan・requestId・再起動確認]
  Common --> Client[runtime: 固定Unix client / NDJSON64KiB・5秒]
  Client --> Socket[固定socket / peer Host UID1001 / 同時16]
  Socket --> Capacity[Handler capacity / 16 active / wait for a free slot]
  Capacity --> Host[root限定受付 / path・env・shellを受けない]
  Catalog[Centi: 正式発行の公式検証] --> Store[root immutable catalog / 鮮度・失効・単調採用]
  Store --> Host
  Host --> Plan[root保存plan / target・current前提・5分期限]
  Plan --> Ledger[requestId永続ledger / 同ID同planは照会 / 異plan409]
  Ledger --> Unit[別system manager worker.service / Restart=no]
  Unit --> Bound[worker一回claim・lock / ledger fsync・受領ACK]
  Bound --> Accepted[永続受領＋worker束縛後だけaccepted]
  Unit --> Installer[固定root closureの既installer / 保持・起動・戻し]
  Unit --> Module[同image固定module installer / code・receipt配置だけ]
  Module --> Recheck[親prepareReleaseで配置・互換を再検査]
  Recheck --> Exchange[同module controllerの実交換 / 他module・親は継続]
  Installer --> Verify[実CID・immutable image・source・health確認 / 一時的な失敗は最大3回確認し直し、毎回の例外をverify.logへ]
  Verify --> Result[同requestIdへdurable終端 / cleanup失敗分離]
  Result --> Client
  Client --> Get[同ID get / ledger排他を待機して再読]
  Get --> Result
```

標準の公開installerに同梱するmodule導入経路は[箱同梱module導入](module-installer.md)が正本。以下は既Host機構およびcontainer全体更新を跨ぐworkerの契約であり、標準導入にHost構築を要求するものではない。

## 固定配置と公開機構

公開箱の専用service/Docker独立worker・状態所有・導入は[箱同梱の本体更新](container-update-bundled.md)が正本。`createUpdateClients()`と親DIはcontainer専用socketと既module socketを分け、専用mountの無い旧Hostだけ同clientを双方へ使う。以下は既Host/system manager版の契約であり、公開箱へ別Host構築を要求しない。

Host prefixは `/srv/bellteam/shared/tools/bellteam-container-update-host`。releases/SHAにroot-owned全code/import/既installer closure、catalogに信頼済catalog、state0700/通常file0600、socket親root:1001/0750とupdate.sock0660。各祖先まで非symlink/root管理/非特権write禁止。実Hostの既shared祖先が成立しなければ権限を奪わず設置拒否する。normalへsocket親だけRO bindし `/run/bellteam-updater/update.sock` へ接続する。state/code/catalog/Docker socketをnormalへ渡さない。同1001子とのOS隔離とOwner本人性をpeer UIDだけで保証しない。

`src/container-update-client.mjs:createContainerUpdateClient()` がcapabilities()/catalog(componentId)/plan({planId,catalogSha256,versionId})/start({requestId,planId,confirmContainerRestart})/operation(requestId)を提供する。checkCatalog()は閉操作`checkCatalog`（params `{}`）で、Host内の公式catalog取得`refresh_catalog`を要求時にも実行し、結果の`catalog/refresh.json`記録`{status,checkedAt,error}`を返す。取得失敗はstatus:failedの記録として返し503にしない。`refresh_catalog`はモジュール内一つの`threading.Lock`で直列化し、背景の15分thread・要求・同一process内の他要求が同時に二つのcatalogを入れ替えない（実行中なら待つ。`with`が戻り/例外で解放する）。checkCatalogのclient timeoutは6分（取得3回×15秒＋検証120秒×待ち一回分）。plan・start・operation読み・admitJob・updateJob・memory limit適用・companion再起動はconnectだけ5秒で、frame送信後は応答を待つ（[update-jobs](update-jobs.md)）。他callは5秒。requestIdとplanIdは共通API UUIDv4。planは正式catalogのcontainer/platform/versionを選択し現CID/image/sourceを固定、5分期限。startは再起動確認と現前提を再検証し、同ID異plan/別ID並行を拒否。応答欠測はunknownとして同ID GETへ戻し、自動再発行しない。

`container-update-host.py`のCLIは引数無し受付、固定--worker UUID、root限定--probe/--refresh-catalog/--install-catalogだけ。operationはcapabilities/catalog/checkCatalog/plan/start/getの閉集合、一接続一frame、JSON UTF8 64KiB/5秒/同時16、未知key/型/偽peerを作用前拒否。callerに任意entry/path/URL/env/Docker引数を供給させない。root stateにintentをfsyncしてから別worker serviceを起動し、workerの一回claim・PID出生/unit・永続ACK後だけaccepted。daemon再起動でunknownを再発行しない。

別workerはsystem managerのserviceでType=exec/Restart=no/固有requestId unit、受付・本体へのPartOf/BindsTo無し。setsidだけで同cgroupを残す方式やKillMode=none/processを使わない。受付はAF_UNIX/空capabilities/strict filesystem/固定write state+socket、Docker socketを隠す。workerは既installerのclosureへ必要な固定アクセスを別unitへ定義し、受付制限を機械コピーしない。

## 実行・保存と異常

root管理のnormalモデルと固定設置先を使い、現在CID/source/imageを照合して既public installerの保持/停止/新起動を呼ぶ。新imageは正式catalogのimmutable OCI refだけ。workerはselected local image IDと再起動後の実image/source/healthを照合し、実稼働までcompletedにしない。起動失敗は保存世代の既recoverへ戻す。cleanup失敗は正常本体を戻さず別結果に保持する。

受付intentとworker受領の間、又は副作用中に失った処理はunknownを保持し、同ID又は別IDへ自動再発行しない。current/previousはledgerへの参照だけで、同target/時刻を要求同一性に使わない。root正常log/公開結果に要求自由本文/秘密/Host絶対pathを返さない。旧ledger/active codeを世代pruneで消さない。 期限切れplanのpruneはcurrent/previous pointerと未終端(unknown)operationが参照するplanを残す（reconciliation/終端bridgeが読む）。

plan・start・getは台帳の短い読み書きと競合した時、ledger排他の解放を待つ（`HOST_UPDATE_BUSY`で断らない）。getは最新原本を読む。worker消失の判定・unknown保存も同じ排他内に保つ。clientの5秒通信期限、受付/workerの非待機排他と一回claimは維持する。通信期限や実worker消失は引き続きunknownとして扱い、設置completedを親の交換成功へ補完しない。

保存済みphase unknownはgetでworker消失へ再分類せず、元error/updatedAt/原本bytesを保持する。実行例外のHOST_UPDATE_EXECUTION_UNKNOWNを、正常にworkerが終了した後のgetでHOST_UPDATE_WORKER_LOSTへ上書きしない。適用中に本人性を失ったworkerは従来どおり一回unknownを保存する。unknownをTERMINAL集合へ追加せず、新規要求/並行実行の既拒否と同UUIDの非再実行を維持する。保存原本に無い過去の原因や配置成否を復元したとは扱わない。

catalog root保存はCentiの専用公式verifier成功後のみ。初回固定期待値と正式自動発行元からの検証供給を分ける。鮮度/失効/過去採用拒否はCenti一正本へ合わせ、未供給/期限切れ/失効ではpublished不明・実行capability false、現在稼働は保持。UIの旧版選択をcatalog巻戻しへ読み替えない。

## 導入と確認

固定source/closure、全実行file/権限、socket/mount/unit、起動停止/削除/旧release戻し、active/unknown保持と実測をRootへ一式返す。root常駐の実Host登録はこのsource差分から発行しない。socket親inodeは維持しleafだけ再作成。codeは別root release＋固定unit pin、参照中codeとledgerを保持、ledger snapshotへ巻戻し無し。

直接試験は偽peer/未知key/過大frame/任意target拒否、同ID再送0/異plan409/並行409、永続受領・worker境界、daemon/本体消失でもworker継続、同ID結果再読、失敗戻しとcleanup分離、root ancestor拒否。人工executorの成功をDocker/Host/署名/実停止へ加算せず、通常main後の隔離実物は別結果で結ぶ。

## 実装の追加境界

Rootコード公開はinstall-container-update-code.pyで固定14fileのimagePath/installPathと最終bytes/hashを検証し、停止したままの一時image containerからだけ取り出す。Source SHA別immutable dir/完全inventory/受入recordを起動前に再検証する。OS toolはPython>=3.11・canonical Node/Docker/Compose/system manager・/usr/bin/ghの公式必要flagsを前提とする。

Host planのexpectedには実mount/specをtarget順で正規化したstorageBinding hashを持つ。生のHostpathをAPIへ返さず、worker受領前/新起動後にprivate normalと実bind/volume名/RO/subpathを照合する。新imageのlocal ID/source/healthyと保存先本人性の確認までcompletedにしない。

### Post-swap verification retries (2026-11-21)

`execute_installer` confirms the new body (real container ID, image ID, source commit, `healthy`, storage binding) with `inspect_current()` after the installer exits 0. The first Z150 lab swap was rolled back because the host stalled about 100 s and the single inspection hit a 30 s docker timeout. The inspection now runs up to 3 times, 10 s apart (`VERIFY_ATTEMPTS`, `VERIFY_RETRY_SECONDS`), for a `Failure` or `SubprocessError` only; every failed attempt is appended to `verify.log` (0600) in the operation directory, next to `installer.log` and `recover.log`. The same retry checks the restored old body after a rollback. A body that really does not confirm (wrong image/source, unhealthy) or an inspection that fails on all 3 attempts still takes the existing rollback; nothing new is refused, and the retry ends by itself after 3 attempts. The rollback does not yet restore the container-updater image (install.sh `--recover` skips the updater step); that mixed state is tracked separately.

### Failed new body is kept before the rollback (2026-11-24)

When the installer exits nonzero or the new body is not confirmed, `execute_installer` writes `failed-body.log` (0600, operation directory) before it starts `--recover`: the container's `State` (status, exit code, OOMKilled, restart count, started/finished) and the last 80 log lines (stdout and stderr merged, at most 16 KiB). The recovery recreates the container named `bellteam`, so its log is gone afterwards (the Z188 body's exit 13 was unreadable for hours). It is best effort: any failure of the capture is dropped and the rollback never waits on it. The file is read by the operator or Molly only; no API field carries it. Exit: none needed, one write per failed attempt, overwritten by the next.

### New bind at worker admission (2026-11-11)

`verify_model_mounts(normal, mounts, specs, new_binds=False)` is the one storage check. Callers:

| Caller | When | `new_binds` | Why |
| --- | --- | --- | --- |
| `HostUpdater.worker` admission (`assert_model_binding(observed, new_binds=True)`) | before any stop, against the old body | True | The model may add a bind the old body does not have yet. |
| `execute_installer` `verify()` | after the new body is healthy, against the saved generation `normal.json` | False | The new body must carry every model mount, the new bind included. |
| `--probe`, `container-update-service.py --configure` | provisioning / after install | False | Model and running body must already agree. |

With `new_binds=True`, a model mount that has no running mount at its target passes only when all of these hold: type `bind`; absolute target and source; the target is not equal to, under, or a parent of any running mount destination. Every other model mount still matches exactly (destination, type, RW, source; volume name/subpath/nocopy). Protection kept: the recreate reattaches every existing bind/volume to the same data, and a new bind cannot shadow or split an existing mount. New volumes, and a model that drops a running mount, are unchanged (still refused / not checked as today). No new guard: this narrows an existing refusal.

```mermaid
flowchart TD
  Model["installation/normal.json mount"] --> Match{"running mount at target?"}
  Match -->|yes| Exact["exact match required (as before)"]
  Match -->|"no, admission (new_binds)"| New{"bind, absolute, no overlap with running destinations?"}
  Match -->|"no, after start / probe / configure"| Refuse["HOST_UPDATE_STORAGE_BINDING"]
  New -->|yes| Pass["admitted; swap recreates with the new bind"]
  New -->|no| Refuse
  Pass --> After["after start: verify() requires the bind on the new body"]
```

catalog(componentId)はHost nativeの選択1recordだけを64KiB以内で返す。publication status/checkedAt/errorはfeed取得確認を表し、catalog署名受入/期限と実稼働版から分ける。定期供給の失敗を更新なしへ置換しない。署名済失効unionを耐久保持、古いcatalog採用/同時刻別digestを拒否、catalog資材公開後にactivation保存が失敗した場合もplanを止めて同資材のrepairでだけ解消する。

専用のtest/helpers/container-updater-systemd.pyは、disposable root/systemd環境で実peer1001/別service cgroup/受付停止後worker継続/同ID再照会/socket親inode保持を確認する入口。engine・署名は人工なのでその証明へ加算しない。本coding環境はUID1000/systemd tools無しで未実行、供給側native VMへ接続する。

## 未配置module archiveの設置

既Unix受付/別workerを再利用する。`moduleInstallCapabilities()`はHostの`moduleInstallProtocol:1`を要求し、旧Host・正式catalog未供給はfalse。`planModuleInstall({planId,catalogSha256,componentId,versionId})`は固定8componentの正式catalog/native platformだけを選ぶ。`startModuleInstall({requestId,planId})`は同startへ`confirmContainerRestart:false`、結果は既`operation(requestId)`へ。任意URL/path/envやrestart指定を増やさない。Mollyの公開operation UUIDは一つ、各install stepは耐久保存した別UUIDをstart/getへ一貫使用する。

plan/start/workerでcatalog鮮度・選択target・実親CID/image/source/volume bindingを再検査する。worker受領前に現在のimmutable imageをnetwork none/UID1001/no-mountで起動し、実Node26/platform・固定installer存在・そのimageの業務互換exportと既mount plannerを確認する。helperへ渡すnormal投影はmount/name/imageとAITERM_STATE_BASEだけで、親の資格環境を渡さない。固定Docker helperは--interactiveでこのJSON投影のstdinを接続する（TTYは使わない）。返るprivate volume名も実normalのRO control mount本人と一致させる。helperのComposeモデルをroot実行へ転用しない。

archive/bundleは正式GitHub release URLだけからroot管理`state/module-incoming/<component>/<SHA>`へsize/hash付きで取得する。redirectも公式HTTPS閉集合、未知origin/port/user情報は拒否。file400・一時dirからNOREPLACE公開・親fsync、再利用時も完全inventory/size/hashを再確認する。現在の同imageで固定`install-<component>-release.py`を実行し、同componentのincoming親をRO公開し、既installerがその下の固定SHAを開く。RW公開は同private volumeだけ。既installerの公式署名/source/runtime/full inventoryとcode→receipt最後の公開をそのまま使う。親serviceのstop/restart/replaceはこのHost工程に含めず、配置完了後に親のprepareRelease→実controllerへ渡す。

containerのcurrent/previous参照は保持し、module設置は別`module-current.json`で同UUID ledgerを参照する。両方とも同ledger/worker lockで排他し、unknownは次要求で越えない。期限・helper非0・結果欠測はunknownを保持し同UUIDで再実行しない。Docker client期限でも実helper終了を推定せず、その設置は要解決として保持する。正常公開後だけ入力cacheを自己回収し、回収失敗は配置成功と分ける。未確定cacheは各module最大4組を保持し、先に原operationを解決する。

初回はこのHost code/現在image内固定installer・socket mountを導入する必要がある。登録済みmodule交換を後発Host口待ちにせず、未配置をprepare成功へ補完しない。新7Python境界（正式選択/入力拒否・同UUID・container排他・限定mount・資格非移送・unknown再送0）とclient/planner3境界は人工I/Oで確認した。実Host/systemd/Docker/署名・対象moduleだけの実交換成立は別の本人受入へ結ぶ。

## Socket capacity and diagnostics

The shared Server used by Host, module-installer and bundled container-updater keeps at most 16 active handlers. A connected request waits for a free slot on the accept thread; remaining connections stay in the bounded socket backlog. Catalog fan-out must not silently discard an install start/get request. The existing client five-second deadline still applies; no delivered request is retried or replayed (connect-stage EAGAIN below is not a delivery). Peer/frame validation and worker/ledger ownership remain unchanged. Unexpected Handler exceptions emit only HOST_UPDATE_REQUEST_FAILED and the exception class to stderr; exception messages, request bodies, paths and credentials are omitted.

The source-local capacity contact confirms the seventeenth request is dispatched once after a slot is released. This fixes a demonstrated silent-drop defect; the original ff55 public failure has no saved handler-count or exception trace, so this change does not attribute that historical failure to saturation.

### Full backlog at connect (2026-11-09)

Production 481e8d18, 06:52 JST: with all 16 handlers busy the bounded backlog filled, and Linux refused the AF_UNIX connect with EAGAIN. The client mapped it to `UNREADABLE/EAGAIN`; inside the executor's install poll (`moduleHost.operation`) that ended web-gateway job af88fe02 as `UPDATE_MODULE_ABORTED` after the Host had completed the install, leaving the operation unknown. The same EAGAIN hit a plain operation GET. That abort was a give-up: a busy socket is not data loss or a wrong target.

| Step | Data | Owner |
| --- | --- | --- |
| Connect | fixed socket path → connected socket, or connect error before any byte is written | runtime client |
| Connect refused with EAGAIN | nothing sent → wait 50 ms, connect again (any operation, `start` included) while the call's existing deadline (5 s, checkCatalog 360 s) lasts | runtime client |
| Send / read | one frame out, one closed reply in; failure after connect stays typed UNREADABLE, never resent | runtime client |

```mermaid
flowchart LR
  Call[call operation] --> Connect[connect fixed socket]
  Connect -->|connected| Send[write one frame] --> Reply[closed reply or typed failure]
  Connect -->|EAGAIN, nothing sent, deadline left| Wait[50 ms] --> Connect
  Connect -->|other error, or deadline spent| Failure[UNREADABLE path + errno]
```

Exit: the backlog drains as handlers finish, so the next connect is accepted and the call continues; the executor's poll then reads the completed install and goes on to apply. Only an EAGAIN that outlasts the call's own deadline surfaces as before. Other connect errors (ENOENT, ECONNREFUSED: no updater listening) and every post-connect failure are unchanged.


The 2026-11-07 durable job / real readiness / restart-limit contract is canonical in [update-jobs.md](update-jobs.md). It supersedes unknown-as-job-state and worker-bound-only acceptance text for new jobs. Legacy historical receipts remain unchanged.


## Module capability acquisition failures (Z-a3)

`moduleInstallCapabilities()` is a read-only runtime client contact. Its only current production caller is common `prepareStep(planning=true)`. A successful capabilities reply is checked against the running distribution source and protocol; explicit incompatibility still returns `{supported:false,reason}`. A failed capabilities exchange rejects with the existing typed socket/protocol error, including its fixed path/reason, rather than inventing an unsupported capability. Local `/app/distribution.json` read/parse failures reject as UNREADABLE with that fixed path and bounded errno or DISTRIBUTION_INVALID. No free exception message, environment or file bytes are returned. Common owns projecting the returned capability reason and typed acquisition failure into the plan result; neither result launches an installer/job or retries a call.

| Function | Input → output | Owner |
| --- | --- | --- |
| Acquire module capability | fixed Unix capabilities read → validated reply OR original typed acquisition failure | runtime client |
| Bind local source | fixed distribution read/parse + reply source → supported/source mismatch OR typed local UNREADABLE | runtime client |
| Expose planning outcome | capability reason or thrown acquisition error → common plan failure | integration |

```mermaid
flowchart LR
  Plan[Common prepareStep planning] --> Read[Runtime fixed capabilities call]
  Read --> Reply[Validated reply]
  Read --> Failure[Typed socket or protocol failure]
  Reply --> Source[Fixed local distribution source read]
  Source --> Compare[Existing source and protocol comparison]
  Source --> Local[UNREADABLE fixed path and bounded reason]
  Compare --> Capability[Supported or explicit incompatibility reason]
  Capability --> Plan
  Failure --> Plan
  Local --> Plan
```

The failure path leaves the read immediately and releases its socket through the existing finish path. A later explicit plan can read again after the concrete connection/file problem is repaired; no persistent gate or retry is added. Same-source enforcement remains unchanged. Historical generic refusals cannot be retrospectively labeled timeout or source mismatch because their subreason was discarded.

## operation.json has one lock for every replace (2026-11-09 JST)

Cause (found from intermittent `test_durable_acceptance…` errors): `read_json` opens the file and then compares the open file with `lstat` of the path; a concurrent `atomic` rename between the two makes the check fail with `HOST_UPDATE_TRUST`, which `read_operation` reports as `UNREADABLE`. Readers (`start`, `get`, `job`) hold `state/ledger.lock`, but the worker wrote `phase: applying` without it. A `start`/`get` arriving at that moment returned an error for a healthy operation.

Every write of `operations/<id>/operation.json` now happens under `state/ledger.lock` (the `applying` write was the only one outside it), so a locked reader never overlaps a rename. No field, state or failure output changes.

```mermaid
flowchart LR
  Worker[worker: accepted / applying / final] -->|ledger.lock| Op[(operation.json)]
  Front[start / get / job] -->|ledger.lock| Op
```

## Host catalog fetch retries transient GitHub failures (2026-11-09 JST)

Cause (Web791+801, Centi's receipt): the official catalog `updates-20261109T075719Z` (cde9b78f, 31476 B) was published and the running body's reader accepts its bytes, but `POST /api/updates/catalog-check` returned `publication.status: failed`, `HOST_UPDATE_PUBLICATION_UNCONFIRMED`, and `/api/updates` kept catalog 17c61149. `container-update-host.py:_refresh_catalog` read the GitHub release list, `catalog.json` and its bundle with one 15 s request each; github.com was flapping 200/504 for these exact asset URLs (a cached 504 per URL string), and one failed read failed the whole check. That give-up named no protection.

`fetch_publication` now retries transient failures (HTTP 408/425/429/500/502/503/504, network errors, timeout or truncated reads) with 2..15 s backoff in a retry scheduling window of 60 s per read; the last request retains the existing 15 s socket timeout. For `https://github.com/kitepon/BellTeam/releases/download/...` URLs every retry adds a one-off `?attempt=<n>-<ns>`: same host and path, and the bytes still go through the unchanged signature/verifier/pointer path. Other HTTP statuses and redirect-policy failures raise at once. After the window the check records `failed` as before; the 30-minute refresh timer and the next on-demand check are the exit.

```mermaid
flowchart LR
  Read[GET list / catalog / bundle] -->|200| Verify[verify_and_install_catalog: signature + reader]
  Read -->|transient| Wait{schedule next retry within 60 s?}
  Wait -->|yes: sleep, release URL gets a one-off query| Read
  Wait -->|no| Failed[refresh.json status failed]
  Read -->|other status / redirect policy| Failed
  Failed -.->|30 min timer or next catalog-check| Read
```

Impact: `scripts/container-update-host.py` (`fetch_publication`, `_refresh_catalog`) and its test. The host copy is installed from the body image, so this takes effect with the next approved body swap; until then the running host keeps the single read and recovers on the next timer/check that reaches GitHub cleanly.

## Catalog lookup cost

`HostUpdater.catalog(requested)` proves that no release newer than `state.json` is on disk. Reading every release for that on every call made `update.sock` back up (EAGAIN) once 725 releases had piled up.

```mermaid
flowchart LR
  L[catalog lookup] --> S[read state.json]
  L --> D["list catalog/releases, 64-hex names only"]
  D -->|name not in memo| R[read installation.json once] --> V[parse publishedAt] --> M[(HostUpdater memo: name -> publishedAt)]
  D -->|name in memo| M
  M --> G{publishedAt <= state.publishedAt}
  G -->|no| E[HOST_UPDATE_CATALOG_COMMIT_INCOMPLETE]
  G -->|yes| C[read and hash the requested catalog]
  A[accept_catalog under catalog.lock] --> W[write state.json] --> P[prune superseded releases] --> X[(catalog/releases and catalog/runtime)]
  B[installer start] --> L --> O[bind update.sock]
```

| Contract | |
| --- | --- |
| Owner of the memo | the `HostUpdater` instance; empty at process start; names that are no longer listed are dropped |
| Why it cannot go stale | a directory name is the SHA-256 of its `catalog.json`; `publishedAt` is a function of those bytes, and the directory is published whole and read-only (0555 / files 0444) |
| Threads | `catalog_dates_lock`: one caller reads the unknown names, concurrent requests wait for it |
| Installer start | the memo is filled before `update.sock` is bound; a failure there is left for the lookup itself to report |
| New or half-committed directory | not in the memo, so it is read on the next lookup: the guard fires and clears when a refresh writes `state.json` |
| Failed read | nothing is remembered; the same error is raised again. A directory pruned by another process after the listing is skipped |
| Pruning | keeps the accepted catalog, the previous one, every release newer than `state.json` and the newest `CATALOG_KEEP` (8). Others: remove `catalog/runtime/<sha>.json`, rename the release to `.catalog-<sha>`, delete |
| Interrupted prune | the `.catalog-*` sweep at the next accept finishes it |
| Effect on the healthcheck | `module-update-service.py --health` is a new process with an empty memo; pruning bounds what it reads |

Ships with the Body / host updater release.


## Removal of old module releases

Cause: `install()` in `scripts/install-web-gateway-release.py` publishes every module release to `<private>/<component>/releases/<sha256>` and nothing removed one; only the catalog store was pruned (`prune_catalogs`).

Releases are moved aside only while no Body or module process exists, so no guard against a running one is needed. No RPC, no new process, no user step.

```mermaid
flowchart LR
  Install[install.sh: old Body removed] --> Prepare[state-maintenance prepare]
  Prepare --> Server[state-maintenance to-server, root, exclusive flock on private]
  Records[state/COMPONENT-release.json] --> Server
  Ledger[state/update-ledger/ledger.json] --> Server
  Server -->|after migrateServerState returned: rename| Aside[(.remove-*)]
  Aside --> Sweep[module-installer start: delete in background]
```

Port: `runStateMaintenance(command)` in `src/server-state-transfer.mjs`. It writes the command's one JSON line to stdout first; only for `to-server` it then calls `retireModuleReleases`. `prepareServerStateRuntime` and `migrateServerState` do not remove anything.

### Why the window is safe

| Who reads `<component>/releases` or `memory-code` | During `to-server` |
| --- | --- |
| Body, module children, seats, web-gateway | do not exist. They hold a shared lock on the private folder (`server-start.c`, `*-start.c`); the command runs under `flock -x -n` on it (`compose.state-maintenance.json`), so a leftover one makes it fail as before |
| `install()`, execution install inspection | take the same shared lock |
| run host, vendor host, call bridge | mount only `state` subpaths and tools, never the releases |
| `body-preflight.mjs` | no lock; finishes before `install.sh` and reads current and previous only, which are kept |

Every forward install and in-app update runs `install.sh`, which runs `prepare` and then `to-server` after it removed the old Body. When `migrateServerState` has returned for `to-server`, `state/` is in the private folder and the transaction record is gone, so a legacy layout cannot look like "nothing selected". A restart without `install.sh` (host reboot, memory limit, sidecar restart) and `install.sh --recover` remove nothing; that only postpones removal.

### Keep rule

A 64-hex directory in `<component>/releases` (the 13 components of the installer's allow list) is kept when it is one of:

| Kept | Source |
| --- | --- |
| `currentVersionId`, `previousVersionId` | `state/<component>-release.json` |
| `from.version` of the latest `completed` operation with `plan.scope == "component"` that has a step for the component (the rollback source, `update-module-executor.mjs`) | `state/update-ledger/ledger.json` |
| `from.version` and `target.version` of the steps of every operation whose phase is not `completed` or `failed` (`unknown` is unfinished) | same ledger |

`from` / `target` live on the ledger's plan entry (`plans[].steps`, matched by `operation.plan.planId`). Steps of `container` and `runtime-*`, and values with `origin == "builtin"`, name no release. Everything else is moved aside. An installed release that was never adopted, or one the catalog names but nothing selects, installs again by the normal path.

Records are opened no-follow and must be regular, `1001:1001`, `0600`, one link; `state` (`0711`) and `state/update-ledger` (`0700`) must be directories of uid 1001 without group or other write. Limits: 4 KiB for an adoption record, 64 MiB for the ledger.

| Read result | Effect |
| --- | --- |
| adoption record absent | nothing is selected by it |
| adoption record unreadable, or wrong owner, mode, size, schema or field | keep all of that component |
| ledger or its folder absent | it keeps nothing |
| `state` or ledger unreadable, wrong schema, a non-builtin module version that is not 64-hex, or an operation whose plan is missing | keep every component |

Protection: data needed to run or roll back a module is not deleted.

### Move, then delete

1. `to-server`: rename `<component>/releases/R` to `<component>/.remove-R.<uuid>`. Then list `memory/releases` again and rename every `memory-code/<sha>` without a release there to `memory-code/.remove-<sha>.<uuid>`, so a release that failed to move keeps its code. Skip that step if the listing fails other than by absence. `memory-code` stays `0555`. Sync the directories. Nothing is deleted here, so the stop does not grow with the pile.
2. `module-installer` (`module-update-service.py`), at start and after its socket is published, deletes every `.remove-<sha>.<uuid>` in the component folders and `memory-code` in a background thread. It takes no lock on the private folder: nothing reads these names, `install.sh` removes the old `module-installer` before the window, and a held shared lock could only make the `flock -x -n` of the next maintenance refuse with the Body already stopped.
3. A failure writes a fixed code to stderr (`MODULE_RELEASE_RETIRE_FAILED`, `MODULE_RELEASE_SWEEP_FAILED`), continues with the other entries, and never sets an exit code or stops the update.

| State \\ event | to-server: kept by the rule | to-server: not kept | module-installer start | interrupted |
| --- | --- | --- | --- | --- |
| `releases/R` | `releases/R` | `.remove-R` | `releases/R` | `releases/R` (next `to-server`) |
| `.remove-R` | `.remove-R` | `.remove-R` | deleted | `.remove-R` (next start) |

Every `.remove-*` leaves at a later `module-installer` start; a catalog can install R again meanwhile under `releases/R`.

### Limits

- The first `to-server` with this code clears the existing pile.
- Releases installed between two Body installs stay until the next one.
- An operation left `unknown` keeps its releases while the ledger keeps the operation.
- A host still on the legacy Host updater has no `module-installer`: releases are moved aside but the disk is not freed. Out of scope; main-server runs `module-installer`.
