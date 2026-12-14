# approval-box-extension as an independently updated module child (parent side)

Owner of this page: Molly (parent side: process, assembly, effects, mount, update). Child, protocol, dispatcher/core, the body-resident HTTP handler and the app contract: Delta ([approval-box-extension](../approval-box-extension/README.md), contract/approvals-contract.md). Approval Box itself: Nayuta. Lattice facade: Molly (`lattice-child.md`, rows 10 and 14). Session store: Mika (R7). Ruling: Trony 2026-11-15 (R5, Owner-approved extension). This page agrees R5 with Delta (2026-11-15 17:3x JST); the code lands in the PRs listed under "Parent changes". Same shape as [lattice-child.md](lattice-child.md): that page is the pattern, only differences are written here.

## Function map

```mermaid
flowchart LR
  subgraph Parent["Body parent"]
    Route["src/approval-box-extension/http-api.mjs (Delta, body-resident thin handler)<br/>/api/approvals/*: Owner only, internal server 403, SSE framing + heartbeat"]
    Proc["src/approval-box-extension-process.mjs (Molly)<br/>common createModuleProcess"]
    Engine["engine loop (Molly)<br/>root refresh {since}: ~2 s while an app SSE client is connected, 3 s otherwise (was 30 s: the answer relay F8 must not wait for a screen)"]
    Ports["onEffect handler (Molly)<br/>lattice.ownerTask / lattice.link / lattice.chart / lattice.charts over lattice-facade<br/>chart: verified reads return cards and edges; unavailable reads return a retryable effect failure<br/>members.list over bots.listForClient,<br/>session.get / put / erase over usage secrets (R7, fixed scope),<br/>seat.message over messenger.sendmessage (from scheduler, the Lattice notice path): the answer relay F8"]
    Update["catalog / installer / updater / adapters (Molly)<br/>componentId approval-box-extension"]
  end
  subgraph Child["approval-box-extension child (Delta)"]
    Entry["src/approval-box-extension-entry.mjs<br/>fixed C bellteam-approval-box-extension-start, UID 1001"]
    Disp["protocol + dispatcher + core (link engine, F1-F7)<br/>roots: summary / list / get / answer / hold / unhold / attachment / byTask / byDecision / connection / connect / cancelConnect / disconnect / refresh"]
    Store[("links.json<br/>/srv/bellteam/state/approval-box-extension/<br/>written by the child: temp + rename")]
  end
  ABX["Approval Box public API<br/>approval-box.kitepon.dev (Nayuta)"]
  Route -->|"root calls"| Proc --> Entry --> Disp
  Engine -->|"root refresh {since}"| Proc
  Disp -->|"effect inside a root call"| Ports
  Disp -->|"HTTPS, session from session.get; /v1/events held by the child"| ABX
  Disp --- Store
  Proc -->|"refresh result {seq, events, summary} -> SSE fan-out"| Route
  Update -->|"prepareRelease / exchange"| Proc
```

## Data flow

