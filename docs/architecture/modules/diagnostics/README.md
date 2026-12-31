# 診断module

業務内部の責任者はシグナル。Ownerの専任割当による。BugHub中央登録・既案件裁定はフラジャイル、親の安定facade/組立・全module共通ledgerはモリー、診断固有channel/entry/probeはシグナル、共通交換runner/controllerはエピネル、本番はトロニー。Fragileへの一時実装割当は撤回済みで、当該実装は未着手。

接続の正本は[module.c4](module.c4)、呼出元は[integration](../integration/README.md)、機構は[runtime](../runtime/README.md)。全体図からこの正本へ辿る。

```mermaid
flowchart LR
  Parent[親HTTP/実行/業務moduleの固定report] --> Facade[親の安定diagnostics facade]
  Facade --> Writer[diagnostics: 検証・code/集約・唯一writer]
  Writer --> State[既logs/diagnostics.json / 注記]
  Writer --> Result[保存ACK後row / 既error]
  Result --> Facade
  Facade --> Admin[既管理GET/更新 / await list可能]
  Runner[runtime共通controller / 世代・close-drain] --> Writer
```

| 公開操作 | 入出力 | 状態/失敗と受渡し |
| --- | --- | --- |
| initialize/restore | 既fileと注記→利用準備 | read-only restoreからresumeまで作用0、既count/open/unknownを再生成しない |
| record | 既report→保存ACK後のrow | 固定code/集約と安全field、返却rowのfingerprint/count/timeを親HTTPも使用。同時に届いたrecordは子で件数により断らず、唯一writerの直列保存の順を待つ。同時数は親の共通module-ipcのroot上限64と順番待ち（呼び手の60秒）だけが抑える（2026-11-16 a204: 子の同時8件上限が503集中時の診断を`DIAGNOSTICS_NOT_ACCEPTED`で捨てていた） |
| list | status/limit→閉row DTO | 旧class同期互換、親facadeはasync可。管理GETがawaitして結果を保持。巨大resultはruntimeの閉stream契約で運ぶ |
| setStatus/setNote/updateInvestigation | 既指紋/状態/注記→保存後row | 既正本へ同writerで直列保存、不正400/不存在404の既出力を維持 |
| close/drain | 新入場封鎖→先行要求と実保存終端 | timeout/acceptedを保存完了へ置換しない、親facadeとrunnerの実終端を同世代で結ぶ |

本差分で業務factory/閉dispatcherとread-only restore/close-drainを供給する。通常bootstrapが実createDiagnosticsProcessを注入し、親facade・管理API・共通台帳は同controllerを参照する。ローカルclassは従来の同process利用も保つ。raw rows/investigations・任意path/env・親認証secretは子wireへ公開しない。HTTP要求の安全なroute/code射影は親integrationの`diagnostic-request-context`/`http-errors`が担当し、診断業務が親handlerを編集しない。旧SERVER_HTTP_500/新SERVER_HTTP_503とApple原本を含む既code/重大度/集約/unknownを保持し、新source成功を過去事故の原因/回復へ補完しない。

Signalが内部図・source・直接検証を同差分で供給、Signalが固有channel/entry/probeを接続、Epiが共通runner/世代とstreamを供給、Mollyが安定facade/assemblyと共通ledger/adapter・通常mainへ結ぶ。内部の詳細はこの正本へ追記し、親へ複製しない。

内部factory・閉操作・状態/close-drain/restoreは[単体更新の正本](module-update.md)。

## Execution reports

The `integration` module accepts two fixed `warn` codes: `LATTICE_UNAVAILABLE` (the lattice facade refused a call with 503; `diagnostic_log` = `<cause token> <method>`, one row per token and method a minute; runtime/lattice-child.md, LATTICE_UNAVAILABLE causes) and `REMOTE_SEAT_LISTEN_FAILED` (the body could not bind the remote-seat MCP listener, `diagnostic_log` = the errno; integration/remote-seat-ingress.md RS05). The parent records it without waiting and contains a refused report, so a refusal is never an unhandled rejection.

