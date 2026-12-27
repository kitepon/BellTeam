# Isabel browser / computer-use products in the commercial distribution (design d1)

Status: design for audit (Eternity a1). No code yet. Plan: `feat-commercial-isabel-products-20261227`. Owner approval: K-SZK5KM.
Author: distribution/runtime owner. Facts below were read on 2026-12-27 from kitepon/kitetab a5726e3, kitepon/kiterecall a5fdab7, npm agent-desktop 1.4.1 and BellTeam 26c29de7.

Goal: a commercial install gets KiteTab, agent-desktop and (after its gate) KiteRecall as standard features. BellTeam uses only their public CLI / MCP surfaces; each product still runs without BellTeam.

## 1. Product facts

| Product | Artifact / pin | Public surface | Human steps | Licence |
| --- | --- | --- | --- | --- |
| KiteTab | npm `kitetab@0.1.2` (Node >= 22); pins `agent-browser 0.45.1`, `chrome-devtools-mcp 1.17.0` | `kitetab relay|mcp|ab`, `kitetab-ssh`, endpoint file `KITETAB_STATE_FILE` (`url`, `token`, `proofKey`) | own Chrome: remote debugging toggle, "Allow" per relay start; macOS service also needs Remote Login + Full Disk Access | MIT |
| KiteTab MCP (optional add-on, separate package) | npm `kitetab-mcp@0.1.2`; does not pin the two tools above | `kitetab-mcp` MCP, `setup / doctor / uninstall` | load its Chrome extension; OS helper permissions | MIT |
| agent-desktop (third party, Vercel Labs) | npm `agent-desktop@1.4.1` with per-platform binaries and sha256 files | `agent-desktop <cmd>`, `agent-desktop mcp` | macOS 13+ Accessibility grant; Windows 10 1809+; Ubuntu 24.04+ | Apache-2.0 |
| KiteRecall | `0.4.0`, Python 3.12 + uv; **private repo, no registry artifact**; README says Preview | `kiterecall open|keep|mcp|ab|install|status` | TypeSafe API key (the user's own), Chrome remote debugging | MIT |

Corrections to the task memo: KiteRecall 0.4.0 has **no MV3 extension and no Native Messaging host** (its `docs/design.md` section 3); it reads a copy of Chrome's History and uses the KiteTab relay. `kitetab-mcp` is not a dependency of `kitetab`.

## 2. Function diagram

```mermaid
graph LR
  subgraph Body["Body container (seats run here)"]
    SEAT["seat CLI"] --> LA["bellteam-kitetab launcher (runtime, new)"]
    LA --> KT["kitetab mcp / ab"]
    KT --> RL["kitetab relay (one per bot)"]
    RL -->|"P-CDP: seat-authenticated CDP upgrade"| BR["browser module (Ink)"]
    BM["browser-mcp (unchanged)"] --> BR
  end
  subgraph SC["bellteam-browser (image and egress rules unchanged)"]
    CH["Chromium per profile slot on Xvfb"]
  end
  BR -->|"/v1/profiles/ensure, /v1/cdp/slot"| CH
  subgraph T["Desktop / remote terminal (user's own machine)"]
    TS["seat CLI"] --> KT2["kitetab mcp / ab"] --> RL2["kitetab relay service"] --> UC["user's Chrome"]
    TS --> AD["agent-desktop mcp"]
    TS -. "after gate" .-> KR["kiterecall mcp"] --> RL2
  end
  TM["terminals upkeep (Crust)"] -->|"install / update pinned versions"| T
```

## 3. Server side (container)

| Item | Decision |
| --- | --- |
| Where the tools live | Body image: `npm install -g kitetab@${KITETAB_VERSION}`. Seats run in the Body, and the relay is loopback-only, so it must sit next to them. |
| Sidecar image | Unchanged. |
| Why not a relay inside the sidecar | The sidecar rejects loopback traffic for uid 1002 except the launcher link (`entrypoint.sh`), and the relay accepts loopback clients only. Running it there means weakening the SSRF guard. |
| Registration | `config/kitetab-harness-entries.json` (`bellteam.harness-entries.v1`), one item in `config/harness-products.json`, wrapped by mcp-lazy with `idleStop`. On by default. `kitetab` MCP = `bellteam-kitetab mcp`; CLI = `bellteam-kitetab ab ...`. |
| Relation to `browser-mcp` | Coexist. `browser-mcp` keeps owner handoff, live view, file upload/download and the owner profile. KiteTab adds agent-browser and chrome-devtools-mcp on the same per-bot / shared profile, so logins are shared. |
| Relation to `chrome-ops` external mode | Unchanged by this design. |
| agent-desktop | Not installed: the containers have no desktop with an accessibility tree. |
| `kitetab-mcp` | **Not server-side in this design**: optional desktop add-on that drives the user's own Chrome through its extension; it replaces neither `chrome-ops-mcp` nor `browser-mcp` (confirmed by its owner). |

### 3.1 Ports

| Port | Provider | Input -> output | State owner | Failure |
| --- | --- | --- | --- | --- |
| P-UP: `kitetab relay` upstream endpoint (**new, KiteTab**) | Isabel | env `KITETAB_UPSTREAM_URL` (ws URL) and `KITETAB_UPSTREAM_HEADERS` (JSON), never argv; replaces the `DevToolsActivePort` lookup. Without them behaviour is as today | relay | upstream refused: client closed 1011 with the reason |
| P-CDP: `browser-cdp` (**new, browser**) | Ink | seat-authenticated WebSocket upgrade on the internal port -> CDP of the caller's own slot. Body resolves the slot with the existing `profileMode` rule and ensures it; the caller cannot name a slot | browser | 403 for `owner` and `gemini-*` slots (below); sidecar errors pass through as `BROWSER_SIDECAR_*` |
| P-LAUNCH: `bellteam-kitetab mcp|ab` | runtime (Molly) | ensure the bot's relay (`--port 0`, state file private to the bot, not the shared `~/.config/kitetab`), then run `kitetab` with `--scope <botId>` | relay process and state file | relay does not answer in 10 s: exit with the reason; the next call retries |

Named protection of the P-CDP 403: raw CDP reads every cookie. `browser-mcp` never returns cookies, so offering raw CDP on the Owner's logged-in profile would be a privilege escalation. Exit: use `browser-mcp` on that profile, or the Owner changes the bot's profile mode.

Requirements on the browser module that come with P-CDP (Ink):

1. `sweepTabs` on driver creation closes every page not in the engine's session table, which would close KiteTab tabs on a shared slot. It must only close tabs the engine itself created.
2. A connected relay keeps a slot from being idle-reclaimed. The P-CDP proxy closes a connection that has carried no client command for 10 minutes; the relay reconnects on the next client.

### 3.2 State (per bot relay)

| State | Event | Next |
| --- | --- | --- |
| Absent | launcher call | Starting |
| Starting | endpoint file answers | Up |
| Starting | exit or no answer in 10 s | Absent (reason returned to the caller) |
| Up | launcher call | Up |
| Up | P-CDP closes (idle, sidecar restart, profile mode change) | Up, upstream none; next client reconnects |
| Up | profile mode becomes `owner` | Up; next upstream connect gets 403 |
| Up | bot deleted | Absent (runtime stops it, removes the state file) |
| Up | Body restart | Absent; tabs left in the slot are orphans closed when the slot is released |

## 4. Desktop and remote terminals (macOS / Windows / Linux)

Owner of installation on a terminal: `terminals` maintenance (Crust), the same pass that already keeps CLIs current (C8). Same rule as C8: a failed install or update is recorded and never stops a launch.

| Component | Automatic | Left to the person (shown as a named not-ready reason) |
| --- | --- | --- |
| KiteTab core | `npm install -g kitetab@pin`; register MCP; install the relay service with the package's `deploy/` installers (they work from the global npm install; `deploy/linux/install.sh`, `deploy/windows/register-task.ps1`); restart the service after an upgrade | Chrome remote debugging toggle and "Allow"; macOS: Remote Login and Full Disk Access, then run its installer. BellTeam never changes these |
| `kitetab-ssh` | ships with the same package; used to reach a relay on another machine the user already reaches by SSH | SSH access |
| agent-desktop | `npm install -g agent-desktop@1.4.1`; register `agent-desktop mcp` | macOS Accessibility grant |
| KiteTab MCP add-on | install package | load extension, `kitetab-mcp setup` (offered, not run unattended) |
| KiteRecall | nothing until the gate opens | TypeSafe key |

| State (per terminal, per product) | Event | Next |
| --- | --- | --- |
| Unknown | upkeep runs | Ready / NeedsPerson(reason) / Failed(reason) |
| NeedsPerson | person completes the step, next upkeep or self-check | Ready |
| Failed | next launch's upkeep | retried |
| Ready | pin raised by a BellTeam update | Updating -> Ready, or Failed with the old version still installed |
| any | terminal removed | nothing is uninstalled by BellTeam; the products' own uninstall commands stay valid |

Self-checks: `kitetab --version` + endpoint file, `agent-desktop status`, `kitetab-mcp doctor`, `kiterecall status`.

## 5. KiteRecall slot and gate

Slot (frozen now, not wired):

- MCP `{"command": "kiterecall", "args": ["mcp"]}`, entry file `config/kiterecall-harness-entries.json`; CLI `kiterecall open|keep`.
- Server side it reuses P-LAUNCH's state file (`KITETAB_STATE_FILE`) and scope (`KITETAB_SCOPE`); it reads History from `KITETAB_CHROME_DIR`, which is in the sidecar volume and **not visible to the Body**. So server-side history recall needs a further port and is not promised by this slot; the first delivery is desktop / terminal only.
- TypeSafe: the user supplies their own key or answer command. BellTeam ships none. Page text (masked), titles and host/path are sent to TypeSafe; the settings screen must say so.

Gate: `comprehensive-audit / kiterecall-20261227 / t8` done. Until then the image and terminal upkeep contain nothing of KiteRecall. After t8 its owner makes the repository public and tags `v0.4.0`; terminals install that tag with `uv`. PyPI is not required.

## 6. Versions, updates, notices

- Server: Dockerfile `ARG KITETAB_VERSION=0.1.2`; a raise ships as a normal Body update. Terminals: the Body hands the same pin to upkeep, so one value governs both.
- agent-desktop is pinned at 1.4.1 on terminals.
- `THIRD_PARTY_NOTICES.md` gains agent-browser, chrome-devtools-mcp, agent-desktop, ws (licences re-read from the packed tarballs in the implementation slice).

## 7. Implementation slices (dispatched by Trony after audit)

| Slice | Owner | Depends on |
| --- | --- | --- |
| I1 P-UP upstream endpoint in KiteTab, release | Isabel | - |
| I2 P-CDP, tab sweep scope, idle close | Ink | - |
| I3 image pin, launcher, harness entry, notices | Molly | I1, I2 |
| I4 terminal upkeep for KiteTab and agent-desktop | Crust | - |
| I5 product test on real installs (server + 3 OS) | Centi | I3, I4 |
| I6 KiteRecall wiring | Molly / Crust | gate, public `v0.4.0` |

## 8. Answers from the product owner (2026-12-27) and what is left

| Point | Result |
| --- | --- |
| P-UP | Accepted as a standalone KiteTab port (environment only, behaviour unchanged when unset). Its design is audited before I1. |
| `deploy/` from a global npm install | Works without a clone. |
| `kitetab-mcp` | Not server-side; optional on desktops; replaces nothing. |
| KiteRecall distribution | Public repository with tag `v0.4.0` after t8, fetched with `uv`. |
| Left to verify in I4 | macOS over SSH: the Accessibility grant is expected to apply to the SSH responsible process (`sshd-keygen-wrapper`), not to `agent-desktop`. Confirm on a real Mac before reporting Ready. |
