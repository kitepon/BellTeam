# Process wait wiring (Phase 1 diagram, 2026-12-16)

Owner: Molly (integration). Aligned with Belorta `0b5e0347` and Flora `200da172` (L30). Spec: `/srv/bellteam/bots/bot-7b140b27/docs/process-wait-design-draft.md` v2. Hosting and lifetime: [runtime/process-wait-hosting.md](../runtime/process-wait-hosting.md).

## Wiring (assembly order)

```mermaid
flowchart LR
  Rt[application-runtime: start / close order] --> Svc[application-services]
  Svc --> Sched[BotScheduler - existing]
  Svc --> PW[members process-waits service - new, lazy like scheduler]
  Sched -->|interruptCommands also calls interrupt| PW
  Svc --> Ma[members-assembly: dependencies lazily include processWaits]
  Ma -->|members MCP tools, ownerId from caller| PW
  Svc --> LF[createLatticeEffects]
  PW -->|readModel| LF
  LF -->|schedules.read: regular rows + pw-* rows| Child[lattice child]
  Child -->|processWaits.taskEnded ids| LF
  LF -->|taskEnded ids| PW
  Svc --> Reg[bots.onRemoved -> cancelForOwner]
  Rt -->|start: reconcileBoot| PW
  Seat[seat MCP entry registration, SEC-173a] --> Ma
```

| Wire | From -> to | Contract |
| --- | --- | --- |
| W1 | `application-services` -> `ProcessWaitHost` (Belorta, `src/members/process-waits.mjs`) | built once before the scheduler: `{file: state/process-waits.json, registry, messenger (`sendmessage` wrapped in `conversationAssembly.run({kind:'scheduler'})` + `moduleOperations.withContext`, as BotScheduler's, when a conversation assembly exists), runCommand (same seat-runner choice as the scheduler), runLattice: scheduler.runLattice (lazy), paused}`; the scheduler gets `processWaits: () => host`; returned as `services.processWaits`. Before it exists: `PROCESS_WAIT_UNAVAILABLE` 503, no save; `taskEnded` answers `LATTICE_EFFECT_FAILED`. |
| W2 | members MCP tools -> service | the four tools of Belorta's port; `ownerId` is the authenticated caller; `botId` in params is rejected. No arbitrary method name crosses. |
| W3 | `createLatticeEffects` `schedules.read` -> `readSchedules(bots, waits)` | regular rows unchanged, then one row per wait in connecting / running / needs_decision / settling from `readModel()`. Either source failing throws: the child reads unknown, never gone. |
| W4 | `lattice-protocol.mjs` | the `schedules.read` item takes six optional keys `source, waitState, ownerId, leaseCount, startedAt, connect`, **all or none** (L30): `latticeObject(item, [id,name,enabled,nextRunAt], [six keys])` plus a rule that either all six are present or none. Today a single extra key fails the whole effect, so this ships in the Body first. |
| W5 | `BotScheduler.interruptCommands` | awaits the host `interruptAll()` (Belorta); `ai-control.mjs` and `stopRegisteredWork` are unchanged and `commandsConfirmed` includes the waits through the scheduler's answer. |
| W6 | Bot removal | `application-services` wraps the public `bots.remove` and calls `host.cancelOwner(id)` after it succeeds (shortcut: upgrade to a registry `onBotRemoved` hook when members adds one). |
| W7 | Seat MCP registration (SEC-173a) | the four tools are seat-MCP only; `ask_readonly` forks get 403 on start/extend/cancel; no `botId` property on any schema; the description says the wait runs on `main-server`; gemini-web seats get no tool. |
| W8 | effect `processWaits.taskEnded {ids: [pw-uuid]}` -> `{accepted: [pw-uuid]}` (child -> parent, only inside a pending root call) | new name in `LATTICE_EFFECTS` and its request/response validators in `lattice-protocol.mjs` (1-200 distinct `pw-*` ids, each <= 128 chars; `accepted` a subset of `ids`). Handler in `createLatticeEffects` calls the service `taskEnded(ids)`. No service yet or older body: `LATTICE_EFFECT_FAILED` 503, which the child treats as not accepted (no retry in that tick). |
| W9 | Body start / close | `application-runtime` start calls `await host.reconcileBoot(); host.start()` before `scheduler.start()`; close calls `host.stop()` next to `scheduler.stop()`. Records stay `settling` and are retried until the messenger and Lattice path answer (R1). |

## schedules.read extended contract (L30)

Request `{}` (unchanged). Result `{schedules: [entry]}`.

| Entry | Fields |
| --- | --- |
| regular (unchanged) | `{id, name, enabled, nextRunAt}` |
| process wait | `{id:'pw-<uuid>', name, enabled:true, nextRunAt: checkAfter ISO, source:'process_wait', waitState: connecting / running / needs_decision / settling, ownerId, leaseCount, startedAt, connect:{project,plan,task}}` |

`id` stays <= 128 printable ASCII; `nextRunAt` is never null for a wait; no command and no tail in a row (R5); closed waits are not listed. Consumers (Flora): `wait-alerts.mjs` treats the four states as alive, `nudge.mjs` reads `needs_decision` only, target `ownerId`. Validator and facade (Molly): W3, W4.

## State ownership and failure impact

- Wait records: members' service only. The parent forwards calls and holds no wait state.
- Service absent: tools refuse before any save, `schedules.read` lists regular schedules only, nothing is reported dead.
- Body older than members: forbidden by the order (Body, lattice, members); members must not expose the tools before W3, W4 and W8 are live.