The `integration` module also accepts two `warn` codes of the OLRW management assembly: `OLRW_MANAGEMENT_UNAVAILABLE` (preparing it at startup failed; no `diagnostic_log`) and `OLRW_MANAGEMENT_EXECUTION_UNCONFIRMED` (completion of the Owner-approved execution is not confirmed; it may or may not have run; nothing is retried). One row per code and module; the latest `diagnostic_log` replaces the previous one.

### OLRW execution report

The caller (`src/olrw-management-caller.mjs`, integration) decides from the receipt `{runId, outcome, reason}` that the usage consumer returns; `consumer.execute` does not throw for a failed run. `diagnostic_log` is `<outcome> <reason>`, two closed tokens, never error text.

| What happened after the matching answer | Report | `diagnostic_log` |
| --- | --- | --- |
| receipt with `outcome` = `confirmed` | none | - |
| receipt with any other `outcome` (`not_issued`, `unknown`) | yes | the receipt's `outcome` and `reason` |
| refused before `execute` (admission, start authorization, stop) | yes | `not_issued refused_before_start` |
| `execute` itself throws | yes | `unknown operation_unconfirmed` |
| closing the native connection fails after a receipt | by the receipt only | the receipt |

A different answer or `other` runs nothing and is not reported. A Body that stops during a run is not covered by this report.

Execution reports pass through the existing parent facade to the diagnostics validator, fixed-code registry and sole writer; persisted rows are restored and returned by the existing list. The `execution` module accepts six fixed `warn` codes: `REMOTE_SEAT_RESUME_REFUSED`, `RUNNING_EXCLUSIONS_UNAVAILABLE`, `RESTART_ACTIVITY_UNAVAILABLE`, `RUNTIME_LAUNCH_RECORD_UNAVAILABLE`, `FORK_LAUNCH_REFUSED` (a fork's `agent_launch` failed without a designed refusal; `diagnostic_log` is space-separated `key=value` closed tokens, never error text, as defined in [Refused fork launch](../execution/fork.md#refused-fork-launch), with `route` = `local` | `remote` | `terminal` and the vendor launcher tokens `launch_stage`, `error_name`, `cause_code`, `probe`, `probe_code`, `leading_code`), and `RESTART_RESUME_FAILED` (a401: a seat active before a body restart could not be resumed and its fresh continuation was not requested; before a401 this filed under `SERVER_TURN_TRACKING_FAILED`/`conversation`, which is BugHub 95f155b7's bucket). An older body that does not know the code refuses the report as `DIAGNOSTIC_INVALID`; the dispatcher already drops a refused report, so only that one diagnostic is lost until the body carries the code. Reports use the existing optional `diagnostic_log` string and existing aggregation and storage contract; they add no fields. `RESTART_ACTIVITY_UNAVAILABLE` covers both reading and writing the activity record used to resume after a body restart.

### Report intake diagrams

#### Function

```mermaid
flowchart LR
  EX["execution reportError {code, module: execution, diagnostic_log}"] --> FA["parent diagnostics facade"]
  FA --> VA{"validateDiagnosticReport: code and module in the closed registry, diagnostic_log bounded"}
  VA -->|yes| WR["sole writer: aggregate per code:module, save"]
  VA -->|no| RF["refuse DIAGNOSTIC_INVALID; the sender drops that row"]
  WR --> LS["list / admin GET"]
```

#### Data flow

```mermaid
sequenceDiagram
  participant E as execution
  participant F as parent facade
  participant D as diagnostics
  participant S as logs/diagnostics.json
  E->>F: report (not awaited by the caller's answer)
  F->>D: record({report})
  D->>D: validate, fingerprint code:module
  D->>S: atomic write
  D-->>F: saved row, or error
```

#### State

```mermaid
stateDiagram-v2
  [*] --> absent
  absent --> open: accepted report
  open --> open: same code and module
  open --> resolved: resolve
  resolved --> open: same code and module
  absent --> absent: refused or save failed
```

