# 待機outcomeと設定適用の契約

所有者：キロ。接続先は[runtimeのseat-process](../runtime/README.md)、[Aitermのnative](../aiterm/README.md)。設定保存と完了観測を含む全体は[制御詳細](../../control-details.md)、[配送詳細](../../delivery-details.md)、[観測詳細](../../observation-details.md)を参照する。

## 席と非席で同じ待機結果を返す

`wait_process`はreceiptを返したAiterm世代のもの。待つ間、その配送jobか席ターンのwatchがその世代をpinする（[aiterm-generation-pin.md](aiterm-generation-pin.md)）。

**agent_wait（監査F9、aiterm-mcp 0.70.154）**: 配送jobの待ちは、そのjobがpinしたAitermのMCP接続で `agent_wait` を呼ぶ（`AitermTransport.waitStep`）。席ごとに待ち1本・timeout/runningは待ち直す・結果の項目と終わりの規則は、processの待ちと同じ（`aiterm.agent-wait-result.v1`）。使うのは、`wait_process` が `aiterm-wait` のflag（`--session --cursor --launch --input --input-ref --operation --timeout`。`--launch` は `expected_launch_id`。Aitermは起動世代のあるすべての受付に付ける）だけで、sessionが待つ席と一致するlocalの席（`seat_turns` の行に `session_id` は無いので、watchが席を渡す）。clientは、配送jobの待ちはjobがpin、席ターンのwatchはwatchがpin、forkはfork自身がpinしたもの。`agent_wait` を持たないAiterm、remoteのssh文字列、clientの無い待ち、呼び出しの失敗は、process（sudo→seat-exec→aiterm-wait-cli）に戻る。効果: 走っているターン1つにつき約60〜70MB（本番実測）。待ちの取り消し（watchの終了）はAbortSignalをMCPの要求まで渡し、Aiterm側の待ちも終える（`quiesce` が待たされない）。`agent_wait` の有無は、pinしたclientの `readToolSchemas` で読み、10分間覚える。呼び出しの失敗は10分processに戻すが、Aitermが返した断り（`aitermResponseReturned`。その席だけの事情）は次の待ちでまた試す。呼び出しの待ち時間は `wait_ms`+60秒（`AitermClient.call`）。

```mermaid
flowchart TD
  Descriptor["nativeが返したwait_process"] --> Share["席ごとに待ちのprocessは同時に1つ<br/>後から来た配送の待ちと、席ターンのwatchの待ち（seat_turnsの行にsession_idは無く、watchが席を渡す）は、前の待ちが終わってから始める"]
  Share --> Route{"clientがありagent_waitを持ち<br/>localのaiterm-waitか"}
  Route -->|"yes"| AgentWait["agent_wait（pinしたMCP接続・AbortSignal）"]
  Route -->|"no"| Caller["runWaitProcess"]
  AgentWait -->|"呼び出し失敗"| Caller
  AgentWait --> Outcome
  Caller --> Seat{"seatProject指定あり"}
  Seat -->|"あり"| Runner["SeatProcessRunner<br/>このcallerはacceptNonzero"]
  Seat -->|"なし"| Spawn["従来のprocess実行"]
  Runner --> JSON["stdout JSONを解釈"]
  Spawn --> JSON
  JSON -->|"不正JSON / SSH区間の喪失（exit 255）"| Restart
  Runner -->|"起動・取消・出力上限失敗"| Failure["待機失敗を返す"]
  JSON -->|"不正JSON / exit終了"| Failure
  JSON -->|"不正JSON / 外からのkill signal"| Restart["同じreceiptで待ち直し<br/>（下の「A wait killed from outside」「A wait whose SSH hop is lost」）"]
  Restart --> Route
  JSON --> Outcome["waitUntilDoneがoutcomeを解釈"]
  Outcome -->|"timeout / running"| Caller
  Outcome -->|"done"| Complete["ターンの待機完了"]
  Outcome -->|"error / rate_limited / その他"| TurnFailure["既存のターン異常を返す"]
  Failure --> FailedWatch["watchは失敗を診断へ記録<br/>native完了まで活動を保持"]
  FailedWatch --> Poll["既SeatTurnsの通常観測<br/>新しいpollは作らない"]
  Poll -->|"running / null / 未知状態"| FailedWatch
  Poll -->|"別のrunning turn"| Handoff["新watchを開始してから旧watch終了"]
  Handoff --> Poll
  Poll -->|"idle / 席消失"| Release
  TurnFailure --> Release
  Complete --> Release["配送 / watchの活動を解放"]
  Release --> Idle["whenIdleの待合せ終了"]
  Idle --> Configure["停止世代等を再確認しagent_configure"]
```

