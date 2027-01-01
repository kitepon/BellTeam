# Body shutdown (SIGTERM) and auth socket startup order

Owner: Molly (runtime/integration). Bug: `bug-body-restart-45s-outage-20261228` (cause proven by Enikk, `e1-enikk-root-cause`). Status: audited (`a1`, Eternity CONDITIONAL_PASS; conditions 1-5 folded in, no re-audit). C audited (`a2`, Eternity CONDITIONAL_PASS; conditions B1-B5 folded in, no re-audit). Implemented; not yet verified by a real Body restart.

## Proven causes

| # | Cause | Where |
|---|---|---|
| A1 | `stop()` of process waits and schedules clears timers only; live seat commands keep the event loop alive until SIGKILL | `members/process-waits.mjs`, `scheduler.mjs` |
| A2 | close steps run one after another and add up past the 30 s grace | `application-runtime.mjs close()` |
| A3 | the approval-box-extension child keeps its `/v1/events` stream after quiesce/exit and is killed at 5 s | `approval-box-extension/core.mjs` |
| A4 | a retired execution engine throws from `reportError` inside an unawaited promise; close() is skipped | `execution-dispatcher.mjs`, `aiterm-transport.mjs routeRetryAt` |
| E (e3) | a retired execution engine keeps its turn waits; closing the Aiterm client turns each into a new `aiterm-wait` process | `aiterm-transport.mjs waitStep`, `execution-dispatcher.mjs retire` |
| D (e4) | an aborted remote turn wait exits, but Aiterm's ssh ControlMaster keeps its stderr copy and the seat runner waits for `close` | `seat-process.mjs` |
| D2 (code) | user-tool hosts (stdio children of the Body) are stopped only on DELETE or a credential change, so a live one keeps the event loop | `remote-user-tools.mjs`, `application-runtime.mjs close()` |
| B | auth caller sockets start after `conversationAssembly.initialize()` / `conversation.initialize()` (7-9.5 s of the gap) | `application-services.mjs` |
| C (e2) | `latticeModule.close()` waited on chart reads and on a `nudge` in flight until SIGKILL; the facade had no close for its timers | `module-process.mjs close()`, `lattice-facade.mjs` |

## Shutdown flow

Flows: dynamic view `runtime_body_shutdown` in [module.c4](module.c4).

The kill starts before `directMessages.stop()`, so commands end even if the grace runs out. When the `seat-clones` child is present, its close (`seatClonesModule`) keeps its current place, before lattice and the providers its effects call.

## Contracts

### D: stopped runs and user-tool hosts (Molly)

