# A cancelled terminal card (design, task bug-state-audit-leftovers-20270101/k1d-crust-redesign)

Delete this page in the change that implements it. Base: the terminals state machines (`crust/ct8-products` 81c87673b). In the same change, `terminals/module.c4` gets the injected edge from `terminals.core` to the usage lifecycle watch and the cancellation flow (`diagrams check` does not report a missing injected edge). Audit: Eternity CONDITIONAL_PASS on `f348a859c`, conditions CC1-CC3 applied here; no second audit.

## Failure today

`SecretRequests.cancel` saves a terminal-key card (`botId` null) as `cancelled` and emits no credential event. The key record keeps `sshKeyRequest` / `sudoKeyRequest` (state pending or replacing) and a login stays `awaiting`. Test: `test/terminals-keys.test.mjs`, "a cancelled key card does not leave the terminal pending" (`todo` until implemented).

## Port (terminals' `credentials`, provided by `src/usage-assembly.mjs`)

Agreed by Mika (usage, task k1p): the usage module needs no code and its diagrams do not change. The two members in `src/usage-assembly.mjs`, with the wait until `initializeServices`, are Molly's (task k1i); the terminals side is Crust's (task k1). A missing card makes `read` throw; the port catches it and answers `null`.

Nothing new crosses the usage process boundary; credential events are unchanged.

| Method | Contract | Source in the Body |
| --- | --- | --- |
| `watchCancelled(listener)` -> unsubscribe | `listener({terminalId, purpose, requestId})` when a terminal card (`botId` null) becomes `cancelled` | `facade.secretRequests.watchLifecycle`, `event: 'cancelled'`, `requestId = item.id` |
| `requestStatus(requestId)` -> `Promise<'pending' \| 'submitted' \| 'cancelled' \| null>` | `null` = missing, unreadable or not a terminal card (`botId` is not null), never a throw. Answers only after the usage services are initialized (it waits; terminals is built before `initializeServices`). The wait ends with `null` when `initializeServices` rejects or the assembly is closed | `facade.secretRequests.read(requestId, system context)` |

Both are optional: without them terminals behaves as today (an older assembly).

## Data flow

```mermaid
flowchart LR
  Card["card cancel / superseded / unbind (usage child)"] -->|"secret row, status cancelled"| Facade["usage facade watchLifecycle (Body)"]
  Facade -->|"watchCancelled {terminalId, purpose, requestId}"| Core["terminals core"]
  Core -->|"serial(terminalId): CANCELLED"| Machine["key / login machine"]
  Machine -->|"conditional on the request id"| Store[(terminals.json)]
  Start["terminals start: reconcileKeys"] -->|"requestStatus(recorded id)"| Facade
```

## State rows

`key.machine.json` (state derived from the record; written with the same request-id condition as ARRIVED):

| State | Event | Next |
| --- | --- | --- |
| pending | CANCELLED [request id matches] | none (request cleared) |
| replacing | CANCELLED [request id matches] | configured (request cleared, old key stays) |
| any | CANCELLED [other id] | unchanged |

`login.machine.json` (memory only):

| State | Event | Next |
| --- | --- | --- |
| awaiting | CANCELLED [same request] | idle, and the `logins` entry is deleted (action) |
| idle, authorizing, awaiting with another id | CANCELLED | unchanged |

The state descriptions of `pending` and `replacing` (`key.machine.json`) and of `awaiting` (`login.machine.json`) name card cancellation.

## Superseded and removed cards

The lifecycle event also fires for a card superseded by a newer request or cancelled by `unbind`. Both happen inside an operation that holds `serial(terminalId)`, and CANCELLED is queued on the same slot, for login too. When it runs, the record (or the open login) holds the newer id or none, so the id check ignores it. For a login, `watchCancelled` does not send directly (as `applyLogin` does): it queues on `serial(terminalId)`, because `authorizeKey` records the new id only after its request call.

## Restart

A card can be saved as cancelled and the Body or the usage child end before terminals wrote its record; snapshot rows emit no lifecycle event. `reconcileKeys` therefore, for each recorded request id: first read `requestStatus(id)` (this is also the readiness wait, so `current()` is not called during a slow boot and does not time out), then apply `current()` as today, then re-read the record; if the same id is still recorded and the status was `cancelled`, send CANCELLED. This also frees terminals stuck today. `null` (missing or unreadable card): stays pending, is read again at the next start, and the Owner's exits are as today (request again, remove the key). A login needs nothing: it does not survive a restart.

## Close

`close()` sets `closing`, calls the `watchCancelled` unsubscribe, and stops waiting for `requestStatus` (`reconcileKeys` ends there). A failed start closes terminals before the usage assembly, so terminals must not wait on it.
