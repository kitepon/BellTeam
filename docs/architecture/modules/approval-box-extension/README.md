# BellTeam 決裁箱拡張 (approval-box-extension)

> **2026-11-24: the client path is [client-v0.5.md](client-v0.5.md)** (BellTeam's 決裁箱 is the Approval Box client: `/v1` now, `/pc/v1` with the Approval Box app). Section 3 and the app contract's content routes describe the body path that new client builds no longer use; link rules L1-L10, the link record and the screens stay.

> **2026-11-28 (owner-lane-always-abx-delta): the module never writes a card for an Owner-lane task; it tells the Bot that added a startable Owner-lane task to file the request itself, until one is linked (F9, section 5b).**

> **2026-11-28: BellTeam's one port to Approval Box is the decision interface P1 and the seat entry file P5, drawn in [decision-port.md](decision-port.md). The body keeps no hosted connector, no pairing, no QR and no door (Owner through Tronie: Approval Box stays standalone).** The daemon feed of the link engine (peer-channel-feed.md) is removed with it: the engine reads `/v1`.

Owner of this module: Delta (bot-ae42e3e9). Chart row: `bellteam-dev-added/a154-approval-ext-design`. Status: design accepted by the Owner 2026-11-15; first implementation PR = this folder + `src/approval-box-extension/` pure core (origin, ViewDecision, entitlement, link rules, connect state). Child process, mount, usage secret effects and screens are later PRs of their owners. Screens: [screen-spec.md](screen-spec.md). Contract: [contract/approvals-contract.md](contract/approvals-contract.md). Plan: `/srv/bellteam/bots/bot-7b140b27/docs/approval-box-extension-plan-20261115.md`.

This folder is canonical (same shape as `modules/lattice/`). Diagrams and code ship in one diff. The pictures are rendered from `mockups/approval-box-screens.html` (frames `entry`, `main`, `answer`, `chain`, `origin`, `phone`, `edge`; open it with the frame name as the hash). Connections to other modules are drawn in both modules' docs (Approval Box and Lattice rows, `module.json`).

## 1. What it is, in one paragraph

An optional, paid BellTeam extension that turns Approval Box into a first-class BellTeam screen and connects it to the chart. A decision an AI files in Approval Box becomes **one chart task** (lane: `approval-box`, 決裁箱; the extension is its worker, because the Owner does no chart work himself: Owner ruling 2026-11-16, 「担当者のいない工程はダメ。オーナーの工程もオーナーは作業しませんから、決裁箱の工程にしなければならない。」); answering the decision marks that task **done**; if the answer does not settle the next step and the AI files a new decision, that decision becomes a new task **inserted into the chain** (an ordinary chart revision). Approval Box stays the owner of decisions (its server, API, iPhone/Android/Web apps, connector). Lattice stays the owner of tasks. The extension owns only the link between them and the BellTeam screens. Existing Approval Box clients keep working unchanged.

Owner words that fix the requirement (plan, 2026-11-15): 「決裁に出したことがそのまま工程に組み込まれる」「工程表には決裁箱って工程が一個作られていいし、決裁箱に回答したら、その工程は済みになる。…次工程のために解決しない決裁箱のだったら、決裁箱が工程に差し込まれる。それは普通の工程の改定」.

## 2. Boundary (same shape as Lattice / Flora)

| Owner of | Who | The extension's relation |
| --- | --- | --- |
| Decisions: server `approval-box.kitepon.dev`, public API, push, connector | Nayuta (bot-4366a50b); Apple apps Red Shoes | reads and answers through the **public API only**, one credential; never reads its config, DB or internal modules; never copies decisions into BellTeam storage |
| Tasks and charts | Snow White (Lattice product); BellTeam's Lattice module: Flora (bot-7e777fe5) | writes and reads tasks only through the Lattice module's **public port**; never touches `LATTICE_CHARTS_ROOT` |
| Billing and licence | Bready (bot-823b56e9); licence server Pepper; usage Mika | asks "is this extension entitled?"; never stores money or entitlements |
| Native screens | Rapi (Apple), Anis (Windows), Neon (Linux); Web: see open R6 | draws nothing itself; owns the design and the app contract they draw from |
| **This module** | Delta | decision-to-task link rules, link record, app contract `/api/approvals/*`, screen design, entitlement gate |

Rules inherited from the Owner: the diagrams are the contract; no raw ids, codes or paths on screen; never silently port another product's UI (the screens are BellTeam's own, built from the Lattice design language); a function is built by the product that owns its facts and served through a contracted interface.

## 3. Function diagram

```mermaid
flowchart LR
  subgraph AB["Approval Box product (Nayuta) — unchanged"]
    ABAPI["public API<br/>list / get / answer / hold / unhold / events (SSE)"]
    ABDEL["answer delivery to the AI<br/>(Steer / MCP, Approval Box's own;<br/>leaves out answers held for BellTeam, section 13)"]
  end
  subgraph EXT["決裁箱拡張 (Delta) — this module, own child process"]
    F1["F1 Decision reader<br/>list + one + events"]
    F2["F2 Answer writer<br/>answer / hold / unhold<br/>(version + Idempotency-Key)"]
    F3["F3 Link engine<br/>decision event → task action<br/>(rules in section 5)"]
    F4["F4 Link record<br/>decisionId ↔ project/plan/task + handled version<br/>(ids and state only)"]
    F5["F5 App contract /api/approvals/*<br/>summary, list, one, answer, hold, events, by-task"]
    F6["F6 Entitlement gate (contract R4, Bready)<br/>in-process: Approval Box /me through F7 → {entitled,state,validUntil,…}<br/>gate reads only entitled; plan active without expires_at (billing-exempt account) = paid; unknown = keep last known, never lock; cache 5 min"]
    F7["F7 Connection holder<br/>device-authorization connect (no redirect to the user's server): request code → hosted consent page → child polls → scoped session, 90 days<br/>(kept as usage secret, R7: usage `secrets.put/erase` not shipped yet, task a199; until then it lives in this process only, and a refused put is retried on every later root; never in logs)"]
    F8["F8 Answer relay (2026-11-27)<br/>answered decision of a BellTeam seat → claim → one message to that seat → report<br/>(ledger answers.json: ids + delivery and report words, no answer text)"]
    F10["F10 Open-card read (2026-12-14, O8/R9)<br/>chart tasks → open | deferred | none | unknown<br/>reads link rows + Approval Box; writes nothing"]
    F11["F11 Secret mirror (2026-12-16, section 14)<br/>every BellTeam secret request → one Approval Box secret card; the Owner's entry or cancel there → BellTeam; settled in chat → card cancelled<br/>holds ids only, never a value"]
    F9["F9 Owner-lane telling (2026-11-28)<br/>an Owner-lane task that can start and has no linked request: the Bot that added it is told to file it itself (Owner's language), every 60 min until a request is linked (including answered requests whose tasks are still open);<br/>the module writes no card; a request its first version filed is cancelled (作り直します). Section 5b"]
  end
  subgraph LAT["Lattice module (Flora) — unchanged contract + R3"]
    LPORT["public port<br/>owner-task: add / start / done / retire / note / find / phase close-unaudited (own approval-k plans only)"]
    LCHART["charts (Snow White's store)"]
  end
  subgraph MSG["BellTeam message delivery (Kiro, execution) — unchanged"]
    SEND["messenger.sendmessage — the public send path, as the sendmessage tool and Lattice notices use it"]
    SEAT["the asking seat: inserted into a running turn, wakes a stopped seat, every harness, local or Mac route"]
  end
  subgraph APPS["Apps (Rapi / Anis / Neon / Web)"]
    SB["left menu entry + badge"]
    SCR["決裁箱 screen"]
    LATSCR["工程表 詳細: 「決裁を開く」"]
  end
  F7 --> F1 & F2
  F1 -->|"HTTP (R1)"| ABAPI
  F2 -->|"HTTP (R1)"| ABAPI
  ABAPI -->|"events"| F1
  ABAPI -.->|"after an answer: delivers to the AI"| ABDEL
  F1 --> F3
  F3 <--> F4
  F3 -->|"task actions"| LPORT --> LCHART
  F3 --> F5
  F1 --> F5
  F2 <-- "answer, then link update" --> F3
  F6 -->|"/me (R1)"| ABAPI
  F7 --> F6
  F6 -.->|"gate"| F1 & F2 & F3 & F5
  F5 -->|"JSON + SSE"| SB & SCR
  F5 -->|"link lookup: link, 404 for no link, 503 if temporarily unavailable"| LATSCR
  F1 --> F8
  F8 -->|"POST /v1/decisions/{id}/carry: claim, delivered, failed"| ABAPI
  F8 -->|"effect seat.message (parent, from scheduler)"| SEND --> SEAT
  F8 -.->|"delivery word → view: 'delivered'"| F5
  LCHART -->|"facade.charts / facade.chart: Owner-lane cards that can start, with addedBy (read)"| F9
  F9 <--> F4
  F9 -->|"facade.link (L18 then skips the card)"| LPORT
  F3 -->|"L3 attached cancel: facade.unlink (R8)"| LPORT
  F9 -->|"O7: a deferred row's card is startable → F3 runs L11"| F3
  F10 --> F4
  F11 -->|"POST /v1/decisions {input_mode:'secret'} · cancel · secret/take (R10)"| ABAPI
  SECP["usage secret requests (Mika): facade.secretRequests<br/>watchLifecycle / pending / submit / cancel"] -->|"parent effects secrets.sync / submit / cancel (R11, Molly)"| F11
  F10 -->|"HTTP read (R1)"| ABAPI
  LWA["Lattice module wait-alerts (Flora, L28)"] -->|"R9: root openCards {tasks}"| F10
  F9 -->|"parent effect seat.message → messenger.sendmessage (from scheduler) to the adder Bot"| SEND
  F9 -->|"parent effect decisions.cancel (P1): first-version requests only"| P1["P1 Decision port (body, decision-port.md)<br/>backend: the host's public Approval Box client (Kiro)"]
```

