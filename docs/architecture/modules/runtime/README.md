# 実行環境・更新復旧

責任者：モリー（2026-11-08にエピネルから移管）。

bootstrap、席側短命処理、CLI登録、状態移行、backup/restore、設置と更新実行。OSはエマ、配布コードはモリー、製品試験はセンチ、通常main採用gateはエピネル、本番実行はトロニー。

接続の正本は[module.c4](module.c4)。全体の[機能図](../diagrams/README.md)と[担当・変更手順](../../module-ownership.md)から、呼出元と依存先を辿る。

## 現行図の正本

- [起動と席の実行機構](execution.md)
- [同梱KiteTabの起動役 `bellteam-kitetab`（P-LAUNCH、I3）](kitetab-launcher.md)
- [記憶の固定版席runnerと実子終端](memory-process.md)
- [共通の有限IPCとstream](module-ipc.md)
- [usage・diagnosticsの固定Cとlock本人性](module-start.md)
- [work-graph（相関図）の独立更新子moduleの親側](work-graph-child.md)
- [lattice（Lattice工程表）の独立更新子moduleの親側](lattice-child.md)
- [approval-box-extension（決裁箱拡張）の独立更新子moduleの親側（R5、2026-11-15）](approval-box-extension-child.md)
- [auth-mediation（認証仲介）の独立更新子moduleの親側（O2: 席の処理へ秘密の環境を渡す口、2026-11-26）](auth-mediation-child.md)
- [固有channelを載せる共通child世代controller](module-process.md)
- [業務moduleのinstalled readerと固定wrapper](module-release.md)
- [executionの固定host factory読込](execution-loader.md)
- [execution親の選択保存ACK](execution-adoption.md)
- [Body shutdown (SIGTERM) and auth socket startup order](body-shutdown.md)
- [CLI登録・共有設定の所有と完了](cli-registration.md)
- [MCP inventory and personal MCP registry (t3a, 2026-12-20)](mcp-inventory.md)
- [Code Mode gateway: manifest, registration, distribution, rollback (design, not built)](codemode.md)
- [installer・状態移行・backup/restore](recovery.md)
- [利用者が入れたAI CLIの置き場と、公式インストーラーの実行（a451）](user-cli-place.md)
- [Runtime hot updates: CLIs/Throughline; Aiterm via body image](runtime-updates.md)（Z-b2、slice Aを実装）
- [Aiterm generation facade and operation references](aiterm-generation-client.md) (adopted hot-update baseline, Elegg/Kiro/Molly)
- [Data retention and archive (design; phase 1 cache pruning implemented)](data-retention.md)
- [Run host unit: the long-lived sibling container for run_survive items (2026-12-07)](run-host-unit.md)
- [Vendor host unit: the sibling container that makes Yui's vendor calls](vendor-host-unit.md)
- [箱同梱のmodule導入プログラム](module-installer.md)（実装中、標準Docker方式）
- [アプリからcontainerを更新するHost受付とworker](container-update.md)
- [Process wait hosting in the Body parent: runner, bootId, AiControl, rollout order (2026-12-16)](process-wait-hosting.md)
- [箱同梱の本体更新serviceとDocker独立worker](container-update-bundled.md)（source実装、正式供給・公開実物は別工程）
- [Browser runtime as an Update Center component](browser-runtime-update.md)（design m3, 2026-12-19; not implemented）
- [本体が起動しないときの緊急の入れ替え](emergency-body.md)（a505: 起動中の本体を窓口にせず、同じinstallerで本体を入れる。公開手順はdistribution/server/README.md）
- [Aiterm H1のoffline保存・起動前採用の接続候補](resume.md)
- [Web受付固定資材の配置とdescriptor](web-gateway-release.md)
- [membersの固定C・lease相関・逆effect・席writer](members-process.md)（source実装、通常結合・実物は別工程）
- [通知の固定資材・起動・writer排他](notifications-release.md)（旧P1の両native受入済み。WebPush P2は別source・新受入待ち、本番未反映）

runtime-detailsとdistribution-detailsのruntime所有章はここへ移管し、旧箇所はリンクにした。配布物作成・build・promotionの図はdistributionに残す。サービス組立て、メンバー構造、記憶形式、native内部、各アプリの図は各所有者の正本へ辿る。

## 公開入出力と責任

| 窓口 | 入力・出力 | 所有・接続 |
| --- | --- | --- |
| lifecycle | 起動条件/組立て→start/closeと失敗 | bootstrap/supervisorの実行機構。全体サービス組立てはintegration |
| seat-process | 操作と最小入力→結果/error、画像stream | UID/環境/取消/stdioの機構。native制御はexecution/Aiterm |
| project-files | ProjectFiles公開method/args→結果/error | 席proxyだけ。メンバー構造/指示の内容はmembers |
| cli-registration | 現在台帳のid/project、native公開登録、通話有効状態→設定完了Promise/error | 同じSeatRuntimeで登録操作を直列化。管理外項目を保持 |
| update | 固定配布物と設置設定→設置/移行/backup/restoreの実行結果 | 配布版/imageはdistribution。本番操作はトロニー。アプリ更新のHost sourceはcontainer-updateへ分離 |

商用更新の受付・停止を跨ぐ実行・結果確認は[設計案](commercial-update-design.md)を参照。Host限定受付・独立worker・固定catalog接続は[container更新](container-update.md)のsourceへ実装。正式供給やHost導入が未成立の設置では実行能力を無効とし、旧設計案の未合意を実装済みの接点へ混ぜない。

所有するのは管理CLI節・trust・hook登録、席の一時画像、移行/復旧の実行状態。台帳・ProjectFiles内部・記憶形式・native state・配布版対応表は各所有者の窓口を使う。`run-seat-runtime`は操作dispatchだけを持ち、ProjectFilesと記憶の処理は各機能へ渡す。登録修理はruntime所有の既存ファイル内で完結し、members/usage内部の編集を要しない。

CLI登録図はwriter所有と完成JSON公開を含む。起動/席実行/移行/復旧図は実装の意味を変えず、正本の場所と責任を明示した。公開窓口/接続先は変わらず、全体図の生成結果は不変。Throughline DB/WALのmtimeを読む旧席窓口は除去し、N102の公開observer-check consumerと同時に採用する。機能全体のsource分離や本番反映を完了扱いにしない。

## Install config and bundled skills

| Function | Contract |
| --- | --- |
| `src/install-config.mjs` | `shared/tools/install-config/install.json` -> `gitIdentity`, `terminalKeys`, `googleLoginItem`. Absent = none (public default), silent. A file or field that is present but unusable = none, plus one stderr line per distinct reason `{"component":"install-config","event":"INSTALL_CONFIG_INVALID","reason"}`; startup continues and the next read tries again (F23). Seats write it and the body reads it, so only a regular file up to 64 KiB is opened (no symlink); control characters in the identity, an empty key list or names outside the `BELLTEAM_TERMINAL_KEY_HOLDER` shapes = none. The holder's operator Bot is looked up at each run. State owner: the install. |
| `ensureSharedGitConfig` (`src/bot-environment.mjs`) | ([shared git settings](shared-gitconfig.md)) configure-harnesses (seat user) creates `shared/tools/github/` and, only for a `user.name` / `user.email` missing from its `gitconfig`, writes the neutral `BellTeam Bot` / `bot@bellteam.invalid` **before** the existing content, so anything already in the file, including an `includeIf` that does not match where configure runs, wins (F30). An existing value is never changed; a failure is reported and configure continues (F20). |
| `src/bundled-skills.mjs` | configure-harnesses (seat user) places the skills the body's gates and common rules name under `shared/tools/`: `integrations/assign-owner/` (`SKILL.md`, `who-owns.mjs`) -> `assign-owner/`, and `diagrams/` (`SKILL.md`, `writing.md`) -> `diagrams-skill/` (design `diagrams-commercial-20270102/d3-molly-design`, aligned with Red `d1-red-design` moving `writing.md` beside `SKILL.md`; implemented in `i3-molly-integrate`; today on `main` only `SKILL.md` is placed). Placement order is unchanged: extra files (`writing.md`) -> marker `.bellteam-bundled` -> `SKILL.md` last, so a partial failure retries cleanly on the next configure. Each folder has its own marker and state below, so a failure on one does not stop the other. Each file replaces its target by rename; a symlinked folder is refused. If `SKILL.md` exists without `.bellteam-bundled`, `installBundledSkills` leaves the folder untouched (`own` state). `shared/tools/diagrams-skill/` stays text-only (~24 KiB: `SKILL.md` ~7.2 KB + `writing.md` ~16.1 KB), well under the 16 MiB `mirror_terminal_tool` limit for remote terminals; the `diagrams` command itself stays server-only (not mirrored). `who-owns.mjs` reads only the local clone (`origin/main`, else `HEAD`), never fetches. In a product with `module.c4` files it takes title, scope, port names (port titles) and connections from `diagrams model --ref <ref>` (`<repo>/diagrams/bin/diagrams.mjs` if present, else image-bundled `/usr/local/bin/diagrams`; `diagrams/install.sh` and `shared/tools/diagrams` are removed in `d1`/`i1`); without it, `--port`, `--uses`, `--check`, `--module` and `--text` say so and exit 2. |

### Bundled skills function

Flows: dynamic view `runtime_bundled_skills` in [module.c4](module.c4).

### Bundled skills state

One state per skill folder, at each configure:

The states are [bundled-skill.machine.json](../../../../src/bundled-skill.machine.json) (`diagrams show runtime-bundled-skill`). A folder whose `SKILL.md` lacks the `.bellteam-bundled` marker is treated as the install's own and left untouched (`diagrams/install.sh` was removed in `diagrams-commercial-20270102`).

| At configure, when the shared gitconfig | What happens |
| --- | --- |
| folder or file is absent | created with the neutral identity |
| lacks an identity key where configure runs | that key is added as a `[user]` section at the top, by temp file and rename; later entries override it |
| has an identity (the Owner's, or `gh`/`git config` wrote it) | unchanged |
| cannot be written | reported; the next configure retries |

## Seat-local user MCP discovery and execution

| Function | Runtime contract |
| --- | --- |
| U1 [`src/user-tools.mjs`](../../../../src/user-tools.mjs) | Resolves harness aliases, reads the selected seat user's MCP configuration and filters the shared managed IDs. Discovery returns only `{name, kind}` records in the `bellteam.user-tools.v1` envelope. |
| U2 [`src/run-user-tool.mjs`](../../../../src/run-user-tool.mjs) | Resolves one tool by harness and name as the seat user (UID 1000). Reads its full spec in that process and uses its stdio command or HTTP upstream there. |

[Integration's seat ingress diagram](../integration/remote-seat-ingress.md#function-diagram) shows the parent discovery hop and HTTP relay. [Execution's remote launch contract](../execution/remote-user-tools.md) defines how the returned names are forwarded.

## 全module共通runnerとの境界

共通交換runner/controller・排他・世代とclose-drain/実OS子終端はruntimeのmodule-runner窓口が持つ。既各controllerをこの公開機構へ揃え、業務writer/factory/DTOは各moduleへ残す。親のplan/同UUID step ledgerとcomponent adapterの組立はintegration、配布資材/source検証はdistribution。未提供factory/runnerを組立てただけで交換成功や耐久完了へ投影しない。

The 2026-11-07 durable job / real readiness / restart-limit contract is canonical in [update-jobs.md](update-jobs.md). It supersedes unknown-as-job-state and worker-bound-only acceptance text for new jobs. Legacy historical receipts remain unchanged.

## Bundled Ratchet in the public image (Owner ruling F4, 2026-12-26)

| Item | Content |
| --- | --- |
| Binary | `Dockerfile` runs `integrations/ratchet/install.sh --in-tree` (pinned v0.2.0, sha256 checked per arch); license `config/ratchet-LICENSE` |
| Seat hooks | E2 item `ratchet` in `config/harness-products.json` -> `config/ratchet-harness-entries.json` (same matchers as the module, `/app` paths) |
| Rules | `config/ratchet/user-guidance`: only `/srv/bellteam/state/ratchet-rules/custom-rules.md` (written by the server, read by seats). The entries set `BELLTEAM_RATCHET_PROFILE=public`, so no BellTeam in-house rule or wrapper gate runs (ratchet README) |
| In-house | the host overlay's `ratchet` item replaces the bundled one in place |
| Remote seats | custom rules only, judged by the server: `remote-seats.mjs` registers the terminal hook, which posts to the seat listener's `/ratchet` route (ratchet README "別の端末の席の追加ルール"); the image's evaluator and rules file are used, nothing is shipped to the terminal (F24) |
