# 商用配布

責任者：モリー（2026-11-08 Owner裁定：本体・部品の入れ替え・image定義を含む）。センチは製品試験だけを持つ。

配布構成・候補build・image/source受入・公開版発行とpromotion。設置/移行の実装はモリー、本番実行はトロニー。

接続とデータの流れの正本は[module.c4](module.c4)。全体の[機能図](../diagrams/README.md)と[担当・変更手順](../../module-ownership.md)から、呼出元と依存先を辿る。

## 詳しい説明

- [distribution-details.md](../../distribution-details.md)
- [H1 offline保存更新の配布入力](h1-offline.md)
- [Web受付の固定artifactと公式認証](web-gateway-artifact.md)
- [通知の固定artifactと公式認証](notifications-artifact.md)
- [executionの固定factory配布](execution-artifact.md)
- [M native親imageの公開候補と停止条件](m-native-parent.md)
- [usage・diagnosticsの固定配布](business-artifacts.md)
- [memoryの固定archiveとコード専用読取view](memory-artifact.md)
- [membersの固定artifactと公式認証](members-artifact.md)
- [conversationの固定artifactと公式認証](conversation-artifact.md)
- [正式Update catalogの信頼境界](update-catalog.md)
- [Runtime closure publication](runtime-artifact.md)

上の文書は説明と表を持つ。図は[module.c4](module.c4)だけに置く。

## 最初の成果

公開入出力、所有データ、実装・全caller・関連試験、他担当との接点を図で確定する。自分の内部変更が他担当の内部コードや保存データの直接変更を要求しない形へ分離する。共有入口は登録/呼出だけにして、業務処理を自分のmoduleへ移す。変更した図とコード・限定検証結果を一つの差分にする。

正式Aiterm0.63.6/source258b8aefをDockerfileで明示固定し、diagnostics v2と原要求tracked apply/reconcileのconsumerを同じ通常source/immutable imageへ結合する。既0.63.5 pinは別の履歴で修理入りとは呼ばない。受入は承認済package/version/必要runtime/同native entryの能力と既Web A-B差分接点に限定し、143runtime/旧成功群を全面再走しない。既image構成/同梱CLI契約内の版固定で図接続は不変。CLI argvから通常core scope生成を推測せず、実接続/UID/base/stdioとRootの別世代・認証条件を維持する。

image CIの空の永続領域からのinstaller検査は、GET `/api/settings`のIDをrouting/callBridge/cloudflare/diagnostics/notifications/thinkingDisplayの6件（webPushはa487nで外れ、thinkingDisplayはa479で加わった。onePasswordは設定から外れた）・定義順で照合する。旧5件assertの修理で、全OFF・readonly・image identity等の既検査と製品の入出力・状態・接続・失敗処理は変えない。既image/installer検査契約内のため機能図の接続変更は不要。

設定保存修理の実物確認は `verify-configuration-state-image.yml` で既immutable imageを両nativeへ取得し、既C入口→readonly人工supervisor→runtimeの実UID1001/FD3-4/mount anchor→executionの人工要求publish/read/not-issued保存を有限確認する。製品コードはimageの実bytesを使い、fixture sourceとimage sourceを分けて記録する。既Web fixtureの割当・cleanupを再利用し、0700/0600・readonly・実OS終了・残資材ゼロを確認する。SDK/設定RPC・実席・過去要求回復・再buildを含まず、通常image受入はこの別工程を待たせない。公開入出力や既接続の変更は無い。

