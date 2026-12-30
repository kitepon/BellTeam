# browser-cookie-export

Owner: Ink (`bot-16925e6c`), module `browser`. Code: `src/browser/cookie-export.mjs`; tests: `test/browser-cookie-export.test.mjs` (`ce-*`); state table: README `CookieExport.*` rows. Tasks: `bellteam/notebooklm-mcp-20261220/t2b` (design), `t3a` (this implementation, Eternity `t2c` CONDITIONAL_PASS items NLM-R1, R3, R4 folded). Consumer: a shared tool's `sync-auth.sh` (Soldier F.A., `bot-8e3cbaec`).

Owner decision: a consumer tool takes its Google login automatically from the signed-in built-in browser, no manual cookie copy. Developer builds only (`developerAccessAllowed === true`); commercial containers have no path to it. The module names no consumer: the inbox directory is generic.

## 1. Public contract (in-process port `browser-cookie-export`)

| Item | Contract |
|---|---|
| Kind | Same-process facade. **No HTTP route, no MCP tool, no seat-mcp entry, no WS message, no `/api/events` event.** Nothing a seat, the panel or an Owner session can call |
| Factory | `createCookieExport({ geminiTab, sourceBotId, developerAccessAllowed, seatRun, inboxDir, pollMs = 30_000, now, log })`. `geminiTab` is the one `browser-gemini-tab` facade (`acquireFork`); `sourceBotId` is the reserved Gemini profile id the parent passes (`MODELS_TAB`); `seatRun` is the user-place runner (`createUserPlaceRunner()`, uid 1000), injectable in tests with `localRunFor()`; `inboxDir` has no default: the parent passes `BELLTEAM_COOKIE_EXPORT_INBOX`, else `cookieInboxDir(root)` of its own install root (`<root>/shared/tools/internal-extras/cookie-inbox`), so a test or scratch Body never takes another install's marker |
| Calls | `start()` (poll timer, unref), `stop()` (timer cleared, flight finished first), `exportGoogleSession({requestId}) -> {ok:true,count,expiresAt} \| {ok:false,reason}`, `poll()`, `status()` (no values). Held by the parent wiring and tests only |
| Trigger | Only the marker: `poll()` (every `pollMs`) consumes `export-request` in `inboxDir` and exports. **No autonomous or boot export.** A second trigger during a flight joins it (one fork) |
| Source | `acquireFork({ botId: sourceBotId, forkId: 'cookie-export' })` (disposable page; main tab entry untouched; wedge isolation and last-window rules of `browser-gemini-tab` apply); the fork is closed in `finally` on every path |
| Read | One call: `Network.getCookies { urls: [https://www.google.com/, https://accounts.google.com/] }`. No navigation, no page script |
| Allowlist | Keep a cookie only if its `domain` is `.google.com` or `google.com`: the five required cookies are domain cookies there and reach every google.com subdomain; host-only cookies of other hosts (including `accounts.google.com`) are dropped. No consumer hostname appears in the code (NLM-R3) |
| Signed-in test | `SID`, `HSID`, `SSID`, `APISID`, `SAPISID` each present with a non-empty value and unexpired: `cookie.session === true`, or `expires <= 0`, or `expires * 1000 > now()`. Else `login_required` |
| `expiresAt` | Smallest `expires` (epoch seconds) among the five that are not session cookies; `null` if none |
| Failures (reasons) | `disabled`, `login_required`, `slot_unavailable` (`acquireFork` rejects), `cdp_failed`, `write_failed`. Never thrown, no retry inside a call. A rejected `acquireFork` writes one Body log line with its code and message (URLs removed) |
| Never | A cookie value, or a URL path or query, in a result, `last-export.json`, log or `status()`. Cookie names and domains and the final hostname are allowed in `last-export.json` only. The cookie bytes travel only on the runner child's stdin, never argv or env |

## 2. Inbox files (fixed names in `inboxDir`)

| File | Writer → reader | Content |
|---|---|---|
| `export-request` | consumer → Body | marker; first line = requestId (revision t3c: optional second line `host=<name>`, §7) (characters `A-Za-z0-9._:-`, 128 max, others dropped). The Body deletes it when it starts the export |
| `google-session.json` | Body → consumer | JSON array of the allowlisted CDP cookie objects as `Network.getCookies` returned them. The consumer imports it and deletes it; this module never writes the consumer's own profile files |
| `last-export.json` | Body → consumer | `{ schema:1, requestId, at, ok, count, expiresAt }` or `{ schema:1, requestId, at, ok:false, reason }`. Written after the cookie file; a consumer correlates with its own requestId |

