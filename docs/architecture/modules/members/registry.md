# メンバー・予定・指示の所有データと処理

[担当の正本](README.md)。削除の受付・完了と同期失敗は[削除契約](deletion.md)を参照。

## メンバーのデータは三つに分かれる

```mermaid
flowchart TB
  Owner["Owner HTTP PATCH<br/>configurationLocked"] --> Admin
  Edit["プロフィール・実行設定の変更"] --> Admin["稼働変更の判断<br/>BotAdministration"]
  Edit -->|"MCPのプロフィールだけ"| Registry["台帳の検証・保存<br/>BotRegistry"]
  Create["HTTP POST / MCP create_bot"] -->|"harness: antigravity is a member value"| Registry
  Admin --> Registry
  Seed["config/bots.json"] --> Loader["Members loadBots: validate saved member IDs and harness values"]
  Loader -->|"original profile, session and project"| Registry
  Registry --> State["state/bots/id<br/>bot.json・schedule.json"]
  Registry -->|"models.read {harness}: effort / fast validation"| Catalog["Parent LiveModelCatalog"]
  Picker["GET /api/models: member picker"] --> Catalog
  Registry --> Files["ProjectFiles / 席proxy<br/>AGENTS・短期記憶"]
  Files --> Project["bots/id<br/>Bot自身のproject"]
  Admin --> Apply["execution.configuration<br/>稼働反映の公開窓口"]
  Apply --> View["一覧・設定画面・get_self"]
  State --> View
  Native["transportのsession更新通知"] --> Session["updateSession<br/>session対応を保存"]
  Session --> State
```

通常構成の`state/bots`は本体の状態、`bots`は席のprojectである。席分離なし構成では同一rootを使う互換経路がある。`config/bots.json`は未初期化時のseedであり、毎回のrefreshで現在のプロフィールを上書きする物ではない。

Members owns `src/bots.mjs` (`loadBots`) and its validation of the saved member harness. The member value `antigravity` is valid for seed and profile reads. The seed loader carries the original session and project fields into registry initialization. Historical provider IDs such as `antigravity-cli` are governed by [Execution](../execution/README.md).

