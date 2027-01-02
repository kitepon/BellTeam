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

## Mixed versions

- Old Body, new child: the parent channel refuses the unknown effect for that one call (the channel stays up). The child must treat any error from `routing.decide` as unavailable.
- New Body, old child: the effect is never called.

## State

The wiring keeps no state. Failover and cooldown are `conversation`'s `src/conversation/routing-provider.machine.json`, shared with room routing and clone offload.
