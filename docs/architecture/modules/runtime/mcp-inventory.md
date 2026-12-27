# MCP inventory and personal MCP registry (t3a, 2026-12-20)

Owner: Molly (runtime). Canonical design contract Rev 2 (Trony, Eternity CONDITIONAL_PASS MI-01..MI-04): `/srv/bellteam/bots/bot-7b140b27/docs/mcp-inventory-contract.md`. This file is the current-state diagram of the Body side; the HTTP API shape is in that contract and in the test names below.

## Function diagram

```mermaid
flowchart LR
  C[native client Settings -> MCP] -->|Owner HTTP /api/mcp-servers, /sync| A[http-mcp-servers-api.mjs]
  A --> I[mcp-inventory.mjs: projection + McpInventorySync]
  I --> S[personal-mcp-store.mjs: state/personal-mcps.json 0600 uid 1001]
  P[決裁箱拡張 P5 services.seatEntries] -->|"approvalBoxFailure() = failure()"| I
  I -->|"apply: publish wait:true first"| P
  I -->|applyHarnesses| R[SeatRuntime.configureHarnesses]
  S -->|personalMcps list()| R
  R -->|stdin JSON personalMcps, uid 1001 -> 1000| E[run-seat-runtime.mjs -> configureHarnessEntries]
  E --> H[5 harness configs: claude codex grok cursor antigravity]
  E --> AP[applied.json personal-mcps entries and tombstones]
  I -->|list-user-tools| U[SeatRuntime.call: listUserTools names and kinds only]
  I -->|idle seats| T[transport.stopForConfiguration]
  O[config/harness-products.json commercial only + optional harness-products.local.json overlay] --> E
```

## Ports

| Port | Entry | I/O | State owner | Failure |
| --- | --- | --- | --- | --- |
| `GET /api/mcp-servers` | Owner HTTP; the internal (Bot) port gets 403 MCP_INVENTORY_OWNER_REQUIRED | `bellteam.mcp-inventory.v1`: commercial, host_file, personal_registry, cli_config items; env/header values never returned (`envKeys`, `headerKeys`) | none (projection) | unreadable overlay or user-tool listing: that source is omitted, never a 500 |
| `POST /api/mcp-servers` | Owner HTTP, 64 KiB | validated record -> store -> apply; 201 item + sync | personal-mcp-store | 400 MCP_INPUT_INVALID, 409 MCP_ID_RESERVED / MCP_ID_CONFLICT; apply failure keeps the record and answers sync.state=apply_failed |
| `DELETE /api/mcp-servers/:id` | Owner HTTP | store minus id -> apply; 200 `{removed, sync}` | personal-mcp-store | 403 MCP_NOT_EDITABLE, 404 MCP_NOT_FOUND |
| `McpInventory.resync()` | parent programmatic entry (the CLI registration above) | the same as `POST /sync`; returns `{sync}` | McpInventorySync | stays apply_failed with the reason; the caller's install result is unchanged |
| `POST /api/mcp-servers/sync` | Owner HTTP, empty body | re-apply current store; 200 `{sync}` | McpInventorySync | stays apply_failed with the reason |
| `approvalBoxFailure` (from P5 `services.seatEntries.failure()`, [decision-port](../approval-box-extension/decision-port.md)) | read at every projection | `'write_failed'` or null; while set, the `approval-box` item is `inactive` and sync is projected as `apply_failed` with a path-free message (in `list()` and every sync answer) | 決裁箱拡張 (memory) | apply first awaits `publish({wait:true})`, so 再同期 rewrites the file at once; the 60 s timer also clears it |
| `personalMcps` handoff | SeatRuntime.call stdin | list of validated records, never argv/env/log | personal-mcp-store | n/a |
| overlay `/srv/bellteam/shared/tools/harness-products.local.json` | read by configureHarnessEntries | array of E2 items; same `product` replaces in place, else `after: <product>`, else appended; absent = silent | host (Trony/Emma place it) | invalid item reported and skipped |

## Registration after a CLI is installed (i5 finding 1)

```mermaid
flowchart LR
  Press["install button"] --> Effect["usage effect cli.install<br/>(usage still says installing)"]
  Effect -->|"after the install succeeds: awaited cliRegistration.installed(harness)"| Resync["McpInventory.resync()"]
  Effect --> Ready["usage re-probes and reports installed"]
  Hand["CLI installed by hand, found by recheck"] -->|"harnessCli.watch: absent -> installed"| Resync
  Resync --> Pass["configureHarnesses (every harness)"]
  Pass --> Restart["idle seats restart"]
```

The boot pass cannot register products for a CLI that is not there (`claude mcp add` fails with ENOENT), and before these edges nothing ran the pass again. The button path finishes the pass before usage learns the CLI is ready, so a waiting Bot is not launched without its MCP entries and hooks; its failure is kept by McpInventorySync and never fails the install. The watch covers installs made outside the button. Owner of the trigger: `createCliRegistration` (`mcp-inventory.mjs`), mounted by `application-runtime.mjs`; the state it keeps is the last reported CLI state per harness other than `checking`, in memory, seeded from `harnessCli.installed()`. A harness already marked installed (an update, or the watch echo of the button path) does not run the pass again; `installed -> not_installed -> installed` runs it again. A restart needs none of it: the boot pass sees the installed CLI. Closing the Body unsubscribes and skips the pass. Without a usage window or without seats (no McpInventory) nothing is mounted.

