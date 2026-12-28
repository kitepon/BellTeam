# 公開箱の本体更新serviceと独立worker

所有エピネル。公開受付/親ledger/DIは[integration](../integration/README.md)、正式target/catalogは[distribution](../distribution/update-catalog.md)、既Hostの同protocolは[container-update](container-update.md)。Rootの2026-11-04専用service裁定内のsource実装。本番導入/公開Docker製品受入は別結果へ結ぶ。

```mermaid
flowchart TD
  Install[公開2file + 標準.env/Compose追加構成] --> Freeze[既installer / 全通常構成を固定]
  Freeze --> Normal[bellteam + 既追加service / 保存先継続]
  Freeze --> Module[既module-installer / Docker socket無し]
  Freeze --> Model[別container-updater model / 同image固定]
  Normal --> Socket[専用socket親volume RO / peer1001]
  Socket --> Admission[container-updater / 閉NDJSON受付]
  Model --> Admission
  Admission --> Catalog[既公式catalog/verifier / 鮮度と失効]
  Admission --> Ledger[専用root volume / 元UUID plan claim ACK result]
  Admission --> Docker[専用serviceだけのDocker操作]
  Docker --> Worker[同固定imageの別container / restart no / 一回claim]
  Worker --> Installer[既execute_installer / 停止・保守・起動]
  Installer --> Quiesce[stop直前: exact旧本体へ固定helperで一度quiesce / 300s期限]
  Quiesce --> Stop[結果に関わらず同exact CIDをdocker stop --time 30]
  Installer --> Verify[実CID/image/source/health・保存先照合]
  Verify --> Ledger
  Normal --> Get[同UUID GET / 再接続・再実行無し]
  Get --> Admission
  Worker --> Workspace[専用volumeをdaemonの実絶対pathにもmount]
  Workspace --> Helpers[既保守/Cursor/metadata helper / 固定入口]
```

## 公開入力と権限

既Owner認証済みGET/plan/start/get、元UUID、明示containerRestart確認、既NDJSONの64KiB/受信5秒/16接続を維持（client側の応答待ちは[update-jobs](update-jobs.md)）。任意shell/path/env/URL/image/Docker引数やDocker API proxyを公開しない。container targetは既正式catalogのOCI index/source/platform/containerUpdate1だけ。module catalog/planは専用module backendへ残す。

`container-update-compose.mjs`はnormalのbellteam image ID/projectから別modelを作る。normalへ専用socket親をRO mountし、module socketを維持。専用serviceだけrootでDocker socketと専用root/socket volumeを持つ。任意利用者environment/mount/port/service/entryを転送せず、readonly image・cap drop ALL/CHOWN/DAC_OVERRIDE/FOWNER・no-new-privileges・固定resource上限・TCP公開無し。古い明示Host socket構成は既Hostを維持し、この別serviceを重複導入しない。

Docker socket保持はHost相当の強い権限を持つ。閉RPCでその権限自体が弱くなるとは扱わない。本体/Bot/module-installerにはDocker socketを与えない。Docker公式CLIとCompose pluginを同imageへ収録するため、Hostへの追加package/systemd/daemon変更や手SSHは不要。本番でこの権限を新設する判断はRootが既Owner条件で行う。

## 状態所有と起動

専用root volume `<project>-container-updater` は凍結normal/config、公式catalog、plan/operation/claim/ACK、結果、作業用世代を持つ。socketは別volume `<project>-container-socket`。normal/config/logは秘密を含み得るためroot private fileのまま、公開DTOへ自由本文や環境値を投影しない。

installerは本体とmodule backendの正常起動後、選択imageの`--configure`へ最終normalをstdinで渡す。実project/CID/image/source/healthy/mount bindingと、固定名local/no-options/Compose所属の専用volumeを照合してからconfig/normalを保存。受付はconfigを起動時に一度だけ読むため、専用serviceは同じimageでも`--force-recreate`で作り直してから起動/healthまで待ち（同image再実行の`.env`変更、例えば`BELLTEAM_UPDATE_CHANNEL`を受付へ反映。更新workerは別containerなので寿命は分かれたまま）、失敗は`CONTAINER_UPDATER_START_FAILED`で非0。本体の到達点と保存世代を保持する。

workerは固定image/entry/元UUIDの別Docker containerとして起動し、restart no/自動除去を指定。保存intent後だけ一回起動、実container ID/image/StartedAt/固定project・UUID labelを記録し、排他claimと永続ACKの後だけaccepted。本体/受付の置換から寿命を分ける。新しい受付imageからも保存済みworkerの旧image/ID/出生を照合し、更新中workerを誤って消失扱いしない。terminal保存後のworkerはDockerが自己回収する。

作業世代は専用volumeの`installation/work`。workerはそのvolumeを固定prefixに加えてDocker inspectの実Mountpointへもmountする。TMPDIR/保存世代をdaemonにも同じ絶対pathで見せ、container内だけの/tmpをHost bind元へ渡さない。data/home/runtime/private stateをworkerへ直接mountしない。runtime directory作成とpathのcanonical化は既固定Docker helperへ委ね、既全writer検査と保守lockをそのまま通す。workerの存在をwriter検査の例外にしない。

`execute_installer`は既code_root差し替えを使ってimage内の固定installerを実行し、追加serviceを含むnormalを保持する。旧Host側のcode_root/trust/root closureは既定のまま。新normalの保存と実source/image/healthy/storage本人性確認後だけcompleted、起動失敗/recover/cleanup分離は既実装を維持し追加戻し機能は作らない。

## Browser sidecar moves with the Body swap (t2s, Molly 2026-12-18 JST)

Why: `execute_installer` changed only `services.bellteam.image` of the frozen `installation/normal.json`; `services.bellteam-browser` (image digest and limits, frozen at install time) never moved, and the signed catalog has no sidecar row, so an installed host never got a sidecar security fix or the compose limits of a Body release. Constraint: no catalog schema change (every validator uses `exact()` field lists) and no hand edit of `normal.json`.

Read cost: the running updater reads that file once per image id (`sha256:<64 hex>`) and keeps the answer, including "no file", in memory; a failed read is not kept, and other refs are read every time.

Contract: the Body image carries `/app/scripts/browser-sidecar-service.json` = `{schema:"bellteam.browser-sidecar-service.v1", image:"ghcr.io/kitepon/bellteam-browser@sha256:<index>", mem_limit, shm_size}`. The Body image is selected by a signed catalog row (digest-pinned), so the pin inherits that trust.

