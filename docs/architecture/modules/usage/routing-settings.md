# Unified routing AI settings (`routing`)

Design for evolving the existing `routing` feature into unified **振り分け専用 AI** (`bellteam.routing-settings.v1`), matching the cross-platform contract agreed in `routing-ai-and-clone-offload-20270102/c1-princess-settings-contract`.

Scope: `usage` owns the settings schema, dual secret storage, backward-compatible migration, HTTP endpoints, SSE notification trigger, and the `routingConfig` port. `conversation` owns the TypeSafe / Google Gemini Decisions HTTP calls, mutual fallback logic, and the cooldown timer. `usage` never calls TypeSafe or Google Gemini directly.

## 1. Backward-compatible `GET /api/settings` summary

`GET /api/settings` keeps `settings[id="routing"]` compatible with published `1.0.27` apps:

- `id`: `"routing"`
- `title`: localized `feature.routing.title` (`"振り分け専用 AI"`)
- `enabled`: `hasAnyKey && (features.roomRouting || features.cloneOffload || features.connectionCheck)`
- `status`: `!hasAnyKey ? "unconfigured" : enabled ? "enabled" : "disabled"`
- `error`: optional `{ code, message }` (when a key/config file is unreadable or apply failed)
- `fields`: exactly one entry:
  ```json
  [{ "key": "apiKey", "label": "<localized TypeSafe APIキー>", "secret": true, "value": "", "configured": "<providers.typesafe.configured>", "required": false }]
  ```
- Never add `geminiApiKey`, `priority`, `roomRouting`, `cloneOffload`, or `connectionCheck` to `fields[]` (older apps render non-secret fields as raw text inputs and auto-disable when a required field is cleared).

## 2. Dedicated Owner-only HTTP API

Both routes are Owner-only (`!internal`); internal/seat requests receive `403 SETTINGS_FEATURE_OWNER_ONLY`.

### `GET /api/settings/routing`

Zero secret values are ever returned or logged.

```json
{
  "routing": {
    "schema": "bellteam.routing-settings.v1",
    "revision": "<uuid-v4>",
    "providers": {
      "typesafe": { "configured": true },
      "gemini": { "configured": false }
    },
    "priority": "typesafe",
    "features": {
      "roomRouting": true,
      "cloneOffload": false,
      "connectionCheck": true
    },
    "runtime": {
      "state": "inactive | normal | fallback | unavailable",
      "activeProvider": "typesafe | gemini | null",
      "fallbackFrom": "typesafe | gemini | null",
      "fallbackReason": "quota | rate_limit | auth | timeout | server_error | null",
      "cooldownUntil": "<ISO-8601> | null",
      "message": "<localized string> | null"
    },
    "error": null
  }
}
```

- `runtime` is composed on read from the optional `readRoutingRuntime()` callback supplied by integration from `conversation` (secret-free snapshot).
- When `readRoutingRuntime()` is absent:
  - if `!enabled`: `{ state: "inactive", activeProvider: null, fallbackFrom: null, fallbackReason: null, cooldownUntil: null, message: null }`
  - if `enabled`: `{ state: "normal", activeProvider: effectivePrimary, fallbackFrom: null, fallbackReason: null, cooldownUntil: null, message: null }` where `effectivePrimary` is `priority` if configured, otherwise the other configured provider.
- When `fallbackReason` is non-null, `src/usage/http-api.mjs` resolves `runtime.message` from `src/usage/messages/<locale>.json` (`Accept-Language`). No periodic cooldown-tick SSE events are emitted.

### `PATCH /api/settings/routing`

Supports two mutually exclusive request shapes:

