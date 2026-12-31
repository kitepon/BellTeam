# BellTeam overall data flow

## Version, scope and canonical diagrams

This composition keeps body source **`1731cc273cd997f60d3822c1b23a393b2ed7be28`** and the separately deployed updater companions **`ecfc1dd6`** as its production baseline, as identified by Root. This diff composes the accepted **B close-only common ownership** and **A current-bound termination successor** source changes into the same upcoming formal source/image **S**. A's author source is `58eaf4217643b74bf82eb6e4c2ab628b779b806f`; its [runtime function/DFD](modules/runtime/module-installer.md#current-bound-successor-of-an-immutable-termination-record) owns the private predecessor/current evidence. Implementation and inherited checks do not claim S is deployed. This composition replaces the initial-review `9fcc` composition without relabeling that historical audit; the [1731 snapshot](https://github.com/kitepon/BellTeam/blob/1731cc273cd997f60d3822c1b23a393b2ed7be28/docs/architecture/data-flow.md) retains its amendments.

The [overall function map](modules/diagrams/README.md), composed from each `module.c4`, is the canonical dependency index. **This file is the single overall data-flow composition.** Each module README and its linked diagrams remain the sole authority for its internal functions, public I/O, state writers and failure handling. The tables below compose those contracts; they do not duplicate their implementations or assert that every module internal has been audited. Overall contract rulings belong to Root; Molly maintains this composition and normal-main adoption. Other owners keep their module scope in [module-ownership](module-ownership.md).

Covered changes since the initial review: durable per-target direct delivery and the parent direct writer; cold active-reference resume and shared child recovery; durable updater jobs, inspection/close and restart problems; scoped update events; deferred settings versus new input; and target-only screen reads. Existing members, usage, memory, diagnostics, Room, attachment, Bridge and distribution connections are retained through their public contracts. Native/CLI, Throughline, external providers and client internals are linked, not redrawn. A body version does not advance a selected release or a companion binary. Source/diagram completion does not prove a production update, successful old-operation reconciliation, runtime timing or an Owner-device outcome.

Opaque authorization, leases, callbacks, SDK request context and actual-completion Promises stay within their owning process. They are not serialized as synthetic proof. Every arrow below names data or an explicit public request/result; returned acceptance, saved output, change notification and actual completion remain separate.

