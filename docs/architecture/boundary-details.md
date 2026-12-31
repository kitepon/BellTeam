# 外部窓口と共通処理の依存

対象sourceと確認範囲は[全体図](modules/diagrams/README.md)に従う。機能の内部と、その機能が使う汎用処理を分ける。別製品の内部を本体へ取り込む案ではない。

## モデル一覧は保存台帳ではなく、その時の実行環境への問い合わせ

`HTTP / MCP → LiveModelCatalog.list → forHarness → AitermClient.call(agent_models)`。`list`はCLIごとにallSettledし、一つのCLIの失敗を他の候補へ広げない。`forHarness`は短命clientを作り、読み取りごとにBodyのstdoutへ1行（harness・start・end・ms・outcome、失敗時はcodeとmessage、子の終了があればexit_code/signal）を出し（2026-12-19: GET /api/modelsが125秒かかり、どのCLIか特定できなかった。次の遅い読み取りがCLIと段階を名指しする。期限は証明前なので入れない。子のstderrはBodyのstderrへ継承済み）、schema/harness/efforts/models/fast_unavailableを確認してfinallyでcloseする。close自体の失敗も上位へ返り得る。

Claudeの一覧は、席と同じログインで取る（Trony a04、2026-11-12）。Aitermの既定ログイン（`~/.claude/.credentials.json`）は席の枠ログイン（1st/2nd の`CLAUDE_CODE_OAUTH_TOKEN`）と別アカウントで、一覧が食い違った（既定：`claude-fable-5-1[1m]`、枠：`fable`＝Fable 5.2、`claude-fable-5-1`）。`agent_configure`は席の`/model`画面で選ぶので、一覧に出ても適用できなかった。

- members（Belorta）：`LiveModelCatalog.forHarness('claude')`は有効なClaude枠（新しい席が起きる枠）を`claudeLogin`として渡す。
- execution（Kiro）：`AitermClient.call('agent_models', args, {claudeLogin})`は、1st/2ndの時だけ引数`claude_login`を足す。tokenは渡さない。
- Aiterm（Elegg）：`agent_models`の`claude_login`で、その枠の`oauth-token`（`AITERM_CLAUDE_CONFIG_ROOTS`）を使って一覧を取る。`agent_configure`の照合用一覧も、席の起動ログインで取る。`claude_login`が無い時は従来どおり。
- 順序は問わない：AitermClientは`agent_models`の入力に`claude_login`があるかを`tools/list`で確かめ、無いAitermには付けない（従来の既定ログインの一覧）。（SDKの`Client.listTools()`は使わない。出力の検証が共有のClientに入り、Aitermの型付きの断りが例外になって失われる。配送の正本 delivery-details.md 2026-11-13）
- ログインの無い枠（新規導入・未ログイン）：枠のtokenを見られるのは席ユーザーで動くAitermだけなので、確かめはAitermに任せる。Aitermが`CLAUDE_LOGIN_UNAVAILABLE`（一覧は読んでいない）を返した時だけ、AitermClientは`claude_login`を外して一度だけ読み直す（a04前の既定ログインの一覧）。初回設定はログイン前に候補を見せる契約で、空やerrorにしない。他のerrorは読み直さない（Trony B、2026-11-12、Molly image smoke）。

### Claude の opusplan（a141、オーナー 2026-11-15「ベルチームが opusplan に対応してないだけだから、対応させよう」）

```mermaid
flowchart LR
  CLI["Claude CLI 2.1.325<br/>別名 opusplan（Opus Plan Mode: plan mode は Opus、それ以外は Sonnet）"] -->|"initialize の models は、席の model が opusplan の時だけ opusplan を含む"| AM["Aiterm agent_models（Elegg）"]
  AM -->|"claude 一覧に opusplan を足す（a141-aiterm-opusplan）"| Cat["LiveModelCatalog → list_models / /api/models"]
  Cat --> Apps["Apple・Windows・Linux・Web の候補（本体の一覧をそのまま表示。決め打ち無し）"]
  Upd["update_self / update_bot（BotRegistry: MODEL_ID の形だけ確認）"] -->|"model=opusplan を保存"| Launch["agent_launch --model opusplan（容器・端末とも）"]
  Upd -->|"動いている席"| Conf["Aiterm agent_configure: /model 画面に opusplan が無い時は /model opusplan で適用（a141-aiterm-opusplan）"]
```

