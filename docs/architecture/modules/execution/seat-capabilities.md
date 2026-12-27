# Execution seat capabilities contract (`cm-t3-capabilities-kiro`)

Owner: Kiro (execution). Read-only normalizer module: `src/execution-seat-capabilities.mjs`. Fixtures: `test/execution-seat-capabilities.test.mjs`.

This document defines the additive, read-only seat capabilities contract produced inside the execution module from observed seat evidence and resident Aiterm MCP schema evidence. It intentionally excludes HTTP assembly (Molly), timeline projection (N102), action dispatch, and client UI.

## Function and data-flow diagram

```mermaid
flowchart LR
  Seam["transport.seatCapabilities(bot)"] --> Lease["Pin native generation"]
  Lease --> Bind["Binding<br/>session_id, launch_id, generation"]
  Lease --> Obs
  Lease --> Tools
  Bind --> Norm["normalizeSeatCapabilities<br/>evaluate observed harness and resident schema"]
  Obs["Seat evidence<br/>pty_observe.structuredContent<br/>schema: aiterm.pty-observe-result.v1"] --> Norm
  Tools["Runtime evidence<br/>selected resident MCP tools/list<br/>(tool names + inputSchema, explicit generation, scope=resident)"] --> Norm
  Norm --> Out["bellteam.seat-capabilities.v1<br/>session_id, launch_id, harness, seat, evidence, capabilities"]
```

## Non-goals and boundaries

The execution observation method `transport.seatCapabilities(bot)` returns the DTO for the selected member. It pins the native lease for all reads. It gets the current session and launch from the public `pty_observe` result, verifies the same session, launch and harness in the local `pty_list`, and reads the complete `tools/list` from the resident lease. The local list confirms the target of the schema probe. A routed seat receives its observation but gateway schemas supply no resident proof. An explicit null generation on the pinned native lease identifies the existing initial/built-in entry; it is valid resident evidence only when the observation and tool listing use that same lease. An absent lease generation is unavailable. Old runtimes that lack the new lease method and read failures return unavailable capabilities. Parents with an older engine treat an unsupported method as unavailable.

- The normalizer does no I/O. The observation port has no action dispatch, HTTP assembly, timeline projection or background polling.
- Seat liveness (`seat`) is kept strictly separate from contract capabilities (`capabilities`). Generic seat liveness never proves per-operation readiness (for example, an `idle` seat need not have a pending approval request, and a retained stream can remain readable after the pane exits). Per-operation readiness is omitted until operation-specific evidence exists.
- Non-proof hints are never accepted as capability proof:
  - Generic tool names without `inputSchema` (for example `{ name: "stream_read" }` alone) cannot prove an operation.
  - Member settings (configured harness, machine-mode preference), package version numbers, and wait receipts cannot prove an operation.
  - Unpublished operations stay `unavailable` (`operation_unpublished`) regardless of harness, synthetic tool schema properties, settings, package versions, or receipts.

## Input contract

`normalizeSeatCapabilities({ binding, observe, runtime })`

| Field | Required proof rules |
| --- | --- |
| `binding` | `{ session_id, launch_id, generation }`. Session and launch IDs are non-empty strings. The generation is a non-empty string or explicit null for the initial/built-in pin. Missing `binding.generation` makes runtime identity unproved (`binding_generation_missing` -> `unavailable`). |
| `observe` | Released `pty_observe.structuredContent`: `schema === "aiterm.pty-observe-result.v1"`, exact `session_id === binding.session_id`, non-null `launch_id === binding.launch_id`, and non-empty observed `harness`. `exists`, `state`, `pane_alive`, and `harness_alive` are used **only** to populate the separate `seat` snapshot (`temporary_availability`), never to infer capability support or per-operation readiness. |
| `runtime` | `{ route?: "local" \| "remote", routed?: boolean, generation?: string \| null, toolsList?: { ok: boolean, scope: "resident" \| "gateway", generation: string \| null, tools: Array<{ name: string, inputSchema?: object }> } }`. Must come from a successful `tools/list` probe (`ok === true`, array `tools`) with **both** an explicit `toolsList.generation === binding.generation` (never copied from outer `runtime.generation`) and explicit `toolsList.scope === "resident"` (never assumed from `route: "local"`). Missing/mismatched generation or non-resident/gateway scope yields `unavailable`. |

