# Process wait hosting in the Body parent (Phase 1 diagram, 2026-12-16)

Owner: Molly (runtime). Contract source: `/srv/bellteam/bots/bot-7b140b27/docs/process-wait-design-draft.md` v2 (R1-R7, A1-A6; Owner approved 2026-12-16 20:05 JST). Store, state machine, runner logic and the four MCP tools belong to members (Belorta, [members diagrams](../members/schedules.md)); the `schedules.read` consumer belongs to lattice (Flora). This file pins only what the Body parent hosts and how it wires it. No code changes before these diagrams are accepted (R7).

## Function: where each part runs

```mermaid
flowchart TD
  Seat[Seat MCP: start/list/extend/cancel_process_wait<br/>registered by the seat-MCP registration, SEC-173a] --> Tools[members tool handlers<br/>caller = ownerId, no botId parameter]
  Tools -->|fixed parent port processWaits.*| Host
  subgraph Parent[Body parent process - never swapped by a module exchange]
    Host[ProcessWaitHost: one object, same lifetime as BotScheduler<br/>runner, child process groups, pgid, bootId] --> Run[runShellCommand - the existing BotScheduler runCommand<br/>sh -c command in owner.project inside the Body container]
    Host --> Store[(process-wait record file<br/>one writer: the host)]
    Host -->|todo connect condition add/resolve/remove schedule:pw-id| Fac[facade.run via scheduler.runLattice, caller = ownerId]
    Host -->|settle notice + needs_decision notice| Msg[messenger.sendmessage to ownerId]
    Ctl[AiControl.stopAll -> stopRegisteredWork] -->|interruptCommands + host.interruptAll| Host
    Reg[BotRegistry.remove] -->|host.cancelOwner| Host
  end
  Host --> Read[schedules.read provider: active/settling waits]
  Read --> Eff[lattice-facade createLatticeEffects: schedules.read]
  Eff --> LatticeChild[lattice child: nudge.mjs / wait-alerts.mjs]
```

## Pins

| Pin | Contract |
| --- | --- |
| Hosting | The runner, every child process group and the record store live in the Body parent next to `BotScheduler.commandJobs` (the same reason: a members, lattice or conversation module exchange replaces a module child, never the parent, so a running wait survives every hot swap). A module child holds no process, no pgid and no timer for a wait. |
| Process lifetime | Body container restart ends every wait: reconciliation by `bootId` (record `bootId !== currentBootId`) kills `-pgid` (SIGTERM, 250 ms, SIGKILL, ignore ESRCH) and moves the record to `settling` (`interrupted`, `body_restarted`). Never re-run. A Body image swap (R7 step 1) is exactly this restart; waits started before it end `interrupted` and the owner is told once. |
| Execution host | `main-server` Body container only, `cwd: owner.project`, via the existing `runShellCommand`; no new UID, env or path rights. Remote seats keep seat-CLI background waits (A6b). |
| Port in (members -> parent) | `processWaits.start/list/extend/cancel` (fixed method union, args exactly as spec 2.1, `ownerId` captured by the parent from the authenticated caller, never from params), plus `processWaits.cancelOwner {botId}`. Same lazy-dependency shape as `dependencies().scheduler`: before the host exists (startup window) the call is refused `PROCESS_WAIT_UNAVAILABLE` 503 before any save. |
| Port out (parent -> lattice child) | Effect `schedules.read`, extended result, see [integration wiring](../integration/process-wait-wiring.md#schedulesread-extended-contract). |
| AiControl | `stopRegisteredWork` calls `host.interruptAll()` beside `scheduler.interruptCommands()` before the barrier completes; `commandsConfirmed` is true only if both confirm. Pause is a stop (kill group, `settling`, `global_pause`); resume retries the `settling` notice; nothing re-runs. |
| Shutdown | `application-runtime` close order: stop accepting, `host.interruptAll()`, then `scheduler.stop()`. A record left in connecting/running/needs_decision at the next boot has a different bootId and is reconciled as above. |
| State owner | State machine, record schema and transitions: members (Belorta). Process groups, bootId and the record file writer: the host (one writer). Lattice 接続 truth: Lattice. |
| Failure | Lattice write unknown or refused: `settling` retried every tick until Lattice ok/unchanged/not-found AND `told` persisted on accepted delivery (R1). Messenger unavailable at startup: same retry. The host never drops a record while `settling` or `told=false`. |

## Data flow and state ownership

| Datum | Writer | Readers | Notes |
| --- | --- | --- | --- |
| process-wait record | host (parent) | members tools (via port), schedules.read provider | tail only to the owner (R5); never to the Lattice journal |
| `schedule:pw-<uuid>` 接続 | Lattice child (via facade.run) | nudge.mjs, wait-alerts.mjs | kept OPEN through `needs_decision` (A2) |
| `schedules.read` entries | provider (host) + existing schedules | lattice child | `enabled:true`, `nextRunAt = checkAfter` |

## R7 rollout and swap order

One train: Body (container) -> lattice -> members, with Centi rabbit pre-accept.

1. **Body** ships the parent host, the extended `schedules.read` validator and the facade wiring, with no seat tool exposed yet (members still old).
2. **lattice** ships `nudge.mjs` / `wait-alerts.mjs` that understand `source:'process_wait'`. An older lattice child receiving the extended entries sees `enabled:true` and a non-null `nextRunAt`, so it never reports `pw-*` as dead (Flora to confirm it ignores unknown keys).
3. **members** ships the four tools. Only now can a seat create a wait.

Rollback is the reverse order; rolling back Body while waits are open interrupts them (reported once).

## Open items handed to the owners (not decided here)

- Belorta: record file location inside members state vs a parent file (this file only requires one writer, the host, and survival across module exchanges).
- Flora: nudge text and the `again-window` signature (spec 3.3).