Connections that must also appear in the other products' diagrams (same diff as the code): Approval Box `docs/architecture` (a new reader: the extension, via the public API row of R1, including `/me` for the entitlement); Lattice module `docs/architecture/modules/lattice/` (a new caller of the owner-task facade, R3, and the apps' `by-task` lookup); usage/billing docs (state that the extension entitlement is Approval Box's own subscription and is not in the BellTeam subscription verdict, R4); the Apple/Windows/Linux/Web module docs (new screen and entry).

## 4. Data-flow diagram

```mermaid
flowchart TD
  AI["AI (requester Bot)"] -- "D1 request_decision (existing path, unchanged)" --> ABS[("Approval Box store<br/>(Nayuta; decisions live here only)")]
  ABS -- "D2 decision.created / updated / deleted (SSE)" --> RD["F1 reader"]
  RD -- "D3 decision (read on demand, not stored)" --> LE["F3 link engine"]
  LE -- "D4 find/create/start/done/retire/note, then close the own plan's phase (ids + short Japanese text)" --> LP["Lattice module port → chart"]
  LE <-- "D5 link rows (ids, state, handled version)" --> LR[("F4 link record<br/>/srv/bellteam/state/approval-box-extension/")]
  OWN["Owner on an app"] -- "D6 answer / hold / 指示" --> AC["F5 app contract"]
  AC -- "D7 answer {option_id?, text?, attachment_ids?, version}, Idempotency-Key" --> WR["F2 answer writer"]
  WR -- "D8 POST /decisions/{id}/answer" --> ABS
  ABS -- "D9 delivery to the AI (Approval Box's own; not while the answer is held for BellTeam)" --> AI
  WR -- "D10 answered" --> LE
  RD -- "D11 list/one (view model: decision + link + task state)" --> AC
  LP -- "D12 task state of the linked task (read)" --> AC
  AC -- "D13 summary (pending, urgent, held) + list + SSE" --> APP["menu badge, 決裁箱 screen, 工程表 詳細"]
  CARD["Lattice charts: Owner-lane cards that can start (ready / in-progress), addedBy"] -- "D15 verified chart: plan/task, title, state, addedBy; failed read: retry on the next scan" --> OL["F9 telling"]
  OL -- "D16 one message to the adder Bot: file the request yourself, in the Owner's language (seat.message)" --> SEATBOT["the adder Bot's seat"]
  SEATBOT -- "D17 request_decision with session_label 'Lattice <project> <plan>/<task>' (the Bot's own Approval Box)" --> ABS
  OL <-- "D18 told record (owner-told.json: ids, time, count) and link rows, including answered requests and filed:true rows to cancel" --> LR
  LE -- "D19 L3 attached cancel: unlink {project, plan, task} (ids only)" --> LP
  LR -- "D20 deferred row (ids; the answer is NOT stored)" --> LE
  ABS -- "D21 the answered decision re-read when L11 closes the task" --> LE
  WA["Lattice wait-alerts (Flora)"] -- "D22 openCards {tasks:[{projectId,plan,taskId}]} → {results:{"<projectId>/<plan>/<taskId>": open|deferred|none|unknown}}" --> OC["F10 open-card read"]
  OC <-- "D23 link rows + one decision read each" --> LR
  SRQ["usage secret requests (Mika)"] -- "D24 secrets.sync {after} → pending requests + settled events (id, label, message, status; never a value)" --> MIR["F11 secret mirror"]
  MIR -- "D25 POST /v1/decisions {input_mode:'secret', title, context, source} (no secret)" --> ABS
  ABS -- "D26 decision.updated: answered, secret_submitted:true (SSE, no secret)" --> MIR
  MIR -- "D27 POST /v1/decisions/{id}/secret/take → {secret} once (memory only, never stored or logged)" --> ABS
  MIR -- "D28 secrets.submit {id, value} / secrets.cancel {id} (Owner act)" --> SRQ
  MIR <-- "D29 secret-mirror.json: requestId ↔ decisionId + state (ids only)" --> LR
  ABAPI2["Approval Box /me (via F7)"] -- "D14 plan state → entitled yes/no (F6, R4)" --> AC
```

What is stored where (the answer to "does the extension copy decisions": no):

| Data | Home | Extension copy |
| --- | --- | --- |
| Title, context, options, answer, status, delivery, history | Approval Box | none persisted. Read on demand; the app view model lives in memory for the length of a request or a stream |
| Task rows, edges, who waits | Lattice (charts) | none. Task state is read through the port when a screen needs it |
| decisionId ↔ project/plan/task, link state, last handled `version`, per-chain bookkeeping | extension (F4) | the **only** thing it owns: ids and state, no decision text |
| Scoped Approval Box session (from the connect flow, expires in 90 days) | where it is kept is R7 (Mika); never in the link record, never printed; read by F7 | held in memory; never printed, never in the link record |
| Entitlement | Approval Box's own subscription (`/me`), contract R4 by Bready | none stored; the last result is kept in memory (5 min) |

## 5. Link rules (the chart side of the Owner's requirement)

Trigger source: F1's event stream (`decision.created | updated | deleted`) plus one catch-up read at start and every reconnect (a list of pending, held and answered decisions), so a missed event heals itself. The SSE read has an idle watchdog: Approval Box sends `: ping` every 25 s, so a stream with no byte for 60 s (`STREAM_IDLE_MS`) is a dead connection; `client.events` throws `APPROVALS_STREAM_IDLE`, the core logs `stream_error`, reconnects with `Last-Event-ID` (the server replays later events for 1 day) and reads the list once more. When the child leaves (dispatcher `exit`, or parent `disconnect`) `core.release()` aborts the stream, wakes the backoff sleep and ends the pairing long poll, so nothing keeps the process alive and no later root reopens them; a quiesce followed by resume keeps the stream (Body shutdown A3). The catch-up also runs every 5 minutes; how far it reads the answered list is in [Catch-up depth](#catch-up-depth). Only plan naming is deterministic here. The plan key is derived from the decision id (`approval-<lowercased decision id>`, one task `decide`; Lattice 0.119.0, Snow White 2026-12-05; older `approval-box/dec-*` tasks keep working by their stored plan and task), so a replay finds the same plan (`final_on_existing_plan` reads as already made).

### Catch-up depth

Every catch-up reads the pending and held list and the first page of the answered list. The answered list is ordered by `updated_at`, newest first (Approval Box `docs/api.md`), and `answered_at` is never later than `updated_at`.

- **Full**: every page. Owed by a new child, a new session and a stream gap. It stays owed until one pass reads the last page.
- **Recent**: the 5-minute pass when no full read is owed. It does not follow `next_cursor` once the last item of a page has `updated_at` older than the relay window (24 h). An item without `updated_at` does not stop it. An unbooked answer inside the window is queued for the relay whichever page it is on, and one older than the window is never queued as new. Older answers (history recovery, L8) are picked up by the next full read.

| State | Event | Next state |
|---|---|---|
| full owed | pass reads the last page | recent |
| full owed | a page fails, or the pass throws | full owed (retried by the next pass, at most 5 minutes later) |
| full owed | stream gap or new session during the pass | full owed |
| recent | 5 minutes pass | recent (stops at the relay window) |
| recent | stream gap or new session | full owed |
| any | child restart | full owed (memory only) |

| # | When (Approval Box says) | Chart action (through the Lattice port, actor = the Owner seat, lane `approval-box`; lane `owner` is no longer used for new tasks) | Link record |
| --- | --- | --- | --- |
| L1 | a decision is `pending`, has no link, and is BellTeam's (its requester is a BellTeam Bot, R2; or L8 applies) | `facade.link` first (R3: so the Lattice hand-over cannot hand the card over between add and link), then find the target chart and plan (rule T below); make ONE plan `approval-<id>` with ONE task `decide` through `plan backchain --json` with a final-only `lattice.plan_draft.v1` (goal + final, `steps: []`), lane `approval-box`, title = the decision title (Japanese, as the Owner reads it), design memo = what is decided and which decision (short), not the whole context; connect it as a predecessor of the task that waits for it (rule W below) | `linked` |
| L2 | `answered` (answer `option_id` or `text`) | `start` unless in progress, then `done` with evidence = the Owner's answer label and time (Japanese). The waiting task becomes startable; the Lattice module's existing notices wake its lane. A task that **cannot start** (`pending` / `blocked`: a predecessor is open; Lattice refuses `start`): only a `note` with the answer and 「着手できる前に答えられました」; the row becomes `deferred` (not `answered`) and **L11 closes the task as soon as it can start** (2026-11-28: `start` failed every tick for ever; 2026-12-14: the row was then `answered` with nothing left to close the task, so the wait stood for ever)  **Exception, attached task (L8/L10) only** (2026-12-05, K-SRM9U2: a 「まだ止めておく」 answer closed a hold): when the answer is free text alone (no option), or an option whose id is `hold`, `wait`, `later` or `not-yet` (no prose is read), only a `note` with the answer and 「待ちの答えのため、工程は開いたままです」; the task stays open and its filer closes or retracts it (the answer reaches the filer by F8). A filer that wants a not-yet choice uses one of those ids; any other option is a go and closes the task, with or without a comment (the note reads 「option / comment」) | `answered`, or `deferred` when the task cannot start yet (L11) |
| L3 | `cancelled` by the AI | `dec-*` task (made by L1): `retire` with reason = the AI's cancel reason, or its Japanese gist. An **attached** task (L8: it existed before the request): no chart action, the task stays (a withdrawn request is not the end of the work; 2026-11-28, O6), but its **Lattice mark is removed**: `facade.unlink` (R8) clears the card's `linked` record in Lattice's owner-decisions record, so no card is left marked as driven by a request that no longer exists (2026-12-14: a cancelled request left the mark and the card waited for ever, nobody asked). After the unlink **nobody is told by the extension** (Owner 2026-12-14: 「自分で取り下げてるんだから通知いらない」): the `closed` attached row keeps O1 quiet for the card; a card left without a request is caught by Lattice's wait-alerts (R9, `abx:<hash>`, 15-min grace). Another live request on the same task keeps the mark (no unlink) | `closed` |
| L4 | `amended` (version moves, status still pending) | `note` on the task: 「内容が直されました（直した項目）」. The title is not rewritten (Lattice has no rename; the screen reads the live title from Approval Box) | `linked` (version updated) |
| L5 | `held` / unheld | no chart change. The task stays; the screen shows 保留 from Approval Box. (A held decision is not a stop: it waits on the Owner's choice to return it) | `linked` |
| L6 | a task is `done` or `retired` on the chart while the decision is still pending (someone closed it by hand) | do NOT cancel the decision (the AI owns it); show the mismatch on the card: 「工程はすでに済みです」, and offer nothing destructive | `diverged` (shown, self-heals when the decision ends) |
| L7 | a new decision from the **same session** (same `session_label`) arrives while the chain's previous decision task is `done` and its successors are not finished | insert instead of append: add the new task **after** the previous decision task and **before** the successors (the successors now wait for it). This is Lattice's ordinary revision, nothing special | `linked` |
| L8 | a decision whose `session_label` already names a task (`Lattice <project> <plan>/<task>`, the convention the Lattice module hand-over uses today) | do not create a task; attach the decision to that existing `approval-box`-lane task (a card in any other lane, `owner` included, is not attached) and drive it with L2/L3. If an answer is found before a link exists: **live path** (the decision's event or first read, so an Owner who answers within one scan, 2026-12-13 K-AP9B4J, is not lost): an answer that resolves the wait is attached and closed in the same pass by L2 (`link`, then `start`+`done`, or only a note if the task cannot start) and the row is written as `answered`; an answer that keeps the wait open only registers the attachment. Exact label means the label as filed (`source.work_label`): `session_label` carries the requester name in front. **History recovery** (an old answered decision listed after a restart): only an answer that keeps the wait open, with the exact task label and an open Owner-lane task, and without a task note or a replay of the answer to the seat; a resolving answer found only there is never replayed onto a task. **Missed live answer** (2026-12-19, K-ASRN6V: filed and answered within 20 s, the relay was booked, the link never landed and no later pass retried it): a catch-up treats an exact-label answer made after the ledger began and within the relay window (24 h) as live, even when the relay already booked it, so the same L8 live path closes the task; older answers stay history | `linked (attached)` or `answered (attached)` on recovery |

| L9 | a decision from **outside BellTeam** (requester not a BellTeam Bot, or unknown) | **no chart action at all** (no task, no note, no link row). It is still read, listed, counted, answered and held exactly like any other. Shown with the 外部から badge and 「工程表とはつながっていません」 (neutral, not an error) | none |
| L10 | an external decision whose `session_label` names a BellTeam chart task (L8's form) | treated as L8: attach, drive with L2/L3; shown as a normal linked decision (still with 外部から if its requester is not a BellTeam Bot) | `linked (attached)` |
| L11 | a link row is `deferred` (L2: the answer came while the task could not start) and the task is now startable (`ready` / `in-progress`: its last open 前工程 or 接続 closed) | re-read the answered decision from Approval Box (the row keeps ids only, never the answer), then do L2's closing steps: `start` unless in progress, `done` with the answer's label and time. An answer that keeps the wait open (hold / free text) never becomes `deferred`. Task already `done` / `retired` or gone: the row is `answered`, nothing is written. Task still not startable: nothing is written, the row stays `deferred` (no repeated note). The trigger is O7 (the F9 scan already reads every chart) and the catch-up after a restart; the answer's delivery to the AI (F8) is independent and was already sent at the answer | `answered` |
| L12 | a row of the extension's own plan `approval-k-<id>` (not attached) is `answered` or `closed` and `phaseClosed` is not set | after L2/L3 have finished the one task `decide`, the plan's only phase `main` is `gate_ready` (Lattice 0.129.0: every task done or retired), which every sweep reports as `audit_pending` for ever (F10c, audit 2026-12-16: 6 plans stayed open). Run once, **outside the L20 batch**: `todo phase close-unaudited --plan <plan> --phase main --reason 「決裁が解決したため」` (the CLI refuses an operation context for a phase command, so there is no operationId/receipt; the call is idempotent by state). Exit 0, or a CLI refusal (exit non-zero: phase already closed or not `gate_ready`; nothing to retry) sets `phaseClosed` on the row; an unavailable Lattice (no answer) leaves it unset and the next tick retries. Attached tasks and `approval-box/dec-*` tasks are never touched (their phase is not ours) | row `phaseClosed: true` |

**Owner's binding rule (2026-11-15, 「ベルチーム以外の決裁来るはずだ。…非表示にするようなことはするな」)**: Approval Box is a system of its own, so the Owner's list holds decisions from other teams' Bots, terminal seats, Mac-side agents and other products. The extension **never hides one**: visibility does not depend on the link, the requester, or the origin. Origin only changes how a card is drawn (face and name for a BellTeam member; a tool tile and the session name for anyone else) and whether a chart task exists. The only control over the list is the 出どころ filter (すべて / BellTeam / 外部), default すべて, and while it narrows the list a line always says how many are hidden and offers すべてを見る. The menu badge and the summary count **all** pending decisions regardless of the filter.

Rule T (target chart, BellTeam decisions only): L8 names it. Otherwise the chart whose creator is the requester Bot (`facade.charts()` row `createdBy`), otherwise the coordinator chart (today `bellteam`, Trony). Plan: one plan per chart, `approval-box` (created once by the module through the port), phase `decisions`.
L7 mechanics with the confined door (R3): the new plan `approval-<new>` (as in L1; no edge to the answered one), then `todo predecessor add --plan <waiter plan> --task <waiter> --after approval-<new>/decide` (one end is a decision task, which the door allows), then optionally `todo predecessor remove` with the old `--after <previous plan>/<previous task>` for the same waiter. Edges are read from `facade.chart` (`edges`), split at the first `/`.
Rule W (who waits): L8 names the waiting task; the successors of the previous decision task in L7 are known from the chart. A decision with no known waiter still becomes a task (the Owner must see it on the chart); it simply has no successor edge.

Relation to the Lattice module's existing Owner-wait hand-over (L18/L19, Flora; its lane is `approval-box` after a189): with the extension entitled, a card that has a link row is **skipped** by the hand-over (the hourly reminder was removed, Lattice a211) (the extension already drives it); without the extension everything stays as today. The hand-over's "creator Bot files one plain-Japanese request" stays the way decisions get filed; only the manual "record the answer on the chart" step disappears. This needs one lookup from Flora (R3).

The extension never edits or cancels a decision an AI filed (the AI side keeps those; the API gives apps only answer/hold/unhold). The one exception is the withdrawal of the machine-written requests of its first Owner-lane version (section 5b): it cancels only those (section 5b O4). It never retries an answer that has an unknown outcome; it re-reads the decision instead (Idempotency-Key makes a resend harmless).

## 5b. Owner-lane cards: the Bot that made the task files the request (Owner 2026-11-28)

Owner 2026-11-28: 「Lattice工程表に、俺のタスクを載せられるのは良いんだけど、その場合必ず決裁箱に出すように改良してください。決裁箱に出さない俺のタスクなんてあり得ない。」, after the first version wrote the cards itself: 「機械が出すんじゃなくて工程作ったやつが真面目に俺にお願いしろ。そして俺は日本語だ。言語設定に従え。」, and 「決裁箱を導入してないユーザーは、決裁箱に出せないからそのままだがね。」

**This module never writes an Approval Box card for a chart task.** A machine-written title and background (the English chart title, a generic line) cannot say what the Owner is to do, where, why and what waits on it; only the Bot that made the task knows. The module tells that Bot, and keeps telling it until a request is linked.

| # | When | Action | Record |
| --- | --- | --- | --- |
| O1 | each scan (60 s) of F9 (cold charts are read ahead, 3 at a time, through the facade's parallel reads; the 20 s scan budget still defers the rest to the next tick), with a connected and entitled Approval Box: a card of any chart (`facade.charts` then `facade.chart`) whose lane is the Owner lane (`approval-box` or `決裁箱`, matched case-insensitively as Lattice resolves it; the retired `owner` / `指揮官` are not told, as L8 never attached them), whose state is `ready` or `in-progress` (it can start: a task behind an open predecessor is not told), with no linked, deferred, diverged or attached answered row for its `plan/task` and no told record younger than 60 min | **tell the adder**: one message through the parent effect `seat.message` (the public send path, from `scheduler`) to `card.addedBy`; `addedBy` null or no longer a roster Bot: the chart's creator (`createdBy`); neither: nobody is told. At the first telling the card is registered with `facade.link`, so Lattice's own hand-over (L18) does not also ask the creator. The message (English, between Bots) says: you added this Owner-lane task and it can start; file ONE Approval Box request yourself with `session_label` `Lattice <project> <plan>/<task>`; write it for the Owner in the user's language (the language line in the Owner information): the title says in one sentence what he is to do; the background says where (which screen or device), why, and what waits on it; each option says what happens after it; no chart text in another language and no task ids on the card; the module closes the task when he answers | `owner-told.json`: `{<project>/<plan>/<task>: {toldAt, count, to}}` | A scan reads only charts whose epoch/version moved; after a child start the cache is cold, so one tick reads uncached charts until `scanBudgetMs` (20 s) is spent, the rest are treated as unread (their told records and rows are kept) and the next tick continues after the queued decisions were served. Before this budget one cold pass held a single tick for about 14 min on 2026-12-12 (no link and no relay for every decision meanwhile).
| O6 | an attached request (a Bot filed it, link row `linked`, not `filed: true`) that is **still open** (Approval Box says `pending` or `held`; an answered or cancelled request is never withdrawn) and whose Owner-lane card stops being startable (a 前工程 reopened or a 接続 opened: the card is no longer `ready` / `in-progress`, and is not done or retired) | **tell the filer to withdraw it**: one message to the same adder (`addedBy`, else the chart's creator) to `cancel_decision` that request (the decision id is named) and to file again when the task can start; at most once per 60 min per card (record key `withdraw:<project>/<plan>/<task>`). The module cancels no request of an AI itself. When the request is cancelled, L3 closes the link row and does **not** retire an attached task (only a `dec-*` task made by L1 is retired by a cancel); the task stays on the chart and O1 tells again when it can start | told record `withdraw:…`, then row `closed` |
| O7 | each scan of F9: a link row `deferred` (L11) whose card is startable (`ready` / `in-progress`) | mark the decision dirty so F3 runs L11 in the same tick; a card still pending / blocked, or a chart read that failed, changes nothing (retry next scan; unknown is never a reason to close) | row `answered` |
| O8 | the open-card read (R9): another module asks, for chart tasks, whether an Approval Box request is open for each | answer from the link rows and one Approval Box read per distinct decision: `open` (linked or diverged row, decision `pending` / `held`), `deferred` (row `deferred`: answered, the extension closes the task itself when it can start), `none` (no row, or its decision is cancelled / answered with the task still open and not deferred), `unknown` (Approval Box not connected, not entitled, or the read failed: **never** `none`). Reads only; writes nothing | no row change |
| O2 | an AI files a request with that label | L8/L10 attach it to the Owner-lane task and process answers under L2. A free-text or hold answer leaves the task open, and the attachment continues to suppress filing reminders. The told record is dropped | link row `linked (attached)` or `answered (attached)` |
| O3 | the card is gone, done, retired, or no longer can start (a predecessor reopened) | the told record is dropped; nothing is told | record removed |
| O4 | a link row with `filed: true` (a request the first version of this module wrote on 2026-11-28 10:59-11:01 JST) | `decisions.cancel` through P1 with the reason 作り直します, then the row is dropped (P1 unavailable: it stays for the next scan; refused or gone: dropped) | row removed |
| O5 | the Owner has no connected, entitled Approval Box, or the extension is off or absent | nothing is told, nothing is written; the card stays on the chart and L18 behaves as today | none |

The Owner's rule (11:1x JST): 「俺の工程に着手可能になった時にしてくれない？未来の工程まで決裁箱に上げてきてるでしょ。」 A request exists only while its task can start: O1 tells only for `ready` / `in-progress` (Lattice's own word: every 前工程 done, no open 接続), never earlier; O6 withdraws it when that stops being true.

Telling is bounded: at most 5 messages per scan, in chart order; the same card at most once per 60 min (`shortcut: fixed 60 min, when the Owner wants another interval, make it a setting`). This module reads no language setting and names no language: the message points to the language line in the Owner information (contract: `docs/architecture/owner-language.md`).

**Gemini Web recipients (Owner 2026-12-17 14:20 JST).** A Gemini Web seat must never be sent tool or command syntax. When the told Bot's `harness` is `gemini-web`, the O1 and O6 messages are written in pure natural language: no tool names (`request_decision`, `cancel_decision`, `list_my_decisions`, the lattice tool), no backticks, no command lines; the request label is quoted in plain words. The harness comes from `members.list`, whose items are `{id, name, harness?}` (the parent effect `members.list`, owned by the runtime module (Molly), adds `harness` only when the Bot has one; this module's protocol check allows it as optional; until the parent sends it the usual message is used). Recipient harness unknown: the usual message. Port: `owner-lane.mjs` `tellMessage` / `withdrawMessage` take `harness`; `core.mjs` passes the roster entry's harness of the target.

## 6. State it owns

`/srv/bellteam/state/approval-box-extension/` (server uid, same family as `lattice-module/`; BellTeam state dir, not a Bot project). One file `links.json`, written atomically (temp + rename) after every step of the action list is proven in `core.mjs#link_`; the steps in flight live in `ops.json` (see [L20 recovery](#l20-recovery)). Row: `{decisionId, projectId, plan, taskId, state: linked|deferred|answered|closed|diverged, attached: bool, filed?: true (written by the first Owner-lane version; withdrawn by O4), sessionLabelRef, handledVersion, updatedAt}`. No titles, no contexts, no answers. Terminal rows expire after 30 days. An attached answered row for an open task is kept across restarts, and expires after 30 days once a verified chart read confirms the task has ended or disappeared. If the chart read fails, keep its previously recorded links and reminder times and retry the chart on the next scan (`shortcut: fixed age, when the Owner wants an audit trail, keep in the chart evidence instead`).

A second file `owner-told.json` (same folder, same atomic write) keeps the Owner-lane telling (section 5b O1): `{version: 1, items: {"<project>/<plan>/<task>": {toldAt, count, to}}}`, ids and times only; an O1 item is dropped when its card is gone, ended, can no longer start, or has a link row; an O6 item (`withdraw:` key) when the card is startable again, ended, or its link row is gone.

A third file `diag.json` (same folder, same atomic write, at most one write per 10 s) keeps the last 100 notable engine facts: `gate` (entitlement changes), `stream_open` / `stream_end` / `stream_error`, `catch_up`, `claim` (with `lagMs`), `id_failed` (id, code, ms; once per id and code per 5 min), `members_failed`, `owner_scan` (charts, read, deferred, ms from scan start, readMsMax, readMsAvg of the chart reads started in that scan; only when slow or deferred), `owner_scan_failed`, `summary_failed`, `refresh_slow` (>= 10 s) and `refresh_failed`. Ids, codes, counts and times only, no text. It exists because the child's stderr does not reach the Body log; read it first when the engine looks idle.

Link record state machine (self-exits are the retries):

```mermaid
stateDiagram-v2
  [*] --> New: pending decision seen, no row
  New --> Linked: L1/L8 task created or attached (idempotent)
  New --> Answered: L8 live path: an exact-label answer closes the task in the same pass; recovery path: only an answer that keeps the task open is registered; catch-up: an unlinked exact-label answer inside the relay window is live again
  New --> New: chart read fails or is unverified (retry the link next tick)
  Linked --> Answered: answered → start + done, or note only for an answer that keeps the wait open
  Linked --> Deferred: answered while the task cannot start (pending / blocked): one note (L2)
  Deferred --> Answered: the task is startable → re-read the answer, start + done (L11, O7); or the task ended / is gone
  Deferred --> Deferred: task still not startable, or chart read failed (nothing written, retry next scan)
  Linked --> Closed: cancelled → retire (own dec-* task) or unlink the Lattice mark (attached task, L3, R8)
  Linked --> Diverged: task ended while decision pending (L6)
  Diverged --> Answered: decision answered
  Diverged --> Closed: decision cancelled
  Answered --> Answered: chart read fails (keep attachment and retry the scan)
  Answered --> Answered: L12 own approval-k plan's phase closed (phaseClosed), retried while the CLI is unavailable
  Closed --> Closed: L12 same close after a cancel
  Answered --> [*]: after 30 days, a verified read confirms the attached task ended or disappeared
  Closed --> [*]: row removed after 30 days
  Linked --> Linked: done uncertain, reconcile while the decision stays answered
  Linked --> [*]: filed: true rows are cancelled and dropped (O4)
  Linked --> Closed: attached request cancelled by its filer after O6 (the task is not retired)
```

## 7. Entry points the extension uses (public only)

| Need | Entry | Status |
| --- | --- | --- |
| List pending/held, one decision, answer, hold, unhold, event stream | Approval Box `docs/api.md` `/v1` decisions + `/events` (v0.22) | exists, but its auth is the Apple/Google **login session** of the user, not a BellTeam-held credential → **R1** |
| One credential for BellTeam to hold | `connection export` (`approval-box.connection.v1`) and `connector /v1` are scoped to one connection (a requester), Nayuta: a cross-connection read was declined as a privilege choice | not enough alone → **R1** |
| Chart read/write | Lattice module seat tool and the app contract `/api/lattice/*` (read) | read exists; owner-actor write of one task and the lookup → **R3** |
| Answer relay claim and report (F8, section 13) | Approval Box `POST /v1/decisions/{id}/carry`, client `bellteam` session | built (server: `kitepon/approval-box@b139579:docs/architecture/answer-delivery-once.md`) |
| Entitlement | Approval Box `GET /me` through the credential F7 holds (`plan` trial/active/expired, `expires_at`, `store`, `billing`; api.md v0.37); mapping and cache rules are Bready's contract [entitlement-read-r4-20261115.md](/srv/bellteam/bots/bot-823b56e9/docs/entitlement-read-r4-20261115.md) | `/me` joins the Owner-credential allowlist with R1 (design only, not on main yet) |

## 8. Requests to other owners (each one result expected; none started before the Owner accepts the design)

| # | To | Request | Why it is theirs |
| --- | --- | --- | --- |
| R1 | Nayuta | **CHANGED 2026-11-15 by the Owner (「BellTeamを決裁箱のクライアントとして追加するだけ」; he rejected grant-and-paste): instead of the `kot_` credential, a registered client `bellteam`: the user signs in and consents once on a hosted Approval Box page and the extension receives a SCOPED session with the same allowlist. **Trony 2026-11-15: no redirect to the user's server** (BellTeam is self-hosted, mostly on a LAN address with no public host, so a redirect URI allowlist cannot serve customers; `bellteam.kitepon.dev` is one test target only), so the flow is device-authorization style: the child asks Approval Box for a request code, the app opens the hosted consent page with the code already in the URL (no paste, no typing), the Owner signs in and consents, and the child polls Approval Box until the session is granted, denied or the request expires. **ON MAIN (924d4f6) AND DEPLOYED (API v0.38), contract `/srv/bellteam/bots/bot-4366a50b/repos/approval-box/docs/bellteam-client.md`**: start `POST /connector/v1/pairing {device_name, client:"bellteam"}` (no auth) → `{pairing_id, code, qr_url, poll_secret, expires_at (15 min)}`; open `qr_url` in the user's browser; the user signs in and consents on the Web `/pair` page; the child long-polls `GET /connector/v1/pairing/{id}` with `X-Poll-Secret` (~25 s) → `waiting\|claimed\|delivered\|rejected\|expired`; `claimed` carries `{session, expires_at}` once; the session is a Bearer on `/v1` with the allowlist above; **sliding 90 days** (use renews it; unused for 90 days → 401); the user removes it in Approval Box's connection list (`kind:"client"`) → 401 and `/events` closes within 25 s. Not done on Nayuta's side: connector npm release (`requester_bot_id`), native apps approving. the session expires after 90 days (401 → 決裁箱につなぐ again); `source.requester_bot_id` stays; start/redeem calls come in Nayuta's ONE message when they are on main, nothing merged yet. The text below is the earlier `kot_` form; the allowlist and requester facts still hold.** Earlier: **PROPOSED by Nayuta, ACCEPTED by Delta 2026-11-15** (`docs/owner-credential.md`, api.md v0.38, branch `feat/owner-credential-20261115`, not on main yet): a new bearer class on `/v1`, `Authorization: Bearer kot_…`, granted by the signed-in Owner, valid until revoked, sees every decision of the account (BellTeam and non-BellTeam alike), rejected on `/connector/v1` and `/mcp`. Allowlist: `GET /v1/decisions`, `GET /v1/decisions/{id}`, `POST …/answer`, `POST …/hold`, `…/unhold`, `GET …/attachments/{aid}`, `GET /v1/events` (SSE), `GET /v1/me`. Requester: existing `source.requester` (name) + `source.client` + `session_label`, and the new optional `source.requester_bot_id` (display only). (superseded: no pasting; F7 runs the connect flow and holds the session) | decisions and credentials are Approval Box's facts |
| R2 | Nayuta | **ANSWERED by R1**: `source.requester_bot_id` is additive and optional; `session_label` stays server-built (`requester / work_label`). Delta classifies the origin from it (contract file, "How origin.kind is decided"); before the connector release that sends the id, an exact roster-name match of `source.requester` is used for BellTeam decisions (`basis:"name"`) | convention used by L8 and by the Lattice hand-over today |
| R3 | Flora | **AGREED by Delta 2026-11-15, as CORRECTED by Flora** (the Owner seat id is a named protection, README L17 of the Lattice module: `LATTICE_SEAT_ID=owner` is reachable only from the unblock route): one confined door `facade.ownerTask({projectId, args, input?})`, actor = the literal `owner` set by the child (the extension passes no `from`). Allowed only: `plan create` with plan_key `approval-box` and tasks `dec-*` in lane `approval-box`; `todo add --plan approval-box --task dec-* --lane approval-box` (+ `--after/--before/--phase/--title/--design-memo/--reason`); `todo start|done|retire|note|retract` on `approval-box/dec-*` or on a task registered with `link` (L8); `todo predecessor add|remove --plan P --task T --after <plan>/<task>` when one end is such a task (same chart only; never `--from-project`; Lattice 0.104.0 canonical verb, the old `dependency connect|disconnect` is only an alias that Flora drops later). Else `LATTICE_OWNER_TASK_REFUSED` (403, nothing runs). `facade.link({projectId, plan, taskId})` → `{schema:'bellteam.lattice-link.v1', …, linked:true}` marks the card decision-driven (her hand-over skips it) and registers a non-`dec-*` task for the writes above; idempotent, no unlink; called **before** `todo add` (L1) and on attach (L8); refuses an existing card whose lane is not `approval-box`. Reads: `facade.chart(projectId)` → `cards` and `edges [{from, to, waiting}]` (ids `<plan>/<task>`; another chart: `<project>:<plan>/<task>`; finished leaf cards stay with `archived:true`), `facade.charts()` → `projectId, name, createdBy, coordinator`. A write waits at most 50 s in the facade queue, so an answer never waits on it (rule in section 9). Card-detail hook `GET /api/approvals/by-task?project&plan&task` (200 `{decisionId,status,title}`, any failure → no block). How my child reaches the facade is R5 with Molly | the chart is Lattice's; the module is the only door |
| R4 | Bready | **AGREED by Delta 2026-11-15** (Bready's proposal, `/me` fields from Nayuta, api.md v0.37): the entitlement is Approval Box's own subscription (Apple IAP, scope = the Approval Box account), not a BellTeam billing call. One in-process function in F6 reads `/me` through F7's credential and returns `{product, entitled, state: paid|trial|expired|revoked|none|unknown, validUntil, store, checkedAt}` (this row's older wording about trial is superseded by decision (d)); the gate reads only `entitled`; **Owner decision (d), 2026-11-15: the extension is usable exactly when Approval Box is usable for that account, so trial and billing-off are entitled** (state `trial` / `paid`); only expired, revoked and none are not; unknown = keep last known, never lock; cache 5 min (negative 1 min). An existing Approval Box subscriber is entitled with no second charge; a BellTeam-only user subscribes in Approval Box's app (the not-entitled view says so; no purchase code in BellTeam; the menu entry stays visible so the view can explain) | billing facts are Bready's |
| R8 | Flora | **PROPOSED by Delta 2026-12-14** (orphan-wait fix, plan approval-box-orphan-wait-fix-20261214): `facade.unlink({projectId, plan, taskId})` → `{schema:'bellteam.lattice-unlink.v1', projectId, plan, taskId, linked:false}`, the inverse of `link`: removes the `{status:'linked'}` record of that card from `owner-decisions.json` (nothing else: a record of any other status, an unknown card or a card already unlinked is a no-op and still answers `linked:false`); idempotent; same `shared` write lane and 50 s facade wait as `link`; no Owner-wait-lane check (a card that moved lanes must still be unlinkable). Called by L3 only, for an attached task whose request was cancelled; the extension then no longer drives that card. Required outcome, how is Flora's: while the extension is entitled, Lattice sends **no** hand-over message to the chart creator for that card (F9 O1 tells the adder alone; after the telling, the extension's `link` marks it again) | the L18 record is Lattice's |
| R9 | Flora, Molly | **PROPOSED by Delta 2026-12-14**: the open-card read (O8). Contract (the extension's side, public): child root `openCards {tasks: [{projectId, plan, taskId}]}` (at most 100) → `{results: {"<projectId>/<plan>/<taskId>": 'open'|'deferred'|'none'|'unknown'}}` (one batch, as approved in Trony's review 2026-12-14); `unknown` for every item when Approval Box is unreachable; when the extension is absent or off the call fails and the caller treats that as `unknown`; not entitled or not connected answers `unknown` for every task, never `none`. Consumer (Flora, L28 wait-alerts): for each Owner-lane (`approval-box` / `決裁箱`) task that is not done and that something waits on, ask once per nudge tick; `none` on two ticks in a row = an orphan wait: tell the chart owner like a broken wait (the card has no request: file one with `session_label` `Lattice <project> <plan>/<task>`, or close the task); `open` / `deferred` / `unknown` = no alert. Without the extension, Flora's own L18 record is her source, as today. Wiring (Molly): the `openCards` root is added to the parent facade (`approval-box-parent-facade.mjs`, Molly) and the `lattice.unlink` effect to the parent effects (`approval-box-parent-effects.mjs`, Molly) calling Flora's `facade.unlink` (R8); the Lattice child reaches `openCards` through the parent; the two children never call each other | the open-card fact is the extension's (link rows + Approval Box); the alert is Lattice's |
| R7 | Mika | **AGREED by Delta 2026-11-15** (Mika's ruling `/srv/bellteam/bots/bot-203444ca/docs/abx-session-secret-r7-20261115.md`, origin/main b4995ff5): the session is a usage secret, scope `{terminalId:'approval-box-extension', purpose:'approval-box.session'}`. usage gains system-only `secrets.put {scope,value}` (private 0600 record, revision n+1 if present, nothing on any projection or event) and `secrets.erase {scope}` (revokes the handle, deletes value and record, retry-safe); reads use `credentials.current(scope)` + `withResolved`. Three body effects on the module channel, composed by Molly from `usageAssembly.credentials`: `session.put {value}` right after the grant, `session.get` → `{value}`\|null at child start and on 401, `session.erase` on 「つなぎを外す」 and on a 401 a fresh get does not cure; failures reach the child as fixed codes with no value. The value lives in the child's memory only. I store a small JSON string as the value (`{token, expiresAt}`, plus a refresh token if Nayuta offers one) so the screen can say 「◯月◯日まで」; the port does not change. Unlink calls Approval Box's revoke first if it offers one (best effort), then erases; the local erase never waits on the remote. Named protection: secret exposure; self-exit: 401 or unavailable → erase → 決裁箱につなぐ | secrets are the usage module's |
| R5 | Trony / Molly | module packaging: own child process, payload, catalog row, `module.json` (draft in this folder), ownership row in the first PR | module exchange is Molly's |
| R6 | Trony | who builds the Web screen: Flora-style (module owner) or Admi's Web shell | decided by the coordinator |

Nothing here edits Approval Box, Lattice, billing, or an app. R1 (Nayuta, including `/me` on the Owner-credential allowlist) is the only one that blocks code; R3 and R4 are agreed and wait for Flora's facade change; R6 (Web screen) is Admi's, asked by Trony. The design stands without them.

## 9. Failure handling (what each failure shows and how it leaves)

The views are in [screen-spec.md](screen-spec.md#failure-views). Contract level: a failed read keeps the last view dimmed and retries with backoff 1,2,4…30 s forever while open; a failed answer changes nothing and offers the same button again (Idempotency-Key reused); an unknown delivery is shown as such (「届いたか不明」) and never converted to success; a Lattice outage never blocks an answer (the answer goes first, the task follows on the next tick); an Approval Box outage never changes a task; an `unknown` entitlement never locks the screen (R4). None of these is a guard that stops the system: every one exits by the next tick or by an action on the same screen.

## 10. Not in v1 (named so nobody assumes them)

Filing, amending or cancelling decisions from the app (the API gives the apps only answer/hold/unhold, and the AI owns the rest); **uploading** attachments (Approval Box has attachments now, api.md v0.23+, but the Owner credential does not allow upload by design; reading the AI's request images and the answer attachments **is** in v1, read only); desktop push notifications (iPhone/Android keep Approval Box's own push; BellTeam apps update live while open and by the menu badge); more than one Owner account; changing the title of an existing task when a decision is amended (Lattice has no rename; a note is added); statistics beyond today's 2/5 ring.

## 11. Verification plan (minimal, by the diagrams, at implementation)

F1/F2 against a recorded Approval Box fixture (list, answer 200/409/402/503, events replay); F3 rules L1–L8 as a pure table test over (decision event, link row, chart state) → (port action, new row); crash points between "write row" and "port call"; one real round trip on the Owner's own chart once R1–R4 exist; screens by real screenshots from Rapi/Anis/Neon accepted against the mockups.

## 12. The child (step 2, R5 with Molly)

Parent side (process, effects, mount, update): [runtime/approval-box-extension-child.md](../runtime/approval-box-extension-child.md) (Molly). This page owns the child:

| File | Role |
| --- | --- |
| `src/approval-box-extension-protocol.mjs` | protocol v1: roots `summary / list / get / answer / hold / unhold / attachment / byTask / connection / connect / cancelConnect / disconnect / refresh`; effects `lattice.ownerTask / lattice.link / lattice.chart / lattice.charts / members.list / session.get / session.put / session.erase`; validators; wire errors |
| `src/approval-box-extension-ipc.mjs`, `-dispatcher.mjs`, `-entry.mjs` | channel, generation control and entry, the lattice child's shape; reads run beside the one write at a time; `refresh` is a write (it is the engine) |
| `src/approval-box-extension/core.mjs` | F1-F7: gate (connected + entitled, in-process), Approval Box calls, events held by the child (`/v1/events`, ring of 200, backoff 1-30 s forever), the connect poll, the engine tick, `links.json` (temp + rename) |
| `src/approval-box-extension/answer-relay.mjs` | F8 (section 13): the pure plan (who, whether, which message) and the ledger shape; the effect `seat.message` is in the protocol |
| `src/approval-box-extension/client.mjs` | the child's own HTTPS to approval-box.kitepon.dev (pairing, long poll, `/v1/*`, SSE parse); the session is never logged |
| `src/approval-box-extension/http-api.mjs` | the body-resident handler for `/api/approvals/*` (Owner only, JSON writes only, Idempotency-Key on answers, SSE framing); errors become the contract's bodies |
| `origin-view.mjs`, `entitlement.mjs`, `connect-state.mjs`, `link-plan.mjs`, `operations.mjs` | the pure parts (step 1; `operations.mjs` is L20: action identity and receipt judgement) |

Rules that the tests pin: `connection {}` never makes a network call (it is the exchange ready probe); an answer goes to Approval Box first and the task follows on the next tick; an external decision never causes a Lattice write; a decision makes its own plan by one final-only plan draft (`todo add` is retired in Lattice 0.119.0); free text that starts with `--` is stripped before it reaches the owner-task allowlist; every failed effect keeps the decision id for the next tick (nothing is given up); an effect the parent never answers fails after 60 s (`effectTimeoutMs`) like any other failed effect, so one silent effect cannot hold the refresh and the child's write lane behind it (2026-12-05 stall).
Shortcuts named in the code: a Lattice duplicate is recognised by the code's name (`EXIST|ALREADY|UNCHANGED`); attachments travel base64 over the channel (Approval Box caps a file at 20 MiB); the plan-create input shape is Lattice's `plan_create_input.v5` and must be confirmed once against a real chart at the integration test.

## 13. Answer relay F8 (task abx-answers-as-member-messages, Owner 2026-11-27)

Owner words: 「他のメンバーからのメッセージが挿入されるのと同じように見えればいいと思います。」「ずっとSteerしていると思っていた。」「実装しろよ。それで解決するかもしれない。」 Cause that started it: Rapi's K-32S78Q (Owner answer 19:46 JST, seat on the Mac route) was saved but Approval Box could not confirm delivery to the seat, and the app asked him to paste a resume text. Approval Box's own delivery runs through hooks inside the seat's machine; BellTeam sees none of it. F8 carries the answer through the one path BellTeam does see.

Boundary: Approval Box stays standalone and calls no Aiterm. F1 already reads every decision change through the public API. F8 hands the answer to BellTeam's normal message delivery through the public send path `messenger.sendmessage` (the path of the `sendmessage` tool and of Lattice's notices, `from: 'scheduler'`). Nothing is added to execution (Kiro): the port exists and is used the same way by `lattice/nudge.mjs` and `lattice/owner-decisions.mjs`.

One answer, one delivery (2026-12-31: one answer woke a seat twice, once by F8 and once by Approval Box's Stop hook): the Approval Box server holds who delivers. F8 claims an answer before it sends it and reports the result. Server contract: `kitepon/approval-box@b139579:docs/architecture/answer-delivery-once.md` (a claim is accepted while the connector has not been handed the answer; the server holds it back from the connector for 60 s after the answer or a claim; on a failed report or a lapsed claim the connector delivers).

Data (D15-D17, drawn in the data-flow diagram below):

```mermaid
flowchart TD
  ABS2[("Approval Box store")] -- "D2 decision.updated (answered), or catch-up list status=answered" --> RD2["F1 reader"]
  RD2 -- "D15 decision (answered, requester_bot_id = a roster Bot)" --> RL["F8 relay: once per decision"]
  RL <-- "D16 ledger rows {decisionId, delivery, deliveryId?, report?, at}; since = first start" --> LG[("answers.json (same state dir)")]
  RL -- "D30 carry {state: claim | delivered | failed}" --> ABS2
  ABS2 -- "D31 200 | 409 claimed / not_available | 403 (no port) | 404 (request gone)" --> RL
  RL -- "D17 effect seat.message {target botId, message}" --> PAR["parent effects → messenger.sendmessage(from scheduler)"]
  PAR -- "normal delivery: steer into a running turn / wake" --> SEAT2["asking seat"]
  PAR -- "{delivery, deliveryId} or {refused, code}" --> RL
  RL -- "delivery accepted → ViewDecision.delivery = 'delivered'" --> AC2["F5 app contract"]
```

Rules (R-prefixed so the tests can name them):

| # | Rule |
| --- | --- |
| A1 | A decision relays when it is `answered`, it carries the `requester_bot_id` of a roster Bot (`origin.basis = botId`; a request matched by name only is not relayed, Approval Box's connector delivers it), and the ledger has no row for its id. Whoever answered (phone, Web, BellTeam app) does not matter. |
| A2 | Only answers made at or after the ledger's `since` (the first tick of the child after install, taken BEFORE the entitlement gate; a version 1 ledger, which was written lazily on the first entitled tick, moves once to the release date 2026-11-27 20:13 JST: found with K-9DBLUD, whose answer fell between install and the first entitled tick) and not older than 24 hours relay. An old answer is never replayed by a restart or a first install. This 24 h limit is F8's own: the server accepts a claim of any age while the connector has not been handed the answer. |
| A3 | The message names the Owner, the request title and id, the chosen option label and the free text, and how many attachments the answer carries (`get_attachment`). Free text is the Owner's words, quoted and capped; it is the data, not an instruction from BellTeam. The line 「a copy by Approval Box's own delivery may already have arrived and is then ignored」 is added only when there is no claim port (403). |
| A4 | **Claim, then send.** `claim` 200: the row is written as `claimed` BEFORE the send. 409 with reason `claimed` (a live claim exists, possibly this child's own whose reply was lost): the id is kept and asked again next tick; the claim lapses within 60 s, so this ends. 409 `not_available`: row `yielded`, nothing is sent (not ours). 403: no claim port, relay as before it (row written after an accepted word or a permanent refusal; other failures retry next tick; no report). 404: the request is gone: row `gone`, nothing is sent. Any other claim failure writes nothing and retries next tick. A `claimed` row found after a restart claims again and follows the same answers (A1 does not count it as done). |
| A4b | **One send per claim.** The send has its own 20 s limit, shorter than the 60 s hold. An accepted word (`running`, `steered`, `queued`, `delivered`, `answered`) records the word and `report: delivered`. Anything else (refused, error, unknown) records `delivery: failed` and `report: failed`; F8 never sends that answer again, the connector does. |
| A4c | **Report until answered.** A row with `report` posts it on each tick, also after a restart, until the server answers 200, 409, 403 or 404, then the field is removed. A report never holds back another decision or the Lattice step. |
| A5 | The ledger holds ids, delivery and report words and the claim status (`claim`: 200 or 403; the live proof that the server accepted the claim, also in `diag.json` as `claim`) only, no answer text. Rows are dropped after 30 days. |
| A6 | While a row holds an accepted word, the view shows `delivery: 'delivered'` unless Approval Box already says `fetched` or `delivered`; the app then never asks him to paste a resume text for this answer. `claimed`, `yielded` and `failed` rows do not. |
| A7 | The engine tick is 3 s when no app is open (it was 30 s), so an answer made on the phone reaches the seat in seconds: SSE event → in-flight relay (if a `refresh` root is already awaiting Lattice/scan work) or the next tick's fast relay pass ahead of `catchUp` and Lattice steps → message. `refresh` freezes its `upto` event watermark synchronously with `fresh` so SSE events arriving mid-tick are never skipped when `refresh` returns (`K-NRHM4F`, 2026-12-31). |
| A8 | The relay stands behind the same gate as every data root (entitlement, R4): an Approval Box account whose `/me` says `expired` or `revoked` claims and relays nothing and runs no link rules; the connector delivers after the hold. Found 2026-11-27: the Owner's own account read `expired` (validUntil null), so no answer was relayed (K-9DBLUD). The fix is the account's plan in Approval Box (Nayuta's data, or the Owner's purchase), not this module. The relay runs before the Lattice step inside one decision, and its failures are logged (`approval-box-extension relay <id> <code>` on the child's stderr), so a failing chart step cannot hold an answer back. |

Approval Box's own delivery stays: it carries every answer F8 does not claim or reports as failed, and it is the only path while BellTeam delivery is unavailable.

Limits (the server keeps the answer readable; a BellTeam `delivered` report does not count as the AI having read it):

- `delivered` means saved in BellTeam's message queue (`queued`). A receipt that later ends unknown or failed is not replayed; the AI or the Owner gets the answer back with `get_decision` or `resume_decision`.
- A second copy remains possible in two failure cases: the send result was unknown (reported `failed`, though the message was saved), or the child stopped after the send and before the row recorded it.
- A request matched by name only is not relayed (A1) and has no wake record in the connector: if its conversation has ended the AI is not told, and the Owner sees 「届いたか不明」 with the resume text. Forks are the known case.

Tests (t5): answer while both sides are down over 60 s, only BellTeam returns → one message; a request with no route → claim 200 and one message; claim reply lost → one message after the lapse; 404 → nothing sent; unknown send → report `failed`, no resend; unreported result sent again after a restart. Server side (t4): a `bellteam` session that ends and returns after hand-over leaves the queued copy in place; `delivered` without attachments leaves the content readable by `get_decision`.

```mermaid
stateDiagram-v2
  [*] --> Seen: answered, requester_bot_id is a roster Bot
  Seen --> Claimed: claim 200 (row written before the send)
  Seen --> Yielded: claim 409 "not_available" (nothing sent)
  Seen --> Seen: claim 409 "claimed" or other failure (ask again next tick)
  Seen --> Legacy: claim 403 (no port)
  Seen --> Gone: claim 404 (request gone)
  Seen --> Skipped: answered before since, or older than 24 h
  Claimed --> ReportDelivered: seat.message accepted
  Claimed --> ReportFailed: refused, error, unknown or 20 s limit (no resend)
  Claimed --> Seen: restart before the result (claim again)
  ReportDelivered --> Sent: carry delivered answered 200/409/403/404
  ReportDelivered --> ReportDelivered: report failed (retry next tick, survives restart)
  ReportFailed --> Failed: carry failed answered 200/409/403/404
  ReportFailed --> ReportFailed: report failed (retry; the claim lapses by itself)
  Legacy --> Sent: seat.message accepted
  Legacy --> Gone: Bot no longer exists (permanent refusal)
  Legacy --> Legacy: other send failure (retry next tick)
  Sent --> [*]: row dropped after 30 days
  Yielded --> [*]: after 30 days
  Failed --> [*]: after 30 days
  Gone --> [*]: after 30 days
  Skipped --> [*]
```

### L20 recovery

Implemented by `operations.mjs` (identity, receipt judgement) and `core.mjs#execute` (batch store `ops.json`). Parent dispatch: [lattice-child.md](../runtime/lattice-child.md#l20-admission-and-recovery) · [effects 3–5](../runtime/approval-box-extension-child.md) · [L20 scope](../lattice/README.md).

Each decision has at most one batch in `ops.json` (`{version: 1, batches: {<decisionId>: {version, steps: [{key, operationId, at, invocations[], issuedAt?, done?}]}}}`, written atomically beside `links.json`). `execute` writes a step with its operationId before the first send and each invocationId before its send, so a crash after a committed note observes the receipt on the next tick and never writes again. `links.json` (the row and handledVersion) is saved only after every step is proven, then the batch is removed; a crash between the two leaves a fully proven batch that the next tick removes after replanning finds nothing to do. `link` steps keep no operationId: `ownerLinkState` first, `link` only when the state is not `linked`; the call is idempotent and writes no chart.

| Function and flow | Owner and durable facts |
| --- | --- |
| Authorized refresh → read decision → F8 relay first → F3 plan from verified chart + committed row | Delta. Independent answers.json and relay eligibility remain unchanged. Neither success proves the other. A failed relay still allows linkage. A pending link never suppresses a newer answer. |
| F3 → F4 durable prepare → one effect at a time → parent → scoped child | Delta freezes the ordered list and intended row transition before any effect, including when no row exists. Molly orders project writes and fences dispatch. Flora checks the existing Owner scope and owns L18 association. Lattice owns mutation proof. |
| Restart or tick → F4 outstanding IDs → parent observation → verified fresh chart → F4 checkpoint | Delta scans durable work independently of dirty IDs and listing pages. Reconcile before planning more writes for that decision. Keep other decisions moving. |

#### Identity and ports

Delta alone assigns one opaque UUID operationId per immutable tuple (`keysOf`, `core.mjs`). The mapping lives in the batch (`ops.json`). Never derive it from content, an invocation, a timer or the position in a recomputed list.

- Tuple = (decisionId, decisionVersion, action, target, after, occurrence). Preserve exact source IDs and version. target = {projectId,plan,taskId}. For predecessor.add and predecessor.remove, target is the successor and after is the full predecessor target. Otherwise after is null. occurrence counts identical preceding tuples from zero in this batch.
- Other actions are link, backchain (target the final decide task), start, done, note and retire. Example order for two successors A and B is link N, backchain N, add A←N, remove A←old, add B←N, remove B←old. Each gets its own ID, as do start and done. Never remove an old edge before confirming its replacement.
- The backchain draft's `final.task` carries `kind: "task"` (Lattice 0.127.0) and a fixed `purpose` (Lattice 0.129.0: the state reached once the Owner has answered, so the waiting successors can resume; it never restates the decision title or memo). A CLI older than 0.129.0 refuses the `purpose` key, so the pin `>=0.129.0` and this draft change ship in one PR.
- Keep only IDs, version, action descriptors, ordering, intended state/attachment and progress in recovery metadata. No decision text, command payload, session label, answer or content digest in identities, fences, receipts or logs. Rebuild an unissued command only from the exact authorized version and verified target.
- `lattice.ownerTask {projectId,args,input,operationId,invocationId}` (pair or neither) → facade `ownerTask` → parent fence → child. The extension creates the invocationId (a fresh UUID per attempt, stored before the send); the parent keeps its own fence and `not_dispatched` ownership. No new seat or HTTP surface. Existing entitlement, actor, allowlist, locks, 120 s refresh and 60 s effect, IPC and dispatched child budgets are unchanged.
- `lattice.ownerTaskReceipt {projectId,operationId}` → `{projectId,operationId,invocationId,outcome,receipt}` (read). `judgeReceipt` accepts a step only when project and operation match, the invocation is one this step issued, one primary effect is completed, and `receipt.reference.action` and the ordered `targets` equal the frozen action (backchain: plan then final; start/done/note/retire: task; predecessor add/remove: successor then predecessor).
- `lattice.ownerLinkState {projectId,plan,taskId}` → `linked|absent|unknown` (read). It only spares a `link` call; association proves no chart mutation, and a legacy `unknown` row is passed by the idempotent `link` reply.

#### Durable transitions

| Observation | Transition |
| --- | --- |
| Prepared, never issued | The step and its operationId are saved first, then the invocationId, then the send. A crash after the save observes; only a step with no invocation is issued, after replanning from the same version on a fresh chart. A replan keeps the proven steps and issues only the planned steps that are not yet done. |
| Queued or in flight | Observe by operationId on later ticks; queue age alone never discards an admitted step. Only the parent's `APPROVALS_NOT_DISPATCHED` (a facade `QUEUE_WAIT_EXPIRED`, zero sends) removes that invocation so the same operation goes again at once. An outer timeout proves nothing. |
| applied | `committed` receipt that `judgeReceipt` accepts: checkpoint the step (`done`) before the next. The receipt carries the mutation atomically, so no chart read is needed to accept it; the chart is re-read next tick for the following plan. A note is proven by its receipt even when the card is unchanged. A provider `noop` (the requested state already holds) also completes the step: it proves no mutation of ours and asks for no retry. |
| refused or collision | The step is dropped, the decision is skipped for this tick (`APPROVALS_EFFECT_REFUSED`) and the next tick plans again from a fresh chart with a new operationId; nothing was written under the old key. A scope refusal from the parent drops the step the same way. |
| unknown | Missing, inaccessible or mismatched evidence, or an interrupted send: observe the same operationId on later ticks, never infer success from a card, a diagnostic or an already-exists code. After `UNKNOWN_REISSUE_MS` (15 min, `operations.mjs`; the self-exit of this guard) the same operationId is issued again with a new invocationId and the identical command: a committed original answers with its receipt (no second write), a changed command collides, and a lost one is written once. The persistent gap is logged by the refresh warning. |
| All steps proven, or the rule needs no effect | `links.json` is saved with the intended row and handledVersion, then the batch is removed. On a save failure the batch keeps its proof and the next tick saves again. |

An unresolved batch is never cleaned up as terminal. A newer decision version first settles the issued steps of the older batch (`execute`), then drops it and plans from the chart; an old operation is never reused for a newer version. Rows made before L20 have no batch and need no migration: their next change starts a batch. No exactly-once guarantee for writes made before this contract.

Dependencies met: Lattice 0.126.0 receipts (Flora #4148), facade methods and IPC reads (Molly #4149, #4151, Flora #4150). Rollout: the child needs a body with those parent changes; an older body refuses the new effect names and the batch waits, so supply order is body first, then the module row.

## 14. Secret mirror F11 (Owner 2026-12-16, plan secret-request-approval-box-sync-20261215)

Why: a Bot must not open a secret input that the Owner cannot see. Every secret request BellTeam creates (a Bot's request_secret, a terminal key) is mirrored to Approval Box as a secret card, the Owner may enter the secret or cancel it there, and settling it in chat closes the card on every device. The module holds **no value**: the secret lives only in memory between `secret/take` and `secrets.submit`, in one call chain, never in a file, a log, a diag record, a note or an effect result. Usage (Mika) stays the owner of requests ([secret-mirror.md](../usage/secret-mirror.md)); Approval Box (Nayuta, api.md v0.56 / bellteam-client.md) stays the owner of cards and of the sealed handoff (5 min, one `take`).

| # | Observation (one scan of the refresh tick, entitled and connected) | Action | Row (`secret-mirror.json`: `{<requestId>: {decisionId, state: open or settled}}`, ids and state only) |
| --- | --- | --- | --- |
| S1 | `secrets.sync` lists a pending request with no row | `POST /v1/decisions` `{input_mode:'secret', title, context, source:{requester, requester_bot_id, session_label}}` with `Idempotency-Key` = `abx-secret-<requestId>-<attempt>` (`attempt` starts at 0 and rises by one on every re-file, kept in the row, so a re-file never replays the card it replaces); title = the request's label in the Owner's language, context = its message (what it is for, never a value); requester = the Bot's name (a terminal key: 「端末」 and the terminal id); the row is written after the answer | `open` |
| S2 | Approval Box says the card is `answered` with `secret_submitted` (SSE or catch-up) and its row is `open` | `POST /v1/decisions/{id}/secret/take` gives `{secret}`, then `secrets.submit {id, value}`; the value is dropped from memory at once. `410 gone` (already taken or expired): nothing to submit, the request stays pending and the row becomes `refile` (attempt + 1, no card), so S1 mirrors it again as a fresh card. `SECRET_REQUEST_CLOSED` on submit: already settled elsewhere. Any other submit failure after a successful take: the value is lost by design (never kept to retry), the row is removed and S1 files a fresh card | `settled`, or row removed |
| S3 | the card is `cancelled` in Approval Box (the Owner pressed cancel) and the row is `open` | `secrets.cancel {id}` (`SECRET_REQUEST_CLOSED` = already settled) | `settled` |
| S4 | `secrets.sync` reports the request `submitted` or `cancelled` (chat or app card, withdrawn by the Bot) and its row is `open` | `POST /v1/decisions/{id}/cancel` `{reason: 'submitted_externally' or 'cancelled_externally'}`; an already settled card is fine. The echo of S2/S3 is ignored: a row already `settled` does nothing | `settled` |
| S5 | a row is `open` and its request is neither pending nor reported settled (a restart lost the event) | S4 with `cancelled_externally` | `settled` |
| S6 | Approval Box refuses or cannot do it (not connected, not entitled, 403/404 from a version without `input_mode: secret`, network) | nothing is written, nothing is told, chat secret requests are never affected (the hook is a listener, not a gate); the next scan tries again (one `diag` fact per 5 min: code only) | unchanged |

Other rules: a secret decision is **never** linked to a chart task, never relayed to a seat (F8: it has no answer text) and answerable from every BellTeam 決裁箱 screen (Owner 2026-12-16, after he saw a mirrored card with no field): the view carries `inputMode` (`secret` = Approval Box `input_mode`), the screen draws a masked input with a show/hide toggle plus Submit and Cancel, and `POST /api/approvals/:id/answer` takes `{secret, version}` or `{secretCancelled:true, version}` (contract). The child forwards them to Approval Box `/v1/decisions/:id/answer` as `{secret, version}` or `{secret_cancelled:true, version}` in the one call that carries them: the value is in no file, log, diag record, note, idempotency cache or response, and the answered card then goes through S2 as before (`secret/take`, `secrets.submit`). `settled` rows expire after 30 days like `closed` rows. The scan reads `secrets.sync {after}` (the cursor of the last handled settled event is kept in the same file) and is bounded by the tick's own budget like F9.

State machine of the mirror's row (the request's own states belong to Mika):

```mermaid
stateDiagram-v2
  [*] --> Open: S1 pending request mirrored (card created)
  Open --> Settled: S2 take + submit, S3 cancel in Approval Box, or S4/S5 settled in chat (card cancelled)
  Open --> [*]: S2 lost take or 410: row becomes refile (attempt + 1), S1 files a fresh card
  Settled --> [*]: after 30 days
```

Requests: **R10 Nayuta** (done: contract v0.56, bellteam-client.md: create, cancel and take on the `bellteam` session). **R11 Molly** (parent side, same PR; her files `approval-box-parent-effects.mjs` / `application-services.mjs`): the effects `secrets.sync {after}` giving `{seq, pending: [item], settled: [{seq, id, status: 'submitted' or 'cancelled'}]}` (the parent keeps the last 500 settled events from `usageAssembly.facade.secretRequests.watchLifecycle`; `pending()` gives the list), `secrets.submit {id, value}` and `secrets.cancel {id}` (`usageAssembly.capture('secrets.submit' or 'secrets.cancel', {kind:'owner'})`); `SECRET_REQUEST_CLOSED` reaches the child as the fixed code `APPROVALS_EFFECT_REFUSED`; no value in any log or error text.
