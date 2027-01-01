# 直接メッセージの受領入口

## Saved-image handoff to execution

Function: `DurableMessageReceipts.runSaved` reads saved image references through the existing `readImageBytes` helper in the parent (UID1001), preserving its regular-file, O_NOFOLLOW and size checks. It passes ordered `{mime,data}` image objects with base64 bytes to the existing execution dispatch. The parent's private saved path is never borrowed by the UID1000 seat. Image preparation stays inside the existing dispatch failure boundary; an unproven failure remains unknown without replay rather than leaving a dispatching claim unhandled.

DFD: saved receipt/image reference → parent reads private asset bytes → `{mime,data:base64}` → unchanged transport image-data branch → seat-owned UID1000-readable temporary file → Aiterm/CLI → existing temporary-file cleanup after the turn. Saved assets remain durable and private; source/temporary-file ownership and delivery IDs do not change. Empty image lists preserve text-only dispatch. Historical unknown images are not resent.

Owner公開契約は2026-11-06の「耐久受領とAI実行を分ける」。共通MCP/HTTP・親接続はMolly、保存/履歴はN102、AI引渡しはKiro、ready/寿命はEpi。

| 共通機能 | 入力→出力 | 保持する失敗境界 |
| --- | --- | --- |
| MCP直接送信入口 | 閉引数・fresh送信者・解決済宛先/添付→既deliverMessage | sendmessageは不要なRoom一覧を取得しない。registry/本人/宛先/画像の検証は保持 |
| その他のMCP/Room操作 | 既fresh registry/Room→各担当窓口 | 既room認可/取得/失敗は変更しない |
| 耐久受領→AI | 同IDの保存結果→受領返却、未入力だけ通常ready後一回進行 | N102/Kiro/Epiの受領保存・pending・unknown非再送sourceが別途必要。Room一覧回避だけを保存/実行の成功にしない |

データフロー：`MCP→閉引数→registry.refresh→送信者存在→直接2toolは既target/画像解決→deliverMessage→耐久受領結果`。その他toolは従来のRoom refreshを経由する。`保存済同ID→受信待ち→通常ready→未入力一回の実receipt`は各所有者sourceを通して結合する。保存失敗・認可不成立・元入力unknownは成功や再送へ変えない。

本差分で受領返却型・保存schema・native再送/本番は変更しない。直接検証はRoom取得が拒否されても合法直接送信が既配送口へ一回届き、送信者不在は拒否される一接点。

## 緊急新規入力の接続

Root限定割当の実行3接点は[通常配送と未確認記録の分離](../execution/configuration-delivery.md)を正本とする。Owner通常チャット/peer→既保存→通常notify/turn→既現AI入力を、旧追跡不明だけで拒否しない。N102の唯一親writer/queued受領の組立は別の後続差分であり、この修理を待たせない。

## 親の唯一writerと通常再開（実装前設計）

| 親機能 | 接続・所有・失敗 |
| --- | --- |
| 一実体 | application-servicesがN102 DurableMessageReceiptsを一回生成し、conversationPorts.directReceiptsへ同参照を供給。子direct.log.appendは同writerへ。Roomは既所有 |
| 認可 | assemblyの現在の認証actorを純粋な既method/入力検証で捕捉。Bot送信者・usage/onboarding targetを保持。子admission/AI有効を受領の条件にしない。executionSourceは登録済親contextだけ、本文由来は採用しない |
| 添付 | assemblyの既asset gateを共有。親saveはmembersだけの短命contextで同gateへ入り、子writer/admissionを予約しない。削除は同gateが親/子の実save終端を待つ |
| 新受領 | 公開MCP/HTTP user/peer/Bridge→安定親receive→queued+fsync→queued返却。recordUser=falseは既onboarding専用経路。履歴read/旧制御/Roomは既facade |
| 実入力 | 同queued IDを耐久claim→fresh本人/明示AI許可→既transport turn/notify→実accepted。同callbacksは親writerへ保存、Owner実replyも保存。Bridge session/event/seq/hint保持。実入力前の既拒否だけnot_started、native例外はunknownを保持 |
| 通常再開 | onPending・conversation/executionのrunningavailable・AiControl保存後enabledが同nonblocking要求へ。mutex解放後にfresh execution ready/AI許可/closedを確認。会話の追跡不明だけを新規入力gateにしない。組立完了後初回一回。queued-not_started自己再試行/新timer/AIpoll無し |
| 終了 | drain要求のclosed化・AI購読解除→既起動失敗/通常close。元job/native/watch/callbackを付替えない |

