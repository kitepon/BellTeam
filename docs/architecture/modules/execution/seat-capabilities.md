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
  Bind --> Norm["normalizeSeatCapabilities<br/>(pure, no I/O)"]
  Obs["Seat evidence<br/>pty_observe.structuredContent<br/>schema: aiterm.pty-observe-result.v1"] --> Norm
  Tools["Runtime evidence<br/>selected resident MCP tools/list<br/>(tool names + inputSchema, explicit generation, scope=resident)"] --> Norm
  Norm --> Out["bellteam.seat-capabilities.v1<br/>session_id, launch_id, harness, seat, evidence, capabilities"]
```

## Non-goals and boundaries

The execution observation method `transport.seatCapabilities(bot)` returns the DTO for the selected member. It pins the native lease for all reads. It gets the current session and launch from the public `pty_observe` result, verifies the same session, launch and harness in the local `pty_list`, and reads the complete `tools/list` from the resident lease. The local list confirms the target of the schema probe. A routed seat receives its observation but gateway schemas supply no resident proof. Old runtimes that lack the new lease method and read failures return unavailable capabilities. Parents with an older engine treat an unsupported method as unavailable.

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
| `binding` | `{ session_id, launch_id, generation }`. All three must be non-empty strings. Missing `binding.generation` makes runtime identity unproved (`binding_generation_missing` -> `unavailable`). |
| `observe` | Released `pty_observe.structuredContent`: `schema === "aiterm.pty-observe-result.v1"`, exact `session_id === binding.session_id`, non-null `launch_id === binding.launch_id`, and non-empty observed `harness`. `exists`, `state`, `pane_alive`, and `harness_alive` are used **only** to populate the separate `seat` snapshot (`temporary_availability`), never to infer capability support or per-operation readiness. |
| `runtime` | `{ route?: "local" \| "remote", routed?: boolean, generation?: string \| null, toolsList?: { ok: boolean, scope: "resident" \| "gateway", generation: string, tools: Array<{ name: string, inputSchema?: object }> } }`. Must come from a successful `tools/list` probe (`ok === true`, array `tools`) with **both** an explicit `toolsList.generation === binding.generation` (never copied from outer `runtime.generation`) and explicit `toolsList.scope === "resident"` (never assumed from `route: "local"`). Missing/mismatched generation or non-resident/gateway scope yields `unavailable`. |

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

## Operations matrix (Aiterm `0.70.124` released baseline)

### Published operations (proved by resident `tools/list` `inputSchema` + released harness support)

| Operation key | Released harnesses | Required resident tool & `inputSchema.properties` | Positively older / incompatible contract (`unsupported`) |
| --- | --- | --- | --- |
| `stream_read` | `claude-machine`, `codex-machine` | `stream_read`: `session_id` (string), `cursor` (string), `max_lines` (integer/number), `wait_ms` (integer/number) | TUI harnesses (`claude-code`, `codex-cli`, `grok-cli`, `cursor-cli`, `antigravity-cli`); `stream_read` absent; schema missing required fields |
| `approval_inspect_respond` | `claude-code`, `claude-machine` (`claude_approval` — released `0.70.124` `runClaudeApproval` / `claudeMachineApproval`); `codex-cli` (`agent_approval` — released `0.70.124` tmux pane capture) | `action` (enum `inspect`, `respond`), `session_id` (string), `approval_choice` (enum `approve_once`, `deny`), `observed_prompt_digest` (string) | `codex-machine` (`agent_approval` is TUI-screen-only; machine requests arrive on the stream), `grok-cli`, `cursor-cli`, `antigravity-cli` (`harness_unsupported`); tool absent; schema missing `observed_prompt_digest` or required enum values |

### Unpublished operations (always `unavailable` with `reason: "operation_unpublished"`)

- `stream_answer` (launch-bound + pending-request-fenced stream answer; published `0.70.124` has only `stream_send { session_id, lines }`, and a synthetic property alone does not prove the atomic fence contract — pending `cm-stream-launch-fence-elegg`)
- `compact`
- `review`
- `mcp_controls`
- `revert` (will additionally require exact checkpoint / file-impact proof and explicit destructive-action confirmation before promotion)

No operation in this group may be promoted until its published Aiterm runtime contract and explicit harness support are released and verified.

## Codex mode and inspection (Aiterm 0.70.125)

```mermaid
flowchart LR
  Owner[Authenticated Owner app] --> Port[Execution seatAction]
  Port --> Observe[Bound Codex machine observation]
  Observe -->|session and launch match| Send[One fenced stream_send]
  Send --> Receipt[Typed intake receipt and request ID]
  Owner --> Lookup[Execution seatActionResult]
  Lookup --> Read[Read exact launch stream by cursor]
  Read --> Reply[Only the matching native control response]
```

| Execution operation | Input | Supplier behavior |
| --- | --- | --- |
| `seatAction` mode | `{ launch_id, operation: "mode_selection", mode: "default" \| "plan" }` | Codex machine `control:set_overrides`. Applies from the next turn. |
| `seatAction` inspect | `{ launch_id, operation: "inspection", inspect: "modes" \| "mcp_status" }` | Codex machine `control:query` with the fixed `collaborationMode/list` or `mcpServerStatus/list` method. |
| `seatActionResult` | `{ launch_id, request_id, cursor? }` | Reads one page of the launch stream. Returns the matching host response or a cursor for continued observation. |

Capabilities for these two operations require the 0.70.125 fenced input on the resident schema and the observed Codex machine harness. Older seats and routed seats with only gateway evidence have no new operation claim. The write still checks the current launch through the native fence; a stale request has no effect. The returned submission includes the exact native request identity, and host intake remains distinct from completion. A missing reply is reported as pending or unconfirmed, with no automatic retry. The lookup reads without advancing the conversation receiver's stored cursor. Compact, review, reconnect and revert have their own operation contracts.
