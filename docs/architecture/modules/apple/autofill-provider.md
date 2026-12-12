# F26 Apple AutoFill provider

Target design for [Apple](README.md). No provider, grant or sign-in is enabled by this document. [Rai's F26 contract](../auth-mediation/README.md#direct-entry-f26-target-contract) owns the decision and result. [Molly's ingress](../runtime/auth-mediation-child.md#private-provider-ingress-f26-target) carries the private session. Rapi owns the containing apps, embedded extensions, device enrollment and distribution.

## Which OS answers?

| OS that owns the password field | B5 Device Hub Safari | Join OAuth |
| --- | --- | --- |
| macOS | Native Safari uses the Mac extension. | A native Mac authentication sheet must offer the Mac extension independently. |
| iOS Simulator | Safari inside each simulator uses that simulator's iOS extension. | The system sheet opened by the simulated app must offer the same installation through a fresh invocation. |

Evaluate each cell separately. The Mac hosting a simulator cannot fill on its behalf. A signed-in tab says nothing about the sheet. For [Join](login-billing.md), FirstApprovalView → LocalAccount.showRequest → LocalForm.makeRequest opens sign-in. The initiating app owns the return and displays a request only after makeRequest succeeds. Parent approval and enrollment remain separate. The extension receives no OAuth callback, QR or session data.

## Functions and data flow

| Boundary | Input → output and owner |
| --- | --- |
| Operator → [seat transport](../runtime/auth-mediation-child.md#f26-seat-transport-design-for-review) → F26 | The authenticated non-fork seat sends only `auth_direct_entry({device, account, field})` with three opaque registered IDs and receives only `{status}`. The session supplies identity. Sakura owns registration and one-use approval. F26 holds one expiring reservation. |
| OS → [Credential Provider Extension](https://developer.apple.com/documentation/authenticationservices/ascredentialproviderviewcontroller) | Rapi may focus the password field, invoke AutoFill and select the registered account with ordinary nonsecret UI actions. No person is required for these actions. The OS owns focus, field choice and insertion. The registered field describes the password role. |
| Extension ↔ F26 | One invocation uses the current `prepareCredentialList(for:)` service identifiers and one private WSS connection to `/api/auth-mediation/provider` without query, cookies or seat credentials. Pin F26 and prove the enrolled device key against a fresh session challenge. The parent relays opaque binary records. Only the endpoints hold channel keys. |
| Extension → selection UI → F26 | Show one nonsecret label only after a unique pending match. Explicit selection answers the single-use challenge bound to request, origin, account, session and invocation on that connection. F26 rechecks registration and decision, then atomically spends approval before custody lookup. |
| F26 → extension → OS | One credential may return inside the encrypted session. While still valid, pass one `ASPasswordCredential` to `completeRequest(withSelectedCredential:completionHandler:)` once. Cancel on refusal and discard invalidated material before calling Apple. |

The OS service identifier cannot attest the calling app, a DOM node, an empty field or insertion. A same-origin field change can be invisible. Stronger registration requirements yield `unavailable`. Never use a caller URL, redirect, suffix match, synthetic secret input, accessibility value write, clipboard or automatic submission. Keep credentials out of the containing app, seat, parent, storage, process arguments, environment, captures, logs, errors and audit. No identity cache, standing grant or new daemon.

## State and failure transitions

| State | Event → next state or result |
| --- | --- |
| Idle → pending | Invalid principal or tuple, changed, expired, revoked, stopped or spent approval → `denied`. Missing or disabled provider, unsupported surface or absent AutoFill → `unavailable`. |
| Listing → selected | Require one unambiguous HTTPS origin from an Apple URL identifier, comparing canonical scheme, host and effective port. Empty, domain-only or ambiguous evidence → `unavailable`. Wrong device, service, account or changed invocation → `target_mismatch`. Refusal here leaves approval unspent and custody unread. |
| Selected → claimed | One claimant wins. Replay or competing claim → `denied`. Cancellation, expiry, disconnect or teardown invalidates the pending request and challenge. Never bind a replacement invocation. |
| Consumed → releasing | Known custody or channel failure before transfer → `unavailable`. Once transfer may have begun, cancellation, loss, changed context or uncertain delivery → `indeterminate`. A spent decision stays spent. |
| OS completion → released | Completion alone → `indeterminate`. Independent evidence of full entry permits `entered`. Only trusted evidence of authentication for this account and origin within this request permits `verified`. Masking and callbacks alone prove neither. |
| Any active state → released | Challenge, consent, MFA or recovery → `human_required`. Preserve `indeterminate` if delivery is uncertain. In both cases stop automation and return the original surface to Rapi for authorized human control. |

On every exit discard transient state, close the stream, release the F26 reservation and audit status only. No reconnect, retry or replay. A new request needs fresh approval.

## Distribution and acceptance

Verify signing support, distinct bundle IDs, matching profiles and the [AutoFill Credential Provider entitlement](https://developer.apple.com/documentation/bundleresources/entitlements/com.apple.developer.authentication-services.autofill-credential-provider) on each distributed app and extension. Confirm extension network access. Install the containing app in each target OS, enroll its device key and enable the provider in that OS with user consent.

Use synthetic credentials on signed builds for each surface above. Check provider availability, exact origin evidence, unattended nonsecret selection, wrong targets and ports, stale or concurrent claims, cancellation, restart, transfer loss, human handoff and independent verification. Require zero custody reads on preflight refusal, at most one release and no exposed secret. Observe focus and same-origin field swaps separately. A wrong destination fails acceptance. Keep unsupported surfaces unavailable and report gaps to Tronie. Record only status in the authorized live handoff.
