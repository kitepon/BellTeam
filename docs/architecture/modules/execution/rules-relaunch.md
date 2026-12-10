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
| Action | the seat is idle at the delivery boundary (same condition as the target move: not `busy`, no pending child deliveries): close it and wake fresh with the new rules, then deliver. A running turn keeps its delivery; the next delivery after it ends moves the seat. No wake without a delivery, no wake message (Owner 11/28). |

## State transition of a live seat

```mermaid
stateDiagram-v2
  [*] --> Live: wake / agent_launch (record: target, rules = R1)
  Live --> Live: delivery, seat busy (turn keeps running, old rules until it ends)
  Live --> Live: delivery, rules R1 = now (deliver)
  Live --> Closing: delivery, seat idle, rules R1 != R2 (seatRulesChanged)
  Closing --> Live: pty_close ok -> wake fresh (record rules = R2) -> deliver
  Closing --> Closing: close failed -> RESTART_CLOSE_FAILED, nothing launched (restart-resume.md contract)
```

```mermaid
flowchart LR
  Render["common / job-title / user rules render (members)"] --> Rev["profile.rulesRevision {botId} -> R2"]
  Delivery["delivery to a live seat (execution submit)"] --> Check["seatRulesChanged: record.rules vs R2"]
  Rev --> Check
  Check -->|"same / no record / read failed"| Send["deliver as today"]
  Check -->|"differs and seat idle"| Move["changeSession pty_close + wake (container and remote)"]
  Move --> Record["recordRuntimeLaunch rules = R2"]
  Record --> Send
```

Self-exit: the guard is a close of an idle seat, and its exit is the wake in the same step; a close that Aiterm refuses leaves the seat as it is and the delivery goes on (not refused). The record is written by the launch, so a seat that relaunched once never matches the old revision again. Protection named: overwriting existing state is not at risk (the relaunch resumes through Throughline memory like any wake); the aim is the Owner's rules reaching the seat.

## Not in this change

A seat that never gets another delivery keeps its old rules until its next delivery (no timer, no proactive wake). A turn in progress is never cut. Rules the CLI re-reads without a relaunch are out of scope.
