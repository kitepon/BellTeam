# Browser sign-in tool `browser_sign_in` (implemented)

A Bot signs in to an approved site without seeing the password (Owner order 2026-12-30). Part of the `browser-mcp` port, owner: Ink. The credential port is auth-mediation's "Seat browser login (F29)" ([auth-mediation README](../auth-mediation/README.md)); that module decides whether this Bot may use this login on this origin, this file decides what happens on the page. Google auto-relogin keeps its own path and behaviour ([README](README.md), "Google 自動再ログイン").

## Public contract

`browser_sign_in {sessionId, login}`

- `login`: the short name of the login, `[a-z0-9][a-z0-9._-]{0,63}`. The body asks for item `browser-login <login>`.
- Caller: the Bot the body authenticated, for its own session with `engine: builtin` and `profileMode: per_bot`. Fork seats are refused. No HTTP route, no live-ws message.
- Precondition: the session's active tab shows the site's `https:` sign-in page.
- Answer: `{sessionId, status, reason?}`. No URL, no page text, no value.

| `status` | Meaning | Owner handoff |
| --- | --- | --- |
| `form_passed` | The password was submitted and the sign-in form is gone. The session now shows the resulting page; the Bot reads it to confirm it is signed in. | no |
| `no_login_form` | The page shows no field this tool knows. Nothing was requested or typed. | no |
| `handoff` with `reason` `captcha_or_human_required`, `totp_required`, `rejected`, `unknown_page`, `timeout`, `failed` | One try ended. The session tab is as it was before the call. | yes (done by this call) |
| `unavailable` | No authentication module in this install, or it does not know the method. | yes (done by this call) |
| `denied`, `stopped`, `not_registered`, `origin_mismatch`, `credential_error` | The module's answer. Nothing more is typed. The Bot takes it to the credential owner. | no |
| `waiting_for_owner` | The session is already handed to the Owner (before the call, or during it). | already |
| `busy` | A sign-in is already running on this session. | no |