| 責務 | caller → 実関数 | 保存/失敗/副作用 |
| --- | --- | --- |
| 起動読込 | `bootstrap` → `BotRegistry.initialize` | 分離状態の移行不足を拒否。seed、`.initialized`、未完削除再開、旧profile移行、指示生成、refreshの順。起動時の指示生成はBotごとに独立し、projectフォルダが無い（削除された）Botは`ProjectFiles.initialize`で作り直して1回だけ書き直す。それでも書けないBotは理由を1行stderrへ出して飛ばし、本体の起動を止めない（registry-missing-project-crash-2、2026-11-24）。実行中のcreate/update/prepareStartupContextの失敗は従来どおり呼出元へ返す |
| 台帳読取 | HTTP/MCP/実行前 → `refresh/#readProfiles/readProfile` | stateRootのmetadataでcacheを検証。Mapは投影、削除予定は実行用Mapへ戻さない |
| 作成 | HTTP POST / MCP create_bot → `create` → memory.ensureScope | 入力/effort/fast検証→project新規取得→profile/空予定/指示生成→refresh→onChange。後段失敗でも前段保存は存在し得る |
| プロフィール更新 | `update/previewUpdate/#mutateProfile` | Bot別に直列化。許可field、画像とcrop、model/effort/fastの契約を確認→profile保存→指示生成→通知 |
| Antigravity member | Owner HTTP POST/PATCH and MCP create/update → existing `profile.create/preview/update` → registry and projection | The saved harness remains `antigravity`. Existing records, sessions and projects are read in their current format. Create saves the member without launching it. A switch on a running member can request the existing execution reconfiguration. Execution owns `antigravity-machine` selection, its runtime requirements and the absence of an Antigravity TUI fallback. Adopt the execution support before exposing these writes in production. |
| 実行設定 | HTTP PATCH / MCP configure → `BotAdministration.update/apply` | preview、変更/再適用要否、wasRunningを確認して保存。稼働中は背景reconfigure、返却はpendingになり得る |
| session対応 | transport callback → `updateSession` | profileのsessionだけ更新。通常編集fieldとして外部から受けない |
| 起動指示 | `prepareStartupContext` → `ProjectFiles.prepareStartupContext/writeInstructions` | 引継ぎ文をprevious-sessionへ保存し、本人編集のAGENTS.local.mdを席writerで合成して指示を再生成。個別正本は上書きしない。[個別指示の契約](instructions.md#本人編集の個別指示と生成agents)を参照 |
| AI設定の固定印 | Owner HTTP PATCH/GET → `previewUpdate/update`、`normalizeProfile`、`writeProfile` | Botごとの`configurationLocked`（boolean、既定false、bot.json v8のadditive field）。保存と返却だけを持ち、固定中の断りは[execution](../execution/README.md)（a312）。MCPのupdate_self/update_botは入力schemaにこのfieldが無く`TOOL_ARGUMENT_INVALID`で断る。get_self/get_botの返す台帳にはそのまま含まれるが、表示の契約は持たない。fast modeは対象外 |
| ピン留め（a480） | HTTP PATCH `pinned` → `Administration.update` → `previewUpdate` → `writeProfile` | Botごとの`pinnedAt`（ISO文字列またはnull、既定null、bot.json v8のadditive field）。`pinned:true`は未ピンなら`now()`、既ピンなら据え置き、`false`はnull。`pinnedAt`自体は外から受けない（`BOT_UPDATE_FIELD_INVALID`）。指示生成・実行設定・onChangeへは届かない。並べ替えは一覧handler（[profiles](profiles.md)）が持つ。保存は他のBot別fieldと同じ直列化・原子書込み |
| 役職・担当（bot.v9） | 移行/承認/直編集 → `normalizeProfile` / `writeProfile` | `position`→`assignment`、`jobTitleId`（''=なし）を追加。v8読込は`position`を`assignment`として読む。v8 readerはv9を拒否するため初回書込前に`bot.json.v8`を1回退避。[job-titles.md](job-titles.md) |
| Remote binding | HTTP/MCP create/update → `create/update` | `terminalId`/`projectRoot` saved in bot.json v8 as additive fields; pair rule and path validation. See [remote-seat.md](remote-seat.md) |
| Model catalog | Member create/edit → `models.read {harness}` → parent `LiveModelCatalog.forHarness`. The picker uses `GET /api/models` → `LiveModelCatalog.list` on the same parent catalog | The Members effect keeps the existing request and result shape for older receivers. For Antigravity it sends the member value `antigravity`; Execution resolves the provider and target. Ordinary effort and fast-mode validation use the catalog result. Saved configuration alone does not prove native application. Claude catalog reads use `claudeLogin: '1st'` ([boundary-details](../../boundary-details.md)). |

稼働反映の内部状態と実行結果の正本は[execution](../execution/README.md)。保存値と反映観測を同じ正本へまとめない。[bot-registry.mjs](../../../../src/bot-registry.mjs)、[project-files.mjs](../../../../src/project-files.mjs)を参照。members所有の補助: [avatar-value.mjs](../../../../src/avatar-value.mjs)（avatar値の形式検証と版hash。仕様は[profiles.md](profiles.md)、Bot/roomが使う）、[members/project-port.mjs](../../../../src/members/project-port.mjs)（runtimeのproject-files窓口へ本文とフォルダ操作だけを渡す唯一の経路。[job-titles.md](job-titles.md)）、[identity.mjs](../../../../src/identity.mjs)（`resolveBotId`: 台帳のproject==cwdで引く旧照合。`bots.loadBots`の兄弟で通常の席HTTP名札判定とは別。[boundary-details.md](../../boundary-details.md)、試験は`test/identity.test.mjs`）、[run-command.mjs](../../../../src/run-command.mjs)（予定のcommandを実行する`scheduler.mjs`専用の短命な子process。importerは`scheduler.mjs`だけ。[schedules.md](schedules.md)）、[mcp-owner-server.mjs](../../../../src/mcp-owner-server.mjs)（専用権限のOwner MCP入口。親へproxyする。[instructions.md](instructions.md)、[module-update.md](module-update.md)）。

## 予定：定義、発行、実行結果は別

[予定の公開受付・定義・発行](schedules.md)が正本。

## Ownerプロフィールと規範

[Owner規範・起動指示の正本](instructions.md)へ移管した。

## Profile modes in the protocol

`interactionMode` (`default|plan`) and `runtimeMode` (`turbo|supervised`) are profile fields in `src/members/protocol.mjs` `profileFields`, shared by the `profile.create/update/preview` request schema and the strict `bot()` result schema, matching `BotRegistry` PROFILE_FIELDS. Every registry bot therefore passes `validateMembersResult`; no new operation or authority.
