# Delivery admission and deferred settings

Owner: Kiro. Owner/Trony D-steer ruling, 2026-11-07. Settings changes are owned by the configuration operation, not a prerequisite of every message. The full configuration state machine is [configuration-requests](configuration-requests.md).

## Function map and DFD

Original saved Owner/Bot/room/schedule ID → authorized current member → execution generation → registered job → stop/restart checks → per-target native acceptance order → native send with `require_agent` → receipt/stop reconciliation → saved acceptance → background completion. No presence observation precedes ordinary input. After an explicit not-sent refusal, matching presence/failed-record observation can authorize recovery; observation failure alone never refuses the original send. A missing audit receipt does not prevent sending to the selected session. No old message is replayed after an unknown send.

Saved model/effort/fast → explicit configuration operation → captured current-turn completion → same dispatch acceptance order → apply desired settings → persisted applied receipt → next delivery. Messages while that captured turn is running bypass the deferred settings operation. The wait captures existing turn completions rather than following newly arriving jobs indefinitely. Once the captured boundary is reached, an already-queued delivery can perform the same idempotent configuration operation inside its ordered slot; it never waits on a configuration slot queued behind itself. No running-turn message is required to wait for an idle-only configure call.

New launch still receives saved settings. Present-session delivery no longer invents a fresh configuration request because an audit record is absent. Failed/unknown historical configuration audit remains a fact, not a lock on input. Explicit configuration/restart failures retain their original receipt and visible failure. A native autonomous successor (goal/queued steer/child return) is outside BellTeam's delivery order; a strict before-every-native-successor guarantee requires Aiterm's boundary contract, not a caller-side claim.

A delivery can reach the CLI as a new turn before BellTeam's wait for the captured turn returns (production 2026-11-13 06:33Z: an `after_turn` continuation arrived at the boundary; Aiterm refused the apply, which was never applied again, and the seat kept running on the old model). So a deferred apply refused with `CONFIGURATION_NOT_APPLIED` / `not_started` while a turn of that Bot runs captures the running turns again and applies at their end, as a NEW configuration request (fresh ID): the refused request keeps its terminal `not_applied` receipt under its own ID ([configuration-requests](configuration-requests.md)), and the caller's application takes the ID of the final receipt. Stderr: `BellTeam configuration: not applied while a turn runs, again at its end`.

Fast after a resume during a running turn (a469g, 2026-11-20, Tronie card after Elegg a469f, Aiterm 0.70.81). A resumed Claude seat that already runs a turn (an Approval Box SessionStart:resume hook started it, so BellTeam holds no job for that turn) is accepted by Aiterm without restoring fast: the launch/resume result has `startup.reason: turn_running`, `fast: false` and `fast_error.code: FAST_MODE_UNCONFIRMED`, and the saved recipe keeps `fast: true`. Both resume paths (wake launch and `resumePreviouslyActive`) then keep the Bot's saved `fastMode` (the wake launch no longer writes it false for this one result; any other `fast: false` still does) and start one background restore per seat: `agent_configure {fast: true}` through the ordinary `reconfigureNow`. Aiterm refuses it while the turn runs (`CONFIGURATION_NOT_APPLIED`, `not_started`); BellTeam has no job to wait on, so the restore tries again every 30 s. It ends when the apply succeeds, when the saved `fastMode` is off, the seat or session is replaced or stopped (stop version / lease), or on any other failure (logged; the saved value stays and the next launch passes it again). The settings screens keep showing the saved switch, which matches the seat once the restore lands.

Data flow: view `execution_configuration_fast_restore`.

Restart or configure is decided against the harness the live seat actually runs (`seatHarness`: the launch record, else the saved harness), not only against the saved settings (2026-11-15, BugHub b5159a79). A saved harness can differ from the live seat (the seat kept its old CLI after an earlier change). Comparing saved with saved then sent a model-only `agent_configure` (Cecil, `opus`) to a Codex seat, and Aiterm answered `not_applied` / `unsupported`. When the live seat's harness differs from the requested one, the change takes the existing restart path, which launches the requested harness.

