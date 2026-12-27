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

## Data flow
App Store (StoreKit 2) -> MonthlyOffer -> first-screen price line, purchase button title, Settings subscription card. No price or currency is written into the app; the free-month wording shows only when `isEligibleForIntroOffer` is true, otherwise price and period only. If the product cannot be loaded the lines are hidden (nothing is guessed).

## Gate state transitions
1. Store check pending: `account.checked == false` -> app content (unchanged).
2. Paid -> app content.
3. Unpaid, a server is configured (expired subscriber), not removed by a parent -> app content: read and JSON export work; AI use is refused by requirePaidAccess with the Settings pointer.
3a. Unpaid and removedByParent -> first screen, even with a server configured (same landing as Android, Linux, Windows). Exits: "Start without subscribing" clears the flag -> app content (rule 3); a new purchase or parent approval makes it paid -> app content. Survives restart.
4. Unpaid, no server, not continued -> first screen (Layer 1). "Start without subscribing" sets continuesWithoutSubscription for this launch -> server setup and the free guide-Bot onboarding; AI use after onboarding still needs a subscription.
5. First screen after a Layer 2 sign-in (hasSignIn) shows Sign Out / Delete Account below the gate buttons; Delete Account follows account-deletion.md. Leaves the state: signOut/removeLocal clear signInKey.
The gate has its own exit in every state: Layer 1 buttons, the free start link, Layer 2 "戻る", the waiting screen "やめる".

## LAN keyholes (F8, not changed here)
Device roles over http://<LAN-IP>:18891 fail on the server side (src/usage/device-roles.mjs requestOrigin accepts http only for loopback) and answer key_invalid; Apple shows it as the red status line. Fix owner: Mint (login-billing 0.31.4 pin, task t1b) and Tronie (server). The Apple pin moves only after 0.31.4 is published.
