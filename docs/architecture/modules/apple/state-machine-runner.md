# State machine runner (Swift)

The Swift form of `src/diagrams/runner.mjs`. Contract and ports: [the diagrams module](../diagrams/README.md#public-contract); the trace files in `diagrams/traces/` must pass in every language.
It interprets the portable subset itself with XState 5's rules: SwiftXState cannot load a definition to run it.
Files: `ios/BellBot/BellBot/Core/StateMachineRunner.swift`, `StateMachineDefinition.swift`. No screen uses it yet (the apps move their state diagrams onto it next).

## Function diagram

```mermaid
graph LR
  owner[owning feature] -->|definition, guards, actions, saved| runner[StateMachineRunner]
  owner -->|send event, stop| runner
  runner -->|keys and names| definition[StateMachineDefinition.inspect]
  runner -->|set and cancel timers| clock[StateMachineClock]
  clock -->|timer elapsed| runner
  runner -->|named actions, onChange, onSaveRejected| owner
```

## Data flow

```mermaid
graph LR
  json[*.machine.json bytes] --> ordered[OrderedJSON keeps state order]
  ordered --> nodes[state tree]
  saved[saved bytes] --> nodes
  event[event] --> step[one step: exit, transition, entry]
  nodes --> step
  step --> effects[timers, then actions in order]
  effects --> save[id, version, value, timers]
  save --> store[(store of the owning feature)]
```

The runner writes no file; the owning feature stores what `save()` returns. It runs on the main actor.

## State transitions

```mermaid
stateDiagram-v2
  [*] --> Refused: definition outside the subset, unknown target, name without a function (init throws)
  [*] --> Running: no save (initial state)
  [*] --> Running: save fits, or migrate fits it (remaining time kept)
  [*] --> Running: save does not fit (initial state, onSaveRejected)
  Running --> Running: event or elapsed timer (one at a time)
  Running --> Running: action throws (every effect runs, state saved, then the error is thrown)
  Running --> Finished: top-level final state
  Finished --> Finished: event (ignored)
  Running --> Stopped: stop() (timers cleared)
  Stopped --> Stopped: event (ignored)
```

After a restart the owner creates a runner with the stored bytes; a timer that fell due meanwhile fires at once, in order of its due time.
A circle of `always` transitions throws after 1000 steps instead of hanging the app. An action error raised by a timer has no caller and is logged.
