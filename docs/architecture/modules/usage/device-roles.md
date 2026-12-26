# BellTeam device roles

BellTeam's public body serves login-billing 0.31.13 (`00dcc79adf39d3c8a0e960742d6bec59fcd8d3c0`), wire 1.66 §11 (contract 1.76 §11.8), at `/api/device-roles` on the selected body's origin. The native client uses this as the `KeyholeClient` base with app ID `dev.kitepon.bellbot`. Supported routes are `POST /api/device-roles/keys/{me,start,accept,recovery,recover,leave,others}`. The library verifies `Login-Billing-Key` over the original method, path, body and origin.

```mermaid
flowchart LR
  Device[Device key and local account] --> Client[Released KeyholeClient]
  Client -->|Signed request| Gateway[Existing public body gateway]
  Gateway -->|Original path and gateway peer| Edge[Usage device-role HTTP handler]
  Edge -->|Bytes and selected body origin| SDK[Released createKeyholes handle]
  SDK -->|Atomic changes and replay records| DB[(state/device-roles/registry.sqlite)]
  SDK -->|Current entry and role| Client
```

The shared public HTTP server calls Usage's handler before body Owner checks for those exact routes. The seat listener and adjacent public routes retain their existing authentication. The handler accepts direct LAN HTTP from a local peer with a local Host (private-LAN origins: `localhost`, `127.0.0.1`, `::1`, `10/8`, `172.16/12`, `192.168/16`, `169.254/16`, `fc00::/7`, `fe80::/10`, `*.local`; a dual-stack listener's IPv4-mapped peer such as `::ffff:192.168.1.5` counts as its IPv4 address, so a home-LAN `http://<LAN-IP>:18891` client is no longer answered `401 key_invalid`; a public peer still is), or the matching configured Cloudflare public HTTPS origin. The gateway supplies the peer, preserves the client's Host, path and signed header, and retains its usual external Access policy. The product limits requests to 4 KiB and 120 requests per gateway peer per minute to protect the registry and the shared body from unbounded input. The peer budget is spent only by a request whose signature the library accepted (a bad signature answers `401 key_invalid` and spends nothing, so it cannot starve other devices behind the same proxy); an over-budget answer rolls the request's writes back. New keyhole rows are capped at 1,000 per rolling day (`growth` table; a refused request answers `429 keyholes_full` and stores nothing), so the cap leaves by time and existing devices keep verifying. shortcut: a well-formed but badly signed request still costs one signature check inside the serialized queue; add a gateway-side limit if that cost matters.

The parent process owns this handler and its database across Usage module exchanges. It serializes complete library calls within the body. A SQLite immediate transaction holds the decision and writes together and serializes any overlapping body process sharing the file. Only the public key, entry ID, role and expiring protocol replay records are stored. Library errors preserve the protocol's status and JSON. Existing provider verification, local store entitlement, body credentials and stored conversations use their own paths.

- A user explicitly starts a new entry with `keys/start`. A second device submits a parent-signed add using `keys/accept`.
- A registered child reads `keys/recovery`, verifies a fresh same-account provider sign-in on the device and calls `keys/recover` with the original key. Success keeps the entry and other children and returns role `parent`. Existing parent keys are removed.
- `keys/others` is the §11 "sign out my other devices" action (contract 1.75, client `signOutOthers()`): a parent's signed request makes the library remove every other keyhole of its entry and keep its own; a child is refused with `not_parent`. It is mounted with the same origin check, 4 KiB body limit, per-peer budget and serialized transaction as the other routes, and needs no operator setting.
- The recovered parent can approve another child using a keyed bound code and sealed return link, followed by the child's `keys/accept`. The library accepts this role-only response independently of payment.
- Older keyless installations have no registered child key. Library 0.31.13 cannot promote or migrate that installation. The body retains their existing application data and connection.

[Published library and wire](https://github.com/kitepon/login-billing/blob/v0.31.13/docs/keyholes.md)

The body image includes the unchanged JS server export and its runtime imports from the released `kitepon-login-billing-0.31.13.tgz`, SHA-256 `1e7523d86fdfc512b87f81474853fb77b0cfe8500cec8ae2b4d98cc3ef66cc28`. The Usage hot-swap artifact does not supply this parent-resident handler.