DFD: `認証済actor→純粋な既認可→親一実体receive→同asset gate→同JSONL queued/fsync→同ID受領`。`onPending/既runningavailable/AI enabled→nonblocking request→exchangeMutex.waitForIdle→fresh execution/AI→同ID queued claim→fresh本人→通常transport→実callback/Owner返答→同writer→既履歴watch/通知`。`旧legacy/unknown/dispatching→保持`、`保存失敗→受領拒否/native0`、`明示not_started→queued保持・次の外部通常eventまで自己loop無し`。

N102 b0602e18の6case/35.790054msを継承。親の新規接続だけを追加検証し、全作者内部群は再走しない。本sourceを現用無停止採用の証明にしない。

正式conversation archiveは新effectsのliteral依存direct-log-record.mjsをpackagerの実closureへ含める。旧archiveの既56必須inventoryへ新依存を遡及追加しない。新親sourceと新conversationを同適用単位とし、旧親へdirect.log.append依存の新子を単品promotionしない。親新writerのJSONL watchを既履歴SSEへ接続し、子通知が無い親保存も表示へ届く。

親受領の入力検証は既requestsの純粋な入力部分を公開して再利用する。親受領のために偽のgeneration/operation/leaseを作らない。既IPC要求は元context検証を保持した上で同入力検証を呼ぶ。

新しい直接配送のonTurnEndも既TurnReportsへ接続する。親側の同保存store/transport/既routing設定を使い、元会話子のcallback/Room報告は付替えない。既報告確認は受領ACKを待たせず、新pollを足さない。

## 新conversation資材の閉inventory受入

59dのpackager実閉包importは通ったが、正式write_archiveの許可集合に新direct-log-record.mjsが含まれず、conversation42147177815は署名前に拒否された。既56必須を維持したまま、許可する追加sourceをこの一fileだけに限定する。DFDは `packager既56+literal1→閉manifest許可56又は57＋依存node_modules→write_archive/check_archive→署名`。旧56archiveの互換と未知source拒否を保持。fresh421dのbootstrap/sidecarは別単位で、この修理を追加gateにしない。


## Non-interrupting direct-writer handoff

| Function | Ownership and ordering | Failure boundary |
| --- | --- | --- |
| forwardConversationWriter | Keep the existing child writer object/onMessage and replace only its append entry. Capture its old appendQueue, enqueue subsequent records behind it, then forward every record to the registered parent single writer. | Invalid writer/forward callback changes nothing. A forwarded append failure rejects that call; the queue remains usable, as before. |
| ready | Resolve only after every pre-handoff local append has finished. Parent receipt intake/claim must remain disabled until this exact ready settles and the parent effect is registered. New child writes may wait on that IO barrier; native AI/job/callback ownership is not paused or replaced. | A rejected old queue prevents a successful handoff ACK. Never infer readiness from loaded source. |
| Child notification | After the parent append succeeds, call the same child's onMessage once, preserving its actor/operation async context. Parent appendFromChild suppresses duplicate parent notification. | Original save/notification failures are not swallowed into receipt success. |

DFD: existing child appendQueue -> captured old-write barrier -> same child append entry -> parent direct.log.append validation -> sole parent DurableMessageReceipts appendQueue -> original child onMessage. After the old-write barrier ACK, authenticated new input may use the existing completed parent receipt/claim/normal-ready assembly. Unknown/legacy IDs remain excluded. This source seam does not install the missing live421d parent effect-validator acceptance or ready subscription by itself; Epi's fixed runtime adoption must supply those exact contacts first. No whole-parent exchange or AI quiescence is the default.


