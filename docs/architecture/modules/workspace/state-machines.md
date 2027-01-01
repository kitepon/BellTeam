# workspace: the panel's three state drawings as machines

Design for moving the three `stateDiagram`s of `src/workspace/README.md` to `*.machine.json`. Each section is deleted by the change that adds its machine. Each first version does what the code does today; a repair is a separate change. State tables of the README stay.

## 0. How the panel page runs a machine

The machines run in the page (`panel-client.mjs`, served as `<script type="module">` under `script-src 'self'`, so no import map). Checked by Red in Node 24 with XState 5.33.5; not yet in a browser. No other module runs a machine in a page.

**First gate of the first machine:** before the rest is coded, a real-browser smoke test loads `runner.mjs`, `definition.mjs`, `xstate/*` and `machines/*` **with the panel CSP on** and runs one transition. The existing panel browser tests serve these routes with the same CSP.

All routes are new, `GET` only, below `/api/workspace/` (the panel cookie), `text/javascript`, with the panel CSP, served by `http-api.mjs`.

| Route below `/api/workspace/panel/` | Body |
| --- | --- |
| `runner.mjs` | `src/diagrams/runner.mjs`, with the quoted specifier `"'xstate'"` replaced by `'./xstate/xstate.esm.js'`. The server throws at start unless it is found exactly once |
| `definition.mjs` | `src/diagrams/definition.mjs` unchanged (the runner imports this name) |
| `xstate/<name>` | a file matching `^[\w-]+\.esm\.js$` in the directory of `import.meta.resolve('xstate')`; anything else is 404. Names are not listed (they carry version hashes) |
| `machines/<name>.mjs` | `export default <the machine JSON>`; `http-api.mjs` names every `src/workspace/*.machine.json` (JSON import) and embeds the object whole |

- The page imports these; nothing depends on browser JSON imports. Runner state is not saved: a panel reload starts at `initial`, as today.
- `module.json` lists each machine file. `module.c4`: `workspace.api -[injected]-> diagrams.p_runner` (caller: the serving function of `http-api.mjs`, callee `src/diagrams/runner.mjs#createRunner`), not `calls`.
- A test loads the served files and runs one transition, because `diagrams check` only sees that the machine is named. The existing panel tests that run the real page must serve these routes.
- If a second module needs page-side machines, Red turns the serving code into a port of `diagrams`.

## 1. WebRTC peer (`src/workspace/rtc.machine.json`)

Data (`pc`, `peerId`, restart count, ICE queue, availability) stays in the page. Initial: `idle`.

| State | Event [guard] | Next | Action |
| --- | --- | --- | --- |
| idle (JPEG; open-ended: until the view wants WebRTC) | SYNC [wanted] | negotiating | entry: open the peer and send the offer |
| idle | SYNC [mode is video, WebRTC offered, no `RTCPeerConnection`, socket object present; neither an open socket nor a visible tab is required] | failed | send `webrtc_fallback unsupported` with a fresh peer id |
| idle | FAILED (the offer of an already dropped peer failed; today's behaviour, see below) | failed | send nothing |
| negotiating | after 3000 ms | failed | send `webrtc_fallback ice_timeout`, drop the peer |
| negotiating | FRAME | live | show the video, restart count = 0 |
| negotiating, live | FAILED | failed | send `webrtc_fallback ice_failed` (when a peer id exists), drop the peer |
| negotiating, live | SYNC [not wanted] | idle | drop the peer, send `webrtc_close` |
| negotiating, live | STOP (session switch, pagehide) | idle | drop the peer, send `webrtc_close` |
| negotiating, live | DROP (hidden, socket closed) | idle | drop the peer, send nothing |
| negotiating, live | RESET (session reset, `resetDom()`) | idle | drop the peer, send nothing, restart count = 0 |
| negotiating, live | SERVER_CLOSE [navigated and fewer than 3 restarts] | idle | drop the peer, count one restart; the page then sends SYNC |
| negotiating, live | SERVER_CLOSE [else] | failed | drop the peer |
| failed (JPEG; open-ended: until the render mode changes or the session is reset) | MODE_CHANGED, RESET | idle | restart count = 0 |
| idle, negotiating, live | MODE_CHANGED | unchanged | restart count = 0 |
| idle | RESET | unchanged | restart count = 0 |

`live` is open-ended: it ends when the peer fails, the server closes it, or the view no longer wants it. `negotiating` leaves by its timer. Messages and callbacks of a replaced peer are still ignored by the `peerId` / `pc` comparison before any event is sent.

One exception is kept on purpose: `startRtc()`'s `catch` also reports a failure when `rtc.pc` is empty, so a peer dropped while its offer is pending turns WebRTC off until the mode changes. This is a bug (`bellteam / bug-workspace-rtc-stale-offer-20270101`); the first version keeps it (`idle` + FAILED), the repair removes that row.

## 2. Render mode (`src/workspace/render-mode.machine.json`)

`pinned` and `reason` stay in the page. Initial: `unknown`. All three states are open-ended (the server, the pill or a session reset ends them).

| State | Event [guard] | Next | Action |
| --- | --- | --- | --- |
| any | SERVER_DOM (`renderMode` dom) | dom | |
| any | SERVER_VIDEO (`renderMode` video) | video | |
| dom | CLIENT_FALLBACK [pinned is auto] | video | send `domFallback {reason}` |
| any | RESET (session connect, or `renderMode` with mode `null`) | unknown | |

Any other `renderMode` value is ignored.

Entering another state (not re-entering the same one) sends MODE_CHANGED to machine 1; every event is followed by SYNC, labels and text row as `setRenderUi` does today.

## 3. Panel view (`src/workspace/view.machine.json`)

The machine owns which view is on screen. Tabs, the remembered special tab and the active path stay data. Initial: `empty`. Every state is open-ended (the Owner's next click ends it).

| State | Event (sent by) | Next |
| --- | --- | --- |
| any | SHOW_FILE (pick or open a file, file chip, close that leaves a file) | file |
| any | SHOW_BROWSER (card, +, chip, 0 -> 1 session focus, close that leaves the browser tab) | browser |
| any | SHOW_DIFF (card, +, chip, dock row, close that leaves the diff tab) | diff |
| any | SHOW_EMPTY (close of the last tab) | empty |
| any | HOME (Home button) | home (tabs stay) |

A close or delete while in `home` stays in `home`. `showActive()` draws from the machine's value; `state.home` is removed.