All reads, deletes and writes run as the user place (uid 1000) through `seatRun` as one `bash` script each: inbox or marker that is a symlink is refused; a write is `mktemp` (O_EXCL, 0600) in the inbox, then `mv -fT` over the name (a symlink at the name is replaced, never written through); the temp is removed on any failure. **No compose bind mount, group or mode change is needed** (resolves design item CE-1): the Body process never touches the directory.

## 3. Function diagram (caller → callee : port)

| From | To | Port / data |
|---|---|---|
| parent wiring (`application-services`, Molly) | `createCookieExport` | only when `developerAccessAllowed`; passes the shared `geminiTab`, `MODELS_TAB`, `createUserPlaceRunner()`, optional inbox env; `start()` after the browser service exists, `stop()` before `browser.close()` |
| poll timer | `poll` → `exportGoogleSession` | in-process |
| `poll`, `exportGoogleSession` | `seatRun('bash', …)` | user-place runner, stdin only |
| `exportGoogleSession` | `geminiTab.acquireFork` → fork `cdp.send('Network.getCookies')` | `browser-gemini-tab`, single-tab handle |
| consumer script | `export-request` (create), `last-export.json`, `google-session.json` (read, delete) | files in `inboxDir` |
| Owner (Quo) | Gemini login handoff of the reserved profile | existing `requestOwnerLogin` (gemini-web owns it); this module never raises a handoff |

## 4. Data-flow diagram

| Data | From | Path | Rests at | Visible to |
|---|---|---|---|---|
| Google session cookies | Chromium of the reserved Gemini slot | CDP `Network.getCookies` → allowlist in Node memory | Body memory for one export | Body process |
| Same cookies | Body memory | child stdin → `mktemp` file → rename (uid 1000) | `inboxDir/google-session.json` 0600 until the consumer deletes it | user-place uid |
| requestId, ok, reason, count, expiresAt, at | marker / export | stdin → temp → rename | `inboxDir/last-export.json` 0600 | user-place uid (no secret) |

## 5. State-transition diagram (state × event → next state)

States: `Disabled`, `Idle` (timer armed), `Exporting` (one flight), `Stopped`. Rows with Test IDs are in README (`CookieExport.*`).

| State | Event | Next state | Effect / exit |
|---|---|---|---|
| (factory) | not `developerAccessAllowed`, or no geminiTab / sourceBotId / seatRun / inboxDir | Disabled | no timer, no CDP, no runner call, no file |
| (factory) | enabled | Idle | `start()` arms the poll timer |
| Idle | tick, no marker (or inbox absent or symlinked) | Idle | nothing |
| Idle | tick, marker present | Exporting | marker deleted, requestId read, one fork |
| Exporting | tick or call during the flight | Exporting | joins |
| Exporting | `acquireFork` rejects | Idle | `slot_unavailable` in `last-export.json`; the consumer's wait times out and it writes a new marker |
| Exporting | `Network.getCookies` rejects | Idle | fork closed; `cdp_failed` |
| Exporting | a required cookie missing, empty or expired | Idle | fork closed; `login_required`; no cookie file; the Owner signs in through gemini-web's handoff, then the consumer asks again |
| Exporting | cookies complete | Idle | cookie file, then result file; fork closed |
| Exporting | cookie write fails | Idle | fork closed; `write_failed`; temps removed |
| Idle / Exporting | `stop()` | Stopped | timer cleared; a flight finishes and closes its fork |
| Disabled / Stopped | any call | same | `{ ok:false, reason:'disabled' }` |
| any | Body restart | factory | a marker left meanwhile is served on the first tick; nothing else persists |

