# BellTeam device roles

BellTeam's public body serves login-billing 0.29.3, wire 1.66 §11, at `/api/device-roles` on the selected body's origin. The native client uses this as the `KeyholeClient` base with app ID `dev.kitepon.bellbot`. Supported routes are `POST /api/device-roles/keys/{me,start,accept,recovery,recover,leave}`. The library verifies `Login-Billing-Key` over the original method, path, body and origin.

```mermaid
flowchart LR
  Device[Device key and local account] --> Client[Released KeyholeClient]
  Client -->|Signed request| Gateway[Existing public body gateway]
  Gateway -->|Original path and gateway peer| Edge[Usage device-role HTTP handler]
  Edge -->|Bytes and selected body origin| SDK[Released createKeyholes handle]
  SDK -->|Atomic changes and replay records| DB[(state/device-roles/registry.sqlite)]
  SDK -->|Current entry and role| Client
```

The shared public HTTP server calls Usage's handler before body Owner checks for those exact routes. The seat listener and adjacent public routes retain their existing authentication. The handler accepts direct LAN HTTP from a local peer with a local Host, or the matching configured Cloudflare public HTTPS origin. The gateway supplies the peer, preserves the client's Host, path and signed header, and retains its usual external Access policy. The product limits requests to 4 KiB and 120 requests per gateway peer per minute to protect the registry and the shared body from unbounded input.

The parent process owns this handler and its database across Usage module exchanges. It serializes complete library calls within the body. A SQLite immediate transaction holds the decision and writes together and serializes any overlapping body process sharing the file. Only the public key, entry ID, role and expiring protocol replay records are stored. Library errors preserve the protocol's status and JSON. Existing provider verification, local store entitlement, body credentials and stored conversations use their own paths.

- A user explicitly starts a new entry with `keys/start`. A second device submits a parent-signed add using `keys/accept`.
- A registered child reads `keys/recovery`, verifies a fresh same-account provider sign-in on the device and calls `keys/recover` with the original key. Success keeps the entry and other children and returns role `parent`. Existing parent keys are removed.
- The recovered parent can approve another child using a keyed bound code and sealed return link, followed by the child's `keys/accept`. The library accepts this role-only response independently of payment.
- Older keyless installations have no registered child key. Library 0.29.3 cannot promote or migrate that installation. The body retains their existing application data and connection.

[Published library and wire](https://github.com/kitepon/login-billing/blob/v0.29.3/docs/keyholes.md)

The body image includes the unchanged JS server export and its runtime imports from the released `kitepon-login-billing-0.29.3.tgz`, SHA-256 `3010af9f32e2035a8099dde257803fcca48aaa14c1051a8ac4f1ca1b3c5d5b91`. The Usage hot-swap artifact does not supply this parent-resident handler.
