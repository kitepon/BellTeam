# Build 248 cold-start evidence (iOS Simulator, iPhone 17e, iOS 27)

Made by `BellBotUITests/FirstScreenEvidenceUITests` on an unregistered, unsubscribed device (real gate, no preview seam except where noted).

| File | Shows |
|---|---|
| 1-layer1-cold-start | Layer 1: only "この端末で始める・再開" and "他の端末から参加する"; one free-period line; no sign-in, no warning wall |
| 2-confirmation-sheet | Compact confirmation (warning, privacy reason, child advice, renewal) after the start button found no entitlement |
| 3a / 3b | Purchase pressed: the store's own Apple Account sign-in sheet (Simulator has no Apple ID or StoreKit contract) |
| 4-layer2-join | Layer 2: Apple / Google, hand-over toggle, back |
| 5a / 5b | Waiting QR (`-bellbot-preview-first-screen-qr` seam): a wrong pasted link shows its error right under the button and keeps the text |

Not provable in the Simulator: the purchase succeeding and the gate opening (needs a StoreKit contract / Apple ID), and the Settings first sign-in binding the unbound key (needs an Apple ID sheet). The bind is covered by `testTheFirstSignInBindsTheUnboundKeyInPlace`.
