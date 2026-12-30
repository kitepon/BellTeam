# workspace panel: state transitions

Canonical contract and ports: [docs/architecture/modules/workspace/README.md](../../docs/architecture/modules/workspace/README.md). This file owns the panel's client state machine.

State: `tabs[]` (files), `special[]` (`browser`, `diff`), `activeSpecial`, `activeTabPath`, `sidebar` (shown/hidden), `rail` (`''` = horizontal top bar, `right` = vertical rail; set once from `?rail=right`, also kept through the ticket exchange redirect).

```mermaid
stateDiagram-v2
  [*] --> Empty: panel opens, no tab
  Empty --> FileTab: pick a file in the tree
  Empty --> Browser: + / 内蔵ブラウザを開く
  Empty --> Diff: + / 変更差分を見る
  FileTab --> FileTab: pick/open another file, click a tab
  FileTab --> Browser: + / 内蔵ブラウザを開く
  FileTab --> Diff: + / 変更差分を見る
  Browser --> FileTab: click a file tab or pick a file
  Diff --> FileTab: click a file tab or pick a file
  FileTab --> Empty: x on the last tab
  Browser --> Empty: x on the last tab
  Diff --> Empty: x on the last tab
  FileTab --> FileTab: x on one of several tabs (activates the last remaining tab)
  Empty --> Empty: card ファイルを見る / + ファイルを選ぶ / ≡ (opens the tree)
  note right of Empty: Welcome screen with the tree CLOSED; an opened tree fills the width; in a room it starts at the member list
  Empty --> Browser: card 内蔵ブラウザ
  Empty --> Diff: card Diff
  FileTab --> Home: Home button (tabs stay open)
  Browser --> Home: Home button
  Diff --> Home: Home button
  Home --> FileTab: tap a file chip / open a file
  Home --> Browser: tap the browser chip / card / +
  Home --> Diff: tap the Diff chip / card / dock row
  note right of Home: Welcome + changed-files dock, no chip highlighted. The dock exists only on the Welcome (Home or no tab)
```

Invariants (checked by `test/workspace-files.test.mjs` and the jsdom smoke run in the PR):

| Invariant | How it holds |
| --- | --- |
| No dead screen | Every close goes through `showActive()`; with no tab it shows `pane-empty` and un-hides the tree. |
| `≡` and `+` always reachable | They are `flex-shrink: 0` siblings of the tab strip; only the strip scrolls (`overflow-x` on top, `overflow-y` in the right rail). |
| Narrow width / rail | Opening or activating ANY tab (file, Live Browser, Git Diff) hides the tree drawer in `showActive()` when width ≤ 820px or `rail=right`, so the tab gets the full width; `≡` reopens it. |
| Browser tab surfaces itself | `surfaceBrowserTab()` polls `GET /api/browser/sessions` on load and every 5 s (this Bot + owner sessions; room: members + owner). It adds the Browser tab whenever a non-dismissed session exists, but FOCUSES it only on a 0 -> 1 transition of non-dismissed sessions (at load, only if nothing else is open). `?tab=browser` (carried through `/panel/open` like `rail`) opens and focuses it at load. No focus change on 1 -> 2, navigation, or re-polls; closing the tab dismisses the sessions it showed. |
| Empty = Welcome, tree closed | With no tab (at open without `?path`/`?tab=browser`, and again after the last tab is closed) `showActive()` shows the Welcome screen (`pane-empty`: hero badge + 「ワークスペース」 only, then 3 one-line cards ファイルを見る「資料やコードを開いて編集」/ 内蔵ブラウザ「AIが操作できるよ」/ Diff「差分が見れるよ」; no subtitle and no footer hint, so nothing overflows vertically on an iPad. Narrow: stacked horizontal cards with the title and its line left-aligned beside the icon) and keeps the tree CLOSED on wide and narrow/rail alike. A card (files = open the tree, browser/diff = open and focus that tab), `+` or `≡` opens things; an opened tree in the empty state fills the width (`.app.is-empty`) and `≡` closes it back to the Welcome. `?path` / `?tab=browser` / a 0 -> 1 browser session skip the Welcome as before. |
| Room panel has no member bar | A room opens on a member list (`atMembers`): each member is a folder; entering one sets `botId`, `←` at that member's root returns to the list. Every file tab carries its own `botId`, so members' tabs share the one strip/rail. |
| Active tab visible | `renderTabs` calls `scrollIntoView({ block: 'nearest', inline: 'nearest' })` on the active chip (bar and rail). |
| One live browser socket | Unchanged: only the selected browser session holds the WebSocket (`connectBrowserSession`). |
| Session list stays current | While the Browser view is on screen every panel (not only rooms) re-reads `GET /api/browser/sessions` every 5 s (`refreshBrowserSessions`). A connected session that is still listed stays; otherwise the first listed (the server lists newest first) is connected, or nothing (empty hint, tab strip cleared). Focus is still only stolen on 0 -> 1. See "Live Browser: session list and closing". |
| Rail is presentation only | `rail=right` changes CSS layout (`.rail-right`), not state or API; the horizontal bar stays the default. |

## Opening a chat link

`POST /api/workspace/panel-ticket` takes `path` as written in chat: `file:///abs/x.md#L10-L20`, an absolute path, or a relative one (`docs/plan.md`). `src/workspace/path-input.mjs` strips the `#L10` / `#L10-L20` (also `C5`) fragment into `line`, decodes `file://` URLs, resolves a relative path against the Bot's project root and rejects anything that leaves it (`400 WORKSPACE_PATH_ESCAPES_ROOT`). Absolute paths keep today's behaviour (the Owner may open any absolute path the worker can read, e.g. `/home/bell/.gemini/...`). `GET /content` and `GET /tree` accept the same input. `path` and `line` ride the `/panel/open` redirect into the panel boot; at load the panel opens the file (code view, cursor on `line`; without a line, `.html`/`.htm`/`.md` open in the rendered preview) and shows its folder in the tree, or treats a folder path as the tree root.

