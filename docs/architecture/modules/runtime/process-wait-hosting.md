# Process wait hosting in the Body parent (Phase 1 diagram, 2026-12-16)

Owner: Molly (runtime). Aligned with Belorta [members/process-waits.md](../members/process-waits.md) (`belota/process-wait-diagrams` @ `0b5e0347`) and Flora [lattice README L30](../lattice/README.md) (`flora/process-wait-lattice-diagram-20261216` @ `200da172`). Spec: `/srv/bellteam/bots/bot-7b140b27/docs/process-wait-design-draft.md` v2 (R1-R7, A1-A6; Owner approved 2026-12-16 20:05 JST). Store, state machine, tick, process cancel sequence and the four MCP tools are members' (Belorta). The nudge and the `schedules.read` consumer are lattice's (Flora). This file pins only where the members service runs and what the parent wires. No code before these diagrams agree (R7).

## Function: where each part runs

```mermaid
flowchart TD
  Seat[Seat MCP: start/list/extend/cancel_process_wait<br/>SEC-173a registration] --> Mcp[members process-waits-mcp<br/>ownerId = caller, no botId, fork 403]
  Mcp --> Svc
  subgraph Parent[Body parent process - never swapped by a module exchange]
    Svc[members process-waits service, source Belorta<br/>instantiated by application-services beside BotScheduler<br/>store process-waits.json, bootId, pgid] --> Run[runtime.runShellCommand<br/>sh -c in owner.project, Body container]
    Svc -->|condition add/resolve/remove as ownerId| Fac[facade.run via scheduler.runLattice]
    Svc -->|notices to ownerId only| Msg[messenger.sendmessage]
    Sch[BotScheduler.interruptCommands] -->|interrupt| Svc
    Reg[BotRegistry.remove] -->|cancelForOwner| Svc
    Boot[Body start] -->|reconcileBoot| Svc
    Svc -->|readModel| Eff[lattice-facade: schedules.read rows]
    TE[lattice-facade: effect processWaits.taskEnded] -->|taskEnded ids| Svc
  end
  Eff --> Child[lattice child: nudge.mjs / wait-alerts.mjs]
  Child -->|taskEnded ids from memo cards done / retired| TE
```

## Pins

| Pin | Contract |
| --- | --- |
| Hosting | The service runs in the Body parent like `BotScheduler.commandJobs`. A members, lattice or conversation module exchange replaces a module child, never the parent, so a running wait survives every hot swap. A module child holds no process, pgid or timer for a wait. The module split is: members owns the source and the state machine, the parent owns the object's lifetime and its calls. Belorta to confirm the source file sits in the parent-loaded set like `scheduler.mjs`. |
| Process lifetime | Body container restart ends every wait: `reconcileBoot(currentBootId)` at start kills `-pgid` of a record with another bootId and settles `interrupted` / `body_restarted`. Never re-run. A Body image swap (R7 step 1) is that restart: waits open then end `interrupted` and the owner is told once. |
| Execution host | `main-server` Body container, `cwd: owner.project`, the existing `runShellCommand` (no new UID, env or path rights). With a seat runtime the runner is `createSeatProcessRunner`, which reports the sudo entry's pid through `onSpawn` (so `pidAlive` is true); the seat wrapper owns the group, so Belorta's `killGroup` must tolerate EPERM and the abort signal does the stopping. Remote seats keep seat-CLI background waits (A6b). |
| Calls into the service (parent -> members service) | `interrupt()`, `reconcileBoot(bootId)`, `cancelForOwner(ownerId)`, `readModel()` (Belorta's port) and `taskEnded(ids)` (new, requested from Belorta: cancel the group, save `settling` / `task_ended`, `told:true`, return the accepted ids without waiting for a Lattice write; the service `tick()` writes it, because this effect runs inside a lattice root call and a module exchange holds new writes). Tool calls arrive through the members MCP with `ownerId` captured from the authenticated caller. Before the service exists (startup window) every call is refused `PROCESS_WAIT_UNAVAILABLE` 503 before any save. |
| Pause | No `ai-control.mjs` change (Belorta, same as spec). `BotScheduler.interruptCommands()` also awaits `interrupt()`; `commandsConfirmed` in `stopRegisteredWork` is true only if both confirmed. Resume: the service retries its `settling` notices; nothing re-runs. |
| Shutdown | `application-runtime` close: `interrupt()` through the scheduler stop path, then `scheduler.stop()`. A record left open at the next boot is reconciled by bootId. |
| Calls out | `schedules.read` rows and the effect `processWaits.taskEnded`, see [integration wiring](../integration/process-wait-wiring.md). |
| State owner | Record, transitions, `told`: members. Lattice 接続 truth: Lattice. The parent holds no wait state of its own. |
| Failure | Lattice write unknown or refused: the service stays `settling` (retry every tick) until Lattice ok/unchanged/not-found AND `told` (R1). The parent never drops a wait; a refused `taskEnded` is repeated by the child next tick and, at worst, caught by the lease-expiry check. |

## R7 rollout and swap order

One train, Centi rabbit pre-accept: Body -> lattice -> members.

1. **Body**: parent wiring, `schedules.read` accepting the six optional row keys, effect `processWaits.taskEnded`. No `pw-*` row can exist yet, so nothing changes visibly.
2. **lattice child**: reads the rows, keeps them alive in L28, nudges `ownerId`, sends `taskEnded`. A child older than the body is unaffected (no rows). A child newer than the body gets `LATTICE_EFFECT_FAILED` for `taskEnded` (not accepted, no retry in that tick) and sees no rows.
3. **members**: only now exposes `start_process_wait`.

Rollback is the reverse; a Body rollback ends open waits as `interrupted` (told once).

## Open items

- Belorta: add `taskEnded(ids)` to the `process-waits` port; confirm source placement above; the record file stays members-owned.
- Flora: none for runtime; confirm that the six keys all-or-none rule below matches the child.
