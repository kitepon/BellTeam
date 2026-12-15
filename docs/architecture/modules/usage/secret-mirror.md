# Secret request lifecycle for Approval Box mirroring

Owner: Mika (usage). Consumer: 決裁箱拡張 (Delta), parent side only. Parent composition (`src/usage-assembly.mjs`, unchanged by this page): Molly. Chart: `secret-request-approval-box-sync-20261215` (Owner, 2026-12-16 JST).

Why: a Bot must not open a secret input box that the Owner never sees. Every request BellTeam creates (`secrets.create` from a Bot, `secrets.requestTerminalKey` for a terminal) is mirrored to Approval Box by the consumer, and the Owner may enter or cancel the secret there. Usage only exposes what happened and accepts the Owner's answer; it files nothing in Approval Box (Approval Box stays standalone).

## Function diagram

```mermaid
flowchart LR
  BOT["Bot request_secret / terminal key"] --> SR["usage child: SecretRequests (state owner)"]
  SR -->|"projection row {type:'secret'} (no value, existing)"| PR["parent: usage projection + facade.accept"]
  PR -->|"lifecycle event, status change only"| SM["facade.secretRequests.watchLifecycle / pending"]
  SM --> ABX["approval-box-extension (Delta)"]
  ABX -->|"submit(id, value) / cancel(id): Owner context"| SM2["facade.secretRequests.submit / cancel"]
  SM2 -->|"existing secrets.submit / secrets.cancel (owner kind)"| SR
  CHAT["chat / app card submit or cancel"] --> SR
```

## Contract (parent side, body-internal; no HTTP, no MCP)

Reached as `usageAssembly.facade.secretRequests` (the object `usageAssembly` already returns). `submit` and `cancel` take the existing last argument `context`: the caller passes `usageAssembly.capture('secrets.submit' | 'secrets.cancel', { kind: 'owner' })`, the same capture the HTTP route uses for the Owner. No change to the assembly.

| Operation | Contract |
| --- | --- |
| `watchLifecycle(listener)` → unwatch | `listener({event, item})`. `event` is `created` (status `pending`), `submitted` or `cancelled`, emitted when the projected status of a request id changes (first sight of an id counts as a change). `item` is the projection row without `path`: `{id, botId (null for a terminal key), roomId, toolId, label, message, at, status, withdrawn?, terminalId?, purpose?, oneTime?}`. No secret value exists in a projection row (the projection refuses a `value` key) and the source path is dropped, so the event never carries or points at plaintext. A throwing listener is swallowed: mirroring must never break usage. Delivery is at least once per process; the consumer keys on `item.id`. |
| `pending()` | Copies of every request whose projected status is `pending`, same shape. The consumer reconciles with it at start and after a reconnect, because rows replayed by a child snapshot do not raise events. |
| `submit(id, value, context)` | The Owner's answer, entered in Approval Box. Same call as the HTTP submit (`secrets.submit`, actor kind `owner`). Only after the Owner answered; the value is handed through and never stored by the consumer. A closed request throws `SECRET_REQUEST_CLOSED`; an invalid value `SECRET_VALUE_INVALID`. |
| `cancel(id, context)` | The Owner's cancel (`secrets.cancel`, actor kind `owner`). A request already closed throws `SECRET_REQUEST_CLOSED`; the consumer treats that as "already settled". |

State owner stays the usage child (`state/secret-requests`). The mirror holds no state. Settling from either side (chat card or Approval Box) leaves the other side to the consumer: it cancels its decision on `submitted` / `cancelled` (reason `submitted_externally` / `cancelled_externally`) and ignores the echo of its own submit / cancel.

## State transition

`pending` → `submitted` | `cancelled` (existing, unchanged); a submitted Bot request later erased becomes `cancelled` and raises `cancelled`. Each request leaves `pending` by either answer; a request never answered stays `pending` until the Owner or the Bot (withdraw) closes it (existing behavior, no timeout added).

## Failure

Approval Box absent or unsupported: the consumer's problem only; chat secret requests are unaffected because the hook is a parent-side listener, not a gate on creation.
