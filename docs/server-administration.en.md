# BellTeam Server Administration & Distribution Guide

**English** · [日本語](../distribution/server/README.md)

This guide covers configuring, customizing, updating, building from source, and recovering a self-hosted BellTeam server (`distribution/server/`). BellTeam runs on your own machine under your own AI vendor subscriptions using **Docker Engine 26 or later** and **Docker Compose with volume `subpath` support**. The public distribution ships the prebuilt container image and deployment files with zero personal member configurations or credentials baked in, starting cleanly from the first-time Guide Bot.

## Quick Setup Summary

If you are connecting from a native app for the first time, start with the step-by-step [Server Installation Guide](server-installation.en.md) to prepare Docker, download `compose.yaml` and `install.sh`, and connect your device.

1. Place `compose.yaml` and `install.sh` in an install folder and run `sh install.sh`. It pulls the image, initializes empty storage ownership, starts the services, and verifies health. Creating `.env` or configuring optional features is unnecessary on first boot.
2. Enter the URL printed by `install.sh` into the BellTeam native app (the legacy browser Web UI has been retired). Use `http://localhost:18891` on the same machine, or `http://<LAN-IP>:18891` from an iPhone, iPad, Android device, or another computer on your LAN.
3. Choose your initial AI (**Claude, Codex, Grok, or Cursor**) in the app. AI vendor CLIs are not bundled into the server image — install the latest official CLI from onboarding or **AI Authentication** ("Install latest") and complete official sign-in on the vendor page. Inside the isolated container, BellTeam members run Claude Code in **Bypass Permissions** mode (`hasCompletedOnboarding` in `~/.claude.json` and `skipDangerousModePermissionPrompt` in `~/.claude/settings.json` are written automatically; Terms of Service updates are never auto-accepted).
4. Once authenticated, chat with the Guide Bot to spin up your team members, rooms, and any optional features.

BellTeam's source code is MIT-licensed. The server also bundles Lattice, licensed under PolyForm Noncommercial 1.0.0, which is free for noncommercial use. While your BellTeam subscription is active, you may also use it for business as part of BellTeam. Any other commercial use requires a separate license. The server itself is free for noncommercial use. Day-to-day native app usage (iPhone, iPad, Mac, Windows, Linux, Android) uses the unified monthly store subscription, or, for noncommercial use, you can build from source yourself (self-built deployments support member chats, Bot-to-Bot delivery, and schedules in full; mobile push notifications routed through the operator relay require an active subscription). You bring your own AI vendor accounts and external service credentials.

## Host Binding, Volumes & Image Pinning (`.env`)

Most installations require no `.env` file. When you need to bind to a specific host IP, isolate multiple installations on one machine, customize volume names, switch update channels, or pin an exact image digest, create `.env` next to `compose.yaml`. **Keep your initial volume and project names across future updates** — changing volume names later points the server at a brand-new empty environment.

