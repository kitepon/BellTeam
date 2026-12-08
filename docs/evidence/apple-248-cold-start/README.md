# Build 248 cold-start evidence, Contract v1.74 (iOS Simulator, iPhone 17e, iOS 27)

Made by `BellBotUITests/FirstScreenEvidenceUITests` on an unregistered, unsubscribed device (real gate, no preview seam except where noted).

| File | Shows |
|---|---|
| 1-layer1-cold-start | Layer 1: only "この端末で始める・再開" and "他の端末から参加する"; free-period line, two-line self-hosted/App Store footnote, terms/privacy/support links; no sign-in, no warning wall |
| 2-one-tap-store-sheet | One tap on the start button: no intermediate sheet; the store's own Apple Account sign-in (Simulator has no Apple ID or StoreKit contract) |
| 3-after-store-sheet | After cancelling the store sheet: back on Layer 1 |
| 4-layer2-join | Layer 2: Apple / Google only, back, and the device-replacement hand-over as a quiet footer (no top toggle) |
| 5a / 5b | Waiting QR (`-bellbot-preview-first-screen-qr` seam): a wrong pasted link shows its error right under the button and keeps the text |

Not provable in the Simulator: the purchase succeeding and the gate opening (needs a StoreKit contract / Apple ID), the post-gate auto `openEntry` once a server is entered, and the Settings first sign-in binding the unbound key (needs an Apple ID sheet). The bind is covered by `testTheFirstSignInBindsTheUnboundKeyInPlace`.