**2026-11-08 Owner ruling:** every product and external app built into the body image is installed at its latest version on each body image build (`--pull --no-cache`, no pins); there is no runtime hot update. Base images node:current-trixie, docker:cli and golang:trixie (build stage only); Debian apt (ca-certificates curl git procps tmux sudo python3 python3-pip python3-venv python3-dev build-essential pkg-config, gh from cli.github.com); npm @latest (corepack, @openai/codex, @anthropic-ai/claude-code, throughline, aiterm-mcp); vendor installers, which take latest (grok, agy, rtk, cursor-agent); 1Password CLI `op` at `/usr/local/bin/op` root:root 0755, latest from 1Password's update feed, installed only after its signature matches 1Password's signing key (usage module provider, UID1001, 2026-11-09); mcp-lazy from its main branch HEAD. BellTeam's own library dependencies (package.json/package-lock: MCP SDK, croner, jose, web-push) are part of BellTeam source and are tested with it; they are not separately installed products. The image CI keeps the observer-check contract test and checks only that the Throughline version is semver. History: 正式Throughline 0.16.56/sourcee7f8a701をDockerfileで固定し、observer-check consumerと同じ通常imageへ供給する。既両arch image CIのimmutable image IDをUID1000/network none/read-onlyで起動し、実CLI版と公開 `observer-check --json` の空人工project初回changed→同token unchanged・DB生成無しを保存する。0.16.56は既診断契約を保持し、通常hookの診断ログ回転・状態/完了記録と生成物の保存寿命を修理する。正式registryの392file一致、通常install/status/migrate(schema12)/doctorと失敗exit1保持は製品担当の原本を継承する。元container例外の原因・影響はunknown、repair_success=falseを維持する。これは配布CLI入口と同imageの確認であり、実会話の認証・引継ぎや本番反映の証明ではない。既同梱CLI/候補実物照合契約内のため図接続・状態所有は不変。
本体imageは公開の時に`publish-server-image.yml`を明示的に起動（`workflow_dispatch`）した時だけ作る。mainへのpushでは作らない（2026-12-29 Owner指示）。例外は開発者用の置き場だけで、`developer-channel.yml` が main への取り込みごとに作る（2027-01-01 Owner裁定 K-BYY29B、[production-first](production-first.md)）。
usage/diagnosticsの固定入口は[runtime module-start](../runtime/module-start.md)契約で収録する。public packageはmodule-start.cとusage-start.c/diagnostics-start.cを全て含め、Dockerfileで同includeから二つの固定binaryをcompileする。root:root/0755・非setuid、追加sudo規則無し。通常image CIの既原本採取で両binaryのowner/mode/SHA-sizeを記録する。runtimeのIPC3 advanced/privateSH4/moduleEX5・UID1001は本人入口契約であり、配置成功だけでcontroller交換/実native成功にはしない。共通include又は固定wrapper更新も通常image buildに入り、専用buildを増やさない。

- [R-resume normal native build input](restart-resume.md): actual0.63.7 pin→ordinary0.63.8 candidate after permitted native publication; temporary bounded author Molly, permanent Centi.

## Module contents are defined by the module's signed manifest (2026-11-08)