1. **Structured (new apps)**:
   ```json
   {
     "revision": "<uuid-v4>",
     "typesafeApiKey": "<optional: omit=unchanged, ''=clear, non-empty=set>",
     "geminiApiKey": "<optional: omit=unchanged, ''=clear, non-empty=set>",
     "priority": "typesafe | gemini",
     "features": { "roomRouting": true, "cloneOffload": false, "connectionCheck": true }
   }
   ```
   - `features.roomRouting` and `features.cloneOffload` are required. `features.connectionCheck` is an optional boolean: omitted (apps that predate it) is resolved in this order: `false` if `roomRouting` and `cloneOffload` are both `false`; `true` if this save is the first-key setup (no key before, at least one after) and `roomRouting` is `true`; otherwise the saved value. An explicit value always wins, also with both other switches off. Any other `features` key, or a non-boolean, returns `400 ROUTING_INPUT_INVALID`.
   - Values are trimmed; empty string after trim clears that key.
   - `geminiApiKey` and `typesafeApiKey` must be strings without `\0`; non-empty `geminiApiKey` matches `/^[\x21-\x7e]{1,512}$/u` (same rule as `openCodeCredit`).
   - Mixing legacy keys (`enabled`, `values`, `secretRequestId`) with structured keys (`revision`, `typesafeApiKey`, `geminiApiKey`, `priority`, `features`) returns `400 ROUTING_INPUT_INVALID`.
   - Stale `revision` returns `409 ROUTING_REVISION_CONFLICT` with the current `{ routing }` payload.
   - If `(features.roomRouting || features.cloneOffload)` is `true` and zero keys remain configured after edits, returns `400 ROUTING_KEY_REQUIRED`. `connectionCheck` never requires a key (it is inert without one), so removing the last key still works.
   - One configured key allows either `priority` value; runtime uses the configured provider.
2. **Legacy compatibility (`1.0.27` apps)**:
   ```json
   { "enabled": true, "values": { "apiKey": "<optional>" } }
   ```
   - No structured keys or `revision`.
   - Updates `typesafeApiKey` (if `values.apiKey` is present) and updates `features.roomRouting` (`enabled === false` sets `roomRouting`, `cloneOffload` and `connectionCheck` to `false`), preserving `geminiApiKey`, `priority`, and (when `enabled !== false`) `cloneOffload` and `connectionCheck`. Exceptions: the first-key setup that ends with `roomRouting: true` also sets `connectionCheck: true`, and so does `enabled === true` while all three features are `false`, so switching off and on in an app without the new toggle does not lose it.
   - The generic `settings.update` path for `routing` applies the same three-feature rule.
   - Enforces the same zero-key rule (`400 ROUTING_KEY_REQUIRED`).

On every successful `PATCH` (structured or legacy):
- Persists changes atomically (see section 3).
- Advances `revision` (UUID v4) and increments `FeatureSettings.routingEpoch`.
- Clears any previous `routing` apply error and signals `conversation` via `routing.changed` with `resetCooldown: true` (immediate cooldown/fallback reset).
- Emits the existing SSE event `{ type: "settings", featureId: "routing" }`.
- Returns `200 { routing, setting }`.

## 3. Storage, migration, and safe rollback

All files live under `shared/tools/bellteam-settings/` (directory mode `0700`, files written atomically with mode `0600`).

| File | Contents | Purpose |
| --- | --- | --- |
| `settings.json` | `routing: { enabled, apiKey }` | Existing shape kept untouched for older servers. `apiKey` is the TypeSafe key (`""` if unset). On disk, `enabled` is `Boolean(typesafeApiKey.trim()) && (features.roomRouting || features.cloneOffload)` so a rolled-back older server never throws `FEATURE_SETTINGS_UNCONFIGURED` when only a Gemini key is configured. `connectionCheck` is deliberately not part of this on-disk value: an older server must not read it as room routing being on. |
| `routing-config.json` | `{ schema: "bellteam.routing-config.v1", revision, priority, features: { roomRouting, cloneOffload }, connectionCheck }` | Non-secret structured routing config. `connectionCheck` is a top-level field, not inside `features`: the reader before this feature rejects any third `features` key (`routingFeaturesValid` requires exactly two), which after a rollback would discard `priority` and `cloneOffload`. Older servers ignore the top-level field; if one saves the file, the field is dropped, and after upgrading it follows the other two switches again. |
| `routing-gemini-key.json` | `{ apiKey, revision }` | Google Gemini **Paid** API key for routing only, completely separate from `openCodeCredit`'s `opencode-key.json`. Deleted via `rm(..., { force: true })` when cleared. Ignored by older servers. |

### Migration on `initialize()`

