# Yui vendor keys used only inside auth mediation (target contract, draft 1)

Owner ruling B, 2026-12-30 09:35 JST. Task `privacy-protection/privacy/yui-keys-design`. Module side: Rai. Yui side and switch: Little Mermaid (facts: `bot-f39f4ec8:docs/yui-vendor-calls-20261230.md`). Not built yet.

## Aim and limit
- Yui's hosted server stores sealed blobs and cannot open them. It asks the module to make the vendor call.
- Limit, stated: the user's key still passes through the Yui server once, at entry (seal). A taken-over Yui can still operate homes through the module; it cannot read or export keys.

## Function map
```mermaid
flowchart LR
  A["app / browser"] -->|"keys, once"| Y["Yui server (hosted)"]
  Y -->|"yuihome caller socket: op vendor"| L["listener (Body)"]
  L --> C["module child: grant, master key, seal/open, audit"]
  C -->|"one home's opened secret + one typed action"| V["vendor host: own container and uid, no module mounts"]
  V -->|"HTTPS, fixed hosts"| X["SwitchBot / Nature Remo / Tuya"]
  V -->|"projected result (+ Tuya local keys)"| C
  C -->|"allowed fields only, local keys sealed"| Y
  Y -->|"finished LAN frames"| R["Yui LAN relay (owner's home only)"]
```

## The first problem: vendor parsing next to every other secret
Vendor answers are parsed only in the **vendor host**, never in the child.
| Vendor host has | Vendor host has not |
| --- | --- |
| one socket to the child; outbound HTTPS; the secrets of the calls in flight; the Tuya token cache (memory) | 1Password token, policy, audit, any module folder, any other item, the master key |

- The child treats its reply as untrusted: size bound, exact schema per action, and a reply that contains an input secret is refused.
- Pattern: the existing run host (F25): sibling compose service, same image, different uid, no state mounts. Molly owns the mount and deploy port.
- Limit: one vendor host process serves all homes, so a taken-over one sees the calls passing through it. A process per call would end that and lose the token cache.
- A child process in the Body was rejected: same uid, so it can read the module's files.

## Port: `op vendor` (caller socket `yuihome` only)
Request `{op:'vendor', name:'yui', action, home, sealed?, args}` -> `{outcome, code?, result?}`.
- Item `vendor yui` in the module's vault, field `vendor_key` (32 bytes). Grant `vendor yui`. It is not a `wrapkey` item: **no op returns an opened value**, so Yui can seal and never open.
- Blob: AES-256-GCM, aad `yui-vendor:v1:<homes.id>:<kind>` (`tuya-local` adds `:<deviceId>`). A blob does not open for another home or kind.
- Hosts and paths are fixed in code. The caller picks an action; ids match `^[A-Za-z0-9_-]{1,64}$`; region is one of `us eu jp we in cn`.

| action | args | result (allow-list; every other vendor field is dropped) |
| --- | --- | --- |
| `seal` | `kind` = `switchbot` {token, secret}, `remo` {token}, `tuya` {accessId, secret}, `tuya-local` {deviceId, localKey} | `sealed` |
| `poll` | `reads:[...]` of the read actions below (one call per home per tick, one audit line) | one result or code per read |
| `switchbot.devices`, `.status` | `id` | the fields Yui reads today |
| `switchbot.command` | `id, command` (the current list), `parameter` | - |
| `remo.devices`, `.appliances` | | the fields Yui reads today |
| `remo.aircon`, `.light`, `.signal` | `id`, the current form fields | - |
| `tuya.read` | `kind` (status batch, status, device, the list endpoints, homes, rooms, specifications), `id`/`uid`/cursor, `region` | projected fields; a list entry with a key carries `sealedLocal`, never `local_key`, only if `args.localKeys` |
| `tuya.command` | `id, commands:[{code, value}]`, `region` | - |
| `tuya.lan.frame` | `id, version 3.1/3.3, cmd, dps` + its sealed local key | finished frame |
| `tuya.lan.decode` | `id, version, frame` + sealed local key | `dps` |

- Tuya control stays two calls (`tuya.read` status, then `tuya.command`): the DP-code mapping stays Yui's, so hosted and self-hosted share it. No HTTP proxy exists.
- LAN: the module does the frame cryptography; Yui and its relay move finished frames. No exception for the Owner's home. Yui asks `localKeys` only for that home.
- Errors are codes (`vendor_1004`, `vendor_1010`, `vendor_160`, `timeout`, `unavailable`, `bad_blob`, `refused`), no vendor body.
- A command is sent once. No queue and no later resend. Only Tuya's "token invalid" (1010, not executed) is retried once with a new token.

## Audit and volume
One line per `seal`, command and refusal. Successful `poll` calls are summed into one line per home per hour (count, failures). Controls stay per call. A 60 s runner is then about 24 poll lines per home per day, not 1,440.

## States (one request)
```mermaid
stateDiagram-v2
  [*] --> Authorized: grant "vendor yui"
  [*] --> Refused: unknown caller, no grant, stopped, bad args
  Authorized --> Opened: master key read, blob opens (aad)
  Authorized --> Failed: bad_blob, key unreadable
  Opened --> Calling: sent to vendor host
  Opened --> Failed: vendor host unavailable
  Calling --> Answered: projected result passes the schema
  Calling --> Failed: timeout (25 s), vendor error, bad reply
  Refused --> [*]
  Failed --> [*]
  Answered --> [*]
```
| Fault | What happens | Self-exit |
| --- | --- | --- |
| Module or Body restarting | calls fail `unavailable`; Yui keeps reading, editing, sign-in, deletion; a control fails at once | the next tick or tap succeeds after the restart |
| Vendor host down or crashed | `unavailable` for vendor actions only; other module operations unaffected | compose restarts it |
| Blob does not open | `bad_blob`; Yui keeps the blob and never overwrites it | the user re-enters that key |

**Accepted change:** today homes keep working while the module is down; afterwards vendor control and sensor automations stop for that time.

## Yui side (Little Mermaid's to draw and build)
- Credentials leave the home row's read and write path (`persistRow` must not rewrite them).
- Region and `tuyaUid` are not sealed.
- Self-hosted keeps its in-process calls and `HOME_SECRETS_KEY`; one interface, two implementations.
- Migration: Yui opens the old blob with its home key, `seal`s each kind and each local key, stores the new blobs, then deletes the old form (backups included). Until then the old form stays readable.

## Guards
| Guard | Protects | Self-exit |
| --- | --- | --- |
| Fixed hosts, typed actions, id pattern | a caller steering a user's key to another server or path | a new vendor call is a module change |
| Allow-list projection and reply check | secret exposure to Yui | a needed field is added by a module change |
| aad per home and kind | one home's blob used as another's | seal again |

## Open for the audit
1. Is the vendor host the right isolation, or must it be a process per call?
2. Is the hourly sum of successful polls an acceptable audit?
