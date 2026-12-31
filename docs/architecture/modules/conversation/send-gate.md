# Two-step sendmessage and the receiver line (`sendmessage`)

Owner of this page: N102 (conversation). [Module contract](README.md) / [function map](../diagrams/README.md). Task: `bellteam-dev-added/sendmessage-two-step-owner-check` (request from Tronie, Owner design 2026-11-28 17:0x JST).

Status: **ruled by Tronie 2026-11-28 17:1x JST (all nine points as proposed) and implemented.** The table [Rulings](#rulings) keeps the points and the answers. Code: `src/conversation/send-gate.mjs` (state, texts), the `sendmessage` branch of `callConversationTool`, `directEnvelope`; test `test/send-gate.test.mjs`. Base read: `main` b08af044 — `src/mcp-conversation-tools.mjs` (`callConversationTool`), `src/mcp-tools.mjs` (`runBellTeamTool`), `src/seat-mcp.mjs` (`createSeatMcp`, `internalApi`), `src/messenger.mjs` (`directEnvelope`, `prepareDirect`, `notifyDirect`), `src/direct-receipt-assembly.mjs`, `src/member-identity.mjs`.

## Contract (the Owner's words)

1. 「sendmessageは、最初はメッセージを受け付けない。スキルを使って妥当な相手か判定しろというメッセージが返ってくる。その次にsendmessageを呼ぶ時はメッセージを受け付けてくれる。という二段構え。」
2. 「sendmessageを受け取った側には、依頼内容を受けるべきかスキルで確認しろという趣旨を添えてメッセージを送る。」
3. 「スキルの名前は正しく書いてやれ。」 Both texts name the skill exactly as its SKILL.md frontmatter does: `assign-owner` (file `<shared tools>/assign-owner/SKILL.md`; the path is per seat, see "Skill path per seat").

Why: senders hand work to the wrong party without reading the owner map. The check is server-side, so it holds for every harness (all four go through the one seat MCP).

## What the guard protects, and how it is left

- Protects: work (a request) sent to the wrong party — "connection to the wrong target" (common rule guards.named-protection). Nothing else.
- A refusal is a guard (common rule guards.give-up-is-a-guard). Self-exit: **the next call for the same sender and target is delivered** (state diagram below). No timer, no Owner action, no other tool is needed. A body restart empties the state: the guard is armed again by the first call, never stuck.
- A refused call stores nothing: no direct JSONL row, no delivery id, no queue item, no push. The sender's tool call returns an error that says "not sent". The message is never silently dropped.

## Read-to-Arm (design, chart audit-mcp-efficiency-20261222 t1b; Owner-approved via Eternity/Trony 2026-12-22; design audit passed. The gate side is in `send-gate.mjs`; the callers are members and integration)

A read that already shows the caller the target's role arms the pair, so the first `sendmessage` is delivered. An unread target is refused exactly as below. No tool argument, flag or message text can arm.

**Port** (conversation provides `conversation-read-arm`; caller: integration): `sendGate.armRead(from: string, botIds: string[]) -> void`. Synchronous, never throws, ignores nothing else to report. Same signature as `addGate.armRead` (lattice, t1c). Members emits `onRolesRead(from, botIds)` after a successful read (t1a) and imports no gate; integration (`src/mcp-tools.mjs`) passes it to both gates.

| Read by a seat | Arms |
| --- | --- |
| `get_bot` succeeded | that Bot id |
| `list_bots` succeeded | exactly the ids in the returned rows (a `query` arms only the matches; without it, every Bot) |
| `get_self`, a failed read, a fork seat, the Owner seat | nothing |

**Lifetime.** D1 becomes `key -> expiresAt`. A read-armed pair expires 30 minutes after its latest read (reading again renews it). A refusal-armed pair keeps no expiry (ruling 5), and a read never shortens it. Expiry is checked lazily in `admit`; expired entries are dropped when new ones are armed. No timer, no persistence, no size cap (at most Bots x Bots). Consumption is unchanged: one accepted delivery deletes the key, a refused delivery keeps it (and its expiry).

| State (one pair) | Event | Next / result |
| --- | --- | --- |
| Open | read that returns the target | ReadArmed (now + 30 min) |
| Open | failed or unrelated read | Open |
| Open | `sendmessage` | Armed (no expiry), refused; with `replyOwed`: delivered, stays Open (A2) |
| ReadArmed | read again | ReadArmed (renewed) |
| ReadArmed | `sendmessage` before expiry, accepted | Open, delivered |
| ReadArmed | `sendmessage` before expiry, delivery refused | ReadArmed, pass kept |
| ReadArmed | `sendmessage` after expiry | same as Open |
| Armed | read | Armed (no expiry) |
| Armed | `sendmessage` accepted / refused | Open / Armed |
| any | body restart | Open |

```mermaid
stateDiagram-v2
  [*] --> Open
  Open --> ReadArmed: read returns the target
  ReadArmed --> ReadArmed: read again, or delivery refused
  ReadArmed --> Open: accepted delivery, or 30 min passed
  Open --> Armed: first sendmessage, refused
  Armed --> Open: accepted delivery, or body restart
```

Multi-target (B3): read-armed pairs pass; only the unarmed ones are named in the single refusal (nothing is sent), and they become Armed.

```mermaid
flowchart LR
  Read["seat get_bot / list_bots (integration)"] --> M["members: onRolesRead(from, botIds)"] --> I["integration"] --> Arm["sendGate.armRead"] --> D1[("D1 key -> expiresAt, send-gate.mjs only")]
  Send["sendmessage"] --> Admit["sendGate.admit"] <--> D1
```

Known consequence, approved by the design audit: one unfiltered `list_bots` arms every pair of the caller for 30 minutes. It shows the same name, assignment and role the refusal would show, so it is within the approved rule, but it does skip the `assign-owner` prompt for those sends.

Tests in `test/send-gate.test.mjs`: a read-armed pair delivers on the first call and is spent; an unread target is refused; expiry; a read does not shorten a refusal-armed pair.

## Function map

```mermaid
flowchart TD
  subgraph Sender["Sender seat (Claude / Codex / Grok / Cursor / remote seat)"]
    S1["MCP sendmessage {target, message, image?}"]
    S2["skill assign-owner (shared tool, read by the sender)"]
  end
  subgraph Integration["integration / Molly (unchanged)"]
    I1["createSeatMcp: resolves the seat (fork -> parent Bot) = from"]
    I2["runBellTeamTool: tool exists, argument keys, registry.refresh"]
    I3["internalApi.deliverMessage<br/>POST /api/deliveries/direct"]
  end
  subgraph Conversation["conversation / N102"]
    C0["callConversationTool sendmessage branch<br/>resolveBotTarget (existing)"]
    G["sendGate.check(from, targetBotId) NEW<br/>src/conversation/send-gate.mjs"]
    R["refusal: throw SENDMESSAGE_OWNER_CHECK_REQUIRED<br/>text names target + skill assign-owner"]
    C1["deliverMessage (existing)"]
    M1["Messenger.sendmessage -> prepareDirect -> append record"]
    M2["notifyDirect -> directEnvelope NEW: receiver line<br/>when the sender is a Bot"]
    M3["resume / receipt replay: directEnvelope from the stored record (same line)"]
  end
  subgraph Execution["execution / Kiro (unchanged)"]
    E1["transport.notify(bot, envelope)"]
  end
  Receiver["Receiving Bot seat reads the line,<br/>runs skill assign-owner, then acts or declines"]
  S1 --> I1 --> I2 --> C0 --> G
  G -.->|first call: armed, not delivered| R -.-> S1
  R -.-> S2
  S2 -.-> S1
  G -->|armed: pass, disarm after accept| C1 --> I3 --> M1 --> M2 --> E1 --> Receiver
  M1 -.-> M3 -.-> E1
  G -.->|target = user: no gate| C1
```

One gate, in one place: the `sendmessage` branch of `callConversationTool`, **after** `resolveBotTarget` and **before** the image path is resolved and `deliverMessage` is called. A typo in the target still fails as `BOT_NOT_FOUND` and does not use up a judgment. The Messenger is not touched by the gate, so every internal sender that calls `messenger.sendmessage` directly (scheduler, approval-box effects, capacity continuation, lattice-facade, members notices through `deliverMessage` to `user`, call-bridge, the Owner's HTTP) is unaffected.

The receiver line is the only Messenger change: `directEnvelope` adds it. It is rebuilt from the stored record's sender id (`from_identity.id` / `from`), so a resumed or replayed delivery (`messenger.mjs` resume, `direct-receipt-assembly.mjs`) carries the same line as the first one.

## Data flow

```mermaid
flowchart LR
  Call["tool call {target, message, image?}<br/>+ from (resolved seat, never an argument)"] --> Resolve["resolveBotTarget -> targetBotId | 'user'"]
  Registry[("Bot registry (members)<br/>name / position / role")] --> Resolve
  Resolve --> Gate{"sendGate"}
  Armed[("D1 armed set<br/>key = from + '|' + targetBotId<br/>memory of the parent body only<br/>writer/reader: send-gate.mjs only")] <--> Gate
  Gate -->|not armed: arm, return text| Err["tool error: not sent + skill assign-owner"]
  Gate -->|armed, or target user| Send["deliverMessage -> Messenger.sendmessage"]
  Send -->|accepted: delete key| Armed
  Send --> Log[("logs/direct-messages.jsonl<br/>record = sender's text, unchanged")]
  Log --> Env["directEnvelope(from identity, message)<br/>preface + receiver line + body"]
  Registry --> Env
  Env --> Notify["transport.notify -> receiving seat"]
```

| Data | Owner / writer | Notes |
| --- | --- | --- |
| D1 armed set | conversation, `send-gate.mjs` only | One entry per (sender, target) pair, so at most bots × bots; an entry is deleted when the delivery is accepted. Not saved to disk. |
| direct JSONL record | `ConversationWriter` (unchanged) | Holds the sender's own text. The receiver line is not stored; history and the Web show what the sender wrote. |
| envelope text | `directEnvelope` | Preface, then the receiver line, then the body. Built at notify time and at replay from the same record. |

## State diagram (one sender + target pair)

```mermaid
stateDiagram-v2
  [*] --> Open
  Open --> Armed: sendmessage (first call)<br/>not delivered, error returns, key stored
  Armed --> Open: sendmessage (next call, same pair)<br/>delivered, key deleted after accept
  Armed --> Armed: next call refused by BOT_STOPPED / access / admission<br/>(judgment is kept, the sender retries)
  Armed --> Open: body restart (memory only)
  Open --> Open: target = user, or an unknown target (BOT_NOT_FOUND)
```

Every state has an exit by a plain next call; the guard never needs a timer or a person. Different pairs do not influence each other: a call to another target starts its own Open -> Armed -> Open cycle.

## The two texts

First-call answer to the sender (error code `SENDMESSAGE_OWNER_CHECK_REQUIRED`, stable so a script can match it):

> SENDMESSAGE_OWNER_CHECK_REQUIRED: まだ送っていません。宛先は「{name}」（{position} / {role}、{botId}）です。送る前に、スキル assign-owner（{送り手の席で有効なSKILL.mdのパス}）で、この依頼を渡す相手が正しいか判定してください。正しければ、同じ宛先でもう一度 sendmessage を呼ぶと送られます。違えば、正しい宛先で呼び直してください（その宛先も、最初の一回はこの確認になります）。

Line added for the receiver, between the existing preface and the body:

> 「{名前}」からあなたへ次のメッセージが届いています。
>
> この依頼を受けるべきか、取りかかる前にスキル assign-owner（{受け手の席で有効なSKILL.mdのパス}）で確かめてください。
>
> {本文}

## Skill path per seat

2026-12-10 (chart remote-assign-owner-skill t02). The path in both texts is valid on the host of the seat that reads the text: the refusal names it for the **sender**, the receiver line for the **receiving Bot**. `ownerSkillPath(bot)` in `send-gate.mjs`:

| seat | project root (registry) | path in the text |
| --- | --- | --- |
| container (no terminalId) | `/srv/bellteam/bots/<id>` | `/srv/bellteam/shared/tools/assign-owner/SKILL.md` |
| remote (terminalId) | `<workspaceRoot>/bots/<id>` | `<workspaceRoot>/shared/tools/assign-owner/SKILL.md` (POSIX or Windows separators by the root's form) |

`<workspaceRoot>` is read from the bot's registry `projectRoot`, which members sets from the terminals `workspaceRoot` (port: terminals `registry`/`workspace`, via members `remoteProjectRoot`); a root that does not have the `bots/<id>` shape falls back to the container path. The mirror at that path is the terminals `tool-mirror` port (Clust, #3976). Ports used: members registry (`terminalId`, `projectRoot`) only; no terminals internals. `add-gate.mjs` (Lattice) calls the same `ownerSkillPath(bot)` for the calling seat (lattice/README.md, Two-step owner gates).

`directEnvelope(from, message, { to })` takes the receiving Bot; the three call sites (`messenger.mjs` notify and resume, `direct-receipt-assembly.mjs`) pass it, so a replay names the same path.

### Gemini Web seats (2026-12-17, Owner 14:20 JST)

A Gemini Web seat cannot open a container path or run a skill, so a CLI command or a local path must never reach it. When the receiving Bot (`receiverLine(to)`) or the sending seat (`ownerCheckRefusal(bot, sender)`) has `harness === 'gemini-web'`, both texts drop the skill name and path and say only, in plain words, to check the request against the Bot's role and scope (receiver: decline if outside; sender: judge that the target fits its role and scope). The refusal keeps its code and the two-call flow. Every other harness keeps the texts above. Test: `test/send-gate.test.mjs` (gemini-web case).

**Receiver line omitted (2026-12-17, Option B, chart gemini-web-dm-stabilize-20261217 t01b).** For a receiving Bot with `harness === 'gemini-web'`, `receiverLine(to)` returns `''` and `directEnvelope` (`messenger.mjs`) emits no line and no extra blank line: the envelope is the single header plus the body, the same shape as an Owner message. Why: `config/common-agents-gemini-web.md` already carries the scope-check norm, and stacking a Japanese imperative block before an English Bot DM body tripped Gemini Web's outer prompt-injection refusal filter (live on Eternity 2026-12-17). CLI seats are byte-for-byte unchanged; `ownerCheckRefusal` (the sender-side text) is unchanged by this ruling.

### Efficiency changes (2026-12-17, chart tool-efficiency-audit-and-fixes-20261217 t02a; Owner approved)

No gate, reminder or CLI-seat text is weakened; only repeated round-trips go.

- **A2, one exempt reply per inbound DM.** `admit(from, bot, sender, { replyOwed })`: when the pair is not armed and `replyOwed` is true, the first call is delivered at once (no refusal, no arming). `replyOwed` is computed by `callConversationTool` from the caller's in-memory timeline rows (Ref `from`/`target`/`at`, no body I/O, so it survives a Body restart; no time window): scanning from the newest row, the first row between the caller and the target decides: received (target to caller) means owed; sent means not owed. So one reply is exempt per inbound DM, and the next send is gated again. The accepted receipt carries `owner_check`: one sentence telling the sender that the target was not checked and to verify role and scope (skill name + path, plain words for a gemini-web sender). `ownerCheckRefusal` names the target by `assignment ?? position`.
- **A3, envelope header.** For a Bot sender, `directEnvelope` writes the header as `「{name}」（{botId} / {assignment}）からあなたへ…` (assignment sanitized to one line, brackets replaced, capped 100; `（分身）` stays inside the quotes as before). `user` and `scheduler` headers are unchanged.
- **OptB-fix, post-body reminder for gemini-web.** `receiverLine` stays `''` for a gemini-web receiver (Option B above), and `receiverTail(to)` returns the non-imperative sentence `（この依頼が自分の担当範囲に入るかを確かめてから取りかかってください。）` which `directEnvelope` appends AFTER the body (blank line between). CLI seats get `''`: their envelope is byte-for-byte unchanged apart from A3.
- **B3, many targets in one call.** `sendmessage.target` is a string or a non-empty array of strings (deduplicated; `user` allowed). First call: every unarmed Bot target is armed and one `SENDMESSAGE_OWNER_CHECK_REQUIRED` names all of them; nothing is sent. Second call (all armed or exempt): each is delivered in order; the result is `{ deliveries: [{ target, receipt } | { target, error }] }`, and a failed pair stays armed. A string target keeps today's single-receipt result.

The skill is named `assign-owner` in both, exactly as its frontmatter `name:`. The path is carried because a remote seat or a harness without a skill list can still open the file; the name is what a seat calls. Both strings live in one constant file (`send-gate.mjs`), so a rename of the skill changes one place.

## Rulings

| # | Point | Ruled (as proposed) | Why / what else |
| --- | --- | --- | --- |
| 1 | What "the next call" is keyed on | sender + resolved target Bot id | The judgment is about the target. Sender-only would let one refusal pass any wrong target. Including the message text would refuse a re-worded retry after the judgment. A fork seat resolves to its parent Bot (same sender id), so a fork shares its parent's pair. |
| 2 | How long a pass lasts | one message: the key is deleted when the delivery is accepted, so the next message to the same target is refused again | Literal reading of the Owner's words and the strongest. Cost: two calls for every message, replies included. Alternative if that is too heavy: the pass stays open for the pair for N minutes (say 10) after the refusal; the state diagram gains one timer-free "judged at t" field and the self-exit is unchanged. |
| 3 | target = user | out of scope, no gate | The Owner spoke of members; the Owner screen cannot be the wrong party. It also keeps the Owner-facing answers, image presentation and the rule-change notice (`members` `deliverMessage` to `user`) at one call. |
| 4 | How the first call answers | an MCP error (isError) with the code and text above, nothing stored | A normal result could be read as delivered ("running" / "steered" mean accepted). An error is what every harness shows to the model as "not done". |
| 5 | Expiry of an armed pair | none; memory only, a body restart re-arms | Self-exit is the next call, so no timer is needed. A stale pass lets at most one unjudged message through, to a pair the sender already judged once. |
| 6 | Calls made in parallel | known limit: two parallel first calls to one new target — the first is refused and arms, the second passes | The gate cannot tell a sibling from a call made after reading the refusal without a token the Owner's design does not have. |
| 7 | Receiver line scope | every direct envelope whose sender is a Bot (id is not `user` or `scheduler`) | Covers sendmessage from seats and forks and Bot-sent lattice-facade messages. Not the Owner's messages, not scheduler / approval-box / capacity notices, not the `ask_readonly` envelope (it has its own text), not call-bridge calls. Implementation detail: **not a fork's answer relay** (`relayForkAnswer`, the record has `in_reply_to`): it answers a question and is not a request to accept, so `directEnvelope` takes `answer: true` there and at the two replay sites. The stored message is not changed. |
| 8 | The skill's own text | Tronie wrote it (SKILL.md: "When you receive a request" / "Before you send a request") | SKILL.md says "For coordinators" and "never hand whose-is-this back to members". A receiver who runs it needs a short "receiver check" step (read the owner map for the request, decline if it is outside your scope per `roles.boundaries`). The line only works if SKILL.md says what a receiver does. |
| 9 | Tool description | the `sendmessage` description gains one sentence on the two-step | The seat tool list digest (`SEAT_TOOLS_DIGEST`) changes, so connected seats re-list once. |

## Clients that call sendmessage today (no message may be lost)

- Every Bot seat on the four harnesses reads the error and calls again: no loss.
- **Machine callers that script the MCP tool** and would lose their request on the first error. Found by search (not a complete list): `/srv/bellteam/shared/tools/bughub-registration/registration.mjs` (to Mast, via `integrations/bellteam-mcp.mjs`), Mast's `workflow-watch.mjs` and `sec013-supplement-watch/watch.mjs`, and `bot-29f8f415/monitoring/notify.mjs`. Their target is fixed and already known to be right.
- Ruled order so nothing is lost: (1) each owner's script retries **once** on the code `SENDMESSAGE_OWNER_CHECK_REQUIRED` (harmless before the gate exists); (2) then the gate goes live. Chart: rows `sendmessage-two-step-retry-<owner>` (Emma bot-29f8f415, Mast bot-8d7c7d32, Helm bot-7bc9d11b, Elegg bot-c2adbe04, Nayuta bot-4366a50b, Rapunzel bot-2cb22a38) are the predecessors of `sendmessage-two-step-gate-adopt` (Epinel), which also follows the code task. Each owner was told directly on 2026-11-28.
- Remote seats: the text names the skill and carries the path; a remote seat that cannot read the container path still calls the skill by name.

## Failure handling

| Case | Result |
| --- | --- |
| First call to a pair | error, nothing stored, key armed |
| Next call to the pair | delivered as today; key deleted after the accept |
| Delivery refused after the pass (`BOT_STOPPED`, access, admission) | the same error as today; key stays armed so the retry is not refused twice |
| Unknown target | `BOT_NOT_FOUND` as today, no key |
| Body restart | all keys gone; the first call re-arms |
| target = user | as today |

## Verification

`test/send-gate.test.mjs`: the first call is refused with the code and nothing is delivered; the next call is delivered and the pass is spent; another target is refused separately; `user` and an unknown target are not gated; a delivery that fails after the pass keeps the pass; `directEnvelope` adds the line for a Bot sender (fork too) and not for `user`, `scheduler` or an answer relay; both texts contain the exact string `assign-owner`. The gate is injected as `sendGate` (default: the process-wide gate); tests that are not about the gate pass `openSendGate`. The replay sites (`messenger.mjs` resume, `direct-receipt-assembly.mjs`) call the same `directEnvelope` with the stored record, so they carry the same line; no separate test.