The [adopted remote-terminal P0 design](#proposed-remote-terminal-seats-p0) is a separate **unimplemented design delta** for Mac + Claude. It does not change the production baseline or assert remote readiness. Trony adopted its P10/D10 and cross contracts; remote methods remain unimplemented; existing P1-P9/D1-D9 below retain their current meaning.

## Context

The product boundary includes the body and its separately versioned updater companions; the diagram labels their distinct ownership below. Requests and responses are separate from SSE invalidation and provider/native outcomes.

```mermaid
flowchart LR
  E1[Owner clients and authenticated seat MCP]
  B[Body 1731: HTTP/MCP and composed module interfaces]
  R[Runtime updater companions ecfc]
  E2[Aiterm / native / CLI]
  E3[Publication / authentication / notification providers]
  E4[Throughline]
  E1 -->|C1 validated input / queries / explicit management| B
  B -->|C2 acceptance / saved views / operation results or errors| E1
  B -->|C3 scoped change notices| E1
  B -->|C4 target input / configuration / observation / resume| E2
  E2 -->|C5 acceptance / output / execution and read results| B
  B -->|C6 bound updater requests| R
  R -->|C7 stored jobs / receipts / fences or errors| B
  B -->|C8 catalog and provider requests| E3
  E3 -->|C9 published assets / authentication / notification results| B
  B -->|C10 context query| E4
  E4 -->|C11 recorded context| B
```

## External product connections (Owner 2026-11-14, task a105)

Owner rule (diagrams.product-boundary): BellTeam and each external product meet only at an interface that product has published, and every such connection is drawn in both products' function and data-flow diagrams. The BellTeam side is drawn here; each product draws its side in its own repository (links in the table). The edge names are the port names in the [function map](modules/diagrams/README.md) section "アプリ・独立製品との接続". This section is the **target contract**. Where the BellTeam code still reads a product's file, module or storage directly, the arrow below is what the pending switch implements (tasks listed under the table); the direct access is not an allowed connection and is not drawn.

```mermaid
flowchart LR
  subgraph BT["BellTeam modules"]
    CONV["conversation / N102"]
    EXE["execution / Kiro"]
    MEM["memory / Biscuit"]
    RT["runtime / Molly"]
    USE["usage / Mica"]
    TER["terminals / Crust"]
    INT["integration / Molly"]
    LAT["lattice / Flora"]
  end
  subgraph AT["Aiterm / Elegg"]
    A1["MCP tools over stdio"]
    A2["bins: aiterm-wait, aiterm-transcript-read, aiterm-remote-terminal"]
    A3["package exports"]
    A4["aiterm-setup hook-entries"]
    A5["Steer delivery"]
  end
  subgraph AB["Approval Box / Nayuta"]
    B1["connection export"]
    B2["version --json"]
    B3["harness-entries"]
    B4["connector /v1 HTTP"]
  end
  subgraph TL["Throughline / Rivalin"]
    T1["context CLIs"]
    T2["THROUGHLINE_HOME, storage locate, storage export"]
  end
  subgraph CB["call bridge / Rita"]
    R2["MCP /mcp"]
  end
  subgraph TG["testgate and RTK / Shiratsuru, Drilly"]
    G1["registration v1 via RTK harness-entries.json"]
  end
  subgraph LP["Lattice product / Snow White"]
    L1["lattice CLI: charts list/source, chart set/repo, todo"]
  end
  EXE -->|"X1 launch, send, observe, close, configure, goal, auth; AITERM_* env"| A1
  USE -->|"X1 agent_auth start/status/respond/cancel"| A1
  EXE -->|"X2 wait result JSON; transcript read"| A2
  TER -->|"X2 remote terminal status, credential-load, serve"| A2
  RT -->|"X3 setup-node, setup-integrations, execution-parent-worker, execution-native-setup/server, state-compat.json, resume-state-cli"| A3
  CONV -->|"X3 child-result preface"| A3
  RT -->|"X4 hook entries, aiterm.hook-entries.v1"| A4
  EXE -->|"X6 capability bellteam-requester-wake"| B2
  RT -->|"X7 MCP and hook entries"| B3
  INT -->|"X8 decisions, connection"| B4
  EXE -->|"X8 running-exclusion decisions"| B4
  LAT -->|"X8 approval-box-lane decisions"| B4
  AB -->|"X9 sendmessage wake, resume_decision guidance"| INT
  AB -->|"X10 answers delivered to the seat"| A5
  CONV -->|"X11 observer-read, observer-check, room-context, handoff-context"| T1
  EXE -->|"X11 handoff-context, remote-handoff-context, remote-ingest"| T1
  MEM -->|"X11 context for memory use"| T1
  RT -->|"X11 install, observer-check check"| T1
  RT -->|"X12 set THROUGHLINE_HOME; locate; export to a directory"| T2
  INT -->|"X14 seat traffic to /mcp"| R2
  RT -->|"X14 register the call-bridge MCP server"| R2
  CB -->|"X15 /v0/directory and /v0/deliver, call-bridge.delivery.v1"| CONV
  RT -->|"X16 PreToolUse item for testgate or rtk, node testgate.mjs hook H"| G1
  LAT -->|"X17 K1-K8: charts list/source, chart set, chart repo, todo, blockers, notice; LATTICE_CHARTS_ROOT, LATTICE_PROJECT_ID"| L1
```

| Flow | Product entry (contract source) | BellTeam consumer and data | Switch task |
| --- | --- | --- | --- |
| X1 | Aiterm MCP tools, stdio, 0.70.58 ([bellteam-boundary.md, 公開の入口](https://github.com/kitepon/aiterm-mcp/blob/main/docs/architecture/bellteam-boundary.md)) | execution: launch/send/observe/configure/goal; usage: `agent_auth`. Result schemas `aiterm.*`; no Aiterm state layout read | existing contract |
| X2 | Aiterm bins `aiterm-wait`, `aiterm-transcript-read`, `aiterm-remote-terminal` (same document) | execution: wait receipt JSON, remote-seat transcript; terminals: remote terminal status/credential-load/serve | existing contract |
| X3 | Aiterm `package.json` `exports`: `setup-node`, `setup-integrations`, `execution-parent-worker`, `execution-native-setup`, `execution-native-server`, `native-entry` (0.70.109+; replaces the three execution entries, a532b2), `child-result`, `resume-state-cli`, `state-compat.json`. The path is read from the selected package root's `exports`, never a `dist/` path. **Not promised:** `model-handoff-*`, the state layout, the package file inventory | runtime: hook/registration helpers, state-compat declaration, resume-state CLI; conversation: the child-result preface string | bd05 (execution/conversation), bd06 (runtime) |
| X4 | `aiterm-setup hook-entries --json` (schema `aiterm.hook-entries.v1`, the same E1 document; Aiterm 0.70.109+, a532b2 stage 5; `harness-entries` v1 stays accepted until Aiterm drops it) | runtime: Aiterm's hook items for the single CLI-file writer | bd14 |
| X5 | `approval-box connection export --json`, `approval-box.connection.v1` ([connection-export.md](https://github.com/kitepon/approval-box/blob/main/docs/architecture/connection-export.md)) | none from usage: the submitted-secret consumer was retired (a508, #2306). The 決裁箱拡張 module calls it, drawn in [decision-port.md](modules/approval-box-extension/decision-port.md) | (retired) |
| X6 | `approval-box version --json`, capability `bellteam-requester-wake` (same document) | execution: idle-close policy for every harness; replaces inferring from the hook process tree | bd03 |
| X7 | `approval-box harness-entries --json` ([harness-entries.md](https://github.com/kitepon/approval-box/blob/main/docs/architecture/harness-entries.md)) | runtime: MCP and hook entries written by BellTeam only | bd14 |
| X8 | HTTP connector `/connector/v1` (Approval Box `docs/api.md`) | integration: connection and decision reads; execution: running-exclusion decisions; lattice: Owner-lane decisions. Separate tokens per use | existing contract |
| X9 | BellTeam public MCP `sendmessage` (Approval Box -> BellTeam: the incoming wake call) | Approval Box wakes a requester whose seat closed | existing contract |
| X10 | Aiterm Steer delivery (`aiterm-steer-delivery`, Steer's own product document) | Approval Box delivers an answer to the seat | existing contract |
| X11 | Throughline CLIs (`observer-read`, `observer-check`, `room-context`, `handoff-context`, `remote-handoff-context`, `remote-ingest`, `install`), schemas `throughline.*.v1/v2` | conversation, execution, memory, runtime (install, observer-check probe) | existing contract |
| X12 | `THROUGHLINE_HOME`, `throughline storage locate --json`, `throughline storage export --to <dir> --json` (Throughline 0.20.0, [ADR 0073](https://github.com/kitepon/Throughline/blob/main/docs/adr/0073-storage-location-and-export-contract.md)) | runtime: placement of the store, backup by export, distribution check; no hard-coded layout, no bind mount of a guessed directory | bd08 (placement/mount), bd18 (backup) |
| X14 | call bridge MCP `/mcp` (`call_directory`, `call_open`, `call_send`, ...) | integration: seat proxy; runtime: registers the MCP server in each CLI | existing contract |
| X15 | BellTeam serves `/v0/directory` and `/v0/deliver` (`call-bridge.delivery.v1`) on a Unix socket; the bridge is the caller | conversation: receives delivery | existing contract |
| X16 | testgate registration entry v1 ([registration-contract.md](https://github.com/kitepon/testgate/blob/main/docs/registration-contract.md), 0.3.32): one PreToolUse item `node <R>/current/bin/testgate.mjs hook <H>`, carried in RTK's `harness-entries.json` | runtime: writes the item as part of the single CLI-file writer; no probing of the testgate path from the body | bd13 |
| X17 | Ratchet read-only `bellteam.harness-entries.v1 (ratchet)` | runtime: applies the published native warning hooks through the [single CLI-file writer](modules/runtime/cli-registration.md) | bd14 |
| X17 | Ratchet `bellteam.ratchet-rules.v1 (ratchet)` (get / validate / put --expect) | web: Owner-only `/api/ratchet-rules` for the app Settings screens, only through the port CLI ([contract](modules/web/ratchet-rules-api.md)); the Windows Settings Prohibition Rules view reads, validates and saves through the shared Core `RatchetRules` client ([Windows](../windows-architecture.md)) | ratchet-rules-web-api-admi |
| X17 | Lattice CLI K1-K8 ([dfd-charts-read.md](https://github.com/kitepon/Lattice/blob/main/docs/architecture/dfd-charts-read.md), a101) | lattice: one read of all charts (name, creator, counts, trees, change token), chart naming, code-chart sync, seat commands. Detail: [lattice module](modules/lattice/README.md#bellteam---lattice-connection-target-task-a102) and P11 below | a102 |

Switch tasks that implement these arrows against the diagram: bd03 (execution, X6), bd05 (execution/conversation, X1-X3 `child-result`, `model-handoff-*` removal), bd06 (runtime, X3), bd08 (runtime, X12), bd13 (runtime, X16), bd14 (runtime, X4/X7). Until a task lands, its arrow is the target and the code keeps today's access.

## Processes, public contracts and failure ownership

Process IDs identify responsibilities, not execution order. Host composition can implement part of a module's interface without acquiring that module's business-state ownership.

| ID / owner | Public input -> output | State and failure boundary / canonical detail |
| --- | --- | --- |
| P1 integration / Molly | Authenticated HTTP/MCP -> same composed services; acceptance, saved views, closed error DTOs and SSE | Authentication, caller context, parent assembly and projection. [Integration](modules/integration/README.md), [entrypoints](entrypoints.md). Internal updates remain forbidden; an internal seat or JSON actor is not Owner authority |
| P2 conversation / N102, parent assembly / Molly | Direct/Bridge input -> durable receipt; target-lane dispatch -> saved callbacks; history/Room operations -> pages and changes | One parent direct writer, separate existing Room ownership. Receipt fsync precedes queued acceptance; unknown input is not replayed. [Durable receipt](modules/conversation/durable-receipt.md), [parent receipt connection](modules/integration/message-receipt.md), [conversation](modules/conversation/README.md) |
| P2a machine history / N102 | Seat envelopes -> ordered machine-stream history; archived prefix + live tail -> restored log | Conversation owns sequence, cursor, live appends and the format-specific restore CLI. Appends and restore share a per-file lock around replacement. Runtime invokes maintenance. [Machine history](modules/conversation/machine-stream.md#format-specific-history-restore) |
| P3 execution / Kiro; native / Elegg | Bound target input/configuration/resume/observation -> native acceptance, callbacks, tracked completion or read result | Dispatch ordering, desired settings and real execution references. Deferred settings do not block running-turn input. Screen failure is this tick's display availability, not proof of absence. [Configuration/delivery](modules/execution/configuration-delivery.md), [screen](modules/execution/screen-observation.md), [host factory](modules/execution/host-factory.md) |
| P4 members / Belorta | Profile, schedule, instruction, membership and Owner-data requests -> registry projections and saved results | Members owns registry/project writes. A copied profile is not a second authoritative registry. [Members](modules/members/README.md) |
| P5 usage / Mica; parent AI admission / execution | Settings/authentication/cards/notification requests -> stored settings, cards and provider results | Secret input owns stored sources (the 1Password source was withdrawn 2026-11-27), opaque handles, revision and availability; authorized consumers receive only a resolved value or native-use capability. P1 receives only source-free cards and connection-dependent input options. [C5 secret credentials](modules/usage/secret-credentials.md). Update candidate -> notification child -> APNs status/apns-id -> per-attempt private receipt -> paged existing notification-status GET; parent additive IPC compatibility ships before the module. [Usage](modules/usage/README.md), [update receipt contract](modules/usage/update-push.md#saved-apns-update-attempt-receipts-2026-11-08) |
| P6 memory / Biscuit | Scoped remember/search/knowledge requests -> saved records or search results | Personal/shared scope and DB writers remain memory-owned; no startup bulk-copy into another module. [Memory](modules/memory/README.md) |
| P7a common updates / Molly | Owner plan/start/read/inspection requests -> bound parent operation and runtime projections | Parent plan/step/inspection ledger is distinct from runtime job storage and adopted release selections. [Common updater jobs](modules/integration/update-jobs.md), [inspection/close](modules/integration/README.md#同install-idのinspectionと明示close入口) |
| P7b runtime / Molly, distribution / Molly (QA: Centi) | Fixed release/plan/UUID/key -> installation, stored jobs, candidate readiness, receipts and fences | Companions, installer, shared child controller and recovery retain their own versions and writers. [Runtime jobs](modules/runtime/update-jobs.md), [installer](modules/runtime/module-installer.md), [shared child lifecycle](modules/runtime/module-process.md), [distribution](modules/distribution/README.md) |
| P8 diagnostics / Signal | Allowlisted caller/restart observations -> serialized diagnostic records and closed problem projections | No inference of missing historical evidence; read/write failures remain explicit. [Diagnostics](modules/diagnostics/README.md), [restart problems](modules/diagnostics/module-restart-limit.md) |
| P9 work-graph / Black (child); facade, effects and mount / Molly | Owner `GET /api/work-graph` and `/api/work-graph/events` -> body facade -> root `refresh`/`snapshot` on the work-graph module child -> snapshot and versioned SSE change batches | Own module child, module-only exchange. The child reads providers only through parent effects inside a root call: members.registry, execution.observation (turns, queue), conversation.history (room responders), seat-clones (active clone counts, [SC6](modules/seat-clones/README.md#sc6-active-clone-count); the same counts add `activeCloneCount` to `GET /api/bots`). No persistent state; a new child is a new epoch. Edges are live Bot-to-Bot delivery processing, not task completion. [Work graph](modules/work-graph/README.md), [shared app motion spec](modules/work-graph/behavior-spec.md) |
| P11 lattice / Flora (child); facade, effects, mount and MCP registration / Molly | Owner `GET /api/lattice/charts[/:projectId[/events]]` and authenticated seat MCP `lattice {project, name?, args, input?}` -> P1 -> body lattice facade -> root `charts`/`chart`/`refresh`/`run` on the lattice module child -> chart list, snapshot and versioned SSE snapshots; run result `{exitCode, result, stdout, stderr}` | Own module child, module-only exchange. `from` is the Bot id from the seat's authentication, never a tool argument. The child alone writes D11, only through the bundled Lattice CLI (seat commands) and its chart-name file; it reads members only through the `members.list` parent effect inside a root call, and sends startable notices (Lattice 0.90.0) to the Bots waiting on them (優先接続, `todo connect priority`; old `todo wait`) only through the `messages.send` parent effect (messenger.sendmessage, the public send path), inside a root `run` or the per-generation root `deliver`; every 60 s the arming body's facade sends `nudge {projectIds}` with only the saved ON chart IDs (L13). The child intersects the IDs with existing charts after its 3-minute warm-up, reads their cards from the memo and sends ONE prompt per lane Bot with an in-progress or startable task when the `turns.read` effect does not say that Bot is working (read for all lanes first, and for that Bot again right before its send), and hands each Owner-lane task once to its chart creator Bot (`messages.send`), which files the one plain-Japanese Approval Box request; requests Lattice filed before 2026-11-14 are read, routed or cancelled through `decisions.read`/`decisions.cancel`. The Approval Box extension module (Delta, R3, 2026-11-15) calls the facade's `ownerTask` / `link` (root writes; lattice README L20): the Owner actor, confined to decision tasks `approval-box/dec-*` and linked cards, writes their chart rows; a linked card is skipped by the hand-over (there is no timed reminder since a211); the extension reads cards and edges through `facade.chart`. The Owner reads every chart's stops (`GET /api/lattice/blockers`, root `blockers`) and removes one (`POST /api/lattice/charts/:id/unblock`, root `unblock`, the only Owner write: `todo unblock` with actor `owner`). A failed read keeps the last snapshot with `degraded`; an I/O error on the charts root is 503 `LATTICE_UNAVAILABLE`, never "no charts"; nothing is cached, so the next call recovers. [Lattice](modules/lattice/README.md), [parent side](modules/runtime/lattice-child.md), [screen spec](modules/lattice/screen-spec.md) |
| P12 approval-box-extension / Delta (child, app contract, link rules); process, effects, mount and update / Molly | Owner `GET/POST /api/approvals/*` -> P1 -> body-resident handler -> root `summary`/`list`/`get`/`answer`/`hold`/`unhold`/`attachment`/`byTask`/`connection`/`connect`/`cancelConnect`/`disconnect` on the approval-box-extension module child; the engine loop calls root `refresh {since}` (~2 s with an app SSE client, 30 s otherwise); the child calls Approval Box's public API itself and reaches the parent only through the effects `lattice.ownerTask`/`lattice.link`/`lattice.chart`/`lattice.charts` (lattice facade), `members.list`, `session.get`/`put`/`erase` (mapped to usage secrets, R7). Details: [runtime/approval-box-extension-child.md](modules/runtime/approval-box-extension-child.md). The code lands in slices 2-4 of that page; until then the routes answer 404 |

The L-1 addition composes the existing P7a candidate input with P5 notification-owned saved APNs attempt receipts and P1 existing authenticated status reads. Its parent compatibility and module activation order is defined in the linked update-receipt contract; this source diff does not assert production activation.

## Delivery, history and display composition

```mermaid
flowchart TB
  E1[Authenticated client / seat / Bridge]
  P1[P1 HTTP/MCP and display projection]
  P2[P2 stable direct receipt and target lanes]
  Child[P2 conversation child / Room and history interfaces]
  P3[P3 execution and native connection]
  P4[P4 registry]
  P5[P5 settings / AI admission / cards]
  D1[(D1 direct JSONL and attachments: sole parent writer)]
  D2[(D2 Room definitions and history: existing Room writers)]
  E2[Aiterm / native]
  E1 -->|F01 actor / target / body and asset references| P1
  P1 -->|F02 validated direct intake| P2
  P2 -->|F03 fresh profile query| P4
  P4 -->|F04 profile projection or rejection| P2
  P2 -->|F05 queued receipt and asset fsync| D1
  P2 -->|F06 saved delivery ID / queued acceptance| P1
  P1 -->|F06 receipt, not AI completion| E1
  P2 -->|F07 normal ready / per-target saved-ID dispatch| P3
  P5 -->|F08 explicit AI admission result| P3
  P3 -->|F09 bound target input| E2
  E2 -->|F10 acceptance / output / actual completion| P3
  P3 -->|F11 same-ID status / words / answer callbacks| P2
  P2 -->|F12 serialized callback append| D1
  Child -->|F13 registered direct.log.append| P2
  P2 -->|F14 saved append ACK| Child
  Child -->|F15 Room save| D2
  D2 -->|F16 saved Room rows| Child
  P1 -->|F17 history query and parent card positions| Child
  D1 -->|F18 saved direct rows via existing reader| Child
  P5 -->|F19 card snapshot kept by parent| P1
  Child -->|F20 page / source-index references| P1
  P1 -->|F21 saved timeline and matching card view| E1
  P2 -->|F22 parent store change| P1
  Child -->|F23 existing child change| P1
  P1 -->|F24 topic / target IDs, not timeline body| E1
```

| Connection | Current composition and limits |
| --- | --- |
| F02-F07 receipt and execution | The parent owns one `DurableMessageReceipts` instance. A validated direct record and assets become queued only after persistence; current execution/child admission is not a prerequisite for saving that receipt. Existing onPending, available execution/conversation and explicit AI-enable events request drain; there is no new polling/retry service |
| F07 target lanes | One lane per target preserves that target's saved order and picks up later queued records. Lanes run concurrently; another target's native acceptance cannot hold all targets. The parent request cycle kicks lanes without waiting for their acceptance; close still waits the cycle, lanes, actual completions and append queue. Saved dispatching/unknown/accepted inputs are not replayed; only the existing exact not-started contract permits queued continuation |
| F11-F14 direct writer | All direct records, including child-originated records, use the sole parent writer. The child forwards append through the registered effect and receives its saved ACK; it does not create a fallback direct JSONL writer. The existing child emit and parent store watch preserve notification ownership without double-publishing the same child append. Room writers remain separate |
| F17-F21 history | The parent keeps one request's card body snapshot, sends only card id/at positions with the user's page query, then resolves returned references against that same snapshot. The current parent direct reader also serves public display where composed; it reads the same D1, not a copied ledger. See [history](modules/conversation/flow.md) and [parent page composition](modules/integration/README.md) for their distinct callers |
| F22-F24 events | Timeline notices prompt a history GET; publication and append timestamps are not proof of client rendering. The existing coalescing window is not an end-to-end latency bound. Update events use the separate scoped flow below; they do not request an all-resource timeline refresh |
| Configuration and screen | P1 also calls P3 directly for its authorized management/observation interfaces. Same-harness deferred settings stay tracked but ordinary input skips that deferred barrier; the eventual apply joins the same per-Bot acceptance chain. A screen GET performs one target `pty_read`, without `pty_list`; success, including empty success, yields online, while a call failure logs the original server error and returns offline/empty for that tick. This does not prove that the session is missing |

Direct entrypoints and error framing: [HTTP conversation](../../src/http-conversation-api.mjs), [stable receipt assembly](../../src/direct-receipt-assembly.mjs), [durable receipts](../../src/durable-message-receipts.mjs), [HTTP screen caller](../../src/http-bot-api.mjs). These links locate composition points, not a second copy of their contracts.

## Lattice process charts (P11)

```mermaid
flowchart LR
  Seat[Authenticated seat MCP]
  Apps[Owner apps: Apple / Windows / Linux]
  P1[P1 HTTP mount and MCP registration]
  F[Body lattice facade: serialized root calls, refresh timer, SSE subscribers]
  C[P11 lattice child: core, projection, CLI runner]
  P4[P4 members registry]
  D11[(D11 chart stores and chart names)]
  Settings[(BellTeam reminder switches)]
  Seat -->|LT1 lattice project, name?, args, input?; from = seat Bot id| P1
  Apps -->|LT2 GET charts / chart / events| P1
  P1 -->|LT3 run / charts / chart / subscribe| F
  F -->|LT4 root run, charts, chart, refresh| C
  C -->|LT5 members.list effect inside a root call| F
  C -->|LT10 messages.send effect: startable notice to each waiting Bot| F
  F -->|"LT19 late answer: a write answered PENDING has finished; onLate sends the seat its outcome (landed, refused, failed) as one message"| Seat
  Apps -->|LT16 GET / PUT chart reminders| P1
  P1 -->|LT17 chart reminder read / set| F
  F <-->|LT18 saved setting / enabled project IDs| Settings
  F -->|"LT11 arming body: root nudge {projectIds} every 60 s"| C
  C -->|"LT12 turns.read, claude.load and messages.send: enabled charts, one prompt per lane Bot not running; a Claude seat only while fewer than the cap (default 5) Claude seats work; unchanged cards are re-prompted at 1, 5, 15 min"| F
  Apps -->|LT13 GET blockers; POST charts/:id/unblock stopId (Owner only)| P1
  F -->|LT14 root blockers / unblock| C
  SCH[P4 body scheduler and registry removal hook] -->|LT15 facade.run: fixed 接続 verbs (condition add / resolve / remove, todo show: also read before each connected run, a done or retired task removes the schedule) as the schedule owner Bot| F
  F -->|LT6 bots.listForClient| P4
  C <-->|LT7 Lattice CLI only: seat commands, charts list/source, display read --open (K3, v2 carries next_ready), display history (K10, on demand), todo status (readiness fallback for a Lattice before 0.114.0, K9), chart set, chart repo (K1-K9)| D11
  C -->|LT8 run result, chart list, snapshot with name/createdBy/degraded| F
  F -->|LT9 tool result; JSON; SSE snapshot on version change| P1
```

Since a102 (Owner 2026-11-14): LT7 is the Lattice product's contracted CLI only ([K1-K8](modules/lattice/README.md#bellteam---lattice-connection-task-a102)); D11 is Lattice's own store, which BellTeam never reads or writes directly; the chart name and creator live in Lattice (K4) and BellTeam owns the Owner-lane filing record and the reminder settings (L25). LT15 (a164) is the only way a BellTeam schedule reaches Lattice: the scheduler, the registry removal hook, the members effect `schedules.connectionRemoved` and the add-after-save wrapper of `facade.bots.setSchedule` (members-assembly) call the facade, never the members module ([README L21](modules/lattice/README.md)). Deploy the [compatible body and child before the arming body](modules/lattice/README.md#reminder-rollout-order). LT1-LT9 compose the [lattice module contract](modules/lattice/README.md) with the [parent side](modules/runtime/lattice-child.md); neither is redrawn here. Screens show the chart name (fallback 「作った人の工程表」 / 名前のない工程表), never `projectId`.

## Startup, restart/resume and child loss

| Flow | Source of state -> public action/result | Failure and ownership |
| --- | --- | --- |
| Cold body startup | Adopted release selections and same business stores -> existing parent assembly -> controller start -> ready producers | Runtime launches the selected code; initialized source and persisted selection are distinct. [Runtime module start](modules/runtime/module-start.md), [integration](modules/integration/README.md) |
| Actual prior-active reference | P3 accepted/observed native work -> D9 execution-owned active-only reference -> cold startup consumes once -> supported promptless `require_existing_resume` -> existing conversation and one authorized gap-summary path | No saved task body replay, fresh fallback or launch for idle/missing/unsupported references. Corrupt activity prevents automatic reconnect, not ordinary application startup. Hot handoff carries references and does not repeat cold resume. [Restart/resume](modules/execution/restart-resume.md), [distribution contract](modules/distribution/restart-resume.md) |
| Child loss and replacement | Current child's pending calls -> recorded unknown outcomes; observed writer death -> shared selected-source recovery -> current child | Old native/completion references remain facts, not a new-operation or recovery lock. Planned exchange still ends the actual writer before replacement. Shared cancellable backoff resumes a retained generation or restores selected code; it never replays the failed business request. [Current lifecycle](modules/runtime/module-process.md), [conversation process](modules/conversation/process.md) |
| Configuration after readiness | Saved desired settings and configuration epochs -> same execution controller -> actual apply/receipt; available events -> existing direct pending drain | Desired save, actual apply, ready, dispatch acceptance and business completion remain different results. Repeated lifecycle resume ACK may acknowledge the same already-running engine without restarting producers. [Configuration/delivery](modules/execution/configuration-delivery.md), [host factory](modules/execution/host-factory.md) |
| Request arrival during a shared child exchange | Unadmitted request -> up to 5 s of shared controller admission wait -> usable generation once, or existing 503 / not_accepted -> caller retry | The old generation drains its accepted work independently. Per-exchange timing logs carry only the component and elapsed stage timings. [Shared controller](modules/runtime/module-process.md#requests-between-children-wait-instead-of-503-2026-11-08-molly-epinel-runtime--kiro-execution-ok). |
| Repeated child restarts | Actual runtime attempt/window observations -> P8 diagnostic writer -> open/resolved problem -> P7a inventory -> P1 update view | Problems expose stored evidence, not a stop/restart policy. An unavailable/read failure cannot be fabricated as a healthy record. [Restart limit](modules/diagnostics/module-restart-limit.md) |

## Update jobs, inspection and scoped update events

```mermaid
flowchart LR
  E1[Owner update UI / authenticated public request]
  P1[P1 authorized update API / projection]
  P7a[P7a common plan and operation executor]
  D7b[(D7b parent plan / step / inspection ledger)]
  P7b[P7b runtime companion public client]
  D7c[(D7c runtime jobs / install receipts / fences)]
  Controller[Owning module controller / real candidate probe]
  P8[P8 diagnostic problem projection]
  E1 -->|U01 plan / start / explicit inspect or close| P1
  P1 -->|U02 bound action / UUID / idempotency key| P7a
  P7a -->|U03 parent bindings / receipts / terminal report intents| D7b
  D7b -->|U04 saved operation and inspection| P7a
  P7a -->|U05 admit each step / install / job read / bound reconciliation| P7b
  P7b -->|U06 atomic runtime records| D7c
  D7c -->|U07 stored job / receipt / fence or read error| P7b
  P7b -->|U08 same-ID runtime result| P7a
  P7a -->|U09 prepared target / activate| Controller
  Controller -->|U10 actual public-interface readiness or failure| P7a
  P7a -->|U11 swapping / ready / failed report| P7b
  P7a -->|U12 saved operation / jobs or explicit read error| P1
  P8 -->|U13 closed open/resolved restart problems| P1
  P1 -->|U14 GET inventory / operation / saved reconciliation| E1
  P7a -->|U15 saved change or operation completion| P1
  P1 -->|U16 changed jobs/error or settled operation, topics updates, all false| E1
```

| Connection | Public boundary, persistence and failure |
| --- | --- |
| U01-U08 admission | A plan preview admits no job. Start returns 202 only after every step's runtime admission and parent receipt are saved. Partial admission is `admission:pending`, not a seventh job state. Same bound key/plan retains its IDs. Six stored states are queued/downloading/verifying/swapping/ready/failed; legacy unknown operations retain their historical representation |
| U05 fixed release installation | The shared fixed installer waits for private-root SH and component install EX rather than refusing busy. Locks protect private-tree overwrite and live staging/publication; owner FD close on completion/error/process exit releases them and automatically admits the waiter. A transaction marker alone is ignored and preserved. Signature/hash and immutable publication remain unchanged. [Installer function/state/DFD](modules/runtime/web-gateway-release.md#installer-wait-and-maintenance-marker-correction-2026-11-08) |
| U09-U12 activation/readiness | The owning controller prepares/activates and completes its real public-interface probe before ready. Runtime stores its job; common stores parent bindings/report intent. A stored terminal report may be acknowledged idempotently without repeating activation. Reader errors remain explicit; no synthetic success or job state fills missing storage |
| Inspection versus saved read | Reconciliation GET returns only the saved parent inspection/resolution. Explicit inspect POST calls runtime inspection and persists its receipt in D7c and D7b: it is effectful. Current body exposes the existing public Owner route; an internal seat, schedule, actor JSON or historic decision is not an Owner grant. [Common inspection/close](modules/integration/README.md#同install-idのinspectionと明示close入口), [runtime inspection](modules/runtime/module-installer.md#元install-idの追補照合明示解決) |
| Explicit close (A+B delta) | The executor-local ledger/exchange owner excludes active original work and checks the exact original, apply-not-issued, claim, fresh Owner authorization, current and catalog bindings before a new durable claim. Runtime owns the actual original worker, storage, predecessor/successor and fence checks; a matching fence and parent completion converge the same claim. Retained intent uses readFence only, with no new finalize, admit, work or read reconciliation. No global application mutex or native/writer drain is added; normal Bot reception remains available. [Common close contract](modules/integration/update-jobs.md#close-only-function-and-data-flow-delta) |
| U13 restart problem | Runtime owns attempt/healthy-window observation; diagnostics owns serialized problem state. Common forwards the closed `problems[]` projection. Missing save/read evidence is not invented; diagnostic/private log storage is not exposed as an arbitrary update API |
| U14 Web runtime opt-in | Web reads `/api/updates?runtime=1` on its existing triggers and displays the four runtime rows plus stored `kind:runtime` jobs. Single-component plan/start use existing routes; impact is no container restart, application is next launch, with no runtime rollback control. Common P7a/runtime own selection and jobs; Web owns display cache only. Web contract, [runtime slice D](modules/runtime/runtime-updates.md#inventory-plan-and-start-slice-d) |
| U14 Web component status | Optional `components[].status` + the same jobs/operation records from common -> Web card overview: per-part card (icon, name, version name, colored badge 最新/更新あり/更新中+step/失敗/要対応, last-updated JST, one 更新 action only where possible), summary header and a plain-words failure banner. The server line, versions, codes, job/request IDs remain in 詳細; absent or malformed optional status falls back per row to comparison/job records without rejecting inventory or blocking plan/start. Latest-job selection and wording belong to common; Web derives badge/progress presentation only. Web display contract |
| U15-U16 update events | Only saved changes and operation completion invalidate the update view. Read-only inventory refresh does not notify. The existing publisher coalesces reads, retains a pending invalidation and drops identical jobs/error bodies except for actual module-work settlement after active is cleared and the exchange reservation is released. That internal completion hint forces one inventory invalidation without changing the public event shape. Events are scoped to updates with `all:false`, not a global refresh. Web/Apple re-read the inventory; Apple runs that side refresh independently of receiving timeline events. [Common jobs/events](modules/integration/update-jobs.md), [Web updates](modules/web/README.md), [Apple sync](modules/apple/state-and-sync.md) |

## State ownership and physical write boundaries

State IDs below identify existing stores; they introduce no new persistence. Relative `root` is the existing composed data root, not a guessed host mount. A controller's memory state and its durable adoption ACK are not interchangeable.

| Store | Authoritative owner / physical writer | Readers and public return path |
| --- | --- | --- |
| D1 direct messages, delivery status, interim output and asset references | Conversation/N102 business contract; **single parent DurableMessageReceipts writer**, with child `direct.log.append` forwarded into that queue. Attachment fsync uses existing Assets | Same ConversationStore reader, direct receipt drain, current history/display composition; callbacks stay bound to original IDs |
| D2 Room definitions/history | Existing RoomRegistry/RoomMessenger writers under conversation ownership | Room access/history and members membership cleanup use their public interfaces; no parent-direct-writer ownership is inferred for Room internals |
| D3a configuration intent/receipt audit | Execution's ConfigurationIntents and request handling | Per-Bot execution/configuration read; desired profile is D4 and receipt is not an admission lock |
| D3b adopted release selections | Each controller's existing durable adoption callback/store; execution uses `state/execution-release.json` | Parent startup/controller selection and current/previous display. No selection file is copied into the update ledger or changed by merely loading a newer body |
| D4 Bot/profile/schedule/project instructions | Members registry and ProjectFiles | Fresh member/profile projection to conversation, execution and public views; schedule claim/dispatch uses the members/scheduler contract |
| D5 settings, questions, secret requests and AI-control state (a485: also `state/login-home.json`, the home part's owner/sessions/addresses document, written only by the usage child; the body keeps the never-removed `state/login-enforced` marker and a projection of the session-hash set) | Owning usage services; parent AI-control writer remains separately owned | Authorized settings/auth/card consumers; private secret-sources, secret-credentials and parent-native credential records and current-selection tombstones stay with usage. Owner terminal cards have no Bot requester, retain terminal/purpose, and correlate completion by requestId. P1 receives appropriate display projections; credential authority is captured by the parent, never inferred from a handle or context DTO |
| D6 memory/knowledge | Memory's existing scoped DB and knowledge writers | Scoped public read/search through its facade; runtime process/proxy does not acquire memory business ownership |
| D7a verified release assets | Existing runtime/distribution installation paths | Owning release loaders/controllers validate manifest, selected code and compatibility; material availability is not adoption or runtime readiness |
| D7b common update ledger | `createModuleUpdateExecutor` serialized atomic save in `state/update-ledger/ledger.json`; all mutating publicJobs, report flush and interrupted-read reconciliation saves share the executor-local owner with close | Common plan/operation/inspection/readback and terminal-report reconciliation; no direct mutation of runtime jobs |
| D7c runtime jobs and install receipts/fences | Updater companion's own atomic storage/installer writer | Existing body clients -> common projection; saved companion source/binding and actual disk error remain visible, separate from parent code version |
| D8 diagnostics and restart-limit problem records | Diagnostics/Signal serialized writer | Closed diagnostic/problem projection; historical missing fields are not reconstructed |
| D9 active-only restart references | Execution writer, `state/execution-activity.json` | Cold resume selection and hot handoff; consumed references are not a new queued-input store |
| D11 Lattice chart stores, names and creators (Lattice's own, under `LATTICE_CHARTS_ROOT=/srv/bellteam/state/lattice`; Lattice HOME `/srv/bellteam/state/lattice-home/`) and BellTeam's Owner-lane filing record (`/srv/bellteam/state/lattice-module/owner-decisions.json`) | P11 lattice child: Lattice writes its store only through its CLI (K1-K8, a102); the child writes only its own record | P11 `charts list` / `charts source` / `todo display read --open` + `todo status` (and, only when an app opens 過去ログ, `todo display history`: the closed trees' cards, one page) (`next_ready`: the only source of a card being startable) -> projection -> P1 chart list/snapshot (display name, never the project id, on screens). Not copied into another store |

## 親execution境界の詳細対応

This existing anchor is retained for its callers. The overall boundaries are P1/P3 for authenticated management, P3/P2 for delivery-anchor/history reads, P3/E2 for native control/receipt and P3/D3a-D3b for intent/adoption state. Their single detailed contracts remain [integration model handoff](modules/integration/model-handoff.md), [execution consumer](modules/execution/model-handoff.md) and [host factory](modules/execution/host-factory.md). The named `9fcc` case in those documents is a historical compatibility explanation, not a declaration that all native handoff stages or every selected module have completed.

## MH04–MH06 read-window修理のデータ寿命

This existing anchor is retained for catalog/consumer references. A caller's deadline stops its own wait and rejects late preparation; the original read's authorization and actual completion remain tracked until real termination. Parent card/history context, native lease identity and opaque host callbacks are not replaced by serialized promises. See the [execution wait/completion contract](modules/execution/model-handoff.md) and [integration binding](modules/integration/model-handoff.md) for the exact supported fields and remaining limits; this overall composition introduces no cancellation RPC or new handoff schema.

## Proposed remote terminal seats (P0)

Terminal seats also receive the container's user-global MCP servers of their harness through the same seat listener (`/api/seat-mcp/user/<name>`); the tools run in the container as the seat user and credentials stay there: [remote-user-tools.md](modules/execution/remote-user-tools.md).

Canonical owner: [terminals / Crust](modules/terminals/README.md), public dependency descriptor [module.json](modules/terminals/module.json). This is the new P10 responsibility, not an implementation claim. Trony adopted contracts C1-C9 in the owner document; their remote extensions and incoming consumer edges remain unimplemented. Other owners update their own descriptors/diagrams as they implement them. The generated function map indexes terminals' proposed outgoing dependencies only.

```mermaid
flowchart LR
  App[Authorized app / API / MCP]
  P1[P1 common entry / LAN seat authentication]
  P4[P4 members: terminalId, derived projectRoot, launch instructions]
  P5[P5 Mika: secret input and resolution]
  P3[P3 execution: identity, lifecycle, account slots, pending delivery]
  P10[P10 terminals: registry / reachability / launch target / sudo]
  D10[(D10 proposed terminal metadata / nonsecret sudo receipts)]
  Native[Aiterm remote PTY adapter / Elegg]
  Seat[Remote Mac Claude seat, initial cwd = member projectRoot]
  Stores[Server member files / P6 memory / Throughline context]
  SeatDocs["terminal workspaceRoot/bots/bot-id/docs/"]
  P2[P2 existing history writer / P3 current-work projection]
  App -->|RT01 target and opaque credential handles| P1
  P1 -->|RT02 authorized registry mutation / saved result| P10
  P10 <-->|RT03 terminal metadata and nonsecret use receipts| D10
  App -->|RT04 stored secret input| P5
  P4 -->|RT05 member binding and launch-time instructions| P3
  P4 <-->|RT30 workspace lookup, provisioning and rebind docs sync receipts| P10
  P3 -->|RT06 terminal target request, target + cwd + accountOwner returned| P10
  P10 -->|RT07 opaque SSH/sudo handle and purpose| P5
  P5 -->|RT08 private resolved credential channel| P10
  P10 <-->|RT09 target trust / availability probe / C8 upkeep| Native
  P3 -->|RT10 agent_launch with terminal target + cwd, then session_id calls like a local seat| Native
  Native <-->|RT11 PTY, process and completion events| Seat
  Seat -->|RT12 seat MCP over the SSH reverse forward, terminal 127.0.0.1:P stable per terminal| P1
  P1 <-->|RT13 server member files and memory/context| Stores
  Seat <-->|RT13 own docs through terminal filesystem| SeatDocs
  Native -->|RT14 bound transcript / turn / limit observations| P3
  P3 -->|RT15 existing callbacks and work projection| P2
  P10 -->|RT16 target availability / reconnect-ready event| P3
  P3 -->|RT17 bound sudo request, no approval wait| P10
  App -->|RT18 Apple app on that Mac / Windows app on that PC: host-key SHA256 read locally, Owner session| P10
  P10 -->|RT19 trust-confirm on equal scan, first-use scan when no trust is held / authorize-key with one-time password on stdin / provision| Native
  P5 -->|RT20 one-time terminal login password, consumed once, never stored| P10
  P4 -->|RT21 member folder inspect / create on that terminal| P10
  App -->|RT22 member editor folder picker: list a terminal folder's subfolders, create one| P10
  P10 -->|RT23 terminal list: each terminal's lastCheck reachable/reason/checkedAt, null = unchecked| App
  P10 -->|RT25 (target, a532b4) terminals owns host trust files, the credential agent and the forward ids; Aiterm only drives the machine: remote + ssh options, ensure_forward -> P, tools by session| Native
  P10 -->|RT26 (stage 2) aiterm-remote export of public host-key lines once per trust revision; key bytes also to a per-terminal ssh-agent through ssh-add stdin; Aiterm's store stays live| Native
  P10 -->|RT27 (stage 5) check, C8 and folder commands as aiterm-remote probe/command CLIs over the pinned ssh (known_hosts file, agent socket) for a terminal switched to maintainInput remote; binding path otherwise| Native
  P10 -->|RT28 resolveAuthTarget: pinned remote + os + accountOwner + Aiterm version, or a fixed reason, to usage's harness-auth effect| P5
  Workspace[workspace panel backend] -->|RT32 runNodeOnTerminal: the member's terminal, folder and Node program; exit code and output| P10
```

| Flow / ownership | Proposed data, storage and failure boundary |
| --- | --- |
| RT01-RT04 registry and secrets | P10 alone writes D10: `<stateRoot>/terminals.json` with host/user/port/OS, target account domain, trusted host identity/revision and opaque SSH/sudo handles. P5 owns the actual stored-value source and resolver (no 1Password source since 2026-11-27; an old reference record stays unavailable until the secret is entered again). Values never enter D10, registry JSON, argv, transcripts or logs. Registry save failure preserves prior state and reports the real failure |
| RT05-RT11 launch | P4 owns member terminalId/projectRoot and launch instruction content. P3 selects the account slot or temporary provider within the terminal owner's account domain. [The execution account policy](modules/execution/harness-accounts.md#temporary-codex-seat) maps confirmed dual Claude limits to a temporary Codex session and restores the configured Claude launch when the limits clear. P10 hands P3 the terminal target; Aiterm (Elegg) alone opens the SSH connection at launch (ONE launch path, Trony 2026-11-09). P10 opens a transient process only to probe reachability and run C8. Initial process cwd is projectRoot so the folder's rules load; BellTeam instructions/MCP options arrive at launch without writing the user's repository or home. Invalid cwd/target has no substitute target or directory. Later RT10 calls bind by session inside Aiterm; there is no second launch path |
| RT12-RT13 direct MCP and documents | Remote seat talks directly to P1 through Elegg's SSH reverse forward to Molly's container-loopback ingress (no LAN listener), with Molly's trusted binding of existing seat identity to member/terminal/folder. Existing seat authority remains distinct from Owner authority. The remote seat uses its terminal filesystem for its own docs under `workspaceRoot/bots/<bot-id>/docs/`. The member-scoped MCP interface reaches the server copy for recovery and `AGENTS.local.md`. Memory/knowledge stay in P6 and handoff in its existing context provider. |
| RT14-RT16 messages, history and recovery | Existing saved delivery IDs remain pending while the terminal sleeps. Non-AI availability observation resumes the existing P3/P2 drain when the terminal returns. Native capture/cursor/completion/limit events feed existing conversation history/current-work through P3, preserving existing writer ownership. Catch-up must not duplicate history or resend already delivered input. P10 owns no message queue or transcript store. A network/read failure is an observation, never proof of a vanished seat or an unknown-outcome lock |
| RT17 sudo and account domain | P10 resolves the optional sudo handle only for a bound requested use; no approval wait; every use gets a nonsecret receipt in `<stateRoot>/terminal-sudo.jsonl` (D10). Ordinary work does not require sudo. P3/P5 must keep product Owner Claude credentials off non-Owner terminals and support the terminal owner's own 1st/2nd accounts; limit switch creates a fresh seat on the same terminal/folder |
| Target protections and exits | The [P10 state diagram](modules/terminals/README.md#state-and-required-protections) names secret exposure, privilege escalation and wrong-target protection. Credential/channel revision or secret-source availability (such as 1Password becoming reachable again) re-evaluates credential-bearing work; a target mismatch is shown to the Owner in plain words with a concrete corrective action that creates an authoritative target/member/trust revision (such as confirming the new host key), which rebinds a desired launch; ordinary work continues without sudo; actual availability events reconnect. No sticky manual unlock or new approval gate |
| RT18-RT21 self-service registration | The Owner registers and assigns with screens only ([terminals self-service](modules/terminals/README.md#self-service-registration-and-assignment-trony-request-2026-11-10-design)). Host trust comes from the Apple app on that Mac (or the Windows app on that PC) over the Owner session, and Aiterm writes it only when its own scan is equal. A missing key authorization is fixed by a one-time password that P5 hands over once and Aiterm uses only against the trusted host. The remote Aiterm side is provisioned without user steps, and before each launch it is brought to the container's Aiterm version when older, in the background so the launch never waits (the seat starts on the Aiterm the terminal has; the next launch has the new one) ([terminals](modules/terminals/README.md#keep-the-terminals-aiterm-at-the-containers-version-trony-ruling-2026-11-19)). P4 checks or creates the member folder through P10 on save. No secret reaches D10, a screen or chat |
| RT22 folder picker | The member editor chooses the terminal folder from a listing ([terminals folder picker](modules/terminals/README.md#folder-picker-s6-owner-request-2026-11-10-094x-jst-design)); P10 reads it through Aiterm `list_dirs` in a transient process and writes nothing. An unreachable terminal is a reason shown on the picker. Creation reuses RT21's create |
| RT23 last check on the list | Web/Apple settings show each terminal's state without a press (Trony, Owner order 11/11). P10 keeps the last check per terminal in memory and returns it as `lastCheck` on list/get ([terminals last check](modules/terminals/README.md#last-check-on-the-list-trony-request-2026-11-11)). P10 checks each terminal once on its own at start and after each registry change; any successful open of the terminal (launch upkeep, folder) also records it; a failed check is re-checked by the non-AI observer (30 s doubling to 5 min) until it reaches the terminal. No AI wake. A restart or a registry change shows unchecked until that check ends |
| RT26 run on the Bot's own terminal | usage's `use_secret` for a Bot with a `terminalId` calls P10 `connection.runOnTerminalStdin` ([terminals](modules/terminals/README.md#run-on-the-bots-own-terminal-secret-on-stdin-owner-approved-option-a-2026-12-03-jst-tronie-remote-use-secret)); P10 checks the terminal is the one members holds for that Bot (read only), then one `ssh` on the pinned known_hosts and the module agent runs the command in the Bot's project folder; the value is that process's stdin only (never argv, env, file, log) |
| RT28 pinned remote for harness auth | usage's `/api/harness-auth?terminalId=` parent effect (Owner session) calls P10 `connection.resolveAuthTarget({terminalId})` ([terminals](modules/terminals/README.md#resolve-the-pinned-remote-for-harness-auth-owner-approved-2026-12-07-jst)); P10 returns `{remote, os, accountOwner, revision, aitermVersion}` (remote = the pinned known_hosts + module agent socket + `strict_host_key`, never key bytes) after one `aiterm-remote probe`, or a fixed `{reason}`; usage passes `remote` unchanged to Aiterm `agent_auth(remote=...)` and reads auth status only from it (C8 is unchanged and never feeds Settings) |
| RT32 workspace files on the Bot's own terminal | workspace calls P10 `connection.runNodeOnTerminal` ([terminals](modules/terminals/README.md#workspace-file-operations-on-the-bots-terminal-connectionrunnodeonterminal-w1-2026-12-30)) with its own Node program; P10 checks the Bot's terminal and folder, runs `node -` over the pinned ssh and answers exit code and output. No store |
| RT31 workspace save check and docs/ transfer (h01) | `core.save` refuses a changed `workspaceRoot` that is inside a Git work tree (or a file) with 409 before writing; `core.docs.sync({botId, from, to})` moves a Bot's `docs/` container <-> terminal and terminal -> terminal, bounded and non-destructive (missing files added, differing files reported and kept, nothing deleted), through the pinned ssh with one `node -e` script, no Aiterm change; `core.project.writeInstructions({terminalId, botId, body})` replaces `<workspaceRoot>/bots/<botId>/AGENTS.md` the same way (Members effect `terminals.project.writeInstructions`, same workspace/Git guard and pin; body bytes only on the ssh stdin) ([terminals](modules/terminals/README.md#save-time-workspaceroot-check-and-docs-transfer-remote-seat-workspace-hardening-h01)) |
| RT29 answers in the caller's language | P10's Owner HTTP restores every Japanese `action` text and the secret-request labels in the caller's `Accept-Language` from its own catalogs (`src/terminals/messages/<locale>.json`, 43 locales; Japanese is the source and the default); no new data store or port, same responses ([terminals](modules/terminals/README.md#user-facing-text-in-the-callers-language-owner-ruling-2026-12-09-jst-no-untranslated-japanese-in-server-answers)) |
| RT30 terminal `workspaceRoot` and container-mirrored Bot layout (Owner ruling 2026-12-09 19:14 JST) | P10 owns per-terminal `workspaceRoot` in `<stateRoot>/terminals.json` (user-configurable in Terminal settings across Web, Apple, Windows, Linux and Android via RT21/RT22 folder picker; OS defaults: macOS `/Users/<user>/BellTeam`, Linux `/home/<user>/BellTeam`, Windows `C:\Users\<user>\BellTeam`). Under `<workspaceRoot>`, BellTeam mirrors `/srv/bellteam/`: `<workspaceRoot>/bots/<bot-id>/` (`docs/`, `work/`, `environment/`, `assets/character-sheet/`, seat skills; provisioned via existing generic `path_status` + `make_dir`, no `aiterm-mcp` changes or empty `git init`) and `<workspaceRoot>/shared/`. `workspaceRoot` inside an existing Git working tree (`.git` at or above `workspaceRoot`) is rejected so Bot folders never nest inside a code checkout. Terminals answers it through `core.workspace({terminalId, botId?})` (HTTP `POST /api/terminals/:id/workspace`): reason `FOLDER_INSIDE_GIT_REPO`, or the idempotent `bots/<botId>` layout as `botDir`. Members bind by `terminalId` alone (member editors drop per-Bot folder fields), while P4 derives and projects `projectRoot = <workspaceRoot>/bots/<bot-id>` (absorbing legacy `projectRoot`/`createFolder` inputs from released clients). Remote seats read/write `./docs/` directly on their terminal without server `docs/` listing in `launchContext`; `AGENTS.local.md` and `command` schedules remain on `main-server` ([terminals](modules/terminals/README.md#terminal-workspace-root-and-container-mirrored-bot-layout-owner-ruling-2026-12-09-1914-jst), [members remote-seat](modules/members/remote-seat.md)) |
| RT30 rebind docs | P4 commits the new Bot binding and pending old endpoints together. The leased Terminals effect copies missing files to the bound destination and returns a closed receipt. On failure the intent persists for the next startup of that Bot. Conflicting destination copies and all source files are preserved. |
| RT25 terminals on Aiterm's generic remote surface (target, a532b4 stage 0) | Today Aiterm holds the binding registry, trust and credential agent, the seat URL rewrite and the BellTeam wording; the target moves them to P10 and leaves Aiterm the SSH transport, the forward keeper (`ensure_forward` returns P and ready_at), tools by session and the install steps ([terminals on the generic remote surface](modules/terminals/README.md#terminals-on-aiterms-generic-remote-surface-tronie-ruling-a532-task-a532b4-stage-0-design-2026-11-23)). RT09-RT12 and RT19 keep their meaning; each terminal switches from the `terminal` input to `remote` one at a time and can fall back. No behaviour changes in stage 0 |
| RT26 stage 2: host trust copy and per-terminal agent | P10 stores `terminal.trustCopy` (public host-key lines, alias, fingerprints, Aiterm's trust revision) read through `aiterm-remote export --ref R` at the C8 open that sees a new revision, and starts one ssh-agent per terminal (UID1000, socket under /tmp) that receives the key from Mika's callback on `ssh-add` stdin next to the existing credential-load ([terminals stage 2](modules/terminals/README.md#stage-2-host-trust-copy-and-the-per-terminal-credential-agent-tronie-go-2026-11-23-design)). Nothing a seat uses changes; a failure leaves Aiterm's store the live path and the next open retries |
| RT27 stage 5: check, C8 and folder commands on the pinned-ssh CLIs | For a terminal whose `maintainInput` is `remote` and whose conditions hold (container Aiterm >= 0.70.113, trust copy current, key in the per-terminal agent, known_hosts file), P10 runs `aiterm-remote probe` and `command` (Aiterm R31) instead of opening the binding; the session shape, codes and evidence are the binding path's, plus `maintenance.maintain`. Per terminal, per call fallback to the binding path ([terminals stage 5](modules/terminals/README.md#stage-5-check-c8-and-folder-commands-on-the-pinned-ssh-clis-elegg-r31-aiterm-mcp-07011-2-design-2026-11-23)). `provision` and `authorize-key` stay on the binding until stage 5b |
| CLI upkeep | C8 requires each terminal CLI (all four harnesses since Antigravity's removal, a353; five on 2026-11-10) to follow official latest without pinning, with native setup/update at fresh launch and non-AI maintenance. Do not replace a running executable. Report update failure, preserve installed CLI and pending work. Crust leads terminal maintenance (run by `connection.target` before every harness's launch; a logged-out CLI is not started: Aiterm's launch preflight for claude-code/cursor-cli, C8 `cli_auth_status` for codex-cli/grok-cli), Elegg provides transport, and Centi owns product testing; `antigravity-machine` on a switched terminal runs no CLI command (C8 skipped, loggedIn null) and gets the pinned remote input + forward id from the open itself, strict host key, existing Aiterm floors; this diagram claims neither the remote updater nor acceptance checks already exist |

P1 first usable path is the Owner's Mac, existing key, no sudo, API/MCP configuration; P2 adds Web/Apple UI; P3 completes remote per-model account switching, sudo and non-Owner terminals/product testing. Ziz is rebuilt after all four Owner completion conditions are met, including remote account switching. Required C1-C9 include Belorta's field/instruction revisions, Kiro's lifecycle/account/seat identity, Elegg's private remote PTY, Molly's LAN MCP/runtime composition, Mika's 1Password resolution, remote docs/memory access, transcript catch-up and latest CLI maintenance. Trony adopted them; this docs-only diff changes no peer's implementation or private state.

## Proposed read-only fork inquiry

Canonical owner: [conversation / N102, fork inquiry](modules/conversation/fork-inquiry.md). Design from the Owner-agreed spec of 2026-11-10 JST, adopted in #949. Conversation's side of F1–F3, F6 and F7 is implemented in source; F4/F5, fork-seat listing and client/work-graph/Throughline parts follow from their owners, and the feature becomes usable only when execution's `fork` port exists. No existing edge changes. Module descriptors change with each owner's implementation.

```mermaid
flowchart LR
  A[Asker Bot main or fork seat] -->|F1 ask_readonly target/message| P1[P1 seat MCP: all tools; fork calls carry askerSeat]
  P1 -->|F2 fork inquiry| P2[P2 conversation: shared prepareDirect, target history rows seat=fork]
  P2 -->|F3 receipt running/delivery_id/fork_id| A
  P2 -->|F4 forkInquiry, no main queue| P3[P3 execution: fork lifecycle from latest main session]
  P3 -->|F5 read-only fork launch| N[Aiterm native fork, local/remote]
  P3 -->|F6 status/interim/answer/turn-end| P2
  P2 -->|F7 relay answer or FORK_FAILED via existing notify, main asker| A
  P2 -->|F8 answer or FORK_FAILED as the tool result, fork asker| A
  O[Owner message] -->|unchanged: always main seat, never forked or counted as load| P3
```

Remote forks launch like local ones; until Elegg 0.70.5 + Kiro #946 are live their in-turn words are missing exactly like a remote main seat's, and the answer still arrives. A failure after receipt reaches the asker as one `FORK_FAILED` message on F7, or as the tool result on F8 when the asker is itself a fork. A fork's `sendmessage` keeps today's edges, labelled `from_seat` fork. In the module child assembly F2/F4/F6 cross the conversation facade (root `fork.ask`), `ConversationNative` (effect `execution.fork`) and the parent channel as a registered delivery, like `notify`; owners and contracts in [child boundary B1–B8](modules/conversation/fork-inquiry.md#module-child-boundary-production-defect-2026-11-11). The only refusal is `FORK_UNAVAILABLE{readonly_unenforceable}`. No fallback into the main queue.

## Proposed seat clones (seat-clones)

**Unimplemented target.** Ports, state machine and failure contracts are canonical in [seat-clones](modules/seat-clones/README.md); clone lifecycle, `taskKey` leases and fold manifests have one writer, the `seat-clones` child (`state.json`).

```mermaid
flowchart LR
  LAT[lattice] -->|SC1 held keys, then demand tasks + nudge prompt / spawned| SC[seat-clones]
  SC -->|SC1b task state| LAT
  LAT -->|SC3 lease: leaseOf / bind / confirm / unbind| SC
  SC -->|SC2 run, send, status, stop| EXE[execution / gemini-web]
  EXE -->|SC4c turn events| SC
  SC -->|main turn state read| EXE
  INT[integration seat entrances] -->|SC3 session resolve| SC
  CONV[conversation] -->|SC4a route, active list| SC
  SC -->|SC4b fold handoff, release| CONV
  CONV -->|clone delivery| EXE
  SC -->|clone turn labels| TL[Throughline]
  SC -->|SC6 active counts, read-only| VIEW[work-graph, GET /api/bots, /api/events]
```

## Coverage, inherited verification and concrete limits

The composed owner contracts above cover the requested post-9fcc connections at body1731 plus the accepted A+B close-only delta in this diff. Existing author verification for per-target receipts, restart/resume/shared lifecycle, job/inspection/reporting, scoped updates, deferred input and target-only screen read is inherited; no internal source audit or successful test group was repeated for this documentation. The generated function map and module descriptors remain unchanged. This revision checks its own links and flow/store ownership, not runtime success.

One concrete operational mismatch remains **Q-1**, owned by runtime/Epinel and Root's separate decision: the saved original install's worker-termination receipt binds source421d, while the selected installer companion configuration binds ecfc. If that bridge remains current, a new inspection can persist `HOST_MODULE_INSPECTION_UNCONFIRMED`; the saved inspection's old runtime-current binding is not a fresh proof. The new body, a saved GET, this diagram and an inherited successful lab update cannot resolve that source-bound receipt or authorize a new close. Runtime A now implements a separately published immutable current-bound successor, minted only by an explicit authorized inspection; finalize and read paths only validate an existing successor. Common B retains the same original-ID claim and public authentication/receipt connection. Matching body and installer source S still require a separate operational decision and supported image-only body plus generated companion adoption; full install.sh/Switch compatibility is not claimed. Production module-only updating is therefore still incomplete. No general old-operation/J/Host work or reconciliation is authorized by this revision.

External/native/provider internals, every endpoint's internal algorithm, arbitrary selected-release compatibility and every Room/image path are outside this overall-level reconciliation. Their owner links are the coverage boundary, not unresolved ownership. The overall composition adds no runtime layer or store. The A+B source changes and two scoped author checks ship in this diff; A verification is inherited without rerun. Natural image creation and Centi supply follow normal main. No production inspection/close/replacement, extra product gate or claim that all internals are verified follows from source completion.
