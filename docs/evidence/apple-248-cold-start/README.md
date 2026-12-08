# Build 249 cold-start evidence, Contract v1.75 (iOS Simulator, iPhone 17e, iOS 27)

Made by `BellBotUITests/FirstScreenEvidenceUITests` on an unregistered, unsubscribed device (real gate, no preview seam except where noted).

| File | Shows |
|---|---|
| 1-layer1-cold-start | Layer 1 (1.75): the start button, its free-period line and "他の端末から参加する" stand together as a two-choice pair; the two-line footnote, status and terms/privacy/support links are below both |
| 2-one-tap-store-sheet | One tap on the start button: no intermediate sheet; the store's own Apple Account sign-in (Simulator has no Apple ID or StoreKit contract) |
| 3-after-store-sheet | After cancelling the store sheet: back on Layer 1 |
| 4-layer2-join | Layer 2 (1.75): Apple / Google / Back only; no hand-over toggle or link |
| 5a / 5b | Waiting QR (`-bellbot-preview-first-screen-qr` seam): a wrong pasted link shows its error right under the button and keeps the text |
| 6 / 7 | Settings 利用と課金・機種変更 on a device with a server and no role (`-bellbot-preview-paid`, preview server): the quiet "機種変更で親を引き継ぐ" link and its Apple / Google choice (`makeRequest(handOver: true)`) |

Not provable in the Simulator: the purchase succeeding and the gate opening (needs a StoreKit contract / Apple ID), the post-gate auto `openEntry` once a server is entered, and the Settings first sign-in binding the unbound key (needs an Apple ID sheet). The bind is covered by `testTheFirstSignInBindsTheUnboundKeyInPlace`.
