# C# state machine runner (working diagrams of task ma1, removed again in the same branch)

## Function

```mermaid
flowchart LR
  app["Windows / Linux / Android module"] -->|definition, guards, actions, saved| runner["BellTeam.Core StateMachineRunner"]
  runner -->|transition| xstate["XState for .NET 0.1.0-beta.1"]
  runner -->|save| app
```

## Data flow

```mermaid
sequenceDiagram
  participant A as app module
  participant R as StateMachineRunner
  participant X as XState
  A->>R: definition and saved state
  R->>X: transition(state, event)
  X-->>R: next state and effects
  R->>A: action calls, then onChange(save)
```

## State

| State | Event | Next state |
|---|---|---|
| - | start, no saved state | Resting or Armed |
| - | start, saved state accepted | Armed with the remaining time, or Resting |
| - | start, saved state rejected | as without a saved state; onSaveRejected |
| Resting | an event enters a state with after | Armed |
| Armed | an event leaves that state | Resting |
| Armed | the timer fires | the state it leads to |
| Resting, Armed | Stop() | ended |
