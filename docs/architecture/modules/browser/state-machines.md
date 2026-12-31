# Built-in browser: moving the states into the diagram system (design for audit)

Task `bellteam diagram-system-20270101/br2-delta-states`. This file is a plan: it is deleted with the last step. Code read at `c34e005ac`.

Rules used ([writing.md](../diagrams/writing.md)): a module has states when what it does next depends on what happened before; a cache or a counter is not a state; the first version of a machine does what the code does today, repairs are separate changes; drawings are deleted, text, rulings and tables stay. The `stateful` key of [module.json](module.json) leaves with the last machine; the rows of the README table stay as a table.

## Machines, in the order they move (one pull request each)

| # | Machine file (`src/browser/` unless said) | One per | Held today in | Table rows |
| --- | --- | --- | --- | --- |
| 1 | `runtime.machine.json` | Body | `runtime-monitor.mjs` `state` | `rt-*` |
| 2 | `render-mode.machine.json` | session | `engine.mjs` `pinned`, `renderMode` | `rm-*`, README "表示方式" |
| 3 | `handover.machine.json` | session | `session.handoffReason` | `ho-*`, README "操作引き継ぎの完了" |
| 4 | `live-subscriber.machine.json` | viewer socket | `views` `paused` | `lf-pause*`, `lf-resume`, `lf-gone-active/paused` |
| 5 | `cookie-export.machine.json` | Body | `cookie-export.mjs` `status.state`, `flight`, `stopped` | `ce-*` |
| 6 | `gemini-tab.machine.json` | Gemini seat | `tabs`, `stopping`, `lastUsed`, `handoff` | `gt-*` |
| 7 | `cdp-client.machine.json` | P-CDP connection | `cdp-proxy.mjs` `ended`, `conn.cancelled` | `pc-*` |
| 8 | `driver.machine.json` | driver key | `engine.mjs` `drivers`, `releasing` | `drv-*`, `lf-cdp-close`, `ext-closed` |
| 9 | `distribution/browser-sidecar/slot.machine.json` | profile slot | `launcher.mjs` `starting`, `instances`, `releasing`, `stuck` | `sc-*` slot rows, `rts-*` |
| 10 | `google-login.machine.json` | call | the `ensureGoogleLogin` loop | `gl-*` |
| 11 | `sign-in.machine.json` | call | `site-login.mjs`, `signingIn` | [sign-in.md](sign-in.md) "Page states" |

Machine 9 also needs `src/diagrams/`, `xstate` and the machine file in the sidecar image (Molly): the launcher has no dependency today. Machines 1-8, 10, 11 run in the Body, whose image already carries the runner (seat-clones runs on it); `browser` is not packaged on its own.

Nothing below is saved: every machine starts at its initial state after a restart, as today. A counter, set or timestamp named in a guard stays in the module. Timers whose length comes from settings stay in the code and send an event.

## State x event tables

`-` = the event changes nothing.

### 1. runtime

Initial `absent` without a sidecar endpoint, else `unknown`. "bad" = a slot wedged, releasing or stuck, a new `lastWedge`, or a driver hint. PROBE_FAILED_LIMIT = the third failure in a row (the count stays in the monitor).

| State | PROBE_OK | PROBE_FAILED_LIMIT | HINT | UPDATE_BEGIN | UPDATE_END |
| --- | --- | --- | --- | --- | --- |
| unknown | bad: degraded; else ready | unreachable | - | - | - |
| ready | bad: degraded; else - | unreachable | degraded | updating | - |
| degraded | not bad: ready | unreachable | - | updating | - |
| unreachable | boot id changed: recovering; else ready | - | - | updating | - |
| recovering | ready (also when bad, as today) | unreachable | - | - | - |
| updating | - (facts are recorded) | - | - | - | no answer: unreachable; bad or digest not the pin: degraded; else ready |
| absent | - | - | - | - | - |

### 2. render-mode

| State | SET video | SET dom | SET auto | FALLBACK (signal, size, error, login page, client) | NAVIGATED to another non-login URL |
| --- | --- | --- | --- | --- | --- |
| video (pinned, initial) | video | dom | auto.dom | - | - |
| dom (pinned) | video | dom | auto.dom | - | - |
| auto.dom | video | dom | auto.dom | auto.video | - |
| auto.video | video | dom | auto.dom | - | auto.dom |

SET dom and SET auto are refused before the machine when the driver cannot mirror the DOM.

### 3. handover

| State | HAND_OVER (Bot, sign-in, Gemini login) | COMPLETE (notice accepted, same reason) | SESSION_END |
| --- | --- | --- | --- |
| none | waiting | - | end |
| waiting | waiting (new reason, notify again) | none | end |

A failed or superseded notice sends no COMPLETE.

