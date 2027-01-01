# Rate-limit fallback settings

Usage owns one shared, ordered configuration through its existing settings port. Execution owns matching the member's normal selection and applying the ordered fallback targets when it observes a rate limit. Native apps edit the same record through the Owner HTTP API.

```mermaid
flowchart LR
  Apps[Native Settings apps] -->|GET or PATCH /api/settings/rateLimitFallback| HTTP[Owner Settings HTTP]
  Profile[Distribution profile: developerAccessAllowed] -->|gate gemini-web on PATCH| HTTP
  HTTP -->|Captured Owner context| Facade[Usage settings facade]
  Execution[Execution] -->|Read with captured system context| Facade
  Facade -->|Validated settings RPC| Service[Usage settings service]
  Service -->|Read or serialized compare and replace| Store[Shared rate-limit-fallback.json]
  Service -->|Same record| Facade
  Facade -->|Revision and ordered patterns| Execution
  Facade -->|Revision and ordered patterns| HTTP
```

## Fallback list: functions

```mermaid
flowchart LR
  Http["createUsageApi"] --> Input["rateLimitFallbackInputValid: every step is an AI or opencode, gemini-web only as home"]
  Http --> Update["RateLimitFallbackSettings.update"]
  Update --> Input
  Update --> Canon["canonicalFallbackPatterns"]
  Boot["RateLimitFallbackSettings.initialize"] --> Record["rateLimitFallbackRecordValid"]
  Channel["usage process schema and results"] --> Input
  Channel --> Record
  Execution --> Read["RateLimitFallbackSettings.configuration"]
```

## Fallback list: data flow

```mermaid
flowchart LR
  Owner["Owner's app"] -->|expectedRevision, patterns| Valid{input valid, homes distinct, revision current}
  Valid -->|no| Refuse["typed refusal, nothing written"]
  Valid -->|yes| File[("rate-limit-fallback.json")]
  File -->|revision, patterns| Owner
  File -->|revision, patterns| Execution
```

## Fallback list: states

```mermaid
stateDiagram-v2
  [*] --> Empty: no file
  [*] --> Saved: file valid
  [*] --> Invalid: file unreadable or a step is unknown to this version
  Empty --> Saved: update
  Saved --> Saved: update, empty list included
  Invalid --> [*]: the file stays, exit is a version that knows it
```

## Public contract

`GET /api/settings/rateLimitFallback` returns `{"rateLimitFallback": Record}`. `PATCH` at the same path accepts `Update` as an `application/json` body and returns the same envelope. Both paths require the Owner's authenticated app connection. Each PATCH replaces the whole ordered list and must supply the revision last read. An empty list clears the setting. An unsaved installation reads as `{"rateLimitFallback":{"revision":null,"patterns":[]}}`.

```text
Record  = { revision: UUIDv4 | null, patterns: Pattern[0..10] }
Update  = { expectedRevision: UUIDv4 | null, patterns: Pattern[0..10] }
Pattern = { steps: [Home, Step[0..4]] }
Step    = { harness: "claude" | "codex" | "grok" | "cursor" | "antigravity" | "opencode",
            model: string, reasoningEffort?: string }
Home    = Step, whose harness may also be "gemini-web" (developer distribution only)
```

Object keys are closed. UUIDv4 values are lowercase. Model IDs and effort values are case-sensitive, nonempty, trimmed strings without control characters, limited to 200 and 50 Unicode code points respectively. IDs use the same spelling as member settings and catalog selections. Usage validates the structure and overlap without depending on the live catalog.