In-turn apply for Claude (b8, 2026-11-15, Owner: 「ターンを終えずに、CLIの中で/modelを切り替える」). A change of a live Claude seat's model and/or effort alone (same harness, no fast change, not a reapply) is applied at once, with no captured turns to wait for. Measured on Claude Code 2.1.325: `/model` typed into a busy seat is queued as plain text, but Alt+P opens the model picker while a turn runs and a session-only pick switches the same turn's next request (Sonnet to Opus to Fable 5.2, no new user message). Aiterm opens the picker that way for a running Claude turn (chart bellteam-dev-3 b10, Elegg). An Aiterm without it, or any refusal while a turn runs, still ends in the a53 path below (capture the running turns, apply again as a new request at their end). Other harnesses, fast changes, goal-bound changes and reapply keep the boundary wait. The saved model and `configurationApplication` are unchanged: the settings screens show the saved model with `pending` until the applied receipt, which now arrives within seconds instead of after the turn; a failed apply stays visible as `failed` with its reason.

Data flow: views `execution_configuration_apply`, `execution_configuration_restart` and `execution_configuration_delivery_admission`.

## Restart path of a settings change: login required and known limit (BugHub b5159a79 r6, 2026-12-29)

Chart bellteam `bug-b96926576e08-r6`. Incident: three terminal seats on a claude-machine rate-limit fallback got a saved change to Antigravity. `needsRestart` was true, the live seat was closed, and the fresh `antigravity-machine` launch was refused `AGENT_AUTH_REQUIRED` (`not_started`, no session; that terminal had no Antigravity login). BotAdministration filed it as `SERVER_MODEL_CONFIGURATION_FAILED`.

### A refused launch the member already shows is a wait, not a server failure

`RemoteSeats.launchFailed` already records the launch notice for a launch refusal with a valid `aiterm/launch_error` or a Claude auth preflight ([remote-seat](remote-seat.md) "Launch notice"). The missing part is BotAdministration's application result.

| Condition (all) | Result of the application |
| --- | --- |
| `error.effect` is `not_started` or `not_issued`; `designedLaunchWait(error)` (exported by `remote-seats.mjs`, the owner of the classification: valid Claude auth preflight, or valid `aiterm/launch_error` refusal such as `AGENT_AUTH_REQUIRED` / `CWD_UNAVAILABLE`, or a `preLaunch` terminal refusal); `transport.seatLaunch(botId)?.code === error.code` (the notice the Owner sees exists) | Same as `deferred`: the application is dropped; no `reportExecutionFailure`, no `SERVER_MODEL_CONFIGURATION_FAILED`, no fastMode revert. The stderr `reconfigure error` line stays. Saved settings are used at the next launch; the notice says what to do and `launched()` clears it. |
| Anything else: a local seat with no notice, a reachability code, a refused `pty_close` (the old seat is still alive, and an older notice may match) | Today's failed application and report |

Consumer: `CapacityContinuation` (`capacity-continuation.mjs`) awaits this application and stops only on a non-accepted one. A dropped application passes its check, so its continue message is sent and waits queued under the launch notice.

Exit: the Owner fixes the named cause (logs in on that terminal); the next delivery launches the saved settings (`wakeNow`). A queued delivery keeps its ID under the existing remote not-started proof.

No fallback is kept or chosen for a missing login. The configured fallback is a rate-limit route only: `accountFallback` returns null here, and `dispatch` also moves such a seat to its saved home. Running a member on a model other than the saved one because login is missing would be a new product rule (Owner decision), not part of this repair.

### Known limit: a fallback seat is not closed for a home that would not be called

`dispatch` does not call a home it knows is limited; `reconfigureNow`'s restart path closes the seat and launches that home without asking. The restart path asks the same question first:

| State at the restart path of `reconfigureNow` | Action |
| --- | --- |
| Live session is a fallback session, `next` is a Claude or home-account harness, `ownerAccountDomain(next)`, and its home is known-limited (`accounts.knownLimit(model)` for Claude, `providerLimit(next)` otherwise) | No `pty_close`, no launch: return `deferred` (reason `rate_limited`). The seat stays only until the next delivery at an idle boundary (a busy seat takes it as a steer): usable step → `switchAccount` to a NEW fallback session, even for the same step, because the plan's home no longer matches (the old seat is left to `closeOldSeats`; it is reused only if the settings are reverted); no step → `BOT_RATE_LIMIT_WAIT` without a call; limit ended → saved home. The router is `dispatch`, or `routeGeminiWeb` for a gemini-web home |
| Otherwise (not a fallback session, or home not known-limited) | Today's `restartNow` |

Limited to fallback sessions because the next idle delivery always re-routes those. A home seat of another harness would take the next message on the old harness, so it still restarts. An explicit Owner restart is unchanged.