```mermaid
flowchart LR
  chat["chat link"] --> ticket["panel-ticket {botId, path}"]
  ticket --> parse["path-input: file:// / #L / relative -> {path, line}"]
  parse -->|relative| root["Bot projectRoot (escape = 400)"]
  parse --> open["/panel/open?path&line"] --> panel["panel init: openFile(path, line) + tree of its folder"]
```

## Bot folders by name

`GET /api/workspace/tree` (`labelBotFolders` in `http-api.mjs`): when the listed folder is `.../bots`, each `bot-<id>` directory that is a registered Bot gets `label` = the Bot's name and the list is sorted by that name (directories first); the entry's `name` and `path` stay the real ones, so opening works as before. Inside `.../bots/bot-<id>` the response carries `label` for the header. Unregistered ids keep the raw name. The panel shows `label || name` (real name as tooltip). Display only: no other API takes the label.

## Explorer ceiling

The explorer stops at `/srv/bellteam/bots` (the Bot list). `GET /api/workspace/tree` answers `403 WORKSPACE_PATH_ABOVE_ROOT` for `/`, `/srv` and `/srv/bellteam` (`ABOVE_BOT_LIST`), the panel hides `←` when the parent would be one of them (so also at `/home`), and the quick roots are Bot Root / shared / home / Bots (no `/`). Opening a file by path (`?path=/home/bell/.gemini/...`, chat links) is not a listing and is unchanged; the tree then shows that file's folder.

## File-type previews

`isPreviewable(tab)` = `.html .htm .md .svg .csv .tsv` (text, not binary) or `.pdf`. A new tab opens in `preview`; `openFile(path, line)` with a line opens `code` at that line. The `プレビュー | コード` pill stays on every previewable text type and the choice sticks per tab; a PDF has no pill (no text to edit). `refreshPreview()` picks the viewer:

```mermaid
flowchart LR
  tab["file tab (view = preview)"] --> k{"extension"}
  k -->|html, htm| sb["sandboxed iframe via preview-token (unchanged)"]
  k -->|md| md["rendered markdown / mermaid cards"]
  k -->|svg| img["<img src=data:image/svg+xml;base64> in a checker backdrop (never inline DOM: scripts cannot run)"]
  k -->|csv, tsv| tbl["parseDelimited (RFC 4180) -> sticky-header table, escaped, max 2000 rows x 100 cols + note"]
  k -->|pdf| pdf["iframe -> GET /api/workspace/raw (inline, nosniff)"]
```

`GET /api/workspace/raw?botId&path` (owner / panel cookie) serves ONLY `.pdf` files whose bytes start with `%PDF-` (`415 WORKSPACE_RAW_TYPE_UNSUPPORTED` otherwise), `Content-Type: application/pdf`, `Content-Disposition: inline`, `X-Content-Type-Options: nosniff`, within the 8 MiB read limit and the same path resolution as `/content`. Remote SSH seats answer `501 WORKSPACE_RAW_REMOTE_UNSUPPORTED` (their helper has no binary read yet). SVG/CSV/TSV/MD are rendered from the text already in the tab, so unsaved edits show in the preview.

## Changed-files dock

`GET /api/workspace/diff?botId&path` returns counts only: per file `{path, relPath, status, xy, added, deleted}` (first 100 changed files; `null` counts for binary or unread files; an untracked text file counts all its lines as added). No patch text, no hunks. `&file=<relPath>` returns the same shape for that one file plus `hunks` (with `rawPatch`). Tracked counts come from one `git diff HEAD --numstat --no-renames -z` (staged and unstaged; before the first commit, `--cached` plus work tree), names from `git status -z`, untracked counts from the file text; patch text is read only for the requested file.

```mermaid
flowchart LR
  ev["init / loadTree (dir or Bot switch) / save / git-discard (via loadDiff)"] --> rc["refreshChanges(): GET /diff (counts)"]
  rc --> dd["state.diffData (list)"]
  dd --> dock["bottom dock: rows = status letter, path, +N -M"]
  dd --> dtab["Diff tab list: same badges"]
  dock -->|row click| sel["selectedDiffFile = relPath; open + focus Diff tab"]
  sel --> ld["loadDiff(): list, then GET /diff?file=selected"]
  dtab -->|row click| one["GET /diff?file=relPath"]
  ld --> fd["state.diffFile (one file's hunks)"]
  one --> fd
  fd --> view["renderDiff()"]
```

Diff tab selection (`state.diffFile` holds only the hunks of `selectedDiffFile`):

| State | Event | Next |
| --- | --- | --- |
| any | select a file (list row, dock row, loadDiff) | Loading(file): the list highlights it, the view is cleared. A dock row asks for the file alongside the list, not after it |
| Loading(file) | response, file still selected, list unchanged | Shown(file) |
| Loading(file) | response, another file selected or a newer list | ignored |
| Loading(file) | request fails | view shows the error toast; the list stays; selecting again retries |
| Shown(file) | Bot/dir switch, save, discard (new list) | Loading(selected or first file) |

| Invariant | How it holds |
| --- | --- |
| Dock hidden when empty | `renderDock()` shows it only for a git repo with at least one changed file; 0 files, not a repo, or the member list hides it. |
| Welcome only | `renderDock()` shows it only while the Welcome is on screen: `!curSpecial() && !curTab()` (Home, or no tab at all). Every view switch goes through `showActive()`, which calls `renderDock()`. |
| Never under a sub-view | A file (editor or preview), the Live Browser and the Diff tab all hide it. It is the last child of the canvas column, so on the Welcome it sits under the Welcome page. |
| Never blocks content | It grows with the rows, capped at 35% of the pane (`max-height`, the list scrolls); the header toggles a one-line collapsed bar (`dockCollapsed`). |
| Hidden is not collapsed | Leaving the Welcome only hides the dock; `dockCollapsed` is untouched, so it comes back as the Owner left it. |
| Row click | Sets `selectedDiffFile` to that file and opens/focuses the Diff tab, which keeps the selection when it exists in the response. |
| Cap | Same as the Diff API: the first 100 changed files. |

