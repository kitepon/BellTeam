# installer・状態移行・backup/restore

責任者：モリー。公開窓口は[runtime](README.md)の`update`。配布構成・採用imageと公開は[distribution](../distribution/README.md)、本番実行はトロニー、OSは各Host担当。既installerは以下の現行契約を保持する。アプリからの限定Host受付とworkerのsourceは[container更新](container-update.md)へ分離し、source実装と実Host導入を区別する。

H1対応の保存要求では、旧CID停止/再起動防止・writer検査・private準備後にoffline checkpointを行い、通常bootstrap前に復元を採用する。[H1接続候補](resume.md)を参照。保持非対応の旧/tmp初回と通常リセット更新を区別し、正式版へ供給済みとはしない。

## installerは停止前の準備と、停止後の保守を分ける

Flows: dynamic view `runtime_install`, `runtime_state_migration`, `runtime_restore_point`, `runtime_image_cleanup` in [module.c4](module.c4).

| 機能 | 実関数/入口 | 失敗時に残るもの |
| --- | --- | --- |
| 設定固定 | `distribution/server/install.sh` | imageのIDを固定しimage内の保守/Cursor scriptを抽出。normal/maintenanceの同世代JSONはprivate。後から.envやtagが変わっても途中で選び直さない |
| 初回storage | installerのpermission probe/volume照合 | UID1000の実読取拒否が成立するHostはlocal bind volume、拒否されない共有folderはEngine内volume。既volumeのname/driver/labels/optionsが違えば停止 |
| 旧model回収 | `capture_previous` | 実旧CIDのlabels/working directory/hashで旧normalを証明する。受け付ける旧config_filesは`<working>/compose.yaml`、`.bellteam-compose.*/normal.json|previous-normal.json`、公開修理手順（existing-install-repair.md）が残す`<install>/.bellteam-repair.*/normal.json`。新旧設置dirが異なっても保存先が一致すれば保持できる。証明不能や必須保存先不一致は旧本体を停止せず拒否 |
| recover | installer `--recover` | 保存した旧model/旧imageが存在することを停止前に確認。現在データを旧配置へ戻す場合もあり、古いbackupへ巻き戻す操作ではない |
| writer確認 | `assert-state-writers-stopped.sh → stateWriterPlan/Volumes/Sources/assertStateWritersStopped` | 全containerの稼働/restart policyとRW mount、volume実体、canonical pathを比較。Hostユーザーからobserved bind/deviceが不可視なら、同固定imageの短命metadata readerでdaemon rootをRO mountし、全pathをそのroot内で再解決する。絶対symlinkもdaemon root内で辿り、既存observedの欠測/danglingは拒否、plannedだけ未作成末尾を許す。capabilityはDAC_READ_SEARCHだけ、networkなし・rootfs RO・no-new-privileges。Host chmod/sudo/daemon設定変更は要求しない。通常のHost解決が可能なら既経路を使う。Docker socketはreaderへ渡さず、env/資格内容を証拠へ複製しない。例外：state device上の`state/auth-mediation/run-state`と`state/auth-mediation/run-host-control`（とその配下）だけをRWで持つ兄弟container（run host。cloudflaredを保つためBody入替をまたいで稼働し続ける）はwriterに数えない。canonical path一致のみで判定し、名前・labelは信用しない。state volumeのvolume subpath mount（`docker inspect`の`HostConfig.Mounts[].VolumeOptions.Subpath`が`state/auth-mediation/run-state`または`run-host-control`以下、Source=volume名、Target=Destination一致）も同じく数えない（volume名だけでwriter扱いにしない）。configMountsが無い/不一致なら従来どおりwriter。他のstate/data/HOME pathを1つでもRWで持てばwriterのまま。checkerは選ばれた入替先imageから`install.sh`が取り出して走らせる（forwardも`--recover`も`saved/normal.json`の対象model）。いつ走り、いつ省くかは下の「Body swap: unrelated containers and recovery self-exit」 |
| writerの限界 | `participates/volumePaths` | stoppedContainerのunless-stoppedだけを特例扱い。未知driver/metadata/aliasは成功へしない。snapshotだけでは保守中の新writerを防げないためlock/data sealと組合せる |
| maintenance | `compose.state-maintenance.json` | networkなし、固定entry、private rootの排他flock、runtimeとprivate volumeだけ。root処理はこのオフライン保守が所有 |
| Cursor更新 | `update-cursor.sh → cursor-update-entrypoint.sh` | normalized project/volume名で使い捨てcontainer。a451の第2列車以後、固定入口は何もしない（imageにCursorは無く、置き場の書き手は「最新版を入れる」だけ）。段はinstallerの形のまま残す |
| cleanup | installerのtrap | 一時staging/probeを除く。停止を試みる段階以後は保存世代を消さない。自動的に別imageを起こすrollbackはない |

