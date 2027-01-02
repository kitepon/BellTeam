# diagram-view parent wiring (b3)

The body side of the [diagram-view](../diagram-view/README.md) child, after the work-graph pattern: process (runtime), facade and effects (integration), signed asset and lists (distribution).

## Seam with diagram-view

- `createDiagramViewApi({ facade, internal })` is mounted before the lattice API. `facade` is `src/diagram-view-facade.mjs`:
  - `snapshot(params)`, `refresh(params)`: the root calls, on one chain. Params pass through; their form is the module's protocol (so the `(chart, diagram, task)` key of audit a1 H3 needs nothing here).
  - `build(projectId)`, `onChange(projectId, listener)`: the lattice feed port.
  - Errors: `DIAGRAM_NOT_FOUND` and `LATTICE_CHART_NOT_FOUND` keep their code; anything else is 503 `DIAGRAM_VIEW_UNAVAILABLE`.
- The child's only effect is `diagrams.feed`.
- `src/diagram-view-ipc.mjs` and `src/diagram-view/http-api.mjs` are placeholders that diagram-view (b1) replaces; `src/diagram-view-protocol.mjs` holds what the box reads, and b1 adds the validators to it. The ready probe is the ready handshake alone.

## onChange (audit a1 H2)

It fires at the child's real completion of `run` (writes only), `ownerTask`, `unblock`, `tasks.start|release|createAdhoc|archiveAdhoc` and `repoBinding.set|delete`, also when the caller was already answered `LATTICE_WRITE_PENDING`. Notes and reads fire nothing. Joining a build again after a timeout or `interrupted` is the handler's (b1).

## Tab offered (audit a1 L1)

The facade adds `"diagrams": true` to a bound chart. `repoBinding.set|delete` moves no chart version, so the facade pushes the chart at once and the chart stream passes an equal version whose `diagrams` differs.

An open diagram stream on `delete`: `onChange` fires, the feed answers `repository: null`, and the stream is closed without `gone`; the app reconnects and gets 404 `DIAGRAM_NOT_FOUND`, which for the top diagram reads as `empty` (b1 builds this).
