# Relaunch a live seat whose launch predates the current rules (2026-12-10)

Owner: Kiro (execution, seat lifecycle). Port owner: Belota (members, `profile.rulesRevision`). Chart: base-gaps-20261210/t04-kiro-relaunch-on-rules.

Why: after the 20:55 JST common-rules render, live seats kept the old rules until someone restarted them (5 Mac seats). A CLI reads its rules once at launch (container: `bots/<id>/AGENTS.md` plus the CLI homes; remote: `launchContext` at `agent_launch`), so a seat that launched earlier never sees a later render.

## Contract

| Item | Contract |
| --- | --- |
| `rulesRevision` | first 16 hex of sha256 over the static layers a launch would write (common, user rules, job-title rules, bot rules; no short-term memory, no `binding` fields). Derived by members, not stored. |
| Port (members, new) | request `profile.rulesRevision {botId}` -> `{rulesRevision}`; facade `bots.rulesRevision(botId, context)`. Reads only; writes nothing. `profile.startup` and `profile.launchContext` return the same value for the text they composed. |
| Record (execution) | the runtime launch record of the session (`runtime-launches.json`, `recordRuntimeLaunch` seat fields) gains `rules`: the `rulesRevision` of the launch. No record or no `rules` (launched before this change) = unchanged, never relaunched on this ground. |
| Check (execution) | in the delivery path next to `seatTargetChanged(bot)`: `seatRulesChanged(bot)` = recorded `rules` present and different from `bots.rulesRevision(bot.id)`. A failed read of the revision = unchanged (a delivery is never refused for it). |
| Action | the seat is idle at the delivery boundary (same condition as the target move: not `busy`, no pending child deliveries) and not in use by BellTeam (below): close it and wake fresh with the new rules, then deliver. A running turn keeps its delivery; the next delivery after it ends moves the seat. No wake without a delivery, no wake message (Owner 11/28). |
| Seat in use (95f155b7) | Aiterm's `idle` says the CLI turn ended, not that BellTeam read it: steered deliveries drain their waits one at a time (`#seatWaits`) and read the answer after that, and `pty_close` deletes the launch record they read (`EXECUTION_STALE_GENERATION`). In use = `SeatActivity` holds another activity of this Bot whose `nativeSession` is that session and which is not `nativeUnconfirmed`: an unfinished delivery job, or a turn watch. A delivery still waiting for its dispatch slot has no `nativeSession` and does not count; a `nativeUnconfirmed` job no longer waits on the seat and does not count. |
| Other closes under the same rule | the gemini-web return from a fallback seat (`routeGeminiWeb`: the delivery stays on the fallback seat; also while a dispatch or wake of the Bot is in flight, because that delivery has no `nativeSession` yet) and the old-seat close (`closeOldSeats`, per old session: next tick). Account moves (`switchAccount` from `dispatch`) keep their wider gate (any other activity of the Bot). |

## State transition of a live seat

```mermaid
stateDiagram-v2
  [*] --> Live: wake / agent_launch (record: target, rules = R1)
  Live --> Live: delivery, seat busy (turn keeps running, old rules until it ends)
  Live --> Live: delivery, rules R1 = now (deliver)
  Live --> Live: delivery, seat idle, rules R1 != R2, seat in use (deliver on this seat)
  Live --> Closing: delivery, seat idle and not in use, rules R1 != R2 (seatRulesChanged)
  Closing --> Live: pty_close ok -> wake fresh (record rules = R2) -> deliver
  Closing --> Closing: close failed -> RESTART_CLOSE_FAILED, nothing launched (restart-resume.md contract)
```

```mermaid
flowchart LR
  Render["common / job-title / user rules render (members)"] --> Rev["profile.rulesRevision {botId} -> R2"]
  Delivery["delivery to a live seat (execution submit)"] --> Check["seatRulesChanged: record.rules vs R2"]
  Rev --> Check
  Check -->|"same / no record / read failed"| Send["deliver as today"]
  Check -->|"differs, but busy or in use"| Send
  Check -->|"differs, seat idle and not in use"| Move["changeSession pty_close + wake (container and remote)"]
  Move --> Record["recordRuntimeLaunch rules = R2"]
  Record --> Send
```

Self-exit of the in-use condition: each counted activity ends by itself (job release after its turn wait and answer read; watch end; stop), and the next delivery or old-seat tick looks again; no delivery is refused or delayed by it. Protection named: overwriting existing state (the launch record that accepted deliveries are still reading).

Self-exit: the guard is a close of an idle seat, and its exit is the wake in the same step; a close that Aiterm refuses leaves the seat as it is and the delivery goes on (not refused). The record is written by the launch, so a seat that relaunched once never matches the old revision again. Protection named: overwriting existing state is not at risk (the relaunch resumes through Throughline memory like any wake); the aim is the Owner's rules reaching the seat.

## gemini-web seats

A gemini-web seat has no launch record, so the check above does not cover it. Its launch is the first message of a blank chat: gemini-web records the `rulesRevision` of that start context with the chat and, at the head of the next delivery, leaves a chat whose revision differs (or was never recorded) for a blank one. Contract and state row `gw-turn-rules`: [gemini-web README](../gemini-web/README.md). Same limits as for CLI seats: a running turn is not cut, and no seat is woken without a delivery.

## Not in this change

A seat that never gets another delivery keeps its old rules until its next delivery (no timer, no proactive wake). A turn in progress is never cut. Rules the CLI re-reads without a relaunch are out of scope.