## McpInventorySync (state x event -> next state)

| State | Event | Next state | Exit / persistence |
| --- | --- | --- | --- |
| Synced | add/remove valid | Applying | store written atomically before apply |
| Synced | invalid, reserved, non-editable | Synced | rejected, nothing written |
| Applying | another add/remove/sync | Applying | queued on the same chain, never interleaved |
| Applying | configureHarnesses ok | Synced | lastAppliedAt set, idle seats stopped without waiting |
| Applying | configureHarnesses throws | ApplyFailed | store kept, error is safeMessage only |
| Applying | configureHarnesses returns `personalFailures` (a personal MCP write or removal failed on a harness; a CLI that is not installed is not a failure) | ApplyFailed | store kept, error names harness and id, idle seats still restart for the harnesses that succeeded |
| ApplyFailed | POST /sync, next add/remove | Applying | self-exit: retry re-applies all harnesses including removal tombstones |
| Synced or ApplyFailed (projected) | P5 `write_failed` | ApplyFailed (projected; the stored state is unchanged) | self-exit: the next successful pass (再同期 or the 60 s timer) returns to the stored state |
| Synced or ApplyFailed | any other configure-harnesses pass completes (boot, members, feature switch) | Synced or ApplyFailed by its `personalFailures` | `SeatRuntime.watchRegistration`, the one funnel of every pass; during Applying the apply itself decides |
| Synced or ApplyFailed | an AI CLI becomes usable after boot: the `cli.install` effect succeeded for a harness not marked installed, or `harnessCli.watch` reports `installed` after `not_installed`, `installing` or `failed` | Applying | the same serialized re-apply as 再同期, then idle seats restart; one pass per transition (an update of an installed CLI, `checking` and the first watched report of an installed CLI do not trigger) |
| Applying | the same CLI transition | Applying, then Applying once more | queued on the same chain, so the pass that runs last has seen the new CLI |
| any | Body restart | Synced, or ApplyFailed if the boot configure returned `personalFailures` | `watchRegistration` replays the last completed pass to a late subscriber |

## Per-harness delta pruning

`applied.json` `personal-mcps.entries` holds `<harness>:<id>` for every applied or still-pending personal MCP. A pass computes removed = previous minus wanted and removes each from its harness (claude `mcp remove --scope user`, grok `mcp remove --scope user`, codex `config/batchWrite` value null replace with read-back, cursor/antigravity JSON key). A removal that fails keeps its entry, so the next pass retries it (no silent loss).

## Guards (named protection)

- Internal port 403: Bots cannot add commands to every seat (privilege escalation).
- 409 MCP_ID_RESERVED / MCP_NOT_EDITABLE: commercial standard MCPs cannot be overwritten or deleted.
- Loopback 4180-4183 blocked, env keys LD_*, DYLD_*, NODE_OPTIONS, BELLTEAM_*, AITERM_*, PATH, HOME refused: no SSRF to the seat port and no runtime hijack.
- Self-exit of every guard: 4xx rejections change nothing; ApplyFailed exits by retry or restart.

## Host overlay (to place at `/srv/bellteam/shared/tools/harness-products.local.json`, Trony/Emma)

The internal products that used to sit in `config/harness-products.json`. Same `product` replaces the commercial item in place (`rtk`: the internal E1 takes the commercial rtk slot, right after throughline, so aiterm stays the last E2 item on commercial and internal hosts); `after` inserts after that product; otherwise appended. Without this file an internal host loses these entries (commercial hosts never had them).

```json
[
 {
  "product": "xarticle",
  "file": "/srv/bellteam/shared/tools/xarticle/harness-entries.json",
  "after": "lattice"
 },
 {
  "product": "typesafe",
  "file": "/srv/bellteam/shared/tools/typesafe/harness-entries.json",
  "after": "xarticle"
 },
 {
  "product": "rtk",
  "file": "/srv/bellteam/shared/tools/rtk/harness-entries.json"
 },
 {
  "product": "caveat",
  "command": [
   "node",
   "/srv/bellteam/shared/tools/caveat/current/node_modules/caveat-cli/dist/caveat.js",
   "harness-entries",
   "--json",
   "--harness",
   "codex",
   "--harness",
   "grok"
  ],
  "after": "rtk"
 },
 {
  "product": "ratchet",
  "file": "/srv/bellteam/shared/tools/ratchet/current/harness-entries.json",
  "after": "aiterm"
 },
 {
  "product": "internal-extras",
  "file": "/srv/bellteam/shared/tools/internal-extras/harness-entries.json",
  "optional": true,
  "after": "caveat"
 }
]
```

## Tests (named consumers)

`test/personal-mcp-store.test.mjs`, `test/mcp-inventory.test.mjs`, `test/http-mcp-servers-api.test.mjs`, `test/harness-entries.test.mjs` (overlay, personal prune), `test/seat-runtime-personal-mcps.test.mjs` (stdin handoff), `test/mcp-cli-registration.test.mjs` (post-boot CLI install), `test/commercial-purity.test.mjs` (no internal product name in `config/harness-products.json`; configure succeeds with overlay and store absent).
