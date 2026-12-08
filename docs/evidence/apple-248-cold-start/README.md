# Build 249 cold-start evidence, Contract v1.75 (iOS Simulator, iPhone 17e, iOS 27)

Made by `BellBotUITests/FirstScreenEvidenceUITests` on an unregistered, unsubscribed device (real gate, no preview seam except where noted).

| File | Shows |
|---|---|
| 1-layer1-cold-start | Layer 1 (1.75): the start button, its free-period line and "他の端末から参加する" stand together as a two-choice pair; the two-line footnote, status and terms/privacy/support links are below both |
| 2-one-tap-store-sheet | One tap on the start button: no intermediate sheet; the store's own Apple Account sign-in (Simulator has no Apple ID or StoreKit contract) |
| 3-after-store-sheet | After cancelling the store sheet: back on Layer 1 |
| 4-layer2-join | Layer 2 (1.75): Apple / Google / Back only; no hand-over toggle or link |
| 5a / 5b | Waiting QR (`-bellbot-preview-first-screen-qr` seam): a wrong pasted link shows its error right under the button and keeps the text |
| 6 / 7 | Settings 利用と課金・機種変更 of a paid device (the header and the card both say 購読中です; `-bellbot-preview-paid` now sets the card too): the quiet "機種変更で親を引き継ぐ" link and its Apple / Google choice |
| 8a / 8b | After the choice (preview seam `-bellbot-preview-handover-qr`: the Simulator has no Apple ID, so the QR and code are placeholders): BOTH the QR and the copyable join code, and the parent-handover button "親の引き継ぎを完了する" (no child wording) |
| 9 | The old parent's confirmation of a parent-role QR (preview seam `-bellbot-preview-approval-parent`; the real prompt is the same sheet): "親の引き継ぎを承認しますか … この端末は親ではなくなります" |

Not proven here: the LAN auto-completion and the role refresh after a real hand-over (they need two devices with an Apple/Google sign-in and a keyhole server; the Simulator's requests to a local keyhole server never reached it in this session, cause not found). They are covered by code: one waiter finishes the enrollment from the LAN answer or a pasted link; `readRole()` runs after the old parent answers a code and when it approves by QR.

Not provable in the Simulator: the purchase succeeding and the gate opening (needs a StoreKit contract / Apple ID), the post-gate auto `openEntry` once a server is entered, and the Settings first sign-in binding the unbound key (needs an Apple ID sheet). The bind is covered by `testTheFirstSignInBindsTheUnboundKeyInPlace`.
