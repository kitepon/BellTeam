# `routing.decide` parent wiring (connection check)

The Body side of the Lattice child effect `routing.decide`: it lends the child the one Body-parent `ConversationRouting` instance. API keys stay in the parent.

## Path

`lattice.child` → (IPC effect, `src/lattice-ipc.mjs`) → `createLatticeEffects` (`src/lattice-facade.mjs`) → `conversationRouting.decide` (`conversation.p_decision`). The port of this effect is `integration.p_lattice_effect_routing_decide`.

`src/application-services.mjs` hands the instance it already makes to `createLatticeEffects({ ..., routing: conversationRouting })`. No second instance, and no change in `src/application-runtime.mjs`.

## Contract

| | Shape |
| --- | --- |
| Request | `{ state, questions, timeoutMs, feature }` and no other key. `feature`: exactly `'connectionCheck'`. `timeoutMs`: integer 100 to 5000. `state`: plain JSON object, at most 16 KB serialized. `questions`: 1 to 3 entries, `{ <id>: { type: 'noul', instructions, criteria: { true, false } } }`. |
| Answered | `{ answers: { <id>: { noul: <finite number> } } }`, one entry per question |
| Not answered | `{ unavailable: true }` |

- The request and result shapes are checked by `validateLatticeEffect` / `validateLatticeEffectResult` in `src/lattice-protocol.mjs` (module `lattice`), which the parent channel runs before and after the handler, as for every Lattice effect. The handler does not check them again.
- The handler calls `decide(null, { state, questions, timeoutMs, feature: 'connectionCheck' })`, writing the feature itself. It returns only `{ answers }` or `{ unavailable: true }`. The child cannot choose another feature, a provider, an endpoint or a key. `timeoutMs` is per provider, so with two providers a call takes at most about 10 s, inside the 30 s effect limit.
- The result carries no provider name, reason or error code: the child only needs answered or not.

## Fail open

Every case where there is no answer is `{ unavailable: true }`, never an error: routing or the feature off, no key, provider failure or cooldown, timeout, stale settings (`CONVERSATION_ROUTING_STALE`), unreadable settings, no routing instance. The handler catches everything from `decide`.

## What goes to the provider

`state` never carries a schedule's raw shell command (Trony's security ruling, 2027-01-02). A schedule target is described by `name`, `kind`, `at` / `until` and the fixed template name if it has one. `lattice` builds `state` and `schedules.read` must not return `command`; this wiring passes `state` on as it is.

## Refused `set_schedule` (`src/members-assembly.mjs`)

The connection check can refuse `todo connect condition add` (`LATTICE_CONNECTION_SEMANTIC_REJECTED`, a non-zero exit). Flow: [module.c4](module.c4) view `integration_schedule_connect`.

| Case | Order | Refused add | Unknown result of add |
| --- | --- | --- | --- |
| New schedule | save, then add (the id comes from the save) | remove the new schedule | schedule kept, error says so (as today) |
| Update that adds `connect` to a stored schedule without one | add, then save | nothing was saved | save, then the same error as above |
| Update of a connected schedule | save only; the registry refuses a changed `connect` | - | - |

- An update adds first because a saved `connect` cannot be taken off again (`SCHEDULE_CONNECT_CHANGE_REFUSED`), so restoring after the save is not possible.
- The add's `--reason` is `schedule.name || 'command schedule'`, never `schedule.command`: Lattice records the reason and sends it to the provider as `connectionReason`, and on an update it sees only the old stored row, so it cannot filter a command out.
- A save that fails after an accepted add is followed by `todo connect condition remove`.
- `SCHEDULE_CONNECT_FAILED` carries the refusal's `next_action` in its message and as a property. `members` must return it from `BotScheduler.runLattice` for a refused add (`src/scheduler.mjs`, today dropped).
- shortcut: a parent that stops between the add and the save leaves a connection to an unconnected schedule; `todo connect condition remove` clears it. Make it durable only if this is ever seen.

## Mixed versions

- Old Body, new child: the parent channel refuses the unknown effect for that one call (the channel stays up). The child must treat any error from `routing.decide` as unavailable.
- New Body, old child: the effect is never called.

## State

The wiring keeps no state. Failover and cooldown are `conversation`'s `src/conversation/routing-provider.machine.json`, shared with room routing and clone offload.
