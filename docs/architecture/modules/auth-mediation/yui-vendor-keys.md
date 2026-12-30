# Yui vendor keys used only inside auth mediation (target contract, draft 3)

Owner ruling B, 2026-12-30 09:35 JST. Task `privacy-protection/privacy/yui-keys-design`. Module side: Rai. Yui side and switch: Little Mermaid (facts: `bot-f39f4ec8:docs/yui-vendor-calls-20261230.md`; Yui side: `kitepon/yui` branch `design/vendor-keys`, `docs/vendor-key-contract.md`). Audited 2026-12-30 (`yui-keys-audit`, CONDITIONAL_PASS; K1-K8 are in this text). Module child and vendor host are built; not live (see "Ports the other modules add").

## Aim and limit
- Yui's hosted server stores sealed blobs and cannot open them. It asks the module to make the vendor call.
- Limit, stated: the user's key still passes through the Yui server once, at entry (seal). A taken-over Yui can still operate homes through the module; it cannot read or export keys.

## Function map
```mermaid
flowchart LR
  A["app / browser"] -->|"keys, once"| Y["Yui server (hosted)"]
  Y -->|"yuihome caller socket: op vendor"| L["listener (Body)"]
  L --> C["module child: grant, master key, seal/open, audit"]
  C -->|"opened secrets of one call + typed action (hello/version first)"| V["vendor host: own container and uid, no module mounts; vendor calls, parsing, LAN frame encode/decode"]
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
- Sibling compose service, same image, its own uid. Its one mount is the socket folder; no module files. Molly owns the mount and deploy port ([vendor-host-unit.md](../runtime/vendor-host-unit.md)).
- Socket: `state/auth-mediation/vendor-socket/vendor.sock` in the state volume the Body already mounts. Folder uid 1001, gid 1001, 0770; socket 0660; vendor host uid 1003, gid 1001. No supplementary group: the Body's starter refuses every one of them.
- Network (protection: privilege escalation): egress to DNS and public HTTPS only, by the browser sidecar's egress rules; the Body, other containers and the LAN are unreachable.
- Every fetch uses `redirect: 'manual'`. An error ends its own call, never the process. One vendor answer is at most 1 MiB; a reply to the child is at most 2 MiB.
- LAN frames are encoded and decoded (and so parsed) in the vendor host, never in the child.
- Version: the child says `hello {version}` on each connection. A different major version = `unavailable`, logged; new fields are additive and ignored by the older side. The Body updater does not replace this service (run-host-unit.md), so the release swaps the vendor host first, then the Body (Trony). An install without the vendor host loses only op `vendor`.
- Limit: one vendor host process serves all homes, so a taken-over one sees the calls passing through it. A process per call would end that and lose the token cache.
- A child process in the Body was rejected: same uid, so it can read the module's files.

## Port: `op vendor` (caller socket `yuihome` only)
Request `{op:'vendor', name:'yui', action, home, sealed?, args}` -> `{outcome, code?, result?, resealed?}`.
- Item `vendor yui` in the module's vault, field `vendor_key` (32 bytes). Grant `vendor yui`. It is not a `wrapkey` item: **no op returns an opened value**, so Yui can seal and never open.
- Grants of the `yuihome` caller after the switch: `vendor yui` (this port) and `wrapkey yui-backup` (wrap and unwrap of the new home key, which then encrypts only Yui's backup copy; a new item Sakura makes). The `wrapkey yui-home` grants are revoked at step 4 of the switch in Yui's contract (Miranda, 2026-12-30).
- Blob: `v1.<keyId>.<base64 AES-256-GCM>`. The item holds the current `vendor_key` with its `vendor_key_id`, plus older keys (`vendor_key_<id>`) for opening only. A blob under an older key is answered with a new one in `resealed`, and action `reseal` renews idle blobs; an old key is removed once Yui holds no blob of it. aad `yui-vendor:v1:<homes.id>:<kind>` (`tuya-local` adds `:<deviceId>`). A blob does not open for another home or kind.
- `bad_blob` only when the key the blob names is present and the blob fails to authenticate. An unknown keyId, a missing or malformed `vendor_key` field or an unreadable item is `unavailable`: a fault on our side never asks a user to retype a key.
- Key rotation order: add the new key (the old one stays as `vendor_key_<id>`), flush the item cache, Yui reseals every blob, pushes its backup and reads it back, and only then the old key is removed.
- Hosts and paths are fixed in code. The caller picks an action; `home` and ids match `^[A-Za-z0-9_-]{1,64}$` (`home` is part of the aad); region is one of `us eu jp we in cn`. Tuya cursors (`last_row_key`, `last_id`) are bounded values (512 characters) that are URL-encoded into the query.

| action | args | result (allow-list; every other vendor field is dropped) |
| --- | --- | --- |
| `seal` | `kind` = `switchbot` {token, secret}, `remo` {token}, `tuya` {accessId, secret, uid}, `tuya-local` {deviceId, localKey}; optional `base` = the saved blob of the same home and kind: fields not sent are kept, merged inside the module | `sealed` |
| `reseal` | list of {kind, deviceId?, sealed} | new blobs |
| `batch` | `purpose` = `poll` or `sync`, `reads:[...]` of the read actions below, each with its own `sealed`, at most 256 per call (a home may hold 200 devices; a longer sync uses several calls) | one result or code per read, late ones included as `timeout`; `resealed` per blob |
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
- Bounds: a command call carries 1 to 16 commands; `code` matches `^[A-Za-z0-9_]{1,64}$`; `value` is a boolean, a finite number or a string of at most 1024 characters. Typed key fields are at most 512 characters each (`localKey` exactly 16). A request is at most 512 KiB.
- A batch runs 10 vendor reads in parallel; Tuya's per-device fallback runs inside the batch. One tick sends one `poll` batch per home for all three vendors; a `sync` asks once more for reads that came back as `timeout`.
- The reply check ignores input secrets shorter than 6 characters (as `makeScrubber` does).
- `not_sent` and `unavailable` mean the command did not leave. At every hop (caller socket, facade, child, vendor host): before the request is handed to the next hop = `not_sent` / `unavailable`; after it, no typed answer = `unknown`. The facade tells the two apart by `error.outcome === 'not_accepted'`, as `directEntry` does. Each hop is tested by cutting it after the send.
- Errors are codes, no vendor body: `vendor_<number>` (Tuya 1004/1010/1106/2008, SwitchBot 160/161/171), `http_<status>` (Remo has nothing else), `bad_key`, `bad_frame`, `bad_blob`, `refused`, `unavailable`, `timeout` (a read), and for a command `not_sent` or `unknown` (sent, no answer: it may have been carried out).
- Time limits: a `batch` answers within 20 s, a command within 10 s; Yui's socket limit is longer than both.
- `specifications` returns the DP map; Yui asks it, like `localKeys`, only for the LAN owner's home.
- A command is sent once. No queue and no later resend. Only Tuya's "token invalid" (1010, not executed) is retried once with a new token.

## Audit and volume
The audit must not keep a record of how people live, nor outlive an account deletion (the retention archive can copy lines off the server). **No home id, device id or value is in any line.**
- One line each: `seal`, `reseal`, refusals.
- Commands (control LAN frames included), `poll` and `sync`: summed per hour per action and outcome (`vendor yui`, action, outcome, count), written at the hour and at quiesce. The first failure of an (action, outcome) in an hour also gets its own line; repeats only count.
- A consumer that needs the home must first have its retention decided (Sakura, Miranda). None exists.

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
| Module or Body restarting, request not yet handed over | `unavailable` / `not_sent`; Yui keeps reading, editing, sign-in, deletion | the next tick or tap succeeds after the restart |
| Module, Body or vendor host stops after a command was handed over | `unknown`: it may already have run, so it is not safe to repeat blindly | the user looks at the device and decides |
| Vendor host down before the request is handed over | `unavailable` / `not_sent` for vendor actions only; other module operations unaffected | compose restarts it |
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

## Exact shapes (as built)
| Call | `args` | top-level `sealed` | when `outcome` = `granted` |
| --- | --- | --- | --- |
| `seal` | `{kind, ...fields, base?}` | - | `result: {sealed}` |
| `reseal` | `{blobs: [{kind, deviceId?, sealed}]}` | - | `result: {blobs: [{sealed} or {code}]}` |
| `batch` | `{purpose, reads: [{action, args, sealed}]}` | - | `result: [{ok: true, data, resealed?} or {ok: false, code, resealed?}]` |
| one read | the action's args | the kind's blob | `result: data`, `resealed?` |
| one command | the action's args | the kind's blob | `resealed?` |
| `tuya.lan.frame` | `{items: [{id, version, cmd, seq, dps?, sealed}]}` (`cmd` query or control) | - | `result: [{ok: true, frame} or {ok: false, code}]` |
| `tuya.lan.decode` | `{items: [{id, version, frame, sealed}]}` | - | `result: [{ok: true, dps} or {ok: false, code}]` |

Action args: `switchbot.status {id}`, `switchbot.command {id, command, parameter?}`, `remo.aircon {id, button?, operation_mode?, temperature?, air_volume?, air_direction?}`, `remo.light {id, button}`, `remo.signal {id}`, `tuya.command {id, region, commands}`, `tuya.read {kind, region, id?, ids?, room?, cursor?, localKeys?}`. `kind`: `status_batch` (`ids`, at most 20), `status`, `device`, `user_devices`, `associated_devices`, `iot03_devices`, `v13_devices` and `v2_devices` (`cursor`), `homes`, `home_devices` (`id` = home), `rooms` (`id` = home), `room_devices` (`id` = home, `room`), `specifications`. Device lists come back as `{list, last_row_key?, has_more?}`; `homes` and `rooms` as `{list}`.
A failure is `{outcome: 'error', code}`; a refusal by the grant is `{outcome: 'denied' | 'stopped' | 'unknown-caller', code: 'refused'}`.

## Ports the other modules add (built, not live)
| Owner | What |
| --- | --- |
| integration (Molly), `src/auth-mediation-facade.mjs` | `vendor: params` calls the child method `vendor`. A rejected call becomes `{outcome: 'error', code}`: `refused` for `AUTH_MEDIATION_INVALID`; for a read `unavailable`; for a command (`COMMANDS` of `vendor-contract.mjs`) `not_sent` when `error.outcome === 'not_accepted'`, else `unknown`. Never the "not running" text |
| runtime (Molly), `src/auth-mediation-relay.mjs` | on a `caller-socket` frame only, op `vendor` calls `facade.vendor({name, action, home, args, sealed?, via: 'caller-socket', unit})` |
| runtime and distribution (Molly), built | the vendor host service: opt-in `distribution/server/compose.vendor-host.yaml` ([vendor-host-unit.md](../runtime/vendor-host-unit.md)) |
