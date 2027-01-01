# workspace: the panel's three state drawings as machines

Design for moving the remaining `stateDiagram`s of `src/workspace/README.md` to `*.machine.json`. Each section is deleted by the change that adds its machine. Each first version does what the code does today; a repair is a separate change. State tables of the README stay.

## 0. How the panel page runs a machine

The machines run in the page (`panel-client.mjs`, served as `<script type="module">` under `script-src 'self'`, so no import map). No other module runs a machine in a page.

The panel browser tests serve these routes with the panel CSP.

All routes are new, `GET` only, below `/api/workspace/` (the panel cookie), `text/javascript`, with the panel CSP, served by `http-api.mjs`.

| Route below `/api/workspace/panel/` | Body |
| --- | --- |
| `runner.mjs` | `src/diagrams/runner.mjs`, with the quoted specifier `"'xstate'"` replaced by `'./xstate/xstate.esm.js'` |
| `definition.mjs` | `src/diagrams/definition.mjs` unchanged (the runner imports this name) |
| `xstate/<name>` | a file matching `^[\w-]+\.esm\.js$` in the directory of `import.meta.resolve('xstate')`; anything else is 404. Names are not listed (they carry version hashes) |
| `machines/<name>.mjs` | `export default <the machine JSON>`; `http-api.mjs` names every `src/workspace/*.machine.json` (JSON import) and embeds the object whole |

- The page imports these; nothing depends on browser JSON imports. Runner state is not saved: a panel reload starts at `initial`, as today.
- `module.json` lists each machine file. `module.c4`: `workspace.api -[injected]-> diagrams.p_runner` (caller: the serving function of `http-api.mjs`, callee `src/diagrams/runner.mjs#createRunner`), not `calls`.
- A test loads the served files and runs one transition, because `diagrams check` only sees that the machine is named. The existing panel tests that run the real page must serve these routes.
- If a second module needs page-side machines, Red turns the serving code into a port of `diagrams`.

## 2. Render mode (`src/workspace/render-mode.machine.json`)

`pinned` and `reason` stay in the page. Initial: `unknown`. All three states are open-ended (the server, the pill or a session reset ends them).

| State | Event [guard] | Next | Action |
| --- | --- | --- | --- |
| any | SERVER_DOM (`renderMode` dom) | dom | |
| any | SERVER_VIDEO (`renderMode` video) | video | |
| dom | CLIENT_FALLBACK [pinned is auto] | video | send `domFallback {reason}` |
| any | RESET (session connect, or `renderMode` with mode `null`) | unknown | |

Any other `renderMode` value is ignored.

Entering another state (not re-entering the same one) sends MODE_CHANGED to the WebRTC machine; every event is followed by SYNC, labels and text row as `setRenderUi` does today.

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