Self-exit: every failure returns to `Idle`; recovery is a new marker. Named protections only: secret exposure (no public surface, allowlist, no value in logs or results, stdin only, symlink refusal), wrong target (reserved profile, generic fixed inbox, never the consumer's profile), overwriting state (temp + rename).

## 6. Open items

| ID | Item | Owner |
|---|---|---|
| CE-2 | Browser and the consumer's HTTP rotation both rotate one Google session; whether one invalidates the other is **not verified**. The consumer's t3 runs two import/rotate cycles with a check each | F.A. |
| CE-3 | The reserved profile is signed in only after gemini-web's own autoLogin/handoff ran; this module reports `login_required` and never logs in | gemini-web owner |
| CE-5 | The parent wiring in `application-services` (hoist one `createGeminiTab` shared with the Gemini seat; start/stop the export) belongs to the integration module and is handed to Molly with the branch; the inbox directory must exist and be writable by uid 1000 (the consumer's `setup.sh`) | Molly, F.A. |
| not verified | Real Chromium, real `createUserPlaceRunner` as uid 1000 and the sidecar; tests use a fake fork and `localRunFor()` | Molly/Centi live run |

## 7. Revision t3c: exported session rejected on replay (implemented in t3c3; audit `t3c2` CONDITIONAL_PASS folded)

Evidence (F.A., live 2026-12-21 00:07-00:09 JST): export ok, 15 cookies, the five required names present, all on `.google.com`, none expired; replayed over HTTP from the main-server container, Google answers 302 to ServiceLogin on the consumer host and `myaccount.google.com`; `nlm login --manual` says rejected.

| Cause candidate | Status | Basis |
|---|---|---|
| C1 The export drops the `accounts.google.com` host cookies (names such as `LSID`, `__Host-1PLSID`, `__Host-GAPS`) | **Code fact**: the allowlist keeps only `.google.com` / `google.com`. Whether Google needs them for the silent sign-in leg is **not proven** | F.A. observed none on that domain |
| C2 The fork tab only opens the Gemini page, so no cookie exists that Google sets while visiting the consumer's host (service cookies such as `OSID`) | **Code fact**: `acquireFork` opens `gemini.google.com/app` and nothing navigates further. Need is **not proven** | F.A. observed none on that host |
| C3 Session bound to egress IP / network | **Disproved for egress** by Emma's replay from inside the browser sidecar's network namespace (Body export of the then-current 15 cookies, `redirect: manual`, no values printed): the consumer's two hosts both answered 302 to `accounts.google.com/ServiceLogin`, same as from main-server. A device-bound session (cookies tied to the browser itself) is **not** excluded | Emma, 2026-12-20 |

That replay used the pre-t3c3 export (the `host=` line was not yet read, so the 15 cookies are the same set): it shows the current set is rejected from the browser's own network, so C1 and C2 (missing cookies) or device binding remain; t3c3 tests C1/C2, and if both fail the answer is device binding and no export can work.

Delta (all optional-by-input, so the file name, format and requestId handshake of §2 are unchanged):
1. **Allowlist**: also keep cookies whose `domain` is exactly `accounts.google.com` (host cookies incl. `__Host-`). `urls` already lists that host.
2. **Warm-up host (consumer-named)**: `export-request` may carry a second line `host=<name>`. The Body accepts it only if it matches `^[a-z0-9-]+(\.[a-z0-9-]+)*\.google\.com$` (lower case, no port, no path), then in the fork: `Page.navigate https://<host>/`, wait until `document.readyState === 'complete'` (poll, 15 s limit), read `location.hostname`, add `https://<host>/` to the `urls`, and also keep cookies whose domain is exactly `<host>` or `.<host>`. The consumer chooses the host, so no consumer name is in the code. Invalid line → ignored (plain export as before). Final hostname `accounts.google.com` means Google sent the profile to sign-in: `login_required` (no cookie file). No other navigation, no page script beyond the hostname read.
3. **Names-only diagnostics** in `last-export.json`: `cookies: [{ name, domain }]` (never values, sorted) and, when a host was named, `finalHost`. Lets the consumer and Owner see which cookies exist without reading the cookie file.
4. State table: `Exporting` gains one transient step `Warming` (navigate, wait); every failure there returns to `Idle` as `slot_unavailable` / `cdp_failed` / `login_required`, fork closed (same exits as today). No new guard: navigation limit 15 s is the existing time-out class, not a protection.
5. Not changed: file names, requestId, uid-1000 writes, marker-only trigger, no route.

Protection check: secret exposure (diagnostics carry names only; accounts host cookies go only into the same 0600 file), wrong target (host regex confines navigation to Google-owned names, in the reserved profile's fork tab, never the main tab). Risk to name: navigating the reserved profile to a Google service host adds a normal user-like visit to `quolu@kitepon.dev`'s session; the `gemini-web-models` tab already does that on Gemini.

Audit items folded (Eternity `t3c2`): CE-01 the warm-up waits for the document that is really the navigated one: it ignores `about:blank` and the Gemini page, treats `accounts.google.com` as a verdict only after the page is ready, not on `/CheckCookie`, `/SetSID`, `/RotateCookies`, and unchanged for 3 polls (250 ms each), reads the settled hostname as `finalHost` (the named host may redirect to another google.com host), keeps cookies of both hosts, and ends in `login_required` (sign-in host, or a sign-in link on the settled page) or `cdp_failed` (15 s, or `Page.navigate` error); `host=accounts.google.com` and anything off the regex is ignored (plain export). CE-02 cookies come from `Storage.getCookies` (all paths), falling back to `Network.getCookies` over the urls; expired cookies are dropped before writing. CE-03 diagnostics are projected as `{name, domain}` sorted and the settled hostname only. CE-04 warm-up is modelled inside `CookieExport.Exporting` (rows `ce-warm-login-required`, `ce-warm-timeout`; `ce-stop-inflight` already covers stop).
