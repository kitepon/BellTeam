# 起動・席の実行機構

責任者：エピネル。現行の起動・席実行を説明する。サービス組立ては[integration](../integration/README.md)、project構造は[members](../members/README.md)、記憶形式は[memory](../memory/README.md)が所有する。調査起点と確認範囲は[全体図](../diagrams/README.md)を参照。[機能図](../diagrams/README.md)の起動と席境界を詳しくする。ここで示すUID/設定は製品のコード上の契約であり、Host設定の新しい変更指示ではない。

## 正本を用意してからサービスを開始する

```mermaid
flowchart TD
  Supervisor["通常起動のlock確認"] --> Bootstrap["席窓口と台帳の準備"]
  Bootstrap --> Setup["setupを順に実行<br/>CLI登録・指示を更新"]
  Setup --> Services["各機能とcallbackを組む"]
  Services --> Runtime["HTTPと内部MCPを組む"]
  Runtime --> Signals["SIGINT/SIGTERMを先に登録<br/>以後のsignalはstopへ"]
  Signals --> Features["任意機能を初期化<br/>履歴watchを登録"]
  Features --> Listen["private Unix業務HTTP・内部MCP listenを確認"]
  Listen --> Quiesce["本体quiesce socket<br/>/run/bellteam-server/quiesce 0700<br/>失敗は記録して継続"]
  Quiesce --> Gateway["公開Web受付子を起動・readyを確認"]
  Gateway --> Ready["afterListenReady一度<br/>上限60秒・失敗/期限は記録して継続"]
  Ready --> Loops["予定・観測のloop開始"]
  Loops --> Shutdown["終了signalを待つ"]
  Shutdown --> Stop["stop: 起動step停止→onShutdownSignal<br/>上限10秒・失敗/期限は記録"]
  Features -. 起動中signal .-> Stop
  Ready -. 起動中signal .-> Stop
  Stop --> Close["公開受付子を停止・回収後<br/>loop・通信口・処理を閉じる"]
  Close --> Result["終了失敗を集めて返す"]
```

