# 親安定の耐久受領と保存済ID

Root公開契約2026-11-06、親接続Molly・実入力Kiro・ready Epi。会話保存N102。

## 機能図

| 機能/実体 | 入力→出力・状態所有 | 失敗 |
| --- | --- | --- |
| DurableMessageReceipts（親に一実体） | 認証済入口のfrom/target/message/images→同配送IDの既direct-message、delivery=queued。user宛はdelivered。既Store/Assets/Writerを使用 | fresh送信者/宛先・入力・認可・添付保存は維持。AI/子admissionを受領条件にしない。fsync成功前は受領0 |
| 同実体append | 全直接記録を同Writerのqueueへ直列化。子はdirect.log.append effectで同窓口へ、Roomは既writer | 子effectは既世代/authority/実終端検査を保持。新旧子のwriterは作らない |
| pending / dispatchSaved / drain / drainTarget | durable受領済queuedだけ列挙、同ID dispatchingを保存後Kiro dispatchへ一回渡す。drainは宛先ごとのlane（drainTarget）を並行に起こし、lane内は保存順に直列で、laneが終わるまで同宛先の新規queuedを拾い続ける | 1宛先の受付待ち/失敗は他宛先の投入を遅らせない。dispatching/unknown/running等は原則再入力0。明示top-level effect=not_startedは従来どおりqueued。加えて、failed callbackを記録した同一dispatchで未acceptanceのまま型付きterminal `EXECUTION_STALE_GENERATION` / `effect=not_started` が返った時だけ同IDをqueuedへ戻す。ここではonPendingを呼ばず、SeatActivityのidle release eventまで待つ。保存失敗ならnative0 |
| Stable BODY transport queue watcher | stable facadeのwatchQueueでrelease/endWatch change.botIdsを受け、各BotのisIdleを読む。idle=trueなら通常requestDrainを一度起動 | busy queue eventは無視。`EXECUTION_NOT_ACCEPTING`はskip（generation running eventが再起床させる）。他エラーはreportしてpublisherへ投げ返さない |
| Epi通常ready / 初回受領onPending | pending drainを起動 | timer/常駐/AI巡回0。stale requeueも独自loopを持たず、queue release/ready eventを使う |

## データフロー図

認証済MCP/HTTP/Bridge → 親安定receive → fresh registry/本人/宛先/閉入力/既認可 → 既Assets保存 → 同ID direct JSONL queued + file/directory fsync → 受領{delivery:'queued',delivery_id,from,target}。
保存後のonPendingは実行待ちの通知だけ。実行/通知失敗を受領失敗へ変換しない。通知の失敗は診断callbackへ渡す。

同ID queued → ready/drain → 宛先別lane（他宛先と並行、同宛先は直列） → 同ID dispatchingの耐久claim → Kiro既queue/実native → 実callback保存 → 履歴/SSE。通常の明示not_started → queued。saved failed＋型付きframe not_started → failed（未達）。ただしfailed callbackの後に同じdispatchからterminal stale-generation/not_startedが返れば、正本の分岐に従い同IDをqueuedへ戻す。その他の作用不明 → unknown。再起動してdispatchingだけ残る場合もunknown相当で自動再入力0。以前からあるunknown rowに後付けの証明を作らず、pendingにも含めない。

### Terminal stale-generation requeue

