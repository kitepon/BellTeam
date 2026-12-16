# Process wait wiring (Phase 1 diagram, 2026-12-16)

Owner: Molly (integration). Spec: `/srv/bellteam/bots/bot-7b140b27/docs/process-wait-design-draft.md` v2. Hosting and lifetime: [runtime/process-wait-hosting.md](../runtime/process-wait-hosting.md).

## Wiring (assembly order)

```mermaid
flowchart LR
  Rt[application-runtime: start / close order] --> Svc[application-services]
  Svc --> Sched[BotScheduler - existing]
  Svc --> Host[ProcessWaitHost - new, lazy like scheduler]
  Svc --> Ma[members-assembly: dependencies lazily include processWaits]
  Ma -->|fixed methods processWaits.start/list/extend/cancel/cancelOwner| Host
  Svc --> LF[createLatticeEffects]
  Host -->|provider.read| LF
  LF -->|schedules.read: existing list + process waits| Child[lattice child]
  Svc --> Ctl[AiControl.stopAll: stopRegisteredWork scheduler + processWaits]
  Svc --> Reg[bots.onRemoved -> host.cancelOwner]
  Seat[seat MCP entry registration, SEC-173a] --> Ma
```

| Wire | From -> to | Contract |
| --- | --- | --- |
| W1 | `application-services` -> `ProcessWaitHost` | built once beside `scheduler` with the same `registry`, `messenger`, `runCommand`, `paused`, `assertWorkAllowed` and `lattice` run path; exposed to members-assembly through the lazy `dependencies()` getter. Before it exists: `PROCESS_WAIT_UNAVAILABLE` 503, no save. |
| W2 | `members-assembly` effect switch -> host | five new fixed methods only (no arbitrary method name). `ownerId` is the parent's authenticated caller; `botId` in params is rejected `INVALID`. |
| W3 | `createLatticeEffects` (`schedules.read`) -> host provider | `readSchedules(bots, processWaits)`: existing regular entries unchanged, then one entry per wait whose status is connecting, running, needs_decision or settling. A provider failure throws, so the child reads "unknown", never "gone". |
| W4 | `lattice-protocol.mjs` validator | the item check becomes `latticeObject(item, [id, name, enabled, nextRunAt], [source, waitState, ownerId, leaseCount, startedAt, connect])`. Today the keys are exact and one extra key fails the whole effect, so the Body must ship W4 before lattice or members (R7 step 1). |
| W5 | `AiControl` | `stopRegisteredWork({bots, transport, scheduler, processWaits})`; `commandsConfirmed` requires both. |
| W6 | registry removal | `BotRegistry.remove` -> `host.cancelOwner(botId)` (kill group, `condition remove`, `told:true`). |
| W7 | Seat MCP registration (SEC-173a) | the four tools are registered in the seat MCP only; `ask_readonly` forks get `403` on start/extend/cancel; no `botId` property on any of the four schemas; the description says the wait runs on `main-server`. gemini-web seats get no tool. |

## schedules.read extended contract

Request: `{}` (unchanged). Result: `{schedules:[entry]}`.

| Entry kind | Fields |
| --- | --- |
| regular (unchanged) | `{id, name, enabled, nextRunAt}` |
| process wait | `{id:'pw-<uuid>', name, enabled:true, nextRunAt: checkAfter ISO, source:'process_wait', waitState: connecting / running / needs_decision / settling, ownerId, leaseCount, startedAt, connect:{project,plan,task}}` |

Rules: `id` stays <= 128 printable ASCII (the validator's `sendText`); `nextRunAt` is never null for a wait; the command and the tail are never in the entry (R5); closed waits are not listed. Consumers: `wait-alerts.mjs` treats the four states as alive; `nudge.mjs` reads `needs_decision` only. Owner of the validator and facade: Molly. Owner of the consumers: Flora.

## State ownership and failure impact

- The host is the only writer of wait records; members is the only definition of the transitions; the parent only forwards calls.
- Host unavailable: tools refuse before any save, `schedules.read` lists regular schedules only, nothing is reported dead.
- Validator not yet extended (Body older than members): members must not expose the tools. That is why the order is Body, lattice, members.