## Output contract (`bellteam.seat-capabilities.v1`)

| Field | Type / Values | Meaning |
| --- | --- | --- |
| `schema` | `"bellteam.seat-capabilities.v1"` | Fixed contract schema identifier. |
| `session_id` | `string \| null` | Bound Aiterm `session_id`. |
| `launch_id` | `string \| null` | Bound non-null Aiterm `launch_id`. |
| `harness` | `string \| null` | Observed harness from validated `pty_observe.structuredContent`; `null` if seat evidence failed validation. |
| `seat` | `{ exists, state, pane_alive, harness_alive, temporary_availability, availability_reason }` | Separate current seat state snapshot derived exclusively from `observe.{exists, state, pane_alive, harness_alive}`. `temporary_availability` is `"available" \| "temporarily_unavailable" \| "unknown"`. |
| `evidence` | `{ seat: { ok, reason }, runtime: { ok, reason, route, generation, scope } }` | Audit summary of seat and runtime evidence validation. |
| `capabilities` | `Record<OperationKey, CapabilityEntry>` | Per-operation contract status entries (no generic liveness readiness flag). |

### `CapabilityEntry`

| Field | Type / Values | Meaning |
| --- | --- | --- |
| `status` | `"supported" \| "unsupported" \| "unavailable"` | `"supported"`: proved by valid bound seat evidence + explicit released harness support + matching-generation `scope: "resident"` `tools/list` tool and `inputSchema`. `"unsupported"`: valid seat and resident runtime evidence positively identifies an older contract or an unsupported released harness. `"unavailable"`: missing/mismatched/failed evidence, missing/mismatched generation, missing/non-resident/gateway probe scope, missing tool `inputSchema`, unreleased harness, or unpublished operation. |
| `reason` | `string \| null` | Machine-readable explanation when `status !== "supported"`; `null` when supported. |
| `proof` | `{ tool: string \| null, harness: string \| null }` | Populated only when `status === "supported"`; `null` fields otherwise. |

## Operations matrix

### Published operations (proved by resident `tools/list` `inputSchema` + released harness support)

| Operation key | Released harnesses | Required resident tool & `inputSchema.properties` | Positively older / incompatible contract (`unsupported`) |
| --- | --- | --- | --- |
| `stream_read` | `claude-machine`, `codex-machine`, `antigravity-machine`, `grok-machine`, `cursor-machine` (ACP published in Aiterm `0.70.126`) | `stream_read`: `session_id` (string), `cursor` (string), `max_lines` (integer/number), `wait_ms` (integer/number) | TUI harnesses (`claude-code`, `codex-cli`, `grok-cli`, `cursor-cli`, `antigravity-cli`); `stream_read` absent; schema missing required fields |
| `approval_inspect_respond` | `claude-code`, `claude-machine` (`claude_approval`); `codex-cli` (`agent_approval` for the TUI screen) | `action` (enum `inspect`, `respond`), `session_id` (string), `approval_choice` (enum `approve_once`, `deny`), `observed_prompt_digest` (string) | Codex machine, ACP machine and other TUI harnesses (`harness_unsupported`); tool absent; schema missing `observed_prompt_digest` or required enum values |
| `mode_selection` | `claude-machine`, `codex-machine`, `antigravity-machine`, `grok-machine`, `cursor-machine` (2-axis mode: `default`/`plan` + `supervised`/`turbo`; `grok-machine` supports permission mode only, `plan` unsupported) | `stream_send`: `session_id` (string), `lines` (array) | TUI harnesses (`harness_unsupported`); `stream_send` absent or schema missing required fields |
| `inspection` | `claude-machine`, `codex-machine`, `antigravity-machine`, `grok-machine`, `cursor-machine` (live effective model/effort/mode/auto_approve; context usage on `claude-machine`) | `stream_read`: `session_id` (string), `cursor` (string), `max_lines` (integer/number), `wait_ms` (integer/number) | TUI harnesses (`harness_unsupported`); `stream_read` absent or schema missing required fields |
| `mcp_controls` | `claude-machine` (`mcp_status`/`mcp_reconnect`/`mcp_toggle`), `codex-machine` (`query` `mcpServerStatus/list`) | `stream_send`: `session_id` (string), `lines` (array) | ACP machine and TUI harnesses (`harness_unsupported`); `stream_send` absent or schema missing required fields |