| Function | Input → output / state | Failure boundary |
| --- | --- | --- |
| `runSaved` terminal classification | Parent-wrapped invocation error plus its preserved typed `executionError` frame and latest same-ID durable status → after an `onStatus('failed')` callback, if no acceptance was observed and the exact frame is `EXECUTION_STALE_GENERATION` with `effect=not_started`, persist `queued` for the same ID | Parse the closed typed frame once and reuse it for the existing saved-`failed` rule. Top-level `effect=unknown` alone is not proof. A stale terminal without the failed callback remains on the old unknown path; generic BUSY/not_started plus failed callback remains failed. Invalid frames and other effects keep the existing policy. Accepted/delivered callback states are not requeued. Historical unknown rows have no dispatch attempt/frame to classify and stay unknown. |
| `SeatActivity.release/endWatch` → stable BODY watcher | Once the seat removes its active job/watch, the public `transport.watchQueue` reports the affected Bot ID. The watcher checks `transport.isIdle(botId)` and requests a drain only when true. | An earlier busy queue event does not trigger a retry. `EXECUTION_NOT_ACCEPTING` is skipped; the existing running/available state edge provides another readiness request. Other watcher errors are reported without escaping into the queue publisher. |
| Existing exchange-idle → target lane | The ordinary request waits for `exchangeMutex` idle, checks fresh execution/AI readiness, then `drain()` claims the queued original ID in its normal target lane | Same target ordering and saved envelope/assets remain in force. Do not invoke `onPending` from this stale branch: that would spin while the old generation still occupies the Bot. No child-restore writer, per-Bot API, timer or new transport lookup is added. |

```mermaid
flowchart LR
  Dispatching[Same ID: durable dispatching] --> Failed[Save onStatus failed callback]
  Failed --> Failure[Parent invocation fails]
  Failure --> Typed{Exact typed terminal stale-generation / not_started?}
  Typed -->|No| Existing[Existing failure policy]
  Typed -->|Yes; latest failed and no acceptance| Queued[Persist same ID as queued]
  Queued --> Release[SeatActivity release/endWatch emits stable queue change]
  Release --> Idle[watchQueue checks isIdle for changed Bot]
  Idle -->|idle| Ready[Existing exchange-idle and ready request]
  Ready --> Lane[Normal same-ID target lane]
  Lane --> Dispatch[Ordinary saved dispatch]
  OldUnknown[Historical unknown without proof] --> Retain[Retain; no automatic replay]
```