## Exact not-started proof and failure-field connection

| Connection | Accepted data and ownership | Failure |
| --- | --- | --- |
| Runtime → conversation error frame | Existing code/outcome/status plus only closed sanitized callback failure fields. Preserve the exact normalInputPending v1 proof only with BOT_SESSION_UNCONFIRMED/effect=not_started, closed field set, exact stage/reason and typed delivery/bot/session/launch IDs. | Invalid proof does not become not_started; raw messages/stack/arbitrary causes/credentials are not added to the wire. Both channel endpoints must support this source. |
| Parent receipt → runtime | Before runtime invocation, existing local member/access preflight can prove not_started. After invocation, only a typed proof matching this receipt's deliveryId and target may leave it queued: normalInputPending v1, the stale-generation frame below, or `remoteSeatNotStarted` v1 ([remote seat not started requeue](../conversation/durable-receipt.md#remote-seat-not-started-requeue-2026-11-10-crust-f-seat-host)). `BOT_UPDATE_HOLD` ([update hold](../execution/update-hold.md) H2: refused by the facade or the deliver `check()` before any input is typed) is rethrown as `effect=not_started` without a tracking report, so the receipt stays queued and the hold release's `hold.watch → requestDrain` delivers it (BugHub 95f155b7, 709388db). | Code alone, wrong ID/target, unknown observation, or missing proof becomes unknown and is never replayed. |
| Normal ready | Reuse the completed nonblocking requestDrain/mutex/AI-enabled/current-execution readiness path. One request cycle at a time waits for exchange idle and kicks off `receipts.drain()` without awaiting its lanes, so a lane waiting on one target's acceptance never delays the next request (another target drains at once); kicked lanes stay tracked and `stop()` / `close()` await the cycle, the lanes and the writer queue, never a turn's completion ([close at Body shutdown](#close-at-body-shutdown)). A queued proof waits for a new external ready request, without a self-retry loop. | Do not use this full-consumer source as the standalone421d profile; Epi's independent wake-only profile retains the old startup behavior. Source: `src/direct-receipt-assembly.mjs` (integration module). |

DFD: new saved ID → durable dispatching claim → runtime pre-registration observation → exact bound pending proof → error-frame closed validation → same parent receipt queued → later ordinary ready → same-ID claim once. Native/legacy unknown remains retained. Existing sanitized mcp_error flows through both error-frame hops and the existing callback writer instead of being dropped; historical missing fields are not reconstructed. This is source connection work, not a new diagnostic API or a prerequisite for Epi's standalone runtime adoption.

## Typed terminal stale-generation requeue

| Function | Input → output / owner | Boundary |
| --- | --- | --- |
| Parent `DurableMessageReceipts.runSaved` | The top-level dispatcher may wrap an invoked error as `effect=unknown` while preserving the closed `executionError` frame. After the original `onStatus('failed')` callback has been durably saved, if no acceptance was observed and the exact returned frame is `EXECUTION_STALE_GENERATION` / `effect=not_started`, append `queued` for the same receipt ID. Parse the frame once and reuse it for the existing saved-failed classification. | A stale terminal without the failed callback stays on the old unknown path. Generic failed + BUSY/not_started stays failed. Do not infer from code alone, malformed frame, `effect=possible` or other codes. Accepted/running/delivered outcomes and nonmatching failed callbacks follow the old policy. Old unknown rows have no associated typed attempt proof and stay retained. |
| `SeatActivity.release/endWatch` → stable BODY watcher | Once release removes the active job/watch, the public `transport.watchQueue` emits the affected Bot ID. The started direct-receipt assembly checks `transport.isIdle(botId)` and calls the existing global `requestDrain()` once if any affected Bot is idle. | Busy queue changes do not drain. `EXECUTION_NOT_ACCEPTING` is skipped; execution running/available state changes already request a drain. Other read errors use `report` and never escape into the queue publisher. |
| Existing exchange-idle → same-ID target lane | The ordinary request waits for exchange idle and fresh ready/AI state; `receipts.drain()` then claims the queued receipt under its original target lane and that lane's order (Owner rows first, then saved order). | The lane stays nonblocking relative to other targets. No immediate stale-branch `onPending`, generic unknown retry, API, timer, or poll. |

DFD: invoked same-ID `dispatching` → original `onStatus('failed')` callback durably saves failed → parent error wrapper (`effect=unknown`, typed frame preserved) → exact terminal stale-generation/not_started + latest failed + no acceptance → durable same-ID `queued` → no immediate wake → SeatActivity release/endWatch removes the active Bot job and emits stable public queue change → `watchQueue` checks changed Bot `isIdle` → existing requestDrain → exchange-idle/fresh-ready → ordinary same-ID target lane. Busy events do not self-redrain; `EXECUTION_NOT_ACCEPTING` is skipped. A terminal marker without the failed callback and any other mismatch follow the existing failure policy; historical unknown remains excluded. The conversation body-resident implementation is adopted only through the next approved body swap. See the canonical conversation contract: [terminal stale-generation requeue](../conversation/durable-receipt.md#terminal-stale-generation-requeue).

## Bound direct failure reporting (2026-11-06 R isolated case)

| Function | Input/output and ownership | Failure boundary |
| --- | --- | --- |
| Parent direct dispatch reporter | First actual failed callback, dispatch rejection, or completion rejection plus the saved delivery ID/target → existing onError(error, closed context). One report per dispatch attempt. A turn-end failure (`turnCompleted: true`, [wait contract](../execution/wait-contract.md#turn-end-failure-public-error-fields-2026-11-09)) is the harness's own end, not a tracking failure: it files no report; the unchanged failed delivery status records that end. A confirmed stop (`code: 'BOT_STOPPED'`, e.g. an explicit restart closing the seat while the job runs; BugHub 95f155b7, 2026-11-15) is not a tracking failure either: it files no report at any stage; the `stopped` delivery status records it. A known-limited wait (`code: 'BOT_RATE_LIMIT_WAIT'`, execution refuses before any Aiterm call; harness-accounts.md "Known-limited hold") files no report either: dispatch rethrows it as `{code, effect:'not_started', resetAt}` (cause kept) so the receipt stays queued until `resetAt` or the release. A browser lost before any input (`code: 'BOT_BROWSER_WAIT'`, gemini-web-seat.md "Nothing typed yet") is rethrown the same way as `{code, effect:'not_started'}`: no report, the receipt stays queued and is asked again. | Preserve callbacks, accepted promise, original error and all delivery/ready guards. Reporting never changes admission or retries. |
| Accepted status diagnostics (95f155b7) | Execution failed status with tracking → reportOnce → directFailureReport before conversation callback normalization → diagnostic_log.execution_failure. Use only the fresh projection from [returnedExecutionFailure](../execution/wait-contract.md) for step and optional waitOutcome, turnCode, errorCode and waitFailureCode. | Omit null projections, raw text and extra fields. Accepted → completion unknown keeps SERVER_TURN_TRACKING_FAILED. No change to receipt fields, retry, exclusions or MCP diagnostics. |
| Stage code selector (`directFailureReport`, 2026-11-18, BugHub 95f155b7) | Closed context `{delivery_id,target,stage,accepted}` + the reported error → one closed diagnostic code, so each fingerprint (`code:module`) has one owner and closes when that owner's path is fixed. `accepted` is true only when the status callback carried execution's third argument (`admission: accepted`, `completion: unknown`); a `completion`-stage rejection is also accepted. Selector: accepted → `SERVER_TURN_TRACKING_FAILED` (unchanged code, so the 95f155b7 records, counts and history stay); stage `preflight` → `SERVER_DELIVERY_PREFLIGHT_FAILED` (conversation admission); error code `BOT_LAUNCH_FAILED` → `SERVER_DELIVERY_LAUNCH_FAILED` (execution wake); `BOT_SEND_FAILED` → `SERVER_DELIVERY_SEND_FAILED` (execution/Aiterm send); anything else (`BOT_DELIVERY_FAILED`, acceptance-stage errors) → `SERVER_DELIVERY_FAILED`. All four are module `conversation`, severity high, same `diagnostic_log` fields. **Unknown outcome (a444n, BugHub b740c850, Trony ruling 2026-11-19):** a not-accepted failure whose thrown error shows the words may already be in the CLI (`mcpRequestContext(error).outcome === 'unknown'` = a lost answer such as the 60 s MCP limit, `BOT_SEND_OUTCOME_UNKNOWN`, or Aiterm's 「再送しないでください」) is not a send failure: execution keeps the seat and the receipt ends `unknown`, never resent. It files under `SERVER_DELIVERY_OUTCOME_UNKNOWN` (conversation, severity `warn`, checked before the other not-accepted codes) and its `diagnostic_log` keeps the cause (`tool`, `request_phase`, `outcome`, `cause_code` e.g. `MCP_REQUEST_TIMEOUT`) read from the thrown error, because the status-stage failure object carries no `mcp_request`. Failures without that evidence (a refused or dead seat, a proven not-started input) keep the codes above. | A code is chosen by closed lists only; an unknown value falls to `SERVER_DELIVERY_FAILED`, never to an exception. Reporting, once-per-dispatch, skips (`turnCompleted`, `BOT_STOPPED`, `BOT_UPDATE_HOLD`) and the original status/error are unchanged. `restart_resume` (execution-dispatcher) is a separate stage and is not touched here. |
| Application diagnostics caller | Closed parent context → the code the selector chose (conversation module) with the existing diagnostic_log. Retain allowlisted code/cause, boolean returned flag, validated request/typed effect only; absent=null. A not-accepted `status`-stage failure with a different thrown error describes that thrown error: `failure` is its `diagnosticFailureDetails`, its closed Aiterm tokens (`aitermFailureCause`) fill `cause_code` / `evidence_code` when otherwise null, `returned` comes from its answered flag, plus `native_reason` when known. Without an Aiterm token `cause_code` takes the thrown `code` if it is on the closed cause list. `evidence*` / `remote_proof` are recorded for every stage code except the unknown outcome (there the reported error already is the thrown one) (BugHub 19f8721f r8: a Gemini Web browser error was logged as unknown because these were limited to `BOT_LAUNCH_FAILED`). | No message, stack, body, path, environment or arbitrary properties. No writer/store/API change. Generic error code never proves no input. |

DFD: saved direct receipt → existing normal transport → first original failed callback/rejection (+ `accepted` from the status callback's third argument) → (not accepted: a swap refusal on the thrown error — BOT_UPDATE_HOLD, or Aiterm's EXECUTION_STALE_GENERATION frame with effect not_started, the same proof durable receipts requeue on — files nothing; likewise a not-accepted BOT_NOT_FOUND (the target Bot was deleted after the message was saved, 2026-12-16, BugHub 3beb1932: a designed end, like BOT_IMAGE_UNSUPPORTED); else the thrown error's unknown-outcome evidence, else the failure object) → stage code selector → parent context projection → registered diagnostics.record (SERVER_TURN_TRACKING_FAILED for accepted-then-lost; SERVER_DELIVERY_OUTCOME_UNKNOWN (warn) for an unknown outcome; SERVER_DELIVERY_PREFLIGHT_FAILED / _LAUNCH_FAILED / _SEND_FAILED / SERVER_DELIVERY_FAILED for the rest) → existing diagnostics retention/admin read. Original status/error continues to the unchanged durable writer. Unknown stays unknown; historical missing evidence is not reconstructed. 2026-11-19 (BugHub 3beb1932, a447n): a launch the body swap refused before any input was filed as high SERVER_DELIVERY_LAUNCH_FAILED because the reporter checked the swap codes only on the status-stage object (code = delivery stage), never on the thrown error; the delivery was requeued and delivered after the swap. The reporter now also skips a not-accepted failure whose thrown error is that proof; remote not-started proofs and every other failure keep their codes. This repairs the invalid previous diagnostics code/module, not a demonstrated native delivery cause. 2026-11-18 (BugHub 95f155b7, Trony ruling): one `code:module` fingerprint bundled launch, send, delivery and accepted-then-lost failures, so any seat failure reopened it and no owner could close it; each stage now files under its own code (table above). The existing row keeps its fingerprint, counts and history and now receives only accepted-then-lost reports; no row is rewritten or migrated. 2026-11-09 (BugHub 95f155b7): Fable-limit turns the transport followed to their end were filed as SERVER_TURN_TRACKING_FAILED through the `status` stage; the reporter now skips `turnCompleted: true`, the same rule execution-failure-report and conversation-lifetimes apply. A genuine tracking failure never carries it, so real failures still report. The status stage receives execution's delivery-stage failure object (`code`/`delivery_error`/`mcp_error`, plus `turnCompleted: true` on a turn-end failure), not the original error, so its report keeps the closed stage code (`BOT_LAUNCH_FAILED`/`BOT_SEND_FAILED`/`BOT_DELIVERY_FAILED`); request detail of accepted failures is execution's `delivery_completion` report. One changed-contact privacy/correlation case validates the existing sink and preserved no-replay result.

## Coherent working-restart native supply

Function: normal Dockerfile installs official npm aiterm-mcp0.63.9 (Owner-approved source eec2c9f5) with the existing parent resume-only caller and registered rejection diagnostics. The native flag/refusal wire contract is unchanged. DFD: official npm0.63.9 → ordinary Docker build → same isolated Compose/state → saved actual prior-active reference → existing promptless require_existing_resume caller → real same-conversation resume/once known-gap summary. Idle/no-reference receive no automatic input. This replaces0.63.8's unavailable killed-working branch; never downgrade restart-origin records to0.63.8. No private overlay, new store or task body replay.

## Coherent retained-default resume supply (0.63.10)

Function: ordinary Dockerfile installs official Owner-approved native0.63.10/sourcecbfa41dc. Existing flag/refusal/caller remain unchanged. DFD: official npm0.63.10 → normal image → same isolated Compose/state → two actual prior-working references (normal explicit model/effort and vendor-default effort) → existing promptless resume-only caller → each original conversation and one known-JST-gap summary. Native strict launch-correlated UUID/model recovery and recorded vendor_default effort preserve actual origin; no guessed setting, new store, replay or fresh fallback. Records require0.63.10+, no downgrade. Existing idle/no-reference remain unselected.

## Combined resume / legacy host-controller supply (0.63.11)

Function: normal Dockerfile installs official Owner-approved native0.63.11/source5ba97054, containing accepted0.63.10 resume plus generalized routing. Existing BellTeam client name/caller remain unchanged to exercise the legacy host-controller alias; no opt-in migration or alias retirement here. DFD: official npm0.63.11 → normal image → standard isolated install/auth → ordinary management launch/close/configure through legacy bellteam predicate → one actual-working saved Codex conversation → one Compose restart → same-conversation reply to one known-JST-gap summary. Idle/no-reference untouched. Native non-BellTeam capability case and previous two-Codex0.63.10 proof inherited; only this changed routing contact is verified. Production reflection is a separate Root/Bell/Owner-gated operation.

## Work-summary authority for direct receipts (2026-11-08, Kiro with Molly's OK)

Function: the parent direct dispatcher passes `summaryAuthority` to the same `transport.turn` / `transport.notify` call. Its context holds only `{actor, rootMethod}` from the saved record: `from:'user'` → `{kind:'owner'}` / `user.post`, `from:'scheduler'` → `{kind:'scheduler'}` / `direct.post`, a Bot id → `{kind:'bot',botId}` / `direct.post`. Call-bridge records (`session_id`) pass none, because `call.receive` is not a summary root. Before this, direct receipts (most Bot and Owner deliveries) carried no authority, so `startWorkSummary` returned at once and no summary was ever started (execution/current-work.md).

DFD: saved receipt (from, target, delivery_id) → actor/rootMethod mapping (no lease, no callback) → existing transport accept → execution TeamBackgroundSummary → its own conversation operation reads the same saved record (`history.workInput`, context=direct, contextId=target) → one-line summary → existing currentWork DTO. No new writer, queue, wait or refusal.

## One filing per delivery and stage (BugHub 3beb1932)

`reportOnce` in the assembly's `dispatch` is per dispatch attempt. A refused launch is asked again by the receipt with a growing wait (conversation/durable-receipt.md "Not-started launch refusal"), so the assembly also keeps `filed`, a memory-only set of `deliveryId:stage:accepted` keys (at most 1000, oldest dropped): the same delivery files the same stage once, however many times it is asked. A different stage or an accepted-then-lost failure of that delivery still files its own diagnostic. A restart empties the set; one more filing per delivery may follow, then the same wait applies. No new port, state or stored record.

## Close at Body shutdown

Cause (e5, 2026-12-30): `close()` awaited every Owner turn's `job.completion`. UpdateHold leaves CLI turns running, so one mid-turn Owner DM or room post kept the Body until Docker's SIGKILL at 30 s. Closing after the transport does not help: `endTurnWaits()` parks the turn wait in a promise that never settles. Neither method awaits a turn completion; no timeout, no `process.exit()`.

Two methods (`src/direct-receipt-assembly.mjs`):

- `stop()`, at the early close step: set `stopping`, drop timers and watches, wake a pending `environmentReady` wait, await the drain cycle and the kicked lanes. Writers stay open, so a turn that ends during the later close steps still saves its reply and status.
- `close()`, directly before `conversationAssembly.close()`: `stop()`, set `closed`, await the saves already started and the writer queue.

| Seam | After `stopping` | After `closed` |
| --- | --- | --- |
| `dispatch()`: on entry, during the `environmentReady` wait, before the clone list, and directly before `transport.turn` / `transport.notify` (no await between) | throws `BOT_UPDATE_HOLD`, `effect: not_started`; the receipt stays `queued` | same |
| main-lane `deferred` port of `DurableMessageReceipts` | every target deferred, so held receipts are not rewritten | same |
| `onTurnEnd` (turn reports) | does nothing: no Jev or notify call during shutdown | same |
| `reportOnce` (all stages) | files nothing | same |
| `onStatus`, `onUserComplete`, `onInterim`, `onAnswer`, `onSummary`, `onStreamReply` | unchanged: saved | do nothing, so a late turn never writes `delivered` without its reply row |

SECTION guards: the dispatch gate protects a saved input from being handed to a Body that is leaving, and the `closed` guard protects the conversation log from a status without its reply row; both end with the process, and the next Body delivers every `queued` receipt.

The gate needs no `conversation` or `execution` change: `runSaved` already keeps a `BOT_UPDATE_HOLD` / `not_started` receipt queued without backoff.

| Receipt at SIGTERM | Next |
| --- | --- |
| `queued` | stays `queued`; next Body delivers |
| `dispatching`, input not yet given to the transport | gate: `queued` |
| input given, acceptance pending | the lane is awaited and saves the outcome |
| accepted, turn ends before `close()` | reply and status saved |
| accepted, turn ends after `close()` or later | row keeps its accepted status; the old Body writes nothing more |

Cost, stated: an Owner turn that ends after `close()` has no reply row from this delivery. SelfTurns does not pick it up (`startedOutsideDelivery` is false for an Owner envelope); stream seats are covered by MachineStream, and seats kept in `execution-activity.json` by restart-resume.

Check (i5): with a turn whose completion never settles, `close()` resolves; a completion between `stop()` and `close()` is saved; one after `close()` writes nothing; a dispatch after `stop()`, including one waiting on `environmentReady`, leaves the receipt `queued`.
