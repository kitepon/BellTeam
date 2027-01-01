# Apple first screen gate, free start, price and sign-out escape

Owner: Rapi. Scope: `ReadyGate`, `FirstApprovalView`, `MonthlyOffer`, `AccountExitButtons` in ios/BellBot. Contract: login-billing 1.75 section 11.12 (Layer 1/2); free tier: initial guide Bot, reading and JSON export need no subscription (BillingStore.requirePaidAccess, AppAccess.permitsAI).

## Functions and ports
| Function | Input -> output | State owner |
| --- | --- | --- |
| ReadyGate (Views/FirstApprovalView.swift) | BillingStore.requiresPurchase, AppStore.serverURL, AppStore.continuesWithoutSubscription, LocalAccount.removedByParent -> first screen or the app | none (reads) |
| LocalAccount.removedByParent | set: `currentRole` gets 401 not_signed_in for a device that had a parent reply or an enrollment and pays nothing itself (checked on body entry, foreground return, AI use, the role card). cleared: `start()` finds a paid state, the "free start" link, account deletion. Persisted in UserDefaults | LocalAccount |
| PendingEntrySync (on ReadyGate's app content) | server, session ready, purchase, pendingAdd, entryPending -> LocalAccount.resumePendingEntry ([login-billing.md](login-billing.md)) | LocalAccount |
| FirstApprovalView.start | Layer 1: Button 1 (start here), one price line, Button 2 (join), footnote + status, then (separated, secondary) the bordered "free start" button with its one-line free-scope caption above the legal links; Sign Out / Delete Account when LocalAccount.hasSignIn | LocalAccount (request, busy), AppStore.continuesWithoutSubscription |
| MonthlyOffer (Core/MonthlyOffer.swift) | StoreKit Product(monthly product id) -> displayPrice, intro-offer eligibility, period unit | MonthlyOffer.shared (price, trialEligible); nil price hides every price line |
| AccountExitButtons | Sign Out / Delete Account with the existing confirmations | LocalAccount (signOut, removeLocal), AppStore.deleteAccount |
| LocalAccount.signInKey | UserDefaults flag: a Layer 2 request was made on this device; cleared by signOut and removeLocal | LocalAccount |

## Price wording
The first-screen price line, the purchase button title and the Settings subscription card take price and period from MonthlyOffer, which reads them from StoreKit 2. No price or currency is written into the app; the free-month wording shows only when `isEligibleForIntroOffer` is true, otherwise price and period only. If the product cannot be loaded the lines are hidden (nothing is guessed).

## What the gate shows
The gate keeps no state of its own; ReadyGate reads the values each time. It shows the first screen (Layer 1) only when the store check has finished with nothing paid (`requiresPurchase`) and either this device is `removedByParent`, or no server is configured and the person has not chosen to continue without subscribing. In every other case, including while the store check is still pending, it shows the app content.

- An unpaid device with a server configured that no parent removed (expired subscriber) keeps read and JSON export; AI use is refused by requirePaidAccess with the Settings pointer.
- A device removed by a parent gets the first screen even with a server configured (same landing as Android, Linux, Windows), also after a restart. A new purchase or a parent approval lets it through.
- "Start without subscribing" clears `removedByParent` and sets `continuesWithoutSubscription` for this launch; without a server that leads to server setup and the free guide-Bot onboarding, and AI use after onboarding still needs a subscription.
- After a Layer 2 sign-in (hasSignIn) the first screen shows Sign Out / Delete Account below the gate buttons; Delete Account follows account-deletion.md. signOut and removeLocal clear signInKey.
- The first screen always has a way out: the Layer 1 buttons, the free start link, Layer 2 "戻る", the waiting screen "やめる".

## LAN keyholes (F8, not changed here)
Device roles over http://<LAN-IP>:18891 fail on the server side (src/usage/device-roles.mjs requestOrigin accepts http only for loopback) and answer key_invalid; Apple shows it as the red status line. Fix owner: Mint (login-billing 0.31.4 pin, task t1b) and Tronie (server). The Apple pin moves only after 0.31.4 is published.