Refusals before anything happens are tool errors: `BROWSER_SESSION_NOT_FOUND`, `BROWSER_TAB_FORBIDDEN` (another Bot's session), `BROWSER_SIGN_IN_UNSUPPORTED` (external engine, `owner` or `shared` profile, page not `https:`), `BROWSER_SIGN_IN_INVALID` (`login` shape).

The handoff is the existing `browser_handoff_to_owner` path (same notification, same panel); the reason text names the login and the `reason`, never a value. While it is open, further sign-in calls on the session answer `waiting_for_owner`; it ends with handoff-complete or session close.

## How the values are kept from the seat

The values are typed in a **new tab that belongs to no session**. No seat tool can name it, the `browser-cdp` port shows a connection only the targets that connection created, and the live view, DOM mirror, screenshot and snapshot work on session tabs only. So there is no per-operation lock to take or release: the seat keeps using its old tab, and the new tab is handed to the session only after a success.

1. Read the URL of the session's active tab. Open a blank tab in the same profile slot, attach, turn service workers off for it (`Network.setBypassServiceWorker`) and the HTTP cache off (`Network.setCacheDisabled`), then navigate it to that URL. Nothing the seat installed in the old page or as a service worker runs in or around this page.
2. Before **each** value: call auth-mediation with `origin` = the origin read from the new tab's top document, then set the value with one `Runtime.callFunctionOn` bound to that field element. The function checks `window.top === window` and `location.origin === origin` and writes in the same execution, so a navigation between the check and the write cannot redirect it (the call fails with the old execution context). Values travel only as call arguments, never inside an expression string. Then `Enter`.
3. Only the top document is searched. A frame or a popup is never typed into and a popup is never followed.
4. Success: check that the URL holds neither the password nor the code, in the raw, percent-encoded and decoded forms (a form sent with GET). If the top document is still one that received a value (same `loaderId`: a single-page site hides the form instead of leaving it), load its URL again through `about:blank` and require that no login field comes back. Then `Page.resetNavigationHistory` and adopt the tab.
5. Every other end: close the new tab. Typed fields, the show-password state and history go with it. The old tab never received a value. A popup opened by the new tab belongs to no session; it is closed before adoption and on every other end.
6. A module answer that arrives after the 90 s limit, after the session closed or after a handoff was opened is dropped, never typed.
7. The 15 s and 1 s-per-read limits are on the clock (an evaluation hangs while a navigation waits for the server). A submit whose document, XHR or fetch request is still unanswered at the limit is `timeout`, not `rejected`.
8. `timeout` or `failed` after the password was submitted: the account may already be signed in. The old tab is reloaded before the handoff, and the answer and the handoff text say so (`mayBeSignedIn: true`).

Adoption order, so the session never falls back to another tab:

Restore the service worker and cache settings and close popups; add the new tab to the session's targets; make it active and move the stream; then remove the old tab from the targets and close it.

## Flow

The call answers `{status}` only. View: `browser_sign_in` in [module.c4](module.c4); the steps are in "How the values are kept from the seat".

## Pages and answers

Where a call is: [sign-in.machine.json](../../../../src/browser/sign-in.machine.json) (id `browser-sign-in`, one per call).

Fields are visible elements of the top document:

| Kind | Selector |
| --- | --- |
| password | `input[type=password]` |
| one-time code | `input[autocomplete=one-time-code]`, `input[name*=otp i]`, `input[name*=totp i]` |
| user name | `input[type=email]`, `input[autocomplete~=username]`, `input[name*=mail i]`, `input[name*=user i]` |
| CAPTCHA | visible reCAPTCHA / hCaptcha / Turnstile frame or captcha image |

A page with user name and password together must hold them in one form and gets both values, then one `Enter`. A visible `autocomplete=new-password` field or more than one visible password field is a sign-up or change-password form: `unknown_page`. Each field kind is typed at most once per call, at most 4 submits, 15 s to settle after each, 90 s for the whole call. A value is never typed again after the page asks for it a second time.

| Answer | When |
| --- | --- |
| tool error | session refused (not own, not builtin per_bot, not https) |
| `waiting_for_owner` | a handoff is open on the session, before the call or opened during it (the new tab is closed) |
| `busy` | a sign-in is already running |
| `no_login_form` | the first page settles with no field |
| `captcha_or_human_required` | a CAPTCHA, on the first page or after a submit |
| `unknown_page` | origin not `https:`; sign-up or change-password form; name and password in different forms; not the top document; 4 submits already made; origin or top check false, element or context gone while writing (nothing written); no known field before the password was submitted |
| `rejected` | the only fields left were already typed; the same field stays or comes back, or is marked invalid |
| `unavailable` | the authentication module is absent or rejects the method |
| `denied`, `stopped`, `not_registered`, `origin_mismatch`, `credential_error` | the module's answer |
| `totp_required` | a code field and `totpCode` is null |
| `failed` | tab or navigation error; user name or password empty; the URL holds a typed secret; any other exception (its text is dropped: it could echo a value) |
| `timeout` | the page does not settle in 15 s |
| `form_passed` | the password was submitted and no known field or CAPTCHA is left; the new tab is adopted |

If a document that received a value is still loaded when the form is gone, the page is loaded again first: a login field coming back, a CAPTCHA, a typed secret in the URL or no settle is `failed` / `timeout`, and the tab is not adopted.

A closed session (seat, Owner, capacity), a lost driver or sidecar, or 90 s passing ends the call with the tab closed: tool error `BROWSER_SESSION_NOT_FOUND`, or handoff `timeout`. A body restart persists nothing; the next driver connection's `sweepTabs` closes the tab.

A handoff closes the new tab, sets `handoffReason` on the session, notifies and answers `{status: 'handoff', reason}` (or `unavailable`). The Owner works in the session's old tab, which shows the sign-in page as the Bot left it.

## Data and logs

Values exist in the body's memory from the module's reply until the call returns, and in the new tab. They are not stored, not put in a result, an error, a URL the seat sees or a log. The body logs one line per failed call with fixed stage and reason names; the module writes the audit line naming the Bot.

## Implementation and wiring

| Part | Owner | Change |
| --- | --- | --- |
| `src/browser/site-login.mjs` | Ink | The pages and answers above |
| `src/browser/login-steps.mjs` | Ink | The read / settle loop taken out of `google-login.mjs`, used by both; the Google tests stay unchanged |
| `src/browser/engine.mjs`, `mcp.mjs` | Ink | `browser.signIn({botId, sessionId, login})`, tool definition, tab adoption |
| `createBrowserService({ seatLogin })` | Ink | `({botId, item, origin}) => Promise<answer>`; absent or rejecting means `unavailable` |
| `application-services.mjs` | Molly | Pass `createAuthMediationSeatBrowserLogin(...).seatBrowserLogin` as `seatLogin`, only to the browser service |
| auth-mediation facade and protocol | Molly / Rai | `browserLogin.acquireForBot` (F29) |
| `src/mcp-tools.mjs` `PROJECT_WRITERS` | Molly | Add `browser_sign_in` (fork seats refused, as `browser_download`) |

Tests (with real Chromium against a local fixture for the first three): a two-step and a one-page form pass; a redirect to another origin between read and write gets nothing; after `form_passed` a new tab on the same form shows empty fields (no password-manager autofill); wrong password, CAPTCHA, missing module and session close end as the answers above say, with no value in the result, the log or any session tab.

## Money Forward (first consumer), read 2026-12-30 without an account

`https://id.moneyforward.com/sign_in` (client-rendered) shows one Email field and "Sign in"; a password field is in the document but hidden. Submitting a made-up address leads to `/sign_in/password`: the address as text, a visible password field, a "Display password" checkbox, "Sign in". No CAPTCHA appeared on these two pages.

Not checked (needs the real account, the live acceptance by Sakura and Privaty): the input attributes the selectors rely on for the Email step, whether `Enter` submits, whether a value set this way is taken by the page's script, a CAPTCHA or a device confirmation by e-mail after the password, the one-time-code page, and where a successful sign-in lands. `allowed_origin` for the item is `https://id.moneyforward.com`.

## Limits

- The site's own scripts are trusted with the values on `allowed_origin`.
- The seat chooses the path and query of the sign-in page on `allowed_origin`.
- Cookies, `localStorage` and other stored data of the origin that the seat could write earlier are not cleared.
- After `form_passed` the session is signed in and the Bot can act as that account. That is what the grant gives.
