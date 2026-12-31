# observation — 会話・履歴

[担当と公開契約](README.md) / [全体図](../diagrams/README.md)。章を旧詳細図から移管した。

## nativeの現在と、保存された回答

```mermaid
flowchart TD
  Native["Aitermが観測する現在ターン"] --> Seat["SeatTurns<br/>5秒ごとに読む"]
  Seat --> Watch["未観測で本体jobがないターンを追う"]
  Watch --> Busy["処理中・合間の言葉を表示"]
  Watch --> Words["表示済みの言葉と終了時刻を保持"]
  Hook["CLI終了hookでThroughlineへ記録"] --> Pending["SelfTurns: 開始時pendingを最大4本まで並行read"]
  Pending --> Batch["pending以外を公開observer-check<br/>256件かつUTF8 JSON 1MiB内で直列分割"]
  Batch --> Validate["全結果のschema/id/順序/status/tokenを確認"]
  Validate -->|"changed / resync / error"| Observer["既observer-read v2<br/>全page・固定throughを読む<br/>変わったBotは最大4本まで並行、状態の保存は1本ずつ(F34)"]
  Validate -->|"unchanged"| Next["次chunk / 次巡"]
  Observer --> Origin["self / 子の結果から始まったターンを選ぶ"]
  Words --> Dedup["同じ回答の先頭と一致する分だけ除く"]
  Origin --> Dedup
  Dedup --> Answer["Owner会話へ回答を保存"]
  Answer --> Saved["append成功後seen・全page後cursorを更新<br/>check時tokenと同じ原子stateへ保存"]
  Saved --> Check["報告漏れの確認へ / 次chunk"]
  Validate -->|"全体失敗・不正・取消"| Retry["旧cursor/token保持・未確定対象pending"]
  Observer -->|"projection_pending / 失敗"| Retry
  Saved -->|"state保存失敗"| Retry
  Stop["stop: 同巡signalをabort"] --> Collect["現在のrunnerをstdio closeまで回収<br/>次Bot/page/chunkを開始しない"]
```

| 状態所有 | 関数と契約 | 失敗後の状態 |
| --- | --- | --- |
| SeatTurnsのtimer/running/supported | `start/poll/stop → transport.watchSeatTurns`。未対応返却ならpoll終了 | RPC失敗はlog後に次poll。未対応を故障と混ぜない |
| SeatActivityのwatches/followedTurns/shownWords | `watchSeatTurns/watchTurn/beginWatch/endWatch`。取得前後の停止世代一致、idle、未追跡turnのみ開始 | nullは未知なので既watch継続。idle/別turn確認でend。wait異常は安全な途中経過またはstderrへ。回答はここで取得しない |
| SelfTurnsのcursor/seen/lastCompletedAt | `poll/follow/accept/save`。project/checkTokenと独立read cursor、source_sha256直近500件を所有 | 開始時pendingを先行readし同巡checkから除外。初回/同IDの既知project変更はresetし過去本文を再表示しない。旧stateのcursorは公開readが検証し、成功後にprojectを束縛、旧cursorが無効ならresetする |
| Throughlineのページ | `readObserverTurns`。wire v2、after/through cursor、page token | projection_pendingは読み残しとして次poll、errorはそのBotをlog。他Bot処理は続行 |
| 古いcursor | `resync` | `resync_required`（reason: cursor_invalid/project_changed/thread_gone/head_evicted/prefix_mismatch/source_gone）で、lastCompletedAtが有限なら`observer-read --wire v2 --since-completed-at T`（cursor系なし、status `since`、そのprojectの全会話、古い順）を、`page.complete=false`の間は最後のターンのcompleted_atを次のTにして読み、accept（source_sha256で重複除去）へ渡し、最後の`throughCursor`をcursorにする。1回ごとにat（ISO時刻）/botId/project/reason/oldCursor/lastCompletedAt/accepted/skipped/action（since/reset）を1行のJSONとして`logs/self-turns-resync.jsonl`へ追記する（書けなくても観測を止めない。子のstderrは行ごとに伏せられるので証拠にならない。`report`＝BugHub診断は通さない）。BugHub（OBSERVER_RESYNC_REQUIRED）へ出すのは`historyTruncated=true`か、時刻が進まないページの時だけで、きれいに戻った時はログのみ。lastCompletedAtが無い時は今の位置から始めるresetで、取りこぼしではなくresetとして記録する |
| 重複表示 | `withoutShownWords` | 既表示語が全て同順のprefix、同ターンとみなす60秒内、残文ありの時だけ除く。不一致なら全回答を保持 |
| 回答保存 | `appendAnswer → messenger.appendInterimWords` | append成功後だけseen/表示済み語を更新。全page/append成功後のcursorとcheck時tokenを原子保存し、失敗では旧cursor/tokenとpendingを保持。append済みseenは保持するが再起動をまたぐexactly-onceは保証しない |