- 確かめた事（2026-11-15、容器の Claude CLI 2.1.325 の本体）：`opusplan` は CLI の別名一覧に入っており `--model opusplan` で起動できる。`/model` 画面の「Opus Plan Mode」行は、席の model がすでに opusplan の時だけ足される。Aiterm の一覧取得は model 無しで initialize を聞くので、一覧に出ない。
- BellTeam は変えない：作成・設定変更の検証は `MODEL_ID` の形だけ、起動は保存した model をそのまま `--model` へ渡す。Apple（`ios/`）・Windows・Linux・Web は `/api/models` の候補を表示し、Claude の model 名を決め打ちしていない（`HarnessAccounts` の名前表は上限の系統名で、候補ではない）。
- 一覧と、動いている席への適用は Aiterm（Elegg、a141-aiterm-opusplan）が持つ：claude の `agent_models` に opusplan を加え、`agent_configure` は画面に行が無い時 `/model opusplan` で適用する。
- 上限の系統：`modelScope('opusplan')` は文字列に opus を含むので `opus` の上限として数える（plan mode の turn は Opus）。新しい拒否は足さない。

検証はBotRegistryの作成/設定変更とWebの編集候補から使う。空配列を成功した候補一覧の代わりにせず、errorを同じCLIの結果へ載せる。モデル候補は永続化も自動再試行もしない。model/effortの変換と取得元はAitermが所有する。

`cursor-models.mjs`の旧CLI文字列parserは現在のsrc/web/scriptsにcallerがなく、対応testだけが参照する。これを現在のモデル一覧図の途中へ入れない。別repoからの利用を今回の検索だけで否定はしないので、接続整理のために削除する必要はない。

## 通話とBugHubは同じ中継ではない

通話受付・socketの正本は[会話・履歴の通話接点](modules/conversation/calls.md)。

| 窓口 | caller → 実関数 | 本体が所有すること | 外部が所有すること・失敗 |
| --- | --- | --- | --- |
| SEC所見 | MCP `runBellTeamTool` → `createBugHubSecurity` | 席identityからactorを付ける。設定を呼出時に読む。writeのrequest_idを返す | 項目の意味・version・履歴・解決判断はBugHub。30秒の一回fetchのみ。unknownはrequest_id付きで返す |
| BugHub返却 | `callBugHubSecurity` | HTTP失敗と不正JSON/objectを区別。鍵を引数/返却へ出さない | 再送を自動化しない。同じrequest_idの重複処理は外部契約であり本体の配送queueを作らない |

両方のHTTP/JSON処理は目的も上限も返却契約も違う。`http-response.readJson`へ一括置換して16MiBにするような共通化はしない。席MCPの4MiB＋要素上限も別契約である。

## 観測した失敗を、返却・保存・表示へ分ける

| 処理 | 実関数 | 境界 |
| --- | --- | --- |
| HTTPのJSON | `readJson/json` | chunkを全部つないでUTF-8を復号、16MiB上限、JSON不正を入口の400へ。出力はno-store |
| HTTPの返却選択 | `respondHttpError` | typed code/status、機能別拒否、一般500の順。秘密入口は任意例外本文を記録せず専用固定文。診断保存失敗を新しい送信の理由にしない |
| HTTPの時刻観測 | `logReadRequest/logWriteRequest` | method/path/時間とfinishまたはaborted。GETは開始も記録。Nodeのfinishは端末受領の証明ではない。query/本文を保存しない |
| 診断文脈 | `diagnosticRequestContext/diagnosticFailureDetails` | routeのIDを型へ置換、既知code/type/native enumだけ。HTTP500選択と受領/配送/画面の未知を区別 |
| 診断の集約 | `diagnosticReportContext` → `Diagnostics` | 既知scope/operation/resultを集約keyへ。重複fieldや未知の操作は推測せずnull。一般HTTP500の保存が返れば3header、秘密の専用500はこの分岐を通らない |
| 停止失敗の報告 | `stopFailureReport` | 返却receiptの対象件数/安全codeだけ。送付結果と停止完了を同一視せず、例外全文を記録しない |

これらは「エラー処理」一個にまとめる対象ではない。共有すべきなのは狭い型判定や保存手段であり、公開エラーの選択と機能別の意味は各入口に残す。

## 基底で確認した依存と実装した接続