A kept seat is routed by the next idle delivery (account routing). It restarts on an explicit restart or on a save whose home is not limited. A launch refused as a designed wait starts again at the next delivery or launch.

This path keeps no state of its own: saved settings live in the member record, the fallback plan in the launch record, the notice in `RemoteSeats.notices` (handed over on engine exchange, empty after a body restart until the next refused launch records it again).

DFD: member save → BotAdministration → `reconfigure` → (limit check: accounts) → `restartNow` → `wakeNow` → `agent_launch` refusal → `launchFailed` notice → BotAdministration reads `seatLaunch` → application dropped.

Focused tests for the implementation: (1) designed wait with a notice → no report, no failed view; without a notice, reachability code or refused close → today's report; continuation still sent; (2) fallback session + known-limited next home → no `pty_close`, `deferred`; not limited → restart.

### A delivery moves past a change that waits for it

A delivery can have to change its seat (`switchAccount` from `dispatch` or `routeGeminiWeb`) while a settings change is tracked. A restart-type change, a deferred change and `stopForConfiguration` wait for the running deliveries before they touch the seat (`awaitsDeliveries`). Waiting for such a change from inside a delivery is a circle: neither ends, every later message queues behind them, and a member restart cannot free them (production 2027-01-01, Tronie: two settings changes during an Antigravity limit).

- A delivery is admitted only while no non-deferred change is tracked (`submit` reads the map again after each wait). So a restart-type change or `stopForConfiguration` seen from an admitted delivery always waits for it.
- A deferred change tracked before admission waits only for the turns running then, not for this delivery. The move may still pass it: `dispatchInOrder` applies a ready deferred change before `dispatch`, and a move happens only when no other turn is active. In `routeGeminiWeb` the change is a no-op on a gemini-web home, and while it applies it holds the dispatch slot, so a fallback seat does not move.
- The delivery's move then runs at once and does not replace the change in `configurationChanges`: later deliveries still wait for the change, and the change still runs when the delivery ends.
- Any other change (hibernate, route resume, explicit restart, an account move already running) is replacing the seat now and ends by itself. The delivery's move waits for it as before.

## A change replaced by a newer save

A change that waits behind an earlier one ends with `AUTOMATIC_CONFIGURATION_SUPERSEDED` (`not_started`) when a newer save replaced its application; a model handoff revoked for a newer save ends with `AUTOMATIC_CONFIGURATION_REVOKED`. Neither files a failure report: the newer change reports its own. The same codes while the application is still the current one are reported.

## Guard and wait inventory

The allowed protection names below are data loss, wrong target, secret exposure, privilege escalation, and overwriting state. A terminal rejection exits that request; it does not authorize replay or undo an explicit Owner stop. Existing component owners retain their own implementations.

