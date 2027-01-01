# Change notices to the apps, and the roster read of room GETs (body-waste-20270102)

Implemented by k1-molly-code. "Today" below is the behaviour before it (main 55e410eba).

## 1. A notice that names what changed must not say "everything"

### Today

`server.notify` is `notifyNow` in `src/http-events.mjs`. It writes `{..., ...data, all: true}`, so `all: false` from a caller is overwritten and every app reads everything.

| Caller in `src/application-services.mjs` | When | What it passes |
|---|---|---|
| team background summary | a Bot's summary is queued, finishes, expires or is cleared | `type: 'bots'`, `topics: ['bots','rooms']`; the `botId` is dropped |
| `models.watchLabels` | a model's display label changes | `all: false`, `topics: ['bots']`, `botIds` |
| `seatClones.watchActiveCounts` | the number of clones of a Bot changes | `all: false`, `topics: ['bots']`, `botIds` |

The summary one is the frequent one: live refresh may run a working Bot's summary every 30 s.

### Change

1. `notifyNow`: `all: true` is the default, and the caller's data wins (`{..., all: true, ...data}`). No other caller passes `all`, so the others are unchanged.
2. Summary: pass `botId` through and send `{ all: false, topics: ['bots','rooms'], botIds: [botId], roomIds: [] }` with **no `type`**. The Apple app switches on `type`, and `type: 'bots'` reads everything whatever `all` says.
`src/http-events.mjs` belongs to the conversation module (N102): N102 agreed (2027-01-02) that k1-molly-code edits that line and its test, in the same PR; the test also covers the `application-services.mjs` callers that already pass `all: false` becoming targeted. `team-background-summary.mjs` (execution) already hands over the `botId`; only `application-services.mjs` drops it.

3. The code task adds a test in `test/http-events.test.mjs`: a caller's `all: false` reaches the subscriber.

Payload shape and timing are the same as the targeted notices the apps already receive. Rare typed notices (`bots` from Bot create/update/delete, `ai-control`, `goals`, `setup`, `settings`, `browser_session_opened`) and the roster notice of `src/members-assembly.mjs` (`all: true`) stay as they are.

### What the shipped apps do with it (read from the app sources on main)

| | Today (`all: true`) | After |
|---|---|---|
| iPhone, iPad, Mac (`AppStore.applyTargetedEvent`) | full refresh, and `eventRevision` makes open screens read again | `/api/bots`, plus `/api/rooms` for the summary. No `eventRevision` |
| Windows, Linux, Android (`EventListRule.For`, shared Core) | six list reads (bots, rooms, queue, owner, accounts banner, seat approvals), plus goals if that view is open | bots (label, clone count) or bots and rooms (summary) |

A notice with `botIds` only and topic `bots` is accepted by both: the scoped-id rule applies to `timeline`, `queue`, `requests`, `questions` and `schedules` only. An app too old to read targeted notices reads everything, as today.

Bot rows, room rows, the work summary, the model label and the clone count all come from the two lists that are still read.

### What an app sees differently

Some open screens are refreshed today only because these notices happen to arrive.

- **Apple harness accounts, CLI install section, settings home** reload on `eventRevision` and lose those reloads. They still read on open and after their own action, and the install section polls itself while an install runs. **Agreed** (Princess, app coordinator, 2027-01-02).
- **Goals** (the Goals page and the goal line above the chat, all apps) would keep showing a goal as running after it ended, without limit. **Not accepted** by Princess. Section 1b is part of the same change: the targeted summary notice does not ship without it.

### How late

Bot and room rows: no change (the notice is sent at the same moment). Goals: progress in the middle of a turn may wait for the turn's end (agreed).

## 1b. A turn end says that a watched goal changed

The server sends the existing `{ type: 'goals', botId }` (as `src/http-goal-api.mjs` does after set and delete). Every shipped app handles it.

- All in integration: one wrapper around the goals port (`inspect`, `list`, `mutate`), made once in `src/application-services.mjs` and given to both HTTP servers. `src/bot-goals.mjs` (execution) does not change.
- The wrapper remembers, in memory, each Bot for which a read returned an **active** goal, with a fingerprint (availability and `goal`, not `observedAt`). A later read does not overwrite the fingerprint, so one device's read cannot suppress the notice for the others.
- It subscribes to `transport.watchCurrentTurn`. When a remembered Bot's working turn ends (it leaves `working`, or the turn ID changes), it calls `inspect` once. If the fingerprint differs it sends the notice and keeps the new one; if the goal is no longer active it forgets the Bot. An unavailable read sends nothing and keeps the Bot.
- Cost: one goal read per turn end of a Bot with a watched active goal; no read for other turns. Token and time counters move every turn, so such a turn normally sends one notice, which, like every typed notice, makes each app reload.
- Limits: a Body restart empties the memory until a screen reads the goal again (the apps read on open). A goal the AI creates by itself while a screen shows "no goal" appears at the next open.
- Test (code task): an active goal that completes sends one notice at turn end; a Bot never read as active causes no read.

## 2. Owner room GETs use the roster the body already holds

### Today

`src/http-server.mjs`: Owner `GET`s read the roster with `bots.readCached`, except `/api/rooms` and `/api/rooms/*`, which call `bots.refresh` (one `profiles.read` to the members process, which reads the registry, job titles and workspace roots again and builds every view). The conversation process, which builds the room answer, already reads the roster through `readCached`.

### Change

Remove the two `/api/rooms` conditions from `cached`. Internal (seat) requests and every non-`GET` stay on `refresh`. The code task updates the two paragraphs of [README](README.md) that state the old rule ("`GET /api/rooms` stays a fresh read", "Owner GET /api/queue…").

The PR287 `profiles.read` pin stays where it is used: `readCached` reads through the same pinned `readProfiles` when the projection is unavailable or of another generation. Only a usable projection skips the request.

### What differs, and how late

- Apps: same JSON. No agreement needed.
- Every roster-changing members root sends its snapshot before it returns ([profiles](../members/profiles.md)), so a change made through BellTeam is not late.
- A registry file edited outside BellTeam is picked up at the next fresh read (the Bot list, `/api/bots`, is one) instead of by the room GET itself.
- A members process that is slow no longer delays or 503s a room GET while the projection is usable.

## 3. The observer check timer ([read-light](../conversation/read-light.md) D6)

The 5 s tick stays; `src/observer-timer.mjs` says whether a tick runs the check: for 20 s after any turn change (`transport.watchCurrentTurn`), otherwise once in 15 s. A deferred read is therefore retried within 15 s; no answer field from the conversation child is needed (a new field would fail the channel of an older Body). The quiet 15 s becomes 60 s once each CLI is seen to change a turn row on a self-started turn. Never more often than before.

## Figures before

From the code; **no production counts yet**. A seat cannot read them: the internal listener's `/api/events` carries no change notices (only the public server starts the watches; 10 minutes sampled, keepalives only).

| | Before | After |
|---|---|---|
| list reads per connected Windows/Linux/Android app, per summary notice | 6 | 2 |
| the same, per label or clone-count notice | 6 | 1 |
| `profiles.read` per Owner room `GET` | 1 | 0 |
| goal reads per turn end of a Bot with a watched active goal | 0 | 1 |

An unchanged `profiles.read` took 2.6 ms (6 ms with large avatars) for 200 members on a Mac ([profiles](../members/profiles.md); not a production figure). r1-trony-live measures production before and after.
