# executionの固定host factory読込

Generation recovery follows the [single module lifecycle contract](module-process.md#shared-automatic-lifecycle-recovery-owner-2026-11-07). The runtime controller retains engine/handoff ownership and retries lifecycle work; Kiro owns native jobs and identity protections. Unavailable is a retrying state, not a terminal cleanup-ACK fence.

共通loader/installed readerはruntimeエピネル、generation controllerはruntime、実engine/native internalsはKiro、親ports/採用保存ACK/通常mainはMolly、bundle/署名/配置はCenti。業務transactionを共通child controllerへ移植しない。[業務host factory](../execution/host-factory.md)のexportと同じ実互換値を参照する。

```mermaid
flowchart LR
  Update[固定builtin又はarchiveSHA / expected catalog] --> Loader[loadExecutionFactory]
  Loader --> Builtin[固定/app/src/execution-dispatcher / 実互換export]
  Loader --> Reader[同root receipt・manifest・完全inventory / reminder asset必須]
  Reader --> Catalog[実source/platform/archive/P1/Node26/同互換]
  Catalog --> Import[固定release内execution-dispatcher import]
  Builtin --> Factory[凍結版descriptor＋createExecutionDispatcher]
  Import --> Factory
  Factory --> Generation[Kiro execution-generation / 旧actual0・export/retire・復元]
  Factory --> BoundSend[Selected namespace fenced-send capability]
  Factory --> HistoryIdentity[Selected namespace history-identity capability]
  Ports[同親live SDK / 同opaque gate / 保存ACK] --> Generation
```

`loadExecutionFactory(versionId=null,{expectedRelease}={})`は`Object.freeze({versionId,sourceCommit,createExecutionDispatcher,supportsModelHandoff,supportsUpdateHold,supportsRemoteSeats})`を返す。3つの真偽値は、engineが公開するexport（`EXECUTION_METHODS.dispatch`の`administration.configureFromMcp`、`EXECUTION_UPDATE_HOLD_GATE === true`、`EXECUTION_REMOTE_SEATS === true`）だけから決める。親はこれが真の時だけ、対応する口を渡す（古いengineは知らない口のキーを拒むため）。`supportsRemoteSeats`は[遠隔席の入口](../integration/remote-seat-ingress.md)の`ports.terminals`/`ports.ingress`に当たる。nullは/appの固定builtin、他は64桁SHAだけ。任意URL/path/entryは受けない。builtin sourceCommitは/app/distribution.jsonのroot0/no-follow/regular/nlink1/no-group-other-write/4KiB/schema/sourceCommit検査で取得し、未供給を推測しない。ロードはfactory関数の取得までで、engineを生成せず親portも渡さない。

signed版は既root installer receipt/manifest SHA/完全inventory/0555・0444を確認し、固定`/run/bellteam-maintenance/execution/releases/SHA/payload/src/execution-dispatcher.mjs`だけをimportする。Node26/P1とruntime.stateCompatibilityはbuiltinの`EXECUTION_STATE_COMPATIBILITY`実export文字列へ完全一致。新しいbusiness保存schemaは足さない。catalogは同source/platform/archiveと5key compatibility（stateSchema/containerUpdateはnull）を照合し、選択bundle自身のexportも照合する。importしたfactory関数をKiroへ返し、任意namespaceやSDK instanceをwireへ出さない。

The immutable factory descriptor includes `supportsSeatStreamFencedSend`. It is true only when the selected namespace exports `EXECUTION_SEAT_STREAM_FENCED_SEND === true`. The parent uses its active execution version and readiness to interpret the descriptor during exchange and rollback. See [the parent answer port](../integration/README.md#launch-bound-machine-answers).

The independent `supportsSeatStreamHarnessIdentity` descriptor field is true only for a selected namespace exporting `EXECUTION_SEAT_STREAM_HARNESS_IDENTITY === true`. The parent reads that field and the receiver capability when composing the [history relay port](../integration/README.md#machine-stream-history-identity).

The descriptor's `supportsGeminiWebImageTray` is true only when the namespace exports `EXECUTION_GEMINI_WEB_IMAGE_TRAY === true`; the parent then adds the exact port `geminiWebImageTray = {beginTurn(botId) -> token, flushTurn(botId, token), discardTurn(botId, token), forget(botId)}` (`geminiWebImageTrayPort`, same `MEMBER_HARNESSES` gate as the seat port; absent otherwise so an older engine never sees an unknown key, IT-04). The tray itself is integration's (README "Seat image tray"). The descriptor's `supportsGeminiWebSeat` is true only when the selected namespace exports `EXECUTION_GEMINI_WEB_SEAT === true`. The parent (`application-services`, `src/gemini-web-mount.mjs`) puts the `geminiWebSeat` port (`ready/watch/run/stop`, plus `steer` under the flag below, built once by `createGeminiWebSeat` from the browser Gemini tab, the members launch context and the internal MCP port) into the dispatcher input only when that field is true AND `MEMBER_HARNESSES` (the one developer-only gate, `src/members/harnesses.mjs`) lists `gemini-web`; otherwise the key is absent, so older engines and commercial builds never see it. The descriptor's `supportsGeminiWebSteer` is true only when the namespace exports `EXECUTION_GEMINI_WEB_STEER === true`; only then does the seat port also carry `steer(input)` (mid-turn input, [gemini-web README](../gemini-web/README.md)), so an older engine never sees the unknown key. Two more parent-only wires sit in the same files and add no key to the port: (1) `summary(botId)`, passed to `createGeminiWebSeat({ summary })`, is `geminiSummary` in `src/gemini-web-mount.mjs`: the newest messages of that Bot's own BellTeam conversation read from `conversation.store.timelineView(botId)` (the store's `timeline(botId)` when a store has no view; read inside `conversationAssembly.run({ kind: 'observer' })`), at most 12 rows, 300 characters a row and 2,500 characters in all, oldest dropped first, rows whose peer is `scheduler` skipped (stored nudges carry CLI commands, 2026-12-17), so the first prompt stays far below `MAX_PASTE_CHARS`; members still passes `shortTermMemory: ''` so nothing is injected twice; no Throughline or conversation change. (2) `application-services` hands the HTTP restart route (`beforeRestart` through `application-runtime` and `createBellTeamServer` to `createBotApi`) the hook `geminiResetBeforeRestart` (`src/gemini-web-mount.mjs`); `administration` stays the execution engine's own object, unwrapped: only a restart of a `gemini-web` Bot at `POST /api/bots/:id/restart` (also behind `restart_session`) first runs `seat().reset(bot.id)` (the seat port's parent-only entry, stops a running turn and forgets the chat) when the port is mounted; a model change, a configuration update and the resume after a Body restart never call `restart` through it, so they keep the saved chat. The parent answers usage's private effect `auth.geminiWebReady` through `services.geminiWebReady` (`geminiWebReady` in the same file): `{listed, login}`: `listed` is true when `MEMBER_HARNESSES` lists `gemini-web` and the port is mounted, `login` is `ready(botId)` over the gemini-web members (any `login_required` wins, none gives `ready`); not listed gives `{listed:false, login:null}` (gw06f).

The descriptor's `supportsRateLimitFallback` is true only when the selected namespace exports `EXECUTION_RATE_LIMIT_FALLBACK === true`. Builtin and installed factories advertise independently. Integration uses the field when binding the [optional Usage read](../integration/model-handoff.md#shared-rate-limit-fallback-read).

Kiroの`createExecutionGeneration({ports,loadFactory,onAdopt,currentVersionId,previousVersionId,exchangeMutex,onState})`へこの関数を注入する。同bundleの相対engine closureを使い、旧actual0→export→retire→new initialize→親onAdopt実ACK後にだけ新rootを公開する。Failed candidate cleanup or adoption persistence enters shared lifecycle backoff with the retained handle/handoff; no shared SDK/PTY is closed. 具体transactionと同期project fenceはKiro正本へ接続し、共通loaderで二重実装しない。

`createExecutionFactoryLoader`は同じ固定path選択のままI/Oだけを試験DIできる。限定7境界はbuiltin identity、署名済み配置を仮定したdescriptorと固定URL選択、catalog/platform/state不一致、任意path/不正namespace/取消拒否、実互換を使うmanifestを確認する。namespace/receiptは人工で、実root・別bundle・engine/native・署名受入へ補完しない。既usage/diagnostics/memoryの変更manifest接点3だけを追加確認し、作者のengine成功群は再走しない。

`payload/config/common-agents.md`はexecutionだけの必須inventoryへ含める。既知asset欠測はimport/旧engine退役より前のmanifest検査で拒否し、親/appの別版assetで補完しない。内容の認証は既署名・source・SHA-size/完全inventoryのままで、互換値/root条件を緩めない。変更したmanifest境界1件で同asset入り正例と欠測拒否を確認し、Kiroの実dispatch→人工pty_send結果やCentiのliteral closure検査は本人原本を継承する。

## The old module cannot veto its replacement (Owner 2026-11-08)

Owner: "大きな箱側が、部品をダウンロードして置き換えるのではないのか。" Job 611ef3ae failed because the installed execution module answered the handover quiesce/export with EXECUTION_BUSY, and `replace()` resumed the old engine and failed the job. Kiro's #543 removed the refusal from new module code, but the module being replaced is always the old code, so the box must not depend on it.

| Step in `execution-generation.replace` | Before | Now |
| --- | --- | --- |
| Handover `quiesce(old,{handover})` + `exportState({handover})` | throw -> resume old, job failed | bounded 70 s; any refusal, error or timeout -> forced replacement |
| Forced replacement | n/a | old marked retiring and never resumed; no handoff; background `retireUnreleased`: the old engine drains only its own accepted work (`control('quiesce')`, 60 s each try, 1 s apart) then `disconnect()`; the loop ends when that succeeds or the generation closes. New engine created with `handoff: null` = the existing cold-start contract (recover from durable state and Aiterm; running CLI turns keep running in their terminals) |
| New engine init / adopt failure | rollback to old with handoff | unchanged; with no handoff the rollback cold-starts the old factory |

Guard review (guards): no new refusal. The 70 s bound exists only so a hung old module cannot block the swap; its exit is the forced path. Protection kept: the exchange mutex, the update hold and the adopt ACK. Recovery contract owned by Kiro: a cold-started engine must not resend turns that are in flight and must tolerate the unreleased predecessor in the same process finishing its accepted turns. This file is body code (`src/execution-generation.mjs`, not in the execution payload), so it reaches production with the next approved body swap. Until then, a module update succeeds only when the installed module accepts the handover. #543 code always accepts, so once #543 is installed the old-code veto does not return.

```mermaid
flowchart LR
  Replace[replace new version] --> Handover[old quiesce+export handover, bounded 70 s]
  Handover -->|ok| WithHandoff[new engine with live handoff]
  Handover -->|refused / error / timeout| Forced[old retiring, never resumed; retires itself after its own work]
  Forced --> Cold[new engine, handoff null: durable state + Aiterm recovery]
  WithHandoff --> Init[initialize + adopt ACK]
  Cold --> Init
  Init -->|ok| Running[new version serving]
  Init -->|fail| Rollback[old factory restarted with same handoff or cold]
```

Sweep (2026-11-08): `replace`/`reserve` also accept a stopped or never-ready engine (a missing old is skipped; an old that never became ready is only disconnected), and `exclusive` queues behind recovery instead of answering UPDATE_IN_PROGRESS. See [update-jobs.md sweep](../integration/update-jobs.md#update-path-guard-sweep-owner-2026-11-08-ハッシュで確認してるんだから止める必要ない).