| Contact / condition | Decision and named protection | Exit / progress |
| --- | --- | --- |
| HTTP/MCP actor, target lookup, input/image validation | Keep: privilege escalation, wrong target, secret exposure | Valid request proceeds; invalid request ends with the existing error |
| Durable original save/fsync and append queue | Keep: data loss, overwriting state | Write completion releases queue; failed write rejects that request; later writes retain their chain |
| Durable ID claim / queued-only eligibility / one target lane | Keep: overwriting state through duplicate external actions; saved order | Native acceptance/error releases lane; new pending IDs drain; historical unknown IDs remain terminal and are not replayed |
| Parent exchange mutex, ready/AI-enabled check | Keep: overwriting state during module exchange; privilege escalation after explicit pause | Exchange completes/rolls back and existing ready notification drains saved inputs; pause is explicit Owner authority and ends the attempt until Owner resume |
| Fresh member read, opaque members lease | Keep: wrong target / privilege escalation after member deletion or replacement | Short read/lease completes; module resume admits new requests; revoked request ends |
| Execution factory availability, method allowlist, generation checks | Keep: wrong target, privilege escalation, overwriting retired state | Existing lifecycle rollback/recovery restores available generation; stale request ends |
| Conversation native claim / callback lifetime | Keep: data loss and duplicate/overwritten conversation history | Accepted operation retains writer lifetime until terminal; module recovery admits later requests |
| Register/admit job | Keep bookkeeping, not an acceptance prerequisite from a historical receipt | Released on completion/failure; failed projection is outside active jobs |
| Explicit stop epoch/job stop check, executionStopping wait | Keep: privilege escalation by running canceled work; wrong target during stop/restart | Stop operation settles; canceled request ends, independent later request proceeds |
| Nondeferred restart/reset barrier | Keep: wrong target and overwriting state while replacing a session | Explicit operation settles success/error; subsequent dispatch judges target afresh |
| A delivery's own account move behind a change that waits for that delivery | Remove: a circular wait, no protection (the change has not touched the seat) | The move runs at once; the change stays tracked and runs when the delivery ends |
| Restart path keeps a fallback seat whose next home is known-limited | Keep: overwriting existing state (a working seat closed for a launch that cannot answer) | The next delivery routes it; the limit reset, another save or an explicit restart also ends it |
| Deferred model/effort/fast wait before current-turn message | Remove: no allowed protection from holding an authorized steer | Input goes to current turn; captured boundary applies settings before later BellTeam delivery |
| Claude model/effort change waits for the running turn (b8) | Remove: no allowed protection; Claude's picker works mid-turn and a session-only pick leaves the new-session default untouched | Applied at once in dispatch order; a refusal while a turn runs falls to the a53 row; fast, goal, reapply and other harnesses keep the wait |
| Deferred apply refused because a new turn already runs (a53) | None held: the refusal is Aiterm's, not issued (`not_applied`, `later_effect: excluded`, no `aiterm/configure_error`) | The apply runs again when the turns running at the refusal end; it repeats only for this refusal while a turn runs. A picker refusal (`refusal.code` from `aiterm/configure_error`, a78) is never retried here: it ends the operation at once as a visible `not_applied` with its reason. A stop, another failure, or a refusal with no running turn ends the operation as before |
| dispatchInOrder acceptance serialization | Keep minimum: data loss/overwriting the same composer; prevents two launches or overlapping inputs | Prior acceptance or rejection settles; chain never awaits turn completion |
| Desired-configure-before-every-send / matching persisted audit prerequisite | Remove from message path: settings are an explicit operation, no allowed protection from delaying steer | Explicit boundary configuration owns desired apply/audit; input does not wait on missing history |
| Observation RPC and strict BOT_OBSERVATION_FAILED before native input | Remove both from ordinary input | Send goes directly to the selected agent; observation is only part of refusal recovery |
| Matching observation before absence launch or failed-record close | Keep: wrong target / overwriting a live session | Valid observation permits the operation; otherwise return the original refusal without mutation or replay |
| Temporary image and attached-file (`files`) validation/create/cleanup | Keep: secret exposure, data loss, overwriting existing files | Existing bounded read/write finishes or rejects; cleanup follows completion; borrowed files are never deleted |
| SDK connection wait and final admissionCheck | Keep: wrong target connection / privilege escalation after stop | Connection succeeds or rejects with transport deadline; next request can reconnect; no replay of uncertain call |
| pty_send require_agent | Keep: secret exposure/wrong target from typing a message into an ordinary shell | Registered agent accepts; explicit not-sent missing registration uses existing authorized wake path |
| Native receipt shape / steer-follow metadata | Keep AFTER input: data loss / wrong target from attributing answer or acceptance to unrelated work | Valid receipt tracks completion; invalid receipt records unknown/failure and ends, never resends |
| BOT_SEND_OUTCOME_UNKNOWN / resume error versus unsent classification | Keep: overwriting state from duplicate external effects | That input ends with original fact; independent later inputs remain admissible |
| Known missing-seat/registration wake and bounded just-woken readiness retry | Keep minimal: wrong target, data loss; retry only explicit not-sent | Wake or bounded refusal ends the attempt; no blind retry after uncertainty |
| Status callback before acceptance return and completion receipt tracking | Keep: data loss of durable result | Save settles before ACK; completion runs separately, does not serialize subsequent input |
| Legacy ExecutionBridge reservation/registration | Removed (a532b2 stage 1, 2026-11-23); it was never on the ordinary path | none |

Aiterm owns its native locks, queue, readiness and refusal audit. BellTeam does not duplicate those internals or use a valid caller-side proof to claim native/live success.

## Failure visibility

Original groupId and terminal failures remain in history. Accepted input with unknown completion retains the existing tracking marker; no automatic replay. Failure callback finishes before acceptance rejection. Latest failed queue projection is outside active/idle state and clears on a later accepted job. Diagnostics contain fixed stage and IDs only. Diagnostic failure does not change admission.
