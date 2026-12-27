# Isabel browser / computer-use products in the commercial distribution (design d1)

Status: audited (Eternity a1/a2, conditions R1-R7 adopted). Slices b1, I1, I2 and the P-CDP route are live; I3 (launcher) detail is [kitetab-launcher.md](modules/runtime/kitetab-launcher.md). Plan: `feat-commercial-isabel-products-20261227`. Owner approval: K-SZK5KM.
Author: distribution/runtime owner. Facts below were read on 2026-12-27 from kitepon/kitetab a5726e3, kitepon/kiterecall a5fdab7, npm agent-desktop 1.4.1 and BellTeam 26c29de7.

Goal: a commercial install gets KiteTab, agent-desktop and (after its gate) KiteRecall as standard features. BellTeam uses only their public CLI / MCP surfaces; each product still runs without BellTeam.

## 1. Product facts

| Product | Artifact / pin | Public surface | Human steps | Licence |
| --- | --- | --- | --- | --- |
| KiteTab | npm `kitetab@0.2.0` (Node >= 22); pins `agent-browser 0.45.1`, `chrome-devtools-mcp 1.17.0` | `kitetab relay|mcp|ab`, `kitetab-ssh`, endpoint file `KITETAB_STATE_FILE` (`url`, `token`, `proofKey`) | own Chrome: remote debugging toggle, "Allow" per relay start; macOS service also needs Remote Login + Full Disk Access | MIT |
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
    RL -->|"P-CDP: filtered CDP upgrade"| BR["browser module (Ink)"]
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
| P-UP: `kitetab relay` upstream endpoint (**new, KiteTab**) | Isabel | env `KITETAB_UPSTREAM_URL`, `KITETAB_UPSTREAM_HEADERS` (JSON), never argv; replaces the `DevToolsActivePort` lookup. `KITETAB_IDLE_EXIT_MS`: exit after that long without a client. All unset = behaviour as today | relay | upstream refused: client closed 1011 with the refusal body as the reason, not only the status code |
| P-CDP: `browser-cdp` (**new, browser**) | Ink | WebSocket upgrade on the internal port -> **filtered** CDP of the caller's slot (3.2) | browser | refusal body names BellTeam's reason: `BELLTEAM_CDP_OWNER_PROFILE`, `BELLTEAM_CDP_ENGINE_EXTERNAL`, `BROWSER_CAPACITY_REACHED`, the runtime's error during a restart job, `BROWSER_SIDECAR_*` |
| P-LAUNCH: `bellteam-kitetab mcp|ab` | runtime (Molly) | under a per-bot lock, ensure the bot's relay (`--port 0`, state file private to the bot, not the shared `~/.config/kitetab`), then run `kitetab` with `--scope <botId>` | relay process and state file | relay does not answer in 10 s: exit with the reason; the next call retries |

**Precondition (SEC-359, task b1):** today a seat process can call the sidecar API directly. Every rule in 3.2 is void until only the Body server can reach the sidecar. I2 does not ship before b1 and b2 are live. Limit, as in `auth-mediation/README.md`: seats have `sudo NOPASSWD` in the Body image, so this holds for seats that do not use sudo; P-CDP adds nothing a seat with sudo cannot already do.

**Who the caller is.** P-CDP uses the existing internal-port seat header (`X-Bellteam-Seat`), the same one `browser-mcp` uses. It is a name, not a secret, it has no lifetime, and all seats run as one user: a Bot can send another Bot's name. P-CDP therefore does **not** separate Bots from each other as a security boundary (no change from today). What it protects (owner profile, sidecar files, engine-typed credentials, other connections' tabs) holds whatever name is sent.

**Slot.** Taken from the saved `profileMode` setting only; there is no per-call override.

### 3.2 P-CDP filter (enforced in the Body, never in the relay)