## Quick open and full-text search

One modal, one request in flight. Quick open reads the file list once per open (`GET /api/workspace/files?all=1`, up to 20,000 names, `truncated: true` when there are more) and filters it in the panel with the same `fuzzyScore` as the server, showing the best 150. When the list is truncated, a non-empty query is instead answered by the server over every file (`GET /api/workspace/files?query=`, best 150, same ranking), under the same one-request-in-flight and abort rules as search; the abort also stops `git ls-files` or the directory walk (a non-git tree is walked 6 folders deep, skipping dot and dependency folders, as for the list). An empty query keeps showing the cached list. Full-text search asks the server per keystroke; the previous request is aborted, the response closing early aborts the seat process (its process group, so `rg` too) and is not logged as a server error, and `rg` is read as a stream and stopped at 150 hits. A remote seat answers `501` for both.

```mermaid
flowchart LR
  key["keystroke"] -->|"quick open, list complete or query empty"| filt["filter cached list, render top 150"]
  key -->|"quick open, list truncated, query non-empty"| abq["abort previous fetch"] --> qreq["GET /files?query="] --> sig
  qreq --> res
  key -->|search| abort["abort previous fetch"] --> req["GET /search"] --> sig["response closed early -> AbortSignal"] --> seat["seat process (SIGTERM group) -> worker + rg"]
  req --> res["render matches"]
```

| State | Event | Next |
| --- | --- | --- |
| Closed | open | Open(jump: Listing / search: Idle); an empty result box |
| Listing | list arrives | Ready: render the current input value |
| Listing | keystroke | Listing (rendered when the list arrives) |
| Listing | error (not abort, e.g. a remote seat) | Idle: toast, box cleared |
| Ready | keystroke | Ready: filter and render |
| Idle / Searching | keystroke | abort, then Searching (empty query: Idle, box cleared) |
| Searching | response | Idle: render |
| Searching | error (not abort) | Idle: toast, box cleared |
| any | close, open the other kind, pick a result | abort; a reopened modal lists again |

## Large tables and diffs

CSV/TSV tables and diff hunks render the first rows at once and append the rest in later tasks, so all rows end up in the DOM (browser find and copy work; 2,000 x 100 cap unchanged). A newer render of the same box cancels the pending appends.

### Dock visibility

| State | Event | Next |
| --- | --- | --- |
| Shown (Welcome, git repo with changes) | open a file, a tab chip, Browser / Diff (card, `+`, dock row), browser 0 -> 1 focus, `?tab=browser` / `?path` at load | Hidden |
| Hidden (sub-view) | Home button, or `x` on the last tab | Shown, if there are changes |
| Shown | the list becomes empty, not a repo, or the member list | Hidden |
| Hidden (no changes) | a new list with changes while on the Welcome | Shown |
| any | a browser session is added without focus (the Welcome stays on screen) | unchanged |
| any | panel reload | decided again from the boot view |

The apps (Apple, Windows, Android, Linux) have no changed-files UI of their own; they show this panel, so the rule holds on all of them without an app change. `AutoOpenBrowser` lands here as `?tab=browser` or as the panel's own 0 -> 1 focus.

## Home button

`#homeBtn` (inline house SVG) sits right under `≡` in the top bar and in the right rail. `state.home = true` makes `showActive()` render the Welcome (`pane-empty`, `is-empty`) while `tabs`, `special`, `activeTabPath` and `activeSpecial` are untouched, so nothing is closed and the live-browser socket and session list stay as they were. `curSpecial()` / `curTab()` are what is on screen (empty while Home), so the dock, pills and chip highlight follow the Home state: the changed-files dock shows whatever tab is remembered, and no chip is active. Any activation clears `home`: a chip tap (straight to that tab), `openFile`, `addSpecial` (cards, `+`, dock rows), or a browser 0 -> 1 focus. The button is highlighted whenever the Welcome is showing (Home or no tab at all).

## Compact chrome (panel + app frames)

One layout for every width (Owner 2026-12-29, phone screenshot: the app header plus oversized buttons left the URL input about 12px wide and clipped `…`). Panel side is this module; each app changes only its own frame around the web view.

```mermaid
flowchart TB
  top["top bar 44px: ≡ · ⌂ · tab chips (scroll) · + · × (only with close=1)"]
  bar["browser bar 44px: ← · → · address field [ URL input · ↻ · ↵ ] · …"]
  hand["hand-back row (only while the session has handoffReason)"]
  strips["session strip (room or 2+ sessions) · page strip (2+ pages)"]
  stage["browser stage (all remaining height)"]
  text["text-send row (only after … > 文字送信)"]
  top --> bar --> hand --> strips --> stage --> text
```

