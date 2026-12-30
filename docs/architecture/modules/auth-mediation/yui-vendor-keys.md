# Yui vendor keys used only inside auth mediation (target contract, draft 2)

Owner ruling B, 2026-12-30 09:35 JST. Task `privacy-protection/privacy/yui-keys-design`. Module side: Rai. Yui side and switch: Little Mermaid (facts: `bot-f39f4ec8:docs/yui-vendor-calls-20261230.md`; Yui side: `kitepon/yui` branch `design/vendor-keys`, `docs/vendor-key-contract.md`). Not built yet.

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
Request `{op:'vendor', name:'yui', action, home, sealed?, args}` -> `{outcome, code?, result?, resealed?}`.
- Item `vendor yui` in the module's vault, field `vendor_key` (32 bytes). Grant `vendor yui`. It is not a `wrapkey` item: **no op returns an opened value**, so Yui can seal and never open.
- Grants of the `yuihome` caller after the switch: `vendor yui` (this port) and `wrapkey yui-backup` (wrap and unwrap of the new home key, which then encrypts only Yui's backup copy; a new item Sakura makes). The `wrapkey yui-home` grants are revoked at step 4 of the switch in Yui's contract (Miranda, 2026-12-30).
- Blob: `v1.<keyId>.<base64 AES-256-GCM>`. The item holds the current `vendor_key` with its `vendor_key_id`, plus older keys (`vendor_key_<id>`) for opening only. A blob under an older key is answered with a new one in `resealed`, and action `reseal` renews idle blobs; an old key is removed once Yui holds no blob of it. aad `yui-vendor:v1:<homes.id>:<kind>` (`tuya-local` adds `:<deviceId>`). A blob does not open for another home or kind.
- Hosts and paths are fixed in code. The caller picks an action; ids match `^[A-Za-z0-9_-]{1,64}$`; region is one of `us eu jp we in cn`. Tuya cursors (`last_row_key`, `last_id`) are bounded values (512 characters) that are URL-encoded into the query.

| action | args | result (allow-list; every other vendor field is dropped) |
| --- | --- | --- |
| `seal` | `kind` = `switchbot` {token, secret}, `remo` {token}, `tuya` {accessId, secret, uid}, `tuya-local` {deviceId, localKey}; optional `base` = the saved blob of the same home and kind: fields not sent are kept, merged inside the module | `sealed` |
| `reseal` | list of {kind, deviceId?, sealed} | new blobs |
| `batch` | `purpose` = `poll` or `sync`, `reads:[...]` of the read actions below, at most 256 per call (a home may hold 200 devices; a longer sync uses several calls) | one result or code per read, late ones included as `timeout` |
| `switchbot.devices`, `.status` | `id` | the fields Yui reads today |
| `switchbot.command` | `id, command` (the current list), `parameter` | - |
| `remo.devices`, `.appliances` | | the fields Yui reads today |
| `remo.aircon`, `.light`, `.signal` | `id`, the current form fields | - |
| `tuya.read` | `kind` (status batch, status, device, the list endpoints, homes, rooms, specifications), `id`/cursor, `region`; the uid comes from the `tuya` blob | projected fields; a list entry with a key carries `sealedLocal`, never `local_key`, only if `args.localKeys` |
| `tuya.command` | `id, commands:[{code, value}]`, `region` | - |
| `tuya.lan.frame` | list (max 256) of {`id, version 3.1/3.3, cmd, seq, dps`, sealed local key} | finished frames |
| `tuya.lan.decode` | list (max 256) of {`id, version, frame`, sealed local key} | `dps` or `bad_key` / `bad_frame` per item; Yui reads the clear header (retcode, CRC) itself |

- Tuya control stays two calls (`tuya.read` status, then `tuya.command`): the DP-code mapping stays Yui's, so hosted and self-hosted share it. No HTTP proxy exists.
- LAN: the module does the frame cryptography; Yui and its relay move finished frames. No exception for the Owner's home. Yui asks `localKeys` only for that home.
- Errors are codes, no vendor body: `vendor_<number>` (Tuya 1004/1010/1106/2008, SwitchBot 160/161/171), `http_<status>` (Remo has nothing else), `bad_key`, `bad_frame`, `bad_blob`, `refused`, `unavailable`, `timeout` (a read), and for a command `not_sent` or `unknown` (sent, no answer: it may have been carried out).
- Time limits: a `batch` answers within 20 s, a command within 10 s; Yui's socket limit is longer than both.
- `specifications` returns the DP map; Yui asks it, like `localKeys`, only for the LAN owner's home.
- A command is sent once. No queue and no later resend. Only Tuya's "token invalid" (1010, not executed) is retried once with a new token.

## Audit and volume
One line per `seal`, `reseal`, command (control LAN frames included) and refusal, and one per `sync`. Successful `poll` batches and LAN status frames are summed into one line per home per hour (count, failures). A 60 s runner is then about 24 such lines per home per day, not 1,440.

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
  Calling --> Failed: time limit (20 s batch, 10 s command), vendor error, bad reply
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
- Region is not sealed; `tuyaUid` is (it identifies a person's vendor account).
- Self-hosted keeps its in-process calls and `HOME_SECRETS_KEY`; one interface, two implementations.
- Migration and its order: "Switch and migration" in Yui's contract (seal named homes, check live, new home key under `wrapkey yui-backup`, revoke `yui-home`).

## Guards
| Guard | Protects | Self-exit |
| --- | --- | --- |
| Fixed hosts, typed actions, id pattern | a caller steering a user's key to another server or path | a new vendor call is a module change |
| Allow-list projection and reply check | secret exposure to Yui | a needed field is added by a module change |
| aad per home and kind | one home's blob used as another's | seal again |

## Open for the audit
1. Is the vendor host the right isolation, or must it be a process per call?
2. Is the hourly sum of successful polls an acceptable audit?
