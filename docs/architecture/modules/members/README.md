# メンバー・予定

責任者：ベロータ。

作成・プロフィール・削除完了、規範/起動指示、Bot/部屋の予定定義と発行。部屋台帳本体はN102。

接続の正本は[module.c4](module.c4)。全体の[機能図](../diagrams/README.md)と[担当・変更手順](../../module-ownership.md)から、呼出元と依存先を辿る。

[独立更新の契約入力](module-update.md)は固定9e83に対する図と公開操作案。実装・単独交換の完了とは区別する。

## 所有データと公開契約

- [メンバー・予定・指示](registry.md)：Botのprofile/schedule、専用project構造・個別指示・画像、Owner profile/rulesと指示生成。全製品共通テンプレート`config/common-agents.md`はmembersが持つ。
- [削除](deletion.md)：通常DELETE/MCPの受付、activeからの退役、既pendingの再開、専用データ削除、CLI同期との独立した成否。
- [予定](schedules.md)：Bot/部屋予定のMCP説明/schema/handler、HTTP受付、共通定義と発行。部屋の公開資格helperを使用する。
- Read-only audit readers: [peer work/](work-reader.md) (also owns the shared secret rule), [shared tools](shared-tools-reader.md), [docs/evidence](evidence-reader.md).
- [Read-to-arm](#read-to-arm-get_bot--list_bots): a role read arms the caller's owner-check gates.
- [Process waits](process-waits.md)：lease付きの背景command待ち。専用store、状態遷移、Lattice接続3結果、persisted `pgid`/`told`、4 MCP道具。`bellteam.schedule.v1`とは別。
- [プロフィール・画像](profiles.md)：9つのMCP説明/schema/handlerと一覧/profile/画像のHTTP受付。実行設定はexecutionへ委譲する。
- [Owner個別規範・起動指示](instructions.md)：読取/更新の専用窓口、保存後の生成、共通テンプレートとの境界。
- [Job titles (役職) and the 4-layer instructions](job-titles.md)：役職マスター、依頼→人間承認、bot.v9（`position`→`assignment`）、4層の静的指示順、Antigravity project分割、一回限りの移行、他担当との接続行。
- [Remote seat C1/C6](remote-seat.md): member terminalId/projectRoot, launch-time instruction text for execution, member-scoped docs/AGENTS.local MCP interface.

| 公開窓口 | 入出力と所有者間の境界 |
| --- | --- |
| registry | BotRegistryのprofile/create/update/hasPendingRemoval/remove/listForClient。`gemini-web`席は`runtimeMode: 'turbo'`のみ（承認待ちがsemaphore=2を占めて他席を止めるため）：create/updateの明示`supervised`は`BOT_RUNTIME_MODE_INVALID`(400)で拒否し、他CLIからの切替で`runtimeMode`未指定なら`turbo`へ直す（保存済みの読込は拒否しない）。`opencode`席はgemini-webと同じ開発者ゲート（`members/harnesses.mjs`）で受け付け、Turbo・Supervised・Planを選べる（契約：`docs/architecture/opencode-seat.md`）。profiles-mcp/profiles-httpとdeletionのschema/handlerをmembersが所有。実行対象はactive Map、HTTP一覧はpending receiptを含む。一覧の`?profile=omit`は長いプロフィール4項目を省き、詳細は単体GETで読む（[profiles.md](profiles.md)） |
| schedules | `members/schedules-mcp.mjs`のBot/部屋6道具と`members/schedules-http.mjs`の公開handler。Bot/RoomRegistryのlist/set/remove/mark、共通schedule-definition/schedule-mutations、scheduler発行は維持。部屋正本・targets/資格helper・command拒否はconversation |
| process-waits | `start/list/extend/cancel_process_wait`（`botId`引数なし、ownerId=from）と親effect（pause中断・boot整合・Bot削除・`schedules.read`用の読取）。詳細は[process-waits.md](process-waits.md) |
| docs | members/profiles-mcp `list_member_docs`/`read_member_doc`/`write_member_doc` on the caller's own BellTeam project (read-only `botId` on list/read for a peer's docs; write is own-only) via runtime `project.docs.*` ([remote-seat.md](remote-seat.md)) |
| instructions | owner-httpと既専用mcp-owner-tools、profiles-mcpのOwner読取。ProjectFiles個別指示/startup context、OwnerProfile/UserRules保存。保存成功と生成失敗を区別。共通テンプレートは統合担当。remote seatの起動文はfacade `bots.launchContext` → `profile.launchContext`（[remote-seat.md](remote-seat.md)） |
| assembly | 起動時にintegrationが組み立てる時だけ使う `members/errors.mjs`（エラーの正規化） |
| child | members子プロセスのdispatcher・IPC protocol・保存互換。runtimeが読み込み、integrationが組立て・検査に使う |

各窓口に属するファイルの正本は[module.c4](module.c4)の`entry`。

