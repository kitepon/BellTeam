# Vendor host unit (deploy port of Yui's vendor keys)

Owner: Molly (assembly, image, compose, swap behaviour). Behaviour and protocol: [yui-vendor-keys.md](../auth-mediation/yui-vendor-keys.md), owner Rai.

## What it is
An opt-in sibling compose service `vendor-host`: the Body image, entry `src/auth-mediation-vendorhost.mjs`. It gets the secrets of the calls in flight, makes the vendor calls and parses the answers.

## Function and data flow
```mermaid
flowchart LR
  P["vendor-host-prepare (one-shot, uid 1001)"] -->|"creates the folder, 0770"| F[("state/auth-mediation/vendor-socket")]
  C["auth-mediation child in the Body (uid 1001)"] -->|"connect, hello, call"| S["vendor.sock (uid 1003, gid 1001, 0660) in that folder"]
  H["vendor-host (uid 1003, gid 1001)"] -->|"binds"| S
  H -->|"DNS and public HTTPS only"| X["SwitchBot / Nature Remo / Tuya"]
```

## Mounts and identity
| Item | Value | Protects |
| --- | --- | --- |
| only mount | server-state volume, subpath `state/auth-mediation/vendor-socket`, at `/srv/bellteam/state/auth-mediation/vendor-socket` | secret exposure: the host sees one folder that holds only its socket |
| socket path (`VENDOR_SOCKET`) | `/srv/bellteam/state/auth-mediation/vendor-socket/vendor.sock`, the same on both ends | |
| folder | uid 1001, gid 1001, 0770, made by the one-shot prepare step | |
| process | uid 1003, gid 1001 (the group it shares with the Body), no other group, no capability after the start script | privilege escalation: not the Body's uid, so no access to module files or processes |
| root file system | read-only | |

Why not a volume of its own with a dedicated group (draft 3): the Body's starter refuses every supplementary group (`scripts/server-start.c`, `BELLTEAM_SERVER_IDENTITY`; `scripts/module-start.c` likewise), and a new Body mount makes the host updater's storage check refuse until the production model and container are remade. The Body gets no new mount, group or environment value here (the run host's pattern).

## Network (protection: privilege escalation)
The start script runs as root with NET_ADMIN, SETUID, SETGID and SETPCAP only, installs the egress rules, then drops to 1003:1001 with an empty capability set. Any failure exits; the host never serves unguarded.

| Destination | Rule |
| --- | --- |
| Docker DNS 127.0.0.11, original port 53 | accept |
| other loopback | refused by the address list |
| private, link-local, CGNAT, multicast, reserved ranges (the browser sidecar's list) | reject |
| public address, TCP 443 and UDP/TCP 53 | accept |
| anything else | reject |

IPv6 is off in the service (`sysctls`).

## States
```mermaid
stateDiagram-v2
  [*] --> Preparing: compose up
  Preparing --> Guarding: folder made
  Preparing --> [*]: prepare failed (host not started)
  Guarding --> Exited: a rule failed
  Guarding --> Serving: rules verified, privileges dropped, socket bound (stale one removed)
  Serving --> Exited: crash or stop
  Exited --> Guarding: restart unless-stopped
```
| Fault | Effect | Self-exit |
| --- | --- | --- |
| vendor host absent or down | op `vendor` answers `unavailable` / `not_sent`; nothing else changes | compose restarts it |
| Body swapped | the host keeps running and keeps its socket | next call connects |
| protocol major differs | `unavailable`, logged | release swaps the vendor host first, then the Body |

## Production
The updater replaces only `bellteam` and module-installer. Trony adds the two services to a model of their own (as for the run host), with the state bind `./runtime/server-only/state-data/state/auth-mediation/vendor-socket`. Public installs: `COMPOSE_FILE=compose.yaml:compose.vendor-host.yaml`.
