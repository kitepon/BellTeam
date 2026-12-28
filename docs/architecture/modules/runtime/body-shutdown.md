# Body shutdown (SIGTERM) and auth socket startup order

Owner: Molly (runtime/integration). Bug: `bug-body-restart-45s-outage-20261228` (cause proven by Enikk, `e1-enikk-root-cause`). Status: design, awaiting audit (`a1`). Not implemented.

## Proven causes

| # | Cause | Where |
|---|---|---|
| A1 | `stop()` of process waits and schedules clears timers only; live seat commands keep the event loop alive until SIGKILL | `members/process-waits.mjs`, `scheduler.mjs` |
| A2 | close steps run one after another and add up past the 30 s grace | `application-runtime.mjs close()` |
| A3 | the approval-box-extension child keeps its `/v1/events` stream after quiesce/exit and is killed at 5 s | `approval-box-extension/core.mjs` |
| A4 | a retired execution engine throws from `reportError` inside an unawaited promise; close() is skipped | `execution-dispatcher.mjs`, `aiterm-transport.mjs routeRetryAt` |
| B | auth caller sockets start after `conversation.initialize()` (7-9.5 s of the gap) | `application-services.mjs` |

## Shutdown flow

```mermaid
flowchart TD
  S[SIGTERM] --> I[no new startup step or dispatch; execution contact persists markers, bound 10 s]
  I --> C1[stop intake: quiesce endpoint, timers, direct messages]
  C1 --> K[kill live wait / schedule commands - members port]
  K --> L[close listeners]
  L --> P[in parallel: approval-box-extension, lattice, work-graph, auth-mediation children]
  P --> Q[providers they call, in the current order: conversation, transport, members, usage, diagnostics]
  Q --> G[gateway last, then exit when the event loop is empty]
```

## Contracts

| Change | Owner | Contract | Failure |
|---|---|---|---|
| Kill on stop (A1) | Velota (members) | New `scheduler.shutdownCommands(): Promise<void>`: abort every schedule command job and every process-wait job and await them. A wait is recorded as `interrupted` / `body_restarted` (not `global_pause`; the AI pause state is not touched); the next boot sends its notice through the existing `reconcileBoot` path. An aborted schedule command records no result, as today. Velota states what a `once` schedule does after such an abort (it must not be lost). | A group that does not die: `killGroup` errors are logged; the next boot's `reconcileBoot` kills the recorded pgid. No wait is re-run. |
| Parallel child close (A2) | Molly | Only the four module children above, which never call each other, close together (`Promise.allSettled`); every other step keeps its order, and no step is cut or given a timeout. `BODY_STOP_SLOW` names each child. | One failing close does not skip the others; errors are aggregated as today. |
| Stream ends on quiesce (A3) | Delta (approval-box-extension) | `quiesce` aborts the events stream before it drains; `resume` lets the next tick reopen it and owe a full catch-up. `exit` leaves no open handle. | A quiesce that is followed by resume (module exchange rollback) reopens the stream; nothing is lost because catch-up reads the list. |
| Retired report is dropped (A4) | Kilo (execution) | `reportError` of a `discarding` / `retired` generation returns without recording and without throwing; other `alive()` checks are unchanged. | A lost diagnostic from a retired generation is accepted; its successor observes the same seats. |
| Sockets first (B) | Molly | The auth-mediation block (child, facade, caller sockets, relay) moves above `conversation.initialize()`. It uses only `bots`, usage credentials, the provider ingress and lazy reporters, all built before; the terminal key loader still starts after the relay. Nothing waits for it, as today. | If the child is not ready the sockets answer "not running", as today. |

## State

| State | Event | Next | Persisted / restart |
|---|---|---|---|
| running | SIGTERM | stopping | - |
| running wait command | stopping | interrupted (`body_restarted`) | record `settling`, notice sent after the next boot |
| running schedule command | stopping | aborted | no result recorded |
| stopping | a close step fails | stopping (next step) | `APPLICATION_CLOSE_FAILED` after all steps |
| stopping | second SIGTERM | same `stop()` promise | - |
| stopping | grace expires | killed by Docker | next boot: `reconcileBoot` as today |

## Not decided here

- Why `directMessages.close` (11 s) and `transport.close` (15 s) were slow is not proven. After A1/A3/A2 the `BODY_STOP_SLOW` log shows whether they remain; a fix needs its own cause.

## Acceptance

Restart of a Body with a running wait command and an open Approval Box stream: it exits on its own (no SIGKILL in the dockerd journal), the wait's notice arrives after boot, and the auth caller socket is back before conversation is ready.
