# Built-in browser: moving the states into the diagram system (design for audit)

Task `bellteam diagram-system-20270101/br2-delta-states`. This file is a plan: it is deleted with the last step. Code read at `c34e005ac`. Eternity audit: CONDITIONAL_PASS on `7c9ea6b97`; conditions B1-B10 are in the tables below.

Rules used ([writing.md](../diagrams/writing.md)): a module has states when what it does next depends on what happened before; a cache or a counter is not a state; the first version of a machine does what the code does today, repairs are separate changes; drawings are deleted, text, rulings and tables stay. The `stateful` key of [module.json](module.json) leaves with the last machine; the rows of the README table stay as a table.

## Machines, in the order they move (one pull request each)

| # | Machine file (`src/browser/` unless said) | One per | Held today in | Table rows |
| --- | --- | --- | --- | --- |
| 1 | `runtime.machine.json` | Body | `runtime-monitor.mjs` `state` | `rt-*` |
| 2 | `render-mode.machine.json` | session | `engine.mjs` `pinned`, `renderMode` | `rm-*`, README "表示方式" |
| 2b | `dom-picture.machine.json` | session | `domTimer`, `domBusy`, `domDirty` | `rm-*` |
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

| State | SET video | SET dom | SET auto | FALLBACK (signal, size, login page, client, `dom_render_error`; sets `fallbackUrl`) | NAVIGATED to another non-login URL |
| --- | --- | --- | --- | --- | --- |
| video (pinned, initial) | video | dom | autoDom | - | - |
| dom (pinned) | video | dom | autoDom | - | - |
| autoDom | video | dom | autoDom | autoVideo | - |
| autoVideo | video | dom | autoDom | - | `fallbackUrl` set: autoDom; else - |

SET dom and SET auto are refused before the machine when the driver cannot mirror the DOM. SET of the mode already held still sends the mode message (the action stays on the self transition).

### 2b. dom-picture

REQUEST counts only while the session is in DOM mode, has an active viewer and an active tab (guard, as today).

| State | REQUEST | TIMER (debounce) | CAPTURED (also failed or dropped) | STREAMS_STOPPED |
| --- | --- | --- | --- | --- |
| idle (initial) | scheduled | - | - | - |
| scheduled | - | capturing; a login page in auto or a secret tab: idle | - | idle |
| capturing | capturing-dirty | - | idle | capturing |
| capturing-dirty | - | - | scheduled | capturing-dirty |

### 3. handover

| State | HAND_OVER (Bot, sign-in, Gemini login) | COMPLETE (notice accepted, same reason) | SESSION_END |
| --- | --- | --- | --- |
| none | waiting | none (still notifies the Bot, broadcasts, reloads a login page, as today) | end |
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
| stopped | - (answers `disabled`) | - | stopped |
| idle | exporting | - | stopped |
| exporting | - (the caller joins the flight) | idle | stopping |
| stopping (the public status keeps reading `Exporting`) | - | stopped | - |

### 6. gemini-tab

| State | ACQUIRE_STARTED, FORK_ACQUIRED | ACQUIRED | TAB_LOST (destroyed, dead, driver replaced) | OWNER_LOGIN | IDLE | LAST_FORK_CLOSED (no main tab) | STOP (release, seat gone) | STOPPED | HANDOVER_FAILED (no Owner session) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| absent | slot-only | held | - | - | - | - | stopping (release frees the slot even with no tab) | - | - |
| slot-only (no tab, slot running) | - | held | - | - | stopping | stopping | stopping | - | - |
| held | - | held | slot-only | owner-login | stopping | - | stopping | - | - |
| owner-login | - | owner-login | slot-only | owner-login | - | - | stopping | - | held |
| stopping | waits for STOPPED, then slot-only | waits | - | - | - | - | stopping | absent | - |

```mermaid
stateDiagram-v2
  [*] --> held: acquire
  held --> owner_login: OWNER_LOGIN
  owner_login --> held: HANDOVER_FAILED (no Owner session)
  held --> stopping: IDLE / STOP
  owner_login --> stopping: STOP
  stopping --> [*]: STOPPED
```

An open fork blocks IDLE (guard on the fork set). A fork page is a member of that set, open until closed: no machine.

### 7. cdp-client

| State | SERVING | END (client close, Browser.close, idle, eviction, upstream closed, restart, shutdown) |
| --- | --- | --- |
| connecting (initial) | open | closed |
| open | - | closed |