1. Read `routing-gemini-key.json`. `ENOENT` means no Gemini key. An unreadable/malformed file yields no Gemini key and records `FEATURE_KEY_UNREADABLE` on `routing` without failing startup.
2. Read `routing-config.json`. `ENOENT` migrates from existing `settings.routing`:
   - `priority`: `"typesafe"`
   - `features`: `{ roomRouting: settings.routing.enabled, cloneOffload: false, connectionCheck: settings.routing.enabled }`
   - `revision`: generated UUID v4 (persisted on first structured/legacy write or lazily if writable).
   An unreadable/malformed file falls back to the migrated defaults and records `ROUTING_CONFIG_UNREADABLE` on `routing` without failing startup.
   A readable file without `connectionCheck` (written before this feature) reads as `connectionCheck: roomRouting || cloneOffload`, with the same `revision`; a non-boolean value makes the file malformed.
3. In memory, `enabled = hasAnyKey && (features.roomRouting || features.cloneOffload || features.connectionCheck)`. An absent `connectionCheck` follows the older switches, so upgrading never starts provider calls on a server that had routing off.
4. Write order on save (same rollback discipline as `FeatureSettings.saveKey` for `openCodeCredit`): snapshot previous bytes -> write `routing-gemini-key.json` (if changed) -> write `routing-config.json` -> write `settings.json`. If a later write fails, restore prior files so disk state stays consistent.

### Secret handling

- Never return `typesafeApiKey` or `geminiApiKey` in `GET /api/settings`, `GET /api/settings/routing`, `PATCH` responses, SSE events, errors, or diagnostic logs.
- `routing-gemini-key.json` is never shared with or copied from `opencode-key.json`.
- Usage child projection (`src/usage/projection.mjs`) keeps `routing` summary fields compatible; structured routing reads/writes go through explicit usage IPC methods (`settings.routing`, `settings.updateRouting`).

## 4. Provided port to `conversation` (`routingConfig`)

Entry points: `src/feature-settings.mjs`, `src/usage/conversation-effects.mjs`, `src/usage/http-api.mjs`.

| Signal / method | Direction | Payload & semantics |
| --- | --- | --- |
| `routingState()` | `usage` -> parent (sync, no secrets) | `{ enabled, epoch }`. |
| `settings.routingRuntimeConfig` | Body-parent `ConversationRouting` -> `usage` (system-only, no child process) | `{ enabled, epoch, priority, features: { roomRouting, cloneOffload, connectionCheck }, providers: { typesafe: { configured, apiKey }, gemini: { configured, apiKey } } }`. `apiKey` is `null` when `!enabled` or unset. |
| `usage.routing.read` | `conversation` -> `usage` (effect, authorized call only) | Input `{}`. Returns `{ enabled, epoch, apiKey }` (TypeSafe key, `null` when `!enabled` or unset). Carries no feature switches. |
| `routing.changed` | `usage` -> `conversation` (on successful save, no secrets) | Input `{ enabled, epoch, resetCooldown: true }`. Awaits ACK `{ applied: true, epoch }`. `conversation` drops stale-epoch references and immediately resets fallback/cooldown state. Apply failure records `FEATURE_APPLY_FAILED` on `routing` while keeping the saved config and bumped epoch. |
| `readRoutingRuntime()` | `conversation` -> `usage` (injected read-only callback, no secrets) | Returns `{ state, activeProvider, fallbackFrom, fallbackReason, cooldownUntil }` for `GET /api/settings/routing`. |

No credentials are read at `conversation` startup/ready, no credentials travel in `routing.changed`, and no background cooldown polling/SSE is introduced.

## 5. Failure behaviour

`connectionCheck` is one more saved switch: it adds no running state, timer or retry to `usage`. `usage` only stores it and reports it; asking a provider, cooldown and fail-open belong to `conversation`, and what a caller does with an unavailable answer belongs to that caller.

| When | What `usage` does |
| --- | --- |
| no routing key is configured | `enabled: false`, no key leaves `usage`; `connectionCheck` keeps its value |
| `routing-config.json` is unreadable | migrated defaults (`connectionCheck` following `roomRouting`) and `ROUTING_CONFIG_UNREADABLE`; startup goes on |
| `routing-gemini-key.json` is unreadable | no Gemini key and `FEATURE_KEY_UNREADABLE`; startup goes on |
| a write fails during `PATCH` | previous files are restored, memory and `revision` are unchanged, the request fails |
| `routing.changed` is not acknowledged | the saved value stays, `FEATURE_APPLY_FAILED` is recorded on `routing` |
