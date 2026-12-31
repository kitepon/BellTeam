# Terminals state machines: design (task diagram-system-20270101/ct2-crust-state-design)

For the Eternity audit. Read against main `51629e687`. Audit: Eternity CONDITIONAL_PASS on `a5db34a9c` (diagram-system-20270101/sa1-eternity-audit part 1), conditions applied below; no second audit when built as written. Delete this page in the change that adds the last machine (`diagrams.current-state-only`).

Rule used: [writing.md](../diagrams/writing.md) "Write a state machine" and "Move a module", step 4: the first version does what the code does today, mistakes included; one machine per pull request. A machine is made where (a) what happens next depends on what happened before and (b) an event other than "the one promise settled" can arrive, or the state is shown to a user. Plain single-flight promise sharing, caches and remembered values are not machines.

## 1. Inventory

| State in the code | Where | Verdict |
|---|---|---|
| Availability observer per terminal (`wanted`: delay, timer, probe in flight) | `connection.mjs` `want`, `emitAvailable`, `onRegistryChange`, `onCredentialEvent`, `dispose` | machine `terminal-observer` |
| SSH / sudo key setting (`sshKeyRef`/`sudoKeyRef` + `…KeyRequest` in `terminals.json`) | `core.mjs` `requestKeyNow`, `applyKeyNow`, `removeKeyNow`, `save` | machine `terminal-key` (one per terminal and kind) |
| Host trust (`hostTrust` present or not) | `core.mjs` `save`, `adoptFirstTrust`, `attestNow`; `connection.mjs` `rebindTrust` | machine `terminal-host-trust` |
| Login authorization (`logins`: request, generation, consuming) | `core.mjs` `authorizeKey`, `applyLogin` | machine `terminal-login` |
| Self-check (`rechecks`: running, changed while running) | `core.mjs` `recheck` | machine `terminal-self-check` |
| Product upkeep run (`running`, shown as `products.running`) | `products.mjs` `start` | machine `terminal-products` |
| Single-flight sharing: C8 run (`upkeep`), `provisions`, `trustCopies`, `reloads`, `authRuns`, `remoteForRuns` | `connection.mjs` | not machines: the only event is the promise settling; callers join it |
| Launch / check call sequence (read, resolve, connect, run, close; generation guard) | `connection.mjs` `targetNow`, `checkNow`, `withProcess` | not a machine: control flow of one call, nothing outlives it. The rule "a run that crossed a registry change or dispose is discarded" stays as text |
| `lastChecks`, `maintenance`, stored product results, login outcomes (`authorizations`), `trustCopy` | several | data (last observation / cache) |
| `remembered` (workspace receipt), `codexHomeFallbacks` (last reported reason) | `connection.mjs` | remembered values: they skip a repeat, they open no other behaviour |
| `generations`, `queues`, `inflight`, `operations`, `closing`, `disposed` | `core.mjs`, `connection.mjs` | counter, ordering, module lifecycle (owned by `runtime`) |
| ssh-agent process, known_hosts file, product lock on the terminal | `credential-agent.mjs`, `trust-file.mjs`, `products-remote.cjs` | read from the outside world on every use, never held as state |

## 2. Machines (state x event -> next state)

An event not listed changes nothing. Removal is the event REMOVED of the observer only: login, self-check and products are not stopped by removal (a password that arrives after removal must still be taken and its handle dropped; a terminal registered again under the same id joins the run in flight). On close: self-check stops when closing begins; login and products stop after the in-flight work is joined. Only `terminal-key` and `terminal-host-trust` are persisted, and they keep the present `terminals.json` fields: the state is derived from the record, no store change and no migration. The other four live in memory and start at `initial` after a restart, as today.

### 2.1 terminal-observer (`src/terminals/observer.machine.json`)

States: `idle` (initial, open-ended: ends on WANT), `wait30`, `probe30`, `wait60`, `probe60`, `wait120`, `probe120`, `wait240`, `probe240`, `wait300`, `probe300`. `waitN` has `after: N s`; `probeN` is open-ended (ends when the check answers; native calls are bounded). The doubling 30→300 s becomes states because the runner has no context. Parent state `watching` holds the shared exits.