公開checkはthroughline.observer_check_request.v1/result.v1、request順の結果全体を検証してから処理する。N0は起動0。unchangedは旧確認値と一致する時だけreadを省略する。check失効/errorでread cursorを消さず、resync_requiredはread成功後にcheck確認値だけnullへ戻す。errorのnullを新確認値として採用しない。check/read間の追加完了に対し、readが先まで進んでも採用するのはcheck時のtokenだけ。先行成功chunkは後続失敗で撤回しない。

全対象のid一意/UTF8 bytes・絶対project/after bytesを検証し、件数と符号化後bytesの両方で分割する。単一項目超過は明示失敗、切捨て/空chunkなし。失敗時の例外本文/任意path/stdioを画面へ流さず固定分類だけをlogへ出す。SelfTurnsの失敗報告はreport(message,{reason})で、reasonは例外のcode（無ければmessage先頭の符号、それも無ければ固定名）だけ。同じ対象（Bot/check/poll/state）の同じreasonは再試行のたびに報告せず、理由が変わった時と、成功で記録を消した後の失敗だけ報告する。子assemblyはこれをdiagnostic {code:CONVERSATION_OBSERVATION_FAILED,reason,target?}へ渡す（[closed reason and target](#closed-reason-and-target)）。

checkとreadは共通rootのrunnerをbase環境で使い、serverが持つThroughlineの実体を絶対pathで起こす（対象projectは引数で渡す）。stdinはJSON+EOF、AbortSignalはoptions、合計16MiB既上限/nonzeroは符号に分類してthrow/stdio close後回収はruntime契約を保持。停止後に次の起動をしない。runtimeの旧signature窓口除去は担当差分と同時結合した。製品契約/内部図はThroughline担当の正本へ辿り、正式package/公開/本番の成立は固定開発候補の受領とは分ける。

この二つは観測元も責任も違う。新しい共通poll managerを作る理由にはならない。Throughline内部やAiterm内部のターン判定は、公開返却との境界で留める。

## Observation failures (BugHub 9d0288c9 r5)

Cause: one unreadable historical rollout makes `observer-check` answer `status: error` (`E_OBSERVER_CHECK_SOURCE`) for that project on every cycle. SelfTurns treats it as changed with no token, so it reads the Bot every 5 s forever. Command failures also lose their code (`SEAT_PROCESS_FAILED` only) and their target. The source defect is Throughline's (tl1); the contracts below are BellTeam's side.

### No read pacing on check error

While check answers `error`, SelfTurns keeps reading that Bot every cycle. Slowing the reads would show a finished self-started turn late, and a late read can repeat words already on screen, because the parent keeps shown words for the latest watched turn only. The loop's cause is removed at its source: Throughline 0.27.3 (tl1) for the truncated rollouts; an error from a corrupt newline-terminated line is Throughline's own bug to fix (Eternity a1, H1).

### Environment of Throughline reads

`observer-check` and `observer-read` run through the shared server-owned Throughline runner ([contract](../runtime/container-update-bundled.md#throughline-run-by-the-server-bughub-abf1b020a986-r6)): the server's own binary, seat user, installation root, `environment: 'base'`. A Bot's `environment/env.sh` and `PATH` take no part. The same applies to `src/throughline-context.mjs` (execution), `src/remote-seats.mjs` and `src/gemini-web/memory.mjs`.

### Closed reason and target

`observer-check` (`src/observer-check.mjs`) and `observer-read` (`src/self-turns.mjs`) call the seat runner with `{ acceptNonzero: true }` and classify a non-zero exit with one shared function exported by `observer-check.mjs`. First match wins:

| Input | `reason` |
| --- | --- |
| exit signal | `SEAT_PROCESS_SIGNAL_<SIGNAL>` (e.g. `SEAT_PROCESS_SIGNAL_SIGKILL`) |
| stderr has the wrapper line `BELLTEAM_SEAT_COMMAND_FAILED` | `BELLTEAM_SEAT_COMMAND_FAILED` |
| a stderr JSON line whose `code` matches `^E_OBSERVER_[A-Z_]{1,60}$` (Throughline writes its closed error there and exits 1) | that code |
| anything else | `SEAT_PROCESS_FAILED` |

A non-zero exit or a signal always throws, and stdout is not parsed in that case. The standalone path (`runObserverCommand`, `execFile`) ignores `acceptNonzero` and rejects with a numeric exit code and stderr; the same classifier is applied to that rejection. No other stderr text, path or message leaves the function. The code crosses the existing `runtime.observer.check/read` effect as the error `code`.

The child diagnostic is `{code: 'CONVERSATION_OBSERVATION_FAILED', reason, target?}`. `target` is the existing `SelfTurns.fail` key: `check`, `poll`, `state`, `child-result`, or a Bot ID `^bot-[a-z0-9_-]{1,64}$`; a key of any other shape is left out. Report frequency is unchanged (once per target until its reason changes or it succeeds).

| Step | Contract | Owner / task |
| --- | --- | --- |
| `self-turns.mjs` `fail()` | `report(message, {reason, target})` | N102, n1 |
| `conversation/dispatcher.mjs` report | diagnostic carries `target` when present | N102, n1 |
| `conversation-ipc.mjs` `validDiagnostic` | accepts exact `code`, `code,reason`, or `code,reason,target` with the closed shape above; a retained child without `target` stays valid | Molly, m1 |
| diagnostics record | no change: `conversationDiagnosticPort` already stores `JSON.stringify(report)` in `diagnostic_log`; fingerprint stays `code:module` | none (s1 has nothing to implement) |

Order: an older parent rejects the extra key and closes the channel. Roll out m1 (parent) before the conversation child that sends `target`; roll back the conversation child first, then the Body.

## 報告が不足した時だけ、通常通知へ戻す

```mermaid
flowchart TD
  End["直接・部屋・自主ターンの終了"] --> View["その時間内の会話記録から<br/>Owner表示と他Bot宛てを集める"]
  View --> Missing{"Ownerへの表示が空か"}
  Missing -->|"空で部屋以外"| Request["報告を通常notifyで依頼"]
  Missing -->|"表示あり / 部屋"| Members{"他Bot宛てがありJev有効か"}
  Members -->|"はい"| Judge["内容の反映と具体性をJevで判定"]
  Members -->|"いいえ"| Finish["追加依頼なし"]
  Judge -->|"不足"| Request
  Judge -->|"充足"| Finish
  Request --> Owner["回答はOwner画面へ<br/>この依頼は再判定しない"]
```

`TurnReports.afterTurn`は配送の終了を待たせないcallbackから呼ぶ。`turnView`は保存時間の幅で直接発言と途中経過を集める。メンバーへ送ったものに数えるのは、そのBotが他のメンバーへ送った直接発言だけで、自分宛ての記録（Approval Boxの通知がBot→同じBotで残る行）は数えない（2026-12-16、F10a）。部屋でsilentを守った場合を「表示なし」にしない。Jevのoutcome/substanceは0..1検証後、それぞれ0.35/0.5を使う。判定失敗はlogだけで依頼を送らない。`requestReport`はonTurnEndを渡さず、同じ報告要求の無限連鎖を作らない。

同じBotの窓は一度だけ確かめる（2026-11-27、実行は配送jobごとにonTurnEndを呼ぶため、同じターンに終わるN件の配送がN個の重なる窓になる）。`afterTurn`は同期でBotごとに「確かめ済みの終端」を持ち、終端がそれ以前の窓は確かめず（logに残す）、重なる窓は確かめ済みの終端から始める。その窓は「表示なし」と判定しない（確かめ済みの部分にオーナーへ出た行があり得る）。報告を頼む時は理由と窓をlogに残す。追加notify自体も通常の全体停止/入力制御を通る。

### Owner turn report order (r50 B4)

The report of an Owner turn must not reach the seat ahead of that turn's tool-image follow-up. Only execution knows whether a follow-up was queued, so the Owner turn hands its `onTurnEnd` to execution like every other delivery; conversation only makes it wait for the saved reply row. Scope: saved Owner deliveries (`DurableMessageReceipts.runSaved`, `record.from === 'user'`: Owner HTTP posts, Owner room posts).

```mermaid
sequenceDiagram
  participant C as conversation (receipts + Messenger)
  participant E as execution (turn)
  participant T as image tray
  C->>E: turn(..., onTurnEnd) then completion.then(finishUserTurn)
  E-->>C: reply text
  C->>C: save the reply row, resolve replySaved
  E->>T: gemini-web only: flushTurn, one macrotask after the reply is returned
  alt follow-up queued, or another turn holds the seat
    E->>E: keep the pending startedAt, the follow-up's end reports
  else nothing queued
    E->>C: onTurnEnd({startedAt, endedAt})
    C->>C: await replySaved, then TurnReports.afterTurn with endedAt = now
  end
```

| Port | Contract | State owner | Failure |
| --- | --- | --- | --- |
| `transport.turn(bot, message, {onTurnEnd})` (execution) | forwards `onTurnEnd` to the turn, called at most once when a turn that started ends, never for a steer, and **never awaited**: the callback waits for the reply row, which is written only after `turn()` returns, so an await would deadlock the delivery. An Aiterm seat calls it after `delivered`. A gemini-web seat applies its turn-end report step (execution `gemini-web-seat.md`) after the tray step, including for `transcript` turns, whose tray step stays one macrotask after the return | execution (pending `startedAt`) | a turn that fails or stops calls it only where that step already says so. A `transcript` turn that did not complete leaves an older pending report untouched (conversation drops a failed turn's callback); the next delivered turn takes it |
| saved Owner delivery (conversation) | `finishUserTurn` does not fire `onTurnEnd` itself; it passes context `owner` (not `direct`), the callback waits until the reply row is saved (or found empty) and replaces `endedAt` with the current time, so the window holds the reply | conversation (`replySaved`, memory only) | the reply save fails: no report, as today (`finishUserTurn` threw before firing) |
| other Owner turns (`recordUser: false`, conversation child) | unchanged: `finishUserTurn` fires it. Their lease does not allow `turn.end` | conversation | unchanged |

| State (one Owner delivery) | Event | Effect | Next |
| --- | --- | --- | --- |
| Running | reply row saved or reply empty | resolve `replySaved` | Saved |
| Running | `onTurnEnd` | hold behind `replySaved` | Held |
| Held | reply row saved or reply empty | `afterTurn`, `endedAt` = now | Reported |
| Saved | `onTurnEnd` | `afterTurn`, `endedAt` = now | Reported |
| Saved | `onTurnEnd` not called (follow-up queued) | nothing; the follow-up delivery's end reports from the kept `startedAt` | Done |
| Running / Held | reply save or turn fails | dropped with the delivery | Done |
| any | Owner turn fails while an older report is pending | execution calls nothing and keeps the pending `startedAt` | Done, report still pending |
| any | `steered` | execution does not call it; `finishUserTurn` returns before saving | Done |
| any | Body restart | memory only, no report (same as TurnReports today) | - |

### State write (Stage-4 F34)

`logs/self-turns.json` is written only when the serialized state differs from the last successful write of this process; a read that changes nothing writes nothing. A failed write keeps the old value, so the next save writes again; the first save after a start always writes.

### Bot left the set or changed project mid-read (BugHub 9d0288c9, 2026-12-05)

`consume()` rolls the cursor, check token and project back when `assertCurrent` throws `OBSERVER_PROJECT_CHANGED`, and `seen` dedups what `accept()` already showed. While the Bot stays in the set, the next poll reads the same turns again, so no self-started turn is lost on this path; a Bot that left the set has nothing left to read (`pending` is cleared). It is therefore one `log` line (`action: 'project-changed'`, no BugHub diagnostic), like a clean resync. A project change starts the new project from its current position by design (`stateFor`); that is unchanged. Test: `test/self-turns.test.mjs` (left mid-read: no report, no answer, one log line, back in the set: the turn shown once).

The same departure also reaches the child from the parent's `observer-parent.mjs`: `runtime.observer.read` re-reads the one Bot (`bound()`), `runtime.observer.check` reads the whole roster before and after. A captured Bot missing from either answers `BOT_NOT_FOUND`, one whose project changed answers `OBSERVER_PROJECT_CHANGED` (`log` `action: 'project-changed'`); only a scope or ID mismatch stays `CONVERSATION_OBSERVER_SOURCE_CHANGED` and is reported. History: BugHub 9d0288c9 kept 6061 rows this way (+188 from 2026-11-15 to 2026-12-13, one per Bot removal race; 97 removed Bots are still keys in `self-turns.json`, which is unrelated). `BOT_NOT_FOUND` from `consume` or `check` is the same event, so it is a `log` line (`action: 'bot-gone'`), not a diagnostic. The cursor is rolled back and `pending` keeps the Bot; the next snapshot no longer lists a removed Bot, and a Bot that is still listed is read again. Test: `test/self-turns.test.mjs` (read and check throwing `BOT_NOT_FOUND`: no report, one log line, a later poll succeeds).