同梱moduleのモデル生成・状態所有・能力分離は[同梱プログラム](module-installer.md)が正本。normalのsocket親は同project named volumeのRO、専用serviceだけ同private volumeをRWで使う。通常の保守前に当該serviceを停止・除去し、保守後は通常本体のhealth成立から専用serviceのhealthを待つ。古いimageに同梱entryが無い場合は固定codeを表示し、本体導入を維持する。既Host overlayを明示採用しているmodelはそのsocketを保持する。

本体更新専用serviceは[箱同梱の本体更新](container-update-bundled.md)へ接続する。通常起動後の最終normalと実CID/image/source/storageをconfigureで束縛する。失敗はCONTAINER_UPDATER_START_FAILEDで非0、実行中の独立workerは停止しない。画面更新でnormalが専用root volume内へ移った場合、後続公開installerは実volume/世代を照合してRO取得し、既hash/保存先検査へ渡す。

追加設定はCompose標準の`compose.override.yaml`または`COMPOSE_FILE`で指定する。env・mount・port・運用設定・追加serviceはComposeが解決し、利用者の入力fileをinstallerが上書きしない。image抽出は`bellteam`だけを対象にし、追加serviceのimageを保守/Cursorへ渡さない。解決済normalには通常service群を保持し、追加設定をroot専用module serviceへ転送しない。data/homeの同親配置、private state・Cursor・AI stateの所有とwriter検査は既契約を維持する。管理済みprofileは明示RO mountの信頼資材であり、要求body/envだけでdeveloper許可を生成しない。保存normalは秘密を含み得るためprivateに保持する。