| state | event | next state |
|---|---|---|
| normal has no `bellteam-browser` service | swap | the default-on add rule below ([Built-in browser](#built-in-browser-is-part-of-the-standard-installation-default-on-molly-2026-12-27-jst)) |
| target image has no `browser-sidecar-service.json` (older Body; the image read exits 75) | swap | sidecar unchanged |
| the image read fails any other way | swap | job fails `HOST_UPDATE_SIDECAR_UNAVAILABLE` before any change (never mistaken for an older Body) |
| `browser-sidecar-service.json` invalid (schema, image not `ghcr.io/kitepon/bellteam-browser@sha256:<64 hex>`, limits not `^[0-9]+(b\|k\|m\|g)b?# 公開箱の本体更新serviceと独立worker

所有エピネル。公開受付/親ledger/DIは[integration](../integration/README.md)、正式target/catalogは[distribution](../distribution/update-catalog.md)、既Hostの同protocolは[container-update](container-update.md)。Rootの2026-11-04専用service裁定内のsource実装。本番導入/公開Docker製品受入は別結果へ結ぶ。

```mermaid
flowchart TD
  Install[公開2file + 標準.env/Compose追加構成] --> Freeze[既installer / 全通常構成を固定]
  Freeze --> Normal[bellteam + 既追加service / 保存先継続]
  Freeze --> Module[既module-installer / Docker socket無し]
  Freeze --> Model[別container-updater model / 同image固定]
  Normal --> Socket[専用socket親volume RO / peer1001]
  Socket --> Admission[container-updater / 閉NDJSON受付]
  Model --> Admission
  Admission --> Catalog[既公式catalog/verifier / 鮮度と失効]
  Admission --> Ledger[専用root volume / 元UUID plan claim ACK result]
  Admission --> Docker[専用serviceだけのDocker操作]
  Docker --> Worker[同固定imageの別container / restart no / 一回claim]
  Worker --> Installer[既execute_installer / 停止・保守・起動]
  Installer --> Quiesce[stop直前: exact旧本体へ固定helperで一度quiesce / 300s期限]
  Quiesce --> Stop[結果に関わらず同exact CIDをdocker stop --time 30]
  Installer --> Verify[実CID/image/source/health・保存先照合]
  Verify --> Ledger
  Normal --> Get[同UUID GET / 再接続・再実行無し]
  Get --> Admission
  Worker --> Workspace[専用volumeをdaemonの実絶対pathにもmount]
  Workspace --> Helpers[既保守/Cursor/metadata helper / 固定入口]
```

## 公開入力と権限

既Owner認証済みGET/plan/start/get、元UUID、明示containerRestart確認、既NDJSONの64KiB/受信5秒/16接続を維持（client側の応答待ちは[update-jobs](update-jobs.md)）。任意shell/path/env/URL/image/Docker引数やDocker API proxyを公開しない。container targetは既正式catalogのOCI index/source/platform/containerUpdate1だけ。module catalog/planは専用module backendへ残す。

`container-update-compose.mjs`はnormalのbellteam image ID/projectから別modelを作る。normalへ専用socket親をRO mountし、module socketを維持。専用serviceだけrootでDocker socketと専用root/socket volumeを持つ。任意利用者environment/mount/port/service/entryを転送せず、readonly image・cap drop ALL/CHOWN/DAC_OVERRIDE/FOWNER・no-new-privileges・固定resource上限・TCP公開無し。古い明示Host socket構成は既Hostを維持し、この別serviceを重複導入しない。

Docker socket保持はHost相当の強い権限を持つ。閉RPCでその権限自体が弱くなるとは扱わない。本体/Bot/module-installerにはDocker socketを与えない。Docker公式CLIとCompose pluginを同imageへ収録するため、Hostへの追加package/systemd/daemon変更や手SSHは不要。本番でこの権限を新設する判断はRootが既Owner条件で行う。

## 状態所有と起動

専用root volume `<project>-container-updater` は凍結normal/config、公式catalog、plan/operation/claim/ACK、結果、作業用世代を持つ。socketは別volume `<project>-container-socket`。normal/config/logは秘密を含み得るためroot private fileのまま、公開DTOへ自由本文や環境値を投影しない。

installerは本体とmodule backendの正常起動後、選択imageの`--configure`へ最終normalをstdinで渡す。実project/CID/image/source/healthy/mount bindingと、固定名local/no-options/Compose所属の専用volumeを照合してからconfig/normalを保存。受付はconfigを起動時に一度だけ読むため、専用serviceは同じimageでも`--force-recreate`で作り直してから起動/healthまで待ち（同image再実行の`.env`変更、例えば`BELLTEAM_UPDATE_CHANNEL`を受付へ反映。更新workerは別containerなので寿命は分かれたまま）、失敗は`CONTAINER_UPDATER_START_FAILED`で非0。本体の到達点と保存世代を保持する。

workerは固定image/entry/元UUIDの別Docker containerとして起動し、restart no/自動除去を指定。保存intent後だけ一回起動、実container ID/image/StartedAt/固定project・UUID labelを記録し、排他claimと永続ACKの後だけaccepted。本体/受付の置換から寿命を分ける。新しい受付imageからも保存済みworkerの旧image/ID/出生を照合し、更新中workerを誤って消失扱いしない。terminal保存後のworkerはDockerが自己回収する。

作業世代は専用volumeの`installation/work`。workerはそのvolumeを固定prefixに加えてDocker inspectの実Mountpointへもmountする。TMPDIR/保存世代をdaemonにも同じ絶対pathで見せ、container内だけの/tmpをHost bind元へ渡さない。data/home/runtime/private stateをworkerへ直接mountしない。runtime directory作成とpathのcanonical化は既固定Docker helperへ委ね、既全writer検査と保守lockをそのまま通す。workerの存在をwriter検査の例外にしない。

`execute_installer`は既code_root差し替えを使ってimage内の固定installerを実行し、追加serviceを含むnormalを保持する。旧Host側のcode_root/trust/root closureは既定のまま。新normalの保存と実source/image/healthy/storage本人性確認後だけcompleted、起動失敗/recover/cleanup分離は既実装を維持し追加戻し機能は作らない。
) | swap | job fails `HOST_UPDATE_SIDECAR_INVALID` before any change (no half Body/sidecar pair) |
| valid, sidecar pull fails | swap | job fails `HOST_UPDATE_SIDECAR_UNAVAILABLE` before any change; retry from the update screen |
| valid, pulled | swap | input normal gets `image`, `mem_limit`, `shm_size` of `bellteam-browser`; install.sh recreates the sidecar with the Body |
| install or verification fails | recover | `previous-normal.json` (copied before the edit) restores the old sidecar image and limits with the old Body |
| same pin as running | swap | no-op recreate (compose sees no change) |
| Body endpoint is a shipped default, the target ships the socket endpoint and part of the wiring is missing (SEC-359) | swap by this updater, or converge (the same Body is planned again) | `wire_sidecar` sets the Body endpoint, Body mount, `browser-control` volume, sidecar LISTEN / tmpfs / mount in one step; an operator's own endpoint is left alone; recover restores `previous-normal.json` |

```mermaid
flowchart LR
  Row[signed catalog container row / digest] --> Ref[target Body image]
  Ref -->|docker run cat| Pin[service.json: sidecar image + limits]
  Pin --> Check{valid and pulled?}
  Check -->|no| Fail[job fails before any change]
  Check -->|yes| Normal[input-normal.json: bellteam image + bellteam-browser image/limits]
  Prev[previous-normal.json: old pair, copied first] -.->|recover| Install
  Normal --> Install[install.sh --no-pull]
```

Ports: entry `execute_installer(updater, plan, directory)` (runtime owner); input the target image file above; state owner `installation/normal.json` (written only from the saved generation after verification, as before); failure codes above. Release step (Molly): after publishing the sidecar image, update `scripts/browser-sidecar-service.json` in a normal main PR before the Body that carries it is built. The file must be in `scripts/package-server.mjs` (the Body image is packaged from that allowlist; Centi 41842efe found it missing). On a bundled install the container-updater runs from the Body image, so the sidecar moves on the swap done by the NEW updater (the second swap); on a host updater the root code is installed first and the first swap moves it. The first Body with this file moves the sidecar only after the root updater code of that Body is installed (root code path), because the running updater is still the old code.

## Built-in browser is part of the standard installation (default-on, Molly 2026-12-27 JST)

Owner directive 2026-12-27 13:31 JST. The shipped `distribution/server/compose.yaml` contains the `bellteam-browser` service, the `browser-profiles` volume and the body environment `BELLTEAM_BROWSER_SIDECAR` (no body mount, port or network change). Its default image is the digest of `scripts/browser-sidecar-service.json` (a test keeps them equal). `BELLTEAM_BROWSER_IMAGE_DIGEST` is not in compose: `install.sh` derives it from the actual `@sha256:` reference when it writes `normal.json`, and leaves it out for a tag. `compose.browser-sidecar.yaml` is an empty `services: {}` file so an existing `COMPOSE_FILE` that names it keeps working; an older local copy still overlays (its `:latest` image wins, no digest is reported, and the next converge run sets the pin).

Rule: **the sidecar never decides the Body result.** `install.sh` pulls and starts `bellteam-browser` separately; a failure prints one line and the run goes on, and success is decided on the other services. It is started (and waited for, at most 120 s) **before** them, in the forward run and in recovery, so the Body never serves a browser call to a sidecar that is about to be recreated (bug-ade188e47021-r8). The status then shows `unreachable` and the existing restart (which does not stop the Body) is the retry. There is no opt-out switch (not requested).

"The Body ships the sidecar" = `/app/compose.yaml` of that image has `services.bellteam-browser` (`docker run` read + `docker compose config --format json`; kept per image id). A missing `/app/compose.yaml` means "does not ship it"; any other read failure is a failure, not that.

| state (installed normal) | event | next state |
|---|---|---|
| any | fresh install or manual `sh install.sh` with the new compose.yaml (also `--no-pull`: only a missing sidecar image is pulled) | Body installed; sidecar running, or one warning line and Body installed |
| no sidecar, own `BELLTEAM_BROWSER_SIDECAR` | any | unchanged, converged (the operator's endpoint is not overwritten) |
| no sidecar | Body swap, Body ships none | unchanged, converged |
| no sidecar | Body swap by the old updater | Body moves; the new updater reports not converged (`UPDATE_CONVERGE`) |
| no sidecar | converge run (same Body) | service, volume, body endpoint, pinned image and limits added |
| no sidecar | new Body: read or pull fails | Body swap goes on without it, offered again later |
| no sidecar | same Body: read or pull fails | fails before any change (no pointless stop) |
| sidecar added | it does not start | run succeeds; normal keeps it, converged; runtime row offers restart |
| sidecar added | the Body fails | recover removes the added container (profile volume kept) and restores the previous Body and normal |
| has sidecar | swap | the t2s table above |
| has sidecar, image not present locally | restart | pulls the pin, then recreates |

Self-exit: the converge run saves a normal that has the service, so `converged` becomes true whether or not the sidecar starts.

## 再接続・後続の公開installer

`createUpdateClients()`とMolly親DIはcontainer専用socketと既module socketを分ける。専用mountが無い旧Hostのみ同clientへ戻り、専用service起動待ちや通信欠測で別backendへfallbackしない。保存UUIDのGETだけを再開し、worker不在/未受領/作用不明を推測で再起動しない。

画面更新後の現normalが専用volume内にある場合、後続公開installerは`read-container-update-normal.mjs`を固定imageで実行する。実CIDのCompose labels、同projectのlocal専用volume/実Mountpointと保存世代pathを照合し、専用volumeだけRO mountして旧normalを読む。任意Host fileを読む窓口にはしない。その後は既Compose hash/profile/保存先検査へ接続し、Host利用者にroot権限付与を要求しない。元の設置file/.env/overrideや旧世代は上書きしない。

通常本体更新は停止→新実行世代で、data/home/Cursor/private state/Throughline/profile/購読、旧normal/元unknownを保持。AI state volumeは[slice 3](#same-backing-aiterm-state-on-a-bundled-body-swap-z-c-slice-3-2026-11-08)の検証が通れば同一backingをそのまま使い、停止前に通らなければ従来のresetで新volumeへ切替え、結果行を出す。同native自動resume/未保存ACKの継続を成功条件へ足さず、旧要求/本文/applyを再送しない。

## 確認範囲

生成modelの権限分離/追加設定非転送、既writer検査を通る専用stateと拒否されるdata mount、固定Docker launcher/worker identity・一回claim/ACK/同ID照会・新受付imageと旧worker・喪失unknown、image code_rootでの追加service保持、公開installerのconfigure順序/失敗非0・専用volume旧normal取得・workerのdaemon path接続を局所確認。公式署名/各module内部・旧成功群は継承し再走しない。実Dockerでの公開導入→本体Update一回→再接続同ID/実稼働の確認はCentiの正式供給後の担当工程。

Real bundled swap in CI (Trony 2026-11-10; one job, no matrix): `publish-server-image.yml` job `bundled-swap` runs after `build` and before `candidate`, so a body that fails it gets no candidate index and cannot be promoted. `test/helpers/bundled-swap-real.sh` installs the current stable `:latest` with the public installer, writes a uid-1000 sentinel at the Aiterm volume root, then starts a container exactly like `ContainerUpdater.launch_service` (old image, root, updater volume at its prefix and Mountpoint, Docker socket, same capabilities). In that container, `bundled-swap-worker.py` calls the real `ContainerUpdater.install` → `execute_installer` → the old image's `install.sh` → the new image, on real volumes with uid 1000. Skipped stand-ins: only the signed catalog / plan / claim ledger and its progress record (the new image is in no signed catalog before promotion). Asserts: result succeeded/succeeded with cleanup succeeded, no installer failure marker (`aiterm-state-apply=failed`, `note=SELECT_FAILED`, `RESUME_PRESERVE_UNCONFIRMED`, `quiesce=unconfirmed`), `aiterm=preserved`, same Aiterm volume name + CreatedAt, new image healthy, the `aiterm-state.log` line written, the sentinel byte-identical. Why: on 2026-11-10 four defects (receiver config reload #843, release-list order #847, image push paths #848, apply EACCES #851) passed tests that used stand-ins for the far side, and each one cost a lab round trip. This job replaces those round trips. It is not a precondition for Centi's lab or for production.

## Body readiness deadline and installer restore on recovery (B-2, 2026-11-08)

```mermaid
stateDiagram-v2
  [*] --> Terminated: termination helper removes old module-installer (waits for a short module ledger reader, a114f)
  Terminated --> Starting: compose up --wait (target body, deadline 300s)
  Starting --> Healthy: /healthz 200 (boot = Bot setup.sh restore + parent start)
  Starting --> Failed: still starting at 300s (healthcheck start_period covers the same 300s)
  Healthy --> Serving: new module-installer + container-updater started
  Failed --> Recovered: --recover restores previous body
  Recovered --> Serving: (server layout) previous module-installer regenerated from previous-normal with the previous image and started
```

One deadline judges the swap: install.sh's `--wait-timeout 300`. `container-update-compose.mjs` (run from the target image on every bundled swap, and bound by `--configure`) sets the body healthcheck `start_period` to 300s, so a body that is still booting stays `starting` and cannot turn `unhealthy` before that deadline. `distribution/server/compose.yaml` and `compose.yaml` carry the same value for new installs. Cause: the body runs every Bot's `setup.sh` in order before it listens (about 150s for 67 Bots on 2026-11-08), so boot took about 170s, while the bound healthcheck (`start_period` 120s + 5 × 10s) marked it unhealthy at about 163s and `compose up --wait` failed at once. Production request 804be36d: target dcebdf56 turned unhealthy at 02:44:35 JST, became healthy 11s later, and had already been rolled back. Z-e (2026-11-08): the body now starts every Bot's `setup.sh` in the background (same order, one run each, per-Bot failure isolation) and listens first, so `/healthz` no longer depends on the Bot count. A Bot's seat launch waits in `AitermClient.launchOptions` until that Bot's setup has finished; see [cli-registration](cli-registration.md).

Recovery returns the module-installer that the forward run removed. When the saved generation has `module-installer.json` and recovery returns to the server layout, `--recover` regenerates the installer model from `previous-normal.json` with the previous image's own `module-update-compose.mjs`, saves it as `previous-module-installer.json` and starts it with the same wait. A legacy-layout or generator-less previous generation had no installer, so nothing starts. A start failure exits non-zero with `MODULE_INSTALLER_RESTORE_FAILED`, and the body stays recovered. No guard is added. `install.sh` runs from the worker (current) image, so this recovery step applies to swaps started from an image that contains it. Older generations need the host to start the installer once from its saved model.

## Pre-stop quiesce of the exact old body (Z-c slice 1, 2026-11-08)

Owner Molly. Contract: [Epinel's runtime contract](/srv/bellteam/bots/bot-0b867848/docs/z-c-runtime-quiesce-supervisor-contract-20261107.md) adopted by Trony on 2026-11-08 with two decisions: (a) the authority is a fixed helper exec'd as UID1001 into the exact validated old body, reaching a Unix socket in a UID1001-only 0700 directory, with no token, Host port or Docker access for the body; (b) budget 300 s drain + `docker stop --time 30` + 300 s body start = 630 s < the worker's 1800 s. Kiro's design: [Z-c sections 4-6](/srv/bellteam/bots/bot-09e6225c/docs/z-c-seat-survival-design-20261107.md).

```mermaid
flowchart LR
  Checks[All nondestructive install checks / module-installer termination] --> Request[install.sh: requestId = saved generation name, exact old CID, deadline = now+300s capped by budget]
  Request --> Exec["docker exec -i --user 1001:1001 &lt;exact CID&gt; node /app/scripts/body-quiesce-helper.mjs"]
  Exec --> Socket[/run/bellteam-server/quiesce/quiesce.sock, dir 0700 UID1001]
  Socket --> Handler["quiesce({requestId, deadline}) supplied at assembly; default unsupported"]
  Handler --> Answer[one JSON line or none by the deadline]
  Answer --> Log[installer log line quiesce=drained, deadline, unsupported or unconfirmed]
  Log --> Stop[docker stop --time 30 exact CID, then existing stop proof]
```

| Element | Owner | Input → output |
| --- | --- | --- |
| `src/body-quiesce.mjs` `listenBodyQuiesce` | runtime (Molly) | `{path, quiesce}` → listening socket; per connection one line ≤ 4096 bytes `{requestId, containerId, deadline}` → one line `{...handlerResult, requestId}` or `{error:'QUIESCE_REQUEST_INVALID'}` / `{error:'QUIESCE_FAILED'}`. Exactly these three keys; requestId `[A-Za-z0-9._-]{1,128}`; containerId 64 hex; deadline integer epoch ms ≤ now + 305 s. 5 s to send the line. |
| Assembly | runtime (Molly) | `supervisor.mjs` passes `quiesceSocket` = the fixed path; `createApplicationRuntime.start()` listens after the internal listener, before the gateway; `close()` stops accepting and removes the socket first, without waiting for an in-flight request. Tests and other callers pass nothing and open no socket. |
| `scripts/body-quiesce-helper.mjs` | runtime (Molly) | stdin request → stdout `{requestId, result}` exit 0; invalid stdin exit 2; refused/closed/invalid/no answer by the deadline exit 75. Never retries. |
| `install.sh` call | runtime (Molly) | Forward runs only, after every nondestructive check and the module-installer termination, immediately before the stop; recovery (`--recover`) never quiesces. **Answer → SIGTERM bound: 30 s.** After the helper returns, the installer writes one log line and issues `docker stop --time 30` to the same CID (SIGTERM at its start); nothing else runs in between. If that stop fails, the install fails and recovery leaves the old body serving. Kiro's hold therefore expires at answeredAt + STOP_WINDOW (> 30 s, Kiro's value) and releases itself, so an aborted update never keeps the hold. |
| Execution hold behind `quiesce` | Kiro (not wired) | Until wired the default handler answers `unsupported`, so this slice changes no running behaviour except the 30 s stop grace. |

Authority: Node exposes no SO_PEERCRED for Unix sockets, so the 0700 directory owned by UID1001 is the only access control. The listener refuses to start (`BODY_QUIESCE_DIRECTORY_UNSAFE`) when the directory is not a directory owned by its own UID with no group/other bits. Seats run as UID1000 and cannot traverse `/run/bellteam-server` (tmpfs `uid=1001,mode=0700`). A failed listen is written as `BODY_QUIESCE_UNAVAILABLE` and the body keeps serving: the installer then records `unconfirmed` and stops as already approved.

| Observed by install.sh | Log line | Next |
| --- | --- | --- |
| helper exit 0, `result:"drained"` | `quiesce=drained` | `docker stop --time 30` exact CID |
| helper exit 0, `result:"deadline"` | `quiesce=deadline` | same stop |
| helper exit 0, `result:"unsupported"` (default handler) | `quiesce=unsupported` | same stop |
| exit 2/75, exec failure (old image without helper, container not running), no answer by the deadline | `quiesce=unconfirmed` | same stop; nothing is inferred about hold markers |
| exact CID gone or replaced | `quiesce=unconfirmed` | the stop of that exact CID fails and the installer exits non-zero; a replacement is never stopped by name (existing `SERVER_STATE_GENERATION_CHANGED` binding checks run earlier) |

```mermaid
stateDiagram-v2
  [*] --> Checked: nondestructive checks passed
  Checked --> Requested: one helper exec, deadline fixed once
  Requested --> Answered: drained / deadline / unsupported
  Requested --> Unconfirmed: helper exit non-zero or deadline reached
  Answered --> Stopping: docker stop --time 30 exact CID
  Unconfirmed --> Stopping
  Stopping --> StoppedProof: existing Running/Restarting false check
  Stopping --> Failed: exact CID missing, stop fails, installer exits non-zero
```

The deadline is `now + 300 s`, capped at installer start + 1800 − 450 s so the stop grace, the sidecar wait and body start still fit the worker's budget; the helper ends at that deadline on its own, so the wait is bounded without a separate timer in sh. `stop_grace_period: 30s` is set on the body service in `compose.yaml`, `distribution/server/compose.yaml` and by `container-update-compose.mjs` on every bundled swap; `module-update-compose.mjs` leaves the body service as is. The legacy host-socket layout keeps its model unchanged, and the explicit `--time 30` covers its installer stop.

Next runtime slices, not in this one: the durable execution hold/drain that replaces the default handler (Kiro); the `afterListenReady` recovery hook and early signal registration (done in [slice 2](#lifecycle-contact-points-z-c-slice-2-2026-11-08)); the same-backing preserve update mode (done in [slice 3](#same-backing-aiterm-state-on-a-bundled-body-swap-z-c-slice-3-2026-11-08)).

## Lifecycle contact points (Z-c slice 2, 2026-11-08)

Owner Molly; contract sections 2 and 3 above. Runtime supplies two contacts and their order only; their content is Kiro's (execution) and N102's (conversation). Behaviour is unchanged until the execution assembly returns `lifecycle`.

```mermaid
flowchart TD
  Create[createApplicationRuntime] --> Register[supervisor: SIGTERM/SIGINT registered]
  Register --> Start[start: features, watch, public Unix + loopback/MCP listen, quiesce socket, gateway ready]
  Start --> Ready["afterListenReady() once, await ≤ 60 s"]
  Ready --> Dispatch[updateCenter notifications, scheduler, selfTurns, seatTurns, idle]
  Dispatch --> Wait[running]
  Wait --> Stop
  Start -. signal .-> Stop
  Ready -. signal ends the wait .-> Stop
  Stop["stop: no further startup step or dispatch → onShutdownSignal({phase}) ≤ 10 s"] --> Close[existing close sequence, unchanged]
```

| Contact | Supplied by | Called | Bound and exit |
| --- | --- | --- | --- |
| `afterListenReady()` | `execution.lifecycle.afterListenReady` → `services.lifecycle` | once per `start()`, after both listeners and gateway readiness, before ordinary dispatch | awaited ≤ 60 s. Throw → `LIFECYCLE_CONTACT_FAILED afterListenReady`; timeout → `LIFECYCLE_CONTACT_TIMEOUT afterListenReady`; both then start dispatch, so one unavailable seat never keeps listeners or other seats down. Kiro's hold self-release rule covers anything still held. A stop during the wait → `LIFECYCLE_CONTACT_INTERRUPTED`, no dispatch. |
| `onShutdownSignal({phase})` | `execution.lifecycle.onShutdownSignal` → `services.lifecycle` | first step of `stop()` on SIGTERM/SIGINT, after the startup gate is closed and before any close step | awaited ≤ 10 s, leaving ~20 s of the 30 s grace to close. Throw/timeout logged, close runs anyway. `phase:'starting'` means startup/recovery did not finish: execution keeps the durable hold and original unknowns and nothing is reported as drained. `phase:'running'` is the normal stop. |

Exits: a signal during startup makes `start()` reject `STARTUP_INTERRUPTED` after the step in flight (a step is not cancelled), the supervisor does not print `BellTeam ready`, and `stop()` runs the same `close()`. A signal before `createApplicationRuntime` returns keeps Node's default termination, as before. If close exceeds the grace Docker kills the body and the installer records the stop; restart recovery keeps uncertainty. Pending: Kiro's `lifecycle` handlers (hold, held redelivery, R-resume, gap summary, final markers) and the move of today's pre-listen `directMessages.start()` behind `afterListenReady`. The same-backing preserve update mode is [slice 3](#same-backing-aiterm-state-on-a-bundled-body-swap-z-c-slice-3-2026-11-08).

## Same-backing Aiterm state on a bundled body swap (Z-c slice 3, 2026-11-08)

Owner Molly. Reader selection: Elegg `aiterm.state-compat.v1` (contract decision Molly → Elegg 2026-11-09, `state-compat.json` at the aiterm-mcp package root; first shipped in aiterm-mcp 0.68.0 as one `state-root` store `aiterm-mcp-{uid}`, format v1, legacy 0.63.17–0.67.0, no resets). Contracts: [Epinel section 4](/srv/bellteam/bots/bot-0b867848/docs/z-c-runtime-quiesce-supervisor-contract-20261107.md) and [Elegg's caller shape B / retained stores](/srv/bellteam/bots/bot-c2adbe04/docs/aiterm-runtime-replacement-contract-20261107.md#agreed-caller-shape-b). Kiro's B replaces only the body and keeps the same actual Aiterm state backing, HOME and state/config paths; no H1 copy, no empty-volume initialization.

Before this slice, every installer run named a new Aiterm volume `<resolved name>-bellteam-compose.<generation>` (in `resume-install-plan.mjs`), created it, and after the stop emptied-checked and chowned it (`resume_initialize`). The old volume was retained untouched but no longer mounted, so a bundled swap left every seat's native state behind.

Selection is fixed, not caller input: the bundled worker already runs `install.sh --no-pull` with `BELLTEAM_CONTAINER_UPDATE_WORKER=1` and a frozen normal whose image alone changed. `resume_prepare` tries preserve exactly when that marker is set and no `BELLTEAM_RESUME_TARGETS_FILE` is given. Owner decision 2026-11-08: preserve never blocks a body swap. Any binding check (plan, volume, mount, sole reference) that fails before the stop takes today's reset path (new generation name, create, normal initialization; the old volume stays untouched) and the installer prints `aiterm=reset reason=<code>`; success prints `aiterm=preserved`. The worker keeps both lines in its installer log. Manual/public installs, the legacy Host updater and H1 targets keep the reset or copy paths unchanged. `install-resume-state.sh` and `resume-install-plan.mjs` come from the target image, so preserve applies from the first swap *to* an image with this slice; the old body's `install.sh` already supplies `stopped_container` and `current-runtime.json`.

```mermaid
flowchart TD
  Frozen["worker: frozen normal, image replaced"] --> Plan["resume-install-plan preserve: keep resolved name; require name = previous normal's; old CID/image valid; same HOME bind; no targets"]
  Plan --> Exists["volume exists, local, no options, project + aiterm-state labels, never created"]
  Exists --> Bind["old body inspect: one /srv/bellteam-aiterm mount, volume, same Name, local, RW, Source = volume Mountpoint"]
  Bind --> Only["docker ps -a --filter volume = exactly the old CID"]
  Only --> Compat["state-compat: old image aiterm-mcp version + state-compat.json, target state-compat.json → stores whose source format the target lists in resets"]
  Compat --> Record[record Name Driver Mountpoint CreatedAt]
  Record --> Stop[quiesce, stop exact CID, restart no, rm, writer check]
  Stop --> Recheck["resume_initialize: same Name Driver Mountpoint CreatedAt, no empty check, chmod or chown"]
  Recheck --> Aside["aiterm-state-compat apply: rename each reset store path to .bellteam-reset/stamp/path in the same volume; append the aiterm= line to .bellteam-reset/aiterm-state.log"]
  Aside --> Up[maintenance, Cursor, compose up on the same volume]
  Plan -->|mismatch| Reset["existing reset plan: new generation, create, initialize; print aiterm=reset reason=RESUME_PRESERVE_UNCONFIRMED"]
  Exists -->|missing or foreign| Reset
  Bind -->|mismatch| Reset
  Only -->|another container| Reset
  Record --> Preserved["print aiterm=preserved, or aiterm=preserved reset=store,… when stores reset"]
  Reset --> Stop
  Recheck -->|changed| Halted["RESUME_PRESERVE_UNCONFIRMED after stop, install exits non-zero, worker runs existing --recover"]
```

| Element | Input → output | Protection and exit |
| --- | --- | --- |
| `planResumeInstall(..., preserve)` | new normal, previous normal, previous runtime, targets null → plan with `state_volume = source_volume`, normal with no `BELLTEAM_RESUME_GENERATION` | Wrong target backing. A throw (stderr suppressed) makes `resume_prepare` rerun the planner in reset mode from the saved input normal, before any Docker mutation. |
| `resume_preserve_bind` | `current-runtime.json` (old body inspect), `docker volume inspect`, `docker ps -a --filter volume` → `aiterm-backing` identity line | Dual writers / wrong backing. Failure → reset path with `reason=RESUME_PRESERVE_UNCONFIRMED`. Volume identity is Name + Driver + Mountpoint + CreatedAt; Docker refuses to remove a volume while any container references it, and a recreate changes CreatedAt. Device/inode is not read: it needs a privileged mount and adds nothing over CreatedAt for local volumes. |
| `resume_state_source` + `aiterm-state-compat.mjs select` | old body image and target image → each `{version, declaration}` read from `/usr/local/lib/node_modules/aiterm-mcp/package.json` and `state-compat.json` (plain fs, no dist import) → `aiterm-compat.json` `{resets:[{store,path,format}], note}` | Retained state must survive Aiterm releases (Trony ruling 2026-11-09, swap fb923ca4 reset every seat on 0.64.2 → 0.67.0). Elegg's `aiterm.state-compat.v1` declaration decides: for each target store, the source format is the old declaration's `writes`, else the target `legacy` entry whose `from`–`through` range holds the old version. Only a source format listed in the target's `resets` resets that store. Version or closure inequality, a missing or malformed declaration, an unknown source format all keep the state (logged in `note`); the selection never fails the install. |
| `aiterm-state-compat.mjs apply` (after the stop) | volume as `/resume-state`, the selection JSON on **stdin** (preserve: `aiterm-compat.json`; reset path: empty = no selection), the `aiterm=` line → renamed store paths, one appended line in `/srv/bellteam-aiterm/.bellteam-reset/aiterm-state.log` | Execution owner reads why seats restarted fresh from inside the body (uid 1000, same mount). Nothing is deleted: a reset store moves to `.bellteam-reset/<stamp>/<path>` (`{uid}` in a path = the Aiterm process UID, 1000) and Aiterm initializes it as absent. Runs as 1000:1000, no network, no capabilities. The selection goes over stdin, not a bind mount: the installer's `umask 077` makes staged files root 0600, which uid 1000 cannot open (2026-11-10 Centi lab, request c70478a3: `EACCES /aiterm-compat.json`). A malformed selection fails the step instead of applying nothing. A failure prints `aiterm-state-apply=failed` in the installer log and the install continues (stopping here would cut every seat). The full-reset path appends its line to the new volume. |
| `resume_initialize` (preserve) | recorded identity → recheck only | Recreated volume between `rm` and `up`. Still refuses: after the stop a reset would mount something nobody validated. The install exits non-zero with the old body removed; the worker's existing `--recover` restarts the previous image from `previous-normal.json` on that volume name. |

Result of a failed apply (Trony ruling 2026-11-10: a swap whose apply failed must not report completed; keep the swap, no stop or rollback). `container-update-host.py execute_installer` reads the `aiterm-state-apply=failed` installer stdout line. After a verified healthy target it returns `execution: succeeded, verification: failed, rollback: not_needed, error: HOST_UPDATE_AITERM_STATE_FAILED`; the existing derivation gives `phase: failed` and the job `failed` with that reason code.

This terminal branch stops nothing: the new body is already running and the swap stays. It only changes what the record says.
- Named protection: overwriting existing state. A failed apply leaves stores that the target Aiterm declared as `resets` in place, so the new Aiterm may open state written in a format it declared it cannot read. It also leaves no line in `aiterm-state.log`. Reporting `completed` would hide this from the Owner and the execution owner (who reads that log). The failed record names the step so they can act.
- Self-exit (state transitions, no human step needed to leave it):

| State | Transition | Next state |
| --- | --- | --- |
| operation running | installer exit 0 + healthy target + marker | operation `failed` (execution succeeded) — settled at once |
| operation `failed` (settled) | clients release the request id (Apple `isSettled` = `phase == .failed`, #857; Web settles on job `failed`) and the plan gate opens | any next plan/start accepted (same version shows `up_to_date`, Web keeps the failure notice on it, #853) |
| next accepted body swap | `resume_apply` runs again from that target's selection and appends its line | operation `completed` on success |

Clients: Apple TestFlight 1.0.6 (124) (main 6c993511, #857) settles this shape; older Apple builds would keep polling it. Web #853 shows "新しい版で動いています" with the step. The shape takes effect when the receiver that runs the swap carries it (the worker uses the current body's code).

Recovery: `--recover <generation>` is unchanged. After a preserved swap its `previous-normal.json` names the same volume, so it remounts the retained backing with no create or initialization, after the existing writer check that includes that volume. The previous Aiterm then reads what the target wrote; Aiterm's expand/contract rule (writers change only after supported recovery-image readers read them) owns that, and the installer does not gate recovery. After a reset swap the old volume is retained under the existing previous-normal policy (never deleted, overwritten or cleaned up), and `--recover` mounts that recorded previous backing, not the new one. Unchanged: `resume_stopped`/`resume_capture` (no targets), the writer check, the stop proof, HOME/data/Cursor/private-state handling, and H1 checkpoint/restore. Residual: between the recheck and `compose up` a Host root actor could still swap the volume; not covered.

```mermaid
stateDiagram-v2
  [*] --> Bound: plan + mount + sole-reference checks pass, aiterm=preserved (reset=stores per declaration)
  [*] --> ResetPlanned: any pre-stop binding check fails, aiterm=reset reason=code
  ResetPlanned --> ResetStarted: existing reset path, new initialized volume, old volume untouched
  Bound --> Stopped: quiesce, exact stop, rm, writer check
  Stopped --> Started: identity unchanged, declared stores moved aside, line logged, compose up on same backing
  Stopped --> Recovering: identity changed or later step fails
  Recovering --> Started: --recover, previous image on same backing
```

## Target-image preflight before the swap (class fix, Trony 2026-11-09)

Why: four production body swaps (11/8 01:44, 02:47, 11:53, 11/9 19:15) failed because target-image code first met production's accumulated state inside the real install: module-updater ledger history, an installer container from an older generation, and adopted module releases. Nothing before `swapping` ran target code against that state. What it protects: the running body from a doomed stop/restart and the turns that would be cut. It refuses only a definite failure; unknown never blocks.

`execute_installer` (container-update-host.py), after the pull and the existing `verifying` checks, runs `/app/scripts/body-preflight.mjs` from the **target** image once. The container is `--rm --network none --read-only --cap-drop ALL --cap-add DAC_READ_SEARCH` (to read the UID 1001 and root 0600 records), with normal.json on stdin. Its mounts are all read-only: module-updater volume, server-state volume (as `/srv/bellteam-private` and `/run/bellteam-maintenance`), and the `/srv/bellteam` data bind. The Docker socket is also mounted with the readonly flag. A socket file's mount flag does not restrict Docker API calls: the Docker side stays read-only because the dry-run code issues only `container ls/inspect` and `volume inspect` and returns before any lock or change. The volumes are inspected first, so the run never creates one.

| Check | Target code | Definite fail (blocks) | Warning / report (never blocks) |
| --- | --- | --- | --- |
| Termination bridge | `module-worker-termination.py --dry-run`: the real `Switch.switch` ledger walk and the installer `service()` shape check, stopped before the first lock | a coded `HOST_*` error other than the catch-all `HOST_MODULE_TERMINATION_UNCONFIRMED` | catch-all / uncoded / cannot run = unknown |
| Adopted releases | every `state/<c>-release.json` current/previous manifest through the target's own manifest validators | current release of members/memory/execution/notifications/web-gateway rejected; any rejection other than `<C>_STATE_INCOMPATIBLE` for usage/diagnostics/conversation/work-graph | `<C>_STATE_INCOMPATIBLE` for those four (#822 builtin fallback); previous of the other five; an uncoded validator exception (unknown) |
| Boot | Bot count | — | reported with start_period |

Result `preflight.json` in the operation directory: `{result: pass|fail, failures[], warnings[], report}`.

```mermaid
stateDiagram-v2
  [*] --> verifying: pull + identity checks
  verifying --> preflight: target image /app/scripts/body-preflight.mjs
  preflight --> recheck: pass
  preflight --> recheck: unknown (cannot run, timeout, older target without the entry, uncoded error)
  recheck --> swapping: current body == plan expected
  recheck --> failed: HOST_UPDATE_CURRENT_CHANGED (body changed during preflight)
  preflight --> failed: definite fail / HOST_UPDATE_PREFLIGHT_FAILED / old body untouched, rollback not_needed
  failed --> [*]: next target gets a fresh plan and a fresh preflight
  swapping --> failed: install.sh writer preflight refused / HOST_UPDATE_WRITER_PREFLIGHT_FAILED / nothing stopped, rollback not_needed (recovery.md)
  swapping --> [*]: install.sh as before
```

Scope: this runs in the updater that the **current** body carries. Swaps away from a body without it (7c54e0e0, abe262ad) are covered by Molly's manual read-only preflight instead (integrations/abe262ad-manual-preflight-20261109).

## Production-only fixed body address (2026-11-28)

The updater takes `installation/normal.json` as the compose model and changes no network setting: `container-update-host.py` checks only mounts (`verify_model_mounts`, `assert_model_binding`), and `containerUpdaterModels` clones the model and builds the updater on the default network. A `networks` block in the production `normal.json` therefore passes through unchanged (Centi's box test with the real Update API, docs/fixed-container-address-box-20261128.md): `services.bellteam.networks = {default: {}, bellteam_fixed: {ipv4_address, gw_priority: 100}}` plus a top-level `networks.bellteam_fixed` with an ipam subnet. The body then has a fixed address on `bellteam_fixed` (default route), the updater and module-installer stay on `bellteam_default`, and the address survives restarts and later updates because the model the update writes back keeps the networks. This is a production setting of the host's `normal.json` (Tronie edits it, with a backup, and it applies at the next app update); the repository's default compose files and the public install keep the default network, because a fixed subnet may collide on users' hosts. Needs Compose 2.33+ and Engine 28+ for `gw_priority`. Restoring the backup returns to the default network at the next update; the empty `<project>_bellteam_fixed` network is removed by hand.

## Half state after a lost swap and its exit (2026-12-04)

A host reboot during a Body swap loses the worker (`HOST_UPDATE_WORKER_LOST`). The new body can already run while module-installer is missing and container-updater is still the old image with its old `config.json`. Both the offer (`update-host-adapter.snapshot`: builtin sourceCommit equals the release) and `plan()` (target ref equals the running imageRef) used to look at the body alone, so nothing re-ran the installer.

`converged` (`HostUpdater.converged`) = the running updater's `config.workerImage` equals the running body's image id AND a module-installer container of the project runs. `config.release` is not compared (an emergency body may sit on an older updater). `capabilities()` reports `converged`; if inspecting fails it reports true (unknown keeps the offer as before). Offer: `comparison.state` is `up_to_date` only when converged; otherwise `update_available` of the same release with `comparison.reason = UPDATE_CONVERGE` (capability stays `{supported:true, reason:null}`, so an older client sees a normal update). Plan: `HOST_UPDATE_ALREADY_CURRENT` only when the ref equals and converged. Start: `execute_installer` reruns `install.sh` against the same image; it is idempotent for a same-image rerun (body kept, module-installer up, target `--configure` first, then the updater is force-recreated), and the rollback target is the same image.

t2s addendum (Molly 2026-12-18 JST): `converged` is also false while `installation/normal.json` has `services.bellteam-browser` whose `image`, `mem_limit` or `shm_size` differ from `scripts/browser-sidecar-service.json` of the RUNNING Body (`HostUpdater.sidecar_converged`; `mem_limit`/`shm_size` are compared as bytes because Compose saves `16g`/`4gb` into `normal.json` as `17179869184`/`4294967296`; a missing sidecar service counts as converged only when the running Body ships none or the body already has its own `BELLTEAM_BROWSER_SIDECAR`; no pin file or an unreadable normal/pin/compose counts as converged, so there is no extra swap). Why: a first swap done by an older updater moves the Body but not the sidecar, and "nothing left to update" would leave the new Body driving the old sidecar (no `/v1/profiles/release`, files, downloads; 4g). The existing UPDATE_CONVERGE offer below then re-applies the same release with the new updater; `apply_sidecar` moves the sidecar; the rerun makes `converged` true (self-exit).

```mermaid
stateDiagram-v2
  [*] --> Swapping: start (worker runs install.sh)
  Swapping --> Converged: body, module-installer, configure, updater recreated
  Swapping --> HalfState: host reboot, HOST_UPDATE_WORKER_LOST (body new, siblings old or missing)
  HalfState --> Offered: capabilities.converged=false, offer UPDATE_CONVERGE (same release)
  Offered --> Swapping: plan accepted (ref equals but not converged), start reruns install.sh on the same image
  Swapping --> Failed: install.sh or verify fails, recover to the same image
  Failed --> HalfState: still not converged, offered again by the Owner
  Converged --> [*]: converged=true, offer returns to up_to_date, plan ALREADY_CURRENT
```

Self-exit: the rerun makes `converged` true, so the offer and the plan return to up-to-date; there is no timer and no automatic retry (the Owner or the Bot operator starts it). Limit: the first rerun needs the old updater to be running (the state seen on Rabbit .3). A reboot after the updater was recreated but before `--configure` cannot occur in the install.sh order (configure runs first) and is not covered. Test: `test/container-update-host.test.py` (converged, plan, capabilities), `test/update-host-adapter.test.mjs` (offer), and Centi kills the worker mid swap on the lab.


## Body stop on SIGTERM: public port last (body-stop-hang, 2026-12-04)

Fact (production, every Body swap of 2026-12-04, dockerd `Container failed to exit within 30s of signal 15 - using the force`): `docker stop --time 30` always ended in SIGKILL, and the outage swung 27-60 s with when the web gateway (docker 18891 -> 4180) stopped answering. `close()` closed the gateway as the 8th of ~38 sequential steps, so the public port went down at SIGTERM and the rest of the grace was outage.

```mermaid
stateDiagram-v2
  [*] --> Serving
  Serving --> Signalled: SIGTERM (supervisor waitForShutdown)
  Signalled --> Contact: stop(): onShutdownSignal contact (execution persists markers, bounded 10 s)
  Contact --> Closing: close(): quiesce socket, modules, scheduler, public/internal servers (open streams ended), providers
  Closing --> GatewayLast: every step is awaited to its end; one still running after 3 s logs BODY_STOP_PENDING (with the live children and sockets), a finished one over 200 ms logs BODY_STOP_SLOW
  GatewayLast --> Exited: gateway.close() then socket directory removed, supervisor exits
  Exited --> [*]
  Exited --> Held: loop still held 3 s after stop() ends (BODY_EXIT_HELD lists the resources, no exit is forced)
  Held --> [*]: the lab names the holder, its owner fixes it
```

| Step | Owner | Contract |
| --- | --- | --- |
| Order | runtime (`application-runtime.mjs close()`) | The gateway and the socket directory are the last two steps; `/healthz` on 18891 answers until then. Other modules stop only through their public `close()/stop()`; none is changed. |
| Streams | runtime | `closeServer` also calls `closeAllConnections()`, so the gateway's `/api/events` upstream cannot hold `server.close()` now that the gateway no longer closes first. |
| Listeners | runtime | Every listening server the Body opens is closed by a close() step, including the auth-mediation caller sockets (one unix server per caller; Rabbit 2026-12-04: four of them stayed listening after every step and held an idle Body to SIGKILL; they were closed only on a failed startup). |
| Naming, not cutting | runtime | No step is skipped and the process is not forced out: stores, ledgers, receipts and queues close inside their steps and must finish (Tronie 2026-12-04). A step still running after 3 s logs `BODY_STOP_PENDING <step>`; the holder is then fixed at its root. The 30 s grace stays the only cut, as before. |
| Evidence | runtime | stderr lines above (BODY_STOP_PENDING / BODY_STOP_SLOW / BODY_EXIT_HELD) are the record of what did not finish; the lab reads them with `docker logs` after `docker stop`. |

Test: `test/body-stop-order.test.mjs` (the public port answers 200 until the end of `stop()`; a slow step is awaited and names itself); `test/application-runtime.test.mjs` (close order, stream end). Lab: Centi runs `docker stop` on the new Body and reads the exit time and the log lines.

## Throughline run by the server (BugHub abf1b020a986 r6)

Cause: BellTeam's server-side reads ran the bare name `throughline` on the Bot project's `PATH`, whose first entry is `<project>/.local/bin`. A Bot's own older copy (v0.24.0, DB schema 13) shadowed the server's (v0.27.3, schema 14) and every read failed with `E_OBSERVER_READ_DB_SCHEMA`.

Rule: every Throughline process the server starts is the server's own binary, never a name looked up on a Bot's `PATH`.

```mermaid
flowchart LR
  OC["observer-check"] --> H
  OR["observer-read (self-turns)"] --> H
  TC["handoff-context / activity (throughline-context)"] --> H
  RS["remote-ingest / remote-handoff-context (remote-seats)"] --> H
  GW["turn-ingest / handoff-context (gemini-web memory)"] --> H
  H["src/throughline-runner.mjs"] -->|"captureRuntime() runtime-throughline bin"| Sel["runtime selection<br/>(builtin: /usr/local/bin/throughline)"]
  H -->|"seat user, cwd and env anchored at the installation root, environment: base"| TL["Throughline public CLI"]
```

| Port | Contract | State owner | Failure |
| --- | --- | --- | --- |
| `throughlineBinary()` | the `bin.throughline` of `captureRuntime().components['runtime-throughline']`, resolved for each call, so a runtime update applies to the next call | runtime selection (no state here) | an established selection that cannot be read throws `captureRuntime`'s error; it is never replaced by the older builtin binary (same rule as a launch: an older binary on a newer DB is the failure this removes) |
| runner for seat installations | `createSeatProcessRunner(root, { environment: 'base' })(<that path>, args, options)`; options (`input`, `signal`, `maxBuffer`, `acceptNonzero`) pass through | none | the seat runner's closed codes, unchanged |
| standalone (no seats) | `execFile(<that path>, args, { env: runtimeEnvironment() })` | none | unchanged |
| remote-seats bridge | the path is an argv value of `THROUGHLINE_SCRIPT`, which spawns it instead of the bare name | none | `THROUGHLINE_UNAVAILABLE` as today; an unreadable selection rejects with `RUNTIME_BINDING_UNAVAILABLE` before the script runs |

The project is always named by an argument or the input (`--project`, `--bot`, `projectPath`), so anchoring at the root does not change which records are read or written. A Bot's `environment/env.sh` is not sourced for these calls (gemini-web memory sourced it until now).

### Bot-local copies

The boot step that removes a Bot's own Claude Code copy (`removeSeatClaudeCopies`, before `setup.sh`) also removes a Bot's own global Throughline: `<project>/.local/lib/node_modules/throughline` and the `<project>/.local/bin/throughline` entry that points into it (a linked checkout loses the link, never its target). The protection named: installed hooks already bake an absolute binary path, but a seat that runs a bare `throughline` command (`throughline recall`/`detail` from a handoff prompt or a shell script) resolves `<project>/.local/bin` first, so an old copy writes to and reads the shared DB with an old schema. Not touched: anything under the user place `/home/bell/.local`, a project's `node_modules` (a Bot's own project dependency), and other files of `.local`. A removal failure is reported and does not stop the boot; the server calls above do not depend on it. A `setup.sh` that installs Throughline again keeps that seat's copy until the next boot, as with Claude Code.