| Variable | Description |
| --- | --- |
| `BELLTEAM_BIND_IP` | Host IP address to listen on. Setting `127.0.0.1` (loopback) restricts access to the same machine only. |
| `BELLTEAM_ADMIN_BIND_IP` | Host IP for the diagnostics API port 18892. Defaults to `127.0.0.1` (same machine only); set it only to use the diagnostics API from another machine. |
| `COMPOSE_PROJECT_NAME` | Docker Compose project name identifying this installation. Must be unique per installation on the same host. |
| `BELLTEAM_SERVER_STATE_VOLUME` | Dedicated external volume name storing server settings, conversations, and schedules. |
| `BELLTEAM_AITERM_STATE_VOLUME` | Dedicated volume name storing live AI terminal execution state. |
| `BELLTEAM_UPDATE_CHANNEL` | Body update catalog channel. Defaults to `stable` (tested official releases only). Setting `candidate` includes pre-test candidate builds — use only on dedicated test setups (see [Receiving Pre-Test Candidate Builds](#receiving-pre-test-candidate-builds)). |
| `BELLTEAM_SERVER_IMAGE` | Public container image reference. To pin an exact version, specify a full digest reference such as `ghcr.io/kitepon/bellteam-server@sha256:...`. |

Example `.env` for a secondary loopback-only lab instance isolated from your main installation:

```dotenv
BELLTEAM_BIND_IP=127.0.0.1
COMPOSE_PROJECT_NAME=bellteam-lab
BELLTEAM_SERVER_STATE_VOLUME=bellteam-lab-state
BELLTEAM_AITERM_STATE_VOLUME=bellteam-lab-aiterm
```

If another instance on the same machine uses port `18891` on a different IP, that instance must also bind a specific IP (`0.0.0.0:18891` will conflict). After saving `.env`, run `sh install.sh` in the same folder and preserve `.env` across future updates.

## Additional Configuration with Docker Compose

To add environment variables, extra read-only/read-write bind mounts, extra ports, memory caps, or companion containers, create `compose.override.yaml` in your install folder. Docker Compose merges it onto the distributed `compose.yaml` automatically.

For example, to expose a local `./assets` folder read-only inside the container, add loopback port `18893`, and cap container memory at `8g`:

```yaml
services:
  bellteam:
    environment:
      EXAMPLE_OPTION: example
    volumes:
      - type: bind
        source: ./assets
        target: /opt/bellteam-assets
        read_only: true
        bind:
          create_host_path: false
    ports:
      - "127.0.0.1:18893:4180"
    mem_limit: 8g
```

Relative paths resolve against the directory containing `compose.yaml`. Validate and apply with:

```sh
mkdir -p assets
docker compose config --quiet && sh install.sh
```

You can also define custom companion services under `services:`, except for `module-installer` and `container-updater` (which are reserved for BellTeam's bundled update workers). Note that if an extra service holds active write mounts against BellTeam's managed state volumes, updates will halt safely during the state-writer check.

When combining multiple Compose files, list all files explicitly in `.env` starting with `compose.yaml` (separated by `:` on Mac, Linux, and WSL):

```dotenv
COMPOSE_FILE=compose.yaml:compose.override.yaml:compose.site.yaml
```

Future `sh install.sh` runs apply your overrides automatically — only re-download `compose.yaml` and `install.sh`, keeping `.env`, override files, and `./runtime` intact. Overrides apply to `bellteam` and user-defined services; arbitrary user environment variables and bind mounts are not inherited by root-privileged bundled installer workers.

Before applying an update, `install.sh` reads the `COMPOSE_FILE` set recorded in the running container's Docker labels and verifies that swapping only the distributed `compose.yaml` reproduces a consistent storage model. If an override file was edited or moved while the container was running, the installer exits without stopping anything (`SERVER_STATE_PREVIOUS_MODEL_UNVERIFIED`); restore the file to its active location/content first, run the update, or apply changes cleanly via `sh install.sh`. (If an older installer created `runtime/` owned by `root`, `install.sh` repairs `runtime/server-only` via Docker and hands ownership back to the current user.)

Keep `data` and `home` under the same parent `runtime` directory, and preserve the distributed contracts for private state/control volume subpaths, read-only flags, the dedicated `cursor-cli` volume, and Aiterm state ownership. If mandatory storage targets diverge from the existing installation, the installer aborts before stopping the running container. Never paste resolved Compose configs or saved `normal.json` files into public logs or issues, as they may contain secrets.

### Dedicated Single-Key Terminal Holder

On dedicated installations that bind a single pre-registered caller Bot to one approved remote terminal and SSH key, add `BELLTEAM_TERMINAL_KEY_HOLDER` in `compose.override.yaml` before running `sh install.sh`:

```yaml
services:
  bellteam:
    environment:
      BELLTEAM_TERMINAL_KEY_HOLDER: '{"callerBotId":"bot-0123abcd","terminalId":"rabbit-acp-lab","keyName":"rabbit-acp-lab"}'
```

This replaces the default key holder and grants a dedicated agent socket to the specified terminal (normal terminal registration and trust verification remain required). Remove the override and re-run `sh install.sh` to revert. See [Single Terminal Key Reader at Startup (JA)](architecture/modules/integration/remote-seat-ingress.md#single-terminal-key-reader-at-startup).

### Using a Managed Distribution Profile

Installations using an administrator-verified `distribution-profile.mjs` can mount it read-only under `services.bellteam.volumes`:

```yaml
- type: bind
  source: /absolute/path/to/trusted/distribution-profile.mjs
  target: /app/src/distribution-profile.mjs
  read_only: true
  bind:
    create_host_path: false
```

Developer exemptions remain disabled in public builds and cannot be created via environment variables or update payloads. Do not change the subscription environment while relocating an installation, as doing so may require re-verifying subscription signatures or restoring purchases.

## Optional Features & External Connectivity

All optional integrations remain disabled until configured in app Settings or with the Guide Bot (secrets are submitted via masked `request_secret` cards):

| Optional Feature | Required Configuration |
| --- | --- |
| Automatic Room Responder (`routing`) | TypeSafe API key |
| Call Bridge (`callBridge`) | Self-hosted Call Bridge MCP URL; the shared token goes into authentication mediation, not into settings ([setup, JA](../distribution/server/README.md#認証仲介の管理者と通話の合言葉)) |
| Remote Access (`cloudflare`) | Cloudflare Access team domain, audience (AUD), and public URL |
| Diagnostics Integration (`diagnostics`) | Diagnostics API shared key |
| Push Notifications (`notifications`) | Operator notification relay URL |

For remote access outside your LAN, configure Cloudflare Tunnel + Cloudflare Access pointing to TCP port `18891` on your host. Call Bridge MCP ships as a separate public container; using the optional [Bridge Distribution Setup (JA)](../distribution/server/bridge/README.md) lets you deploy and update it standalone and link it to BellTeam on demand. Full setup details and HTTP APIs are documented in [First-Time Onboarding & Optional Features](onboarding.en.md).

## Built-in Browser Sidecar

BellTeam's Isolated Live Browser (where Bots open and inspect web pages and the Owner can watch or take over live) runs inside a dedicated Chromium sidecar container (`bellteam-browser`). It is part of the standard installation. If its image pull or start fails, installing or updating the server still succeeds and only browser tool calls are unavailable; retry from the update screen's restart or by running `sh install.sh` again.

Existing installs get it by re-downloading `compose.yaml` and `install.sh` and running `sh install.sh`, or from the app: after a server update, the same version is offered once more and that run adds the sidecar.

Key architectural properties of the sidecar:
- Runs on the same internal Compose network as `bellteam` without adding any mounts to the `bellteam` body container.
- Capped at **16 GB RAM**; browser login sessions live in a dedicated `browser-profiles` Docker volume (excluded from core server backups).
- Outbound traffic is locked down at container startup via `iptables` so the browser cannot reach private LANs, loopback, link-local, CGNAT ranges, or the `bellteam` container itself (preventing SSRF). The container holds `NET_ADMIN` momentarily during startup strictly to install those egress rules, then drops privileges (`CapEff=0`) before running Chromium as an unprivileged user.
- Override the image via `BELLTEAM_BROWSER_IMAGE` (the default is pinned by digest).

## Subscription & Data Persistence

Day-to-day conversations and schedule management from native apps use a unified monthly subscription across unlimited devices, while Guide Bot onboarding, history viewing, JSON export, and server administration remain free. Subscription endpoints and product definitions live in `services/subscriptions/`. Since build `a540`, the server itself never blocks execution on subscription checks (`BELLTEAM_SUBSCRIPTION_ACCESS_MODE` is a no-op if set).

Even if a subscription expires, already-configured schedules continue running on your server, and native apps retain full read access and JSON export for saved conversations. Core conversations, rooms, schedules, and settings persist in the `bellteam-server-state` volume, while member workspaces and AI CLI credentials persist in `./runtime/`. Both are preserved across updates.

## Version Checks & Updates

### Updating Individual Modules (Zero-Downtime)

From the app's **Update** screen, you can inspect and update individual BellTeam modules independently of the main server container:

1. Select the module you want to update (for example, **Usage & Settings** for onboarding, auth, and secret cards).
2. Check the currently running version, latest published release, and catalog fetch status, then tap **Review Update Plan**.
3. Confirm that only the intended module is targeted and whether a body restart is required (module-only updates hot-swap without restarting the main container), then tap **Update with This Plan**.
4. Wait until **Update Complete** shows **Succeeded** for both execution and health verification (queuing or download completion alone does not mean the swap is finished).

In bundled installations, `sh install.sh` starts `bellteam`, `module-installer`, and `container-updater` from the same verified image without extra `sudo` commands or host systemd units. **Only `container-updater` receives the Docker socket**; `bellteam`, Bots, and `module-installer` never hold Docker socket privileges, and `container-updater` executes only signed plans explicitly confirmed in the app UI.

- `MODULE_INSTALLER_START_FAILED` / `CONTAINER_UPDATER_START_FAILED`: The main server started, but the corresponding update worker failed to initialize (`install.sh` exits non-zero while preserving state).
- `MODULE_INSTALLER_NOT_BUNDLED` / `CONTAINER_UPDATER_NOT_BUNDLED`: Shown when pinning an older image that predates bundled update workers.
- Update job state is stored in a dedicated Docker volume — never delete volumes while an update outcome is unknown. If an update shows **Outcome Unverified**, tap **Refresh Status** on the same screen rather than submitting a duplicate update request.

### Updating the Server Body Image

*(For legacy pre-Q-1 installations requiring the targeted combination repair image, follow [Existing Install Repair Procedure (JA)](../distribution/server/existing-install-repair.md) instead.)*

On standard bundled installations, open **Update** in the app, select **BellTeam Server Body**, review the published version and restart impact, finish any active member tasks, and confirm the planned restart. Your app connection will drop briefly while the container replaces; once reconnected, verify the active version and job status.

To update from the command line, run the following inside your existing install directory. It refreshes only `compose.yaml` and `install.sh` while keeping your `.env`, override files, and saved data intact. Wait for active member tasks to finish before restarting:

```sh
curl -fL https://raw.githubusercontent.com/kitepon/BellTeam/main/distribution/server/compose.yaml -o compose.yaml &&
curl -fL https://raw.githubusercontent.com/kitepon/BellTeam/main/distribution/server/install.sh -o install.sh &&
docker compose config --quiet &&
sh install.sh
```

On bundled installations, `sh install.sh` starts `bellteam`, `module-installer`, and `container-updater` together. Only `container-updater` holds the host Docker socket (elevated container and volume privileges); the `bellteam` server, Bots, and `module-installer` never receive Docker socket access.

#### Receiving Pre-Test Candidate Builds

Production and everyday setups should omit `BELLTEAM_UPDATE_CHANNEL` (keeping the default `stable` channel). Only on dedicated test installations, add the following to `.env` and run `sh install.sh`:

```dotenv
BELLTEAM_UPDATE_CHANNEL=candidate
```

This exposes **untested** pre-release (`candidate` tag) builds in the app's Update screen. Candidate builds may break or alter state formats — never run them on production data. If a newer `stable` release is published, `stable` takes precedence. Removing the line and running `sh install.sh` switches future checks back to `stable` (it does not downgrade an already-installed candidate build; wait for the next `stable` release to upgrade forward).

You can inspect the exact source commit inside any running image with:

```sh
docker compose exec bellteam cat /app/distribution.json
```

During updates, `install.sh` writes an immutable generation snapshot under `.bellteam-compose.XXXXXX/normal.json` (`0700` directory, `0600` file) alongside `compose.state-maintenance.json`, stops the server, and starts the new generation on a read-only root filesystem. Keep `.bellteam-compose.*` directories alongside `./runtime/` in private backups and never delete an active or recovery-referenced generation. Install directories before 2026-10-17 that report a missing update script can simply re-fetch `compose.yaml` and `install.sh` from the [Server Installation Guide](server-installation.en.md) into the same folder without losing `./runtime` data.

AI CLIs (Claude, Codex, Grok, Cursor, Antigravity) live in shared persistent storage installed via **AI Authentication** rather than inside the container image. To prevent per-member version drift, Claude Code self-updates inside individual Bot `.local` folders are disabled and stale per-Bot Claude copies are cleaned up automatically on server boot without touching any other Bot files (see [Bot Environment Specification (JA)](bot-environment.md)).

### Updating Only the Install Directory

To run deployment files from a new folder without moving your underlying storage volumes or `./runtime` data, leave the old folder and active `.bellteam-compose.*` snapshots in place and inspect your current Compose project name and mounts first:

```sh
cid=$(docker compose ps -q bellteam)
docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' "$cid"
docker inspect --format '{{json .Mounts}}' "$cid"
```

Download `compose.yaml` and `install.sh` (from [Step 2: Start BellTeam](server-installation.en.md#2-start-bellteam)) into the new folder without running `install.sh` yet. Copy your `.env` and extra Compose files over, keeping the exact same `COMPOSE_PROJECT_NAME`, state/Aiterm volume names, bind IP, and image settings (if the old install had no `.env`, create one matching the inspected project and volume names). Then point `compose.override.yaml` in the new folder to your existing `runtime/home`, `runtime/data`, and external `cursor-cli` volume using absolute paths:

```yaml
services:
  bellteam:
    volumes:
      - type: bind
        source: /absolute/path/to/existing/runtime/home
        target: /home/bell
      - type: bind
        source: /absolute/path/to/existing/runtime/data
        target: /srv/bellteam
        bind:
          create_host_path: false
volumes:
  cursor-cli:
    external: true
    name: existing-project_cursor-cli
```

Keep `data` and `home` under the same existing `runtime` parent directory (and convert any extra Throughline or managed-profile mounts to absolute paths as well). Run `docker compose config --quiet && sh install.sh` in the new folder. The installer verifies lineage against the running container before stopping it; if storage targets do not match, it aborts safely without stopping the old server. Finish active AI turns beforehand — updates preserve saved conversations, settings, schedules, workspaces, and CLI auth, while switching Aiterm live-terminal state to a fresh generation volume (retaining the previous Aiterm volume intact).

## Building from Source

To build a clean public-distribution image from source (rather than using the root repository `compose.yaml`, which is reserved for BellTeam core development), install Git and **Node.js 24+** alongside Docker and Docker Compose:

```sh
git clone https://github.com/kitepon/BellTeam.git
cd BellTeam
mkdir -p runtime
source_work=$(mktemp -d "$PWD/runtime/source-build.XXXXXX")
node scripts/package-server.mjs "$source_work/context"
docker build --pull --no-cache -t bellteam-server:local "$source_work/context"
mkdir -p ../bellteam-server
cp "$source_work/context/compose.yaml" "$source_work/context/install.sh" ../bellteam-server/
cd ../bellteam-server
BELLTEAM_SERVER_IMAGE=bellteam-server:local sh install.sh --no-pull
```

`scripts/package-server.mjs` exports committed Git tree files only (uncommitted working-tree edits are excluded) and substitutes an empty member roster and the public distribution profile. Always keep the temporary build context separate from your live `../bellteam-server` runtime folder.

`--no-pull` instructs `install.sh` to use your local `bellteam-server:local` image while running the exact same storage validation and startup checks as public releases (internet access is still required during `docker build`). To update a source-built server later, run `git pull --ff-only` in the repository and repeat the commands from `mkdir -p runtime`, passing `BELLTEAM_SERVER_IMAGE=bellteam-server:local sh install.sh --no-pull` while preserving `../bellteam-server/runtime` and all Docker volumes.

## Migration & Recovery

To back up, restore, move to another machine or remove a server, and for memory and disk figures, see [Back up, restore, move and remove](server-backup.en.md).

Core settings, conversations, and schedules live in the external `bellteam-server-state` volume (backed by `runtime/server-only/state-data/` on native Linux filesystems where permission enforcement passes, or an internal Docker Engine volume on macOS Docker Desktop; on Windows, always place the install directory inside the WSL 2 Linux filesystem). Even `docker compose down -v` leaves external volumes intact — **never run `docker volume rm` on `bellteam-server-state` or `<project>-container-updater`**. Include `./runtime/`, active `.bellteam-compose.*` snapshots, `bellteam-server-state`, and `<project>-container-updater` in private backups.

State migrations copy and byte-verify across filesystems before retiring originals under `retired/<operation-id>/` and perform atomic directory/journal swaps so neither old nor new versions can boot against half-migrated state. If a migration halts mid-flight, resolve the reported cause and re-run `sh install.sh` — never delete migration journal files by hand.

To roll back to a previous generation reported during an update while keeping your current conversations and schedules:

```sh
sh install.sh --recover .bellteam-compose.<target-generation>
```

### Emergency Body Recovery (When the Server Will Not Start)

In-app Update requires a running BellTeam server. If the server body fails to boot, run the bundled emergency recovery script directly on the host machine as a Docker-capable user.

To recover using an official published digest (`@sha256:<digest>` from the release catalog):

```sh
docker pull ghcr.io/kitepon/bellteam-server@sha256:<digest>
docker run --rm --entrypoint cat ghcr.io/kitepon/bellteam-server@sha256:<digest> /app/distribution/server/emergency-body.sh > emergency-body.sh
sh emergency-body.sh ghcr.io/kitepon/bellteam-server@sha256:<digest>
```

*(To recover with a locally built image `docker build -t bellteam-local .`, run `sh emergency-body.sh --local bellteam-local`; executing this command acts as direct host-operator approval and bypasses catalog signature checks — use in-app Update whenever the server is reachable.)*

- Replaces the body container in the standard update sequence while preserving `data`, `home`, and Aiterm state even when the old container is stopped (or boots from saved state with a fresh Aiterm generation if no body container exists after an interrupted swap).
- Verifies image, version, `/healthz`, and storage mounts, printing a JSON receipt and exiting `0` only on verified health.
- Rolls back to the previous body configuration if the new image also fails to boot, and refuses to run (`EMERGENCY_UPDATE_RUNNING`) if an active update worker is still in progress. See [Emergency Body Recovery Specification (JA)](architecture/modules/runtime/emergency-body.md).

### Service Updates Preserving Unverified Module-Install Outcomes

Current `install.sh` and matching official images verify and archive stopping evidence and worker identity before stopping `module-installer`. If a prior worker is still alive, namespace/storage records conflict, or stop evidence cannot be persisted, `install.sh` exits non-zero rather than proceeding blindly. Always refresh `install.sh` together with the matching official image rather than passing a new image to an older `install.sh`, and never manually delete saved update journals or old containers to force past an unverified state.