This parent-source behavior is activated only with the next approved body-resident swap; it does not change or require child restore/writer logic. The integration ownership/reference is [typed stale-generation requeue](../integration/message-receipt.md#typed-terminal-stale-generation-requeue).

### Remote seat not started requeue (2026-11-10, Crust F-SEAT-HOST)

A remote launch refused before anything started (terminals `TARGET_MISMATCH` / `HOST_TRUST_MISSING`, Mac asleep, key not loaded) must stay queued until terminals reports the terminal available (Owner ruling 2026-11-09 13:38; [remote-seat](../execution/remote-seat.md) state `Queued`). Before this, the parent wrapper turned it into `effect=unknown` and `runSaved` saved `unknown`, never replayed.

| Function | Input → output / state | Failure boundary |
| --- | --- | --- |
| Execution → error | The rejected error carries own field `remoteSeatNotStarted = {schema:'bellteam.remote-seat-not-started.v1', code, deliveryId, botId, terminalId}` (closed key set; Kiro) | Absent or invalid proof keeps the existing policy |
| Parent assembly wrapper | `Object.assign(new Error, error, {effect:'unknown'})` keeps the own field, as it keeps `executionError` | — |
| `remoteSeatNotStarted(error, deliveryId, botId)` | Exact schema, closed keys, `code` `^[A-Z][A-Z0-9_]{0,63}$`, `terminalId` 1–128 chars without NUL, `deliveryId`/`botId` equal to this receipt's ID and target → proof, else null | Wrong ID/target, extra keys, other schema → null (unknown path) |
| `runSaved` classification | No acceptance observed, latest saved status `failed` (after the failed callback) or still `dispatching`, and a bound proof → append `queued` for the same ID | An observed acceptance or any other latest status keeps the existing rule. No `onPending`: the next attempt comes only from the existing `watchQueue` → `isIdle` → `requestDrain` path when execution emits `emitQueue(botId)` on terminals `available` |

```mermaid
flowchart LR
  Launch[Remote agent_launch refused, not_started] --> Proof[error.remoteSeatNotStarted bound to deliveryId + botId]
  Proof --> Wrap[Assembly wrapper effect=unknown keeps own field]
  Wrap --> Run{runSaved: bound proof, no acceptance, latest failed or dispatching?}
  Run -->|No| Existing[Existing policy: unknown is never replayed]
  Run -->|Yes| Queued[Append queued for the same ID]
  Queued -. exit .-> Available[terminals available -> emitQueue botId -> watchQueue -> isIdle -> requestDrain]
  Available --> Lane[Same-ID target lane, ordinary dispatch]
```

### Queued chart prompts closed at resume (AI stop S3, bug-paused-once-schedules-20261231)

Contract and state table: [lattice "AI stop"](../lattice/README.md). The chart sweep marks a prompt `repeatable: true` when a later sweep makes every line of it again.

| Function | Input → output / state | Failure boundary |
| --- | --- | --- |
| `receive` | optional boolean `repeatable`; `true` is saved on the direct row, `false`/absent saves nothing | another type: `MESSAGE_INPUT_INVALID` |
| `receive` | optional `roomSend` (1-64 chars), only for an Owner post to a Bot; saved as `room_send` on the direct row ([rooms.md](rooms.md#一回の送信は一行owner決定-k-vrq7g22026-12-31設計)) | otherwise: `MESSAGE_INPUT_INVALID` |
| `captureReceipt('user.post')` | drops `roomSend` before the strict conversation-module check (integration, c1b) | keeping it: every room send refused |
| `captureReceipt('direct.post')` | drops `repeatable` before the strict conversation-module check (the field is only between the Body and its receipts) | keeping it: `CONVERSATION_REQUEST_INVALID`, every chart prompt refused |
| `settleRepeatable()` → settled IDs | called by resume before the first drain (wired by integration). Takes each queued `repeatable` row through `claims` (after any attempt in flight), re-reads it and appends `stopped` if still `queued`; clears `backoff`, `executionSources`, `toMain` | an append error reaches the caller, which logs it and resumes anyway; the rows left `queued` are delivered once |

```mermaid
stateDiagram-v2
  queued --> stopped: settleRepeatable (repeatable only)
  queued --> dispatching: drain (every other row)
```

## A seat awaiting its user (a413, BugHub 7681 follow-up, Trony 2026-11-18)

Aiterm 0.70.72 refuses `pty_send` while a Claude seat has a question dialog open (`CLAUDE_SELECT_MENU_OPEN`, nothing typed). That seat is waiting on its user, not dead: execution maps the refusal to `BOT_AWAITING_USER` (409, `not_started`) and does no wake-first recovery (no observe, no close, no launch; delivery-details.md). The saved receipt stays queued, like `BOT_UPDATE_HOLD`: the dispatch wrapper turns it into `effect: 'not_started'`, no diagnostic, no `failed` status row, and `runSaved` appends `queued` for the same ID.

```mermaid
flowchart LR
  Dispatch["dispatchSaved: pty_send"] -->|"BOT_AWAITING_USER"| Mark["assembly: awaiting[target] = now; timer 60 s"]
  Mark --> Queued["same ID stays queued"]
  Queued -->|"drain: target awaiting and < 60 s"| Skip["target skipped (no status rows, no pty_send)"]
  Mark -->|"queue change of that Bot (its turn ended) or the 60 s timer"| Clear["awaiting cleared + requestDrain"]
  Clear --> Dispatch
```

| Piece | Contract |
| --- | --- |
| `awaiting` (assembly, memory) | Bot ID -> time of the refusal. Only skips draining that target for 60 s; nothing is stored. A body restart empties it and the next drain tries once. |
| Self-exit | Any queue change of the Bot, or the 60 s timer (`requestDrain`), clears it: the message is asked again when the dialog may be gone. A dialog that stays open keeps the receipt queued (visible as waiting), one `pty_send` refusal per minute, no relaunch. |
| Not done | The dialog is never answered or closed by BellTeam; Owner/Bot answer it on the seat's screen (screen input). |

Room posts (2026-12-20): the Owner's room post reaches this same receipt per recipient (parent `enqueueUserTurn` after the child `room.route`), so a busy seat (`SEAT_TURN_RUNNING`) or login wait leaves it `queued` like a direct post. Before this the room path used the child `userTurn` with no receipt and `failed` stayed. See [delivery.md](delivery.md#ownerの部屋投稿は親の耐久受領へ通すbot_awaiting_user2026-12-20).

Guard kept: "unknown is never replayed" protects against duplicate input. The proof is the remote case's self-exit; a terminal that never becomes available leaves the receipt queued (visible as waiting, with execution's `seatLaunch` notice saying why).

既子 direct append → direct.log.append（既registered effect/lease）→ 同親append → 保存ACK → 子の既emit一回。子はdirect JSONLへ書かない。親の既direct log writer一個をMollyが組み立てgetServices.directReceiptsへ供給する。新口未接続はCONVERSATION_EFFECT_UNAVAILABLEで拒否しローカル第二writerへ退避しない。

添付は同ID image_assetsに保存し、実行時に既assets.directory(owner)/fileを使う。user回答所有とBridgeの元session/event/seqは同ID recordに保持し、実行consumerへ渡す。recordUser=falseのonboardingはこの受領口へ無断で変換せず既経路。旧callback/native実参照の付替え0。

## exact接続契約

`DurableMessageReceipts({root,bots,assets,dispatch,onPending?,onMessage?,onError?,requireAccess?})`。`requireAccess({from,target})`は認証/操作資格だけを確認し、AI enabled/child admissionを呼ばない。onMessageは親の新受領/実行だけを通知する。子effectはappendFromChildで同writerに保存し、親の通知を省いて子の既emitを一回行う。親の同実体を`getServices().directReceipts`に入れる。既子初期化は直接writerを作らず同effectへ委譲する。

- `receive`/`sendmessage({from,target,message,image?,images?,executionSource?},{membersLease?})`、`enqueueUserTurn({target,message,images?,recordUser?})`、`receiveCallBridge(既Bridge閉入力)` → `{delivery:'queued'|'delivered',delivery_id,from,target}`。queuedは保存受領のみ、runningは捏造しない。recordUser=falseは既専用経路を維持する。
- Waiting for a limit ([limit-wait](../execution/limit-wait.md) Part 2): the `queued` answer of a Bot sender also carries `waiting: {code: 'BOT_RATE_LIMIT_WAIT', resetAt: ISO|null}` when the port `judgeLimitWait(botId, {cloneId})` (wired to `transport.judgeLimitWait`) answers a wait. Asked once after the durable save, bounded to 1 s; null, an error or a timeout leaves the plain answer. Nothing is stored and delivery is unchanged. Owner and scheduler senders are not asked.
- `pending() → 保存済record[]`、`dispatchSaved(deliveryId) → {delivery_id,delivery,dispatched}`、`drainTarget(target) → 同結果[]`（宛先1laneを起こすか、動いている同宛先laneの後に再確認）、`drain() → 全宛先laneの同結果[]`。drainの解決は全laneの完了であり、親はlaneを待たずに次のdrain要求を受けられる。StoreのdurableReceiptsはLF確定行だけ、不正ログ/重複IDは実行根拠にしない。
- `dispatch({record,images,queue,callbacks}) → Promise<{delivery:'running'|'steered'|'delivered'}>`。queueは既context/contextId/groupId/from/fromName/target/message（Bridgeはcallも）で元IDを維持。callbacksはonStatus/onInterim/onAnswer/onTurnEnd/onUserComplete。Kiroが元recordのfrom=userならturn、Bridgeなら元session/hintを含むnotifyへ接続する。通常はtop-level effect=not_startedだけ再開可能。加えて同dispatchのfailed callback後にexact typed stale-generation/not_started markerがある場合だけ同IDを再開する。それ以外unknown。入力済trackingを持つcallback後は再開しない。
- Assets use the same parent's existing `saveAll`/`directory`; fsync the saved asset and its directory before receipt. On dispatch, the parent resolves durable references and reads bytes with `readImageBytes`, then hands `{mime,data:base64}` to execution. Execution owns the UID1000-readable temporary copy and its existing cleanup; the private UID1001 saved path is not passed to the seat. The function/data-flow boundary is [saved-image handoff](../integration/message-receipt.md#saved-image-handoff-to-execution).

閉wire enumへqueuedを追加する共通MCP/HTTP返却はMolly担当。これをrunningへ写像しない。通常ready→drainのイベント接続も親担当。本source単体を親接続完了へ補完しない。

既executionSourceは親だけの一時参照としてdispatchへ渡し、本文JSONLへ保存しない。process再生成後に元authorityを捏造して復元しない。入力済callback後の実delivered/running追跡と、stale markerに該当しないfailed追跡は後着例外でqueued/unknownへ上書きしない。

親認可・同asset gate・実dispatcher・通常再開・closeの正本は[integration/message-receipt.md](../integration/message-receipt.md)を参照。親callbacksは同writerへ直接保存するため、会話child追跡不明だけで新規AI入力を待たせない。

### Not-started launch refusal waits with a growing delay (BugHub 3beb1932)

A launch refused with `effect=not_started` that has no release event of its own (for example `BOT_LAUNCH_FAILED`) is saved `queued` again. Its next ask now waits: `DurableMessageReceipts.backoff` (memory only) holds `{failures, notBefore}` per delivery ID; the wait is 1 s, doubling to 60 s. `drainTarget` skips an ID until `notBefore`, and one timer per refusal sets that entry's `notBefore` to 0 and then calls `onPending(deliveryId)` when the wait ends (the timer clock may fire up to 1 ms before `Date.now()` reaches `notBefore`; without the reset the drain would skip the ID and the spent timer would never ask again). Self-exit: an accepted launch, any terminal status, or a later refusal of another kind clears the entry; a restart tries once. A not-started refusal `BOT_NOT_FOUND` (the target Bot was deleted after the receipt was saved) is not a launch refusal: the receipt ends `failed` once and is never asked again. Hold (`BOT_UPDATE_HOLD`), awaiting-user, typed stale swap and remote-seat proofs are excluded: they keep their own release events and are asked at once. The per-dispatch diagnostic filing stays in `direct-receipt-assembly` (Molly). Test: `test/durable-message-receipts-backoff.test.mjs`.

### Rate-limit wait (stage2 s01; contract with Kilo/execution s02)

| Function | Input → output / state | Failure boundary |
| --- | --- | --- |
| Execution error `BOT_RATE_LIMIT_WAIT` (Kilo) | Thrown by dispatch when the target harness is known rate-limited and no fallback step is available: `{code:'BOT_RATE_LIMIT_WAIT', effect:'not_started', resetAt: ISO string}` with zero Aiterm call. | Only a not-started proof; anything after acceptance keeps the old policy. |
| `runSaved` + `waitUntilReset(id,target,resetAt)` | Same ID stays `queued` (no `failed`, no error report). Memory-only `backoff` entry `{rateLimit:true,target,notBefore,timer}`; one timer sets the entry's `notBefore` to 0 and calls `onPending(id)` at `resetAt` (min 1 s, max 6 h; missing resetAt = 6 h). `drainTarget` skips the ID until `notBefore`, so no execution call. | Restart: memory is lost, one ask is made and execution answers the wait again. |
| `releaseRateLimitWait({target?})` → ids | Public port for execution/accounts when a limit ends early (slot or fallback freed, Owner reset): clears the waiting entries (of `target` or all) and calls `onPending` once per ID. | Does nothing for IDs not waiting; never touches non-rate-limit backoff. |

Self-exit: resetAt elapses (timer), `releaseRateLimitWait`, acceptance, or any terminal status. Wiring of `releaseRateLimitWait` to the accounts clear / slot-free events is the parent assembly (Molly) and execution (Kilo); the parent also calls it when a member's harness, model or effort or the fallback list is saved ([limit-wait](../execution/limit-wait.md)). Test: `test/durable-message-receipts-rate-limit-wait.test.mjs`.