| Step | From → to | Data | Owner of the data |
| --- | --- | --- | --- |
| 1 | Owner client → http-api → child root | `GET/POST /api/approvals/*` per the contract; roots `summary {}`, `list {status[], origin?, cursor?, limit?}`, `get {id}`, `answer {id, optionId?, text?, version, idempotencyKey}`, `hold {id}`, `unhold {id}`, `attachment {id, aid}` (base64 on the channel, Approval Box caps a file at 20 MiB; a stream later if needed), `byTask {project, plan, task}`, `connection {}`, `connect {}`, `cancelConnect {}`, `disconnect {}` | Approval Box (decisions), links.json (ids and state only) |
| 2 | engine loop → root `refresh {since}` | The child reads Approval Box's changes (it holds `/v1/events` itself and buffers the last 200 events with a sequence number), runs the link rules (which need effects 3-7, so the tick must be a root call), and returns `{seq, events:[{type,id,version}], summary}`. The parent fans events out to `/api/approvals/events`. Cadence ~2 s while an app SSE client is connected, 30 s otherwise, so the link engine runs with no screen open | child memory |
| 3 | child → parent effect `lattice.ownerTask` (only inside a root call) | `{projectId: string, args: string[], input?: object}` → `{exitCode, result, stdout, stderr}`; refusal `LATTICE_OWNER_TASK_REFUSED` (403) from `facade.ownerTask` (a156, #1574) | Lattice |
| 3b | child → parent effects `lattice.ownerTaskReceipt` / `lattice.ownerLinkState` (reads, L20) and the pair on `lattice.ownerTask` | `ownerTask` params gain `operationId` (UUID) + `invocationId` (printable ASCII, 1-128), both or neither; `{projectId, operationId}` → `{projectId, operationId, invocationId: string\|null, outcome: 'committed'\|'refused'\|'noop'\|'collision'\|'unknown', receipt: object\|null}`; `{projectId, plan, taskId}` → `{..., state: 'linked'\|'absent'\|'unknown'}`. The parent passes them to `facade.ownerTask` / `ownerTaskReceipt` / `ownerLinkState`; a facade `QUEUE_WAIT_EXPIRED` (never sent) reaches the child as `APPROVALS_NOT_DISPATCHED`, so the same operation may go again. Old body: the new effect names are refused and the batch waits (body first, then the module row) | Lattice |
| 4 | child → parent effect `lattice.link` | `{projectId, plan, taskId}` → `{schema, projectId, plan, taskId, linked: true}` from `facade.link` | Lattice |
| 4b | child → parent effect `lattice.unlink` (orphan-wait-fix 2026-12-14) | `{projectId, plan, taskId}` → `{schema:'bellteam.lattice-unlink.v1', projectId, plan, taskId, unlinked:true}` from `facade.unlink` (clears the `linked` entry of `owner-decisions.json`) | Lattice |
| 4c | parent → child root `openCards {tasks:[{projectId, plan, taskId}]}` (read; asked by the Lattice child through its effect `approvals.openCards`, lattice-child.md row 16) | `{results:{"<projectId>/<plan>/<taskId>": "open"\|"deferred"\|"none"\|"unknown"}}`; the child answers from the Approval Box decisions it holds, `unknown` where it cannot tell | Approval Box |
| 5 | child → parent effects `lattice.chart` / `lattice.charts` (reads) | `{projectId}` → `{cards, edges}` and `{}` → `[{projectId, name, createdBy, coordinator, epoch?, version?}]`. Before narrowing the full chart snapshot, the parent requires `state: 'verified'` and no `lattice-read` degradation. A failed check sends the existing retryable `APPROVALS_EFFECT_FAILED` (503), so the child can preserve the link and retry on a later read. `members` degradation alone still returns the verified cards and edges. Successful reads and `lattice.charts` retain their existing wire shapes. Owner-lane scan (F1, audit 2026-12-06): an unchanged `epoch:version` reuses a successful read; a failed read can be retried without a version change, and a chart without an epoch is always read | Lattice |
| 6 | child → parent effect `members.list` | `{}` → `[{id, name}]` over `bots.listForClient` (the requester check, R2) | members (read only) |
| 7 | child → parent effects `session.get` / `session.put` / `session.erase` (Delta's README R7 names, agreed with Mika; a refused Owner-task write reaches the child as `APPROVALS_EFFECT_REFUSED`, every other failure as `APPROVALS_EFFECT_FAILED`; the parent maps them to usage `secrets.get` / `secrets.put` / `secrets.erase`; usage `secrets.put` / `secrets.erase` shipped with a199 (#1674), the parent calls `usageAssembly.credentials.put/erase`; `session.put` answers `APPROVAL_BOX_EXTENSION_SESSION_UNAVAILABLE` only when the port is absent, and the child then keeps the session in memory and retries the put on every later root, a198; `session.get` whose stored value file is lost (usage `SECRET_SOURCE_UNAVAILABLE`) erases that stale handle and answers null, so the child reads not connected and a new connect works, a199b) | `{}` → `{value}` or null; `{value}` → `{ok:true}`; `{}` → `{ok:true}`. The scope is fixed by the parent from Mika's R7 (usage secret, terminalId `approval-box-extension`, purpose `approval-box.session`); the child sends no scope. The value is a small JSON string `{token, expiresAt}`. Failures reach the child as fixed codes without a value | usage |
| 7b | (removed 2026-11-28) the effects `daemon.decisions.list` / `daemon.decisions.read` and the daemon merge of the roots `list` / `get` / `summary` / `answer` / `hold` / `unhold` (a490g, a490j): the body keeps no hosted daemon (decision-port.md). The link engine and the roots read `/v1` only; `APPROVALS_ANSWER_ON_DEVICE` is no longer raised. Old child with a new body: the effect is refused and caught as before, the `/v1` feed continues; supply order body first, then the module row | none |
| 7e | child → parent effect `decisions.cancel` (owner-lane-always-abx-delta, 2026-11-28; README section 5b O0) | `{decisionId, reason}` → `{status:'cancelled'|'gone'}`: the parent calls P1 `approvals.decisions.cancel` (decision-port.md); REFUSED (already answered) comes back as `APPROVALS_EFFECT_REFUSED`, P1 unavailable as a failed effect. Only the withdrawal of machine-written requests uses it; the module files nothing. The Owner-lane telling (README section 5b O1) uses the existing effects `lattice.charts`, `lattice.chart`, `lattice.link`, `members.list` and `seat.message`; no new effect. New child with an old body: the effect is refused and caught, the row waits; supply order body first, then the module row | P1 (body) → the host's Approval Box client |
| 7d | child → parent effect `seat.message` (answer relay F8, 2026-11-27) | `{target: botId, message: string ≤ 30000}` → `{delivery, deliveryId, code?}`: the parent calls `messenger.sendmessage({from:'scheduler', target, message})` inside `runAs({kind:'scheduler'})`, the same path as Lattice's `messages.send` (`lattice-facade.mjs`); `SENDER_NOT_FOUND` / `BOT_NOT_FOUND` / `MESSAGE_REQUIRED` come back as `{delivery:'refused', code}` (permanent), every other error is `APPROVALS_EFFECT_FAILED` and the child retries on the next tick. New child with an old body: the effect is refused, nothing is recorded, the next tick retries (an answer older than 24 h is then dropped, README section 13 A2); supply order body first, then the module row. The child stores `answers.json` (ids and delivery words only) beside `links.json` | messenger (Kiro, execution) |
| 8 | child → Approval Box | the child calls the public API itself with the session from `session.get`; nothing of it in logs; entitlement cache: positive 5 min, negative 1 min (Bready R4); the child always runs and the gate is in-process: not entitled or not connected answers every data root with a fixed error (`not_entitled` / `not_connected`), while `connection` and `connect` still work | Approval Box |

Effects exist only inside a root call. No file, network or process effect is offered: the child writes its own `links.json` and makes its own HTTPS calls. The facade object is never handed to the child; the parent validates every effect name, parameter and result type before `onEffect`.

## Seam

- Child (Delta): `src/approval-box-extension-entry.mjs`, `src/approval-box-extension-protocol.mjs` (version `approval-box-extension.v1`, the root list and the effect list above), dispatcher/core, a complete `module.json` `source` list (a test checks it against the import graph; the packager's payload list must carry the same files, as `publish-lattice` just showed for `owner-task.mjs`), and the thin HTTP handler.
- Parent (Molly): the files below. State directory: the child creates `/srv/bellteam/state/approval-box-extension/` itself under the common state root (UID 1001, like lattice) and holds the common fixed-C writer lock; the parent writes nothing there.
- Ready probe of a new child (common `probeCandidate`): root `connection {}` (Delta, 11/15): answers `{state, entitled, entitlement}` from memory, never makes a network call, and needs no effect except the child's one-time `session.get` at start; unconnected it answers `{state:'not_connected', entitled:false, entitlement:{state:'none',...}}`. `summary` is a gated data root and is not the probe, so a slow or unreachable Approval Box cannot fail an exchange.
- Compatibility in the catalog: `{ nodeMajor: 26, parentProtocol: 1, stateSchema: null, containerUpdate: null, stateCompatibility: {state:'none'} }` unless Delta's `links.json` carries a format the parent must gate (then `{state:...}` with Delta's schema).
- A new effect method or route is a parent change and ships with a body image. The link rules, Approval Box calls and `links.json` format ship in the child asset only.

## Parent changes (planned PRs, in this order)

| Slice | Files | Carrier |
| --- | --- | --- |
| 1 | this page, `runtime/README.md`, `data-flow.md` row P12 (`module-ownership.md` is Delta's row in #1584) | docs only |
| 2 Fixed start | `scripts/approval-box-extension-start.c` (module-start.c, MODULE_NAME `approval-box-extension`), Dockerfile compile/install, publish-server-image path filter, `scripts/package-server.mjs` list | BODY |
| 3 Process and effects | `src/approval-box-parent-process.mjs` (exports `createApprovalBoxExtensionProcess`), `src/approval-box-parent-effects.mjs`, `src/approval-box-parent-facade.mjs` (parent-only files, named off the child's `approval-box-extension-` prefix so the child's source-list test stays exact), `src/approval-box-extension-locks.mjs` (child asset: its entry imports `verifyApprovalBoxExtensionLocks`); `module-process.mjs` / `module-locks.mjs` / `module-release.mjs` / `module-exchange-diagnostic.mjs` closed sets gain `approval-box-extension`; `application-services` / `bootstrap`: the process, the effect handler over lattice-facade, members and usage secrets, the engine loop; `application-runtime` and `http-server.mjs`: mount `src/approval-box-extension/http-api.mjs` | BODY |
| 4 Update | `update-module-catalog.mjs`, `update-module-adapters.mjs`, `update-center.mjs`, `update-center-contract.mjs` (`updateComponents` entry), `scripts/update_catalog.py`, `scripts/container-update-host.py` (MODULES + validator), `scripts/body-preflight.mjs` | BODY |
| 5 Distribution | `scripts/package-approval-box-extension.py`, `scripts/module_artifact_package.py` / `module_artifact_verifier.py` lists, `scripts/probe-approval-box-extension-runtime.mjs`, `.github/workflows/publish-approval-box-extension.yml`, `config/*-verification.json` | module row |

Slices 2-4 ship in one body train (with Delta's child as a module row after it); until then the HTTP routes answer 404 and nothing else changes.

Slices 4 and 5 are delivered together (a176, 2026-11-16): `approval-box-extension` joins the closed component lists (update catalog ids/state ids, update center row `決裁箱拡張`, module adapters, `prepareApprovalBoxExtensionRelease`, release validator, install plan, host `MODULES` + state validator, preflight fallback set, `update_catalog.py`), and the signed-asset chain (`package-approval-box-extension.py`, `verify-`/`install-approval-box-extension-release.py`, `BUSINESS_FILES`/`BUSINESS_STATE`, `probe-approval-box-extension-runtime.mjs`, `publish-approval-box-extension.yml`, `config/approval-box-extension-verification.json`). The payload closure is the child's own files plus `module-ipc/locks/streams` and the body's root `package.json`/lock; `http-api.mjs` and the parent files stay body-resident. The update row is body code, so a body image must carry slice 4 before the module row can be installed (the old body refuses an unknown componentId).

## Failure handling

| Failure | Behavior | Self-exit |
| --- | --- | --- |
| Child not available (start, exchange, crash) | the handler answers 503 `APPROVALS_UNAVAILABLE`; the engine loop skips the tick | Shared `module-child-restart` lifecycle (1→30 s backoff, no limit) |
| `lattice.*` effect fails (child busy or old) | the effect returns the facade error (`LATTICE_OWNER_TASK_REFUSED` keeps its code); the link engine keeps its last handled version and retries at the next tick | Next tick |
| `session.get` fails | the child answers `not_connected` for data roots; no value in logs | Next call |
| Approval Box unreachable or not entitled | fixed errors (`not_connected` / `not_entitled`); last known entitlement kept, never lock | Cache expiry (5 min positive, 1 min negative) |
| An app SSE client disconnects | the loop returns to the 30 s cadence | Next tick |

No guard is added: every wait ends at the next tick or at the child's own timeout, and a refusal never persists across a tick.