| Row state | Event | Next state |
| --- | --- | --- |
| absent | accepted report | open, count 1 |
| open | same code:module | open, count + 1, diagnostic_log replaced by the existing aggregation |
| open | resolve | resolved |
| resolved | same code:module | open (recurrence) |
| any | unknown code, or an older Body | unchanged; report refused |
| any | save fails | previous file; no success, no recursive report |
| any | Body restart | restored read-only from the same file |

## Restart-limit problems

The additive `recordModuleRestartLimit(problem)` intake stores and serves the runtime's `module_restart_limit` observation and explicit recovery using the existing diagnostics writer and GET. Exact DTO, per-module aggregation, state transitions and ownership are canonical in [restart-limit problems](module-restart-limit.md). Restart counting and healthy-window timing remain runtime-owned; restarts continue.

## 子終了の有限診断

runtimeの[子終了観測](../runtime/module-process.md)は既exit/signalと固定codeのconsole出力を持つ。診断へは `onModuleChildExit(dto)` を親が登録し、`moduleChildExitReport(dto)` の閉検証から既record/唯一writer/管理GETへ接続する。観測と6常駐子のcallback転送はEpi、親登録はMollyで、診断だけの差分を接続完了とはしない。

```mermaid
flowchart LR
  Observe[runtime: OS/IPC/pipe終端と有限stderr観測] --> Callback[onModuleChildExit: 閉DTO]
  Callback --> Parent[integration: 最大6componentの最新値]
  Parent --> Validate[diagnostics: moduleChildExitReport / 閉検証]
  Validate --> Record[既record: component別の6指紋 / countと最新値]
  Record --> Writer[既唯一writer / 保存ACK]
  Writer --> Get[既認証付き管理GET / restore]
  Ready[既diagnostics onState available] --> Parent
```

`bellteam.module-child-exit.v1` はcomponent固定6種、signed32bit exitCode又はnull、既11signal又はnull、重複の無い既4stderrCodes、reason（heap_out_of_memory/worker_out_of_memory/unknown）、stderrBytes（非負safe整数）、stderrTruncated（boolean）、stderrTail（最大8件）だけ。末尾要素は `{kind:'heap_oom'}` 又は `{kind:'gc',beforeMiB,afterMiB,capacityMiB,pauseMs}`、数値は有限・非負・1e9以下、DTOは4096 UTF8 bytes以内。不明key/文字列/過大値は受付前に拒否する。観測時のraw末尾はruntimeの8KiB以内に留め、保存/公開へ渡さない。任意stderr本文の末尾保存全般は対象外のまま明示し、Nodeの認識可能な末尾証拠だけを保持する。SIGKILLからOS OOMを断定しない。

2026-11-08（I-5, Trony）: component=`conversation`のときだけ、任意key `childExitOrigin: {origin, failureCode}` を加えられる。originは閉4種（peer_failure/parent_disconnect/exit_control/exit_writer_control）、failureCodeはnull又は閉9種の`CONVERSATION_*`。子が自分で書いた閉形式の終了理由行だけから作り、自由stderr文は渡さない。他componentや閉集合外は拒否する。旧diagnostics子のvalidatorはこのkeyを`DIAGNOSTIC_INVALID`で拒否する。親reporter（integration）はその時だけ同じ終了をkey無しのv1形で一回だけ出し直すので、記録は失われず、理由は親consoleにだけ残る。

新固定category `SERVER_MODULE_CHILD_EXITED` / module `server` / high を既recordで保存する。集約はcomponent別の最大6指紋だけを加え、既codeと指紋・状態形式を変えない。同componentはcountと最新DTOを更新し、古いstderr履歴を蓄積しない。ログなし/不正JSONや余分fieldを含む新categoryは拒否する。親はdiagnostics停止中の最大6最新値を保持し、復帰ready後に一回flushする。保存ACK済みの同一値だけを削除し、保存結果unknownを再recordしない。タイマー/別writer/永続queue/本文再送を加えず、親消失時の未保存は欠測を維持する。旧事故の終了原因は新観測から補完しない。
