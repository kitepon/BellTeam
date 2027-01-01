# State machine runner (Swift)

The Swift form of `src/diagrams/runner.mjs`. Contract and ports: [the diagrams module](../diagrams/README.md#public-contract); the trace files in `diagrams/traces/` must pass in every language.
It interprets the portable subset itself with XState 5's rules: SwiftXState cannot load a definition to run it.
Files: `ios/BellBot/BellBot/Core/StateMachineRunner.swift`, `StateMachineDefinition.swift`.

## Use it in the app

- The machine file lies beside the Swift code that runs it. `xcodegen generate` adds it to the app bundle, which is flat, so its name is unique in the app. Write its name whole in the code: `StateMachineRunner("seat-approval.machine.json")`.
- `take("SENT")` sends an event and says whether the current state had a transition for it. Where the code refused or ignored such a case, it does so when the answer is `false`. `isIn("operation.sending")` reads the state.
- The runner is an `ObservableObject`: it publishes before a step that changes something. A view holds it as `@StateObject`; a model passes its `objectWillChange` on.
- `StateMachineRunnerTests` loads every machine file of the bundle; a file that is missing or outside the subset stops the app where it is first used.

## What goes in and out

The owning feature gives `StateMachineRunner` the definition, guards, actions and saved bytes, then sends events and calls `stop()`.
The runner reads the definition through `OrderedJSON`, which keeps the order of its states; `StateMachineDefinition.inspect` checks its keys and names, and the runner builds the state tree and puts the saved state into it.
Timers are set and cancelled on a `StateMachineClock`, which reports an elapsed timer back.
The owning feature gets the named actions in order, then `onChange` with id, version, value and timers, which it stores; it also gets `onSaveRejected`.

One step is exit, transition, entry; its effects are the timers, then the actions in order.
The runner writes no file; the owning feature stores what `save()` returns. It runs on the main actor.

## Its own life

After a restart the owner creates a runner with the stored bytes; a timer that fell due meanwhile fires at once, in order of its due time.
A circle of `always` transitions throws after 1000 steps instead of hanging the app. An action error raised by a timer has no caller and is logged.