| Rule | Content |
| --- | --- |
| Targets | A connection sees and drives only targets it created the `tab` target wrapping them, and their children (iframes, popups, including a `noopener` popup, which belongs to its opener's connection). Events for a new target that arrive before the `createTarget` reply are held until ownership is known, never dropped. A browser-level `Target.setAutoAttach` is forwarded with `waitForDebuggerOnStart: false`; foreign targets are resumed and detached at once. `Target.getBrowserContexts` is answered by the filter with an empty list. Engine, Owner and other connections' targets are absent from `Target.*` results and events and cannot be attached. Browser-wide shared targets (shared / service workers not owned by it) are absent. When the connection closes, its targets are closed |
| URLs | `Target.createTarget` and `Page.navigate`: `http`, `https`, `about:blank` only, through the same `assertSafeNavigationUrl` as the engine |
| Files | `DOM.setFileInputFiles` sends a Body path: the filter stages each file through the existing `file-transfer` confinement (the same checks as `browser_upload`) and rewrites it to the path in that slot's staged upload folder; a path that fails the checks is refused. Chromium only ever receives staged paths. `Input.dispatchDragEvent` with `data.files`: refused |
| Cookies | **Not exposed.** No cookie method; `Network.*ExtraInfo` events are dropped and `Cookie` / `Set-Cookie` headers removed, also from raw header text (`headersText`, `requestHeadersText`) in response objects and WebSocket handshake events. `Audits.enable` is answered with an empty success and not forwarded (cookie issues can carry a raw `Set-Cookie` line). The Bot uses the slot's logins but cannot copy them (page script still sees non-HttpOnly cookies of its own page, as with any page operation) |
| Methods | Allow list; anything else is answered with an error that names the method |

Allowed methods (initial list):

| Domain | Methods |
| --- | --- |
| Browser | `getVersion`, `close` (closes this connection's targets only) |
| Target | `setDiscoverTargets`, `setAutoAttach`, `attachToBrowserTarget`, `attachToTarget`, `detachFromTarget`, `getTargets`, `getTargetInfo`, `createTarget`, `closeTarget` |
| Performance | `enable` |
| Page | `enable`, `navigate`, `reload`, `getNavigationHistory`, `navigateToHistoryEntry`, `getFrameTree`, `getLayoutMetrics`, `captureScreenshot`, `handleJavaScriptDialog`, `setLifecycleEventsEnabled`, `addScriptToEvaluateOnNewDocument`, `createIsolatedWorld`, `setInterceptFileChooserDialog`, `startScreencast`, `stopScreencast`, `screencastFrameAck` |
| Runtime | `enable`, `evaluate`, `callFunctionOn`, `getProperties`, `releaseObject`, `releaseObjectGroup`, `runIfWaitingForDebugger`, `addBinding` |
| DOM, DOMSnapshot, Accessibility | read methods, `DOM.focus`, `DOM.scrollIntoViewIfNeeded`, `DOM.setFileInputFiles` (rule above) |
| Input | `dispatchKeyEvent`, `dispatchMouseEvent`, `dispatchTouchEvent`, `insertText`, `dispatchDragEvent` (rule above) |
| Emulation | `set*` for viewport, media, user agent, locale, timezone, geolocation, focus |
| Network, Log | `enable`, `disable`, `getResponseBody`, `getRequestPostData` |

Not allowed, among others: `Storage`, `Fetch`, `Extensions`, `IO`, `Tracing`, download behaviour, `Network.loadNetworkResource`. Consequence: performance tracing of `chrome-devtools-mcp` is unavailable on the server. I2 records what the two pinned clients actually send (`agent-browser`'s list is still unread) and may add methods itself; a method that takes a path or URL, returns cookies, or acts beyond the connection's own targets is reviewed by audit first.

Required tests (I2): a `file://` navigation and a file path outside the upload folder are refused; an engine tab on `accounts.google.com` is neither listed nor attachable; two connections on `shared` cannot see each other's tabs; `chrome-devtools-mcp` `new_page` and `list_pages` work through the relay and P-CDP; a `noopener` popup belongs to its opener's connection; no cookie value crosses the port, a WebSocket page included; a seat cannot reach the sidecar directly (b1).

### 3.3 Slot lifetime with a P-CDP connection (browser module)

| Event | Behaviour |
| --- | --- |
| Last `browser-mcp` session of the slot closes | An open P-CDP connection counts like a session: the slot is not released |
| Capacity | A slot held only by P-CDP counts against `maxConcurrentSessions` (and the sidecar's 16 slots). Full: the new connection gets `BROWSER_CAPACITY_REACHED`. The engine may evict the least recently used P-CDP-only slot; its connection is closed with that reason |
| Connections are opened | Only when a KiteTab tool is used, not because KiteTab is on by default |
| First use of a slot by this Body process (engine or P-CDP) | One full tab sweep, before that use. Later sweeps leave out targets of open P-CDP connections |
| While a connection is open | One blank page is kept, because Chromium quits with its last window |
| No client command for `idleTimeoutSec` (default 600; `Page.screencastFrameAck` does not count) | The proxy closes the connection; its tabs close and the slot becomes reclaimable. The next client reconnects **with no tabs** |

### 3.4 Relay state (per bot)

| State | Event | Next |
| --- | --- | --- |
| Absent | launcher call | Starting |
| Starting | endpoint file answers | Up |
| Starting | exit or no answer in 10 s | Absent (reason returned to the caller) |
| Starting | second launcher call (MCP and `ab` together) | waits on the lock; one relay |
| Up | launcher call, endpoint answers | Up |
| Up | relay process ends or endpoint does not answer | Absent; the next call starts it |
| Up | P-CDP closes (idle, eviction, sidecar restart) | Up, no upstream; next client reconnects with no tabs |
| Up | profile mode becomes `owner` or engine `external` | Up; next upstream connect is refused with the reason |
| Up | no client for `KITETAB_IDLE_EXIT_MS` (30 min) | Absent |
| Up | bot deleted | Absent (runtime stops it, removes the state file) |
| Up | Body restart | Absent |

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
| Ready | pin raised by a BellTeam update | Updating |
| Updating | installed, relay restarted | Ready, shown with "Chrome asks to Allow on first use" |
| Updating | failed | Failed, old version still installed |
| Ready | a later self-check fails (for example remote debugging turned off) | NeedsPerson(reason) |
| any | terminal removed | nothing is uninstalled by BellTeam; the products' own uninstall commands stay valid |

Self-checks: `kitetab --version` + endpoint file, `agent-desktop list-windows` (not `status` alone), `kitetab-mcp doctor`, `kiterecall status`.

## 5. KiteRecall slot and gate

Slot (frozen now, not wired):

- MCP `{"command": "kiterecall", "args": ["mcp"]}`, entry file `config/kiterecall-harness-entries.json`; CLI `kiterecall open|keep`.
- Server side it reuses P-LAUNCH's state file (`KITETAB_STATE_FILE`) and scope (`KITETAB_SCOPE`); it reads History from `KITETAB_CHROME_DIR`, which is in the sidecar volume and **not visible to the Body**. So server-side history recall needs a further port and is not promised by this slot; the first delivery is desktop / terminal only.
- TypeSafe: the user supplies their own key or answer command. BellTeam ships none. Page text (masked), titles and host/path are sent to TypeSafe; the settings screen must say so.

Gate: `comprehensive-audit / kiterecall-20261227 / t8` done. Until then the image and terminal upkeep contain nothing of KiteRecall. After t8 its owner makes the repository public and tags `v0.4.0`; terminals install that tag with `uv`. PyPI is not required.

## 6. Versions, updates, notices

- Server: Dockerfile `ARG KITETAB_VERSION=0.2.0`; a raise ships as a normal Body update. Terminals: the Body hands the same pin to upkeep, so one value governs both.
- agent-desktop is pinned at 1.4.1 on terminals.
- `THIRD_PARTY_NOTICES.md` gains agent-browser, chrome-devtools-mcp, agent-desktop, ws (licences re-read from the packed tarballs in the implementation slice).

## 7. Implementation slices (dispatched by Trony after audit)

| Slice | Owner | Depends on |
| --- | --- | --- |
| I1 P-UP upstream endpoint and idle exit in KiteTab, release | Isabel | its own design audit |
| b1 sidecar reachable by the Body server only (SEC-359) | Ink | - |
| I2 P-CDP filter, slot lifetime | Ink | b1, re-audit |
| I3 image pin, launcher, harness entry, notices | Molly | I1, I2, re-audit |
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