Defect: the body installer (`scripts/web_gateway_artifact.py validate_manifest`, inside the body image) checked execution/memory/usage/diagnostics/conversation against closed per-module file sets, so adding or folding a file in a module (#539 `src/aiterm-operation-lease.mjs`) required a body swap. Under guards.named-protection the closed set protected nothing the signature and probe do not already protect, so it is removed, not kept with an exit.

| Check at install (body) | Protection | Kept |
| --- | --- | --- |
| Signed catalog -> archive SHA -> `manifest.json` -> every file's bytes/SHA (`check_archive`) | wrong target, tampering | yes (unchanged) |
| Safe paths, size limits, `node_modules` only as data | escape / secret exposure | yes (unchanged) |
| schema/component/sourceCommit/arch/entry/runtime incl. `stateCompatibility` | data loss, overwriting existing state | yes (unchanged) |
| Entry file + `package.json`/`package-lock.json` (memory: entry only) present | public entry contract | yes |
| Closed per-module file set (EXECUTION_FILES 51 / legacy 47/48/50 layouts, MEMORY/usage exact, diagnostics/conversation allow-lists, members/web-gateway extra required files) | none beyond the rows above; a missing import fails the candidate probe before the swap and the old version keeps serving | removed |

`EXECUTION_FILES`, `BUSINESS_FILES`, `MEMORY_FILES`, `CONVERSATION_FILES` remain only as the packager's selection from the module's own source commit (`module_artifact_package.py`, `package-memory.py`) and its source-side import-closure tests. Changing them is a module-source change and never needs a body swap once the body carrying this validator is installed. This validator ships with the next approved body swap (the Aiterm hot-path swap); until then the installed body still enforces the old closed sets, so a module must stay inside them.

### Rabbit pre-acceptance body candidate

The ordinary main image jobs use the latest published Aiterm. The same build,
install smoke test and OCI index jobs accept a manual `rabbit_cursor_aiterm`
request on main for the Rabbit pre-acceptance body. That request supplies
`AITERM_MCP_VERSION=0.70.126` and checks it inside each built image before
publishing. Per-architecture tags and the OCI index for this request use the
`-rabbit-cursor-070126` suffix, so the automatically built tags are independent.
The usual candidate tag and signed prerelease catalog can carry the immutable
index digest to the already authorized product lab.

### Installer completion LAN URL & graceful QR output (`distribution/server/install.sh`)

After the normal completion line (`iPhone・iPad・別のMacなどからは、このマシンのLANアドレスの<port>番へ接続できます。`), `install.sh` performs best-effort IPv4 detection (or reads `BELLTEAM_INSTALL_LAN_IP` when set), validates strict 4-octet numeric IPv4 while excluding `127.*`, `0.*`, and link-local `169.254.*`, and prints `このマシンのLAN接続先候補: http://<LAN-IP>:<port>`. When stdout is a TTY (or `BELLTEAM_INSTALL_QR=1`), `BELLTEAM_INSTALL_QR` is not `0`, and `qrencode` is installed, it additionally prints an ANSI UTF-8 QR code for that URL. Missing tools, non-TTY output, or invalid/unresolvable IPs never fail or block installation.

## Built-in browser sidecar in the standard installation

The commercial `compose.yaml` starts `bellteam-browser` by default (Owner 2026-12-27). Composition, existing-install paths and the image pin: [runtime/container-update-bundled.md](../runtime/container-update-bundled.md) "Built-in browser is part of the standard installation". Publishing a new sidecar image updates `scripts/browser-sidecar-service.json` and the `compose.yaml` default in one PR.

## 開発者向け profile

src/distribution-profile.mjs は開発者の環境用の profile で、このモジュールが持つ。一般配布物は distribution/server/distribution-profile.mjs を使う（business-artifacts.md）。

## Seat-container SSH client timeouts (Owner via Tronie, 2026-12-14)

The Body image installs `config/ssh/90-bellteam-timeout.conf` as `/etc/ssh/ssh_config.d/90-bellteam-timeout.conf` (the base `ssh_config` already `Include`s that directory). It sets `ConnectTimeout 10`, `ServerAliveInterval 15` and `ServerAliveCountMax 2` for every `ssh` run in a seat container, so a sleeping or unreachable remote host (`macbook`, `fox`) ends the session in about 30-40 s instead of hanging the seat. `StdinNull` is never set, so piped ssh commands keep working. A user's own `~/.ssh/config` or `-o` flag still overrides these defaults. Consumer: seat shells and scripts that call `ssh`. State owner: none (a static image file). The file is part of the Body build context (`scripts/package-server.mjs` git-archive list, `publish-server-image.yml` trigger paths; a file the Dockerfile installs but the archive omits fails the image build). Check: `test/dockerfile-ssh-timeouts.test.mjs`, `test/server-distribution.test.mjs`.

## Main branch check

GitHub pull request targeting main or push to main → read-only checkout (`fetch-depth: 0`) → Node 26 runs `test/feature-map.test.mjs` → GitHub check `Feature map and ownership`. The same trigger starts a second job, GitHub check `Unit tests and resx parity` (30-minute job limit; `TEST_COMPOSE` points at the runner's Compose plugin binary; no container). It runs on the self-hosted Fox runner `fox-linux`, or on a GitHub `ubuntu-24.04` runner when the wait for Fox is long: the job `choose-runner` before it runs `scripts/ci-runner-choice.mjs`, which reads the queued and running unit-test jobs of this workflow with the job token (`actions: read`) and picks the GitHub runner when at least one is queued and `(queued + 1) × 375 s / max(running, 1)` is over 170 s (a hosted job took 544 s, a Fox job with all slots busy 375 s). If the choice fails its output is empty and the job runs on Fox; the job runs also then, because a skipped required check counts as passed. On the GitHub runner only, two steps add ripgrep and put a `renameat2` stand-in for `mv --exchange` into `/usr/bin/mv` (its coreutils is 9.4). On a `pull_request`: a diff of only docs/assets files (`.md .txt .png .jpg .jpeg .gif .svg .webp`, `LICENSE`; no blanket `docs/` exclusion) skips install and tests and ends green; any other diff runs `npm ci` and `npm test` with `TESTGATE_BIN` set to `kitepon/testgate` v0.3.42 (a nested non-workspace `distribution/<module>/package*.json` no longer forces the full-suite fallback) cloned to `$RUNNER_TEMP/testgate` at its pinned commit and `TESTGATE_BASE=origin/<base>`, so only the tests testgate relates to the change run (`TESTGATE_FULL_LIMIT_SEC=1500` for a change it cannot narrow), then `test/resx-locale-parity.test.mjs` (the Node port of `LocaleParityTests`: every `Strings.<locale>.resx` against the ja `Strings.resx` for keys, `{n}` placeholders and URLs) always runs. On `push` to main: `TESTGATE_FULL=1 npm test`, the whole suite (every `test/**/*.test.mjs`) plus the resx parity step. Only one `main` unit-test job runs and one waits: a newer push replaces the waiting one (GitHub shows it cancelled), so superseded commits do not hold runner slots. Locally `npm test` runs `scripts/test.mjs`: when testgate is installed it goes through it (the subset against `origin/main`, or the whole suite with `TESTGATE_FULL=1`, which testgate cuts after `TESTGATE_FULL_LIMIT_SEC`, default 180), otherwise the whole suite runs directly. `package.json` declares `testgate.ciFirst` for the whole-suite glob, which testgate reads to refuse such a run without `TESTGATE_FULL=1` in favor of CI on a host marked as CI-first. The suite runs in its own process group (not on Windows) that is ended when the run ends or is cancelled, so a process a test orphaned does not stay on the runner. The run always ends: the runner passes `--test-force-exit`, so a failed test that leaves a server or a child open still prints its name, and after `TEST_HANG_LIMIT_SEC` (default 900, or `TESTGATE_FULL_LIMIT_SEC` + 60 if longer) it prints every process still running (`TEST_HANG:` lines, with the test file in the arguments, resident memory and host load) and ends the run as failed (protection: the one Linux runner held by a run that never ends). On Linux the run also prints `TEST_HOST:` lines (load, available memory, swap, `oom_kill` count, memory/io full-stall seconds) at start and end, and with the largest processes when the runner's timer stops for over 20 s or available memory is under 1 GB. GitHub owns queued, running and terminal status. The jobs check diagrams against code, tracked-file ownership, manifest paths and unit/locale regressions. A failed test fails its check. The fixture leak scan runs through `test/feature-map.test.mjs` on `pull_request` and `push` (owned by integration, integration/README.md "Fixture leak scan"). A third job, GitHub check `prune-absorbed-branches` (own job; `if: github.event_name == 'push' && github.ref == 'refs/heads/main'`, job-level `permissions: contents: write, pull-requests: read`, so the two jobs above keep the read-only token; Owner-approved 2026-12-13), runs `scripts/prune-absorbed-branches.sh` on a full checkout: it skips `main`, protected branches and every open pull request head, and deletes a remote branch only when `git merge-tree --write-tree origin/main origin/<branch>` exits 0 and prints the tree of `origin/main^{tree}` (merging it changes nothing, so everything it carries is already on main; a name with any character outside `A-Za-z0-9._/-` is always kept, because it goes into the DELETE URL unencoded; a conflict, unrelated history or any other non-zero exit keeps the branch). Protection against loss: a branch with any unmerged change, a protected branch and a branch with an open pull request are never touched. It runs after each push to main, so the job leaves no branch state of its own. `test/prune-absorbed-branches.test.mjs` checks the selection on a temporary repository with `DRY_RUN=1`. Tronie owns branch protection. No deployment or product state changes.

## distribution-profile（読み取り窓口）

公開窓口 `distribution-profile`：配布 profile（`src/distribution-profile.mjs`、配布物では `distribution/server/distribution-profile.mjs` に置き換わる）の定数 `developerAccessAllowed` の **読み取りのみ**。呼び出し元は members の harness 一覧（`gemini-web` を一覧へ含めるかのゲート）。profile の中身と置き換えは distribution が持つ。

## Commercial container bundling of `diagrams` (design, `diagrams-commercial-20270102/d3-molly-design`)

Owner ruling (2027-01-02 11:49 JST): ship `diagrams` as a lean commercial standard feature in the Body image (no 6-OS app UI redesign).

### Build context & `Dockerfile` plan (no code yet; implemented in `i3-molly-integrate`)

- **Build context (`scripts/package-server.mjs`)**: currently archives only `'diagrams/SKILL.md'` (line 21); `src/diagrams/` is already included via `'src'`. Extend the archive list to include `diagrams/` (`package.json`, `package-lock.json`, `bin/`, `lib/`, `SKILL.md`, `install.sh`; excluding `test/` and `traces/` if unnecessary in the image) and `docs/architecture/modules/diagrams/writing.md`.
- **Installation (`Dockerfile`, `server` stage, beside `lattice-mcp`)**:
  - Install `diagrams/node_modules` with `npm ci --omit=dev --cache /root/.npm --prefix /app/diagrams` while reusing already-installed packages (below).
  - Expose `/usr/local/bin/diagrams` as a `root:root` symlink to `/app/diagrams/bin/diagrams.mjs` (`0755`, executable under `bellteam-seat-exec` as UID 1000 and readable by UID 1001, matching `/usr/local/bin/lattice-mcp`).
  - Matches `lattice` (`d2-flora-design`): `/usr/local/bin/diagrams` is the primary executable with fallback `<root>/shared/tools/diagrams/bin/diagrams.mjs`.

### Measured image-size impact (measured 2027-01-02 from current image & `/srv/bellteam/shared/tools/diagrams`)

| Package / tree | Size | Reuse in `/app` | Status |
| --- | ---: | --- | --- |
| Full `/srv/bellteam/shared/tools/diagrams` | 357 MiB | — | Baseline without reuse |
| `@quolu/lattice` | 82 MiB | `/app/src/lattice/node_modules/@quolu/lattice` (`0.142.6` in image vs `0.142.2` in `diagrams/package.json`) | Symlink or resolver fallback in `diagrams/lib/compare.mjs:9` (coordinate version range with Red `d1-red-design`) — saves **82 MiB** (23%) |
| `xstate` | 2.7 MiB | `/app/node_modules/xstate` (`5.33.5`, exact match) | Node parent-module resolution or symlink — saves **2.7 MiB** |
| Remaining `likec4@1.62.0` dependency tree (`@likec4` 59M, `tree-sitter-wasms` 50M, `@mantine` 32M, `@rolldown` 26M, `likec4` 15M, `playwright-core` 14M, `lightningcss-linux-x64-gnu` 9.6M, `framer-motion` 9.5M, `zod` 8.2M, `react-dom` 7.9M, `motion-dom` 6.7M, `web-tree-sitter` 5.7M, `playwright` 5.1M, plus smaller transitive packages) | ~272 MiB | Not in `/app` | Required transitively by `likec4@1.62.0` (not by BellTeam UI code) |
| **Net estimated image delta with reuse** | **~272 MiB** | — | vs. ~357 MiB naive `npm ci --prefix /app/diagrams` |

### Hardcoded reference check (`kitepon/BellTeam` & internal paths)

- `diagrams/bin/`, `diagrams/lib/`, and `src/diagrams/`: **zero** `kitepon/BellTeam` literals (verified via `git grep`).
- `diagrams/install.sh:20,36`: contains `kitepon/BellTeam@$commit` in generated `README.md` text — coordinate with Red (`d1-red-design`) to remove or parameterize before commercial bundling.
- `diagrams/SKILL.md:10,17` and `docs/architecture/modules/diagrams/writing.md:5,98`: reference `/srv/bellteam/shared/tools/diagrams/bin/diagrams.mjs` and `/srv/bellteam/shared/tools/assign-owner/who-owns.mjs` — coordinate with Red (`d1-red-design`) so commercial seats call `diagrams` from `PATH` (`/usr/local/bin/diagrams`), keeping `/srv/bellteam/shared/tools/diagrams` documented as an optional override.

### Override compatibility

- `/srv/bellteam/shared/tools/diagrams` (when placed by `diagrams/install.sh` on an internal install) overrides the image-bundled `/usr/local/bin/diagrams`. `who-owns.mjs` checks `../diagrams/bin/diagrams.mjs` and `<repo>/diagrams/bin/diagrams.mjs` first, then falls back to `/usr/local/bin/diagrams` (coordinate with Red `d1-red-design`).
- `diagrams-skill/` override semantics are unchanged (see [runtime/README.md](../runtime/README.md#install-config-and-bundled-skills)).