| 境界 | 入力・出力と失敗の責任 |
| --- | --- |
| `runWaitProcess(waitProcess, signal, {seatProject})` | native公開返却のexecutable/argsを実行し、stdoutのJSONをそのまま返す。終了値だけでJSONのoutcomeを捨てない。席での実行方式・環境・UID・取消はruntimeの機構へ委譲する |
| `createSeatProcessRunner` | 既定のnonzero拒否を維持する。既存のacceptNonzeroはwait callerと、observer-check/observer-readの終了分類（[observation](../conversation/observation.md#closed-reason-and-target)）が使う。起動・入力・取消・合計出力上限の失敗はJSONへ置換しない |
| `waitUntilDone` | `timeout/running`なら同じreceiptの待機を続ける。待ちのprocessが外からkillされ結果が無い時も同じreceiptで待ち直す（下の「A wait killed from outside」。そこでのidle規則は連続4回目のkillから）。`timeout/running`でも、機械席（stream readerあり）の席自身のstreamが「idle・pending無し」を120秒以上言い続けているなら続けず、`AITERM_TURN_UNSETTLED`（`waitOutcome: 'unsettled'`、`turnCompleted`なし）で追跡例外にする（下の「Stopが記録されなかったターン」）。`done`でだけ正常完了。`closed/error/rate_limited/not_taken`等は既存の終了異常へ写す |
| 受付後の追跡失敗の占有 | `nativeUnconfirmed`のjobは活動に残り`whenIdle`を拒否する。出口は明示restartのclosure、または失敗後に始まった有効な観測が同sessionをidle/absentと読むかdone（[control-details](../../control-details.md#受付後の追跡失敗の自己退役2026-11-11)）。履歴のcompletion unknownは保持 |
| `watchTurn` / `SeatActivity.whenIdle` | timeout/runningと追跡の実故障ではwatchを活動として保持する。実故障後は既SeatTurnsが現在turnのidle/消失を観測するまでconfigureへ進めない。別running turnには活動の隙間なく引き継ぎ、古いwatchのfinallyで新watchを除かない |
| `BotAdministration` / `reconfigure` | 保存希望値・pending・accepted・failedを区別する。acceptedは設定受付であり新turnの実modelを測った証明ではない |

直接callerはapplication-servicesのseatProject付き注入、AitermTransportの既定値、waitForTurnCompletionとwatchTurn。`aiterm-transport.mjs`からの既存再exportを保持する。会話callbackと既例外messageは維持する。

## 受付後の追跡失敗を会話へ渡す

```mermaid
flowchart LR
  Receipt["dispatch受付receiptをjobへ保存"] --> Wait["waitUntilDone"]
  Wait -->|"追跡例外"| Fact["job.waitFailureへ元例外を保持"]
  Fact --> Status["onStatus failed / 元error / 第3引数<br/>accepted・completion unknown"]
  Status -->|error.execution_failure| Integration["directFailureReport: validate and project to diagnostic_log only"]
  Status --> Conversation["conversationがdelivery_trackingへ保存・投影"]
  Wait -->|"native既知終了error / rate_limited"| Legacy["既failed / 元errorのみ"]
  Fact -->|"停止確定・後段保存の別例外"| Legacy
```

`onStatus(status, error, tracking?)`の第3引数は、receiptのあるjobのwaitUntilDoneが例外終了し、その同一例外がjob.failureを通って返る場合だけ、`{schema:'bellteam.delivery-tracking.v1', admission:'accepted', completion:'unknown'}`を渡す。元failed/stopped・元例外の同一性と伝播は保持する。native既知終了error/rate_limited、停止確定、受付前拒否、runningや途中経過・回答の保存失敗には付けない。timeout/runningは既待機継続のまま。本文・生receipt・process出力を第3引数へ含めない。

第3引数は入力受付の根拠と最終完了不明を表し、完了成功や再送許可ではない。直接user/Bot/通話/復旧・部屋のcallback転送、許可field保存・履歴投影はconversationが所有し、保存/public field名は`delivery_tracking`。既存履歴へ後付けしない。2引数callerは互換で、会話側の接続差分は同担当と統合する。関連fixtureは`test/delivery-tracking-status.test.mjs`。watch/設定適用/診断の既契約を変更せず、新timerや再送は作らない。

For accepted input with unknown completion, submit attaches a diagnostic to the failed status before integration reports it. The original wait failure takes precedence over later interim cleanup errors. Without a wait failure, the step identifies running-status publication, answer, delivery, turn end or other completion work. The existing tracking decision and all retries stay unchanged.

Execution owns the turn port validator `returnedExecutionFailure` in `src/execution-error.mjs`. It rebuilds a fresh object from step (wait, running, answer, delivered, turn_end, completion) and optional waitOutcome, turnCode, errorCode and waitFailureCode. Only known outcomes, corresponding AITERM_TURN codes, process/errno/execution codes and AITERM_WAIT_FAILED are accepted. Invalid step or absent object yields null. Unknown fields and unsupported values are omitted. Integration reads the projection before conversation callback normalization. No raw errors, IDs, text or extra persisted receipt fields.

## 設定適用失敗と待機故障の診断

```mermaid
flowchart LR
  Configure["BotAdministration.apply / 設定拒否・不明"] --> Report["executionFailureReport<br/>固定fieldのみ"]
  Configure --> Provenance["既MCP要求文脈・例外分類<br/>返却済み印・typed失敗の安全射影"]
  Provenance --> Report
  Tracking["配送の待機例外 / watch追跡故障"] --> Report
  Tracking --> Snapshot["配送wait例外の取得時<br/>job/group ID・停止要求・stopped・signal.aborted"]
  Snapshot --> Report
  Accepted["受理後の終端前失敗<br/>（回答読取・delivered通知・turn終了callback等）"] --> Step["delivery_completion<br/>job/group ID・到達step・安全code（AITERM_ / aiterm: CODE:）・MCP要求文脈"]
  Step --> Report
  Report --> Hook["reportError注入接点"]
  Hook --> Diagnostics["integration.Diagnostics.record / BugHub"]
  Hook -->|"診断保存失敗"| Preserve["元操作・元例外を維持 / 再送しない"]
```

reportErrorは任意constructor引数。設定失敗は`SERVER_MODEL_CONFIGURATION_FAILED`/bots、待機追跡故障は`SERVER_TURN_TRACKING_FAILED`/queueとして{code,module,diagnostic_log}を提供する。JSONは`bellteam.execution-failure.v1`の対象/工程、許可した元code、存在するexitCode/signal、既知waitOutcome（`unsettled`を含む。未対応値は固定unknown）、delivery_waitでは自前のmessage先頭`AITERM_TURN_*`コード（`turnCode`）とwait envelope（`{ok:false,code}`）の閉じたcode token（`waitFailureCode`）、その`failure`の`{kind,code}`（`waitFailure`。射影は`src/execution-error.mjs`の`returnedWaitFailure`だけが持ち、transportと報告が同じ規則を使う。`kind`は`process_probe`・`tmux`・`metadata`・`stale_generation`・`input_invalid`・`input_changed`・`other`で、それ以外は`waitFailure`を載せない。`code`は`kind`と別に判定し、`null`と、`^E[A-Z0-9_]{2,63}$`（`ENOENT`、`ERR_STRING_TOO_LONG`、`EXECUTION_BUSY`）・`UNKNOWN`・`timeout`・`output_limit`はそのまま、ほかは`UNKNOWN`にして`kind`を残す。Aitermの`probe`/`signal`は載せない）、適用outcome/effectと下記の配送wait文脈だけ。生message/stack/stdio/env/本文は含めない。不正JSONでも取得済みのprocess終了値とsignalを例外に残す。正常timeout/runningとnativeが返す既知の終了error/rate_limitedは、追跡機構の故障として報告しない。診断callbackの例外は操作結果を変えない。

`AITERM_WAIT_INVALID` (a444, BugHub 7681ba25 2026-11-19 03:35:21Z: a remote seat's waiter at body start ended exit 1 with no JSON, and nothing said which layer failed) also carries `waitLayer`, a fixed word read from the waiter's stderr and exit code only: `seat_command` (BellTeam's seat wrapper printed `BELLTEAM_SEAT_COMMAND_FAILED`: the seat environment or identity step failed, or the waiter executable could not be started (ENOENT), before the waiter ran; a464: Aiterm relayed a remote host's own node path as `wait_process`, fixed in Aiterm 0.70.79), `ssh` (exit 255: the SSH hop of a terminal seat's waiter failed), `waiter` (any other exit with stdout that is not one JSON line), `empty` (no output at all). No stderr text is kept. Used by: the BugHub owner to classify the next sample.

### Turn-end failure (public error fields, 2026-11-09)

A turn that the transport followed to its terminal and that ended with a harness error rejects with an Error that carries:
- `turnCompleted: true`;
- `waitOutcome: 'error' | 'rate_limited'` (`'closed'` for a seat proven gone after a lost link or whose CLI exited, `AITERM_TURN_CLI_EXITED`, below; it keeps `delivery-tracking.v1`);
- `failureCategory: 'rate_limited' | 'capacity' | 'transient' | 'other' | null` (Aiterm `failure.category`);
- `recoveryFailure`, only when continuation may run;
- message `AITERM_TURN_ERROR: …` / `AITERM_TURN_RATE_LIMITED: …` and `limitText`. These are raw vendor text: diagnostics never keep them.

Conversation words for a failed wait (a443, Owner 2026-11-19: the screen shows a plain failure, not a code). When the seat's record carried no error notice of its own, `waitForTurnCompletion` adds one `kind: 'error'` word: the text after `AITERM_TURN_ERROR: ` / `AITERM_TURN_RATE_LIMITED: ` (the harness's own reason), 「席が閉じられたため、このターンはここで止まりました。」 for `AITERM_TURN_CLOSED`, 「利用上限に達したため、このターンはここで止まりました。」 for a limit with no text, and 「このターンの終わりを確かめられませんでした。」 for any other outcome. The code itself never reaches the conversation (first case: Indivilia 2026-11-18 23:48:51Z showed the bubble `AITERM_TURN_CLOSED`). The conversation view renders the word as today (N102).

**Gemini Web producer** (`GeminiWebSeats.turn`, BugHub 7681ba25 r45): when `port.run` rejects **after** `sent` with `GEMINI_WEB_REPLY_TIMEOUT` (`waitOutcome: 'error'`, `failureCategory: 'other'`) or `GEMINI_WEB_RATE_LIMITED` (both `'rate_limited'`), the same Error gets `turnCompleted: true`. It keeps its `code` and message; no `recoveryFailure` or `limitText`. A rejection before `sent` (`thread still busy, nothing sent`) and every other code are not turn-end failures.

Aiterm turn-end errors have no `code`; Gemini Web ones keep their closed `GEMINI_WEB_*` `code`. The thrown Error is not passed to `onStatus`: the parent's `onStatus('failed', statusFailure)` gets the safe projection `{ code: <delivery stage>, delivery_error, mcp_error? }`, and it adds `turnCompleted: true` only when the Error has it (no other turn-end field, never the vendor text). A genuine tracking failure never has `turnCompleted: true`, so a consumer that reports tracking failures excludes it. Report classification of direct deliveries belongs to the conversation owner (N102, BugHub 95f155b7).

`delivery_wait`だけ、例外を取得した時点の`jobId`・`groupId`（UUID表記のみ）、`stopRequested`・`stopped`・`waitAborted`（booleanのみ）を任意fieldとして加える。groupIdはjob.info.groupIdで、直接配送のdelivery ID、部屋では共有メッセージID。jobIdとbotIdで部屋の対象を区別する。欠測値を作らず、job全体・receipt・signal.reasonは渡さない。値はinterim停止やjob.failureのawait前に取得し、後からの停止状態へ置換しない。watch/設定には文脈を加えない。`stopped: true`（確定した停止・明示再起動・メンバー削除がjobを止め、待ちを自分で中断した）時は報告しない。停止は配送状態`stopped`が記録し、追跡の失敗ではない（2026-11-15、BugHub 7681ba25: 21:53:01Z 明示再起動でbot-b5bd4ae7の待ちが中断され報告された）。明示再起動・メンバー削除の閉鎖中に待ちが`closed`で終わった時も、同じ確定した停止として報告しない。`retireSeatWork`は世代を進めた時点で旧jobへ`seatClosing`を付け、closeの返却後に`markStopped`する。Aitermの待ちは席が閉じたのをcloseの返却より先に知るため、その間に届いた`closed`は自分のcloseの結果である（a446、2026-11-19 BugHub 7681ba25: 04:50:10Z bot-0d7da1c1の明示再起動で、待ちの`closed`が04:50:15.993Z、pty_closeの返却が04:50:16.412Z。`stopped:false`のまま報告された）。報告の`stopped`は例外時点の値のまま変えず、`seatClosing`は報告の文脈にだけ渡す。既caller・export・設定・会話保存schemaは不変で、共通writerは従来のdiagnostic_log JSONを保存する。

`delivery_completion`（2026-11-08追加）は、受理済みの配送が終端前に失敗した時だけ一件出す（待機自体の失敗は既`delivery_wait`が出すので重ねない）。`jobId`・`groupId`、到達した`step`（`answer`/`delivered`/`turn_end`/`other`の固定値）、`errorCode`（大文字snake形式の元code、または`AITERM_`で始まる例外messageの先頭token）、存在する`mcp_request`（既`mcpRequestContext`の射影）だけを持つ。終端まで追ったturnの失敗（`turnCompleted: true`）は出さない（上の「Turn-end failure」。2026-12-24、BugHub 7681ba25 r45: Gemini Webの返信時間切れが追跡失敗として出ていた）。ターンが終わった後の `answer`/`delivered`/`turn_end` の失敗は `turnCompleted` を持たないので、従来どおり出す。理由: 会話側の`status`段の診断は配送stage（BOT_SEND_FAILED等）しか受け取らず、12:47 JSTのOwner配送（turnは正常終了）が原因欠測のnullだけで残ったため。分類・再送・会話保存は変えない。 例外: 意図した停止（本体更新のH11/H9、Ownerの停止・全体停止、明示の再起動・削除）は出さない。`job.failure`でjobの停止を確定してから判定し（transportの`submit`のcatch）、`BOT_STOPPED`/`AI_GLOBAL_PAUSED`は`completionFailureReport`も出さない（BugHub 7681ba25 r33、2026-12-20: ドライバのstopがstop()のmarkStoppedより先に`port.run`を中断し、停止が追跡失敗として出ていた）。実際の追跡失敗（`BROWSER_CDP_CLOSED`など）は従来どおり出す。

Aiterm returns tool errors as text `aiterm: <message>`. A code token in the form `aiterm: <CODE>: …` (e.g. `AGENT_SEND_BUSY`, and the transcript codes below) is also taken as `errorCode`. Free text is still excluded (2026-11-08 7681ba25: the first natural output had `step answer` with `errorCode UNKNOWN` because Aiterm's refusal carried no code).

### Answer read bound to the delivered input (2026-11-08)

```mermaid
flowchart LR
  Send["pty_send dispatch receipt<br/>input_id (Claude)"] --> Wait["completion of that turn"]
  Wait --> Read["readTurnAnswer<br/>pty_read agent_transcript + input_id"]
  Next["next input to the same seat<br/>(Owner, room, parent delivery)"] -.->|"no longer changes the target"| Read
  Read -->|"text of that input's turn"| Answer["delivered answer"]
  Read -->|"aiterm: AITERM_TRANSCRIPT_INPUT_PENDING / _REPLACED / TRANSCRIPT_*"| Fail["delivery_completion errorCode"]
```

Cause (7681ba25 / 95f155b7, bot-d0c6b7d9 14:34 JST): the unbound read means "the seat's latest turn". The Owner's next message started a new Claude turn 0.5 s after the answered turn ended (done 05:34:45.509Z, next input 05:34:45.988Z). Aiterm refused the read because the new turn was still active, although the answer existed. The delivery became BOT_SEND_FAILED. The read now passes the dispatch receipt's `input_id` when it is a 32-hex Claude input ID. Steer and non-Claude receipts carry none and keep today's read (Codex already binds by `turn_id`). The bound read and its codes are an Aiterm public addition requested from Elegg (`AITERM_TRANSCRIPT_INPUT_PENDING`, `AITERM_TRANSCRIPT_INPUT_REPLACED`). An Aiterm without it strips the unknown argument and behaves as before. No retry, wait or new guard is added. Fixture: `test/answer-input-bound.test.mjs`.

### Replaced answer of a completed turn (2026-12-10)

```mermaid
flowchart LR
  Done["completion of the turn that took this input"] --> Read["readTurnAnswer<br/>pty_read agent_transcript + input_id / input_ref"]
  Read -->|"text"| Answer["delivered answer"]
  Read -->|"aiterm: AITERM_TRANSCRIPT_INPUT_REPLACED<br/>(a later turn's result replaced this input's text)"| Empty["delivered, answer ''<br/>no delivery_completion diagnostic"]
  Read -->|"INPUT_PENDING / TURN_ACTIVE / other TRANSCRIPT_*"| Fail["delivery_completion errorCode"]
```

Cause (BugHub 95f155b7 / 7681ba25, delivery e81c72f0 to Trony, 2026-12-10 19:23:23 JST): the Owner's message started a 9-minute Claude turn, ten steered messages joined it, the turn ended, and the ten steers were delivered 5 ms after the starter's read got REPLACED. The seat's turn had completed and the message was consumed; only the starter's answer text was folded into a later result (Aiterm keeps one result per seat, observation-results.md). The read is only made after the completion, so REPLACED means "no own text", not "not delivered". `readTurnAnswer` returns an empty string; `recordUserReply` already adds no row for an empty reply. Aiterm attribution stays Aiterm's. Test: `test/answer-input-bound.test.mjs`.

### Answer read of a steer that started the next turn (2026-11-19, a445)

```mermaid
flowchart LR
  Steer["pty_send agent_steer receipt<br/>_meta aiterm/steer input_ref (no input_id)"] --> SWait["aiterm-wait --input-ref (as the receipt gives it)<br/>placement next_turn"]
  SWait --> SRead["readTurnAnswer<br/>pty_read agent_transcript + input_ref"]
  Later["next steered message<br/>already running its own turn"] -.->|"no longer refuses the read"| SRead
  SRead --> SAnswer["delivered answer"]
  SRead -->|"aiterm: AITERM_TRANSCRIPT_INPUT_PENDING / _REPLACED / STEER_NOT_FOUND / TRANSCRIPT_*"| SFail["delivery_completion errorCode"]
```

Cause (BugHub 95f155b7 / 7681ba25, Z111 lab 2026-11-19, Centi): 291 messages to one Claude seat every 0.5 s. Messages that arrived during a running turn were steered. A steer receipt carries no `input_id`, so when the steer started the next turn (`placement: next_turn`) its answer read was unbound, and the next steered message had already started a turn: Aiterm answered `TRANSCRIPT_TURN_ACTIVE`. 61 of 293 accepted deliveries failed at `step answer` and the seat's answer never reached the conversation. The failures ran from 04:33:35Z to 04:36:58Z, well after the execution module swap (04:33:34Z), so the swap is not the cause; single messages never steer and never failed.

`steerFollow` keeps the `input_ref` of the steer reference (16 lowercase hex, else null; Aiterm 0.70.107 removed `steer_id`, 2026-11-23, a532b2k2). `readTurnAnswer` passes it as `input_ref` on a Claude receipt (`vendor: claude`) or an ACP machine receipt (`harness` in `ACP_HARNESSES`: `antigravity-machine`, `cursor-machine`, `grok-machine`; Codex and non-ACP harnesses bind without `input_ref`), when there is no `operation_id` and no `input_id`, and when the completion's `steer.placement` is `next_turn` (same_turn and unknown placements never read: the turn's starter delivers the answer). The bound read and its codes are an Aiterm public addition (Kiro's contract, Elegg's implementation, chart a445a; extended to ACP machine seats in `kitepon/aiterm-mcp#126`): it returns the answer of the turn the steer started and is not refused or mismatched because a later turn is active or already completed. An Aiterm without it strips the unknown argument and reads as before. No retry, wait or new guard is added. Fixture: `test/answer-input-bound.test.mjs`.

`stopped`はBellTeam jobの扱い、`waitAborted`は待機signalの状態であり、nativeの停止完了証明ではない。停止操作の正規返却後に待機をabortすると、その例外も最終job.failureより前にこの診断へ届く。診断のcode・重大度・集約key・保存件数・再送抑止をこの識別追加では変えない。旧診断の原因や操作相関は遡って補完しない。合成の直接fixtureは`test/delivery-wait-diagnostic-context.test.mjs`。

共通code登録・writerとapplication組立ては統合担当が持つ。executionは既共通writerを使う診断公開接点をmodule.jsonへ登録する。新しい常駐処理・再試行loop・入力待ちの追加承認gateは作らない。

限定回帰は `test/aiterm-wait-process.test.mjs`。正常/nonzero JSONの両経路、汎用runnerの既定nonzero拒否、不正JSON・起動・取消・出力上限、timeout→running→doneのwatchとconfigure順を確認する。固定の権限entryだけを試験内で置換し、実際のNode子processのstdioと終了・取消を使う。native Aiterm・実席・本番設定は操作しない。

`configuration`だけ、`failure`へ既`diagnosticFailureDetails`の固定error_type/error_code/cause_code、`CONFIGURATION_NOT_APPLIED`がAitermのpicker拒否（a78、`error.refusal`）を持つ時はその`refusal {code, relaunch}`（codeは大文字snake tokenだけ。2026-11-15、BugHub b5159a79で拒否理由が残らずcause unknownになったため）、存在する`mcp_request`へ既`mcpRequestContext`の検証済み射影を残す。`responseReturned=true`は既Clientの返却済み印がtrueの時だけ。`configureFailure`はClientが対象sessionと完全schemaを検証して保持した4field receiptを、再度形を確認してoutcome/effectだけに縮める。欠測からfalseやnative受理を作らない。`error_type`が`TypeError`/`ReferenceError`/`RangeError`（コードの誤り。入力や相手の応答では起きない）の時だけ、`failure.site`へ最上段の1行の`src/<file>.mjs:行:列`を残す（2026-11-15、BugHub b5159a79でブレッディ席の変更がTypeError・原因不明のまま止まり、どの行か分からなかったため）。`src/`配下の`.mjs`の位置だけで、message/stack全体/関数名/引数/設定値/IDは追加しない。Aitermが返した失敗（`responseReturned=true`）では、`failure.aiterm_error_code`へAitermの記号の符号だけを残す（Clientが`_meta["aiterm/error_code"]`から得た`aitermErrorCode`、無ければ本文の頭の`aiterm: <CODE>:`/`<CODE>:`の大文字snake token。a401、2026-11-18：BugHub b5159a79の最新の行がAitermの返したplain Errorで、配送やゴールの失敗が残すこの符号を設定の失敗だけが捨てていたため）。それ以外の生message/stack/args/設定値/IDは追加しない。

RPC/connect失敗、typed失敗、untyped isErrorを識別する補助観測で、適用結果の分類・再送判断は変更しない。診断のcode/重大度/集約keyも不変。新要求の原ID照合とlocal終端は[設定要求の正本](configuration-requests.md)を参照し、旧原ID/launch欠測を補完しない。configurationだけ固定`CONFIGURATION_INTENT_SAVE_UNCONFIRMED`/`CONFIGURATION_STORAGE_INVALID`をfailureのcode/causeに許可し、加えて共通whitelist外でも大文字snake形式（`^[A-Z][A-Z0-9_]{0,99}$`）の元code/cause codeはそのまま残す（2026-11-08 b5159a79: Centiの設定失敗がerror_code unknownだけで原因が残らなかったため。code tokenは内部の分類名で本文・秘密を含まない）。新prepare未返却の安全な段階を記録する。任意messageや保存設定は記録しない。全体の接続は既execution→integration.diagnostics内。限定fixtureは`test/configuration-diagnostic-provenance.test.mjs`と`test/configuration-requests.test.mjs`。

## 修理の適用範囲と別の未実装機能

自動継続の親同期guardは内部options.admissionCheckを通常Messenger.sendmessage→transport.notify→submit→sendToSession→Client.pty_sendへ捕捉し、fresh await後と接続await後のSDK発行直前に再検査する。callbackは親の同operationだけに保持しchild DTO/履歴へ関数を出さない。別tool/launch/env/認証設定option併用は発行前拒否、guardの拒否をRPC応答不明へ変えない。元AI停止世代又は保存設定が変わった古い自動継続を発行しない。通常callerの未指定時の挙動は不変。

元の各設定拒否ではwaiterのexitCodeが保存されていない。この不良との一意相関、Cinderella08:40とエレグ08:51の利用復旧を、このsource修理の成功から補完しない。実故障後に現在状態がnullのままなら未完了として保持する。明示watch終了・close/restartの既取消経路は保持し、完了を推測して待機を解放しない。配送jobそのものの失敗結果は従来どおり失敗として返し、同じ本文を再送しない。

現在ターンを自動で区切り、同会話に適用して続きを一回起こす機能は別途設計する。必要な接点はMCP応答完了後の対象ターン限定終了、native完了の観測、通常配送による一回再開と全体停止・並行入力との整合。今回の修理は自動終了・自動再送・再開の仕組みを追加しない。

## MCP要求の応答欠測と再送抑止

```mermaid
flowchart TD
  Request["AitermClient.call / 正規tool"] --> Options["認証optionの組・併用を検査"]
  Options -->|"不正な組/別tool/env/launchProject"| NoRpc["固定not_issued / connect0・RPC0"]
  Options -->|"指定なし / legacy"| Connect["connect"]
  Options -->|"同一SDK参照と期待版を指定"| Bound["既SDK/同transport/接続完了を確認 / connectなし"]
  Bound -->|"切断/参照不一致"| NoRpc
  Bound --> Version["同じSDKのinitialize name/版を厳密照合"]
  Version -->|"不一致/欠測"| NoRpc
  Version -->|"一致"| Call["捕捉した同じSDKへcallTool一回"]
  Connect -->|"reject / call未発行"| Context["mcpRequestContext 元例外から安全射影"]
  Connect --> Call
  Call -->|"RPC reject / 応答不明"| Unknown["phase call / outcome unknown"]
  Unknown --> Context
  Unknown --> Preserve["dispatchで元例外を返す / wake・再送なし"]
  Call -->|"agent_auth / 許可した型付きisError"| Auth["元isError/structuredContentをconsumerへ保持"]
  Auth --> Strict["consumerが要求とschemaを厳密照合 / 自動再送なし"]
  Call -->|"その他のisError応答あり"| Returned["既aitermResponseReturnedと拒否分類"]
  Returned -->|"明示未送信・既復旧条件"| Recovery["従来の復旧経路"]
  Context --> Diagnostics["Rootの共通診断writerへ補助JSON"]
```

`src/mcp-request-context.mjs`の`mcpRequestContext(error)`は固定tool列挙と厳密key検証を持ち、`{phase:'connect',tool}`または`{phase:'call',tool,outcome:'unknown'}`の新object、無効ならnullを返す。call rejectでは元Error/code/stackと同一性を維持し、補助`error.mcp_request`だけを付ける。frozen例外やsetter失敗でもWeakMapの文脈で再送を抑止し、診断field付与の失敗で元例外を置換しない。SDK 1.32.2の切断は保留中の全callへ同一McpErrorを渡すため、既に文脈を持つ例外は、同じmessage/code/stack/instanceofを持つ呼び出しごとの派生object（`Object.create(error)`）を投げ、先のcallの来歴を上書きしない（最初のcallは元例外のまま）。再送・配送受付不明の意味は変えない。配送の「結果不明」を決めるのは同じファイルの`sendOutcomeUnknown(error)`一つで、この文脈の`outcome: 'unknown'`は`tool: 'pty_send'`の時だけ数える（配送で本文を運ぶcallはこれだけ。`pty_close`/`pty_observe`/promptなしの`agent_launch`の応答喪失は何も打っていない。型付き`effect=possible`と`BOT_SEND_OUTCOME_UNKNOWN`は従来どおり。BugHub 8c23f7cd r4）。`pty_send`だけは、休止中の機械席をcall内で起こす（Aitermのready待ち30秒＋入力）ため、SDK既定の60秒ではなく180秒のrequest timeoutで呼ぶ（BugHub 7681ba25: 入力済みの配送が60.0秒で失敗扱いになった）。返却済isErrorには付けず、下記auth例外を除く一般例外では`aitermResponseReturned`を保持する。短命`run-seat-aiterm-launch`のプロセス境界も同じ安全射影だけ転送する（プロセスを越えた例外object同一性は主張しない）。

本文・args/meta・自由message・IDは文脈に含めない。Rootは同じexportをimportし、既diagnosticRequestContextへ検証済JSONのみ追加する。既failure_stage/HTTP status/集約キーをこの補助fieldで変えない。module接続構造は既execution→integration.diagnostics/Aiterm.native/runtime.seat-process内で不変なので全体図の接続追加は不要。直接fixtureは`test/mcp-request-context.test.mjs`。元27bbのcall名/受付欠測、775e29の未保存ready理由は補完しない。

## 認証の型付き失敗保持

`AitermClient.call('agent_auth', ...)`は`aiterm.auth-response-error.v1`と`aiterm.auth-operation-error.v1`のisError結果だけを元objectのまま返す。前者はrespondの既契約、後者はstatus/cancelを追加した未公開native候補50588a973236ec85923c40fe1d107224a500fa1fの接点。Clientは値を成功へ変換せず、未知schema/別tool/一般拒否の既例外経路を維持する。RPC拒否は元例外とunknown文脈を維持し、再試行しない。

Rootの固定Rabbit adapterとusage consumerは、許可schemaの厳密key・要求action・harness・session_id・code/effectの対応を検証する。response-errorにはaction fieldが無いためrespond要求にだけ対応付ける。operation-errorはstatus/cancelと要求actionの一致を必須にする。全named status/cancelへ保存済みexpected_bindingを必ず渡す。単なるschema名一致で入力や再試行を許さず、不正な形や別対象は拒否/unknown停止として扱う。このClient差分自体はconsumerの厳密検証やnative修理の配布を完了させない。

既Onboarding/HarnessAuthのauthReceiptは新operation-errorを正常receiptへ採用しない。両callerを新管理consumerへ置換せず、元の認証入力検証・ログ非露出・一般失敗を保持する。保存データ・設定・export・module接続は不変。直接fixtureは`test/aiterm-auth-errors.test.mjs`、既response consumerの回帰は`test/auth-flow.test.mjs`を使う。

## Bound auth connection and structural capability

Function map: `OlrwRabbitAuth.prepare` → `AitermClient.prepareAuthConnection` → existing initialize → captured SDK/transport/PID → same-connection `tools/list` → binding-aware `agent_auth` declaration → process-local capability cache for that exact SDK/transport/PID. No server release/version comparison, host-controller routing capability, or authentication operation is used for negotiation. The SDK remains the return value for the existing management metadata reader.

Data flow: fixed approved profile → one connection → bounded paginated discovery → validate input action/harness/session/relogin, strict nine-field binding (including nullable launch and positive integer PIDs), digest and closed response alternatives, success v1 and auth_ui v1 declarations → cache connection only → existing asynchronous preparation completes → synchronous usage/Owner gate → synchronous cached SDK/transport/PID identity check → captured SDK.callTool once. Replacement/closed transport or changed PID cannot inherit the cached capability. No await/discovery occurs between the final gate and auth issuance. No reconnect/replay on failure.

`expectedAuthConnection` binds `agent_auth` only; env/launchProject/other-tool combinations are rejected. The retired `expectedAuthServerVersion` argument is rejected, never compared to a release. Errors `AITERM_AUTH_CONNECTION_ARGUMENTS`, `AITERM_AUTH_CONNECTION_UNCONFIRMED`, and `AITERM_AUTH_CAPABILITY_UNCONFIRMED` have effect `not_issued` before an auth RPC. Declaration reads are not auth issuance. Existing native result/binding validation is still required; an SDK error masking a typed native response stays uncertain with no replay.

Native ownership confirmation: Elegg `auth-contract-06311.json` (host-controller-generalization-20261106), no native contract change. Only respond atomically enforces expected_binding/digest; status/cancel do not acquire that property from schema advertisement. Authenticated/session:null may legitimately have null binding. Existing Owner/actor/lease/secret/budget checks remain with their current owners. Management plan target.version is retained as legacy profile metadata, not a compatibility gate. No SSH/credential/production authority is added.

Packaging closure: capability helpers and the process-local cache live inside the already packaged src/aiterm-client.mjs. No new runtime import/module inventory is required; the existing execution manifest and fixed source collector already include that file. Test-only schema fixtures are not product payload inputs.

## Stopが記録されなかったターンで待ちを終える（anis-deliveries-stuck、2026-11-28）

事実（アニス、fox Windows、2026-11-28 00:14 JST）：席はAiterm 0.70.118で起動し、そのclaude-settingsのStop hookは0.70.118のlib配下を指していた。23:29 JSTの更新がそのlibを消したため、00:14のターン終わりでhookが`Cannot find module`で失敗し、Aitermの終了記録が付かなかった。席のstreamは`result/success`と`state idle, pending []`を示していたが、Aitermは`TRANSCRIPT_TURN_ACTIVE`を返し続け、`aiterm-wait`は`running`を返し続けた。BellTeamの待ちには出口が無く、7件の配送が6時間`running`のまま残った。Aiterm側（hookの指す先の保持、streamのresultによるターン完了）はエレグの修理。

```mermaid
flowchart TD
  Wait["#followTurn: aiterm-wait"] --> Out{"outcome"}
  Out --> |"done / error / rate_limited"| Existing["既存の経路"]
  Out --> |"timeout / running"| Idle{"machineStreams.idleFor(session) >= 120 s"}
  Out --> |"killed from outside, 4th in a row or later"| Idle
  Idle --> |"いいえ（動いている・streamを読めていない・machine席でない）"| Wait
  Idle --> |"はい"| Unsettled["AITERM_TURN_UNSETTLED（追跡例外）"]
  Unsettled --> Tracking["onStatus failed + delivery_tracking {accepted, completion unknown}&lt;br/&gt;席の活動と待ちの順番を解放"]
```

| 項目 | 内容 |
| --- | --- |
| `MachineStreamReaders.idleFor(session)` | readerの最後の読みが2回分のlong poll（60秒）以内で、現行launchのstateがidleかつpending無しの間、その継続msを返す。それ以外はnull。stateがidle以外になるか、pendingが出ると0から数え直す |
| 守るもの | 受理済みの配送を、実際には終わっている席の上でいつまでも`running`にしておかないこと。席のturn表示と次の配送の順番待ち（席ごとに待ち1本）が詰まる |
| 出口 | 追跡例外で配送のjobが終わり、`#takeSeatWait`のreleaseが働く。席のstreamが動く（idle以外）限り、何も変えない。TUI席・fork・readerの無い席は従来どおり（idleForがnull） |
| 完了の意味 | 答えは不明。配送は受理済みのまま`completion unknown`で、再送はしない（既存の追跡例外の扱い） |
| 値の所有 | idleSince/seenAtはreaderのメモリのみ。保存しない |

## Our own restart close ends the wait (BugHub 95f155b7, 2026-12-10)

Fact: Viper's planned `restart_session` (macbook, 23:27 JST) closed the seat while delivery 265c3c13 (a nudge steered into the running turn) was waiting. The wait process died before `pty_close` returned and gave no outcome, so `#followTurn` threw `AITERM_TURN_UNDEFINED` (`waitOutcome` undefined). The job was not yet marked stopped (that waits for the confirmed close), so the delivery ended `BOT_DELIVERY_FAILED` with no cause and filed `SERVER_TURN_TRACKING_FAILED`.

```mermaid
flowchart TD
  Restart["retireSeatWork(bot): job.seatClosing = true"] --> Close["pty_close issued"]
  Close --> Wait["wait process ends"]
  Wait --> Out{"waitOutcome"}
  Out --> |"closed or none, job.seatClosing"| Stop["waitForTurnCompletion marks the job stopped, then throws BOT_STOPPED"]
  Stop --> Status["submit emits stopped without unknown tracking; native release still follows confirmed closure"]
  Out --> |"other"| Fail["existing tracking failure + diagnostic"]
```

| Item | Content |
| --- | --- |
| Owner of the flag | `retireSeatWork` sets `job.seatClosing` on the seat's jobs before any close is issued (a446); nothing else sets it |
| Typed end | a wait failure with outcome `closed` or none while `seatClosing` ends as `BOT_STOPPED` (status `stopped`, no resend, same as the confirmed-stop path) |
| Report | `executionFailureReport` returns null for the same pair; any other outcome during the close (for example `error`) is still reported |
| Self-exit | the restart relaunches the seat and later deliveries use the new session; the flag lives on the retired job only |

## A wait killed from outside (BugHub 7681ba25 / 95f155b7, 2026-12-31, bug-39f23a1d88ed-r54)

Cause (Enikk, c3; kernel log and reproduction): the memcg OOM killer killed the wait tree of a remote seat (seat wrapper and ssh, 06:48 JST). The wait only reads the turn's record from a cursor, so only the reader died. `#followTurn` let the resulting `AITERM_WAIT_INVALID` (signal `SIGKILL`, no JSON) end the job: the delivery was saved as failed / completion unknown and the sender was told so.

Rule: **a killed reader says nothing about the turn. The Body reads again from the same receipt.**

A wait is "killed from outside" when all three hold. Anything else keeps today's path.

| Condition | Why |
| --- | --- |
| the error is `AITERM_WAIT_INVALID` (no JSON line) | a waiter that printed a result is read as that result, whatever ended it |
| its `signal` is `SIGKILL`, `SIGTERM`, `SIGHUP` or `SIGINT` | these are sent to a process. `SIGABRT`, `SIGSEGV`, `SIGBUS` are the waiter's own crash and stay failures |
| neither the caller's signal nor the leaving signal is aborted | our own ends never reach this: the runner rejects an aborted run with `ABORT_ERR`, and `waitStep` parks a leaving engine |

| How the wait ended | Seen as | Next |
| --- | --- | --- |
| stop / restart / delete of the job (caller's abort) | `ABORT_ERR` from a running wait; `AITERM_WAIT_STOPPED` when the abort lands in the delay | unchanged |
| killed while our own restart / delete closes the seat (`job.seatClosing`, signal not yet aborted) | `AITERM_WAIT_INVALID` + signal | not read again: ends as `BOT_STOPPED` ("A wait whose SSH hop is lost") |
| Body shutdown (leaving) | parked, also when an outside SIGTERM reached the child and the Body together: the restart delay below is woken by leaving | unchanged |
| ssh exit 255 (`waitLayer: ssh`) | `AITERM_WAIT_INVALID` | wait again ("A wait whose SSH hop is lost") |
| waiter exit 1, `seat_command` (exit code, no signal) | `AITERM_WAIT_INVALID` | unchanged: tracking failure + diagnostic |
| JSON `ok:false` / unknown outcome | `AITERM_TURN_*` | unchanged |
| killed from outside | `AITERM_WAIT_INVALID` + signal | wait again |

```mermaid
stateDiagram-v2
  [*] --> Waiting
  Waiting --> Ended: JSON done / error / rate_limited / other
  Waiting --> Waiting: JSON timeout / running (n = 0)
  Waiting --> Delaying: killed from outside (n = n + 1)
  Delaying --> Waiting: delay passed, same receipt
  Delaying --> Unsettled: n >= 4 and seat stream idle >= 120 s
  Delaying --> Aborted: caller's abort (AITERM_WAIT_STOPPED)
  Delaying --> Parked: engine leaving
  Waiting --> Failed: exit without JSON / crash signal
  Waiting --> Aborted: caller's abort
  Waiting --> Parked: engine leaving
```

- **Delay, no tight loop**: 1 s, 5 s, 25 s, then 60 s for every further consecutive kill. Any wait that returns JSON sets `n` back to 0. The delay ends at once on the caller's abort or on leaving. There is no attempt limit: giving up would report a failure for a turn that may be running.
- **Way out when every new wait is killed**: the delivery stays `running`, which is what is known. It ends by the first wait that survives (`done`, `closed` for a gone seat, ...), by the Owner's stop or restart, by Body shutdown (the next Body resumes it), or by the idle rule. The Body runs at most one wait per seat and, after the short delays, starts one per 60 s. If the ssh ControlMaster dies too, the pipes close at once and the `aiterm-wait` on the terminal is expected to live on to its 600 s deadline (inferred), so about 13 can overlap there at worst.
- **Stream idle rule** (`STREAM_IDLE_SETTLE_MS`): applied only from the fourth consecutive kill (the one that leads to a 60 s delay), then `AITERM_TURN_UNSETTLED` as for `timeout/running`. A remote kill is noticed only at the waiter's 600 s deadline (ssh ControlMaster holds the pipe), so the seat may long be idle while its answer is still unread, and that stays true after a second kill; the new wait reads it. A seat without a stream reader has no such exit. Before this change a killed wait became `nativeUnconfirmed` and the next valid idle read retired the job; now only a surviving wait, stop / restart or shutdown ends it.
- **Records**: nothing is written for a killed wait (no `waitFailure`, no `delivery_wait` diagnostic, no status change). Each restart writes one stderr line, `BellTeam Aiterm: wait killed (SIGKILL), waiting again (n): <session>`, read by whoever traces the Body log.
- **Late read**: the new wait may start after a later input reached the seat. It relies on Aiterm keeping each input's own boundary (bug-39f23a1d88ed-r54/e1-elegg-aiterm-fix); steer waits are bound by `input_ref` as before.
- **Kill on the remote host itself**: ssh exit 255 is read again as a lost hop (next section); exit 128+n without a signal here stays a failure; no occurrence has been seen.

Ports: none added or changed. `runWaitProcess` already carries `code`, `exitCode`, `signal`. The change is inside `#followTurn` (`src/aiterm-transport.mjs`), so deliveries, seat-turn watches and forks get it alike. Test: a wait that ends by a signal without JSON, then `done`, completes; exit 1 still fails; abort and leaving during the delay.

## A wait whose SSH hop is lost (BugHub 7681ba25, 2026-12-31, bug-39f23a1d88ed-r56)

Fact: at 20:30:42 JST the home network was down (20:29:38-20:31:29). The wait of delivery 638dc01d (a terminal seat on the Mac) ended `AITERM_WAIT_INVALID`, `waitLayer: ssh`, exit 255, no signal, and the delivery was saved as failed / completion unknown.

Rule: **a lost hop says nothing about the turn**, for the reason a killed reader says nothing: the wait only reads the turn's record from a cursor. The Body reads again from the same receipt. The remote `aiterm-wait` exits 0, 1 or 3-8 and prints one JSON line, so exit 255 without JSON is the SSH hop itself (or a kill on the remote host, which the hop reports as 255).

| How the wait ended | Read again | Why |
| --- | --- | --- |
| `AITERM_WAIT_INVALID` with `waitLayer: 'ssh'`, neither the caller's signal nor the leaving signal aborted | yes | the hop failed, not the turn |
| killed from outside (the section above) | yes | unchanged |
| `seat_command`, waiter exit 1, any other exit without JSON, a JSON line | no, unchanged | the waiter or the seat environment answered; no reason shown that the turn is unharmed |

A lost hop takes the path of a killed reader: the same consecutive counter `n`, the same delays (1, 5, 25, then 60 s), nothing recorded, the same stream idle rule from the fourth, one stderr line `BellTeam Aiterm: wait lost (ssh), waiting again (n): <session>`. A hop that stays refused (terminal off, or a key or host key that no longer works) costs one ssh attempt per 60 s plus its 15 s connect limit, per waiting seat, until one of the exits under "Self-exit". There is no attempt limit and no time limit: a sleeping Mac may still finish its turn, and failing that delivery would be this bug again (ruling on the audit, 2026-12-31).

One case is not read again:

- **The job's seat is being closed** (`job.seatClosing`: explicit restart or member removal). The lost wait is thrown, and `waitForTurnCompletion` ends it as `BOT_STOPPED`, the existing rule of "Our own restart close ends the wait". This holds also when the terminal does not answer the close: it is the Owner's way out. A killed reader follows the same rule.

### A terminal that comes back without the seat

Reading again is not enough after a terminal restart. The seat's records survive on disk, and `aiterm-wait` looks only at them: for a seat with records and no process it answers `timeout` every time (probe with aiterm-mcp 0.70.206, 2026-12-31: a metadata file and an empty event file, no tmux session, gave `outcome: timeout`, exit 3). The delivery would stay `running` for ever.

So a loop that has lost its wait (killed or hop) keeps the fact `lost`. While `lost`, each JSON `timeout`/`running` is followed by one `pty_observe` of the seat on its route:

| `pty_observe` answer | Meaning | Next |
| --- | --- | --- |
| `exists: false` and `state: 'missing'` | no seat and no stop or hibernation in progress (those answer `state: 'unknown'` or `'hibernated'`) | end `closed` |
| `state: 'hibernated'` | a hibernated seat runs no turn | end `closed` |
| `state: 'dead'` (`exists: true`; the pane or the CLI has exited) | the seat is there but runs no turn | end `closed` |
| `launch_id` and the receipt's `launch_id` are both set and differ | the seat was launched again; this turn's seat is gone | end `closed` |
| `exists: true`, `state` `busy` / `idle` / `blocked`, with the receipt's launch (or the receipt names none) | the seat survived the loss | clear `lost`, keep waiting |
| the call fails, or anything else (`state: 'unknown'`) | nothing is proven | keep `lost`, keep waiting, ask after the next `timeout`/`running` |

"End `closed`" is the existing `closed` outcome: `AITERM_TURN_CLOSED`, delivery failed, the existing words, no resend. Whether it is also a tracking failure is the next subsection. The wait result is checked the same way: when `receipt.launch_id` and the result's `launch_id` are both set and differ, the turn ends `closed` (the terminal's wait command passes no `--launch`).

The observe goes through `client ?? this.client` (both routed by `RemoteSeats.route`; `client` is null for a wait without a pinned job client). It takes `AbortSignal.any([signal, leaving])`: leaving parks, the caller's abort throws, and neither waits for the 60 s request limit.

The check comes only after a read, so a turn that ended before the terminal went down still delivers its answer: that read returns `done`. It can take up to one wait (600 s) after the terminal returns. A loop that never lost a wait never observes.

### A seat proven gone after a lost link is a turn end, not a lost end (bug-39f23a1d88ed-r57)

Fact: 2026-12-31 22:51 JST a terminal (fox-windows) was restarted from the Start menu during a turn. The wait was lost (ssh) at 22:52:42, read again, returned at 23:02:51, and `pty_observe` answered that the seat was gone. The end was known, but the rules still filed `SERVER_TURN_TRACKING_FAILED`.

Rule: the turn **ended with the seat** only when all three hold: the loop lost the **SSH hop** (not only a locally killed reader) and has not seen the seat alive since; the last read was of the **receipt's own launch** and answered `timeout` / `running`; and `pty_observe` then showed the seat gone or relaunched. The `closed` error then carries `turnCompleted: true` (the existing "Turn-end failure" field) and nothing is filed.

| `closed` reached by | `turnCompleted` | Reports |
| --- | --- | --- |
| hop lost, own-launch `timeout` / `running`, then `missing`, `hibernated` with reason `native_vanished`, or relaunched | true | none |
| hop lost, then `hibernated` with reason `idle_timeout` (a deliberate sleep needs a settled turn, so an end our read did not find is really unknown) | absent | unchanged: tracking failure |
| hop lost, then `dead` (the pane or CLI exited), the receipt's launch | not ended here; the exit check ends it with `true` | none: ["The CLI exits during a turn"](#the-cli-exits-during-a-turn-bug-dead-ai-turn-never-ends-20270101) |
| the wait result names another `launch_id`, whatever its outcome (`aiterm-wait` without `--launch` reads the current launch, so this turn's record was never looked at), or names none | absent | unchanged |
| only a killed reader (the terminal stayed connected), any seat answer | absent | unchanged |
| no wait lost, or the seat was seen alive after the loss | absent | unchanged |
| our restart / member removal | — | unchanged: `BOT_STOPPED` |

Effects of `turnCompleted: true`: `delivery_wait`, `seat_watch`, `delivery_completion`, the parent receipt (`direct-receipt-assembly.mjs`, no change there) and `recordDeliveryFailure` file nothing; the job is `nativeTerminal`, so `SeatActivity` is released at once. **The failed status still carries `delivery-tracking.v1`** (accepted / completion unknown) for this end (`waitOutcome: 'closed'` with `turnCompleted`): the input was accepted and may have done part of the work, and the apps choose the label by it. The words and no-resend are unchanged. One stderr line records the end with state, reason and seconds since the first lost hop: `BellTeam Aiterm: turn ended with the seat (<state>, <reason>, <n>s after the lost hop): <session>`.

**Known limit:** exit 255 is also what a kill on the terminal itself looks like, and the hop stays lost until the seat is next seen, up to one read (600 s) after a short network cut. A real crash in either case files nothing; the conversation and the sender are still told, and the stderr line finds the case.

Loop state: `lost` becomes none / killed / hop. A hop makes it `hop`; a later kill keeps `hop`; seeing the seat alive clears it.

```mermaid
stateDiagram-v2
  [*] --> None
  None --> Killed: reader killed
  None --> Hop: ssh hop lost
  Killed --> Hop: ssh hop lost
  Hop --> Hop: reader killed
  Killed --> None: seat seen alive
  Hop --> None: seat seen alive
  Hop --> EndKnown: own-launch read, then missing / native_vanished / relaunched (turnCompleted, no report)
  Hop --> ExitCheck: dead seat of this launch (left to the exit check)
  Hop --> EndReported: idle_timeout, or a result naming another launch (closed, reported)
  Killed --> EndReported: seat gone (closed, reported)
  None --> EndReported: Aiterm closed (reported)
```

A Body restart drops `lost` with the loop: the resumed wait has not lost anything, so such an end is still reported (the safe side).

**Not in this repair: checking as soon as the terminal returns.** The seat is observed only after a read, so that a turn that finished before the loss still delivers its answer; the read itself waits up to 600 s. Checking earlier needs a short-deadline read from Aiterm or a second, parallel observation. The delay stays.

### Lost hop: function

```mermaid
flowchart LR
  Wait["ssh ... aiterm-wait (receipt cursor)"] -->|"JSON"| Out["outcome"]
  Wait -->|"killed / exit 255: lost = true, n + 1"| Delay["delay"] --> Wait
  Out -->|"done / error / other"| End["existing turn end"]
  Out -->|"timeout / running, lost"| Observe["pty_observe (routed)"]
  Observe -->|"seat gone or relaunched"| Closed["AITERM_TURN_CLOSED"]
  Observe -->|"seat there: lost = false / unproven"| Wait
  Out -->|"timeout / running, not lost"| Wait
```

### Lost hop: data flow

```mermaid
flowchart LR
  Receipt["job receipt (session_id, launch_id, cursor, wait_process)"] --> Follow["#followTurn (memory: n, lost)"]
  Follow -->|"wait_process"| Hop["ssh"] --> Remote["aiterm-wait on the terminal: reads the turn record"]
  Remote -->|"one JSON line (outcome, launch_id)"| Follow
  Hop -->|"exit 255, waitLayer ssh"| Follow
  Follow -->|"session_id"| Observe["pty_observe: client ?? this.client"]
  Observe -->|"exists, state, launch_id"| Follow
  Job["job.seatClosing (restart / removal)"] --> Follow
  Follow -->|"result, AITERM_TURN_CLOSED or BOT_STOPPED"| Delivery["delivery job"]
```

### Lost hop: state

```mermaid
stateDiagram-v2
  [*] --> Waiting
  Waiting --> Ended: JSON done / error / rate_limited / other
  Waiting --> Waiting: JSON timeout or running, not lost (n = 0)
  Waiting --> Delaying: killed or hop lost (n = n + 1, lost)
  Waiting --> Checking: JSON timeout or running, lost (n = 0)
  Checking --> Waiting: seat there (lost cleared) / unproven (lost kept)
  Checking --> Ended: seat gone, hibernated or relaunched (closed)
  Delaying --> Waiting: delay passed, same receipt
  Delaying --> Unsettled: n >= 4 and seat stream idle >= 120 s
  Delaying --> Aborted: caller's abort
  Delaying --> Parked: engine leaving
  Waiting --> Failed: other exit without JSON
  Waiting --> Stopped: killed or hop lost while the seat is being closed (BOT_STOPPED)
  Waiting --> Aborted: caller's abort
  Waiting --> Parked: engine leaving
  Checking --> Aborted: caller's abort
  Checking --> Parked: engine leaving
```

`n` and `lost` live in the loop's memory only. After a Body restart the next Body's existing resume applies, unchanged.

**Self-exit.** The delivery leaves `running` by: a read that returns the turn's end; the check above once the terminal answers; a confirmed stop (caller's abort); the Owner's restart or member removal (`seatClosing`); Body shutdown (the next Body resumes it); the stream idle rule. A Stop that cannot reach the terminal does not end the delivery: on a terminal that never comes back, restart or member removal does, also when the close itself fails. This design changes nothing about messages sent to the member meanwhile.

### A terminal switched off during a turn (17:33 JST the same day, delivery 8856b09c, bug-39f23a1d88ed-r55)

| What the Body gets | Delivery |
| --- | --- |
| the remote waiter still prints `{ok:false, code:'AITERM_WAIT_FAILED'}` while the machine goes down (what happened: `AITERM_TURN_UNDEFINED`, failure kind `metadata`) | unchanged: failed / completion unknown. This design does not change it |
| the hop drops first (exit 255) | stays `running` and reads again |
| then the terminal returns with the seat (network cut, sleep) | the next read continues the turn |
| then it returns without the seat (restart, power off) | the next read answers `timeout` (or `{ok:false}` when the records are gone, which ends it as today); the check ends it `closed` |
| then it never returns | `running` until the Owner restarts or removes the member (ends stopped) |

Ports: none added. `waitLayer` is already on the error, `pty_observe` is already called through the routed client. The change is inside `#followTurn` (`src/aiterm-transport.mjs`), so deliveries, seat-turn watches and forks get it alike. Tests: exit 255 then `done` completes; after a loss, `timeout` with a missing seat ends `closed` and with a present seat keeps waiting; a failed observe keeps waiting; exit 1 and `seat_command` still fail; no observe without a loss; a lost wait with `seatClosing` ends `BOT_STOPPED`; a dead seat or another `launch_id` ends `closed`.

## The CLI exits during a turn (bug-dead-ai-turn-never-ends-20270101)

Fact (Centi, clean host, source da9d2b6d): SIGKILL of a TUI seat's CLI while the pane shell stayed; the delivery was still `running` 7 minutes later. `aiterm-wait` reads records only and answers `timeout` every 600 s; a loop that lost no wait never observes; a TUI seat has no stream for the idle rule. Aiterm already knows the fact: `pty_observe` answers `state: 'dead'` (`harness_exited`, or `pane_dead`).

**Where the read lives:** BellTeam. `pty_observe` is the existing Aiterm port and already states the exit, local and routed remote alike; Aiterm is not changed.

**Rule.** While `#followTurn` waits, and while a words-only watch (a self-started turn that is not Codex, which has no waiter) follows a turn, the seat is also observed: the next `pty_observe` starts 30 s after the previous one answered (`SEAT_EXIT_CHECK_MS`, constructor option `seatExitCheckMs`), and a read that has not answered after 60 s is given up (`SEAT_EXIT_READ_MS`, a limit of its own, so a slow terminal is still judged, only later). The turn ends when **two consecutive** observations answer `state: 'dead'` with a `launch_id` that equals the turn's (`deadSeatOf`: an answer without a `launch_id` never counts; a turn that names none takes the answer's). Codex turns of `#seatTurns` carry the row's `launch_id` for this. A launch whose exit already ended a turn here (`exitedLaunches`) starts at 1: a receipt that was queued behind that turn (input accepted on the same launch) ends at its first dead read, one check after being followed, not after a second one (bug-dead-cli-late-end-20270101). The second read is what makes a finished turn win: a turn whose end was recorded before the exit is returned by the running wait long before then. It also covers a CLI that replaces its own process.

| Observation | Count of dead reads | Effect |
| --- | --- | --- |
| `state: 'dead'`, the receipt's launch | +1; at 2 the turn ends | abort the running wait, throw the end below |
| `busy`, `idle`, `blocked` | 0 | keep waiting, however long the turn runs |
| `unknown`, another launch, `missing`, `hibernated` | 0 | unchanged: the wait and the lost-link rules decide |
| the call fails or has not answered after 60 s | 0 | keep waiting; one read in flight at most |

A lost wait (killed or hop) suspends the check only for the pause before the next read, while no wait is running (the count goes to 0). From the moment the next read starts the check counts again, although `lost` is still set: that read returns a recorded end within seconds, long before a second dead read 30 s later, and a link that is still down fails the observe too (count 0). Until bug-dead-cli-late-end-20270101 the check stayed off until that read timed out, up to 600 s + 120 s after the exit. The lost-link check (`#seatAfterLoss`) answering `dead` for the receipt's launch does not end the turn: it clears `lost` and leaves the end to this check, so a turn whose end was recorded right before the exit still wins. This replaces the `dead` row of "A seat proven gone after a lost link": the CLI having exited is a known end, not a lost one.

The running wait is abandoned through a local `AbortController` of `#followTurn` (never the job's; a fork has no caller signal). The timer stops with the loop or the watch, and nothing is observed once the engine is leaving.

**The dead turn is not shown again.** The seat stays on disk until the next message, and a Codex rollout keeps answering `running`. The ended `(session_id, launch_id)` is kept in memory (`exitedLaunches`); `#seatTurns` reports that launch's row as `idle` and not live, so no new watch starts and the member does not stay working. A new launch has another `launch_id`, so nothing needs clearing. A job's observed work state is invalidated at the end. A Body restart drops the map; the next watch then ends again by this check.

**The end.** `Error('AITERM_TURN_CLI_EXITED')` with `waitOutcome: 'closed'`, `turnCompleted: true`. No `recoveryFailure`, no resend, no automatic restart.

| Surface | Result |
| --- | --- |
| Conversation word (`kind: 'error'`), deliveries and self-started turns (`watchTurn` says `turnFailureWords(...)` for `AITERM_TURN_ERROR` / `RATE_LIMITED` / `CLI_EXITED`, never the raw code) | 「AIのプログラムが途中で止まったため、このターンはここで止まりました。」 |
| Delivery status | failed, keeps `delivery-tracking.v1` (accepted / completion unknown: part of the work may be done), as every `closed` + `turnCompleted` end; the sender notice is unchanged |
| Reports | no `SERVER_TURN_TRACKING_FAILED`, no delivery report (turn-end rule). One stderr line: `BellTeam Aiterm: turn ended, the CLI exited (<reason>): <session>` |
| `SeatActivity` | released at once (`nativeTerminal`) |

**Delay: exit to sentence within 120 s** (bug-windows-cursor-exit-unknown-20270101, d2). Production on 2027-01-01, a Windows Cursor seat on fox, with a 60 s interval: 134 s and 98 s. Aiterm answered `dead` within 3 s of the kill, one read took 1.7 to 7.2 s, and the sentence came 8 to 11 s after the end. The sentence is late by itself because the end first stops the interim words, which lets a read in flight finish and reads once more (up to two reads). With `R` the time of one read and no wait lost, the worst case is:

| Step, worst case | Time |
| --- | --- |
| kill until Aiterm can answer `dead` | 3 s |
| a read started before that answers alive | R |
| 30 s, then the first dead read | 30 s + R |
| 30 s, then the second dead read | 30 s + R |
| last interim words, then the sentence | 2R |
| **Sum** | **63 s + 5R** |

With `R` = 7.2 s (slowest seen) the sum is 99 s. It stays within 120 s while `R` is 11.4 s or less. A terminal that reads slower than that still ends the turn, later than 120 s. A lost wait is outside this bound: it adds its pause (at most 60 s) and drops the count. The price of the shorter interval is up to twice as many `pty_observe` calls per followed turn.

**Next message after the turn ended** (existing path, traced in aiterm-mcp 0.70.206): `pty_send` refuses a seat whose CLI is gone and types nothing (`AGENT_INPUT_TARGET_UNAVAILABLE` -> `BOT_INPUT_NOT_READY`) -> three immediate resends are refused -> observed `dead`, no running turn -> `close_and_wake`: the hibernate close of a dead seat is refused, so a plain close, a fresh launch with Throughline short-term memory, then the same words. The vendor conversation is not resumed.

**Next message before the turn ended.** A close now would end the followed turn as `closed` (unknown, reported) and drop an unread answer: the hibernate close of a dead seat answers `AGENT_HIBERNATE_UNAVAILABLE`, not `AGENT_BUSY`. So when the refused send's observation is `dead` and its `launch_id` is that of a turn still followed for this Bot (a job's receipt or a watch), the send throws `seatTurnRunning` (`BOT_AWAITING_USER`, not started; recovery line `exit=exit_check_pending`) before any close. The check above ends that turn (two dead reads, see **Delay**) and the queued message takes the path above. Every other state keeps `close_and_wake`: an `unknown` seat never ends by itself, and the close is the user's way out.

**Limits.** Where Aiterm cannot prove the exit it answers `unknown` and the turn keeps waiting, as today. In aiterm-mcp 0.70.206 that is a **Windows Cursor seat** (no launch-exit tracking; Windows Claude, Codex, Grok, Antigravity and ACP launches write a `.launch-exited` marker and answer `dead`), and on any terminal a process table that cannot be read. An observe that always fails changes nothing.

**A CLI that restarted itself** is not a dead one. On a host's first TUI `claude` launch Claude Code 2.1.358 restarts itself: the first process only waits and a child runs the turn. Killing that parent alone leaves the turn running to its normal end, and `pty_observe` rightly answers alive (Centi, clean host, 2027-01-01, `n2-centi-capture`: the 'slow ends' seen there were this). A kill test must kill the process that runs the tool. The proof of the exit is Aiterm's (`state: 'dead'`); this contract's delay starts there.

### CLI exit: function

```mermaid
flowchart TD
  Follow["#followTurn"] --> Wait["waitStep (existing)"]
  Words0["words-only watch"] --> Watch
  Follow --> Watch["seat exit check: 30 s after each answer, read limit 60 s; off only during a lost wait's pause; count starts at 1 for an already exited launch"]
  Wait -->|"done / error / closed"| Existing["existing turn end"]
  Wait -->|"timeout / running"| Wait
  Watch --> Observe["pty_observe (client ?? this.client, routed)"]
  Observe -->|"dead twice"| Stop["abort the wait"] --> End["AITERM_TURN_CLI_EXITED"]
  Observe -->|"anything else"| Watch
  End --> Words["conversation word, failed delivery, activity released"]
  End --> Exited["exitedLaunches: #seatTurns shows it idle"]
  Words -.-> Next["next message: close_and_wake"]
  Early["message before the end"] --> Held{"dead seat of a followed launch?"}
  Held -->|"yes"| Queue["held (seatTurnRunning), no close"]
  Held -->|"no"| Next
```

### CLI exit: data flow

```mermaid
flowchart LR
  Receipt["job receipt (session_id, launch_id, wait_process)"] --> Follow["#followTurn (memory: dead count)"]
  Follow -->|"session_id"| Port["Aiterm pty_observe"]
  Port -->|"state, reason, launch_id"| Follow
  Follow -->|"Error: turnCompleted, waitOutcome closed"| Submit["submit / watchTurn"]
  Submit -->|"status failed + tracking, error word"| Conversation["conversation"]
  Submit -->|"release"| Activity["SeatActivity"]
  Follow -->|"session_id, launch_id"| Map["exitedLaunches (memory)"]
  Map --> Turns["#seatTurns rows: turn idle"]
  Map -->|"a queued receipt on the same launch: count starts at 1"| Follow
  Activity -->|"followed launch_id"| Send["dispatch: hold or close_and_wake"]
  Port -->|"state, launch_id"| Send
```

### CLI exit: state

```mermaid
stateDiagram-v2
  [*] --> Waiting
  [*] --> SeenDead: launch already in exitedLaunches
  Waiting --> Waiting: 30 s after the last answer, observe anything else or call failed
  Waiting --> SeenDead: 30 s after the last answer, observe dead (own launch)
  SeenDead --> Waiting: 30 s later, observe anything else, call failed or no answer in 60 s
  SeenDead --> Exited: 30 s later, observe dead again
  Waiting --> Pausing: reader killed or hop lost
  SeenDead --> Pausing: reader killed or hop lost
  Pausing --> Waiting: next read starts, count 0
  Pausing --> Aborted: caller's stop or restart
  Pausing --> Parked: engine leaving
  Waiting --> Ended: wait returns the turn's end
  SeenDead --> Ended: wait returns the turn's end
  Waiting --> Aborted: caller's stop or restart
  SeenDead --> Aborted: caller's stop or restart
  Waiting --> Parked: engine leaving
  SeenDead --> Parked: engine leaving
  Exited --> [*]
  Ended --> [*]
  Aborted --> [*]
  Parked --> [*]
```

The count lives in the loop's memory; a Body restart starts it at 0 on the resumed wait. The check's timer ends with the loop. Ports: none added.

Tests (`test/seat-cli-exit.test.mjs`): two dead reads end a turn whose wait never returns; one dead read then busy does not; `unknown`, a failed observe, `blocked`, another launch and a missing `launch_id` never end it; `done` between the two reads wins; after a lost wait, two dead reads end the turn while the next read still hangs, and `done` from that read wins; a second receipt on an exited launch ends at one dead read; a words-only watch ends with the word and a message held meanwhile goes through after it; an `unknown` seat with a followed turn is not held; a Codex row of the ended launch reads idle.

## Body shutdown ends turn waits (bug-body-restart-45s-outage-20261228, e3; a3 audited)

Cause (Enikk, e3; reproduced): `retire({shutdown:true})` leaves turn waits running. The parent then closes the Aiterm client, `waitStep` reads the broken `agent_wait` as an Aiterm fault and starts one `aiterm-wait` process per turn (up to 600 s). Those children, and process-path waits already running, keep the Body alive until SIGKILL.

Rule: a shutting-down engine ends its own waits, starts no new one, and settles nothing. A wait ended this way stays pending forever, so no delivery status, notice or BugHub row follows from it, and a leaving engine never removes a resume record on a delivery's end: what is on disk is what a kill at that moment would leave, and the next Body's existing resume applies.

```mermaid
flowchart TD
  V["parent: conversationAssembly.close()"] --> G["transport.close(): generation close"]
  G --> O["disconnect({shutdown:true}) on engines still finishing their own turns"]
  G --> D["dispose(current, shutdown): quiesce, then disconnect({shutdown:true})"]
  O --> R["retire: transport.endTurnWaits() first"]
  D --> R
  R --> L["transport leaving signal aborted"]
  L --> A["running waits: agent_wait aborted / seat wait process SIGTERM (existing runner abort)"]
  L --> B["later waitStep: no agent_wait, no process"]
  L --> F["interim followers: sleep woken, loop ends, no further read"]
  R --> C["parent: transport.client.close(): no fallback, no reconnect"]
  C --> X["event loop empties, Body exits"]
```

| Wait state | Event | Next | Effect |
| --- | --- | --- | --- |
| queued behind the seat's wait (`#takeSeatWait`) | engine leaving | parked | the head never releases, so it never starts |
| delivery accepted after leaving (`pty_send` returns late) | the rest of the delivery is refused (`EXECUTION_GENERATION_RETIRED`) | rejected in memory | activity entry kept: `finishActivity` does nothing while leaving |
| answer being read at leaving (wait already done) | read fails or is refused | rejected in memory | activity entry kept, same reason |
| tool-list read before `agent_wait` | engine leaving | parked | no call, no process |
| not started (turn accepted late, `timeout`/`running` re-wait) | `waitStep` while leaving | parked | nothing spawned, no Aiterm call |
| `agent_wait` in flight | engine leaving | parked | call aborted; `agentWaitSeen` unchanged; no process fallback |
| process wait in flight (group A: remote seat, no pinned client, 10 min fallback) | engine leaving | parked | child gets SIGTERM: `waitStep` always passes the leaving signal, combined with the caller's if any (a fork has none) |
| any wait | its outcome or error arrives after leaving | parked | discarded |
| any wait | its own caller's stop/abort while not leaving | unchanged | existing paths |
| parked | process exit | gone | next Body: resume below |

"Parked" is a promise that never settles; it holds no handle. It is not a guard on a running Body: the only trigger is shutdown of this engine, and process exit is its end. Protection: a wait ended by shutdown must not be recorded as a failed or stopped delivery, nor drop the resume record.

Records at shutdown (nothing below is written by ending a wait):

| Record | Writer | State left | Next Body |
| --- | --- | --- | --- |
| `execution-activity.json` (restart activity) | execution | entry kept: a parked wait settles nothing, and `finishActivity` does nothing once leaving. `workState.invalidate` (confirmed stop, session change) still removes it | `takeRestartActivity` → `resumePreviouslyActive` (restart-resume.md) |
| delivery status (conversation row, direct receipt) | its holder, on `onStatus` | as last saved (accepted / running); no `failed`, no `delivery_tracking`, no sender notice | the holder's existing restart handling, same as after a kill; unchanged here |
| update-hold interrupted markers | parent `UpdateHold` | as saved by quiesce / `onShutdownSignal` | unchanged |
| seat-turn watch, fork, clone turn | memory | dropped | existing rediscovery, as after a kill |

Ports: no new public port. `endTurnWaits()` is internal to the module; `disconnect({shutdown:true})` (host-factory.md) gains the meaning above. Callers of `waitStep` do not change. A hot module exchange does not call it: the old engine still finishes its own turns.

| Engine phase | `disconnect({shutdown:true})` | `disconnect()` |
| --- | --- | --- |
| created, failed, quiesced | waits ended → retired | retired (quiesced: only when idle or handed over) |
| running, quiescing | waits ended → retired; a drain loop ends at once and never writes `quiesced` | `EXECUTION_BUSY` |
| retired | `{closed:true}` | `{closed:true}` |

Generation close reaches every engine not yet disconnected, including an old one still finishing its own turns; one failing engine does not skip the others. A failed shutdown quiesce still disconnects. A retired engine drops its seat-turn and idle poll reports, as A4 does for `reportError`, so `observer.stop()` / `idle.stop()` in `retire` do not reject.

Code: `aiterm-transport.mjs` (`endTurnWaits`, `waitStep`, `followInterim`, `finishActivity`), `execution-dispatcher.mjs` (`retire`, the drain loop), `execution-generation.mjs` (`close`, `dispose`). Tests: `test/execution-shutdown-waits.test.mjs`.
