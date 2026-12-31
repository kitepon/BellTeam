# 配送の受付・完了・回答の所有

対象sourceと確認範囲は[全体図](modules/diagrams/README.md)に従う。[会話の全体像](conversation-flow.md)から、一回の送信を詳しく追う。以下は実装を読んだ現状図であり、新しい配送や実席試験の結果ではない。

## 入口が違っても、受付と終了は別の時点

正本を[会話・履歴module](modules/conversation/delivery.md#入口が違っても受付と終了は別の時点)へ移した。

## 会話の保存画像と、nativeへ渡す一時画像を分ける

正本を[会話・履歴module](modules/conversation/delivery.md#会話の保存画像とnativeへ渡す一時画像を分ける)へ移した。

## 差し込みと画像の寿命

```mermaid
flowchart TD
  Receipt["nativeの受付"] --> Mode{"新規ターンか差し込みか"}
  Mode -->|"新規"| Own["このjobが回答を担当"]
  Mode -->|"差し込み"| Ref{"追跡用の情報があるか"}
  Ref -->|"ある"| Follow["同じ席の既存観測者と調整"]
  Follow --> Place{"完了結果の配置"}
  Place -->|"next_turn"| Own
  Place -->|"元ターン内 / unknown"| Original["元のターンが回答を担当<br/>このjobは二重に出さない"]
  Ref -->|"ない"| Parent["開始時の既存jobがあれば待つ<br/>なければ終了は追えない"]
  Own --> Read["該当ターンのtranscriptを読む"]
  Read --> Done["状態と終了callback"]
  Original --> StatusOnly["配送状態だけを記録<br/>終了callbackは呼ばない"]
  Parent --> StatusOnly
  StatusOnly --> Images
  Done --> Images["通常は一時画像と添付fileを削除<br/>追えない差し込みだけ条件付き保持"]
```

| 実関数/状態所有 | 正確な役割 |
| --- | --- |
| `AitermTransport.submit` / `DeliveryJob` | jobは受付前から`jobs`に登録。停止/設定待ちと検証後に`active`へ入る。dispatchは呼出元の本文をそのままnativeへ渡し、共通規範の節を末尾に追加しない。キューの存在をnative受付済みの証拠にしない |
| `submit` → `DeliveryJob.native` | jobは受付前に一つのAiterm世代をpinし、`pty_send`・wait process・合間の言葉・transcriptをその世代へ送る。pinの解放は`activity.release`と同じ時点（[aiterm-generation-pin.md](modules/execution/aiterm-generation-pin.md)） |
| `dispatchInOrder` / `SeatActivity.dispatches` | Bot別に直前のdispatchの返却まで順序付け。ターン終了まで直列化しない。先の拒否を次の独立入力へ伝播しない |
| `submit`のreceipt以後 → `followAcceptedDelivery` | receipt代入→停止結果適用→checkpoint→steer/follower判定→`job.follows`設定→running通知→checkpoint→accepted。最初のcheckpointは残す。follower判定と印の設定の間へawaitを入れない |
| `waitForTurnCompletion/followInterim` | nativeのwait processとevent cursorから待つ。途中経過は既存followerがあれば重ねて出さない。最後にも一度読む。途中経過の読取失敗はそのpollだけを止めstderrへ |
| `waitUntilDone` | timeout/runningは同じwaitを継続。error/rate_limited/stopped等は終了異常。これは本文の再送ではない |
| `readTurnAnswer → transcriptText` | 読む番をClaudeのdispatchは`input_id`、次の番を始めた差し込みは`input_ref`で指定する（[wait-contract.md](modules/execution/wait-contract.md)、a445）。typed transcriptはturn_idを照合。不一致を別ターンの回答として保存しない。通知の表示読取失敗はstderrに残し配送完了を維持、利用者のtranscript取得失敗はcompletion失敗 |
| `imageFiles/imageFile` | 既存pathは借用し削除しない。data画像だけ0600/wxの一時file。席分離構成の作成と削除はSeatRuntimeのUID1000へ渡す。作成途中/dispatch途中の失敗も作成済み分を削除。借用pathはUID1000が読めるものに限る |
| `imageFiles/attachmentFile`（turn/notifyの`files: [{name, mime, data}]`、a288） | 画像以外のfile。`images`と同じ一時file経路（0600/wx、UID1000、作成と削除はSeatRuntime、名前は`bellteam-file-<uuid>[.拡張子]`）で、一覧は画像の後ろに続けて一つにまとめる。画像だけAitermの`image`へ渡し、fileは本文末尾の「添付ファイル」節に名前・種類・大きさ・pathを書いて席へ渡す（`sendText`/`imagePaths`）。保持・削除は画像と同じ。名前・種類の制御文字は空白にし、名前なし/data不正は`FILE_INVALID`で、作成済み分を削除して何も送らない。1つ20MiB・5つまでの上限は会話側が超過を断ってから呼ぶ（Trony裁定、execution側で数えない） |
| `submit`のfinally → `retainUntrackedImages` / `retainedImages` | 未停止・追跡情報なしのsteer・開始時の親jobなしの場合だけ一時画像と添付fileを保持。他は削除。保持分は後の新規dispatch、明示close/restart、idle closeで除く。finallyの片付け失敗もPromiseの失敗になり得る |

`DeliveryJob.checkpoint/failure`は停止結論の所有者。受理済みreceiptがある時と、まだ入力を発行していない時を区別する。`finishExecution`の追跡記録失敗は`executionFinishUnconfirmed`に保持し、native受付済みの文を再送しない。

## 起動と明示復旧は別の経路

```mermaid
flowchart TD
  Send["Direct pty_send with require_agent"] --> Reply{"Native result"}
  Reply -->|accepted| Accepted["Follow original receipt"]
  Reply -->|"Aiterm says do not resend"| Fail["Return original error; never replay"]
  Reply -->|"question dialog open (CLAUDE_SELECT_MENU_OPEN, nothing typed): BOT_AWAITING_USER"| Awaiting["seat waiting on its user: no observe, no close, no launch; the saved receipt stays queued (not_started) and is sent after the dialog is gone"]
  Reply -->|"image for a remote seat (REMOTE_IMAGE_UNSUPPORTED) or an image file over Aiterm's image size limit (nothing typed): BOT_IMAGE_UNSUPPORTED"| ImageRefused{"did this send carry an image?"}
  ImageRefused -->|"yes (a521)"| ImageResend["the same pty_send once more WITHOUT image, text + one line (remote seat: 'an image was attached but cannot reach this seat yet'; over the limit: 'the image exceeded the size limit and was not delivered'): no failed status, no observe, close or launch, no recordDeliveryFailure; the answer of that send is the delivery's answer, steer or new turn alike"]
  ImageRefused -->|"no"| ImageFailed["input refused, seat fine: no observe, no close, no launch; delivery ends failed (BOT_SEND_FAILED, typed not_started keeps the receipt failed); no BugHub filing (a463)"]
  Reply -->|"answer lost (RPC error)"| Fail
  Reply -->|"any other refusal (including typed resume refusal with input=not_sent)"| Observe["Matching pty_observe after refusal"]
  Observe -->|"typed not_sent + identity_unknown, live and not agent_failed"| RetryIdentity["One identical pty_send to that session"]
  RetryIdentity -->|accepted| Accepted
  RetryIdentity -->|refused| IdentityEnd["Return the error without closing or launching"]
  Observe -->|"typed identity_unknown, absent / failed / unreadable"| IdentityEnd
  Observe -->|"other live, not agent_failed, untyped not-ready or busy-taking-input"| Again["Resend the same words to the same terminal (at most 3)"]
  Again -->|accepted| Accepted
  Again -->|"still refused, turn running"| Keep["Return refusal; the turn ends and the next delivery is taken"]
  Again -->|"still refused, no running turn"| Launch
  Observe -->|"live with a running turn, not resendable"| Keep
  Observe -->|"absent / live without a running turn / unreadable"| Launch["live idle seat: pty_close hibernate (plain close only when Aiterm answers a hibernate refusal); a record without a terminal: pty_close; unreadable: nothing; then launch without prompt (resumes a hibernated record)"]
  Launch -->|success| Once["Send original input; retry just-woken not-ready at most 3 times"]
  Launch -->|failure| Cleanup["Clean failed launch; return error"]
  Explicit["保存済み失敗の明示復旧API"] --> Eligible["画像・通話を含む保存済みfailed配送と<br/>元request/targetを確認"]
  Eligible --> Adapter{"旧実行adapterが接続済みか"}
  Adapter -->|"通常構成（未接続）"| Ordinary["resume: 同じdelivery_idを通常経路で再配送（起こしてから届ける）<br/>close: 動くターンが無ければ席をpty_close"]
  Adapter -->|"接続された構成のみ"| Reconcile["元登録の照合 または世代指定close"]
```

送信が断られた後の`dispatch`は、席を起こせる限り起こしてから届ける（オーナー裁定 2026-11-07「起こしてから届ける」、2026-11-08「何かがまた無駄に止めてる」、共通規範 guards.give-up-is-a-guard / remove-unnamed）。2026-11-08の本体入れ替えでは、端末が消えたのにAitermが前の起動記録を残した。そのためClaude席への送信が`AGENT_RESUME_UNCONFIRMED: 作成したnative端末が置き換わっています。`で断られ、起こされないまま失敗した（PR #500で回復を二つの符号に絞っていたため、#540で修理）。いまの経路は次のとおり。端末があり、`agent_failed`でなく、`BOT_INPUT_NOT_READY`/`BOT_SEND_BUSY`で断られた席（型付き復帰拒否`agentResumeResult`を除く）には、同じ端末へ同じ文を送り直す（負荷で起動が遅いだけの席を閉じない）。それでも受けず、動いているターンも無ければ、閉じて起こす。型付き復帰拒否（`AGENT_RESUME_FAILED` / `AGENT_RESUME_UNCONFIRMED`、明示の`input=not_sent`）は、休止席の復帰失敗記録が残ったままロックされるのを防ぐため（オーナー裁定 2026-11-07、2026-11-30本番Codex認証失効後の13席連続失敗）、動いているターンが無ければ休止を挟まず直接`pty_close`して新しく起こす。端末が無い席、端末はあるが動いているターンが無い席、観測が読めない席は、起こして同じ文を送る。閉じるのは、Aitermが持っている物（端末、または端末が消えた起動記録）だけで、観測が読めない時は何も閉じない。休止中の席（観測の`state=hibernated`：Aitermが会話と再開情報を持っている）は閉じない。同じ席名の`agent_launch`（通常の`wake`）がその会話を再開するので、閉じずに起こして届ける。Aitermがその再開を断った時（返ってきた断りなら符号に依らない）だけ、記録を閉じて新しく起こす（下の2026-11-13 a49の段落）。観測が読めない時に生きた席があれば、`agent_launch`が打つ前に断る。

失敗で終わる分岐、それぞれが守る物、そこからの出口：
| 分岐 | 守る物 | 出口 |
|---|---|---|
| 送信結果が不明（`pty_send`の通信断・応答喪失、`BOT_SEND_OUTCOME_UNKNOWN`、`effect=possible`） | 打った文を二度実行させない（応答喪失後に端末が消えていても未送信の証明にはならない） | 席には触れない。次の配送は通常どおり進む。この記録はunknownのまま残り、送り手が会話を見て新しく送る |
| 一文字も打つ前の失敗（席を閉じる・観測する・起こすの時間切れを含む。`pty_send`以外の応答喪失は文を運ばない） | 送っていない文を「結果不明」で止めない | `AitermTransport.submit`が保存配送を持つ呼び元（`durableReceipt`）にだけ型付き`executionError`（`EXECUTION_UNCONFIRMED`、`effect=not_started`）を付け、保存配送は`failed`（未達。送り手が送り直せる。自動では送り直さない） |
| 質問の画面（AskUserQuestionなど）が開いた席がAitermに断られた（`CLAUDE_SELECT_MENU_OPEN`、何も打っていない。a413） | 席の前の質問への答えを、届いた文で代わりに出さない（7681）。作業中のターンを閉じて起動し直さない | `BOT_AWAITING_USER`（409）。席は死んだのではなく利用者の答えを待っているので、観測も閉じも起動もしない。保存済みの受領はqueuedのまま（`not_started`、診断なし、`failed`の履歴も作らない）。画面が閉じるか、60秒ごとの見直しで同じIDをもう一度送る。席のターンの終わりでも見直す |
| 起こす席のAI CLIが入っていない（利用設定の`harnessCli`が`installed`以外。a451、[cli-not-installed.md](modules/execution/cli-not-installed.md)）。端末側の席は対象外 | 入っていないCLIを起動して失敗として記録する（BugHubへ出す）ことと、何も無い所へ文を打つこと | `BOT_AWAITING_USER`（not_started）で起動の前に止め、受信箱は待ち行列に残す。席の表示に「<AI>がまだ入っていません。AIの認証から入れてください」を出す。入れ終わると`watch`が通知し、同じIDが流れる |
| 別端末の席へ画像を付けた送信がAitermに断られた（`REMOTE_IMAGE_UNSUPPORTED`、何も打っていない。a463、a521）、または画像ファイルがAitermの画像の大きさの上限を超えて断られた（`IMAGE_TOO_LARGE`、何も打っていない。2026-12-13 配送5708731fでBugHub 7681ba25・b740c850の原因。i02） | 断りは入力の話で席は正常。生きている席を閉じて会話を捨てない。本文まで失わない（a521以前は配達失敗になり本文も届かなかった） | `sendToSession`が、同じ`pty_send`を`image`なしで**一度だけ**送り直す。本文の末尾に、別端末の席なら「画像が添付されましたが、この席は別の端末にあるため、まだ画像を届けられません。」、上限超えなら「画像が大きさの上限を超えているため、届けられませんでした。」の一行を足す（どちらも`BOT_IMAGE_UNSUPPORTED`で、`error.imageRefusal`が`too-large`かどうかで文を選ぶ。上限超えの断りは席も送信も正常なので失敗にしない。上限そのもの（Owner裁定2026-12-13で100 MiB）はAitermと会話側の持ち物で、execution側に大きさの数値は持たない。`aiterm/error_code`の`IMAGE_TOO_LARGE`で見分ける）（添付ファイルのパスは本文に残る）。失敗の状態も、観測も、閉じも、起動も、`recordDeliveryFailure`も無い。動いているターンへの差し込み（`agent_steer`）も同じ一通。画像を付けていない送信が`BOT_IMAGE_UNSUPPORTED`で断られた時だけ、従来どおり失敗（409、`failed`のまま）。画像を別端末の席へ渡す機能はAiterm側の持ち物で、Aitermが断りをやめたら、この送り直しの枝は外す（Elegg a521-aiterm-remote-image） |
| 席が入力を受け、そのターンが利用上限で止まった（`rate_limited`、受領あり。a526） | 届いた文を「配達失敗」にして、オーナーに送り直させない（2026-11-22 15:06Z、11件、オーナー本人の2件を含む） | 配送は`delivered`（以前は`failed`）。席のことばに「利用上限に達したため、このターンはここで止まりました。」が出る。上限の記録と継続（上限が戻る時刻か、空いたアカウントで一度だけ）は変わらない（[harness-accounts.md](modules/execution/harness-accounts.md)）。席を起動できない、文を打てない、上限以外のターン異常は、従来どおり`failed` |
| 動いているターンがある席が、送り直しても受けない | 動いているターンを壊さない | ターンが終われば、次の配送が受理される（差し込みか新しいターン） |
| 起動の失敗、または起こした席が3回の送信で受けない | 同じ席への後の配送の順番（無限の送り直しでその席の後続を止めない） | 次の配送が観測からやり直し、閉じて起こす。Aitermの元のエラーを返す |

モジュールの入れ替えで、会話のleaseか実行の世代が閉じた配送（`CONVERSATION_NOT_ACCEPTED` / `EXECUTION_GENERATION_RETIRED`）を考える。文がまだCLIに届き得ない時は、型付きの未開始`{schema:'aiterm.execution-error.v1', code:'EXECUTION_STALE_GENERATION', effect:'not_started', follow_up:'none'}`を`error.executionError`に付ける。失敗の状態（`onStatus('failed')`）は、どの呼び手にも従来どおり書く。出口は呼び手ごとに次のとおり（エピネル指摘 2026-11-08）。直接配送（messenger）と部屋（room-messenger）の行は`failed`になり、明示の回復（#549）で同じIDのまま届け直せる。保存配送（durable receipts、N102）は、この印を見て同じIDを`queued`へ戻し、入れ替えの後に届ける。「届き得ない」とは、このjobの`pty_send`が一度も発行されていないか、発行した全てが明示の未送信（`AGENT_SESSION_REQUIRED`/`BOT_INPUT_NOT_READY`/`BOT_SEND_BUSY`、または`sendEffect` / `effect` が`not_started`）で断られたこと（`job.inputMayHaveStarted`）。それ以外は印を付けない。

2026-11-13（a46、同じ操作の4回目の失敗）。本体の入れ替えで端末が消えたClaude席へ送ると、Aiterm 0.70.41以降は記録を休止として引き取り、ログインが要るので再開を断る（`AGENT_RESUME_SECRETS_REQUIRED`、未送信）。MCP SDKのClientは`listTools()`を一度呼ぶと各道具の出力schemaで`structuredContent`を検証し、合わない返りを`callTool`の例外（-32602）に変える。この断りは`isError`の返りに型付きの`structuredContent`を載せていたので、例外になって答えごと失われ、「結果不明」として席に触れずに終わった。席は休止のまま残り、後の配送もすべて同じ形で失敗した（出口が無かった）。4回の失敗に共通する原因は、起こすかどうかを「見ないで送った文の断られ方」から読み取っていたことにある。読めない断り（新しい符号、一覧に無い符号、途中で失われた答え）が来るたびに配送が止まった。直しは二つ。答えが届かなかった時は席を観測し、端末が無ければ起こす（断りの中身に依らない）。`AitermClient`の機能確認は`tools/list`を直接読み、共有するClientに検証を入れない（型付きの断りを読める状態に保つ）。

2026-11-13 (a49 live test, the fifth failure of the same operation). A hibernated Claude seat (`pty_close {hibernate:true}`, production bot-4366a50b, 06:08Z / 06:11Z / 06:22Z) woken by one delivery came back in a NEW conversation. Log each time: `BellTeam Aiterm agent registration unavailable, restarting` -> `pty_close` -> `agent_launch`. The send was refused as designed (`AGENT_RESUME_SECRETS_REQUIRED`: only the caller has the login), the observation said `exists=true, state=hibernated, pane_alive=false`, and the recovery closed the record before launching. Closing a hibernated record discards exactly what Aiterm keeps for the resume, so the launch was a fresh one (continuity only through Throughline). The a46 proof did not catch it: it judged "same conversation" from the answer text, which the fresh seat produced from its Throughline memory (transcripts 127c90e8 -> 80605254 are two conversations).

Common root of all five: delivery had ONE recovery for every seat that is not running, "close it and start fresh", reached by reading how a blind send was refused. Failures 1-4 never reached the recovery (unreadable refusal); the fifth reached it and the recovery itself destroyed the conversation. The fix makes the recovery follow the observed state, not the refusal:

Every exit of this recovery writes one stderr line `BellTeam Aiterm send recovery: <bot> exit=<outcome_unknown|identity_unknown_not_retried|turn_running|identity_unknown_kept|remote_seat_held|hibernate_busy_kept|wake_hibernated|close_and_wake|wake> refusal=<code> seat=<live|absent>/<state>` (BugHub b740c850: a post-swap burst of `AGENT_RESUME_SECRETS_REQUIRED` ended as `BOT_SEND_FAILED` and no log named the exit, 2026-12-13). A delivery that fails after a refusal is read by its last such line.

2026-12-18 (bug-ad25bad2bdce-r5, Body efed15d4, remote seat `bot-ed14f4f7`): state x event of the refused send for a **remote** seat. `remote_seat_held` (a443, `RemoteSeats.holdLiveSeat`) keeps a live seat whose terminal has a reachability notice, because its turn may only be frozen by the host. A `hibernated` record has no turn to freeze: Aiterm holds the conversation and the observation answered. So the hold applies only to a live seat that is **not** `hibernated`; `state=hibernated` (the clean `AGENT_RESUME_SECRETS_REQUIRED` refusal) takes `wake_hibernated` for a remote seat exactly as for a local one. A stale reachability notice therefore never turns that refusal into `TERMINAL_UNRESPONSIVE`; if the terminal really is unreachable, the wake's own `agent_launch` reports it (not started, queued).

| Remote seat observed | Notice held for its terminal | Exit |
|---|---|---|
| live, `hibernated` (same harness) | any | `wake_hibernated` |
| live, not hibernated | reachability | `remote_seat_held` |
| live, not hibernated | none | `close_and_wake` |

| Observed after the refused send | Recovery |
|---|---|
| `state=hibernated` (same harness, Aiterm holds the conversation and the resume recipe) | No close. The ordinary `wake` (`agent_launch`, same session name, this launch's login and seat credential) resumes the same conversation; then the same words are sent. The wake of a local hibernated record sends no `env_vars` (the launcher process still carries the full Bot environment): Aiterm keeps the record's saved env names (non-secret values from the saved recipe, secret names from that process; a name added after the record was launched is not applied until a fresh launch, aiterm-mcp contract confirmed by Elegg 2026-12-13), while any `env_vars` whose name set differs from the saved one is refused as `AGENT_RESUME_CONFLICT` (aiterm-mcp `core.ts` resume validation). Execution adds names over time (`CLAUDE_CODE_DISABLE_AUTO_MEMORY` since 2026-12-11), so a name-set send breaks every record launched before the addition (BugHub 3beb1932-r11, bot-a5022c62 record e2d3f40f). A launch after the refused-resume close is fresh and sends the names again. A launch right after this transport plain-closed the seat (`plainClosed`, set by a `pty_close` without hibernate, cleared by the next `agent_launch` or a hibernate close) is fresh too and does not observe the record again: the close just removed it. Any other local wake observes the record once (a wake reuses the observation it already took, e.g. the stale-hibernated check or the codex/ACP check) |
| `state=hibernated` of a different harness (non-fallback session, e.g. hibernated `claude-machine` after switching the Bot to `antigravity`) | Close the old hibernated record (`pty_close`, no `hibernate: true`) and start fresh under the Bot's saved harness, avoiding `AGENT_RESUME_CONFLICT` on ACP harnesses where `wakeNow` does not auto-close on resume refusal. Aiterm's `pty_send` resumes a hibernated record under its SAVED harness (aiterm 0.70.142: no `AGENT_SESSION_REQUIRED`), so there is no refused send for a Codex record: when the runtime record of the session names another base harness than the saved one, `hibernatedOtherHarness` observes the seat BEFORE the first send and, if hibernated, raises the same refusal (typed `AGENT_SESSION_REQUIRED`, not started) so this row applies. Same base harness: no extra observe for this check (a Turbo cursor/grok machine seat is observed before the send by its own rule, [seat-capabilities.md](modules/execution/seat-capabilities.md) "Turbo baseline"). An unreadable observation (`observed` null) never throws: it takes the ordinary wake path |
| `state=hibernated`, Claude **main** seat of the container, and the stale verdict below is "fresh" (fresh-wake-after-cache: Owner 2026-11-28, the 1-hour prompt cache is gone and a resume re-reads the whole conversation at full price; Owner 2026-12-30, over 200K tokens a resume is not worth it even while the cache is alive) | `pty_close` of the record (stop version checked), one stderr line `hibernated seat past its prompt cache, starting fresh` (age) or `hibernated seat over 200K tokens, starting fresh` (size), then the launch starts a new conversation with Throughline short-term memory. Verdict "resume": no close, the row above. State x event: "Stale verdict" below |
| That resume refused by Aiterm (`AGENT_RESUME_CONFLICT`, `AGENT_RESUME_UNCONFIRMED`, `AGENT_RESUME_FAILED` in `wakeNow`) | Close the record and start fresh, as before (Owner 2026-11-07: a delivery wakes the seat; it fails only when the wake fails). One stderr line `hibernated seat not resumed, starting fresh` |
| The launch outcome is unknown (no answer from Aiterm, or `AGENT_LAUNCH_UNCONFIRMED`), or a stop / admission change / closed members lease seen before or after the resume (also after a returned refusal) | Nothing closed; the delivery fails as a launch failure and the next delivery decides again from a new observation |
| Any other record without a running turn (failed, vanished, live but refusing) | Close and start fresh (unchanged) |

#### Stale verdict (fresh-wake-after-cache)

Inputs, all about the hibernated record of the Bot's current session:

| Input | Source | Unknown when |
|---|---|---|
| `size`: tokens the conversation re-reads | `contextTokens` in that session's entry of `execution-runtime-launches.json`. `closeIdle` writes it just before its `pty_close {hibernate:true}`: the live seat's `get_context_usage` control request only (the query `seatInspect` also makes), field `totalTokens`, with one 2 s limit on the whole query because deliveries wait on the sweep meanwhile. A failed, late or non-numeric answer removes the field; the hibernate goes on either way. A new launch of the session rewrites the entry, so the field never crosses into a new conversation | Every harness other than `claude-machine` (terminal `claude-code` seats included), a record hibernated by anything but `closeIdle` and never sized before, an entry from an older engine |
| `age`: time since the newest completed turn | Throughline `observer-read` of the seat's project (`completed_at`) | Throughline unreadable or no time |
| `turns`: completed turns, counted up to 20 | the same read | Throughline unreadable |

| `age` | `turns` | `size` | Verdict |
|---|---|---|---|
| unknown (Throughline unreadable, or no completed turn) | any | any | resume |
| known | any | over 200,000 | fresh (size) |
| over 60 min | 20 or more | 200,000 or less, or unknown | fresh (age) |
| over 60 min | under 20 | 200,000 or less, or unknown | resume |
| 60 min or less | any | 200,000 or less, or unknown | resume |

Size over 200,000 starts fresh whatever the turns, before and after 60 min (Trony 2026-12-30). An unknown `age` resumes because a fresh start would either have no Throughline memory or fail to read it.

Scope: local `claude-code` / `claude-machine` main seats, the same seats as before, fallback steps included. Remote seats, other harnesses, clones ([clone-seats.md](modules/execution/clone-seats.md)) and a wake pinned to a given session never get a verdict. No setting and no screen.

The verdict is taken at both places that resume a hibernated record, with one predicate:

The order is: observe (only a hibernated record goes on), read `age`, `turns` and `size`, then, before a close, observe again as the last step. Anything but `hibernated` then means no close and the ordinary path, because `pty_close` has no "only if hibernated" condition. The close also checks the stop version, the members lease and the admission.

- `dispatch`, before the first `pty_send`, beside `hibernatedOtherHarness`, with the exclusions of `wakeNow` (setup test, bound execution, fallback session without a live plan, remote): `pty_send` can resume a hibernated record inside the call, so `wakeNow` alone is not on every wake's path. "fresh" raises the same not-started refusal, which takes `wake_hibernated` into `wakeNow`.
- `wakeNow`, before `agent_launch` (`discardStaleHibernated`): restart, configuration and recovery wakes.

The restart resume of a turn that was running (`resumePreviouslyActive`) is not a wake of a resting seat and takes no verdict.

| Seat state | Event | Next state |
|---|---|---|
| live, idle | idle sweep, hibernate accepted | hibernated; `size` recorded or removed |
| live, idle | idle sweep, `AGENT_BUSY` or no answer | live; the next sweep records again |
| live, idle | idle sweep, hibernate refused | closed (unchanged); the next launch rewrites the entry |
| live (idle or busy) | delivery, restart, configuration | unchanged behavior: no verdict, never closed by this rule |
| hibernated | delivery or wake, verdict "resume" | live, same conversation |
| hibernated | delivery or wake, verdict "fresh" | closed, then live with a new conversation and the same words |
| hibernated | delivery, observation unreadable | no verdict: the ordinary send, as today |
| hibernated | stop or admission change before the close | hibernated; nothing closed |
| closed by the verdict | launch fails or has no answer | no record; the delivery fails as a launch failure and the next one launches fresh |
| hibernated | body or engine restart | hibernated; `contextTokens` is read back from the file |

Known limit: `size` is as of the last sweep hibernate. A seat that `pty_send` resumed and something other than the sweep hibernated again keeps the earlier value.

Known limit: a Bot whose model or effort was changed while its seat was hibernated gets `AGENT_RESUME_CONFLICT` and a fresh conversation on the new settings. Proof of "same conversation" is the vendor transcript (same session file grows), never the answer text.

2026-11-13 23:0x JST (a67, Rapi's Mac seat, failure of the same operation after a49). The resume refusal also comes back on a wake that never observed the record as hibernated: the body's Aiterm had lost the terminal binding of the hibernated remote seat (Aiterm a66), so the observation read `exists=false`, delivery and `restart_session` went straight to `agent_launch`, and Aiterm on the terminal refused the resume (`AGENT_RESUME_CONFLICT`, a symlinked project folder compared unresolved, Aiterm a66). No path closed the record, so every delivery and restart failed. The rule therefore lives in `wakeNow`, the one launch every wake goes through (delivery, wake-first, restart, configuration):

| `agent_launch` result in `wakeNow` (non-execution) | Then |
|---|---|
| Aiterm ANSWERED a resume refusal (`AGENT_RESUME_CONFLICT`, `AGENT_RESUME_UNCONFIRMED`, `AGENT_RESUME_FAILED`) | Lease, stop version and admission checked; one stderr line `hibernated seat not resumed, starting fresh`; `pty_close` of that session name; a remote seat gets a new seat credential (`remoteSeats.prepare`; the close revoked the old one); checks again; ONE more `agent_launch`. Its failure is the launch failure (typed) Before the close, one stderr line `resume refused <code>: <bot> {harness, model, reasoning_effort, fast, cwd, session_name, fallback, env}` names the inputs sent (`env` = the env_vars names of a launcher-run launch; no values), because Aiterm names no field of the refusal (BugHub 3beb1932-r11) |
| A resume `agent_launch` Aiterm answers `startup.status: "pending"` (claude-machine host still retrying Claude's org-policy refusal, Aiterm 0.70.168) | Not a refusal: `AitermClient.call` waits (`pty_observe` every 5 s, up to 30 min) and returns the settled launch as a ready resume; no close, no fresh start, no resend. `agent_failed` / vanished seat = `AGENT_RESUME_FAILED` as above; no answer = `AGENT_RESUME_UNCONFIRMED` (nothing closed). A `pty_send` refused `AGENT_RESUME_PENDING` (`input: not_sent`) keeps the seat: no observe, close or launch |
| Refusal without an answer (outcome unknown), or a stop / admission change / closed lease before the close | Nothing closed (the conversation is kept); the launch failure is returned |
| Any other launch error | Unchanged (R13 key reload, leftover close) |

2026-11-14 (kiro-launch-fail-rapi, Rapi's Mac seat, 18:16 and 19:47 JST). A send refused on a LIVE idle remote seat went to the recovery, which closed the seat (`pty_close`, the conversation discarded) and then launched fresh; the fresh launch failed (`AGENT_LAUNCH_UNCONFIRMED`, `native_reason=native_condition_refused`, Aiterm's identity check under a tmux stall, fixed in Aiterm 0.70.59). The delivery failed AND the conversation was gone, and the status kept only `BOT_LAUNCH_FAILED`. The recovery of a live seat therefore keeps the conversation until a launch has answered:

| Recovery close of a live seat with no running turn (`exists=true`, not `hibernated`) | Then |
|---|---|
| `pty_close {hibernate:true}` succeeds | The ordinary `wake` resumes the same conversation (same session name). A resume Aiterm refuses closes and starts fresh in `wakeNow` (a67 table). A failed launch leaves the record hibernated: the next delivery observes `state=hibernated` and resumes it |
| Aiterm ANSWERED a hibernate refusal (`AGENT_HIBERNATE_UNAVAILABLE`: no resume recipe, `AGENT_BUSY` with no accepted work on the seat, any other returned code), or the Aiterm has no `hibernate` input (`ACCOUNT_CAPABILITY_UNAVAILABLE`, nothing issued) | Plain `pty_close` and fresh launch, as before (the seat cannot be kept; Owner 2026-11-07 wake-first) |
| Aiterm ANSWERED `AGENT_BUSY` (also a message-only remote refusal) and the seat has accepted work: a job with a receipt, or a followed turn, not `nativeUnconfirmed` (bug-39f23a1d88ed-r46) | Nothing closed, nothing typed (`hibernate_busy_kept`): `SEAT_TURN_RUNNING`, the receipt keeps the same ID queued and is retried at the turn end / 60 s. Exits: the accepted work ends, Aiterm stops answering `AGENT_BUSY` (hibernate succeeds), or the Owner stops the Bot. No timeout closes the seat. A refused hibernate close also keeps the seat's observation and restart activity |
| Hibernate close with no answer (the 60 s MCP limit; Aiterm keeps closing) | `seatClosedAfterTimeout` reads that session once. `state=hibernated`: the close finished, so the ordinary `wake` and the same words follow. Open, still stopping or unreadable: nothing else is closed or sent, the delivery fails (`BOT_LAUNCH_FAILED`), the next delivery decides from a new observation (BugHub 8c23f7cd r4) |

A record without a terminal (`pane_alive=false`, not hibernated) is closed as before: there is no running CLI to hibernate. The failure of an unacknowledged delivery records Aiterm's symbolic code in the queue diagnostic when execution is the reporter (code selection: [delivery-failure-report.md](modules/execution/delivery-failure-report.md); `diagnostic_log` JSON `{stage, botId, deliveryId, code, cause, native_reason}`; `cause` = Aiterm's leading error code such as `AGENT_LAUNCH_UNCONFIRMED`, `native_reason` = the `native_reason=` token when it is one of Aiterm's known symbols; each null when absent, unknown, or the error is not a refusal Aiterm answered). Only these two closed tokens are read, and only from a returned Aiterm refusal (agent_launch text may hold private values, so the text itself is never kept). The stored delivery status keeps its closed `delivery_error:{code}` (conversation contract unchanged).

Every dispatch wake (the hibernated resume, the target-move wake and the final recovery wake) passes the dispatch admission check into the wake, so an admission or input-permission change during `agent_launch` closes nothing. Known limit: the close reaches the terminal only while the body's Aiterm keeps the seat's terminal binding (a66); without it the close is local, the second launch meets the same refusal and the typed launch failure stays.

Aitermが受け付けた後の返りに追う手がかり（event_cursor/wait_process）が無い時は、失敗にせず受理として終える（完了は追えない）。配送前には設定操作を挟まない。通常送信の前には観測を挟まない。設定延期と各条件の保護対象・解除は[配送と設定の正本](modules/execution/configuration-delivery.md)に従う。

`agent_launch`の`startup=ready`と`pty_send`の入力受付確認は、Aitermの中で別々の30秒予算である（どちらも入力欄が500ms間隔で11回続けて入力待ちと読めた時に通る。`pty_send`に公開のready_timeoutは無い）。起こした直後の席は入力欄を描いた後も起動の仕事（MCP初期化・hook・履歴の描画）を続け、同時起動の負荷（2026-11-07 20:18–20:20、9席同時、load≈18）では二つ目の予算が尽きて`AGENT_INPUT_NOT_READY`（本文未送信、「少し後で再度pty_send」の案内付き）で断られる。元から生きていた席への送信は同時刻に全部通った。`dispatch`は、このdispatchで起こした席への最初の送信がその型付き未入力拒否（`BOT_INPUT_NOT_READY`、`agentResumeResult`なし）で断られた時だけ、同じ文を上限3回まで送り直す。各回の待ちはAitermの受付確認が持つので配送側は眠らない。起こしていない席の断りは上の段落の経路（閉じて起こす）へ行き、受付後の不明は送り直さない。上限まで断られた時はその失敗を返し、再起動を繰り返さない。

型付き復帰拒否は`pty_send`の`aiterm.agent-resume-error.v1`（Aiterm 0.70.43以降は`_meta["aiterm/resume_error"]`、それより前は`structuredContent`）を同session・固定enum・ID型・未送信/席確認の契約で検証する。本文や旧版の文言から推測せず、相反するexecution errorを優先する。型付き復帰拒否は明示の未送信なので、動いているターンが無ければ起こす（休止中の席は閉じずに再開、それ以外は閉じて起こす）。この分岐は新契約を返すAitermの正式供給が必要であり、席のlive世代や復旧成功の証明にはしない。

native本人性の拒否（Elegg裁定 2026-12-12、BugHub 7681ba25 / b740c850）: Aitermが新しく返す型は、`input`が`not_sent`（最初の入力の前）か`unknown`（後）、任意の`reason`が`native_replaced`か`identity_unknown`である。`input=unknown`は`BOT_SEND_OUTCOME_UNKNOWN`（effect possible）で、再送も閉じも起こし直しもしない。`reason=identity_unknown`の未送信は席の本人性が読めないだけなので、席を閉じず起こし直さず、`BOT_INPUT_NOT_READY`のまま同じ文を一度送り直した後に断る。型付きの未送信の証明が無い`pty_send`の拒否は、同じく`BOT_SEND_OUTCOME_UNKNOWN`にする（"Typed pty_send refusals"）。席が健全でも一覧が読めないだけで「置き換わり」と返る旧版の欠陥があるため、これを閉じて起こし直す理由にしない。

通常構成は`createApplicationServices → createManagedTransport`で、直接`pty_send/agent_stop`を使う（旧ExecutionBridgeは本番で使われておらず、a532b2 stage 1で削除済み）。通常構成の`resumeDelivery/closeDeliveryLaunch`（2026-11-08、トロニー「失敗記録から出られない」の修理）では、`BotSessionState.reconcileLaunch`が席の一致だけを確かめ、通常経路の回復値`{ordinary:true, reservation:{request}, binding:{target:{launch:target}}}`を返す（親の`conversation-execution-effects`が照合する`binding.target.launch`を持つ。nullは親で読めず落ちる）。`submit`はこの値を`job.execution`にせず、通常のdispatchで届ける。保存済みの配送は同じdelivery_idのまま通常の`notify`で再配送され、席が無ければ起こしてから届ける。同じ席への順番は`dispatchInOrder`が保つ。`closeLaunch`は動いているターンが無い時に席を`pty_close`し、次の配送で起こす。残る拒否は二つ。席の不一致（`BOT_RECOVERY_TARGET_INVALID`）は別の席を閉じないため。出口は正しい席を指定し直すこと。動いているターンがある席のclose（`EXECUTION_BUSY`、未実行）はそのターンを壊さないため。出口はターンが終わった後のclose。再配送してよいか（結果不明の文を送り直すか）は、明示の回復を求めた送り手が判断する。

旧adapter（`ExecutionBridge`、`reserveExecution`、`dispatchExecution`、`interruptExecutions`）は、a532b2 stage 1（2026-11-23）で削除した。参照IDの組み立て（`deliveryExecutionRef`など）だけが`execution-bridge.mjs`に残る。

## Typed pty_send refusals (aiterm-mcp >= 0.70.184, contract agreed with Elegg 2026-12-22)

BellTeam reads no error prose. Every `pty_send` `isError` result carries `_meta["aiterm/error_code"]` (`aiterm.error-code.v1`, never null; uncoded = `PTY_SEND_FAILED`) and `_meta["aiterm/send_effect"]` (`{schema:"aiterm.send-effect.v1", effect:"not_started"|"possible", session_id}`). Remote-seat relay forwards `_meta` unchanged.

```mermaid
flowchart LR
  A["Aiterm pty_send isError<br/>_meta error_code + send_effect"] --> C["AitermClient.call (Body)<br/>aitermErrorCode, sendEffect (requested session_id only), effect=possible, BellTeam code"]
  C --> T["AitermTransport.sendToSession (execution)<br/>TUI_BACKGROUNDED / TTY_COOKED -> error.code"]
  T --> R["send-refusal recovery / receipt<br/>reads error.code, sendEffect, effect"]
```

| `send_effect` x code | BellTeam result | Recovery |
| --- | --- | --- |
| `possible` (any code, incl. `STEER_NOT_QUEUED`, `STEER_STILL_QUEUED`, `PTY_SEND_FAILED`) | `effect=possible`, `BOT_SEND_OUTCOME_UNKNOWN` | no resend, no observe / close / relaunch |
| `not_started`, `AGENT_INPUT_NOT_READY` / `AGENT_INPUT_TARGET_UNAVAILABLE` | `BOT_INPUT_NOT_READY` (409) | resend, else turn_running / relaunch exits |
| `not_started`, `AGENT_SEND_BUSY` | `BOT_SEND_BUSY` (409) | resend later |
| `not_started`, `AGENT_SESSION_REQUIRED` | `AGENT_SESSION_REQUIRED` | relaunch, send once |
| `not_started`, `CLAUDE_SELECT_MENU_OPEN` | `BOT_AWAITING_USER` (409, `not_started`) | same ID stays queued |
| `not_started`, `AGENT_TUI_BACKGROUNDED` / `AGENT_TTY_COOKED` | code kept | close (hibernate) + relaunch once, even while busy |
| `not_started`, `REMOTE_IMAGE_UNSUPPORTED` / `IMAGE_TOO_LARGE` | `BOT_IMAGE_UNSUPPORTED` (409; `IMAGE_TOO_LARGE` adds `imageRefusal=too-large`) | with an image attached, the text is resent once without it; else fail. Seat untouched |
| `not_started`, any other code | code unchanged | existing send-refusal recovery; input not counted as started |
| `aiterm/resume_error` / `aiterm/resume_pending` | unchanged typed handling (`input` not_sent / unknown, `AGENT_RESUME_PENDING`) | unchanged |
| `send_effect` absent, malformed or for another session, and no typed not-started proof (`resume_error` `input:not_sent`, `resume_pending`, `effect:not_started`) | `effect=possible`, `BOT_SEND_OUTCOME_UNKNOWN` | no resend, no close / relaunch |

Precedence: any `possible` (send_effect, `resume_error` `input:unknown`, `executionError`) wins; then typed `resume_error` / `resume_pending` keep their own result; then the code mapping. The transport counts a job as unsent from `sendEffect` / `effect` / `executionError` `not_started` or a known BellTeam code.

Release condition: this consumer ships only in a Body whose pinned aiterm-mcp is >= 0.70.184 (0.70.183 sends no `send_effect`, so refusals would lose their classification). Do not publish it as a module-only execution row to an older Body: the client that reads `_meta` is the Body's.

`BOT_SEND_OUTCOME_UNKNOWN`は起動復旧より先に拒否する。認証/起動はtyped receiptと安全enumだけを残し、`captureMcpError`の通常本文記録の対象外。席側の短命起動でも`run-seat-aiterm-launch`が選別したエラーfieldsを返す（再開診断の閉じた語`resumeFailure`/`metaKeys`を含む。BugHub d23c7c27）。


## 部屋は全員への配送と返信担当を分ける

正本を[会話・履歴module](modules/conversation/delivery.md#部屋は全員への配送と返信担当を分ける)へ移した。

## 整理の単位

配送全体を汎用taskへ置換せず、同期追跡・回答取得・画像保持を小関数へ分けた。checkpointの位置、同期のfollower決定、例外の返し先は上表のまま。通常/旧adapterの状態と公開Map別名は互換callerを確認してから整理する。単なるMap名の変更や全callbackの一本化はしない。

実装：[messenger.mjs](../../src/messenger.mjs)、[aiterm-transport.mjs](../../src/aiterm-transport.mjs)、[delivery-job.mjs](../../src/delivery-job.mjs)、[room-messenger.mjs](../../src/room-messenger.mjs)、[execution-bridge.mjs](../../src/execution-bridge.mjs)。確認先はmessenger、aiterm-transport/send-rejection、delivery-job/recovery、room-messenger/routing、bot-session-state、execution-bridge、seat-aiterm-launch。局所検証と図の読取確認は[確認範囲](detail-status.md)で区別する。

現branchでは追跡担当の同期決定を`followAcceptedDelivery`、回答取得を`readTurnAnswer`、画像保持の同期判定を`retainUntrackedImages`へ抽出した。全checkpoint、accepted/completionの所有、onTurnEnd/回答を出す分岐、削除awaitとactivity.releaseの位置はsubmitに残る。関連123件を局所確認し、本番/native再送はしていない。

**失敗の段階の符号（chart-reminder-first-wake、2026-11-26）。** `dispatch`は起こす前に段階を`BOT_LAUNCH_FAILED`、文を打つ前に`BOT_SEND_FAILED`と置く。席が文を受けた（受領が返った）後は段階を外し、その後の待ちの失敗は`BOT_DELIVERY_FAILED`（受理済み・完了不明の追跡に残る）にする。以前は起こした直後に文が通った配送でも、待ちが失敗すると起動の失敗と記録され、画面には「起動に失敗」と出ていた（センチの実験、起こした席の最初の催促3631a06a）。

## 受け付けた配送が後で失敗したら、送り手のBotへ一度だけ知らせる（t2-kiro-failed-delivery-notice、2026-12-18）

Marian→Maxwellの送信は`delivery=queued`で受け付けられた後、ターンが`BOT_DELIVERY_FAILED`（原因`GEMINI_WEB_SELECTOR_BROKEN`）で終わったが、送り手には何も届かず、キューを読むまで分からなかった。失敗の状態は`onStatus('failed')`で会話の履歴へ保存されるだけで、送り手へ向かう辺が無かった。

| 状態 × 出来事 | 次の状態 / 出口 |
| --- | --- |
| 受付済みの配送（`queue.from`が登録済みのBot、宛先と別）× ターンが失敗で終わる（`onStatus('failed')`の保存後） | `failureNotice`が送り手へ**一通**（scheduler名義の`sendmessage`、配送ID・宛先・段階・原因コード・「必要なら送り直す」）。再送は送り手の判断で、自動では送らない |
| 同じ配送ID・段階で再び失敗（耐久受付の再試行、二重の呼び出し） | `filedDeliveryFailureNotices`の鍵で何もしない（`recordDeliveryFailure`と同じ一回の規則） |
| 停止、起動前の待ち（`BOT_AWAITING_USER`、モジュール入れ替え、別端末の未開始の証明）、利用上限で配送済み扱い、画像・メモリの設計された断り | 知らせない（失敗ではない、または受付が続きを持つ） |
| `queue.from`が利用者、scheduler、不明、または宛先自身 | 知らせない。通知自身の失敗も、送り手がschedulerなので連鎖しない |
| `failureNotice`が無い、または送信が断られた | 配送の結果は変えない。標準エラー一行だけ |

```mermaid
flowchart LR
  Fail[onStatus failed saved] --> Gate{from is a registered Bot, not target, not designed wait}
  Gate -->|yes, first time for delivery+stage| Notice[failureNotice: scheduler sendmessage to the sender, once]
  Gate -->|no| End[nothing]
  Notice --> Sender[sender reads the failure and decides whether to resend]
```

実装：`src/aiterm-transport.mjs`の`noticeSenderOfFailure`。送信口はexecution内で既にある`continuation.messenger`（scheduler名義）を使い、新しいportは足さない。会話の履歴・配送状態は変えない（会話moduleの持ち物）。

## 動いているターンで入力を受けない席は、失敗にせず同じIDを待たせる（bug-0a8125e875ae-r14 / bug-ad25bad2bdce-r6、2026-12-19）

一次証拠（エマ、本体の診断と配送ログ、2026-12-19 00:00–00:03Z）: トロニーの席（Claude、1st-fallback）宛ての二通、eb5a95c1（scheduler）と82be0fc9（bot-9482c0a1）。どちらも`pty_send`が`AGENT_INPUT_NOT_READY ... 文字列は送信していません。state=busy reason=turn_running`で断られ、100〜123秒後に`failed`（`BOT_LAUNCH_FAILED` / `BOT_SEND_FAILED`）、続けて`unknown`になり、BugHub 3beb1932 / b740c850に積まれた。本文は席へ入っていない。

原因: 送信の断りの回復（上の`turn_running`出口）は「走っているターンの席は閉じない」で正しいが、断りをそのまま投げていた。保存配送は、受付の呼び出しが投げた失敗を未開始と証明できず、同じIDを`unknown`で終わらせて再送せず、診断も「起動／送信の失敗」として積む。待てば終わるだけの断り（ターンが終われば入力を受ける）が、失敗として扱われていた。

| 状態 × 出来事 | 次の状態 / 出口 |
| --- | --- |
| 生きた席、`state=busy`、`pty_send`が型なしの`BOT_INPUT_NOT_READY`（本文未送信、`agentResumeResult`なし、再送上限まで断られた） | 出口`turn_running`。`BOT_AWAITING_USER`（409、`not_started`、`awaitingReason: SEAT_TURN_RUNNING`、元の断りを`cause`に持つ）を投げる。保存配送は同じIDを`queued`に残し、その席のターン終了（キューの変化・Botの待機）か60秒の見直しでもう一度届ける。失敗の状態も診断の記録も無い |
| 同じ席で、上の再送がAitermに受けられた | 通常の受付。待たない |
| 型付き復帰拒否（`agentResumeResult`）、受付後の不明（`BOT_SEND_OUTCOME_UNKNOWN`）、動いていない席 | 変更なし（それぞれ従来の出口） |

この待ちの出口は、ターンの終了と60秒ごとの見直しで、期限は無い（質問画面の待ちと同じ。`BOT_AWAITING_USER`の既存の仕組みを使い、新しい符号・保存・port・試験用の分岐は足さない）。席が本当に壊れて入力を受けなくなった場合は、`observe`が`busy`でなくなり、通常の回復（起こす／閉じて起こす）に入る。

## Seat input unusable: AGENT_TUI_BACKGROUNDED / AGENT_TTY_COOKED are relaunched even while the seat reads busy (bug-ad25bad2bdce-r7, 2026-12-21)

Primary evidence (BugHub b740c850 / 7681ba25, 2026-12-21 00:01Z, delivery `3ed274b3` to `bot-bc754929`, session `...-1st-fallback...`): `pty_send` returned `aiterm: AGENT_TUI_BACKGROUNDED session=... foreground=bash` (Aiterm 0.70.183 tried `fg` and the agent still was not the foreground process group; "送信していません"). Aiterm 0.70.183 has one sibling with the same shape, `AGENT_TTY_COOKED` (tty cannot be set back to raw, "送信していません"); every other "送信していません" refusal is already mapped (`BOT_INPUT_NOT_READY`, `BOT_SEND_BUSY`, `AGENT_SESSION_REQUIRED`, `BOT_AWAITING_USER`, resume refusals).

Cause: neither code was mapped (Aiterm's text puts ` foreground=<shell>` between the session id and the newline, which the first fix's client matcher missed, and a mapping in `aiterm-client.mjs` runs from the Body image, not from a hot-swapped execution release; found by rabbit pre-acceptance of 8c6d9a74), so the refusal reached the send-refusal recovery as an untyped error. A seat whose agent is stopped or in the background still reads `busy` in Aiterm's observation (its turn never ends), so the `turn_running` exit ("never close a seat whose turn runs") rethrew the raw refusal: `BOT_SEND_FAILED`, `error_type: unknown`, and no later delivery could leave that state. Reproduced in `test/aiterm-transport.test.mjs` (observed `busy` threw; observed `idle` already relaunched).

| State x event | Next state / exit |
| --- | --- |
| `pty_send` refused with `AGENT_TUI_BACKGROUNDED` or `AGENT_TTY_COOKED` (typed, see "Typed pty_send refusals") | `sendToSession` sets `error.code` from `aitermErrorCode`; the job never counts as input started |
| that refusal, seat live (idle or busy, local or remote) | no `turn_running` and no `remote_seat_held`: Aiterm proved the input cannot reach the agent, so its turn cannot be progressing. `close_and_wake` (hibernate close keeps the conversation, else plain close; `AGENT_BUSY` with accepted work waits instead, see the recovery close table), then the same words once |
| the send after the relaunch is refused again | the refusal is thrown as is (only `BOT_INPUT_NOT_READY` is resent after a wake): one relaunch, no loop |
| any other refusal | unchanged |

Named protection kept: a running turn is still never closed on any other refusal; the hibernate close keeps the conversation. Self-exit: one relaunch per delivery, then the typed failure; the next delivery decides again from a new observation.

## Hibernated seat after a settings change (BugHub b5159a79)

`runtimeLaunches` records `{model, reasoningEffort, fastMode}` at launch, ACP resume and successful configure. At dispatch, a local seat whose saved settings differ and whose observed state is `hibernated` takes the wake route (like `hibernatedOtherHarness`) instead of a pty_send resume. Antigravity (ACP) seats follow the same close-and-fresh fallback as others on a resume refusal; Grok/Cursor machine seats keep their no-retry contract.
