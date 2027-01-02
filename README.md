<p align="center">
  <img src="https://raw.githubusercontent.com/kitepon/BellTeam/main/.github/og.png" width="1280" alt="BellTeam Observed Worlds GitHub banner by kitepon.dev showing 6-OS native clients and Lattice parallel orchestration" />
</p>
<p align="center"><em>Self-hosted multi-AI engineering organization runtime with 6 native OS clients and zero-PII billing.</em></p>

# BellTeam

[![Source: MIT](https://img.shields.io/badge/Source-MIT-blue.svg)](LICENSE)
[![Container: GHCR](https://img.shields.io/badge/GHCR-bellteam--server-2563eb)](https://github.com/kitepon/BellTeam/pkgs/container/bellteam-server)
[![Platforms](https://img.shields.io/badge/Apps-iOS%20%7C%20iPadOS%20%7C%20macOS%20%7C%20Android%20%7C%20Windows%20%7C%20Linux-6147d4)](#native-clients-6-platforms)

**English** · [日本語](README.ja.md)

[Product Page](https://bellteam.kitepon.dev/en/) · [Quick Start](#quick-start-3-steps) · [Server Installation](docs/server-installation.en.md) · [Onboarding & Features](docs/onboarding.en.md) · [Server Administration](docs/server-administration.en.md) · [Current Design (JA)](docs/current-design.md) · [Docs Index](docs/README.md) · [MIT License (source)](LICENSE) · [Third-Party Notices](THIRD_PARTY_NOTICES.md)

BellTeam's source code is MIT-licensed. The server also bundles Lattice, licensed under PolyForm Noncommercial 1.0.0, which is free for noncommercial use. While your BellTeam subscription is active, you may also use it for business as part of BellTeam, including running BellTeam's `diagrams` PR check (`@quolu/lattice` from npm via `diagrams/action.yml`) in your CI. Any other commercial use requires a separate license.

**Run an autonomous team of AI coding & operations agents on your own machine — and direct conversations, code diffs, live browser handoffs, and approvals from native apps across phone, tablet, and desktop.**

Built and maintained by [Quo](https://x.com/QLyun35332) at [kitepon.dev](https://kitepon.dev/en).

> - **Your machine, your AI subscriptions.** Self-hosted Docker server (prebuilt multi-arch images on GitHub Container Registry `ghcr.io/kitepon/bellteam-server`) — free for noncommercial use.
> - **Mix 6 AI harnesses in one team.** Assign **Claude Code, Codex, Grok, Cursor, Antigravity, and OpenCode** per member role; members collaborate directly via DMs, group rooms, schedules, and dependency charts.
> - **Side-by-side Workspace & Isolated Live Browser.** Inspect files, edit with ETag locking, review Git diffs, send line-scoped instructions, and watch or take over an isolated Chromium browser right beside the chat.
> - **Zero PII on any server (`login-billing`).** What is not held cannot leak — no Stripe, no customer database, and one App Store / Google Play subscription unlocks all 6 native OS clients via direct LAN QR confirmation.

## Architecture at a Glance

```mermaid
flowchart LR
  subgraph Apps["Native Clients (6 OSes)"]
    A1["iPhone / iPad / Mac"]
    A2["Android / Windows / Linux"]
  end
  subgraph Server["Self-Hosted BellTeam Server (Docker / GHCR)"]
    GW["API & SSE Gateway<br/>13 Hot-Swap Modules"]
    WS["Unified Workspace<br/>Tree · Edit · Git Diff · Preview"]
    BR["Isolated Chromium Sidecar<br/>DOM Mirror + Live Screencast"]
    AM["Auth Mediation<br/>Zero Secrets in Chat"]
  end
  subgraph Harnesses["Persistent AI Seats (via Aiterm)"]
    H1["Claude Code · Codex · Grok"]
    H2["Cursor · Antigravity · OpenCode (ACP)"]
  end
  Apps -- "LAN Direct or Cloudflare Access" --> GW
  GW --> WS
  GW --> BR
  GW --> AM
  GW -- "Steer & Dispatch" --> Harnesses
```

## Core Capabilities

### 1. Multi-Harness AI Team Orchestration
- **Best AI for every seat**: Combine **Claude Code, Codex, Grok, Cursor, Antigravity** (via official `agy acp`), **and OpenCode** (running Gemini models) across local container seats and registered remote machines. First-time onboarding auto-installs Claude, Codex, Grok, or Cursor inside the container, while Settings (`AI Authentication`) and member profiles manage those five, including quota tracking and fallback switching. OpenCode is added from Settings after first-time setup ([Using OpenCode](docs/onboarding.en.md#using-opencode)).
- **Autonomous member collaboration**: Supports 1-on-1 chats, multi-member rooms, Bot-to-Bot direct messages, and recurring or one-shot schedules. Built atop **Aiterm** (persistent PTYs & mid-turn `Steer` injection), **Throughline** (cross-session context handoff), **[Lattice](docs/architecture/modules/lattice/README.md)** (conflict-boundary task & dependency charts), live **[Work Graph](docs/architecture/modules/work-graph/README.md)** visualization, and **[Approval Box](docs/architecture/modules/approval-box-extension/README.md)** human-in-the-loop decision cards.
- **Smart room routing**: Room messages reach every member for context while TypeSafe (`Jev`) or manual target selection picks a single responder so members never talk over each other (recent 3-turn context is read via Throughline `room-context --json`; API keys are never exposed to repositories or Bots).

### 2. Unified Workspace Panel (`workspace`)
- Open any member's or room's workspace right next to the conversation across all desktop, tablet, and mobile clients ([design spec](docs/architecture/modules/workspace/README.md)).
- **Explorer, editor & fast search**: Browse per-Bot file trees, edit directly with ETag optimistic concurrency locking, and run `ripgrep` full-text and fuzzy file searches seamlessly across local and remote seats.
- **Git Diff & line-scoped instructions**: Review changed files (`+N/-M`), inspect diffs or discard changes, select lines or diff hunks to send excerpt-attached instructions straight to a Bot, and jump directly from clickable paths or `file:///...#L10` links in chat.
- **Sandboxed previews**: Built-in opaque-origin (`sandbox`) previews for HTML, Mermaid, Markdown, PDF, SVG, and CSV/TSV tables.

### 3. On-Demand Isolated Live Browser (`browser`)
- Spins up a hardened Chromium sidecar (`ghcr.io/kitepon/bellteam-browser`, `CapEff=0`, `iptables` egress rules blocking private-network SSRF) on demand so Bots can browse and verify web apps while you watch or take over live ([design spec](docs/architecture/modules/browser/README.md)).
- **DOM-first mirroring + live video fallback**: Streams sanitized, zero-capture **DOM Mirroring** by default for crisp Retina text and minimal bandwidth, switching automatically to **live CDP Screencast** on Canvas/WebGL, active video, or password/login pages.
- **Passkey hang prevention & profile isolation**: Automatically bypasses headless authenticator Passkey hangs on Google/Apple/GitHub/Microsoft sign-in flows, separates profiles across `owner` (direct login), `shared`, and `per_bot`, and supports one-call human takeover via `browser_handoff_to_owner`.

### 4. Zero-PII Billing, Secret Isolation & Zero-Downtime Updates
- **Zero-PII login & billing ([`kitepon/login-billing`](https://github.com/kitepon/login-billing) local form)**: Neither your BellTeam server nor any operator server ever stores customer emails, names, payment receipts, or Stripe IDs. The server itself, onboarding, history browsing, JSON export, and administration are **free**. Day-to-day native app messaging and schedule editing use a single **App Store or Google Play subscription (¥980/month tax-included, first month free, zero Stripe)** that unlocks **all 6 OS apps on unlimited devices** via direct LAN QR or copyable join-code verification ([subscription spec](docs/subscription.md) · [client contract](docs/billing-client-contract.md)).
- **Secrets never touch chat**: Dedicated **[Auth Mediation](docs/architecture/modules/auth-mediation/README.md)** per-caller sockets and masked `request_secret` cards inject credentials only at execution boundaries without exposing secrets in prompts, chat history, or logs.
- **Zero-downtime module updates & memory budgets**: Swap individual business modules without restarting the parent server process, and configure live-seat memory caps and idle hibernation thresholds directly from app Settings.

## Quick Start (3 Steps)

Prebuilt `amd64` and `arm64` container images are published on **GitHub Container Registry (`ghcr.io/kitepon/bellteam-server:latest`)** — no local image build or GitHub login is required.

1. **Start the server** (Mac, Windows with WSL2, or Linux running Docker Engine 26+ and Docker Compose with volume `subpath` support):
   ```sh
   mkdir -p ~/bellteam-server && cd ~/bellteam-server
   curl -fL https://raw.githubusercontent.com/kitepon/BellTeam/main/distribution/server/compose.yaml -o compose.yaml &&
   curl -fL https://raw.githubusercontent.com/kitepon/BellTeam/main/distribution/server/install.sh -o install.sh &&
   sh install.sh
   ```
   Expected verification output (printed in Japanese by `install.sh`):
   ```text
   BellTeamを起動しました。BellTeamのアプリの接続先に http://localhost:18891 を指定してください（ブラウザ版は終了しました）。
   iPhone・iPad・別のMacなどからは、このマシンのLANアドレスの18891番へ接続できます。
   このマシンのLAN接続先候補: http://<LAN-IP>:18891
   アプリで最初に使うAIを選び、公式サイトで認証すると、案内役との会話が始まります。
   保存設定: <path>
   ```
   *(To build a public distribution image from source instead, follow [Building from Source](docs/server-administration.en.md#building-from-source); the root `compose.yaml` is for BellTeam core development.)*
2. **Connect from a native app**: Enter `http://localhost:18891` on the same machine, or scan/enter `http://<LAN-IP>:18891` printed by `install.sh` from a phone, tablet, or another PC on the same Wi-Fi/LAN.
3. **Authenticate your first AI & launch a starter team**: Pick your initial AI CLI, complete official vendor sign-in, and let the built-in Guide Bot spin up your first 2–3 member team and room from ready-made templates (Development, Research & Planning, Personal Secretary, or Custom).

## Native Clients (6 Platforms)

> **Note on Browser Web UI**: The standalone browser Web UI was retired on 2026-11-22 ([`web-gateway` spec](docs/architecture/modules/web/README.md)). The server HTTP port operates exclusively as the API/SSE gateway and embedded Workspace panel host for native apps (opening `/` directly in a browser returns `410 Gone`).

All clients share one HTTP/SSE contract over direct LAN or Cloudflare Access:
- **iPhone & iPad**: [App Store](https://apps.apple.com/jp/app/bellteam/id6816295589) · [BellBot](ios/BellBot/README.md) (SwiftUI; [iPad 3-pane split layout](docs/ipad-app.md) with side-by-side Workspace & Live Browser).
- **Mac**: [BellTeam for Mac](docs/mac-app.md) (Mac Catalyst; multi-pane workspace, keyboard shortcuts, drag-and-drop media; App Store review in progress).
- **Android**: [Google Play](https://play.google.com/store/apps/details?id=dev.kitepon.bellbot) · [Android Architecture](docs/android-architecture.md) (Avalonia / shared `BellTeam.Core`, tablet `>= 600dp` 2-pane split layout).
- **Windows**: [GitHub Releases (`windows-app`)](https://github.com/kitepon/BellTeam/releases) · [BellTeam for Windows](docs/windows-app.md) (WPF / .NET 10 `BellTeam.Core` with WebView2 Workspace frame).
- **Linux**: [GitHub Releases (`linux-app`)](https://github.com/kitepon/BellTeam/releases) · [Linux Architecture](docs/linux-architecture.md) (Avalonia / shared `BellTeam.Core`).

## Safety Defaults

| Protection Area | Default Behavior |
| --- | --- |
| Customer PII & Billing | Zero customer emails, names, or payment receipts stored on your server or any operator server (`kitepon/login-billing`). |
| Secrets & Credentials | Isolated via per-caller `auth-mediation` sockets (`0660/2750`) and masked `request_secret` cards; secrets never enter prompts, chat, or logs. |
| Isolated Browser (`browser`) | Runs with `CapEff=0`, `iptables` private-network SSRF egress blocking, and separate `owner` / `shared` / `per_bot` profiles. |
| Workspace Previews & Edits | Sandboxed opaque-origin previews for HTML, SVG, PDF, and Markdown; file edits use ETag optimistic concurrency locking. |
| Ownership & Code Boundaries | Enforces 4-layer rule precedence (`User > Common > Role > Bot`), `who-owns.mjs` 2-step ownership gates, and Lattice function-level conflict detection. |

## Building Blocks

BellTeam integrates standalone tools from the [kitepon.dev](https://kitepon.dev/en) ecosystem. They are MIT-licensed except Lattice (PolyForm Noncommercial 1.0.0; patent pending) and Approval Box (connector MIT, server and web AGPL-3.0):
- **[Aiterm (`aiterm-mcp`)](https://github.com/kitepon/aiterm-mcp)** — Persistent terminal & multi-harness AI launcher with zero-polling `Steer` delivery
- **[Lattice (`@quolu/lattice`)](https://github.com/kitepon/Lattice)** — Multi-agent schedulability compiler and code-boundary plan engine (PolyForm Noncommercial 1.0.0)
- **[Throughline](https://github.com/kitepon/Throughline)** — Cross-session memory, room context, and autonomous turn handoff
- **[Approval Box](https://github.com/kitepon/approval-box)** — Asynchronous human-in-the-loop decision inbox for AI teams (connector MIT; server and web AGPL-3.0)
- **[login-billing](https://github.com/kitepon/login-billing)** — Zero-PII store billing and LAN QR device authentication across 6 targets
- **[RepoPeek](https://github.com/kitepon/repopeek-mcp) & [RepoPatch](https://github.com/kitepon/repopatch-mcp)** — Least-privilege read/write GitHub MCP pair for atomic diff commits and Draft PRs

## Technical Reference

### Call Bridge Integration

When Call Bridge is enabled, BellTeam registers the `call-bridge` MCP across all supported harnesses (Claude, Codex, Grok, Cursor, Antigravity, OpenCode). Each CLI connects over container loopback HTTP to the BellTeam supervisor, which relays requests to the upstream HTTP MCP while injecting Bearer credentials through **Auth Mediation** (`http call-bridge-mcp-bellteam`) so tokens never live in CLI or BellTeam config files.

Inbound calls arrive over the `BELLTEAM_CALL_BRIDGE_SOCKET` UNIX domain socket (default `/srv/bellteam/shared/tools/call-bridge/bellteam.sock`, mounted by the bridge container as `/run/bellteam/bellteam.sock`). Public call tools remain in `grokbot-bridge` MCP without polluting `BellTeam MCP`, and external callers keep their true system/member attribution.

### Automated Schedules & Bot Environments

- **Schedules**: Supports one-shot, hourly, daily, day-of-week, every N days/hours, and cron expressions via BellTeam's internal scheduler (`schedule.json` per Bot or Room; host `crontab` is unused). Each schedule runs either a `prompt` (waking the AI) or a `command` (`sh -c` in the Bot folder without waking an AI turn; logs to user chat only on non-zero exit).
- **Per-Bot Development Environment**: Bots can customize their own tooling inside the container using passwordless `sudo`, Python, Node.js, Corepack, and C/C++ build tools. `environment/setup.sh` runs non-interactively on container boot, and `environment/env.sh` is sourced for CLI turns and command schedules ([details](docs/bot-environment.md)).

### BellTeam MCP Tools

Registered automatically for seats running inside BellTeam:

```text
sendmessage(target, message, image?)
list_bots()
get_bot(botId)
get_self()
get_owner_profile()
get_user_rules()
restart_session(botId?)
set_fast_mode(enabled, botId?)
delete_bot(botId?)
update_self(name?, profileText?, personality?, speechStyle?, assignment?, role?, avatar?, color?)
update_bot(botId, name?, profileText?, personality?, speechStyle?, assignment?, role?, avatar?, color?, harness?, model?, reasoningEffort?)
set_avatar(path, botId?)
create_bot(name, harness, profileText?, personality?, speechStyle?, assignment?, role?, avatar?, color?)
set_schedule(kind, prompt | command, at? / expression?, timezone?, botId?)
list_schedules(botId?)
remove_schedule(id, botId?)
list_messages(botId)
list_rooms()
get_room(roomId)
create_room(name, memberIds, purpose?)
update_room(roomId, name?, purpose?, representativeId?, memberIds?)
delete_room(roomId)
invite_to_room(roomId, botId?)
leave_room(roomId, botId?)
list_queued_messages(botId?)
list_room_messages(roomId)
```

- **Direct delivery**: Resolves the destination Bot and dispatches immediately to Aiterm `pty_send` (launching the seat on first message; Aiterm handles mid-turn steering vs. new turn dispatch).
- **Canonical storage**: Owner profile lives at `/srv/bellteam/owner/profile.json` (auto-attached on launch and delivery without restart); Bot profiles and schedules live at `/srv/bellteam/bots/<bot-id>/{bot.json,schedule.json}`; rooms live at `/srv/bellteam/rooms/<room-id>/`.
- **Persistence boundary**: Only `/srv/bellteam/bots/<bot-id>/` and `/srv/bellteam/shared/tools/<tool-id>/` are durable across base image swaps; all other container paths are treated as ephemeral derivatives. Local development isolates generated CLI configs under `runtime/home` (or `BELLTEAM_HOME`) without touching the developer's `$HOME`.

### Secret Input Cards

Bots call `request_secret` to render a masked secret-entry card in the native app timeline (and `cancel_secret_request` to revoke and purge). Submitted values are stored directly in restricted persistent storage (`0600`) and never enter chat text ([details](docs/secret-input.md)).

### Installation, AI CLIs & Production Deployment

- **Public Server Setup**: Follow the [Server Installation Guide](docs/server-installation.en.md) and [Server Administration Guide](docs/server-administration.en.md). Direct LAN connections work out of the box (`http://localhost:18891` or `http://<LAN-IP>:18891`); public domains protected by Cloudflare Access verify `Cf-Access-Jwt-Assertion` signatures, issuer, audience, and expiry while preserving LAN direct access.
- **Unbundled AI CLIs (`a451`)**: Vendor AI CLIs are not baked into the server image. Users install and update latest official CLIs into `/home/bell/.local` from the app's onboarding or `AI Authentication` screen and sign in on official vendor pages via Aiterm (`agent_auth`). Base runtime tools (Node.js, Corepack, Aiterm, Throughline, GitHub CLI, 1Password CLI, RTK, `mcp-lazy`) are verified and installed at image build time (`Dockerfile`).
- **Production**: the Owner's server takes a server version through the update mechanism (`/api/updates`) from the developer place; see `AGENTS.md` ("本番と反映") for the check before a swap and for who may swap. Nothing is committed on production.
