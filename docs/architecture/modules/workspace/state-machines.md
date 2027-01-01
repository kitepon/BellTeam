# workspace: the panel's state machines

The states are the `*.machine.json` files in `src/workspace/`; this file says how the panel page runs them.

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