- Seat runs: [execution.md "Stopped seat runs"](execution.md#stopped-seat-runs-child-exit-ends-the-wait).
- New `userToolRelay.closeAll()`: a close step directly after the `remoteSeatServer` listener closes. It stops every host (stdin end + SIGTERM, as DELETE does) and refuses to start another. It does not wait; each host's handle ends with its exit. Every host exit, stopped or not, destroys that host's stdio (a self-exited host has left the map, so `closeAll()` cannot reach it later). Inside the relay pending calls get `USER_TOOL_EXITED` (the client only sees its connection dropped, as the listener is already closed); the next Body adopts the client's session as after any restart.

The relay's states are [user-tool-relay.machine.json](../../../../src/user-tool-relay.machine.json) (`diagrams show integration-user-tool-relay`).

### A1: kill on stop (Velota, members)

New `scheduler.shutdownCommands(): Promise<void>`.

- It sets a **stopping flag synchronously first**, then aborts every schedule command job and every process-wait job and awaits them. `global_pause` and the AI pause state are not touched.
- While the flag is set, `ProcessWaitHost.exited()` only saves the record as `settling` (`interrupted` / `body_restarted`): no Lattice call, no notice. The next boot's `tick()` settles it and notifies (`reconcileBoot()` does not handle `settling` records).
- No new command starts: a `startWait()` that was waiting for its Lattice connect records `settling` / `body_restarted` after the answer and does not spawn; the scheduler checks the flag before `claimDue` and before running a command.
- A `once` schedule aborted by the stop is **not re-run** (same rule as waits). During the stop one message "interrupted by a Body restart, not re-run" is saved to the owning Bot, or to the task's lane Bot when the schedule is connected to a task (the durable messenger still saves: conversation closes later). A repeating schedule simply runs at its next time.

Failure: `killGroup` errors are logged. For a wait the next boot's `reconcileBoot` kills the recorded pgid; a schedule command has no saved pgid, so nothing kills a survivor after the Body is gone except the container teardown. No command is re-run.

### A2: parallel child close (Molly)

The four module children are **not** all independent: approval-box-extension calls Lattice through its effects and Lattice asks it for openCards; a step cut between them ends unknown and is reissued only after 15 min. So: close approval-box-extension **then** lattice; that pair runs in parallel with work-graph (`Promise.allSettled`). Auth-mediation closes after conversation and transport and before members and usage, which its calls need, so its sockets are not down earlier than today. No step is cut or given a timeout. One failing close does not skip the others; errors aggregate as today. `BODY_STOP_SLOW` names each child.

### A3: event stream released on exit and disconnect (Delta, approval-box-extension)

Release in the dispatcher's `exit` and `disconnect()`, **not** in `quiesce` (an in-flight refresh can reopen the stream after quiesce). The release aborts the stream, wakes the reconnect backoff sleep and ends the pairing poll loop. No root call can run after `exit`; a quiesce followed by resume keeps its stream. `disconnect()` needs it because `module-process close()` waits for the child without a kill after a failed drain.

### A4: retired report is dropped (Kilo, execution)

`reportError` of a `discarding` / `retired` generation returns without recording and without throwing; other `alive()` checks are unchanged. A lost diagnostic of a retired generation is accepted; its successor observes the same seats.

### E: execution ends its turn waits (Kilo, execution)

In the `conversation, transport` step, engine dispose ends the engine's turn waits and starts no new one, before `transport.client.close()`. Nothing is settled or recorded; the next Body resumes as after a kill. Diagrams and records: [execution wait-contract](../execution/wait-contract.md) "Body shutdown ends turn waits".

### B: sockets first (Molly)

The auth-mediation block (child, facade, caller sockets, relay) moves above both conversation initialize paths (`conversationAssembly.initialize()`, which production takes, and the legacy `conversation.initialize()`). It uses only `bots`, usage credentials, diagnostics, the provider ingress and lazy reporters, all built before; the terminal key loader still starts after the relay. Nothing waits for it, as today. If the child is not ready the sockets answer "not running", as today.

### C: lattice close (Molly; cause `e2-enikk-close-hang-root-cause`)

The 2026-12-29 11:22:56 JST swap still ended in SIGKILL: `latticeModule.close()` waited on chart reads and on a `nudge` in flight (seen to run 160 s).

- Facade `stop()`, the first close step: timers cleared, unsent `nudge` / `deliver` dropped, no new `nudge`, `refresh` or `deliver`. From here on no facade refusal is filed to BugHub: the planned close itself cuts reads (the child group is killed) and seals writes, so each caller still gets its error but it is not an outage (bug-875b8287f496-r19). A failure before `stop()` is filed as before. Seat writes are still taken (seat MCP and the approval box are still open).
- Facade `close()`, between `approvalsModule.close()` and `latticeModule.close()`: new writes are refused (`FACADE_CLOSING`), and every accepted write is waited for, including those still queued in the parent (the child's drain cannot see them). The sweep is not waited for, nor what is queued behind its lane (`link`, `unlink`: their caller, the approval box, is already closed). Bound 60 s, so a hung child cannot hold the close here.
- `module-process close()` of a module that declares `readOnly` or `abandonOnClose` (lattice) waits for the other calls only (module-process.md). Reads still running after that end by killing the child's process group; their callers get the failure.
- A root `nudge` in flight is not waited for either (`lattice-process.mjs` declares it abandonable). Nobody waits on its result, the next Body's tick sweeps again, and Docker kills it at 30 s today. A prompt may be sent twice, as today. Seat writes and `deliver` are still waited for under the existing 60 s drain budget. `nudge` is not classified as a read: an exchange waits for it and never replays it.
- `module-process close()` calls `beforeExchange()` while the child still accepts requests, as `replace()` does: auth-mediation ends its session-long `provider-open` calls before the drain waits.

| When the Lattice child closes with | What happens |
|---|---|
| only reads and/or a `nudge` running | group killed, closed |
| a seat write or `deliver` running | waited for, then group killed (reads or `nudge` left) or quiesce/exit, closed |
| the drain budget spent | disconnect, wait for the child to end, error aggregated (unchanged) |

Not covered: the approval-box `ownerScan` still in flight delays `approvalsModule.close()` (9.5 s measured; Delta), and `nudge` itself is not abortable (Flora).

## What a stop does to work in flight

The Body itself: [body-lifecycle.machine.json](../../../../src/body-lifecycle.machine.json) (`diagrams show integration-body-lifecycle`). Process waits and schedules keep their own machines in `src/members/`.

| When, during a stop | What happens |
|---|---|
| a wait command runs | killed, saved `settling`; the next boot's `tick()` settles it and notifies |
| a `once` schedule command runs | aborted, message saved; stays disabled and is not re-run |
| a repeating schedule command runs | aborted; it runs at its next scheduled time |
| a close step fails | the next steps still run; `APPLICATION_CLOSE_FAILED` after all of them |
| a lattice facade call is refused | the caller gets the error, nothing is filed; the next Body files again |
| an accepted lattice write is still queued | the facade waits for it, then closes the child; only new writes are refused |
| a turn wait runs or is about to start | parked, its process killed; nothing saved, the next boot resumes from `execution-activity.json` |
| an Owner or direct turn runs at `directMessages.stop()` | the turn is not waited for ([message receipt](../integration/message-receipt.md#close-at-body-shutdown)); one that ends before `directMessages.close()` saves its reply |
| the same turn at `directMessages.close()` | late callbacks write nothing: the receipt keeps its saved status and no reply row comes from this delivery |
| a direct input is not yet given to the transport | refused `BOT_UPDATE_HOLD` / `not_started`; stays `queued` and the next boot delivers |
| a second SIGTERM | the same `stop()` promise |
| the grace expires | Docker kills the process; the next boot runs `reconcileBoot` for waits with a saved pgid |

## Not decided here

- The former single `directMessages` close was slow because it waited for running turns (e5); it no longer does ([contract](../integration/message-receipt.md#close-at-body-shutdown)).
- Why `transport.close` (15 s) was slow is not proven; a fix needs its own cause. Contact 10 s + transport 15 s stays under the 30 s grace only as long as those two bounds hold.

## Acceptance

Restart of a Body with a running wait command and an open Approval Box stream: it exits on its own (no SIGKILL in the dockerd journal), the wait's notice arrives after boot, and the auth caller socket is back before conversation is ready.