| 段階 | 実関数 | 正本・副作用・失敗 |
| --- | --- | --- |
| 通常起動の入場 | `supervisor.mjs`のUID1001分岐 | 固定entryから受けたFD3/4のinode/metadata/flockを検証。失敗はbootstrapより前に126 |
| H1起動採用 | `adoptRuntimeResume/adoptResumeGeneration` | [H1接続候補](resume.md)。既lock後・bootstrap import前にprivate入力を1000 CLIへpipe。失敗/不明はbootstrapへ進まず、採用済みbundleは再投入しない |
| 組立て前 | `bootstrap.mjs` | top-levelで実処理を行う。席側でnative Aiterm登録を解決→settings/Owner/rules/Bot台帳→directory→旧CLI写し整理→setup→CLI登録→指示生成 |
| service生成 | `createApplicationServices` | 台帳/会話/制御/記憶等の同じ実体を組む。詳細は各機能図へ。HTTPごとに別writerを作らない |
| 入口の生成 | `createApplicationRuntime` | 同じserverOptionsで非公開Unixの公開API handlerとloopback内部HTTPを構築。公開Web受付子との境界は[integrationの正本](../integration/README.md#公開web受付の二プロセス化初回差分)。内部MCPは同じserviceと内部API中継を使う |
| signal登録 | `supervisor.mjs`→`waitForShutdown().then(runtime.stop)` | `createApplicationRuntime`の後、`start`より前に登録。FD3/4検証・`adoptRuntimeResume`・bootstrapの順は不変。それより前のsignalは従来どおりNode既定の終了 |
| 開始 | `start` | features.initialize→公開serverのwatch→既停止意図のenforce→private0700一時directory/socket→両listenの準備完了→supervisorが渡した時だけ本体quiesce socket（[本体更新](container-update-bundled.md#pre-stop-quiesce-of-the-exact-old-body-z-c-slice-1-2026-11-08)。listen失敗は`BODY_QUIESCE_UNAVAILABLE`をstderrへ出して起動を続ける）→最小環境/stdio ignore,inherit,inherit,ipcの受付子ready→`afterListenReady`→各loop.start。各await後にstop要求を確認し、要求済みなら`STARTUP_INTERRUPTED`で後段を開始しない（実行中のstepは取り消さない）。それ以外の同期/awaitで捕えた失敗はcloseも試し、両方の例外を保持 |
| listen後の接点 | `services.lifecycle.afterListenReady()` | 公開Unix・内部loopback/MCP・受付子readyの後、updateCenter通知・scheduler/selfTurns/seatTurns/idleより前に一度だけawait。上限60秒。throwは`LIFECYCLE_CONTACT_FAILED`、期限は`LIFECYCLE_CONTACT_TIMEOUT`をstderrへ出し、どちらもdispatchを開始する（一席の不調で受付や他席を止めない）。待機中のstopは`LIFECYCLE_CONTACT_INTERRUPTED`で待機を抜け、dispatchは開始しない。未供給はno-op |
| 終了待ち | `waitForShutdown` | SIGINT/SIGTERMを待ち、keepaliveをfinallyで除く。起動前に呼ぶ |
| 停止 | `stop` | 一つのstopping Promise。①stop要求を立てて起動の後段とafterListenReady待機を止める（新規dispatchを開始しない）②`services.lifecycle.onShutdownSignal({phase})`を上限10秒でawait（phaseは起動完了後`running`、未完了`starting`。startingは回復・drainが済んでいないことを示し、executionは既holdと元のunknownを保持する。失敗/期限はstderrへ記録し続行）③実行中の起動stepの終了を待つ④下の`close`。supervisorは`STARTUP_INTERRUPTED`を正常終了として扱い`BellTeam ready`を出さない |
| 終了 | `close` | 一つのclosing Promiseに集約。最初に本体quiesce socketの受付を止めsocketを消す（処理中の要求を待たない）→受付子のdrain（5秒でその子だけ強制終了、stdio回収後に失敗返却）→既終了群→private socket directory削除。各終了を順に試し、失敗しても次を閉じる。最後にAggregateError。受付子の単独終了からここへは到達しない |

二つの接点はexecution組立てが`execution.lifecycle = {afterListenReady, onShutdownSignal}`として供給し、`createApplicationServices`が`services.lifecycle`として渡す（未供給は`{}`で両方no-op、挙動不変）。中身（R-resume・held行の再配送・gap summary・hold解放、終了markerの永続化）はKiro/N102が所有し、runtimeは呼ぶ順序と上限だけを持つ。既`close`の内部順序（drain後にlistener停止）は変えず、30秒のstop graceに対しては接点を先に置くだけで、close全体が30秒に収まる保証はしない。超過時はDockerが終了させ、installerは停止結果を記録する（[本体更新](container-update-bundled.md#lifecycle-contact-points-z-c-slice-2-2026-11-08)）。

`createApplicationRuntime`のfactoryをimportしただけではportは開かないが、`bootstrap`のimportは設置や設定更新を行う。二つを同じ「読取り」と扱わない。`server.listen`の呼出しと、OSのlistener準備完了を確認することも同義ではない。この図では新しい起動・停止を実行していない。

## 本体の状態と席のファイルを分ける

```mermaid
flowchart TD
  Server["本体UID1001<br/>台帳stateを所有"] --> Request["操作と入力だけをJSONへ"]
  Request --> Runner["固定entryをsudo -nで呼ぶ"]
  Runner --> Entry["FD・環境を除く<br/>UID/GIDを1000へ"]
  Entry --> Wrapper["base / configured<br/>席の環境を作る"]
  Wrapper --> Operation["短命の席処理<br/>許可操作・入力を検証"]
  Operation --> Project["project・記憶・指示・画像"]
  Project --> Reply["JSON結果 / 安全なエラー<br/>画像は専用stream"]
```

| 窓口 | 主な実装 | 維持する契約 |
| --- | --- | --- |
| 操作のproxy | `SeatRuntime.call/projectFiles/memory` | serverの全環境や設定文書を渡さず、操作ごとの入力。response.errorはname/message/code/statusを復元 |
| コマンド構成 | `seatCommandSpec/requireSeatProject` | 絶対project、mode、command/argsを検証。渡す環境は最小PATH。root-owned entryをcheckoutへ置換しない |
| identity変更 | `scripts/seat-exec.c` | FD3以降・継承環境・groupsを除き、`oom_score_adj=1000`を設定（失敗しても起動は続ける）、実効/実/保存UID/GIDを1000へ。変更後にだけNode/対象commandを実行 |
| env選択 | `run-seat-command` → `baseBotEnvironment/loadBotEnvironment` | configuredのみprojectのenv.shを評価。baseはsetupや短命操作用。env.shのJSON値を通常logへ出さない。シェルの出力はpipeでなくfileで受け、終了だけを待つ（env.shの背景jobがpipeを握っても起動は止まらない） |
| H1固定base | `fixedResumeBase/checkResumeEnvironment` | 信頼済み固定pathをclearenv後に適用し、configured読込後の逸脱は拒否。汎用dynamic envは許可しない |
| 子の取消 | `run-seat-command.run/signalGroup` | detached process groupへsignal。250ms後のKILLを受信時に予約し、leader終了後もgroupが残れば待つ |
| JSONの回収 | `createSeatProcessRunner` | stdout/stderr合計maxBuffer（長く動かし続けるコマンドだけ`discardOutput: true`で出力を保持せず数えもしない。端末鍵保持が合計で64KiBを超えて殺される不具合の修理）、stdin EOF、start/input/nonzero/abortを区別。stdio close前に取消完了を返さない。止めた実行だけは[Stopped seat runs](#stopped-seat-runs-child-exit-ends-the-wait)の契約で子のexit後にstdioを閉じる |
| 許可操作 | `run-seat-runtime.operate` | UID/cwd/root/home検証後、project/memoryは公開method集合だけ。通常memory操作で全件initializeしない |
| 会話添付の一時file | `SeatRuntime.writeTemporaryImage/removeTemporaryImage` | UID1000で生成名の画像を0600/wx作成・削除し、読むCLIと所有者を揃える。server UID1001で作らない |
| project管理 | `ProjectFiles.claim/initialize/writeInstructions/prepareStartupContext/remove` | 既存projectをclaimしない。docs/environment/設定画、git初期化、個別AGENTSと短期記憶を所有 |
| 設定画 | `CharacterSheets.list/open` | 正本直下の許可画像のみ。openはO_NOFOLLOWとfile検証。draftsを一覧へ出さない |
| 画像stream | `createSeatStreamRunner/run-seat-character-sheet` | 先頭metadata→body、size/終了codeを確認するまで最後の1byteを保留。HTTP切断で子を停止 |

### Stopped seat runs: child exit ends the wait

Owner: Molly. From `bug-body-restart-45s-outage-20261228` (e4).

A process that left the command's process group (Aiterm's ssh ControlMaster) keeps a copy of the run's stderr, so `close` never fires although the privileged entry has exited. A *stopped* run (abort or `SEAT_BUFFER_EXCEEDED`) discards its output anyway, so once the entry has exited `createSeatProcessRunner` destroys the child's stdin/stdout/stderr and lets `close` follow. A run that was not stopped still reads to the end. On a forwarded signal the entry exits only after the command's group is gone (`run-seat-command`). If the entry had already exited before the abort, it left without checking the group, so a same-group background job may still run when `ABORT_ERR` is reported; this is accepted (no wait or guard). Error codes are unchanged; no timeout is added and nothing calls `process.exit()`.

| State | Event | Next |
|---|---|---|
| running | abort / output over maxBuffer | stopped: SIGTERM to the entry |
| running | entry exit, pipes still open | exited: keep reading |
| running / exited | `close` | settled by exit code |
| stopped | entry exit | destroy stdio -> `close` -> reject with the stop error |
| exited | abort (Body shutdown included) / output over maxBuffer | stopped: destroy stdio at once (no further exit will come) |
| stopped | entry does not exit | stays pending (unchanged; the wrapper escalates to SIGKILL after 250 ms) |

streamの役割は巨大な画像を全量JSONへ載せないこと。通常の`SeatRuntime.readImage`は小さい会話添付をbase64で回収する別窓口であり、二つを同じbuffer方式へ統合しない。

席のenv.shは席のUIDで動く。本体専用の診断合鍵は`runtimeEnvironment`が除き、bootstrapからの席呼出しでは固定C entryでも継承環境を除く。これを「全Botが互いのprojectから隔離される」と広げない。全席UID1000という既存の責任境界である。

CLI登録・共有設定・hookの正本は[runtimeの登録図](cli-registration.md)。登録更新の所有と失敗の契約も同図で管理する。

## Host memory exhaustion: bias the OOM killer toward seats (Molly, 2026-11-10)

Owner ruling 2026-11-04: the container is never taken down as a whole; only children are lost and restarted. Production 2026-11-10 08:45:18 JST broke it: with host RAM+swap full, the kernel OOM killer chose the body parent `node /app/src/supervisor.mjs` (UID1001, largest single RSS ~820MB, `oom_score_adj` 0). docker-init (PID1) exits with its only child, so Docker restarted the whole container and every seat lost its turn. Each seat CLI was smaller (~300MB) but there were ~40 of them at the same `oom_score_adj` 0.

```mermaid
flowchart TD
  Init["PID1 docker-init<br/>exits when its child exits"] --> Parent["body parent supervisor.mjs UID1001<br/>oom_score_adj 0"]
  Parent --> Modules["resident module children UID1001<br/>oom_score_adj 0<br/>parent restarts them 1s..30s"]
  Parent --> Sudo["sudo -n (root, small)"]
  Sudo --> SeatExec["bellteam-seat-exec (root)<br/>writes oom_score_adj=1000, then UID1000"]
  SeatExec --> SeatTree["every seat-side process, inherited across fork/exec/daemonize:<br/>tmux, claude/codex/grok/cursor CLIs,<br/>their tools (rg, tar, chrome), setup.sh, short seat operations"]
  SeatExec --> BodyAiterm["the parent's own Aiterm execution server (AitermClient launch marked BELLTEAM_OOM_BIAS=0):<br/>run-seat-command.mjs (already UID1000) writes oom_score_adj 0 before it starts the server"]
  Pressure["host RAM+swap exhausted"] --> Pick{"kernel OOM badness heuristic<br/>(oom_score_adj adjusts it, no fixed order)"}
  Pick -->|"biased toward: seat-side processes (adj 1000)"| SeatTree
  Pick -.->|"not immune: still possible"| Parent
  SeatTree -->|"CLI killed"| SeatRecover["seat turn lost; existing failed-seat wake relaunches on next delivery"]
  SeatTree -->|"Aiterm server killed"| AitermRecover["MCP stdio client onclose; next call respawns it through seat-exec"]
```

| Item | Contract |
| --- | --- |
| Where | One point: `seat-exec.c`, before dropping root. Every UID1000 process the body starts goes through it (`seatCommandSpec`). Children inherit the value across fork/exec/daemonize. Docker drops `CAP_SYS_RESOURCE`, so a seat process could write it back down to 0 itself; no BellTeam, Aiterm or CLI code does that (checked 2026-11-10 with the compiled entry: seat reads 1000). |
| Body side | Parent and module children keep the kernel default 0. No negative value: the body runs without `CAP_SYS_RESOURCE`, and the Host's own processes keep their order relative to the body. |
| Effect | A priority bias toward seat processes in the kernel's OOM badness heuristic ([kernel contract](https://docs.kernel.org/6.12/filesystems/proc.html#oom-adj)). It does not guarantee a victim order and does not make the body immune. |
| Failure | Writing `/proc/self/oom_score_adj` failing is ignored; the seat starts and the prior behavior (inherited value, 0) is retained. Not a guard. |
| Body-side Aiterm (Molly, 2026-11-20, a466m) | The parent's own Aiterm execution server is one body-owned process that every in-flight Aiterm read of every seat goes through, but it starts through the same seat command as a seat (UID1000, adj 1000). Memcg OOM 2026-11-19/20 took it about 10 times; each kill failed every in-flight read (GET /api/bots 500, pty_observe unknown). `AitermClient.connect` (parent clients, `seatProject` set) puts the env assignment `BELLTEAM_OOM_BIAS=0` first in its `/usr/bin/env` launch; `run-seat-command.mjs` finds it in the leading assignments of a `/usr/bin/env` command and writes `0` to its own `/proc/self/oom_score_adj` before spawning, so the server and its children keep the kernel default like the body. `seat-exec.c` and the sudo rule do not change (a seat UID may lower the value: Docker drops `CAP_SYS_RESOURCE`, so no minimum was recorded). An older wrapper ignores the assignment and an older client sends none, so mixed body/module versions only keep the bias; no refusal. Failing to write is ignored. A seat's own Aiterm MCP children (started by a CLI) and every other seat-side process keep 1000. |
| No new limit | Turn start and concurrency are unchanged. The box memory bound is the next section (body container owner, Molly, since 2026-11-11). Host swap/OS changes stay Host-owned (Emma). |
| Not covered | The body can still be chosen. The parent's own ~800MB+ RSS is a separate question, not changed here. |

### Which processes of a working seat are protected (Molly a472m 2026-11-21; Kiro 2026-12-31)

Every seat-side process starts at `oom_score_adj` 1000 (`seat-exec.c`), so without a bias the kernel picks the largest, and a working seat is larger than a quiet one (production 2026-11-21: the box at its bound, seat turns lost). The body and modules stay at 0. The bias changes the victim order only: no limit and no refusal.

Two defects of the first version, read on production 2026-12-31 07:00 JST, shape the rules below:

1. **The whole fleet is one seat.** The one tmux server that holds every seat's pane carried `new-session ... -s <one seat's session>` in its command line, so the command-line match counted it, and every pane under it, as that seat. All 74 panes on that server were at 500; that seat's turns moved the whole fleet between 500 and 1000.
2. **Commands inherit the protection.** It lowered all descendants, and a command forks from a CLI already at 500, so a render or a build of a working seat outlived quiet seats and helpers (kernel log above).

```mermaid
flowchart TD
  Activity["SeatActivity (main seats)<br/>CloneSeats live turns (clones)"] -->|"working session names"| Pass["one /proc pass, seat user"]
  Pass --> Tmux["tmux server holding a working pane: 500"]
  Tmux --> Pane
  subgraph Pane["seat session = the pane's POSIX session: working 500, every other pane 1000"]
    Sh["pane leader<br/>env AITERM_SESSION_ID"] --> Cli["machine host / CLI"] --> Mcp["MCP servers"]
  end
  Cli --> Cmd["command in a session of its own and all below: always 1000"]
  Launcher["run-seat-aiterm-launch<br/>writes 500 to itself"] --> Once["one-shot Aiterm: 500"] --> Tmux
  Pressure["memcg OOM: size + adj"] --> First["first: 1000 (quiet seats, forks, every command), largest first"] --> Then["then: 500 (working seats, tmux server, launcher)"] --> Last["last: 0 (body, parent Aiterm, key holder, auth relay)"]
```

| Contract | Value |
| --- | --- |
| Input | the session names of working seats: main seats that are not `SeatActivity.idle`, and clone seats whose row has a running turn (`activity.clones.live`). No other state: nothing per seat is remembered |
| Seat pane | a session leader (`pid == sid`) with a controlling terminal, whose parent's `comm` matches `^tmux(:|$)` and whose `/proc/<pid>/environ` holds `AITERM_SESSION_ID=<name>` (Aiterm sets it on every session; read on production panes 2026-12-31). The command line is not read, so the tmux server and a command that names a session cannot match |
| Seat itself | every process with the pane leader's session id: 500 when the name is working, else 1000. So a new pane that inherited 500, an idle clone and an `ask_readonly` fork go back to 1000 |
| Commands | a descendant of a pane whose session id is no pane's: 1000. Claude runs each shell command in a new session and its MCP servers in its own (read 2026-12-31) |
| tmux server | the parent of a working pane: 500 (its loss ends every seat on it). Otherwise untouched |
| /proc fields | after the last `)` of `stat`: index 1 ppid, 3 session id, 4 tty_nr |
| Refresh | a command inherits 500 at fork, so one timer (10 s) runs the pass while some seat is working, once more after the last one stops, and at the first tick after a start |
| Launcher | `run-seat-aiterm-launch.mjs` (runtime, Molly) writes 500 to `/proc/self/oom_score_adj` first. Its one-shot Aiterm and a tmux server it starts inherit 500 |
| Values written | only over 500 or 1000, as today |
| Failure | a failed write or run is reported and ignored; the next tick tries again. Not a guard: no turn or launch is refused or delayed |
| Where | `src/seat-oom-bias.mjs` (`SeatOomBias`, started by `createExecutionDispatcher` when the parent gives a seat runner; stopped with the engine). The seat-side step is an inline `node -e` script because the module payload is not readable by seat UID 1000 |
| Effect | a bias of the kernel: no victim order is guaranteed, the body is not immune, and a working seat can still be killed when only working seats are left |
| Rollout | execution module row; an older body or module simply never biases |
| Limits | up to 10 s before a new turn is protected or a new command is unprotected; a pane launched while no seat is working stays at 500 until the next pass; a job that outlived its shell (reparented) keeps its value; a CLI that runs commands inside its own session keeps them with the seat, as today (measured 2026-12-31 by running one command from each CLI in print mode: Codex, Grok and Cursor start the command in a new session, like Claude; Antigravity is not measured, its quota was exhausted) |

| Pane state at a pass | Seat session | Its commands |
| --- | --- | --- |
| working main or clone seat | 500 | 1000 |
| quiet seat, fork, just launched, any other pane | 1000 | 1000 |
| execution module restarted | set by the first pass | set by the first pass |

**`BOT_LAUNCH_FAILED` for bot-debf0bcb (06:47:49.3 JST).** The kernel killed `node-MainThread` pid 2328419 (anon 81 MB, adj 1000) at 06:47:48.670 and the launch returned `Connection closed` at 06:47:48.740. That the pid was the launch's one-shot Aiterm is inferred from the time; the kernel line has no arguments. Under this order the launcher and its Aiterm are at 500 and go after every command and quiet seat.

**Body-started commands** stay at 1000 (ruled in the section above). The launcher does not use the command marker (it is not a `/usr/bin/env` command).

### Body-started work: the key holder stays, one-off commands are not lowered (2026-12-31)

Problem: under memory pressure on 2026-12-31 the kernel log shows 100 memcg OOM kills 06:46:47-06:48:22 JST (40 GiB box). Every victim until the last moment had adj 1000, down to `sleep`, `cat` and `sh`; the 2.4 GB renderers of a working seat at 500 went last. Two process waits ended by SIGKILL. The terminal key holder (`src/terminal-key-holder.mjs`, one long-lived command per body) ran at 1000 too and was killed, taking the ssh keys of every remote seat with it.

Ruling (Molly, on Kiro's proposal): process waits and command schedules stay at 1000. With every seat command at 1000 (previous subsection), large jobs are taken before a small waiting `sh`, because the kernel takes the largest first within one class. A 500 class would let a large build started as a process wait outlive every quiet seat.

```mermaid
flowchart LR
  Sched["scheduler.runShellCommand (members)<br/>process wait / command schedule"] -->|"seat runner: sh -c COMMAND (unchanged)"| Entry["seat-exec: adj 1000"]
  Entry --> Cmd["command tree stays 1000"]
  Holder["terminal-key-holder supervise (integration)"] -->|"seat runner: /usr/bin/env BELLTEAM_OOM_BIAS=0 auth ssh KEYS -- holder script"| Entry
  Relay["auth-mediation relay launch (runtime)"] -->|"seat runner: /usr/bin/env BELLTEAM_OOM_BIAS=0 python3 relay.py"| Entry
  Entry --> Wrapper["run-seat-command (runtime)<br/>writes 0 to itself"] --> Keys["holder and relay trees inherit 0, like the parent's Aiterm"]
```

| Contract | Value |
| --- | --- |
| Port | the existing leading assignment `BELLTEAM_OOM_BIAS=0` of a `/usr/bin/env` command; no new value, no new runner option, no runtime change |
| Users of 0 | the body's own long-lived helpers: the parent's Aiterm, the terminal key holder and the auth-mediation relay (`src/auth-mediation-relay.mjs`, one daemon per body) (small, and losing one breaks every seat that uses it). A restarted relay is launched with the marker again |
| Key holder | only the long-lived `auth ssh` run is marked; its short `ssh-add -l` probe is not. A killed holder is restarted by its supervisor, which marks it again |
| State owner | the process's own `oom_score_adj`; nothing is stored, nothing to restore after a restart |
| Failure | the write fails: the command still starts at 1000 (best effort, as today) |

#### The wrapper is kept above its command (2026-12-31, bug-oom-wait-wrapper-20261231)

Cause: `run-seat-command.mjs` stays alive as the parent of its command and inherited 1000 from `seat-exec`. It is a Node process (about 54 MB RSS), larger than a small waiting command, so in a memory shortage it was taken before the command. Test host, 1800 MB limit, 2026-12-31 10:22 JST: the memory eater (973 MB) went first, the wrapper of a process wait (`sleep 900`) went in the same second; `sleep` kept running and the wait ended `signal_SIGKILL`.

Change: after the command has been spawned, and only when the wrapper's own value is `1000`, the wrapper writes `500` to its own `/proc/self/oom_score_adj`. The command tree keeps 1000, so the ruling above (large jobs first) is unchanged. A seat UID may lower the value.

```mermaid
stateDiagram-v2
  [*] --> Inherited: seat-exec set 1000
  Inherited --> Marked: leading BELLTEAM_OOM_BIAS=0 (writes 0, as before)
  Inherited --> Spawned: command spawned (command tree has 1000)
  Spawned --> Kept: own value is 1000, write 500
  Marked --> Running: command spawned (tree has 0, wrapper is not rewritten)
  Kept --> [*]: command ends or wrapper is stopped
  Running --> [*]
```

| Item | Value |
| --- | --- |
| Where | `src/run-seat-command.mjs` (runtime), main command only; the environment-loading runs before it are not touched |
| Applies to | every seat command that goes through the wrapper: process waits, command schedules, module seat-runner commands. A launcher already at 500 and marked helpers at 0 are not rewritten |
| Order after the change | every command and quiet seat (1000) → wrappers and working seats (500) → body, parent Aiterm, marked helpers (0) |
| Cost | one wrapper per running command (about 54 MB each) is taken only after the 1000 class is empty |
| State owner | the process's own value; nothing is stored |
| Failure | the write fails: the wrapper stays at 1000, as today. Nothing is refused |
| Restart | wrappers are per command; a Body restart ends them |

Points the audit has to confirm:

- **The command stays at 1000, and so does everything it starts later.** `oom_score_adj` is copied to the child at fork and the write only changes the wrapper's own `/proc/self`. `spawn` has returned (the child exists) before the write, and the wrapper spawns nothing after the main command.
- **Between spawn and the write** the wrapper is at 1000, the same as today: a kill there ends the command's waiter as it does now. No new state.
- **Why a second process was taken at all** (test host, same second): the group was still at 1839096 of 1843200 kB, because the 973 MB of the first victim had not been returned yet.

The order is a bias of the kernel, not a guarantee: a waiting `sh` is still killed once the larger processes at 1000 are gone. Memory limits are unchanged.

## Box memory bound: BellTeam's demand stays inside its own cgroup (Molly, 2026-11-11)

Production 2026-11-09..11 (Trony, Emma's host assessment r20): the host OOM killer fired 30 times in 48 h. The body container had no memory bound (`HostConfig.Memory` 0, cgroup `memory.max` max), so one runaway seat-side process (a `node` at 5.4-8.0 GB anon killed 7 times on 11-09 14:15-14:18 JST; a `grep` at 3.8 GB on 11-10 10:46) plus the other seats pushed the whole host into global OOM. The kernel then also chose processes outside BellTeam (the nightly backup `tar`, spotter, dbus, systemd). The seat bias above only biases victim selection; it never stops BellTeam's demand from reaching the host.

```mermaid
flowchart TD
  Override["new install: install dir compose.override.yaml<br/>services.bellteam.mem_limit + memswap_limit"] --> Install["sh install.sh (manual/public install)<br/>docker compose config; Aiterm reset/copy path"]
  Install --> Normal["updater private installation/normal.json<br/>(bellteam service incl. mem_limit)"]
  Existing["existing install: one-time edit of normal.json<br/>(backup, add mem_limit/memswap_limit)"] --> Normal
  Normal --> AppUpdate["app Update body swap<br/>input-normal.json = normal with only image replaced"]
  AppUpdate --> Normal
  Normal --> Box["bellteam container cgroup<br/>memory.max = mem_limit, swap = memswap_limit - mem_limit"]
  Box --> Charge["charged inside the box: body, modules, every seat tree,<br/>their tools, box /tmp tmpfs (shmem)"]
  Charge -->|"reaches memory.max"| Reclaim["kernel reclaims the box's own page cache first"]
  Reclaim -->|"still over"| MemcgOOM{"memcg OOM: candidates are tasks in the box only"}
  MemcgOOM -->|"biased toward seat side (adj 1000): usually the runaway tool"| SeatTree["seat-side process killed;<br/>recovery as in the section above"]
  MemcgOOM -.->|"not immune"| Parent["body parent"]
  Box -.->|"not candidates of this box's memcg OOM"| Host["host processes and other products"]
  HostPressure["host-wide pressure from outside the box"] -.->|"global OOM still possible; box tasks can be chosen"| Box
```

| Item | Contract |
| --- | --- |
| Carrier | The bound is installation configuration, not image content. Its home is the bundled updater's private `installation/normal.json`. A new install gets it from the install directory's `compose.override.yaml` (the documented place in `distribution/server/README.md`) through `sh install.sh`. Do not re-run `sh install.sh` on an existing install only to add the bound: manual/public installs take the Aiterm reset/copy path, and only the bundled worker preserves Aiterm ([container-update-bundled](container-update-bundled.md)). An existing install adds the two keys to `normal.json` once (backup first, root 0600, string byte values as `docker compose config` renders them), and the next app Update applies them. `docker update --memory/--memory-swap` gives the same bound live until that swap. App Update replaces only `services.bellteam.image` in that model; `module-update-compose.mjs` and `container-update-compose.mjs` add their mounts in place and keep every other key, so the bound survives every later body swap. A new image's `compose.yaml` never changes it. |
| Production value | `mem_limit: 20g` (21474836480), `memswap_limit: 22g` (23622320128): 2 GiB of box swap. Host 29265 MiB RAM + 8 GiB swap; other products about 3.3 GiB. First value 2026-11-11 was 18g/18g (box peak then 15.43 GiB including page cache, light load 7.6 GiB). Raised 2026-11-20 (a466m): from 2026-11-19 22:19 JST the box sat at `memory.max`, anon 14.2 GiB + page cache 4.1 GiB, `memory.events` max 882677, and the memcg OOM killer took 86 seat-side processes in 2.6 h (65 claude CLIs, about 10 Aiterm execution servers); the demand is the number of live seats times their per-seat tree (a CLI about 290 MB plus its MCP servers), not one runaway process. +2 GiB RAM and 2 GiB swap fit the host (available 9.2 GiB, host swap 4.1 of 8 GiB used before the change); the box swap takes cold seat pages instead of killing a CLI. Production 2026-11-11: live `docker update` 07:5x JST, then both keys added to `normal.json` before the 0.70.12 app Update; 2026-11-20 the same two keys changed the same way (live `docker update`, then `normal.json`). To change it again, edit the same two keys in `normal.json`, and apply them live with `docker update` or with the next app Update. |
| At the bound | Reclaim, then memcg OOM inside the box. That memcg OOM chooses only among the box's tasks, so host processes and other products are not its candidates. The bound does not make anything immune to a host-wide (global) OOM caused by host-wide pressure; then the 2026-11-10 bias-only contract above applies (no guaranteed victim order, body not immune). No turn is refused, queued or stopped by BellTeam; only the kernel's victim (normally the largest seat-side process) is lost, and the existing seat recovery applies. Not a guard. |
| Distributed default | None. `compose.yaml` keeps no `mem_limit`, because the right value depends on the machine; the README already tells installers to set it in the override. |
| Not covered | Memory written on the host outside the box (for example host `/tmp` tmpfs files created over ssh) is Host-owned. A box that needs more than the bound loses seat-side processes until the value is raised. The box swap is charged to the host's swap: the host owner (Emma) keeps the host swap size; BellTeam takes at most `memswap_limit - mem_limit` of it. |

## Host credential mount: host-delivered secrets reach the box without a restart (Molly, 2026-11-11)

Request: Emma (host owner) for Sora's optional Plaud OAuth vault adapter (K-XQ4SMA, caller `bot-565a9f93/docs/plaud-oauth-writeback-design.md`): a read-only runtime credential and a private writable scratch, both on host ramfs, never in container env, argv or persistent disk. Every existing bind of the body container is `rprivate`, so a host mount made after the container starts is never visible inside. One parent bind with `rslave` propagation fixes that once; after it, the host adds and removes submounts live.

```mermaid
flowchart TD
  HostUnit["host owner (Emma): ramfs submounts under<br/>/run/bellteam-host-credentials/&lt;bot-id&gt;/{credential,relogin}"] --> HostRoot["host /run/bellteam-host-credentials<br/>(host /run tmpfs, shared propagation; root 0755)"]
  Normal["updater private installation/normal.json<br/>services.bellteam.volumes += parent bind"] --> Check{"verify_model_mounts at admission: existing mounts match,<br/>new bind overlaps no running mount"}
  Check -->|"overlaps a running mount, or updater older than the rule"| Refused["HOST_UPDATE_STORAGE_BINDING<br/>(nothing stopped)"]
  Check -->|"new bind, no overlap (admission only)"| AppUpdate["app Update body swap (recreate)"]
  AppUpdate --> Box["bellteam container: /run/bellteam-host-credentials<br/>bind, propagation rslave, create_host_path true"]
  HostRoot -->|"mount / umount propagate host -> box (rslave)"| Box
  Box --> Consumer["consumer Bot tool (uid 1000) reads credential (ro),<br/>writes only its relogin ramfs (rw)"]
  Box -.->|"never: box -> host propagation"| HostRoot
```

| Item | Contract |
| --- | --- |
| Carrier | Installation configuration, like the memory bound above: one entry in `installation/normal.json` `services.bellteam.volumes`: `{type: bind, source: /run/bellteam-host-credentials, target: /run/bellteam-host-credentials, bind: {propagation: rslave, create_host_path: true}}`. Not in the public `compose.yaml` (no distributed default). |
| Updater rule (2026-11-11) | App Update could not add a mount: `verify_model_mounts` required every `normal.json` mount to match a mount of the running container, so the first attempt was refused with `HOST_UPDATE_STORAGE_BINDING` before any stop (production 10:29:54Z, request 573ddbb2; bind removed, swap retried). The updater now admits a new model bind whose target the running body lacks and which overlaps no running mount, at worker admission only; every current mount must still match exactly, and after the start the new body must carry the bind (`container-update.md` "New bind at worker admission"). The rule runs from the updater shipped in the body that is current when the swap starts, so the bind is added with the first approved swap after a body with this rule is live (one recreate, never a separate restart). App Update then keeps it (only `image` is replaced). |
| Live after that | The host mounts or unmounts ramfs under the parent at any time; the box sees it at once (rslave). The box cannot propagate mounts back to the host. Host reboot: `/run` is empty again and `create_host_path` recreates an empty directory so the box still starts; the consumer sees no credential until the host owner remounts it. |
| Paths | Per consumer `/run/bellteam-host-credentials/<bot-id>/credential` (ro ramfs, files 0400 uid 1000) and `/run/bellteam-host-credentials/<bot-id>/relogin` (rw ramfs, 0700 uid 1000). Same path inside and outside. The host owner owns ownership, modes, ramfs verification and teardown. |
| UID limit | Every seat and Bot tool in the box runs as uid 1000 (`bell`); the server is uid 1001. The box has no per-Bot uid, so a file readable by one Bot's tool is readable by every Bot seat in the box. The mount keeps the secret out of env, argv, image and persistent disk; it does not isolate Bots from each other. |
| Not a guard | Nothing is refused or stopped: an empty parent only means the credential is absent, which the consumer reports as its own unavailable state. |

## 設定保存へ管理済みstateだけを渡す

```mermaid
flowchart LR
  Normal[既normal entry / FD3共有保守lock・FD4排他state lock] --> Anchor[runtime: acquireConfigurationStateAnchor]
  Mount[独立state RW mount / root所有control RO mount] --> Anchor
  Anchor --> Identity[正準path・owner・権限・control/state同一inode]
  Identity --> Assembly[integration: application-services]
  Assembly --> Store[execution: ConfigurationIntents trustedAnchor]
  Store --> Validate[毎回anchor identity再検査 / 配下0700・0600]
```

`acquireConfigurationStateAnchor(root)`は既`lifecycle`窓口の固定state条件を公開する。`root === /srv/bellteam`の通常本体だけ、実効/実UID・GID1001、FD3/4のinodeと本人PIDのFLOCK、root0:1001/0750の保守root、state1001:1001/非group-other write、全固定pathのrealpath一致、保守root内stateと固定stateの同一dev/ino、実mountinfoのcontrol RO/state RWを確認し、frozen `{path,uid,dev,ino}`を返す。上位`/`・`/srv`・`/run`はroot所有かつ非group-other write、`/srv/bellteam`は既1000:1000/0711のまま。独立mountのleafは席所有の親からrenameできず、controlのroot所有親とnormal/maintenance lockが管理済み実体を束縛する。実装は[configuration-state-anchor.mjs](../../../../src/configuration-state-anchor.mjs)。

組立ては本値を`new ConfigurationIntents(fixedIntentsRoot,{trustedAnchor})`へ渡す。executionは毎回anchorのrealpath/owner/mode/dev/inoと配下のprivate0700/file0600/symlink/wrongownerを検査する。固定root以外はundefinedで従来の全祖先厳格検査を使う。production条件不成立は`CONFIGURATION_STORAGE_INVALID`で公開受付より前に失敗し、広いUID1000許可や自動chmod/chownへ変えない。パス/UID/anchorをHTTP/MCP入力やenv設定へ追加しない。

信頼するのは既管理mountと正常本体の同UID writerであり、root/Host/Docker管理者や悪意ある同UID1001から隔離する契約ではない。state0711は既call-bridge等の到達に必要なまま保持し、configuration-intents/Botの0700と対象file0600をconsumerが所有する。保存/prepare/pending/原要求終端と診断の正本は[execution](../execution/configuration-requests.md)、既mount/移行条件は[recovery](recovery.md)。新しい保存サービスや本番権限操作を追加しない。

## Throughline公開observer-checkの実行接続

N102のconsumer差分と同時に採用する。runtimeの旧SeatRuntime.throughlineChangedとthroughline-signature dispatchを除き、私有DB/WALのmtimeを席機構から読まない。consumer実装・結果検証・token/cursor保存・分割はN102、製品schema/binはThroughlineが所有する。（旧：正式CLI0.16.56への固定。2026-11-14に[Throughlineの保存場所契約](#throughline-storage-through-its-contract-throughline_home-molly-2026-11-14)で最低版>=0.19.0・常に最新へ置換。）公開check/read・hook命令・JSON/schema12契約は不変として継承し、本番の採用記録とは分ける。

CLI登録は既`configureHarnesses → throughline install`を使う。通常のCodex `post-tool-use`失敗では、Throughlineが元例外/stack/event/stage/取得済みsession/transcript参照を私有ログへ先行保存し、既公開runtime-errorsへfingerprint/count/unknown影響を記録してexit1を保持する。診断の保存・収集設定・DBはThroughlineが所有し、BellTeamは私有DBを読まず、実席の収集設定を変更しない。正式供給の隔離CLI確認と、同source image/本番への実反映は別工程。元container例外の原因・利用者影響はunknown、repair_success=falseであり、この版更新を修理成功へ補完しない。

```mermaid
flowchart LR
  Consumer[conversation: pending先行 / bot・token編成 / 同巡除外] -->|JSON文字列 + options.signal| Runner[runtime: createSeatProcessRunner root base]
  Runner -->|席UID1000 / stdin EOF| CLI[Throughline: observer-check --json]
  CLI -->|完全stdout / stderr / exit| Runner
  Runner -->|stdio close後Promise settle| Consumer
  Consumer -->|各project既read + signal| Read[Throughline公開read]
```

consumerは既createSeatProcessRunner(root,{environment:'base'})を直接使う。inputはUTF8 1MiB以内、stdout/stderr合計は既16MiB、input+EOF/close/取消時の子回収は既runnerの契約のまま。非0終了はacceptNonzeroで受け、閉じた符号に分類してthrowする（[observation](../conversation/observation.md#closed-reason-and-target)）。signalをJSONへ入れずoptionsへ渡す。結果schema/両上限での編成・分割/pending/消費cursor/tokenの保存はruntimeへ移さない。ThroughlineのDB/WAL fallbackや新しいruntime業務handler、daemonは加えない。

runtimeの限定確認は旧method非公開と旧dispatch拒否、残存callerの責任確認だけ。conversation-services/self-turnsの旧callerはN102のconsumer差分で外すため、runtime単独では採用しない。既runner人工8case/製品試験/実DB/席/Host/本番は再走しない。

## Throughline storage through its contract: THROUGHLINE_HOME (Molly, 2026-11-14)

Contract: Throughline [ADR 0073](https://github.com/kitepon/Throughline/blob/main/docs/adr/0073-storage-location-and-export-contract.md) (0.19.0). BellTeam chooses placement only with `THROUGHLINE_HOME`, asks `throughline storage locate --json` where the roots are, and backs them up with `throughline storage export --to <empty dir> --json`. It never reads or writes inside Throughline's roots by its own knowledge (product boundary). No version pin: the image installs `throughline@latest`; the runtime package accepts any version >= 0.19.0.

```mermaid
flowchart TD
  Image["Dockerfile ENV THROUGHLINE_HOME=/srv/bellteam/shared/throughline<br/>(host runtime/data/shared/throughline, the existing DB)"] --> Body["body (UID1001): server-start.c keeps image ENV"]
  Body --> RE["runtimeEnvironment (spreads inherited env)"]
  RE --> BodyCalls["body's own throughline calls<br/>(harness install, self-turns, room-context, remote seats)"]
  Body --> SeatExec["seat-exec.c clearenv, then fixed list<br/>incl. THROUGHLINE_HOME (same value)"]
  SeatExec --> SeatCmd["run-seat-command → baseBotEnvironment → runtimeEnvironment"]
  SeatCmd --> Seats["seats: Aiterm-launched CLIs and their Throughline hooks"]
  SeatCmd --> Sched["command schedules, setup.sh, env.sh (configured env)"]
  SeatCmd --> SeatRT["run-seat-runtime short operations<br/>(incl. boot migration below)"]
  Seats --> MCP["Codex/Cursor MCP servers: only names in AITERM_SEAT_ENV_VARS<br/>(THROUGHLINE_HOME listed)"]
  Restore["save-deploy-restore-point → seat-exec → archive-live-volume.py"] --> SeatExec
```

| Item | Contract |
| --- | --- |
| Value | `THROUGHLINE_HOME=/srv/bellteam/shared/throughline` (absolute). Data (`throughline.db`, logs, state, handoff) at the top, `app-state/` (receipts, runtime errors; was `$XDG_STATE_HOME/throughline`), `app-config/` (was `$XDG_CONFIG_HOME/throughline`). Every process that runs Throughline sees the same value; one that does not writes a separate store at the defaults. |
| Carriers | Image `ENV` (body and everything spawned from its env); `seat-exec.c` fixed list (it clears the env, so the value is set there like `BELLTEAM_ROOT`); `runtimeEnvironment` spreads it unchanged; `AITERM_SEAT_ENV_VARS` forwards it to Codex/Cursor MCP servers. |
| Mount | `compose.yaml` and `distribution/internal/compose.overlay.yaml` no longer bind `runtime/data/shared/throughline` onto `/home/bell/.throughline`; the same host dir is already `/srv/bellteam/shared/throughline`. Production: Trony removes that mount entry from the updater `normal.json` at the swap (mount removal is allowed); no new mount. |
| Boot migration | `bootstrap` → `SeatRuntime.migrateThroughlineStorage` → `run-seat-runtime` (seat UID1000, the owner of the files) → `migrateThroughlineStorage` in `runtime-home.mjs`, once per boot before any seat or harness registration runs Throughline. In order, `~/.throughline → $THROUGHLINE_HOME` (installs that never had the bind below; production already has its DB there, so it is kept), `<XDG_STATE_HOME>/throughline → $THROUGHLINE_HOME/app-state` and `<XDG_CONFIG_HOME>/throughline → app-config` (the defaults in the ADR's table): each only when the source has entries and the destination does not exist. Rename on the same filesystem; otherwise copy to a staging sibling, compare every entry's size, rename the staging dir in, then remove the source. Never overwrites a destination. Protection: no data loss. A failure removes only the staging copy, leaves the source, is logged (`THROUGHLINE_STORAGE_MIGRATION`), and boot continues; the next boot retries while the destination is still absent. |
| Backup | `archive-live-volume.py create` asks `storage locate`, skips any Throughline root inside the archived volume, and only then adds a `storage export` of all roots under `throughline/` (manifest `throughline` = export counts). Restore places it beside the restored volume as `<destination>.throughline`, ready to be pointed at or copied into an empty `THROUGHLINE_HOME`. After the migration no root is inside `/home/bell/.local`, so the restore point carries no Throughline data; the DB and app state are under the shared dir that the nightly backup covers (moving to `storage export` is bd18, Trony). No `throughline` command means nothing to exclude. |
| Package probe | `scripts/package-runtime.py` requires >= 0.19.0, runs `observer-check` with `THROUGHLINE_HOME=<probe>/tl`, then checks with `storage locate --json` (source `THROUGHLINE_HOME`) that no reported root exists. |
| Not covered | Hosts outside the container (dev checkouts) keep Throughline's defaults. A Throughline process that already created `app-state` before a failed migration keeps the old files in place; they stay for manual export, never overwritten. |