| 基底の依存 | そのcallerが必要とするもの | 実装した整理と保持した窓口 |
| --- | --- | --- |
| Diagnostics/OwnerProfile/RoomRegistry/UserRules → BotRegistry | `writeAtomic/exists` | 専用fileへそのまま移し直接import。BotRegistry側exportは互換のため残す。固定tmpへ変更しない |
| RoomRegistry → BotRegistry | `normalizeSchedule/scheduleDocument/validateAvatar` | 予定定義とアバター値検証をそれぞれ所有する小moduleへ。room targetsの検証はRoomRegistryのまま |
| ModelCatalog/ApplicationServices → AitermTransport | `AitermClient`だけ（Servicesはtransport生成も必要） | clientは既存`aiterm-client.mjs`から直接import。transportの既互換exportは保持。全callerの新経路移行を強制しない |
| AitermClient/HTTP診断/停止診断 → 実行エラー | `returnedExecutionError/ERROR_META`（`execution-error.mjs`） | 純粋なreceipt検証。ExecutionBridgeは削除済み（a532b2 stage 1）。通常構成へ旧registerを復活させない |
| Onboarding/HarnessAuth | auth失敗→schema/status判定の重複 | 既存auth-uiへ小関数。保存/Map/CLI寿命/公開エラーはそれぞれのserviceに残す |
| Webの各画面 → 巨大app state | 選択・編集中対象・取得世代が混在していた | composer/timeline/schedule/memory/readviews/Bot・room・Owner editorへ状態を分離済み。一覧・規範読取・任意機能入力の順序も[G1〜G3](web-final-gaps.md)で修理済み |

これは基底のimportを読んで実装した接続の対応。削除可能な全exportの証明や、全call graphを自動解析したという主張ではない。変更窓口のtest/fixture/exportは各実装時に確認した。追加変更も同じ範囲確認を行う。

実装：[model-catalog.mjs](../../src/model-catalog.mjs)、[call-bridge-server.mjs](../../src/call-bridge-server.mjs)、[bughub-security.mjs](../../src/bughub-security.mjs)、[http-errors.mjs](../../src/http-errors.mjs)、[diagnostic-request-context.mjs](../../src/diagnostic-request-context.mjs)、[diagnostic-report-context.mjs](../../src/diagnostic-report-context.mjs)。実際の通話・SEC操作・モデル取得・診断POSTは行っていない。

## 現branchでの共通窓口

| 責任 | 現在の窓口 | 呼出し元と保持するもの |
| --- | --- | --- |
| JSON保存・存在確認 | [json-file.mjs](../../src/json-file.mjs) `writeAtomic/exists` | Bot/room、Diagnostics、OwnerProfile、UserRules。UUIDtmp/0600/readFile/例外。BotRegistry既exportも同じ関数 |
| 予定定義・次回計算 | [schedule-definition.mjs](../../src/schedule-definition.mjs) `normalizeSchedule/scheduleDocument` | Bot/room。writer/revision照合とroom targetsは各registry |
| avatar値の形式検証 | [avatar-value.mjs](../../src/avatar-value.mjs) `validateAvatar` | Bot/room。cropと画像編集は別責任 |
| 公式認証応答 | [auth-ui.mjs](../../src/auth-ui.mjs) `authReceipt` | Onboarding/HarnessAuth。typed失敗を先に判定し、各公開エラーと状態保存はcaller |
| 実行返却の型とcode | [execution-error.mjs](../../src/execution-error.mjs) `returnedExecutionError/isExecutionErrorCode/ERROR_META` | client/HTTP/診断/停止/旧bridge。code集合はmodule内、旧export互換あり |

D3はDiagnosticsへ既Goal callerのcode/moduleを登録して接続した。ローカル組立て試験で元のunavailable/unconfirmedと本文非露出を確認。独立製品内部の変更はない。

## 小さい表示・入口補助の扱い

`memberIdentity/memberLabel`はMessenger/RoomMessengerへ台帳の必要な公開fieldだけを返す。`bots.loadBots`は未初期化台帳のseed読取、`identity.resolveBotId`は旧project照合で、通常の席HTTP名札判定とは別。現src/web/scriptsからcallerのない互換補助を、通常経路の説明へ混ぜたり無根拠に削除したりしない。

`returned-mcp-error.captureMcpError/returnedMcpError`は非private toolの返却だけを上限付きで保持し、入力由来値と既知秘密表現を除く。auth/launchはこの本文経路を使わず、専用typed結果へ接続する。全ての例外文字列を保存してよいという許可ではない。

`http-assets.staticFile`は明示asset mapとimport版置換を持つ。Web moduleを移した時は両方を更新し、`http-server`の配信import graph試験で確認する。`readApiError/readApiResponse`はWeb HTTPの失敗/204/JSONを扱い、各機能の受付と後続表示の意味はcallerに残す。`server-address`は購読/通知へ渡すserver URLの検証、`web/server-origin`は既Web側のtransport判定であり、共通化のために認証条件を置換しない。