| State | Event | Next / action |
|---|---|---|
| idle | WANT | wait30 |
| waitN | after N | probeN / `probe` (run check) |
| probeN | RESULT reachable [current probe] | idle / `emitAvailable` |
| probeN | RESULT gone (TERMINAL_NOT_FOUND) [current probe] | idle |
| probeN | RESULT failed [current probe] | next wait (300 stays 300) |
| watching | REGISTRY_CHANGED | idle / `emitAvailable` |
| watching | KEY_AVAILABLE (handle equals the record's sshKeyRef) | idle / `emitAvailable`, `checkNow` |
| watching | REMOVED | idle |
| idle | REGISTRY_CHANGED | idle / `emitAvailable` (today emits also when not watching) |

The observer's runner gets a clock whose timers are unref'ed (the runner's default clock is not). A result goes to the runner instance that started the work, never through a lookup by terminal id.

`current probe`: each `probe` action takes a new token and RESULT carries it, so a late answer of an abandoned probe never moves a newer one (today: the `wanted.get(id) !== probe` check). Test option `probeDelays` is replaced by the runner's injected `clock`.

### 2.2 terminal-key (`src/terminals/key.machine.json`)

Derived from the record: `none` (no ref, no request), `pending` (request only), `configured` (ref only), `replacing` (both). All open-ended: each ends on an Owner or app action.

| State | Event | Next |
|---|---|---|
| none / pending | REQUESTED | pending (the newer request id replaces the older) |
| configured / replacing | REQUESTED | replacing |
| pending / replacing | ARRIVED [request id matches] | configured (ssh: then host trust FIRST_TRUST) |
| any | REMOVED | none (Mika unbind first) |
| none / configured | BOUND (save with a key ref) | configured |
| pending / replacing | BOUND, ssh | configured (request cleared) |
| pending / replacing | BOUND, sudo | replacing |
| configured | UNBOUND (save with ref null) | none |
| replacing | UNBOUND | pending |
| pending | RETARGET (host/user/port) | none |
| configured | RETARGET [native ssh key] | none; otherwise stays |
| replacing | RETARGET [native ssh key] | none; otherwise configured |

Persisting (also host trust): no runner outlives an operation. Inside the terminal's serial slot: read the record, build the runner from it, send the event, then do the conditional `registry.update` with today's condition (request id for ARRIVED, unchanged host/user/port for REQUESTED). The write is the commit; a refused write discards the runner (pattern: `nextState` in `src/seat-clones/manager.mjs`). One save that changes host/user/port and the key sends RETARGET first, then BOUND or UNBOUND, and writes once.

### 2.3 terminal-host-trust (`src/terminals/host-trust.machine.json`)

Derived: `untrusted` (no `hostTrust`), `trusted`. Both open-ended.

| State | Event | Next |
|---|---|---|
| untrusted | FIRST_TRUST (save, check, ssh key arrived; scan confirmed by Aiterm) | trusted |
| untrusted / trusted | CONFIRMED (Owner fingerprint: `confirmHostKey` or app attest) | trusted |
| trusted | REBOUND (Aiterm's held revision moved) | trusted |
| trusted | RETARGET | untrusted |

A changed host key never moves this machine by itself: launches fail with TARGET_MISMATCH until CONFIRMED.

### 2.4 terminal-login (`src/terminals/login.machine.json`)

Memory only. States: `idle` (initial), `awaiting` (secret card open), `authorizing` (Aiterm authorize-key running). `keyAuthorizationPending` = not idle. All open-ended.

| State | Event | Next / action |
|---|---|---|
| any | REQUESTED (only after host trust and ssh key are present) | awaiting (a newer request replaces) |
| idle | PASSWORD | idle / drop handle |
| awaiting | PASSWORD [same request] | authorizing / `authorize` |
| awaiting | PASSWORD [other request] | awaiting / drop handle |
| authorizing | PASSWORD [same request] | stays |
| authorizing | PASSWORD [other request] | stays / drop handle |
| authorizing | DONE [same request] | idle / store outcome; TERMINAL_CHANGED also drops the handle |
| authorizing | DONE [other request] | stays |
| awaiting / idle | DONE | stays |

The outcome of a replaced request is not shown. In every state a DONE of TERMINAL_CHANGED drops its handle.

### 2.5 terminal-self-check (`src/terminals/self-check.machine.json`)

| State | Event | Next / action |
|---|---|---|
| idle (initial) | CHANGED | checking / `check` |
| checking | CHANGED | checkingAgain |
| checking | DONE | idle |
| checkingAgain | CHANGED | stays |
| checkingAgain | DONE | checking / `check` |

CHANGED is sent at start (once per terminal) and after each registry change that is not a removal. Module `close()` stops it when closing begins.

### 2.6 terminal-products (`src/terminals/products.machine.json`)

| State | Event | Next / action |
|---|---|---|
| idle (initial) | START (from `target()`) | running / `run` |
| running | START | stays (joins) |
| running | FINISHED (ready, busy, failed: the result is data) | idle |

`running` is open-ended: `runRemote` ends it (10 min timeout).

## 3. Drawings deleted

Each goes in the pull request that adds the machine or states which replaces it (all in [README.md](README.md)):

| Drawing (heading) | Replaced by |
|---|---|
| "State and required protections": `stateDiagram-v2` | host-trust and observer machines. Its PrivilegedUse / SudoUnavailable states have no code (no sudo-use operation exists), so they are dropped; the sudo contract text stays |
| "P1 implementation": launch/check `stateDiagram-v2` | dynamic views `terminals_target`, `terminals_check` (ct1) and the generation-guard text |
| "Key setting from the app": `stateDiagram-v2` | terminal-key |
| "Terminal products: states" | terminal-products |
| "One-command folder pass": `remembered` state table | one sentence: remembered until a registry change, restart or failed write |

Flow drawings (`flowchart`, `sequenceDiagram`) belong to ct1, not to this design.

## 4. Order of the coding tasks

One task and one Epinel step per machine: observer, self-check, login, key, host-trust, products. Each: machine file, `module.json` / `module.c4` part source, code, README drawing removal, focused tests. The first one also checks that the server image and component lists carry `src/diagrams/` and the machine files (Molly owns those lists). No public port of another module changes.

## 5. Audit answers

Single-flight sharing and remembered values are not machines. Key and host-trust state are derived from the record with the registry write as the commit (the only writer outside the serial slot, `rebindTrust`, only moves trusted to trusted). Host trust is a machine: it is saved, it decides whether a launch or a password request is allowed, and FIRST_TRUST must be ignored once trusted.

## 6. Seen while reading, not changed here (behaviour is kept)

- Cancelling a key or login card sends terminals no event (`secret-requests.mjs` `cancel` emits no credential event; read from code, not reproduced). `pending` / `awaiting` then stays until a new request, removal or restart (login only).
- A probe that gets TARGET_MISMATCH keeps probing, although only a registry change can clear it.