### Operations outside the capability contract (always `unavailable` with `reason: "operation_unpublished"`)

- `stream_answer` (launch-bound native answers use the separate [Conversation-to-Execution contract](machine-stream.md). A resident tool listing alone does not prove that an exact pending request can be answered.)
- `compact`
- `review`
- `revert` (will additionally require exact checkpoint / file-impact proof and explicit destructive-action confirmation before promotion)

No operation in this group may be promoted until its published Aiterm runtime contract and explicit harness support are released and verified.

Mode effect (Aiterm 0.70.136 receivers; older ones may ignore or reject the controls): at launch, restart-resume and `seat-control set_modes`, a non-default mode (Plan or Supervised) is sent with `stream_send` and counts only when `stream_read` `state.effective` (mode, `auto_approve`) reads it back within 3 s; otherwise `SEAT_MODE_NOT_EFFECTIVE` (409, `not_started`) refuses the launch before any input and the UI is not told it applied. Default/Turbo sends nothing and probes nothing, except on `cursor-machine` / `grok-machine` (below).

Turbo baseline of `cursor-machine` / `grok-machine`: their ACP host starts with `auto_approve=false` on every process start (Aiterm 0.70.191 has no launch field for them), so without a control every tool call asks the user.

- After every launch and resume BellTeam issues (`wakeNow`, restart-resume) a Default/Turbo seat gets the same control lines and read-back, limited to 5 s overall. A failure is logged and the seat is kept: refusing would protect nothing. `setupTest` sends nothing; read-only forks never take these paths.
- The saved modes are read again after each read-back, and a changed choice is applied under its own rule (a Supervised picked during a wake is never overridden by the older Turbo).
- Before a delivery the seat is observed. A local hibernated record is resumed first by the restart-resume call (`require_existing_resume`, no model/effort/fast, so a settings compare cannot refuse it); if that fails, the ordinary `pty_send` goes on. Nothing is closed for this and no delivery is refused; an unreadable observation goes straight to `pty_send`.
- Before and after the send, a seat whose `effective.auto_approve` reads `false` gets `set_auto_approve` only (a turn may be running). This covers seats already live, a failed control, and a record resumed inside `pty_send` (terminal seats, or hibernation between observe and send).

```mermaid
stateDiagram-v2
  [*] --> Started: wakeNow / restart-resume (host auto_approve=false)
  Started --> Ready: Turbo, control read back (auto_approve=true)
  Started --> Asking: Turbo, control not effective -> log, seat kept
  Started --> Ready: Plan / Supervised read back
  Started --> Closed: Plan / Supervised not effective -> pty_close, SEAT_MODE_NOT_EFFECTIVE
  Asking --> Ready: next delivery reads false -> set_auto_approve
  Asking --> Asking: control fails -> log, words still sent
  Ready --> Hibernated: idle close
  Hibernated --> Started: delivery, local -> resume-only agent_launch
  Hibernated --> Asking: delivery, resume failed or terminal seat -> pty_send, then set_auto_approve
  Closed --> Started: next wake
```

Claude Plan (Aiterm 0.70.137+): Plan is `set_permission_mode plan` followed by `set_auto_approve {enabled}`, so Turbo vs Supervised is an independent choice during Plan and both `effective.mode === 'plan'` and `effective.auto_approve === !supervised` must read back before first input (Aiterm keeps the Owner `ExitPlanMode` approval). A receiver below 0.70.137 rejects the control or reads auto_approve differently, so Claude Plan is refused there (`SEAT_MODE_NOT_EFFECTIVE`) instead of pretending. Outside Plan, Supervised is `default` and Turbo is `bypassPermissions`. Clients read observed state from `seat-inspection.effective` only; the `set_modes` fields are unchanged.