### 4. live-subscriber

| State | VISIBLE | HIDDEN | CLOSE |
| --- | --- | --- | --- |
| active (initial) | - | paused | end |
| paused (initial with `?visible=0`) | active | - | end |

Whether the session streams is computed from all its subscribers, as today.

### 5. cookie-export

| State | REQUEST | FINISHED (any result) | STOP |
| --- | --- | --- | --- |
| disabled (commercial build, no runner or inbox) | - | - | disabled |
| idle | exporting | - | stopped |
| exporting | - (the caller joins the flight) | idle | stopping |
| stopping | - | stopped | - |

### 6. gemini-tab

| State | ACQUIRED | TAB_LOST (destroyed, dead, driver replaced) | OWNER_LOGIN | IDLE | STOP (release, seat gone) | STOPPED |
| --- | --- | --- | --- | --- | --- | --- |
| absent | held | - | - | - | stopping | - |
| slot-only (no tab, slot running) | held | - | - | stopping | stopping | - |
| held | held | slot-only | owner-login | stopping | stopping | - |
| owner-login | owner-login | slot-only | owner-login | - | stopping | - |
| stopping | waits for STOPPED, then held | - | - | - | stopping | absent |

An open fork blocks IDLE (guard on the fork set). A fork page is a member of that set, open until closed: no machine.

### 7. cdp-client

| State | SERVING | END (client close, Browser.close, idle, eviction, upstream closed, restart, shutdown) |
| --- | --- | --- |
| connecting (initial) | open | closed |
| open | - | closed |

### 8. driver

| State | GET | CONNECTED | CONNECT_FAILED | CLOSED (socket or transport) | RELEASE (last user gone) | RELEASED |
| --- | --- | --- | --- | --- | --- | --- |
| absent (initial) | connecting | - | - | - | - | - |
| connecting | - (shares the promise) | ready | absent | absent | releasing | - |
| ready | - | - | - | absent (sessions on it are closed) | releasing | - |
| releasing | waits for RELEASED, then connecting | - | - | - | - | absent |

The exact rows are checked against `getDriver` and the gemini slot release when the step is coded; a difference is corrected in this table first.

### 9. slot (launcher)

| State | ENSURE | STARTED | START_FAILED | MISSED_LIMIT | RELEASE (request, idle, eviction) | EXITED | KILL_TIMEOUT |
| --- | --- | --- | --- | --- | --- | --- | --- |
| absent (initial) | starting | - | - | - | - (released: false) | - | - |
| starting | starting (no guard today) | ready | absent | - | - (released: false) | - | - |
| ready | ready | - | - | releasing (records the wedge) | releasing | absent | - |
| releasing | waits for EXITED, then starting | - | - | - | - | absent | stuck |
| stuck | refused `BROWSER_SLOT_STUCK` | - | - | - | - | absent | - |

Observed while reading, kept by the first version: the launcher has no guard against two ENSURE of one absent slot (the Body asks through one cached driver per slot).

### 10. google-login

The rows are the `gl-*` rows of the README, which stay the canonical state x event list. States: start, transient, field, submitting, chooser, another, selection; final done, failed, stopped, awaiting-login. Events: PAGE with the class of the settled page, SETTLE_TIMEOUT, ERROR. "Each action once" is a guard on the set in the call.

### 11. sign-in

The rows are the table in [sign-in.md](sign-in.md) "Page states", which stays. States: accepted, loading, reading, asking, typing, submitted, reloading, handoff; final end.

## No machine

| Family | Verdict | Reason |
| --- | --- | --- |
| `Upload`, `Download`, `Interact`, `Wait` | table stays | One straight-line call; a download's progress is Chromium's, mirrored |
| `UxAudit` | table stays | One straight-line call with a timeout; the running count is a counter |
| `LivePane` | table stays | No stored state: the tab is brought to front on attach and input |
| `DomBase`, held picture of a slow viewer, last frame, WebRTC peers, screencast on/off | table stays | Caches, a set of members, or values computed from the subscribers |
| Sidecar peer check | table stays | Decided per request |
| Launcher self-exit (`l3-*`) | table stays | One decision from uptime and the saved last exit |
| Egress rules (`eg-*`, `entrypoint.sh`) | table stays | Straight-line shell at container start |
| Sign-in once per tab, reaper, capacity | - | A set and timers |

## Drawings deleted

README mermaid "表示方式" with machine 2; mermaid "Runtime state" with machine 1; mermaid "Slot state" with machine 9. No other drawing remains.

## Questions for the audit

1. Are 10 and 11 machines, or straight-line calls whose position is the state? Proposed: machines, because what they do with a page depends on what they already typed or clicked.
2. Is any family under "No machine" a state that must be a machine?