通常の本体更新は実行中AI/PTY/親メモリを停止して新実行世代を作る。会話・設定・予定・台帳session・署名adoptionとdata/home/Cursor/Throughlineを同保存先で引き継ぎ、旧AI原volumeと旧normalは削除・上書き・cleanup回収しない。通常resetの新AI volumeを同nativeの復元成功とは扱わない。同梱updaterの本体交換は旧本体と同一のAI volumeを照合して保持し、初期化しない。停止前の照合不一致は従来resetへ進み結果行を出す（[箱同梱の本体更新 slice 3](container-update-bundled.md#same-backing-aiterm-state-on-a-bundled-body-swap-z-c-slice-3-2026-11-08)）。元accepted/unknownや未保存ACKの結果を新親から補完せず、旧本文/applyを再送しない。必要な保存復元を明示要求する既H1とは分ける。

起動の`compose up --wait`は最大300秒で打ち切る。bodyのhealthcheck起動猶予（start_period）も同じ300秒なので、起動中のbodyはこの期限より前にunhealthyにならない（[B-2](container-update-bundled.md#body-readiness-deadline-and-installer-restore-on-recovery-b-2-2026-11-08)）。有限上限であり、起動時間の保証ではない。unhealthy・container終了・期限超過の非0はそのまま返し、保存世代を保持する。通常更新とrecoverに共通で、後発healthyによって元installerの失敗を成功へ書き換えない。

## Body swap: unrelated containers and recovery self-exit

Protects against a Body removed with no way back (production outage 2026-12-28 23:48 to 2026-12-29 05:17 JST: an unrelated container held a RW bind of a deleted `/tmp` directory; the writer check ran after `docker rm`, and `--recover` ran the same check before `compose up`).

`data_moves = (direction=to-legacy AND state-untouched absent) OR runtime/data is not a directory` (an interrupted migration leaves data sealed as a file).

| During a Body swap, when | What happens |
|---|---|
| the preflight fails | the old Body keeps running, nothing changed |
| the preflight passes | the old Body is stopped and removed, `state-untouched` present |
| the writer check or a later step fails after the removal | recovery |
| recovery moves no data, any unrelated container | the previous Body runs (no check, no maintenance) |
| recovery moves data and the writer check fails | the Body stays absent and the blocker is named; the operator stops it and reruns `--recover` (self-exit) |
| recovery moves data and the writer check passes | maintenance, then the previous Body runs |
| the host reboots mid-swap | rerun `--recover <saved>`: the same rows. `state-untouched` persists in the saved generation, and a generation without it counts as mutated. Nothing reruns it automatically; the host watchdog task of this bug owns detecting a missing Body |

| point | contract |
|---|---|
| Missing path (`canonicalStateWriterSources`) | An `observed` source that is missing, directly or through a symlink target, resolves lexically, so the overlap judgment still applies to where it was. `planned` roots keep refusing a dangling link (wrong target, e.g. an unmounted disk). `EACCES`, `ENOTDIR`, loops fail. |
| Vanished container or volume | Dropped only when a fresh listing no longer contains it; a volume named by the plan stays required. |
| Preflight | Forward run only, after `resume_prepare`, before the saved generation is kept. Exempts exactly the current Body and module-installer IDs (override services are judged). Skipped when the selected image's checker lacks `BELLTEAM_PREFLIGHT_EXEMPT` (older target). Prints `writer-preflight=failed`. |
| Bundled update result | `HOST_UPDATE_WRITER_PREFLIGHT_FAILED`, rollback `not_needed`; the job reason message carries the container detail (the private log sits in a root-only volume). |
| Failure output | `writer-check-detail=` with container short ID, name, mount source or volume; no env, config, or raw Docker error from the reader. |

Unsupported volume drivers/options still fail the check: the preflight stops the update before anything is touched, and a recovery that moves no data does not run the check.

Rollout: the checker is extracted from the selected (target) image, so the missing-path, vanished-object and output changes apply to the first update carrying them. `install.sh` is the root code of the installed release, so preflight and the recovery gate apply from the update after that.

## Prepare: no folder-identity receipt

`prepareServerStateRuntime` prepares whatever folder is mounted at `state-data` and keeps no record of which folder that was. It keeps no `.prepared.json` receipt, deletes one left by an older release, and always returns `prepared`.

| When `prepare` (install, update, `migrateServerState`) | What happens |
| --- | --- |
| runs on a folder not yet prepared, already prepared, restored from a copy, or under a new device number | prepared |
| finds a symlink or a non-directory (`state-data`, `memory-code`, `home`), or a chown/chmod fails | unchanged; the installer halts (rerun after fixing the path) |
| is cut by a process or host death | partly prepared; the next `prepare` completes it (every step is repeatable) |
| is the one of an older release, after this code prepared | no receipt, so it writes its own and passes |

`prepare` does not run at a host restart or a body start.

Kept: the directory-type checks, owner/mode setup, and the transaction record checks in `migrateServerState`.

Removed, and why:

- The receipt named no protection. The only case it caught is a copied folder or a changed device number, and neither can be told apart from a valid restore. A wrong volume is rejected earlier by `install.sh` (volume name, driver, labels, bind path).
- Linux assigns device numbers when a device is set up, so LVM/device-mapper, btrfs and similar storage can report another number after a reboot or a disk change without any restore.
- That refusal came after the old body was stopped and removed: a manual `install.sh` stays down until `--recover`; an in-app update rolls back and every later update fails the same way.
- Nothing consumed `already-prepared`. Callers are the maintenance CLI `prepare` (`install.sh`) and `migrateServerState`.

An in-app update runs the `install.sh` maintenance step with the target release image, so updating to the first release with this change also clears a server whose number already changed. A backup made by an earlier release restores that release and still runs the old check: `docs/server-backup.en.md` keeps its `.prepared.json` removal step for such backups.

## 状態移行の三つの責任

`runtime_state_migration`のflowはto-serverの順序。to-legacyは個別file移行後に保護rootを戻す。根の再配置、fileの配置、所有権の変更を同じcopy関数へまとめない。

| 責務 | 実関数 | データと不変条件 |
| --- | --- | --- |
| 準備と再開 | `prepareServerStateRuntime/migrateServerState/readTransaction` | 移行記録の方向/id/時刻を検証。data=fileなら同記録とhidden directoryが必要。settled状態は不用な所有権再設定を省く |
| 使用中に見せない | `checkExchange/exchange` | 同filesystemでdirectoryとfileを交換する機能を先に確認。交換後inode対応を確認。途中失敗は記録を手で消して解除しない |
| 保護root移動 | `relocateServerRoots/copyTree/equalTrees` | state/rooms/owner/logs/settings/APNsだけ。別filesystemはcopy→bytes一致→公開→元retired。既存非空の内容不一致は上書きせず拒否。既知の古いsocketはcopyしない |
| file移行 | `transferServerState/moveFile/moveTree` | bot.json/schedule.json/assets、subscription/onboarding/AI停止/bridge/BugHub参照。全profile/schedule検証後に元を除く。AI停止は専用schema検証 |
| 移行済み更新 | `transferServerState`の`already-transferred` | to-serverで初期化済み、旧配置に移行対象fileがなければ`.deleting`を保持して通常起動へ進む。削除の完了はBotRegistryが所有。実移行とto-legacyは未完削除を拒否する |
| durableな公開 | `regular/equalFiles/syncAncestors/removeUnchangedSource/marker` | O_NOFOLLOW、inode/link/size/mtime、完成copyのsync→rename→元の不変確認→unlink。初期化markerは最後。異常終了後は同transactionの未公開tempだけを整理 |
| 所有権 | `prepareServerStateOwnership` | 保護rootだけを事前列挙しlink/特殊fileを拒否→開いたFDで本人性再検証→chown/chmod。seat project/HOME/記憶DBを一括chownしない |
| 終了 | `migrateServerState`末尾 | 所有権/残temp確認後にdataを戻しtransactionを除く。retiredは移行時点の原本で、その後の新しい会話のbackupではない |

## 稼働中の控えと、新しい場所への復元

`save-deploy-restore-point.py`の控えは**imageとCursor volume**。本体全state/HOMEの完全backupと呼ばない。`mount_guard`は所定NASがなければlocalへfallbackしない。`archive`はpartialへ帯域制限付き保存→再読hash→rename、producer異常ならpartial削除。`image_blob/checked_image_blob`は既保存のimage本人性を確認して再利用。`validated_points/prune_points`は控えの構成と参照を検証してから古い二世代外を除く。失敗世代はfailed.jsonを残す。

Cursorのreaderは本体の環境を継承する`docker exec`をUID/GID1001で開始し、既存の固定`bellteam-seat-exec`が環境を消してからUID/GID1000へ移す。本体環境を持った席UIDのPythonや`env -i`を先に起動しない。producerにはstdinのarchive scriptと固定引数だけを渡し、同じCIDのCursor volumeを従来の席権限で読む。固定入口/sudo規則のない旧imageでは保存を失敗させ、直接席execへ戻らない。これは本体UID1001から席UID1000への既存境界であり、席の既存sudo権限全体を閉じる変更ではない。通常deploy-image.shはこの保存scriptを呼ばず、本番入口やHost内部nightlyの修理とは別経路である。

`archive-live-volume.py.create`は一般fileの変化を拒否し、SQLiteのrawは観測bytesとしてだけ保存、復元用DBはread-only接続のbackup APIから作る。DBごとに120秒とquick_checkを持つ。Throughlineのrootは`storage locate`で知り、volume内にあればrawから除いて`storage export`の写しを`throughline/`へ入れる（[契約](execution.md#throughline-storage-through-its-contract-throughline_home-molly-2026-11-14)）。Throughlineの内部file名や書込み方式は前提にしない。全volumeが同一瞬間のsnapshotという意味ではない。

`restore`は既存destinationを拒否。manifest/重複member/相対path/type/SQLite family/hardlink/symlink祖先を検証し、仮directoryへ展開。生のSQLite/WAL群は復元に使わず、再検証したsnapshotを置く。symlinkは配置検証後に作り、最後に完成directoryをrenameする。復元したdirectoryを本番mountへ切替える操作はこの関数にない。

所有者と権限の調整（`prepareServerStateOwnership`）は、private stateを0700/0600にする。席が読むものは例外で、`state/diagram-gate`と`state/diagram-gate/sessions`は0711、`config.json`と`sessions/*.json`は0644のまま保つ（[図の門](../lattice/README.md)）。

実装：[installer](../../../../distribution/server/install.sh)、[state transfer](../../../../src/server-state-transfer.mjs)、[writers](../../../../src/server-state-writers.mjs)、[ownership](../../../../src/server-state-ownership.mjs)、[volume archive](../../../../scripts/archive-live-volume.py)、[restore point](../../../../scripts/save-deploy-restore-point.py)。移行/復旧/CI/Host操作の再実行はしていない。実導入の受入範囲は各版の既存記録を参照する。

## image cleanup helperの出力接点

`cleanup-deploy-images.py`の選択/削除はruntime、通常deployからの呼出し・世代別stdout/stderr/exitの原本結合はMolly。既stdoutをNDJSONとして扱い、既完了行/個々のDocker結果は保持する。追加の`bellteam.deploy-image-cleanup.plan.v1`を削除前にflushし、rollback/保護全image集合/稼働・停止container参照/対象IDを固定する。planは選択の証拠で削除成功ではなく、途中例外でも完了行を補完しない。callerは非0/欠測をunknown/failedのまま保存する。

通常deployは`--rollback-image sha256:<64hex>`でcallerが世代別previous-runtime/previous-normalの一致から固定した実前版image IDを渡す。helperはそのIDの存在/実inspect本人性を先に確認し、欠測でもNAS最新へfallbackしない。通常modeはNASへアクセスしない。UID0の通常callerはroot_squash/0700のNAS writer1000契約では祖先を辿れず、旧NAS検査を無条件に使うとplan前に失敗するため、実前版を直接渡すmodeから依存を分離した。引数無しの旧NAS restore-point modeは従来どおりexact NAS mount/既NAS lock/検証済み復元点を必須とし、localへfallbackしない。

全cleanup modeとsave helperは、最初に`image_lock`でscriptのある固定checkout root directory inodeへ非待機の排他flockを取り、終了まで保持する。新lock fileを作らず、同repo直下の異なるdeploy世代も同じ排他へ届く。旧NAS modeとsaveはその後に従来NAS lockも取るため取得順は共通。競合は削除/backupより前に失敗し、例外でもFDを閉じる。Mollyの通常callerは`/home/kite/BellTeam`固定で、このrootをrename/交換しない。別checkoutから同じDocker daemonを操作する並行運用はこの接続の対象外。実前版の証拠選択と新呼出しをhelperが他人の環境から探索しない。

`remove_image` (one target image). Every error releases `image_lock` and leaves the already healthy body in place; `rm` never uses `--force`.

Each round inspects the image again.

| When | What happens |
| --- | --- |
| the image is gone before any `rm` | error: disappeared before cleanup |
| the image is gone after an `rm` | removed |
| after an `rm` it is present without tags (containerd store keeps a parent image untagged) | removed; no further reference check |
| otherwise, a container references the image | error: new container reference |
| otherwise, the tags are not a subset of the planned ones, or the family changed (includes no tags before any `rm`) | error: tags changed |
| otherwise, no tag is left that was not already tried | error: no progress |
| otherwise, `rm --no-prune <ref>` exits 0 | prints the command row and repeats |
| otherwise, `rm`, inspect or the reference query fails | error |

A later run does not list an untagged image (`image ls <repo>`), so the kept parent is ignored.

保存済06:37実績はunknownのまま。新Host照会/cleanup再走/配備をこのsource修理から発行しない。
