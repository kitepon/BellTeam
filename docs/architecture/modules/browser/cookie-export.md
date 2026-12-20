# browser-cookie-export (design, not yet implemented)

Owner: Ink (`bot-16925e6c`), module `browser`. Task: `bellteam/notebooklm-mcp-20261220/t2b-ink-cookie-export-design`. Audit: `t2c-eternity-reaudit`. Code (later): `t3a-ink-cookie-export-impl` → `src/browser/cookie-export.mjs`. Consumer: Soldier F.A.'s shared tool `notebooklm-mcp` (`bot-8e3cbaec`; contract: `bots/bot-8e3cbaec/docs/notebooklm-mcp-design.md` §6, aligned 2026-12-20).

Owner decision: the Google login for NotebookLM is taken automatically from the signed-in built-in browser. No manual cookie copy. Developer builds only (`developerAccessAllowed === true`); commercial containers carry no path to it.

## 1. Public contract (in-process port `browser-cookie-export`)

| Item | Contract |
|---|---|
| Kind | Same-process facade, like `browser-gemini-tab`. **No HTTP route, no MCP tool, no seat-mcp entry, no WS message, no `/api/events` event.** Nothing a seat, the panel or an Owner session can call |
| Factory | `createCookieExport({ geminiTab, developerAccessAllowed, inboxDir = '/srv/bellteam/shared/tools/notebooklm-mcp/state/inbox', pollMs = 30_000, refreshMs = 86_400_000, now, fs })`. `geminiTab` is the `browser-gemini-tab` facade (`acquireFork`) |
| Calls | `start()`, `stop()`, `exportGoogleSession() -> { ok:true, count, expiresAt } \| { ok:false, reason }`, `status()` (no values). `exportGoogleSession` is held by the wiring and tests only |
| Source | Reserved tab id `gemini-web-models` (`MODELS_TAB`, `quolu@kitepon.dev`), slot `gemini-gemini-web-models`. Read through `geminiTab.acquireFork({ botId: 'gemini-web-models', forkId: 'cookie-export' })` (disposable page, main tab entry untouched, GF-01 wedge isolation and last-window rules apply). The fork is closed in `finally` on every path |
| Read | One call on the fork handle: `Network.getCookies { urls: ['https://notebooklm.google.com/', 'https://notebook.google.com/', 'https://www.google.com/'] }` (allowed on the single-tab handle; only `Target.*` is refused). No navigation, no page script, no `Network.getAllCookies` |
| Allowlist (fixed in code) | Keep a cookie only if its `domain` is `.google.com`, `google.com`, `notebooklm.google.com`, `.notebooklm.google.com`, `notebook.google.com` or `.notebook.google.com`. All else is dropped before anything is written |
| Signed-in test | The kept set holds non-empty, unexpired `SID`, `HSID`, `SSID`, `APISID`, `SAPISID` (upstream `REQUIRED_COOKIES`, `notebooklm_tools/core/auth.py:438`). Else `{ ok:false, reason:'login_required' }` and no cookie file is written |
| `expiresAt` | Smallest `expires` (epoch seconds) among the five required cookies that are not session cookies; `null` if all are session cookies |
| Gate | `developerAccessAllowed !== true` or `inboxDir` absent on disk → disabled facade (`exportGoogleSession` → `{ ok:false, reason:'disabled' }`, `start` no-op, no timer). The code never creates `inboxDir` (F.A.'s `setup.sh` does) |
| Never | Print, log, return, notify or store a cookie name or value anywhere but the inbox file. Logs and `status()` carry only `reason`, `count`, `expiresAt` |
| Failures | `disabled`, `login_required`, `slot_unavailable` (`GEMINI_TAB_UNAVAILABLE`, `BROWSER_SIDECAR_*`, `BROWSER_CDP_TIMEOUT/CLOSED` from `acquireFork`), `cdp_failed`, `write_failed`. A call during a flight joins it (one fork). No retry inside a call |

## 2. Files in `inbox/` (fixed; matches F.A. §6)

| File | Writer → reader | Content | Secret |
|---|---|---|---|
| `google-session.json` | Body → `sync-auth.sh` | JSON array of the allowlisted CDP cookie objects exactly as `Network.getCookies` returned them (`name`, `value`, `domain`, `path`, `expires`, …). Accepted by upstream `parse_cookies_from_file` (JSON list; a name on several domains resolves to the `.google.com` value). The consumer imports it with `nlm login --manual --file` and **deletes it**; the Body never writes `state/nlm/profiles/default/cookies.json` | yes |
| `last-export.json` | Body → `sync-auth.sh` | `{ schema:1, at (ISO), ok, reason, count, expiresAt }` — the in-process result made readable by the other process. This is how the consumer learns `login_required` and raises the Approval Box card | no |
| `export-request` | `sync-auth.sh` → Body | empty marker. The Body removes it when it starts the export it asks for | no |

Write protocol: temp file in `inbox/` created `wx` mode 0600, `rename` over the target (same directory, atomic); on any failure the temp is removed. Order: `google-session.json` first, then `last-export.json` (the result is the commit marker: `ok:true` means the cookie file is complete). On `login_required` or any failure no cookie file is written or changed; `last-export.json` is still written.

Permissions: `inbox/` 0700 owned by the Body user (uid 1001), files 0600, as F.A. specified. **Open (CE-1):** F.A.'s consumer must read, delete and create `export-request` in a directory the Body's user owns at 0700. That only works if both run as one uid, which the Body (1001) and a seat/schedule user do not. Agree one group and mode (setgid dir 2770, files 0660, no other access) with Molly and F.A. at t3a rather than loosening files silently; the bind mount of `inbox/` alone into the Body is Molly's compose change.

## 3. Trigger boundary (host-internal)

Only two things start an export, both inside the Body process and neither reachable from a seat: (a) the Body's own poll timer (`pollMs`) sees `export-request` in `inboxDir`; (b) the same timer sees that `last-export.json` is missing or older than `refreshMs` (24 h; refresh before the 2–4 week cookie age) while `google-session.json` is absent. Access control is the directory permission of `inbox/` (CE-1), not a network port. Nothing is added to `browser-mcp`, `seat-mcp`, `http-api`, `/api/events` or the panel.

## 4. Function diagram (caller → callee : port)

| From | To | Port / data |
|---|---|---|
| `application-services` wiring | `createCookieExport` | factory args; `start()` only when `developerAccessAllowed`; sole holder of `exportGoogleSession` |
| poll timer | `exportGoogleSession` | in-process; reads `export-request`, `last-export.json` |
| `exportGoogleSession` | `geminiTab.acquireFork` | `browser-gemini-tab`; `{ tabId, cdp, close }` |
| `exportGoogleSession` | fork `cdp.send('Network.getCookies')` | single-tab CDP handle |
| `exportGoogleSession` | `inbox/` files | node fs, temp + rename |
| `sync-auth.sh` (F.A.) | `export-request` (create), `last-export.json` and `google-session.json` (read), `google-session.json` (delete) | files only |
| Owner (Quo) | Gemini login handoff of `gemini-web-models` | existing `requestOwnerLogin` (gemini-web owns it); the export never raises a handoff |

Boundaries: browser owns `cookie-export.mjs` and the three files' content; F.A. owns the consumer and `state/`; Molly owns the parent compose mount; gemini-web owns the login of `gemini-web-models`; auth-mediation is not on this path (the cookie never leaves the Body → tool-state zone).

## 5. Data-flow diagram

| Data | From | Path | Rests at | Visible to |
|---|---|---|---|---|
| Google session cookies | Chromium of slot `gemini-gemini-web-models` | CDP `Network.getCookies` → allowlist in Node memory | Body memory during one export | the Body process |
| Same cookies | Body memory | temp 0600 + rename | `inbox/google-session.json` until the consumer deletes it | Body user, tool user (CE-1) |
| `ok, reason, count, expiresAt, at` | Body | temp + rename, after the cookie file | `inbox/last-export.json` | same (not secret) |
| Request marker | consumer | create empty file | `inbox/export-request` until the Body starts the export | same |
| Imported credentials | consumer | `nlm login --manual --file` | consumer's own profile dir | tool user |

## 6. State-transition diagram (state × event → next state)

States: `Disabled` (terminal for this process), `Idle` (timer armed), `Exporting` (one flight), `Stopped` (terminal after `stop()`).

| State | Event | Next state | Effect / exit |
|---|---|---|---|
| (factory) | `developerAccessAllowed !== true` or `inboxDir` absent | Disabled | no timer, no CDP, no file |
| (factory) | enabled | Idle | `start()` arms the poll timer |
| Idle | tick: `export-request` present, or (`last-export.json` missing/older than `refreshMs` and no `google-session.json`) | Exporting | marker removed, one fork opened |
| Idle | tick: neither | Idle | nothing |
| Exporting | tick or call during the flight | Exporting | joins (one fork) |
| Exporting | `acquireFork` rejects | Idle | `slot_unavailable`; `last-export.json` written; no cookie file; the next tick retries only if the marker or the age rule still holds (marker already removed → age rule or a new request; self-exit: time) |
| Exporting | `Network.getCookies` rejects | Idle | fork closed; `cdp_failed`; result file written |
| Exporting | a required cookie missing or expired | Idle | fork closed; `login_required`; result file written; consumer raises the Owner card; the Owner signs in through the gemini handoff, then a new request exports again |
| Exporting | cookies complete | Idle | fork closed; cookie file then result file written; `ok`, `count`, `expiresAt` |
| Exporting | write or rename fails | Idle | fork closed; `write_failed`; temps removed; an earlier cookie file is untouched |
| Idle / Exporting | `stop()` | Stopped | timer cleared; a flight finishes and closes its fork first |
| Disabled / Stopped | any call | same | `{ ok:false, reason:'disabled' }` |
| any | Body restart | (factory) | persisted: only the inbox files; the age rule decides the first export |
| any | Chromium slot released or restarted | unchanged | the login lives in the profile dir; the next `acquireFork` starts the slot again |

Self-exit proof: every failure returns to `Idle`; recovery is time (age rule) or a new request. Named protections only: secret exposure (no public surface, allowlist, no value in logs or results), wrong target (fixed reserved slot, fixed directory, never the upstream profile file), overwriting state (atomic temp + rename, directory never created).

## 7. Stateful table rows (move into README at t3a with tests `ce-*` in `test/browser-cookie-export.test.mjs`)

| Row ID | State | Event | Next State | Exit/Abort | Test ID |
|---|---|---|---|---|---|
| ce-disabled | CookieExport.Disabled | factory in a commercial build or without `inboxDir` | Stopped | stop: no timer, no CDP, no file | ce-disabled |
| ce-request | CookieExport.Idle | export-request present or age rule | CookieExport.Exporting | none (marker removed, one fork) | ce-request |
| ce-ok | CookieExport.Exporting | the five required cookies present | CookieExport.Idle | none (cookie file, then result file) | ce-ok |
| ce-login-required | CookieExport.Exporting | a required cookie missing or expired | CookieExport.Idle | error: login_required, no cookie file | ce-login-required |
| ce-slot-unavailable | CookieExport.Exporting | acquireFork rejects | CookieExport.Idle | error: slot_unavailable | ce-slot-unavailable |
| ce-write-failed | CookieExport.Exporting | write or rename fails | CookieExport.Idle | error: write_failed, temps removed | ce-write-failed |
| ce-busy | CookieExport.Exporting | second trigger during a flight | CookieExport.Exporting | none (joins, one fork) | ce-busy |
| ce-stop | CookieExport.Idle | stop() | Stopped | stop: timer cleared, flight finished first | ce-stop |

Tests (t3a, fake `geminiTab`, temp dir): allowlist drops other domains; no value in any result, log or `status()`; fork `close` called once on every path; JSON equals the filtered `getCookies` output; mode 0600 and no leftover temp; facade absent from `http-api`, `mcp`, `ws`; commercial flag never touches `geminiTab` or fs.

## 8. Open items for the audit and later tasks

| ID | Item | Owner |
|---|---|---|
| CE-1 | uid/group of `inbox/` (see §2) and the single bind mount into the Body; commercial overlay has no mount | Molly, F.A. |
| CE-2 | Browser and consumer both rotate one Google session; whether one invalidates the other is **not verified**. t3 smoke reads `nlm login --check` after two cycles; if bad, the consumer keeps its own rotation off and re-imports | Ink, F.A. |
| CE-3 | `gemini-web-models` is signed in only after gemini-web's own autoLogin/handoff ran; the export reports `login_required` and never logs in | gemini-web owner |
| CE-4 | `acquireFork` lives on branch `ink/gemini-fork-tab` (commit `affa4a52b4fe6f83b9e0d37746d2eb45404d2c88`), integration by Kiro (`f3-kiro-execution-fork-integrate`); t3a starts after it is on `main` | Kiro, Ink |