使用する公開窓口はexecution.stop/configuration/observation、runtime.project-files/cli-registration、conversation.membership-cleanup/messages/room-access/history、memory.memory。共有CLI JSON、RoomRegistryの部屋正本、native停止の内部へ直接書き込まない。

## Read-to-arm (`get_bot` / `list_bots`)

Reading a Bot's role is the owner check those gates ask for, so the read arms the pair. Members only reports which Bots were read; it imports neither gate.

```mermaid
flowchart LR
  Tool["profiles-mcp get_bot / list_bots"] -->|"onRolesRead(from, botIds), after a successful result"| C["composition: src/mcp-tools.mjs (integration)"]
  C -->|"armRead(from, botIds)"| S["conversation send-gate"]
  C -->|"armRead(from, botIds)"| A["lattice add-gate (plan lane pairs)"]
```

- Members port: `callMemberTool({..., onRolesRead})`, optional `(from: string, botIds: string[]) => void`. `get_bot` passes that id; `list_bots` passes exactly the returned ids (after `query`). Not called on a refused or failed read, nor by `get_self`.
- Composition: passes the hook only for a Bot caller that is not a fork (a fork's read must not arm its parent's pairs); the Owner seat arms nothing.
- Gate ports (conversation and lattice own them): `armRead(from, botIds): void`, synchronous, never throws; open gates take a no-op. A read-armed key expires 30 minutes after the latest read (a re-read renews it); a refusal-armed key keeps today's no-expiry rule and a read never shortens it. Consumption is unchanged: deleted on the accepted send or write. Lattice side: [lattice README](../lattice/README.md) "Read-to-Arm".
- Unread targets keep the first-call refusal. A `list_bots` without `query` returns every role and therefore arms every pair.
- State: not armed --read--> read-armed (30 min) --accepted send/write or expiry--> not armed; body restart -> not armed.

## source分離の成立範囲

削除はmembersのmodule内で内部修理と公開handler/schema・関連試験を変更でき、BotAdministration/HTTP/MCPの共有入口は委譲・登録だけを持つ。初回入口差分は統合担当が取り込む。

予定のMCP説明/schema/handlerとHTTP受付もmembersへ分離した。RoomRegistry予定APIは維持し、部屋の資格にはconversationの`room-access.mjs`公開helperを使う。

プロフィール/画像/Owner個別規範の公開受付もmembersへ分離した。mcp-tools/http-bot-api/http-application-apiはmembersの登録/呼出を行い、残る実行/記憶/会話の業務は各担当へ委譲する。画像返却などの共通整形、認証・共通エラー・service組立てはintegrationが持つ。

members内部/schema/説明/HTTPの次の変更は、他機能の内部や保存データを編集せず行える。公開契約を変える時は相手と合わせる。初回共有入口の統合、main採用、本番反映と実対象の処理完了は別に確認し、このsource差分は本番反映を含まない。

## gemini-web natural-language branch (Owner 2026-12-17 14:20 JST)

A `harness === 'gemini-web'` seat receives only natural language: no CLI command, no `[BellTeam ...]` tag, no raw shell string, no exit-code syntax. The branch is decided by the recipient Bot's `harness`; every other seat keeps today's text.

```mermaid
flowchart LR
  Launch["profile.launchContext {botId}"] --> H{"profile.harness"}
  H -- gemini-web --> GW["config/common-agents-gemini-web.md (Behemoth); absent -> built-in clean fallback, never the CLI file"]
  H -- other --> CLI["config/common-agents.md"]
  GW --> Static["globalBody + job-title + bot layers (same 4-layer order)"]
  CLI --> Static
  Sched["scheduler.dispatchBotSchedule / performCommandSchedule / settleConnection / releaseConnection (notifyLane)"] --> R{"recipient.harness"}
  PW["process-waits.notifyDecision / finalNotice"] --> R
  R -- gemini-web --> Plain["plain sentence: no tag, no command string, no exit code or reason code"]
  R -- other --> Tag["[BellTeam schedule id] / [BellTeam process wait id] text, unchanged"]
```

| Surface | Owner | gemini-web text |
| --- | --- | --- |
| Common template | dispatcher `globalBody(harness)` (`launchContext`, `rulesRevision`) | `config/common-agents-gemini-web.md`; `writeGlobal` (terminal/CLI global file) stays on `common-agents.md` |
| Prompt schedule | scheduler `dispatchBotSchedule` | the prompt alone, no tag |
| Command schedule result/failure/expiry | scheduler `performCommandSchedule` | "予定「name」が正常に終わった / 失敗した", name only (an unnamed one reads 名前のない予定, never the command) |
| Connected schedule problem / release | scheduler `settleConnection`, `releaseConnection` via `notifyLane` | decided by the lane Bot that receives it (`notifyLane` takes `natural => text`) |
| Process wait | process-waits `notifyDecision`, `finalNotice` | same facts (elapsed, extensions, tail), no tag, no exit code, no tool names |
