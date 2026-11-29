# Execution seat capabilities contract (`cm-t3-capabilities-kiro`)

Owner: Kiro (execution). Read-only normalizer module: `src/execution-seat-capabilities.mjs`. Fixtures: `test/execution-seat-capabilities.test.mjs`.

This document defines the additive, read-only seat capabilities contract produced inside the execution module from observed seat evidence and resident Aiterm MCP schema evidence. It intentionally excludes HTTP assembly (Molly), timeline projection (N102), action dispatch, and client UI.

## Function and data-flow diagram

```mermaid
flowchart LR
  Bind["Binding<br/>session_id, launch_id, generation"] --> Norm["normalizeSeatCapabilities<br/>(pure, no I/O)"]
  Obs["Seat evidence<br/>pty_observe.structuredContent<br/>schema: aiterm.pty-observe-result.v1"] --> Norm
  Tools["Runtime evidence<br/>selected resident MCP tools/list<br/>(tool names + inputSchema, generation, scope)"] --> Norm
  Norm --> Out["bellteam.seat-capabilities.v1<br/>session_id, launch_id, harness, seat, evidence, capabilities"]
```

## Non-goals and boundaries

- No I/O, no MCP calls, no HTTP routes, no timeline projection, no action dispatch, and no ordinary-seat probing.
- Non-proof hints are never accepted as capability proof:
  - Generic tool names without `inputSchema` (for example `{ name: "stream_send" }` alone) cannot prove an operation.
  - Member settings (configured harness, machine-mode preference), package version numbers, and wait receipts cannot prove an operation.
  - Unpublished operations stay `unavailable` (`operation_unpublished`) regardless of harness, tool names, settings, package versions, or receipts.

## Input contract

`normalizeSeatCapabilities({ binding, observe, runtime })`

| Field | Required proof rules |
| --- | --- |
| `binding` | `{ session_id, launch_id, generation? }`. `session_id` and `launch_id` must be non-empty strings. When `binding.generation` is set, runtime evidence must match it exactly. |
| `observe` | Released `pty_observe.structuredContent`: `schema === "aiterm.pty-observe-result.v1"`, exact `session_id === binding.session_id`, non-null `launch_id === binding.launch_id`, and non-empty observed `harness`. `exists`, `state`, `pane_alive`, and `harness_alive` are used **only** to report current seat state and temporary availability (`available_now`), never to infer or guess capability support. |
| `runtime` | `{ route?: "local" \| "remote", routed?: boolean, generation?: string \| null, toolsList?: { ok: boolean, scope?: "resident" \| "gateway", generation?: string \| null, tools?: Array<{ name: string, inputSchema?: object }> } }`. Must come from a successful `tools/list` probe (`ok === true`, array `tools`) of the **selected resident MCP** on the matching runtime generation. Routed/remote seats with only `gateway` tool evidence (or missing `scope: "resident"`) yield `unavailable`. |

## Output contract (`bellteam.seat-capabilities.v1`)

| Field | Type / Values | Meaning |
| --- | --- | --- |
| `schema` | `"bellteam.seat-capabilities.v1"` | Fixed contract schema identifier. |
| `session_id` | `string \| null` | Bound Aiterm `session_id`. |
| `launch_id` | `string \| null` | Bound non-null Aiterm `launch_id`. |
| `harness` | `string \| null` | Observed harness from validated `pty_observe.structuredContent`; `null` if seat evidence failed validation. |
| `seat` | `{ exists, state, pane_alive, harness_alive, temporary_availability, availability_reason }` | Current state snapshot derived exclusively from `observe.{exists, state, pane_alive, harness_alive}`. `temporary_availability` is `"available" \| "temporarily_unavailable" \| "unknown"`. |
| `evidence` | `{ seat: { ok, reason }, runtime: { ok, reason, route, generation, scope } }` | Audit summary of seat and runtime evidence validation. |
| `capabilities` | `Record<OperationKey, CapabilityEntry>` | Per-operation status entries (see below). |

### `CapabilityEntry`

| Field | Type / Values | Meaning |
| --- | --- | --- |
| `status` | `"supported" \| "unsupported" \| "unavailable"` | `"supported"`: proved by valid bound seat evidence + explicit released harness support + matching-generation resident `tools/list` tool and `inputSchema`. `"unsupported"`: valid seat and resident runtime evidence positively identifies an older contract or an unsupported released harness. `"unavailable"`: missing/mismatched/failed evidence, generation mismatch, gateway-only evidence on a routed seat, missing tool `inputSchema`, unreleased harness, or unpublished operation. |
| `available_now` | `boolean` | `true` only when `status === "supported"` and `seat.temporary_availability === "available"`. |
| `reason` | `string \| null` | Machine-readable explanation when `status !== "supported"` or `available_now === false`; `null` when supported and currently available. |
| `proof` | `{ tool: string \| null, harness: string \| null }` | Populated only when `status === "supported"`; `null` fields otherwise. |

## Operations matrix

### Published operations (proved by resident `tools/list` `inputSchema` + released harness support)

| Operation key | Released harnesses | Required resident tool & `inputSchema.properties` | Positively older / incompatible contract (`unsupported`) |
| --- | --- | --- | --- |
| `stream_read` | `claude-machine`, `codex-machine` | `stream_read`: `session_id` (string), `cursor` (string), `max_lines` (integer/number), `wait_ms` (integer/number) | TUI harnesses (`claude-code`, `codex-cli`, `grok-cli`, `cursor-cli`, `antigravity-cli`); `stream_read` absent; schema missing required fields |
| `stream_answer` | `claude-machine`, `codex-machine` | `stream_send`: `session_id` (string), `lines` (array), `expected_launch_id` (string) | TUI harnesses; `stream_send` absent; older `stream_send` schema without `expected_launch_id` (`contract_missing_expected_launch_id`) |
| `approval_inspect_respond` | `claude-code`, `claude-machine` (`claude_approval`); `codex-cli`, `codex-machine` (`agent_approval`) | `action` (enum `inspect`, `respond`), `session_id` (string), `approval_choice` (enum `approve_once`, `deny`), `observed_prompt_digest` (string) | `grok-cli`, `cursor-cli`, `antigravity-cli` (`harness_unsupported`); tool absent; schema missing `observed_prompt_digest` or required enum values |

### Unpublished operations (always `unavailable` with `reason: "operation_unpublished"`)

- `mode_selection`
- `inspection`
- `compact`
- `review`
- `mcp_controls`
- `revert` (will additionally require exact checkpoint / file-impact proof and explicit destructive-action confirmation before promotion)

No operation in this group may be promoted until its published Aiterm runtime contract and explicit harness support are released and verified.