| Part | Rule |
| --- | --- |
| Top bar | 44px high (was 52); buttons 36 x 40, chips 36 high. The right rail stays 52px wide; there `×` is the first item. |
| Address field | One bordered box that takes all width left by `←` `→` `…`; the input flexes inside it, `↻` (`#navReloadBtn`) and `↵` (`#browserGoBtn`) sit at its right end (32 x 44). For `↵` and the input's Enter key see "Committing the address field". At 360px wide the input keeps about 160px. |
| `…` menu | Gains the DOM / 映像 pill (`#renderPill`) and the session select (`#browserSessionSelect`), plus the 文字送信 row; keeps login profile, open browser, Google login, close session. Element ids and handlers are unchanged. |
| Reload keeps the address | `↻` does not take focus from the input (`mousedown` is prevented), so a mistaken tap does not let the next state message overwrite the typed address. |
| No zoom on focus | On a coarse pointer every `input` and `select` is 16px: below that iOS zooms the page on focus and cuts off the edge buttons. |
| Touch size | Bar buttons 36 x 40 and in-field buttons 32 wide with the full 44px bar height replace the 44 x 44 coarse-pointer minimum on this bar only (above WCAG 2.5.8's 24px). |
| Hand back | `#handoffDoneBtn` is an action the Bot is waiting for, so it gets its own row and is never in the menu. |
| Strips | The session strip is hidden when it has no chip; the page strip shows only with 2 or more pages (one page is already named by the address field, and it closes through `…`). |

Text-send row (`textBar`, this panel view only, not persisted):

| State | Event | Next |
| --- | --- | --- |
| Hidden (start, and after reload) | `…` > 文字送信, or the stage's 文字 button, with a connected session | Shown, input focused |
| Shown | `…` > 文字送信, or the row's `×` | Hidden (typed text stays in the input) |
| Shown | session closed and none left | Hidden |
| Shown | session switch, other tab and back | Shown |
| Hidden | no connected session, `…` > 文字送信 | Hidden (the menu row is disabled) |

In 映像 mode the picture raises no on-screen keyboard, so this row is the only way to type on a touch device. While the row is hidden, a session is connected, the mode is `video` and the pointer is coarse (`pointer: coarse`), a small 文字 button (`#textBarBtn`, label `browser.sendText`) sits at the stage's bottom right corner and opens the row in one tap. Otherwise the button is not shown.

The stage changes height when a row appears or leaves; the existing viewport report (see "Viewport follows the pane") sends the new size.

### App frames: the panel draws the close button

The apps drop their own header (title ワークスペース + 閉じる) and the panel's top bar carries `×`. No script bridge: `×` is a plain link that the app intercepts, so it works before and without panel JavaScript and after the panel session expires.

| Port | Contract |
| --- | --- |
| `POST /api/workspace/panel-ticket` | The response adds `hostClose: true`. An app that embeds the web view and sees it appends `close=1` to `openPath`. A server without it keeps the app's header as today. |
| Main frame only | The app acts on the close address only for a main-frame navigation. The same address requested by an iframe (previewed HTML runs scripts) is cancelled and does nothing. |
| `GET /api/workspace/panel/close` | The server answers `204`, so a request that does reach it (link preview, middle click, `close=1` in a normal browser) leaves the page as it is. `×` turns the long-press link callout off. |
| `/panel/open?…&close=1` | Carried through the redirect to `/panel/`, like `rail`. Only `close=1` renders `<a id="hostCloseBtn" href="/api/workspace/panel/close">×</a>` (label `search.close`). An older app never sends it, so it never shows two close buttons. |
| Navigation to `/api/workspace/panel/close`, same origin | The app cancels it and runs exactly what its removed 閉じる button ran (including "the user closed it" bookkeeping). The app does not send it to the server. |

App header (only when `close=1` was appended; otherwise always shown). "The panel" means the main frame's finished page has the server's origin, path `/api/workspace/panel/`, `close=1` in its final address and status < 400. Judge again on every main-frame load: the web view shares the Access login's cookies, so a load can end on a login page with status 200, and a same-origin link can replace the panel.

| State | Event | Next |
| --- | --- | --- |
| Header shown (also while opening) | main frame finishes on the panel | Header hidden |
| Header shown | main frame finishes on any other page, or fails | Header shown |
| Header hidden | main frame finishes on any other page, or fails | Header shown |
| Header hidden | tap `×` | frame closed |
| Header hidden | web process died | Header shown until the reload finishes on the panel |
| any | a kept page is shown again (Apple side pane) | judged from that page's address |

| App | Owner | Change |
| --- | --- | --- |
| Apple (iOS, iPadOS, macOS) | Rapi | `WorkspacePanelView`: hide the navigation bar when ready; intercept in `decidePolicyFor` |
| Android | Neon | `WorkspacePanelPage` / `PhoneShell`: hide the page header when ready; intercept in `ShouldOverrideUrlLoading`. The system back gesture is unchanged |
| Windows | Anis | `WorkspacePanelWindow.AsPage`: hide the top row when ready; cancel in `NavigationStarting` |
| Linux desktop | none | The panel opens in the external browser: there is no app header, and no `close=1` |

### Committing the address field (`↵` button, or Enter in the URL input)

"Session" means `state.browserSessionId` is set. Without one, committing does what 「ブラウザを開く」 does, through the same `openBrowser('url')` path (same URL handling, login profile and failure toast).

| State | Event | Next | Effect |
| --- | --- | --- | --- |
| No session | `↵` or Enter, box not empty | Opening | `POST /api/browser/sessions` with the typed URL; the input loses focus |
| No session | `↵` or Enter, box empty (or spaces) | No session | nothing |
| Opening | the call succeeds | Session | the new session is connected |
| Opening | the call fails | No session | `toast.browserStartFailed`; the box keeps the text |
| Session | `↵` or Enter, box not empty | Session | `{type:'navigate', url}` on the live WS (dropped while reconnecting, as today); the input loses focus, so the address follows the page again and the keyboard closes |
| Session | the server refuses the URL (`{type:'error'}` with `BROWSER_URL_INVALID`, `BROWSER_URL_SCHEME_FORBIDDEN` or `BROWSER_SSRF_BLOCKED`; on this socket only navigate raises them) | Session | toast with the reason; the box keeps the text |
| Session | `↵` or Enter, box empty | Session | nothing |
| any | Enter during IME composition (`isComposing`, keyCode 229) or auto-repeat | unchanged | nothing |

A second tap during Opening behaves like a second tap on 「ブラウザを開く」 (no extra lock).

## Live Browser: session list and closing

A Bot's `browser_open` makes one new browser session; the panel's "pages" are those sessions (Ink's `src/browser/`). Data flow, panel side only:

```mermaid
flowchart LR
  poll["every 5 s while Browser view is on screen"] --> list["GET /api/browser/sessions (scoped: bot + owner, room: members + owner)"]
  list --> sel["select + session strip (2+ sessions, or a room)"]
  sel -->|"chip / select"| conn["connectBrowserSession (the one live WS)"]
  closeS["session chip x / ... menu 'close this session'"] -->|"DELETE /api/browser/sessions/:id"| list
  closeT["tab chip x (only with 2+ tabs)"] -->|"WS {type:'closeTab', targetId}"| conn
```

| Piece | Behaviour |
| --- | --- |
| Heartbeat + reconnect | The live WS is held by `connectBrowserSession`. While OPEN it sends `{type:'ping'}` every 20 s; Ink's `attachLiveSubscriber` answers `{type:'pong'}` (no ids/payload). No inbound frame for 50 s, or `onclose`, makes the *current* ws `lost`: `stopRtc`, show `#browserConnStatus` ("reconnecting", `role=status`) and reconnect the **same** session after 1 s, 2 s, 4 s … capped at 10 s (a socket that never opened keeps backing off; one that had opened restarts at 1 s). Reconnect re-sends the viewport (`view.sent = ''`) and the server re-sends state / renderMode / frame. A stale ws (replaced, or closed by the panel) is no longer `state.browserWs` and never reconnects; switching or closing a session, or the 5 s list dropping it, calls `connectBrowserSession`, which clears the ping and retry timers. |
| Close a session | `closeBrowserSession(id)` calls `DELETE /api/browser/sessions/:id` (owner route; the panel cookie reaches it), then `refreshBrowserSessions()`. If the closed one was connected, the first remaining session is connected, else the empty hint returns over a blank stage (picture and DOM mirror are cleared whenever no session is connected). A failure is a toast; the list is untouched. The Browser tab's own x still only hides the view (dismiss), it does not end sessions. |
| Close a tab | Tab chips (popups inside one session) get an x only when the session has 2+ tabs and send `{ type: 'closeTab', targetId }` over the live WS (Ink's engine closes the target; its existing `destroyed` handling picks the fallback and re-broadcasts `state`). The last tab is the session: it closes through the session chip / `…` menu. |
| Layout | The × buttons are small siblings inside the existing horizontally scrolling strips, and "close this session" is one more row of the `…` popover, so the toolbar stays single-row on the ~500px rail. |

## Live Browser: pause while hidden

A hidden view must not stream. `visible = !document.hidden && curSpecial() === 'browser'`. Over the live WS (port `browser-live-ws`, Ink's `src/browser/`) the panel sends `{type:'visibility', visible}` on every change of `visible`; a WS opened while hidden carries `?visible=0` and repeats it on open (a new subscriber is visible by default). Hiding sends `visibility` first and then closes the local WebRTC peer without `webrtc_close`. On resume the next snapshot takes the server's scroll position. The socket, ping/pong, session list and last picture stay.

Server contract (per subscriber, Ink):

| Subscriber state | Event | Next | Server does |
| --- | --- | --- | --- |
| Active | `visibility false` | Paused | sends it no `frame` / `dom_snapshot` / `dom_patch` / `dom_scroll` and closes its WebRTC peer silently (no `webrtc_close`, not a fallback); when a session has no Active subscriber, stops screencast and DOM watch (session stays subscribed, not idle-reaped) |
| Paused | `visibility true` | Active | restarts the stream if stopped, sends the cached `frame` / `dom_snapshot` of the current tab at once; a fresh one follows only if the stream had been stopped. The panel renegotiates WebRTC |
| Paused | tab / mode / viewport change, handoff | Paused | still sends `state`, `renderMode`, `pong`, errors; no picture |
| Paused | `webrtc_offer` | Paused | refuses with `webrtc_close` reason `unavailable` |
| Paused | input / resize / navigate | Paused | applies it |
| any | same `visibility` value again | unchanged | no-op |
| any | WS close | gone | as today; a reconnect is Active until it says otherwise |

```mermaid
flowchart LR
  ev["visibilitychange / showActive()"] --> v["visible?"] --> ws["WS {type:'visibility'}"] --> eng["engine: per-subscriber paused"] --> drv["start/stop screencast + DOM watch"]
  v --> rtc["WebRTC: rtcWanted() also requires visible"]
```

A server without this message ignores it (the stream goes on as today).

### DOM mirror patches (F70)

Contract: Ink's browser README (`dom_patch`). The panel keeps `base = {seq, html}` of the last snapshot received on this socket, in any render mode, and opts in with `{type:'domPatch', baseSeq: seq}` after the first full snapshot (the server keeps that base and does not resend it). `dom_patch` carries `baseSeq`, `prefix`, `suffix`, `insert`: `html = base.html.slice(0, prefix) + insert + base.html.slice(base.html.length - suffix)`, with integers `prefix, suffix >= 0`, `prefix + suffix <= base.html.length`, then it is applied like a `dom_snapshot`.

| Base | Event | Next | Panel does |
| --- | --- | --- | --- |
| none | first `dom_snapshot` on the socket | that snapshot | applies it, sends `domPatch` with its seq (once) |
| any | `dom_snapshot` | that snapshot | applies it |
| `seq === baseSeq`, bounds hold | `dom_patch` | patched html, new seq | applies it |
| otherwise | `dom_patch` | none | drops it; sends `{type:'domPatch', baseSeq:null}` once until a full snapshot arrives |
| any | WS open / session switch | none | as the first row |

## Live Browser: DOM mirror renderer

Contract: [browser-dom-webrtc-hybrid-design.md](/srv/bellteam/bots/bot-7b140b27/docs/browser-dom-webrtc-hybrid-design.md); server side is Ink's `src/browser/` (additive WS messages only). The panel never runs page script: the server sanitises (scripts, `on*`, `javascript:` removed, `<meta CSP script-src 'none'>`, `data-bt-id` tags) and the panel shows the snapshot in an `<iframe sandbox="allow-same-origin">` with no `allow-scripts`. `allow-same-origin` is only there so the panel can attach listeners and scroll the document.

```mermaid
stateDiagram-v2
  [*] --> Unknown: connectBrowserSession (resetDom)
  Unknown --> DOM: renderMode dom
  Unknown --> Video: renderMode video
  DOM --> Video: renderMode video (server signal / pill)
  DOM --> Video: client signal -> send domFallback, switch at once (pinned auto only)
  Video --> DOM: renderMode dom (pill DOM, or new page under auto)
  note right of Video: reason in the fallback list and pinned auto -> the pill says 映像 (自動); dom_unsupported -> DOM button disabled
```

| Piece | Behaviour |
| --- | --- |
| Two frames | `domFrameA/B` alternate: a snapshot loads in the hidden one, then it becomes `front` (no flash). Scroll: a refresh of the same page keeps the current scroll; a new page (targetId + baseUrl) starts at the server's scrollX/Y; `dom_scroll` sets it (and applies to a snapshot still loading). Focus and caret of the focused `data-bt-id` field are restored. |
| Input out | `click` (closest `[data-bt-id]` + x/y scaled to the server viewport; default prevented except on form fields so links never navigate the mirror), `input` (debounced 150 ms), `key` (Enter / Escape / Tab on a tagged element), `scroll` (debounced, ignoring our own scrollTo) all go as `domInput` over the existing live WS. |
| Client fallback (pinned auto, once per page) | `asset_error_burst`: >= 5 broken images / stylesheets within 2 s; `height_mismatch`: `docHeight > 800` and the rendered `scrollHeight` off by > 40 %; `dom_render_error`: an exception while applying a snapshot. The panel sends `{type:'domFallback', reason}` and shows the video canvas immediately; the server's `renderMode` confirms. A pinned mode never falls back; the other mode is always one tap away in the `[DOM | 映像]` pill (`setRenderMode`). |
| Panel CSP | The mirror document inherits the panel CSP, so `img-src`, `style-src` and `font-src` now also allow `https:`/`http:` for the page's own assets. `script-src` stays `'self'` and the mirror carries its own `script-src 'none'`. |

## Live Browser: WebRTC video (phase 2)

Server side is Ink's `src/browser/webrtc.mjs` (default off; `webrtcAvailable` and `iceServers` ride `renderMode` / `state`). The panel is the offerer: only while the mode is `video`, `webrtcAvailable` is true, `RTCPeerConnection` exists and the Browser tab is on screen, it creates `RTCPeerConnection({ iceServers })` with a recvonly video transceiver, sends `webrtc_offer` with a fresh `peerId`, applies `webrtc_answer`, and exchanges `webrtc_ice` (candidates that arrive before the answer wait in a queue). The track goes into `<video id="rtcVideo" autoplay playsinline muted>`, which replaces the JPEG canvas on the first frame; pointer and wheel use the same handler on the canvas and the video (`bindLive`; keys: "Live Browser: keyboard on the picture", positions scaled to the server viewport).

```mermaid
stateDiagram-v2
  [*] --> Jpeg: video mode, WebRTC not offered
  Jpeg --> Negotiating: webrtcAvailable and RTCPeerConnection and Browser tab shown
  Negotiating --> Live: first frame (playing / loadeddata) within 3 s
  Negotiating --> Jpeg: 3 s without a frame -> webrtc_fallback ice_timeout
  Negotiating --> Jpeg: ICE failed / answer rejected -> webrtc_fallback ice_failed
  Live --> Jpeg: connection failed -> webrtc_fallback ice_failed
  Live --> Negotiating: server webrtc_close navigated (up to 3 times)
  Live --> Jpeg: server webrtc_close other / stream_stopped
  Live --> Jpeg: DOM mode, another tab, session switch -> webrtc_close
  Jpeg --> [*]: WS close (peer closed locally)
  note right of Jpeg: after a failure there is no retry until the render mode changes or the session is reopened
```

| Invariant | How it holds |
| --- | --- |
| Self-exit | The 3 s timer starts at the offer; any failure, a refusal (`webrtc_close`) or a missing `RTCPeerConnection` ends on the JPEG canvas, which the server keeps feeding (and replays the last frame on `webrtc_fallback`). |
| No idle encoding | `webrtc_close` is sent when the mode leaves `video`, when the Browser tab is no longer shown, before switching to another session and on page teardown; a WS close drops the peer locally (the server already ends it). |
| No retry loop | `rtc.failed` stays set until `renderMode` changes mode or the session reconnects; `state` messages never restart it. |
| Toolbar | The video pill label is `映像 (WebRTC)` while live, `映像 (自動)` after an automatic DOM -> video fallback on JPEG, otherwise `映像`. |
| Shortcut | Pointer scaling assumes the captured video has the viewport's aspect ratio (the canvas and the video share the same CSS box); if the capture size ever differs, scale by `videoWidth/videoHeight`. |

## Viewport follows the pane, browser restore, no tree flash

- **Resize.** `reportViewport()` measures `.browser-stage` and sends `{type:'resize', width, height}` over the live WS (server clamps and applies it, Ink's `requestResize`). Triggers: a `ResizeObserver` on the stage, window resize, WS open (forced, so each connection is told once) and the Browser tab becoming visible. Debounced 200 ms, deduped per connection by the last sent size; a hidden pane (0 x 0) or a socket that is not open sends nothing. The server answers with a `state` carrying the new `viewport`, which sets the canvas size; the canvas/video have no border, so their CSS box has the viewport's aspect ratio and `coords()` maps clicks 1:1 (DOM mirror clicks are scaled by `dom.viewport.width / innerWidth`).
- **Return to a Bot's browser.** At load `surfaceBrowserTab({ atLoad: true })` focuses the Browser tab when a non-dismissed session is in scope (this Bot + owner sessions; a room: members + owner) and no explicit `?path` was opened, so Bot A (browser open) -> Bot B -> Bot A lands on A's browser. It depends on the client loading the panel again per Bot (as the Windows app does, #3648); a client that keeps one page alive across Bot switches does not get this. Afterwards the 0 -> 1 rule applies as before.
- **No flash.** `<aside class="sidebar hidden">` is in the server HTML, so the tree is never visible before the script runs; the script only opens it from the Welcome card, `≡`, or beside a file opened from a link on a wide screen.

## Opening a link target that is a folder, or cannot be opened

`init()` first tries `openFile(path, line)`. The codes of that try and of the tree load decide the rest:

| Link target | `/content` | `/tree` | Result |
| --- | --- | --- | --- |
| readable file | 200 | (its folder; failure is ignored) | file tab, folder beside it on a wide screen |
| readable folder | 400 `WORKSPACE_IS_DIRECTORY` | 200 | Home behind, **explorer open at once** (also on rail / narrow) |
| folder without permission | 400 or 403 | 403 `WORKSPACE_PERMISSION_DENIED` | toast 「このフォルダは権限がないため開けません」, tree of the Bot root |
| missing path | 404 | 404 `WORKSPACE_NOT_FOUND` | toast 「パスが見つかりません」 |
| file that fails (403 / 404 / 413) | that error | 400 `WORKSPACE_NOT_DIRECTORY` | toast for the **file's** error (the tree's "not a directory" is not the reason) |
| above the explorer ceiling | – | 403 `WORKSPACE_PATH_ABOVE_ROOT` | toast 「このフォルダはここからは開けません」 |

A file that opened never toasts about its folder (a parent that cannot be listed is not the user's problem). Any other failure says 「開けませんでした: <message>」. The fallback tree is the Bot root, as before; it only stops being silent.

## Live Browser: touch on the picture

The canvas (JPEG) and the `<video>` share one input path (`bindLive`). Mouse and pen press and release as they happen. A finger is held back until it is known to be a tap or a swipe (one finger at a time; a second one is ignored).

| State | Event (`pointerType: touch`) | Next | Sent |
| --- | --- | --- | --- |
| Idle | pointerdown | Held | nothing |
| Held | pointermove under 10px | Held | nothing |
| Held | pointermove 10px or more | Scrolling | `wheel` with the finger's travel in viewport pixels (finger up = positive `deltaY`) |
| Scrolling | pointermove | Scrolling | `wheel` with the travel since the last one |
| Held | pointerup | Idle | `mousePressed` + `mouseReleased` (a click) |
| Scrolling | pointerup | Idle | nothing |
| Held / Scrolling | pointercancel | Idle | nothing |

## Live Browser: keyboard on the picture

A non-editable canvas / video gets no composition and no paste, so for a mouse user the keyboard does not go through it.

The picture gets one **key sink**: a `<textarea id="browserKeys">` in `.browser-stage`, transparent, `pointer-events: none` (pointer and wheel stay on the canvas / video), autocorrect / autocapitalize / spellcheck / writingsuggestions off, labelled with `browser.insertLabel`. While composing it becomes visible (bottom left of the stage) so the Owner sees the unconfirmed text and the candidate window sits next to it.

```mermaid
flowchart LR
  kb["keys / IME / Cmd+V"] --> sink["#browserKeys"]
  ptr["pointer / wheel"] --> pic["canvas / video"]
  pic -->|"mouse press: focus"| sink
  sink -->|"insertText / key"| ws["browser-live-ws (unchanged)"]
  pic -->|"mouse / wheel"| ws
```

No new message and no server change. The sink owns no state besides its focus and the session id captured when a composition starts.

### When the sink holds the keyboard

**live** = the Browser view is the panel's current view, no modal is open, a session is connected, the mode is not `dom`, and the last pointer used in the panel was a mouse (no pointer yet: `(pointer: fine)`). `document.hidden` is not part of it. While live the sink is the picture's one tab stop (canvas / video are `tabindex -1`); otherwise it is the other way round. A finger or pen keeps today's behaviour: the picture is focused, no on-screen keyboard appears, the text row stays. The DOM mirror keeps its own input.

**field** = `input`, `textarea` (other than the sink), `select`, contenteditable: the address field, text row, code editor, search modal. The chat input is outside the panel's web view.

Only the Owner's own action gives the sink the keyboard. A view change or a message from the server never does, so text being typed elsewhere cannot land in the remote page.

| State | Event | Next | Effect |
| --- | --- | --- | --- |
| Away | live, mouse press on the picture | Holding | the press is sent as today; `mousedown` is prevented so the picture does not take the focus |
| Away | live, mouse click elsewhere in the panel (`detail > 0`) and the focus did not end in a field | Holding | the clicked control works as today |
| Away | live, the address field commits to a connected session, or the search modal closes | Holding | |
| Away | the panel load, or an Owner-opened session (「ブラウザを開く」 / address commit) connects, and live, focus not in a field, `document.hasFocus()` | Holding | the page that focused its own field takes typing without a press; a parent frame being typed in keeps its keyboard |
| Away | Tab onto the sink | Holding | |
| Away | the Owner closes the shown session and another one shows | Holding | |
| Away | keyboard activation of a button, or Tab onto one | Away | keyboard users keep their focus |
| Away | automatic tab surface (0 -> 1), 5 s list, any server message | Away | nothing |
| Holding | focus moves to a field | Away | keys belong to the field |
| Holding | not live any more (other view, Home, modal, no session, DOM mode, touch) | Away | the sink is blurred |
| Holding | document hidden, app or window loses focus, and comes back | Holding | nothing is blurred; the browser restores the focus |
| Holding | connection lost / reconnecting to the same session, canvas <-> video | Holding | what is typed, confirmed or pasted while the socket is not open is dropped, as today |
| Holding | the shown session changes without the Owner's action (5 s list) | Away | the sink is blurred after the new session id is set, so an open composition is dropped |
| any | panel reload | Away | the load row decides again |

Without any press or click in the panel the app's web view does not have the OS keyboard, and script cannot take it; that case stays as today.

### What the sink sends (Holding)

| State | Event | Next | Sent |
| --- | --- | --- | --- |
| Idle | `keydown`, one printable character, no Ctrl / Meta | Idle | nothing, **not** prevented: the text arrives as `input` or starts a composition (an iOS-family web view may deliver that first key before composing) |
| Idle | `keydown` Cmd+V or Ctrl+V | Idle | nothing, **not** prevented, so `paste` fires |
| Idle | `paste` | Idle | `insertText` with the `text/plain` data (prevented; empty or non-text: nothing) |
| Idle | `keydown` with `isComposing`, `keyCode 229` or `Dead` | Idle | nothing, not prevented |
| Idle | any other `keydown` | Idle | `key` (prevented, as today; other modifier shortcuts are out of scope) |
| Idle | `input` outside a composition with text in the sink (letters, emoji picker, dictation) | Idle | `insertText`; the sink is emptied |
| Idle | `compositionstart` | Composing | nothing; remember the session id; show the sink |
| Composing | `keydown`, `input` | Composing | nothing (Enter, arrows and Esc belong to the input method) |
| Composing | mouse press on the picture | Idle | blur the sink first (`compositionend` -> `insertText` to the old field), then the press, then focus the sink |
| Composing | `paste` | Composing | `insertText` with the pasted text (prevented); the composition goes on |
| Composing | `compositionend`, same session | Idle | `insertText` with the confirmed text (empty: nothing); empty and hide the sink |
| Composing | `compositionend`, the session changed | Idle | nothing (the text was meant for another page); empty and hide |
| Composing | blur (click into a field, view change) | Idle | the browser ends the composition: the two rows above |

WebKit fires `compositionend` before the confirming Enter's `keydown` (`keyCode 229`), so that Enter is not sent. A late `input` after `compositionend` finds the sink empty.

To verify on a Mac (not proven): the app's web view reports the trackpad as `pointerType: mouse`, fires composition and `paste` on the sink, and still becomes first responder with `mousedown` prevented.

Checked by `test/workspace-browser-keys.test.mjs` (the real panel in Chromium, when one is installed).

Touch and pen keep the canvas / video `keydown` handler (a hardware keyboard types plain keys there).

## Live Browser: hand back

`#handoffDoneBtn` sends `POST /api/browser/sessions/:id/handoff-complete` (Ink's `src/browser/`). 2xx -> toast `toast.handoffDone`; any other status or a network failure -> toast `toast.handoffFailed {message}`, never the success text.

## Browser login profile (shared / owner / per_bot)

The Live Browser's `…` menu and its empty view (no session open) carry the same selector, 「ログイン方式」: 共有（全Bot共通）= `shared`, オーナー専用 = `owner`, Botごと = `per_bot`, with a one-line note of what is active. `loadProfile()` reads `GET /api/settings/browser` (`{ browser: { revision, settings.profileMode } }`); a change is `PATCH /api/settings/browser` with `expectedRevision` (one reload-and-retry on a 409 revision conflict) and a toast. This is the same setting Bots get as their default, so changing it changes theirs too. Settings that cannot be read disable the selector and say so; opening a browser then forces nothing (the server's default applies).

`openBrowser(kind)` (also called by committing the address field with no session) replaces the hardcoded owner profile: 「ブラウザを開く」 (`data-open="url"`, the URL box or the server default) and 「Googleにログイン」 (`data-open="google"`, https://accounts.google.com/) both `POST /api/browser/sessions` with `profileMode` = the selection, plus `botId` = the panel's Bot when it is `per_bot`. The server already lets that call override the Bot/global setting for this one session.

**Scope note.** The panel session cookie (`isPanelCookieAllowedPath`) now also reaches `/api/settings/browser` (exact path), because the panel authenticates with that cookie, not the owner token. That endpoint also holds engine, externalTerminalId and limits; the panel only sends `profileMode`, but the cookie could send more. Same trust level as the browser sessions it already reaches (an owner-profile session is a logged-in Google account).

## UI text catalog (i18n)

All user-facing text of the panel lives in `i18n-ja.mjs` (`JA`, flat dotted keys, `{name}` placeholders). Japanese is the source language and the only file under `src/workspace/panel-*.mjs` that may contain it; `panel-html.mjs` and `panel-client.mjs` only reference keys (`t('key', { name })`).

- **Locale resolution:** which language the page gets (the app's, carried from the ticket request, else the page request's `Accept-Language`) is the contract 「パネルの表示言語」 in `docs/architecture/modules/workspace/README.md`. `renderWorkspacePanelHtml({ acceptLanguage })` calls `resolveLocale` on it (q-values; exact tag, then primary subtag, against `CATALOGS`; otherwise `ja`). There is no language picker and no `?lang`. The catalog (`{...JA, ...CATALOGS[locale]}`, so a partial locale falls back to ja per key) is embedded as JSON in `<body data-i18n>`; the client reads it into `t()`. `<html lang>` follows the locale.
- **Layout never changes per language.** Ids, classes, structure and CSS are shared; a locale only replaces strings.
- **Catalogs:** 42 translations live in `src/workspace/i18n/<id>.mjs` (`export default`, id = the `web` field of `config/i18n-locales.json`, 43 LTR locales with `ja`), registered in `CATALOGS`. `LOCALE_ALIASES` maps store/OS region tags (`zh-CN`, `es-MX`, `no`, ...) to those ids.
- **Adding or editing a locale:** keep exactly the keys and `{placeholders}` of `JA` (the parity test checks all 43), follow `docs/i18n-glossary.md`, add the file to `module.json` `source`. Only translate; do not restructure markup or code.
- **Guard:** `test/workspace-i18n.test.mjs` fails if Japanese (kana, kanji, full-width punctuation) appears in `panel-html.mjs` / `panel-client.mjs` outside comments, if a `t('key')` is missing from `JA`, or if a `JA` key is unused. It also asserts 100% key and placeholder parity across all 43 catalogs, that every store/OS code of `config/i18n-locales.json` resolves, and that the rendered markup of every locale equals ja outside text.
