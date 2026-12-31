# Fork port (`transport.forkInquiry`, `transport.forkSeat`)

Owner: Kiro (execution). Consumer: N102 [fork inquiry](../conversation/fork-inquiry.md) (`askReadonly`). Registry consumer: Molly [seat kind SK01/SK03/SK07](../integration/remote-seat-ingress.md#seat-kind-fork-seats-sk01-sk08). Native: Aiterm 0.70.6 `agent_launch` `fork_from` (Elegg, ADR 0140).

Owner contract 2026-11-10 (via Root and Elegg): a fork may not write inside the project folder; everything else is allowed, with the main's tools and MCP. Aiterm enforces the ban below the tools (Linux Landlock, macOS sandbox-exec, Windows x64 restricted token from Aiterm 0.70.8; `write_ban.method` names it). Execution accepts any `write_ban`; an Aiterm that cannot enforce the ban answers `READONLY_UNENFORCEABLE`.

## Function diagram

```mermaid
flowchart LR
  C[conversation askReadonly] -->|"forkInquiry(bot, envelope, {forkId, deliveryId, queue?, onStatus, onInterim, onAnswer, onTurnEnd})"| F[AitermTransport.forkInquiry]
  PF["parent facade transport.forkInquiry / forkSeat<br/>(EXECUTION_METHODS dispatch / project; update hold = input)"] --> F
  CE["conversation child effect execution.fork (B6, Molly)"] -->|"{deliveryId, target, forkId, message, queue, kinds}"| EF["conversation-execution-effects (B7): check, assertDelivery, assertCurrentLease, fresh member"]
  EF -->|"forkInquiry(bot, message, {forkId, deliveryId, queue, conversationDelivery, membersLease, admissionCheck, executionSource?})"| F
  F -->|"conversationDelivery: claimNative(notify); callbacks = conversationAdmission.callbacks(delivery); trackCompletion(background); finish after close or on refusal"| CL[(conversation delivery lease)]
  F -->|"main = session(bot) at call time; no queue, stop version, steer or wake"| N["Keep the existing name if it fits; otherwise use a bounded bot prefix and hash of the full parent, member and fork ID"]
  N -->|"forks.set(name, {botId, forkId, row}) before launch"| R[(activity.forks, shared across engine exchange)]
  N -->|local| L["args {harness, cwd = project, session_name, prompt, fork_from {session_id: main, fork_id}}; claudeLogin = main's slot"]
  N -->|"remote (terminalId + projectRoot)"| P["RemoteSeats.prepare(kind 'fork'): terminal, cwd, append_system_prompt, mcp_config with a fork credential"]
  L --> A[client.call agent_launch]
  P --> A
  A -->|"receipt: fork_of.write_ban + wait_process"| OK["onStatus running; resolve {delivery: running, forkId}"]
  A -->|"READONLY_UNENFORCEABLE, or Aiterm without fork_from, or receipt without write_ban"| U["FORK_UNAVAILABLE {reason: readonly_unenforceable}, status 409; a refused launch has no seat to close"]
  A -->|"text refusal aiterm: FORK_*: (e.g. FORK_SOURCE_UNAVAILABLE, closed main)"| FC["code = FORK_*, effect not_started, status 400 (FORK_INVALID) / 409"]
  A -->|other refusal| E[launch error as-is]
  OK --> W["background (tracked): followInterim, waitUntilDone, readTurnAnswer"]
  W -->|done| D["onAnswer(text), onStatus delivered, onTurnEnd"]
  W -->|failed| X["onStatus failed {code FORK_FAILED, reason = typed token: error code, else the turn's failure category or wait outcome}"]
  D --> T{"remote?"}
  X --> T
  T -->|"yes: RemoteSeats.forward(forkSeat) once"| TL["throughline remote-ingest --fork --json<br/>{sessionKind fork, parentSessionId = fork_of.vendor_session_id, forkId}"]
  TL --> Z["pty_close(name); revoke remote credential; forks.delete(name)"]
  T -->|local: Aiterm seat env labels it| Z
  E --> NS{"no seat proven? (Refused fork launch)"}
  NS -->|yes| NSY["effect not_started; no pty_close"]
  NS -->|no| Z
  NSY -.->|"remote credential, registry only"| Z
  U --> Z
  FC --> Z
  P -.->|startup failure| LOG["Restricted Body stderr: fork ID, delivery ID, stage, typed error"]
  A -.->|startup failure| LOG
  E -.->|"agent_launch failed, not a designed refusal"| DG[("diagnostics record FORK_LAUNCH_REFUSED, closed tokens")]
  U -.->|invalid receipt| LOG
  Q[transport.queueItems] -->|"running forks as rows + seat {kind: fork, forkId}"| R
  S["transport.forkSeat(name)"] -->|"{botId, forkId} or null"| R
```

## Contract

| Item | Contract |
| --- | --- |
| input | `bot` (target member), `envelope` (the fork's first input, non-empty), `forkId` (string, 1-200 chars), `deliveryId` (row `groupId`), optional `queue` (same row info as `notify`, e.g. `from`, `fromName`; overrides the defaults `context:'direct', contextId/target: bot.id`), `executionSource` accepted and unused, callbacks as `notify`. `FORK_INVALID` (400) for a bad input or a `forkId` already running |
| conversation child (B7, 2026-11-11) | Effect `execution.fork` in `conversation-execution-effects`: same `check` / `assertDelivery({deliveryId, target})` / `assertCurrentLease` / fresh member read as `execution.notify`, then `forkInquiry(bot, message, {forkId, deliveryId, queue, conversationDelivery, membersLease, admissionCheck, executionSource?})`; result `{delivery:'running', forkId}`. With `conversationDelivery`, raw callbacks are refused (`CONVERSATION_NOT_ACCEPTED` 503, as `notify`); the delivery is claimed as `notify`, `onStatus`/`onInterim`/`onAnswer` come from `conversationAdmission.callbacks` (no `turn.end`: none registered), the lease tracks the background, registers it as the delivery's fork continuation at accept (`trackForkContinuation`, both harness branches; conversation [Fork wait continuation](../conversation/fork-inquiry.md#fork-wait-continuation-bughub-ef83d4ee-r10): it never enters the main seat's unconfirmed set) and is finished after the fork's close, or right after a refusal before accept. `admissionCheck` and the members lease are checked again just before `agent_launch`. A refusal before accept is rethrown with its own `code`/`status` (`FORK_INVALID` 400/409, `FORK_UNAVAILABLE` 409, launch errors) |
| main ref | `session(bot)` at call time. Aiterm forks that seat's latest saved conversation. An ACP machine main refuses `FORK_UNAVAILABLE` with reason `unsupported_harness` before dispatch. Machine proof comes from the launch record or, when absent, exact public observation of the session, launch ID and provider. Ambiguous observations retain the existing path. The main is not woken: a member without a current Aiterm launch record (never had a seat, or its seat was closed, e.g. idle close) gets Aiterm's `FORK_SOURCE_UNAVAILABLE` unless Aiterm kept the copy a close leaves (`<seat>.fork-source.json`, 30 days, ADR 0140). These refusals use status 409. |
| seat name | At most 64 ASCII characters. Keep `<mainSession>-fork-<12hex>` when it fits. For longer parents, use at most the first 46 characters of the member ID with `-fork-<12hex>`; hash the full parent, member and fork ID so compact names distinguish the original bindings. Local and remote launch, credential, lookup and close use this same name. `fork_from.session_id` carries the complete parent session. |
| launch | One `agent_launch`, same client and seat launcher as a main launch. `cwd` is the main's folder (Aiterm accepts the same real path; the seat launcher requires it). The main's saved `model` and `reasoning_effort` are passed, as for a main launch (2026-11-15: a fork is on the same model as its parent; without `--model` a resumed fork starts on the CLI default, so an `opusplan` Bot's fork stayed on Sonnet in plan mode, found with Elegg on a real seat). No `write_scope`, `require_existing_resume`, `throughline_source_session`, `launch_operation_id`, `configuration_root`, `fast` |
| local MCP | None passed: the user-level BellTeam MCP sends `X-Bellteam-Seat: ${AITERM_SESSION_ID}` = the fork name, which resolves through `forkSeat` (SK01) |
| remote MCP | `RemoteSeats.prepare(..., kind:'fork')`: `seatCredential.issue({botId, sessionName: fork name, terminalId, kind:'fork'})`, same `mcp_config` shape and private env as a main remote seat. The fork is not added to `RemoteSeats.seats` (no Throughline remote ingest of a fork transcript) |
| account | Claude: the main's slot (`accounts.seatSlot`); a 2nd slot passes the same `claudeLogin` as the main. Codex: Aiterm uses the main's account |
| accept | Receipt has `fork_of.write_ban` and `wait_process`: `onStatus('running')`, then resolve `{delivery:'running', forkId}` |
| observe | `followInterim` -> `onInterim`; `waitUntilDone(receipt)`; `readTurnAnswer({session, receipt})` -> `onAnswer(text)` when non-empty; `onStatus('delivered')`; `onTurnEnd({startedAt, endedAt})` |
| failure after accept | `onStatus('failed', {code:'FORK_FAILED', delivery_error:{code:'FORK_FAILED'}, reason})`. `reason` is always a token conversation accepts (`^[A-Za-z][A-Za-z0-9_]{0,99}$`): the error's `code` when it is one, else the turn's failure category from Aiterm (`rate_limited`, `authentication`, `capacity`, `transient`, `other`), else the wait outcome (`error`, `closed`, ...), else `unknown` (a533: a free-text message was dropped by conversation, so the caller saw `FORK_FAILED: FORK_FAILED`). Conversation relays its one `FORK_FAILED: <reason>` message |
| failure before accept | Reject. A proven non-start carries `effect: not_started` ([Refused fork launch](#refused-fork-launch)). `FORK_UNAVAILABLE{reason:'readonly_unenforceable'}` (`effect: not_started`, `status` 409) for Aiterm's `READONLY_UNENFORCEABLE` (refused before any seat: no `pty_close`), an Aiterm whose `agent_launch` has no `fork_from`, or a receipt without `write_ban` (that seat is closed). An uncoded Aiterm refusal whose text is `aiterm: FORK_*: ...` (`FORK_SOURCE_UNAVAILABLE`, `FORK_INVALID`, `FORK_UNSUPPORTED`; Aiterm sends no `_meta` code for them) gets that `code`, `effect: not_started` (nothing to close) and `status` 400 for `FORK_INVALID`, else 409 (the target's state refuses a fork; not a server outage, so no `SERVER_HTTP_503` diagnostic). Other errors as they are |
| startup failure evidence | Execution writes one structured line to restricted Body stderr on failure inside the registered fork's startup, before cleanup. It carries the UUID-shaped fork and delivery IDs, the execution stage, the validated MCP request phase when available, whether Aiterm returned an error, and its typed code. For a text-only response from Aiterm's `agent_launch`, only the known normalized refusal codes `FORK_SOURCE_UNAVAILABLE`, `FORK_INVALID`, and `FORK_UNSUPPORTED` are recorded. Other error text, launch arguments, and credentials are excluded. The returned error and cleanup follow the existing contract. Operations can join the line to the conversation row by delivery ID. |
| remote transcript | Once after the turn (answer or failure), before close: `RemoteSeats.forward` with the fork labels ([remote-seat C7](remote-seat.md#capture-c7)). Throughline 0.17.0 refuses the `--fork` argv and stores nothing. Local forks are labelled by Aiterm's seat env (`THROUGHLINE_SESSION_KIND` etc.) |
| close | Always `pty_close(name)` after the turn end or any failure once a launch was issued; remote credential revoked; registry entry removed. No resume, no follow-up turn, no requeue |
| read | `queueItems()` adds one row per running fork: `{id: name, botId, botName, status:'running', startedAt, ...queue, steered:false, seat:{kind:'fork', forkId}}`. `forkSeat(name)` -> `{botId, forkId}` while the entry exists, else `null` |
| main unaffected | Forks are not in `jobs`/`active`/`watches`: `isIdle`, stop, steer, idle close and current work of the main ignore them |
| engine exchange | The registry lives on the shared activity (`activity.forks`), so a successor's `forkSeat`/`queueItems` see forks the old engine still follows. The background is a tracked pending operation, so the old engine retires only after its forks closed |

Guard (guards.named-protection): `FORK_UNAVAILABLE` protects the project folder from a fork that could write (overwriting existing state). Self-exit: nothing is held; the same call succeeds once the machine can enforce the ban (Aiterm >= 0.70.6 in the body and on the terminal, Linux/macOS). The asker can use `sendmessage` meanwhile.

## Refused fork launch

Cause (BugHub ef83d4ee, 2026-12-31 13:25 JST): Aiterm answered `AGENT_LAUNCH_NOT_STARTED` with proof that no seat existed. `AitermClient` kept `code` and `launchRefusal` but no `effect`, the conversation channel read the outcome as unknown, the inquiry row stayed `running`, and a false `FORK_LATE ... INTERRUPTED` was relayed after the next Body swap. The reason was only in Body stderr, which the swap erased.

### Data flow

```mermaid
flowchart LR
  AT["Aiterm agent_launch error: _meta aiterm/launch_error + text"] --> AC["AitermClient: launchRefusal | agentLaunchError | launchMeta closed tokens"]
  AC -->|"local seat: run-seat-aiterm-launch keeps these fields and the message"| FI[forkInquiry catch]
  AC -->|remote| FI
  FI -->|"proven no seat: error.effect = not_started"| CH["conversation-channel safeError: outcome not_accepted"]
  CH --> AR["askReadonly: row failed, forkNotices.live cleared (unchanged)"]
  FI -->|"closed tokens"| DG[("diagnostics.record, durable across Body swap")]
```

### No seat proven

`forkInquiry` sets `error.effect = 'not_started'` when no receipt arrived and one of:

| Proof | Source |
| --- | --- |
| `agent_launch` was never called | execution (`issued` false): runtime capture, launch options, remote preparation, admission check |
| a valid `launchRefusal` (phase `terminal`, `native_create`, `authentication_preflight`, `input`; effect `not_started` or `not_issued`) | Aiterm `_meta` |
| `authenticationPreflightFailure(agentLaunchError)` | Aiterm below 0.70.0 |
| `launchMeta.phase = vendor_launcher` and `launchMeta.code = AGENT_LAUNCH_NOT_STARTED` | Aiterm `vendorLauncherMeta`, which uses that code only when absence was proven; it carries no `effect` or `action`, so `launchRefusal` rejects it |

A failure of the checks before registration (ACP evidence, work admission, main lookup, saved fallback) is also a proven non-start and finishes the delivery. A `connect`-phase MCP failure and `SEAT_LAUNCH_ARGUMENTS` are proofs too. Effect-based proofs count only while the stage is `agent_launch` or earlier: a launch that answered without a receipt may have a seat, so it is closed. A fallback attempt starts again from "not issued".

A proven non-start gets `status` 409 when it has none, so no `SERVER_HTTP_503` row is filed beside `FORK_LAUNCH_REFUSED`; server or control unavailability (`CONVERSATION_NOT_ACCEPTED`, `EXECUTION_GENERATION_RETIRED`, `BOT_UPDATE_HOLD`, `AI_CONTROL_DISABLED`, `AI_GLOBAL_PAUSED`, `TERMINALS_UNAVAILABLE`, `MEMBERS_*`, `EXECUTION_*`) keeps 503. An unproven failure is never 4xx (conversation reads any 4xx as not started).

Anything else (lost reply, timeout, `AGENT_LAUNCH_UNCONFIRMED`) keeps its effect. The change is in `forkInquiry` only: main, clone and configuration launches read `error.effect` with their own queue rules and are not touched. No conversation or HTTP change.

### State

```mermaid
stateDiagram-v2
  [*] --> Registered
  Registered --> Launching: agent_launch issued
  Registered --> Refused: failure, no seat proven
  Launching --> Refused: failure, no seat proven (no pty_close)
  Launching --> Unknown: not proven (pty_close, row kept live, 503)
  Launching --> Received: receipt
  Received --> Accepted: write ban and wait_process
  Received --> Refused: failure (pty_close)
  Accepted --> Closed: turn end or turn failure (pty_close)
  Registered --> Lost: Body restart
  Launching --> Lost: Body restart
  Refused --> [*]: row already failed, nothing owed
  Closed --> [*]
  Unknown --> [*]: conversation reports the unconfirmed row
  Lost --> [*]: FORK_LATE INTERRUPTED
```

| State \ Event | error, no seat proven | error, not proven | receipt | Body restart |
| --- | --- | --- | --- | --- |
| Registered (not issued) | Refused: `not_started`, row `failed`, nothing to close | — | — | registry gone, row live, `FORK_LATE INTERRUPTED` (unknown, unchanged) |
| Launching (issued) | Refused: same, no `pty_close` | Unknown: `pty_close`, row kept live | Received | same as above |
| Received | — (a seat existed; never `not_started`) | `pty_close`, existing mapping | Accepted | same as above |
| Refused | — | — | — | row already `failed`: nothing owed |

### Kept reason

On a failed `agent_launch` that is not a designed refusal (`FORK_*`, `READONLY_UNENFORCEABLE`, unreachable terminal, module swap, pause or stop), execution reports once through the existing `reportError` port: `{code: 'FORK_LAUNCH_REFUSED', module: 'execution', diagnostic_log}`. Not awaited for the answer; a failed report changes nothing. The same tokens go on the stderr line.

`diagnostic_log` is space-separated `key=value`, closed tokens only, never error text: `fork`, `delivery`, `route` (`local` | `remote` | `terminal`), `proven` (`yes` | `no`), `code`, `phase`, `native_reason` (`aitermFailureCause`), `launch_stage`, `error_name`, `cause_code`, `probe`, `probe_code`, `leading_code`, `machine_skipped` (taken in `forkInquiry`'s launch callback, so it is kept when the fallback launch fails). `phase` is `launchRefusal`, else `agentLaunchError`, else `launchMeta`. Every token is validated again in `forkInquiry` because launch errors cross the UID-1000 seat launcher. Absent values are omitted. `AitermClient` adds the six vendor launcher tokens to `launchMeta`.

Required from diagnostics (owner Signal) before execution: the fixed `warn` code `FORK_LAUNCH_REFUSED` for module `execution` in the closed registry. An older Body refuses the unknown code and drops only that row.

### Tests

`test/execution-fork.test.mjs`: each proof row ends `not_started` without `pty_close`; a lost reply does not; the report carries the tokens and no error text.

## gemini-web fork (GF-03)

A `gemini-web` target is served by `GeminiWebSeats.forkInquiry` ([gemini-web-seat.md](gemini-web-seat.md)), not by Aiterm: no `agent_launch`, no `fork_from`, no `pty_close`. The page is the fork source (the browser's ephemeral fork tab, gemini-web README fork), so the stateless fork starts from a fresh chat of the Bot's own slot.

| Step | Contract |
| --- | --- |
| before registering | `assertBrowserInput()` (update-hold H8) and `gate(bot)`; a login wait (`BOT_AWAITING_USER`) and a pre-`sent` `GEMINI_WEB_AUTH_REQUIRED` both refuse as 409 `effect: not_started`, never 503 |
| register | `activity.forks.set(sessionName, {botId, forkId, row})` before `port.run({botId, sessionName, mode:'fork', signal})` (SK01/SK04 write ban) |
| accept | the port's `sent` event -> `await onStatus('running')` -> resolve `{delivery:'running', forkId}` |
| complete | `onAnswer(text)` -> `onStatus('delivered')` |
| failure after sent | `onStatus('failed', {code:'FORK_FAILED', delivery_error:{code:'FORK_FAILED'}, reason: forkFailureReason(error)})` |
| finally | `activity.forks.delete`, `trackCompletion` / `finishDelivery` |
| isolation | never touches `tails`, `running`, `waits`, `streams` or `seatStream.ingest`; its abort controller lives in `forkRuns` |
| stop | Owner `interruptMany` ignores forks. `reason === 'update'` (Body quiesce H11, browser-runtime hold H9) aborts the Bot's forks and awaits their cleanup (bounded 5 s) so Chromium is not torn down under a fork's CDP call |

Tests: `test/gemini-web-seat.test.mjs` (fork cases).

## Tests

`test/execution-fork.test.mjs`: local launch args and registry, accept/answer/close order, failure after accept, `READONLY_UNENFORCEABLE` mapping, text-only `FORK_*` refusal code, remote fork credential kind.

## Why forks ended `FORK_FAILED` within a second (a533, 2026-11-23)

Seen 00:13, 01:34, 01:35 and 01:45 JST; the fork had started answering (prompt and API request in its transcript) when BellTeam closed it. A Claude fork's transcript starts as a copy of the main's whole conversation under the fork's own session id. Aiterm's turn wait reads the transcript from the operation marker's cursor, which is 0 for a fork (its file did not exist at dispatch), so every copied line counts as this turn's, and a copied API error row (here the main's 15:06Z weekly-limit message, same session id after the copy) ends the wait at once as `rate_limited`. Forks whose copied history had no API error row answered (checked: 3 failing copies carry the row, 2 working ones do not). Root fix is in Aiterm's wait (start a fork's first turn after the copied history; Elegg). BellTeam's part: the failure carries a typed reason, so a real limit reads `FORK_FAILED: rate_limited`, not a bare `FORK_FAILED`.