### 8. driver

| State | GET | CONNECTED | CONNECT_FAILED | CLOSED (names its driver instance) | UPDATING (runtime restart, service close) | RELEASE (no session, opening or P-CDP hold) | SLOT_DROPPED (gemini slot release) | RELEASED |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| absent (initial) | connecting | - | - | - | - | releasing (a session of a driver dropped earlier closes) | - | - |
| connecting | - (shares the promise) | ready | current attempt: absent; replaced one: - | current instance: absent; old one: - | absent (drivers closed) | releasing | absent | - |
| ready | - | - | - | current instance: absent; old one: - | absent (drivers closed) | releasing | absent | - |
| releasing | waits for RELEASED, then connecting | - | - | - | - | releasing (the later release is waited for) | - | absent (latest release only) |

```mermaid
stateDiagram-v2
  [*] --> absent
  absent --> connecting: GET
  connecting --> ready: CONNECTED
  connecting --> absent: CONNECT_FAILED of the current attempt
  connecting --> connecting: CONNECT_FAILED of a replaced attempt
  ready --> absent: CLOSED / UPDATING / SLOT_DROPPED
  ready --> releasing: RELEASE
  releasing --> absent: RELEASED
```

Closing the sessions of a closed driver stays outside the machine: it happens in every state, also absent and releasing.

The exact rows are checked against `getDriver` and the gemini slot release when the step is coded; a difference is corrected in this table first.

### 9. slot (launcher)

RELEASE deletes the slot's upload and download folders before the machine is looked at, in every state. EXITED counts only for the current entry.

| State | ENSURE | STARTED | START_FAILED | MISSED_LIMIT | RELEASE (request, idle, eviction) | EXITED | KILL_TIMEOUT |
| --- | --- | --- | --- | --- | --- | --- | --- |
| absent (initial) | starting | ready (a second ensure of the same slot, whose first one failed) | - | - | - (released: false) | - | - |
| starting | starting (no guard today) | ready | absent | - | - (released: false) | - | - |
| ready | ready | - | - | releasing (records the wedge) | releasing | absent | - |
| releasing | waits for EXITED, then starting | ready (a second ensure of the same slot) | - | - | - | absent | stuck |
| stuck | refused `BROWSER_SLOT_STUCK` | - | - | - | - | absent | - |

Observed while reading, kept by the first version: the launcher has no guard against two ENSURE of one absent slot (the Body asks through one cached driver per slot).

### 10. google-login

Every settled page is classified the same way, so the `gl-*` rows alone are not the full list. "Each action once" is a guard on the set in the call.

| State | PAGE done (left Google) | PAGE terminal (CAPTCHA, other challenge) | PAGE field / selection / chooser / another | SETTLE_TIMEOUT | ERROR, 12-step limit |
| --- | --- | --- | --- | --- | --- |
| start (initial) | done | stopped | that state | failed | failed |
| transient | done | stopped | that state | failed | failed |
| submitting | done | stopped | that state | failed | failed |

start also: a Google page with no sign-in link is done; one with a link navigates and goes to transient; another origin that is not https Google is failed.

| State | NO_CREDENTIALS | ACTED | REFUSED | ERROR |
| --- | --- | --- | --- | --- |
| field | awaiting-login | submitting | no totp code: awaiting-login; same field again or not typed: failed | failed |
| chooser | awaiting-login | transient | failed | failed |
| another | awaiting-login | transient | stopped | failed |
| selection | awaiting-login | transient | option absent or no totp code: stopped; repeated: failed | failed |

done, failed, stopped and awaiting-login are final.

### 11. sign-in

The rows are the table in [sign-in.md](sign-in.md) "Page states", which stays and now lists every event the code acts on. States: accepted, loading, reading, asking, typing, submitted, reloading, handoff; final end.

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
| P-CDP slot hold (`pc-slot-kept`, `pc-keeper-close`, `pc-slot-release`) | table stays | A set of connections per slot; it is in the guard of driver RELEASE |

## Drawings deleted

README mermaid "表示方式" with machine 2; mermaid "Runtime state" with machine 1; mermaid "Slot state" with machine 9. No other drawing remains.

## Questions for the audit

1. Are 10 and 11 machines, or straight-line calls whose position is the state? Proposed: machines, because what they do with a page depends on what they already typed or clicked.
2. Is any family under "No machine" a state that must be a machine?