An `antigravity` step saved under an old `<family>-<effort>` name is read and saved as that family and effort (execution's `antigravityModelId`, [limit-wait](../execution/limit-wait.md)). The overlap check sees the new names; a stored file whose two lists become equal keeps the first.

The first step is the home match. Omitted home `reasoningEffort` matches any effort for that harness/model. A supplied effort matches that exact value. Two homes for one harness/model cannot share an effort or overlap through an omitted effort. Different exact efforts for that harness/model can coexist. The remaining steps are fallback targets in order. Omitted target `reasoningEffort` leaves the effort unspecified. A pattern with only a home has no fallback targets.

```json
{
  "expectedRevision": null,
  "patterns": [
    {
      "steps": [
        {"harness": "claude", "model": "sonnet", "reasoningEffort": "medium"},
        {"harness": "antigravity", "model": "gemini-4-neon"}
      ]
    }
  ]
}
```

- `400 RATE_LIMIT_FALLBACK_INPUT_INVALID` covers malformed input, including an unsupported harness or limits exceeded.
- `400 RATE_LIMIT_FALLBACK_DUPLICATE_HOME` covers overlapping homes.
- `409 RATE_LIMIT_FALLBACK_REVISION_CONFLICT` means the caller should fetch the latest record before editing again.
- `403 RATE_LIMIT_FALLBACK_OWNER_REQUIRED` covers attempts on the internal HTTP entrance.
- `503 RATE_LIMIT_FALLBACK_UNAVAILABLE` means the installed Usage child lacks this method. Bodies predating this route can return 404 for GET.
- `500 RATE_LIMIT_FALLBACK_STATE_INVALID` and `500 RATE_LIMIT_FALLBACK_STATE_FAILED` distinguish invalid stored data from an I/O failure.

Execution reads the identical unwrapped `Record` through `usageAssembly.facade.settings.rateLimitFallback({ usageContext: usageAssembly.systemContext('settings.rateLimitFallback') })`. Owner HTTP uses the same read and `settings.updateRateLimitFallback` for writes. Neither uses a projected snapshot, so an older body and a newer Usage child can run together without new projection or handoff fields. A new body can continue using an older Usage child for the existing settings.

Usage stores `{schema:"bellteam.rate-limit-fallback.v1",revision,patterns}` under `shared/tools/bellteam-settings/rate-limit-fallback.json`. Changes are serialized, compare the current revision, and atomically replace the file before the record is published to callers. An identical replacement returns the existing revision. Startup and exchange read the persisted record. A missing file yields the empty default. An invalid file surfaces a typed failure for this setting and stays intact.

### Developer-only `gemini-web` (`feat-gemini-web-ratelimit-fallback-20261224`)

| Contact | Contract |
| --- | --- |
| Gate owner | The Body: `createUsageApi` (`src/usage/http-api.mjs`) reads the `distribution-profile` port's `developerAccessAllowed` (injectable option, for tests; an omitted option takes the running distribution's profile, which is `false` on a commercial build). The Usage child never reads its own profile: a published usage archive carries the general profile even on a developer server |
| PATCH | `gemini-web` as `steps[0]` needs `developerAccessAllowed` true; otherwise, and for `gemini-web` in `steps[1..]` on either distribution: `400 RATE_LIMIT_FALLBACK_INPUT_INVALID` before the Usage call, the same answer as today. This is the only write entrance |
| Shape validators | `rateLimitFallbackInputValid` / `rateLimitFallbackRecordValid` (channel, result and store checks) accept `CLI_IDS` and `opencode` at every position, plus `gemini-web` in `steps[0]`. `CLI_IDS` itself is unchanged |
| GET, execution read | Unchanged: the stored record. A commercial server cannot have saved `gemini-web` |
| Overlap, limits | Unchanged |
| Native apps | The home picker offers `gemini-web` when `/api/models` lists it (or the step already holds it); target pickers never do, and a `gemini-web` home cannot be moved into a target position. Its limit is shown, matched to the step and reset as [execution defines](../execution/harness-accounts.md#gemini-web-in-the-account-list-bug-gemini-web-settings-limit-20261228) |
| Mixed versions | New Body, older Usage child: the child refuses a `gemini-web` update (`USAGE_INPUT_INVALID`), nothing is written; other settings work |
| Rollback | An older Body or Usage child treats a saved record holding `gemini-web` as invalid: the setting fails typed, the file stays, no fallback runs. Exit: roll forward. Before a lasting rollback, the Owner saves the list without `gemini-web` |

Execution owns what a step does ([gemini-web seat](../execution/gemini-web-seat.md)). `gemini-web` is a home only.

### `opencode`

A step at every position and in every distribution, without a gate. Model ids are OpenCode's full ids (`google-ai-plan/<model>`, `google/<model>`). Execution's part and the limit scopes: [opencode-seat.md](../../opencode-seat.md#rate-limit-fallback).

| Case | What happens |
| --- | --- |
| New Body, older Usage child | the child refuses the update (`USAGE_INPUT_INVALID`), nothing is written |
| App that does not know `opencode` here | Windows, Linux and Android show the id as the name. Apple cannot decode the list and shows its load error until the app is updated; the fallback itself keeps working. It can only happen after a newer app saved such a step |
| Rollback to a version without this | a list holding `opencode` is invalid there: the setting fails typed, the file stays, no fallback runs. Exit: roll forward. Before a lasting rollback, the Owner saves the list without `opencode` |

### JSON Schema

The `gemini-web` enum value is accepted only as described above. The PATCH request uses `$defs.update`; GET and PATCH success use `$defs.response`. Home overlap is checked separately as described above.

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$defs": {
    "revision": {
      "anyOf": [
        {"type": "null"},
        {"type": "string", "pattern": "^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"}
      ]
    },
    "identifier": {
      "type": "string",
      "minLength": 1,
      "pattern": "^\\S(?:[\\s\\S]*\\S)?$",
      "not": {"pattern": "[\\u0000-\\u001f\\u007f-\\u009f]"}
    },
    "step": {
      "type": "object",
      "additionalProperties": false,
      "required": ["harness", "model"],
      "properties": {
        "harness": {"enum": ["claude", "codex", "grok", "cursor", "antigravity", "opencode"]},
        "model": {"$ref": "#/$defs/identifier", "maxLength": 200},
        "reasoningEffort": {"$ref": "#/$defs/identifier", "maxLength": 50}
      }
    },
    "home": {
      "type": "object",
      "additionalProperties": false,
      "required": ["harness", "model"],
      "properties": {
        "harness": {"enum": ["claude", "codex", "grok", "cursor", "antigravity", "opencode", "gemini-web"]},
        "model": {"$ref": "#/$defs/identifier", "maxLength": 200},
        "reasoningEffort": {"$ref": "#/$defs/identifier", "maxLength": 50}
      }
    },
    "patterns": {
      "type": "array",
      "maxItems": 10,
      "items": {
        "type": "object",
        "additionalProperties": false,
        "required": ["steps"],
        "properties": {
          "steps": {"type": "array", "minItems": 1, "maxItems": 5, "prefixItems": [{"$ref": "#/$defs/home"}], "items": {"$ref": "#/$defs/step"}}
        }
      }
    },
    "record": {
      "type": "object",
      "additionalProperties": false,
      "required": ["revision", "patterns"],
      "properties": {
        "revision": {"$ref": "#/$defs/revision"},
        "patterns": {"$ref": "#/$defs/patterns"}
      },
      "if": {"properties": {"revision": {"type": "null"}}},
      "then": {"properties": {"patterns": {"maxItems": 0}}}
    },
    "update": {
      "type": "object",
      "additionalProperties": false,
      "required": ["expectedRevision", "patterns"],
      "properties": {
        "expectedRevision": {"$ref": "#/$defs/revision"},
        "patterns": {"$ref": "#/$defs/patterns"}
      }
    },
    "response": {
      "type": "object",
      "additionalProperties": false,
      "required": ["rateLimitFallback"],
      "properties": {"rateLimitFallback": {"$ref": "#/$defs/record"}}
    }
  },
  "oneOf": [{"$ref": "#/$defs/update"}, {"$ref": "#/$defs/response"}]
}
```
