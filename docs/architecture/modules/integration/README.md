# 共通入口・結合実装

[Body-resident code and migration inventory (Z-b3)](../../parent-residency.md) records current process/update boundaries, stable parent contracts and fifteen owner-assigned design handoffs. It does not authorize deployment or implement those migrations.

[本体データフロー](../../data-flow.md)は、1731本体と別版updaterの公開接点を対象に、要求・返却・通知・保存と状態所有を合成する。対象範囲と既知の制限は同正本に置く。

実装と通常main統合の責任者：モリー。全体設計・公開契約裁定・優先順位・本番・Owner判断はトロニー。機能内部と配布は各担当。

既公開契約内の作者成果照合、必要な結合、図合成、競合解消、通常main push・CI/source bindingと作者への採用SHA返却までを持つ。毎回Root採否を追加条件にせず、契約変更・責任境界の衝突だけ具体差分をトロニーへ返す。既自動candidateはセンチの通常image受入へ接続し、共通導入caller・保持戻し・停止影響・具体image参照を本番判断用に用意する。手動追加buildや本番導入の権限は含めない。

Rabbit認証の一件管理caller候補は[固定契機と許可原本の接続](olrw-auth-caller.md)。実行readyや本番反映を示さない。

共通HTTP/MCP入口、サービス組立て、共通エラーと診断、機能間接続と必要な結合試験を持つ。内部成功群の重複再走を採用の追加条件にしない。

接続の正本は[module.c4](module.c4)。全体の[機能図](../diagrams/README.md)と[担当・変更手順](../../module-ownership.md)から、呼出元と依存先を辿る。

元MCP設定要求のcontext・同graph consumer・元response metadataの接続は[設定切替の親接続](model-handoff.md)に記す。

## 現行図と移管工程

- [entrypoints.md](../../entrypoints.md)
- [boundary-details.md](../../boundary-details.md)

上の既存詳細図は現行実装の読取資料。複数担当が含まれる章は最初の分離で当moduleへ移し、元の章を参照リンクへ置換する。内容を二つの現行図へ複製しない。図とコードの分離完了はまだ宣言していない。

## 最初の成果

公開入出力、所有データ、実装・全caller・関連試験、他担当との接点を図で確定する。自分の内部変更が他担当の内部コードや保存データの直接変更を要求しない形へ分離する。共有入口は登録/呼出だけにして、業務処理を自分のmoduleへ移す。変更した図とコード・限定検証結果を一つの差分にする。

## 初回の公開入口接続

HTTPは共通認証・エラー変換の後で各機能の公開handlerへ渡す。MCPは共通の引数key・caller本人確認の後で、各機能の説明/schema/handlerへ渡す。初回抽出で同じ入口に生じた競合は、この登録と呼出だけで合わせる。

```mermaid
flowchart TD
  HTTP["http-server / 共通認証・失敗応答"] --> App["http-application-api"]
  App --> Usage["usage.createUsageApi"]
  App --> Owner["members.createOwnerApi"]
  Owner -->|"deliverMessage: 決定済みの役職変更申請の結果1通（http-serverがmessenger.sendmessageを渡す。2026-12-10 r12m）"| Msgs["conversation.messages"]
  HTTP --> Delete["members.createMemberDeletionApi"]
  HTTP --> Bot["http-bot-api"]
  Bot --> Profiles["members.createMemberProfileApi"]
  Bot --> SeatCapabilities["Owner GET /api/bots/:id/seat-capabilities"]
  SeatCapabilities --> MemberRead["members.readMember / fresh target"]
  MemberRead --> CapabilityRead["execution transport.seatCapabilities(bot)"]
  CapabilityRead --> CapabilityReply["Unchanged bellteam.seat-capabilities.v1 / no-store"]
  Bot --> Conversation["http-conversation-api"]
  HTTP --> Schedules["members.createScheduleApi"]
  HTTP --> WorkGraph["work-graph.createWorkGraphApi / Owner GET snapshot・SSE"]
  WorkGraph --> WGFacade["work-graph-facade / 子moduleへのrefresh・snapshot"]
  HTTP --> Lattice["lattice.createLatticeApi / Owner GET charts・chart・SSE / GET・PUT chart reminders"]
  Lattice --> LFacade["lattice-facade / 子moduleへのcharts・chart・refresh・run（書き込みはプロジェクトごとのlane＋共有lane、各laneは直列）"]
  HTTP --> Accounts["http-accounts-api / legacy or exact scope projection, Owner-only reset and login deletion"]
  Accounts --> ExecAccounts["execution.accounts list / resetLimits(slot, observedLimits, harness) / removeLogin(harness, slot)"]
  HTTP --> BotItems["members profiles-http / Bot items"]
  BotItems --> SeatProjection["transport.seatAccount / seatLaunch / seatFallback (sync)"]
  HTTP --> Assets["http-assets"]
  Assets --> Web["web.assets"]
  MCP["mcp-tools / 本人・引数確認"] --> TalkTools["mcp-conversation-tools"]
  MCP --> UsageTools["usageTools / usageToolHandlers"]
  MCP --> DeleteTool["members.deleteBotTool / runDeleteBotTool"]
  MCP --> ProfileTools["members.memberReadTools/memberWriteTools/callMemberTool"]
  MCP --> ScheduleTools["members.botScheduleTools/scheduleToolHandlers"]
  MCP --> LatticeTool["lattice.latticeTools/latticeToolHandlers / from=呼んだ席のBot"]
  LatticeTool --> LFacade
  Assembly["application-services / 同じservice実体を接続"] --> TalkFactory["conversation-services"]
  Assembly --> Runtime["同じSeatRuntimeのCLI登録"]
  Features["application-features / 互換export"] --> Apply["usage.createApplicationFeatures"]
```

登録順、同じAdministration/service実体、会話と秘密・質問の保存後の部分失敗、MCP公開schemaを統合境界で確認する。membersの削除/予定/プロフィール/画像/Owner個別受付は各公開窓口へ渡し、共通整形・認証・エラー変換と登録をここが持つ。削除の既pending受付とCLI同期失敗の独立はmembersの意図した契約変更。相関図（work-graph）は独立更新の子moduleとして動かす（[親側の図](../runtime/work-graph-child.md)）。既featureApisの末尾のhandlerへ`{facade, internal}`だけを渡し、facadeが子へのrefresh/snapshotと、bots/rooms/transport/messagePageの読取effectを持つ。親は状態を持たず、内部席は403を本人handlerが返す。Lattice工程表（lattice）も同じ形の独立更新子module（[親側の図](../runtime/lattice-child.md)）。HTTPは既featureApisのwork-graphの次へ`createLatticeApi({facade, internal})`を置き、MCPは`latticeTools`を道具一覧の末尾へ足して`latticeToolHandlers.lattice({lattice: facade, from, args})`へ渡す。`from`は席の認証から決めたBot idで、道具引数からは取らない。forkの席も親Botとして呼べる（工程表はBot project folderの外）。facadeが無い本体では道具は`LATTICE_UNAVAILABLE`を返す。モデル適用等の残る業務分離は各担当の継続範囲で、全機能の分離完了とは扱わない。

共通MCP全体説明は対象範囲と、設定された設置のSEC所見をBugHubへ記録する案内を持つ。道具の引数・既定値・効果・返却は各description、道具を持ち出す場面・順序はcommon-agents.mdへ置く。v4の共通規範を先に採用してから説明の重複を除き、schema/handler/保存と公開接続は変えない。

内部の実装・図は各moduleだけに置き、この図は接続に限る。公開Updateの現行APIと耐久ledgerの接続は本書のmodule/all更新節、画面はWeb、Host受付と実行はruntimeの正本を参照する。正式配布・製品確認・本番の成立は各工程の実原本で判断する。

## Account limit reset

| HTTP request | Public contract |
| --- | --- |
| `GET /api/accounts` | The legacy response contains Claude and Antigravity. Claude's slot limits and `allLimited` are unchanged, and the exact-only `knownLimited` field is omitted. Antigravity's slot limits and `allLimited` contain only the account-wide `all` scope. An Antigravity row still uses null for `loggedIn` and `label` and an empty `seats` array. |
| `GET /api/accounts?limitScopes=exact` | Return `execution.accounts.list()` with its exact scopes and opaque `limitId` values. This includes Antigravity `third_party`, and Codex, Grok, Cursor and `gemini-web` when the engine lists them. `gemini-web` scopes are `all` and `model:<name>` ([execution contract](../execution/harness-accounts.md#gemini-web-in-the-account-list-bug-gemini-web-settings-limit-20261228)). Scope-aware clients use literal observations, including Cursor `other_models:<model>`, and label each scope according to its meaning. The Claude harness row carries Execution's `knownLimited` when supplied. |
| `POST /api/accounts/:harness/:slot/limits/reset` | Legacy reset accepts Claude (`1st`, `2nd`) and Antigravity (`1st`, `all` only). The returned Antigravity limits contain only `all`. |
| `POST /api/accounts/:harness/:slot/limits/reset?limitScopes=exact` | Scope-aware reset additionally accepts Codex, Grok, Cursor and `gemini-web` (`1st`), and the exact scopes supported by the engine, including Antigravity `third_party`. The result includes exact cleared scopes and remaining limits. |

Both reset requests are Owner-only and receive `{"observedLimits":[{"scope":"sonnet","limitId":"<opaque value from GET /api/accounts>"}]}`. The client sends the exact observations it showed at confirmation. Integration forwards them unchanged to `execution.accounts.resetLimits(slot, observedLimits, harness)`; Execution validates scopes and compares each pair with the current observation before clearing it. For a non-Claude reset Integration first checks for the matching harness in `accounts.list()` (404 `NOT_FOUND` when absent), protecting the Claude slot when an older engine ignores the harness argument. The Claude path never rereads the list. `ACCOUNT_HARNESS_INVALID`, `ACCOUNT_SLOT_INVALID` and `ACCOUNT_LIMIT_RESET_INVALID` answer 400. The HTTP projection does not change the registry, routing or SSE event contract.

`knownLimited` is an array of `{scope, resetAt}` rows, each representing a confirmed Claude hold. An omitted field means the engine lacks this projection, and an empty array means the engine found no confirmed hold. The `all` row considers account-wide limits alone. A family row considers both account-wide and family limits. For a Claude model, use the matching family row when present, otherwise the `all` row. `resetAt` is the ISO timestamp when the first usable slot clears its last applicable limit, or null when that time is unknown. The handler forwards Execution's decision without deriving it from slot limits or `allLimited`. Reset still uses the slot observations and their original `limitId` values.

`DELETE /api/accounts/:harness/:slot/login` (Owner 2026-12-06) deletes the login of an authenticated slot through execution's `accounts.removeLogin(harness, slot)` and answers `{harness, slot, loggedIn:false}`. It is Owner-only (403 `ACCOUNT_OWNER_REQUIRED` for internal callers); `ACCOUNT_SLOT_INVALID` and `ACCOUNT_HARNESS_INVALID` answer 400 (the engine accepts Claude only; other harnesses' credentials are removed through Aiterm by HarnessAuth); an engine without `removeLogin` answers 404. Seats already running keep their token until they restart.

```mermaid
sequenceDiagram
  participant App
  participant HTTP as Owner HTTP
  participant Exec as Execution account registry
  App->>HTTP: GET accounts with optional limitScopes=exact
  HTTP->>Exec: accounts.list()
  Exec-->>HTTP: Harness rows and optional Claude knownLimited
  HTTP-->>App: Exact list or legacy projection without knownLimited
  App->>HTTP: POST harness, slot and observedLimits
  HTTP->>Exec: resetLimits(slot, observedLimits, harness)
  Exec->>Exec: Compare observations and save matching removals
  Exec-->>HTTP: slot, clearedScopes, remaining limits
  HTTP-->>App: 200 with the saved result
```

The ordinary Owner authentication applies. Internal seat requests receive 403 `ACCOUNT_OWNER_REQUIRED`. The handler passes the observations through once. Replayed or stale observations are successful no-ops for the changed entries. HTTP never rereads the account list to refresh a retry. Invalid harness, slot or body returns 400 `ACCOUNT_SLOT_INVALID` or `ACCOUNT_LIMIT_RESET_INVALID`. An older Body or selected Execution without this method returns 404 `NOT_FOUND`. Existing settings SSE follows the durable write.

## Seat capabilities HTTP contract

`GET /api/bots/{botId}/seat-capabilities` uses the existing app session authorization. The member lookup uses the fresh member read and the path identifies the sole target. Execution owns the capability facts, liveness, and resident proof in [`bellteam.seat-capabilities.v1`](../execution/seat-capabilities.md). HTTP returns that record directly with `Cache-Control: no-store`.

| Result | App behavior |
| --- | --- |
| 200 with `bellteam.seat-capabilities.v1` | Read liveness and each operation's support independently. |
| 401 `UNAUTHORIZED` | Use the app's existing session recovery. |
| 403 `SEAT_CAPABILITIES_OWNER_REQUIRED` | Internal seat ingress lacks the Owner app authority. |
| 404 `BOT_NOT_FOUND` or `NOT_FOUND` | Handle a missing member or an older body without this route. |
| 405 `METHOD_NOT_ALLOWED` | The endpoint accepts GET. |
| 503 `SEAT_CAPABILITIES_UNAVAILABLE` | The selected execution generation lacks the method or cannot supply its result. |

Clients keep their existing seat interface when the route or contract is unavailable. Existing member, history and action responses retain their shapes. A new body and older adopted execution can coexist while the application updates the selected components.

## Machine stream history identity

```mermaid
flowchart LR
  Engine[Selected execution factory history capability] --> Parent[Parent builds the seatStream port]
  Receiver[Bundled MachineStream history capability] --> Parent
  Parent -->|both support identity| Exact[Relay exact segment harness and launch identity]
  Parent -->|either lacks support| LegacyEnvelope[Use the existing history envelope]
  Exact --> Project[Conversation history projection]
  LegacyEnvelope --> Project
```

When both the selected factory and the bundled receiver explicitly advertise history identity support, the parent adds `seatStream.harnessIdentity: true` to cursor and ingest. Factory selection is repeated for each execution generation, including rollback. The absence of either declaration omits the identity key and keeps the legacy relay envelope. Launch-bound answers have their own capability and contract.

## Launch-bound machine answers

```mermaid
flowchart LR
  Factory[Selected execution factory capability] --> Active[Parent checks the active ready generation]
  Conversation[Conversation binds or submits a launch-bound answer] --> Active
  Active -->|explicit fenced-send support| Bound[Distinct transport.streamSendBound]
  Active -->|older or unavailable generation| Unavailable[No callback / typed 503 for a stale callback]
  Bound -->|engine changes before dispatch| Unavailable
  Legacy[Existing unbound answer] --> Ordinary[Existing transport.streamSend]
```

Conversation reads the optional answer callback through the parent's `getStreamSendBound()` accessor. The accessor returns it only while the active execution generation advertises fenced send. It checks the active generation again when a previously acquired callback is called. The callback dispatches the distinct execution method with the conversation's exact launch binding. If a rollback leaves the selected engine without that method, the parent reports `STREAM_LAUNCH_FENCE_UNAVAILABLE` before sending. Other execution outcomes retain their existing meaning. History identity and legacy unbound sends use their own contracts.

## 遠隔席のLAN入口と端末の組立て（C4）

LANの端末で動く席は、公開入口の`/api/seat-mcp`へ席ごとの合言葉で直接つなぐ。内部入口:4181はloopbackのまま。合言葉の発行・確認・失効、端末coreの親への組立て、Owner HTTPとMCP道具の窓口は[remote-seat-ingress](remote-seat-ingress.md)が正本。

## BellTeamMCPコンテナ向けの内部橋（C4b）

別コンテナのBellTeamMCP（Sin担当、Google AI公式コネクタの受け口）は、loopbackの:4181と:4183へ届かない。橋は、設定した時だけ開く第三の入口で、:4181と:4183のloopbackは変えない。

```mermaid
flowchart LR
  Sin[BellTeamMCP container: Bearer token, X-Bellteam-Seat]
  Bridge[mcp bridge listener 0.0.0.0:BELLTEAM_MCP_BRIDGE_PORT, seat-mcp.mjs createMcpBridgeServer: POST/DELETE /mcp only]
  Gate{SHA-256 of the Bearer equals BELLTEAM_MCP_BRIDGE_TOKEN_SHA256, timing-safe}
  SeatMcp[seat-mcp handler: the same path as :4181 /mcp, seat name resolves to a member]
  Tools[BellTeam MCP tools]
  Sin --> Bridge --> Gate
  Gate -->|no: 401, nothing forwarded| Sin
  Gate -->|yes: authorization removed| SeatMcp --> Tools
```

- 契約（入口）: 環境変数`BELLTEAM_MCP_BRIDGE_PORT`と`BELLTEAM_MCP_BRIDGE_TOKEN_SHA256`（64桁の16進）が両方正しい時だけ、0.0.0.0で待ち受ける。どちらか欠ける・不正なら開かない（不正は`MCP_BRIDGE_CONFIG_INVALID`をログに出す）。
- 入出力: `POST|DELETE /mcp`のみ（他は404、GETは既存どおり405）。`Authorization: Bearer <token>`のSHA-256が設定値と合わなければ401。席名は`X-Bellteam-Seat`で、合言葉確認の後にだけ使い、既存の席解決（台帳にある席だけ）を通る。
- 状態の持ち主: 橋は状態を持たない。セッションは既存のseat-mcpが持つ。
- 失敗: 待ち受けに失敗しても本体は止めず、`MCP_BRIDGE_LISTEN_FAILED`をログに出す。止める時は他の入口と同じ順で閉じる。
- 守るもの: 合言葉のない到達で全道具を使われること（権限昇格）。到達の範囲（公開ポート、Dockerの網）は配備側が決め、本体は合言葉だけに頼る。

### 橋のOwner席（C4b-owner、2026-12-17 Owner裁定）

BellTeamMCPは1つのコネクタのまま、既定席（`BELLTEAM_DEFAULT_SEAT`）をやめ、席名を必ず明示する。Botの席は`bot-xxxx`、Owner本人がChromeのGeminiから直接使う時は`owner`。

```mermaid
flowchart LR
  Sin[BellTeamMCP container: Bearer token, X-Bellteam-Seat: owner]
  Bridge[createMcpBridgeServer: Bearer OK, header = owner, then grant owner]
  Loop[:4181 loopback / :4183 remote seat / LAN /api/seat-mcp: no grant]
  SeatMcp[seat-mcp handle: owner grant, no Bot resolved, Owner tool list]
  Tools[callOwnerSeatTool: sendmessage, list_bots, list_messages]
  Msg[messenger.sendmessage from user, conversation actor owner]
  Sin --> Bridge --> SeatMcp --> Tools --> Msg
  Loop -->|X-Bellteam-Seat: owner: 400 BELLTEAM_SEAT_UNRESOLVED, no tool| Sin
```

- 契約（付与）: Ownerの付与は、合言葉を確認した橋だけが`handle`の引数として渡す。ヘッダの値だけでは付与されない。:4181、:4183、LANの`/api/seat-mcp`は付与を渡さないので、席名`owner`は台帳のどのBotにも解決せず、400（`BELLTEAM_SEAT_UNRESOLVED`）で道具に届かない。席が名札を偽ってOwnerになることはない。
- 道具: Ownerの一覧と呼び出しは次の3つだけ。`sendmessage`は`from: 'user'`でBotへ送る（Owner画面に出て、宛先のBotにはOwnerとして届く。他のBotの記録には何も残らない。宛先`user`と画像は断る）。`list_bots`と`list_messages`は読むだけ。
- 断る道具: それ以外はすべて`OWNER_SEAT_TOOL_REFUSED`でBotの席名を求める。Bot個人の`remember`・`recall_memory`・`revise_memory`・`record_knowledge`・`search_knowledge`・`write_member_doc`に加え、`list_member_docs`・`read_member_doc`（呼んだ席自身のdocsだけを読む契約）と`lattice`（工程表のOwner行為者は席のMCPから届かせない契約、lattice README L26前後）も同じ。
- 状態: セッションは席名`owner`のものとして既存のseat-mcpが持つ。Botの席のセッションidでは入れない。
- 失敗: 橋の合言葉が合わなければ従来どおり401。`owner`席でBotの席名のふりをすることはできない（席名は1つ）。

## P-CDP upgrade route (browser README "P-CDP", 2026-12-28)

```
seat client --WS upgrade /api/browser/cdp, internal listener, X-Bellteam-Seat--> resolveInternalSeat --browser.upgradeCdp(request, socket, head, {botId})--> browser
```

Entry: the internal listener only, exact URL (no query). The parent resolves the seat (a fork is its Bot) and passes `botId`, or null; the browser answers every refusal itself (`BELLTEAM_SEAT_UNRESOLVED` 403 and the rest). A failed seat resolution (execution unavailable) closes the socket. Every other upgrade on the internal listener stays 403; the public listener does not serve this path to a seat. State: none in the parent.

## Built-in browser auto-login wiring (2026-12-17, Owner-approved Option A)

The parent assembles one internal edge: browser `googleAutoLogin` -> auth-mediation `browserLogin.acquire`. Unlike the other auth-mediation calls, the answer carries secret values (`{ ok: true, username, password, totpCode: string|null }`, or `{ ok: false, outcome }`; Trony's t01 contract, Rai's child). The parent is only a pass-through: the closure returns the answer to the built-in browser code that types it into accounts.google.com, and nothing else receives it (contract: auth-mediation README `browser-login` port, Rai; browser side: browser README `googleAutoLogin`, Ink).

```mermaid
flowchart LR
  Browser[browser service: needs a Google session in the owner profile]
  Wire["application-services: googleAutoLogin closure, item = install.json googleLoginItem, else 'browser-login google'; origin 'https://accounts.google.com' (fixed here)"]
  Port["createAuthMediationBrowserLogin: separate object, one method browserLogin(item, origin)"]
  Child[auth-mediation child: browserLogin.acquire, password + optional TOTP inside the module]
  Facade[createAuthMediationFacade: exec, sockets, direct-entry, http, ...: NO browserLogin]
  Seat[seat-mcp tools auth_exec / auth_direct_entry, caller sockets, relay, Owner HTTP API]
  Browser --> Wire --> Port --> Child
  Seat --> Facade --> Child
  Seat -. no path .-x Port
```

- Contract (entry): `browserLogin({ item, origin })` sends the child request `browserLogin.acquire { item, origin }` on the same controller and error reporting as the facade. The item and origin are constants in `src/application-services.mjs`; the browser module passes nothing and cannot name another item or site.
- I/O: the answer is the child's `{ ok, username, password, totpCode }` or `{ ok: false, outcome }`, returned as is and never copied, stored, logged or put in a DTO by the parent (the shared call helper logs only the method name, the error code and the request id on failure). A controller failure rejects with the child's error code; with no auth-mediation module (`AUTH_MEDIATION_UNAVAILABLE`) the closure rejects the same way. The browser module decides what a failure means (Owner handoff).
- State owner: none in the parent. The port holds no state and keeps no secret; the login state belongs to the browser profile (browser) and the credential to auth-mediation.
- Failure impact: no retry in the parent. A missing or failing child leaves the browser on the existing Owner-handoff path.
- gemini-web edge: the parent also passes `ensureGoogleLogin: input => browser.ensureGoogleLogin(input)` in the `browser` argument of `createGeminiTab` (late-bound like the other two calls, because the browser service is built after the seat). Without it `geminiTab.ensureGoogleLogin` answers `credentials_unavailable` and the Owner handoff stays.
- Protection: the credential path must not become a seat tool. `browserLogin` is not on the facade object that the MCP tools, caller sockets and relay receive, so no seat, socket or HTTP path can call it; `test/auth-mediation-browser-login-wiring.test.mjs` pins this.

## Browser cookie export wiring (2026-12-20, t3b)

- Contract (entry): after `browser.initialize()`, only when `developerAccessAllowed === true`, the parent builds `createCookieExport({ geminiTab, sourceBotId: MODELS_TAB, developerAccessAllowed, seatRun: createUserPlaceRunner(environment), inboxDir: BELLTEAM_COOKIE_EXPORT_INBOX ?? cookieInboxDir(root) })` and calls `start()`. The facade is in-process only (browser `browser-cookie-export`, [cookie-export.md](../browser/cookie-export.md)); it is not on any route, MCP tool, caller socket or services object a seat reaches.
- I/O: the parent passes one `geminiTab` instance, the same one the gemini-web seat receives, so fork-slot accounting is shared. The inbox is read and written only as the user place (uid 1000) through `createUserPlaceRunner`; the Body (uid 1001) never opens it. No compose mount or group change.
- State owner: the cookie-export facade owns its poll timer and status; the parent only holds the handle (`cookieExport`) to stop it. The inbox directory must exist and be writable by uid 1000 (host setup, not the Body).
- Failure impact: a failing export answers through `last-export.json` reasons and never blocks start-up. Shutdown calls `cookieExport.stop()` before `browser.close()` (start-up failure list in `application-services`, normal list in `application-runtime`).

## Wave 2 seat tool `show_image` and the browser tools (2026-12-18, Trony ruling `docs/wave2-image-contract.md`)

Gemini Web drops MCP image blocks on the official connector, so a tool image the model must see reaches a gemini-web seat only as a follow-up message with composer attachments. The aggregator (BellTeamMCP, Sin) hands each image block to `show_image` for the same seat; `show_image` queues one message to that seat over the conversation port. The browser tools already live on this entrance (`browser :: browser-mcp`, bound to the calling seat); a new browser tool (Ink's `browser_ux_audit`) reaches the aggregator through the same list with no integration change.

```mermaid
flowchart LR
  A[aggregator Bearer bridge, X-Bellteam-Seat] -- show_image images --> H[seat-mcp handle: body ceiling SEAT_MCP_BODY_BYTES]
  H -- seat resolved, never an argument --> T[mcp-tools runBellTeamTool: show_image]
  T -- callShowImage: validate mime/base64, count and byte caps --> D[tools.scheduledMessage: conversationAssembly.run kind scheduler, messenger.sendmessage from scheduler, target = caller seat, images]
  D -- conversation :: messages sendmessage --> Q[conversation queue] --> X[execution turn] --> P[seat-port data,mime] --> G[Gemini Web composer]
  T -- text result queued n, deliveryId --> A
```

| Port | Entry | Input -> output | State owner | Failure |
|---|---|---|---|---|
| `show_image` | seat-mcp tool (`src/mcp-show-image.mjs`) | `images: [{data base64, mime png/jpeg/webp, label}]` -> `{queued: n, deliveryId}` | the conversation queue (existing); this tool keeps none | no count, per-image or per-call cap (Trony ruling 2026-12-19); a request body over the one ceiling -> 413 `REQUEST_TOO_LARGE` for that request alone; bad mime/base64 -> `IMAGE_INVALID`; fork caller -> `SHOW_IMAGE_NOT_ALLOWED`; unknown seat -> the entrance's `BELLTEAM_SEAT_UNRESOLVED` before any tool runs; a delivery that fails after accept reaches the sender seat through the existing failure notice |
| `read_evidence_image` (wiring only; reader is `members`, `src/members/profiles-mcp.mjs`) | `callBellTeamTool` passes `deliverAttachment` = the `show_image` sender (`scheduledMessage ?? messenger.sendmessage`), none for a fork | `{botId?, path}` -> `{path, mimeType, bytes, naturalWidth, naturalHeight, modifiedAt, deliveryId}`, plus `staged, pendingTotal` (`deliveryId: null`, delivered at the turn's end) or `dropped` from the seat image tray below (metadata only; the checked file travels as the follow-up's `images: [{path}]`, never as bytes through seat-mcp, BellTeamMCP, auth-mediation or module IPC, no base64) | the conversation queue (existing) | fork caller -> `EVIDENCE_DELIVERY_UNAVAILABLE`, nothing sent; checks and 413 are the members reader's (`members/evidence-reader.md`) |
| browser tools | seat-mcp tools of `browser/mcp.mjs` | the calling seat's own isolated tab set | browser module | browser errors pass through as tool errors |

The follow-up runs in the scheduler actor scope (`tools.scheduledMessage`, built in `application-runtime.mjs`), never in the calling seat's bot scope: a bot actor may send only as itself (`CONVERSATION_SENDER_FORBIDDEN`, conversation-assembly captureReceipt), which is what failed on rabbit with a stub-only test. `test/mcp-show-image-conversation.test.mjs` pins both with the real assembly.

States: none. `show_image` is one call to one delivery; a restart loses nothing it owns (the queue is durable in conversation). Self-exit: a refused call returns the error to the caller and queues nothing.

Boundary: every seat-mcp ingress (Bearer bridge, loopback :4181, :4183, `/api/seat-mcp`) takes one body ceiling, `SEAT_MCP_BODY_BYTES` = message-assets `MESSAGE_MAX_BYTES` (the Owner-ruled 100 MiB image as base64 plus JSON), named "protects the body parent from out-of-memory (INC-OOM 2026-11-10)": the parent holds the whole request for every seat. A request over it alone gets 413 and the process keeps serving. The auth-mediation relay frame and the auth-mediation module IPC carry the same ceiling from the module's own export (`HTTP_LINE_CEILING`); `MODULE_BUFFER_LIMIT` is unchanged. What Gemini Web accepts as an attachment is the platform's own error, returned to the seat.

## Seat image tray (IT-01..IT-05, 2026-12-20, `bug-gemini-web-image-turn-storm-20261220`)

One Gemini Web turn that calls `show_image` / `read_evidence_image` many times used to queue one scheduler message per call, so the seat answered a storm of follow-up turns. The tray (`src/seat-image-tray.mjs`, built once in `application-services`, `services.imageTray`) stages the images of one open seat turn and sends them as ONE follow-up when the turn ends. Execution (Kiro, `t2-kiro-turn-end-flush-integrate`) owns calling the turn port; integration owns the tray.

```mermaid
flowchart LR
  S[show_image: callShowImage tray.stage] --> T[tray per botId]
  E[read_evidence_image: deliverAttachment = tray.stageDelivery, labels without N. / Evidence image / , attached.] --> T
  X[execution gemini-web turn] -- beginTurn(botId) token --> T
  X -- flushTurn(botId, token) --> T
  X -- discardTurn(botId, token) --> T
  T -- turn open: spool bytes 0600 under state/image-tray, keep path,bytes,label --> M[(turn items)]
  T -- no turn: send now --> D[scheduler message: conversationAssembly.run kind scheduler, messenger.sendmessage]
  M -- flush: chunks of at most 10 images and 100 MiB --> D
  D --> Q[conversation queue]
```

| Port | Provider | Input -> output | State owner | Failure |
|---|---|---|---|---|
| `beginTurn(botId)` | tray | -> token; keeps images already staged, clears the abort window | tray memory | none |
| `stage(botId, images)` / `stageDelivery({target,message,images})` | tray (tools only) | open turn -> `{queued:n, staged:n, pendingTotal, deliveryId:null}`; no turn -> one message at once `{queued:n, deliveryId}`; no turn and inside the abort window -> `{queued:0, staged:0, dropped:true, deliveryId:null}` | tray memory + spool files | delivery error returns to the caller; temp files are unlinked in every case |
| `flushTurn(botId, token)` | execution | -> `{delivered, deliveryIds}` (batches `Batch k of M: images a–b` only when more than 10 images or 100 MiB); a stale token -> `{delivered:0, stale:true}` | tray | a send error rethrows after the temp files are unlinked |
| `discardTurn(botId, token)` | execution | -> `{discarded}`, unlinks the files, drops tool calls for 60 s or until the next `beginTurn` | tray | stale token -> `{discarded:0}` |
| `forget(botId)` | execution | removes turn, files and abort window | tray | none |

State x event -> next state per Bot: `Closed` --beginTurn--> `Open`; `Open` --stage--> `Open`; `Open` --flushTurn(token)--> `Closed` (one message or batches); `Open` --discardTurn(token)--> `Aborted(60 s)`; `Aborted` --stage--> `Aborted` (dropped); `Aborted` --beginTurn or 60 s--> `Closed`/`Open`; `Closed` --stage--> `Closed` (sent at once, so an Aiterm seat or an idle call never strands an image); any --forget--> `Closed`; process restart --> every turn gone and `state/image-tray/` swept at startup (the turn that owned them died with the process). Self-exit: every open turn ends by flush, discard or forget from execution; a turn execution never closes keeps only its spool files until the process restarts.

Rules: the port goes to execution only when the engine exports `EXECUTION_GEMINI_WEB_IMAGE_TRAY` (loader flag `supportsGeminiWebImageTray`, runtime/execution-loader.md; IT-04). Spool files are 0600 in a 0700 directory (INC-OOM: no image bytes stay in parent memory while a turn is open; unit tests without a `spoolDir` keep them in memory). `show_image` still returns `queued: images.length` (IT-05) and now also `staged` / `pendingTotal` mid-turn; the seat is told in the tool description that staged images arrive together in one follow-up turn. Not covered: the browser tools' own images and `read_image` reach the tray only through the same two tools.

## Seat tool-call counter port `callCount` (t1m, 2026-12-18)

Gemini Web stops a turn at a tool-call cap (11 on 4-neon, 22 on 4-carbon) that is invisible in the page. The gemini-web driver (gemini-web README) reads `callCount(botId)` before a send and after the reply to learn whether the turn may have been capped.

```mermaid
flowchart LR
  C[tools/call on seat-mcp handle] -- resolved Bot id, not fork, not owner --> K[calls map in createSeatMcp, +1 on arrival, failures included]
  C -- fork: seat header = fork session name (GF-02) --> F[forkCalls map, keyed by session name, oldest key evicted past FORK_CALL_KEYS]
  K -- seatMcp.callCount name --> R
  F -- seatMcp.callCount name --> R[application-runtime: services.bindSeatMcpCallCount]
  R -- late-bound closure --> S[application-services: createGeminiWebSeat callCount]
  S --> D[gemini-web driver: count before send, after awaitReply]
```

| Port | Provider | User | Input -> output | State owner | Failure |
|---|---|---|---|---|---|
| `callCount(name)` | integration / seat-mcp (Molly) | gemini-web driver (Freesia) | Bot id or fork session name (`<prefix>-fork-<12hex>`) -> non-negative integer, monotonic | `createSeatMcp` memory, reset by a body restart | unknown seat -> 0; never throws |

Counted: every non-fork, non-owner `tools/call` resolved to that Bot, on arrival. A fork `tools/call` counts under its own session name (the seat header), never under the Bot id, so a fork's count does not mix with the main seat's concurrent turn (GF-02); the fork map keeps at most `FORK_CALL_KEYS` names and drops the oldest. Not counted (a lower bound): aggregator calls that bypass seat-mcp (RepoPeek) and Google search calls. A restart resets the count, so the consumer treats a lower value than before as a reset.

## Read-to-Arm and shared tools wiring (audit-mcp-efficiency-20261222, t3d)

```mermaid
flowchart LR
  T["mcp-tools callBellTeamTool"] -- "get_bot / list_bots: onRolesRead (not fork)" --> M["members callMemberTool"]
  M -- "onRolesRead(from, botIds) after a successful read" --> T
  T -- armRead --> S["conversation sendGate"]
  T -- armRead --> A["lattice addGate"]
  T -- "fork flag" --> L["latticeToolHandlers (a fork never arms start)"]
  C["application-runtime"] -- "sharedToolsRoot = root/shared/tools" --> T --> M
```

The gates are `context.sendGate` / `context.addGate`, else the module singletons. A seat clone's read arms them as a main-seat read does. `get_self` and the Owner seat arm nothing. State lives in the two gates (their READMEs); integration holds none. `shared/tools` itself is mode 0755 (server-state ownership) so the Body user can list it.

## Seat-clone calls at the entrance (Owner ruling 2026-12-30)

A clone has its main seat's authority. The contract and the per-tool effects are in the [seat-clones README](../seat-clones/README.md) §3; the entrance does only this:

```mermaid
flowchart LR
  C["clone seat: tools/call"] -- "browser_*" --> X["CLONE_MAIN_MUTATION_REFUSED"]
  C -- "any other tool, clone = resolved seat" --> T["mcp-tools callBellTeamTool"]
  C -- "update_self / update_bot: plain configure, no handoff" --> T
  T -- "clone.cloneDir: relative image paths" --> H["members / conversation handlers"]
  B["clone seat: /mcp/call-bridge"] -- "caller id = Bot id" --> R["relayCallBridge"]
```

## 席のMCPのセッションと道具一覧の更新（C5）

本体の更新を越えて動き続ける席のCLIが、古い道具一覧を持ち続けないための接続。`src/seat-mcp.mjs`の`/mcp`（内部入口と`/api/seat-mcp`の両方）が持つ。

```mermaid
stateDiagram-v2
  [*] --> Stateless: POST、mcp-session-idなし、initialize以外（本版より前に接続した席）
  Stateless --> Stateless: 要求ごとにServerを作り、応答後に閉じる（従来どおり）
  [*] --> Session: POST initialize、mcp-session-idなし
  Session --> Session: POST/GET/DELETE、同じid・同じ席（名札・Bot・forkが初期化時と同じ）
  Session --> Gone: DELETE / 6時間要求なし / 本体停止（handle.close）
  Session --> Gone: 本体の再起動（idは記憶だけにある）
  Gone --> NotFound: 消えたid・別の席が出したid
  NotFound --> Session: 404を受けたCLIが初期化し直し、tools/listを読み直す
```

| 項目 | 契約 |
| --- | --- |
| SM01 | `initialize`は`sessionIdGenerator`付きのtransportで受け、idと席（名札の値・解決したBot・fork）を記憶の表に置く。応答の能力は`tools: {listChanged: true}`。 |
| SM02 | idのある要求は、表にあり、かつ要求ごとに解決した席が初期化時と同じ時だけ、そのtransportへ渡す。POSTとDELETEをここで受ける（GETはSM09）。 |
| SM03 | 表に無いid・席の違うidは404（JSON-RPC `-32001 Session not found`）。仕様どおりのクライアントは初期化し直し、新しい本体の道具一覧を読む。本体の再起動で表は空になる。 |
| SM04 | idの無い`initialize`以外のPOSTは従来の状態なしの受け口で答える。本版より前に接続した席の互換。この席は次の本体更新まで古い一覧のまま（初回だけ、席の再起動か予備策Bが要る）。idの無いGETは405。 |
| SM05 | 道具一覧は`bellTeamTools`（freeze済み）で、プロセスの中では変わらない。一覧が変わるのは本体の再起動だけで、SM03で届く。`notifications/tools/list_changed`を送る契機はプロセス内に無い。 |
| SM06 | 一覧のdigest（`SEAT_TOOLS_DIGEST`、道具一覧JSONのsha256）を`initialize`応答の`capabilities.experimental['ai.bellteam/tools.v1'].digest`に載せる。予備策B（executionが、digestの変わった席を待機中に休止・再開する）だけが読む。 |
| SM07 | 6時間要求の無いセッションは、次の`initialize`の時に閉じる。CLIは次の要求の404から初期化し直す。`handle.close()`は中継（応答が流れている途中のPOST）と全セッションを閉じる。 |
| SM08 | セッションが初期化時に持つのは、能力の広告（`ai.aiterm/handoff.v1`）だけ。道具の呼出しは、要求ごとに`toolsForSource`を呼び直し、その時の実行世代を選ぶ（[model-handoff](model-handoff.md) 要求ごとのMCP closure）。実行の世代が変わっても、同じセッションの次の`update_self`は新しい世代で受け付ける。呼出しの取消し信号（SDKの`fullExtra.signal`）はその呼出しの`toolsForSource(executionSource, {signal})`と道具の`context.signal`へ渡し、内部APIの`GET`だけを中断する（書き込みの`POST`/`PATCH`/`DELETE`には渡さない。時間切れは足さない。Stage-4 F46）。本体内の読み道具では、`recall_memory`と`search_knowledge`が取消し信号を記憶の窓口へ渡し（[記憶runner](../runtime/memory-process.md)が子を止める）、`lattice`は信号を道具handlerとfacadeの`run(params, {signal})`へ渡す。facadeは読みの`run`だけ`controller.request(method, params, {signal})`へ渡し、取り消した読みは不通の診断を出さず`AbortError`のまま返す。書き込みは取り消さない。工程表の子がCLIを止めるのはlattice部品の窓口が受ける。 |
| SM09 | 席の入口は、要求と結び付かない流れ（GETのSSE）を出さない。`/mcp`と`/mcp/call-bridge`のGETは、idの有無によらず405（`Allow: POST, DELETE`）で、通話ブリッジへも流さない。応答はPOSTの返りだけで届く。理由と実測は下の「本体の再起動をまたぐ席」。 |
| SM10 | 席の名札が決まった要求（`from`の解決を通った後。初期化・セッションのPOST・SM04のPOST・DELETE・通話ブリッジへの中継・SM03の404になるPOSTも含む）ごとに、名札の生の値（execution の知る session 名）→ `now()` ms を覚える。解決前（名札なし・展開前・台帳に無い、400/503）とGET（405、SM09）は覚えない。記憶だけで、本体の再起動で空になる（再起動の後に来た席だけが残る）。`createSeatMcp` の返す handle が `seen(sessionName) -> ms \| null`（同期、ほかの値なし）を持ち、親がそれを execution へ `ports.ingress.seatMcp.seen` として渡す（factory が `supportsSeatMcpSeen === true` の時だけ。古いengineは知らない port を拒む）。execution の使い道は [remote-seat](../execution/remote-seat.md)「経路が戻った後の再開」。 |
| SM11 | 通話ブリッジへの中継（`relayCallBridge`）は、合言葉を持たず、要求を本体専用の呼び出し元ソケット（`callers/bellteam-body`）で認証仲介の `http-stream`（項目 `http call-bridge-mcp-bellteam`）へ渡し、状態・許可した応答header・本文を流す。席の `Authorization` と名札は流さず、本体が名札 `X-Call-Bridge-Caller-Id` だけを付ける。断りは502 `CALL_BRIDGE_AUTH_FAILED`、届かない・混んでいるは502 `CALL_BRIDGE_UNREACHABLE`。正本は[usage flows](../usage/flows.md)「通話ブリッジの合言葉を設定に置かない」。 |

### 本体の再起動をまたぐ席（SM09、2026-11-13）

端末の席（リモート席）は、本体が再起動しても端末の上で動き続ける。本体が止まっている間、席のCLIから見た入口（端末側の転送口）は接続を断る。

```mermaid
stateDiagram-v2
  [*] --> Connected: initialize（POST）
  Connected --> Connected: POSTの道具呼出し
  Connected --> Outage: 本体停止（入口が接続を断る）
  Outage --> Outage: その間の呼出しは1回ずつ失敗で返る（道具は残る）
  Outage --> Stale: 新しい本体と転送口が戻る
  Stale --> Connected: 次のPOSTが404（SM03）→ CLIが初期化し直す
```

| 項目 | 契約 |
| --- | --- |
| 守るもの | 本体の再起動をまたいだ席が、手で起こし直さなくてもBellTeamと通話ブリッジの道具を使い続けられること。 |
| 流れを持たない理由 | 開いたままのGETの流れは本体と一緒に切れる。CLIは切れた接続のつなぎ直しを自分の回数で打ち切り（Claude Codeは5回、待ちの合計は約31秒）、その会話が終わるまでサーバーを失敗扱いにして道具を外す。本体の入れ替えは入口が1分前後止まるので、流れを持つ席は必ずこの状態に落ちた（2026-11-12 15:33Z ネオン、23:03Z アニス）。流れで送る通知はもともと無い（SM05）。 |
| 実測（Claude Code 2.1.323、対話、同じ入口の形） | 流れあり：140秒の停止の後、道具は会話から外れ、入口が戻っても要求は来ない。流れなし（405）：停止中の2回の呼出しは`ECONNREFUSED`で返り、入口が戻った後の呼出しは 404 → `initialize` → 成功。 |
| 退出 | 上の図のStale → Connected。席の側の操作も、executionの起こし直しも要らない。 |
| 残る窓 | 停止中の呼出しは失敗で返る（CLIが再試行を持たない道具は、席のAIがやり直す）。本版より前に流れを開いた席は、本版が入る再起動で一度だけ道具を失う（起こし直すか、席の入力欄で`/mcp reconnect all`）。 |

失敗の扱い：席の解決の失敗（400/503）は従来どおりセッションより前で返す。セッションは記憶だけに置き、保存しない。
shortcut: SM07の6時間は、席の数（数十）での記憶の上限が要らない値。席が数百を越えたら上限数を加える。

## Claudeの1st/2ndアカウント

[harness-accounts](../execution/harness-accounts.md)の公開HTTPを親が持つ。`GET /api/accounts` reads `execution.accounts.list()` and applies the [public accounts projection](#account-limit-reset). アカウントの選択は上限だけで決まり、好みのルールは無い（オーナー裁定 2026-11-09）。`POST /api/accounts/rules`は削除済みで、他の未知の経路と同じ404になる。accountsが無い本体と、`EXECUTION_REQUEST_INVALID`を返す古いengineは404で、端末は旧カードを出す。Bot項目（GET `/api/bots`、`/api/bots/:id`）の`account`は`transport.seatAccount(botId)`の値（席に無ければnull）で、対応の無い本体では項目ごと出さない。同じ規則で`seatLaunch`は`transport.seatLaunch(botId)`の値（端末の席の起動が始まらずに終わった時の`{code, action, terminalId, at}`、無ければnull。起動の成功で消える。契約は[remote-seat](../execution/remote-seat.md)「Launch notice for the Owner」）。どちらも`readSeatProjection`：methodが無い・`EXECUTION_REQUEST_INVALID`は項目なし、その他の失敗はnull、値はstructuredClone。一覧で削除中の項目はnull。GETの`seatLaunch.action`だけは呼び出し元の`Accept-Language`の言語で返す（usageの公開`localizeJsonText`、既定は日本語）。変更は既change stream `{topics:['bots']}`で端末が`/api/bots`を読み直す。`accounts`は同じ実体をusageServicesと予備HarnessAuthへも渡す（usageのprivate effect `auth.prepareAccount`）。台帳の変更は次節のSSE `settings`で知らせる。

## SSE topicの対応

既SSE `messages` は端末が知るtopicだけを流し、未知topicは`all:true`（全体再取得）になる。executionのアカウント台帳の変更（queue-streamの`topics:['accounts']`、[harness-accounts](../execution/harness-accounts.md)）は`settings`へ読み替え、設定カードだけを再取得させる。

## 一覧履歴の親集約

```mermaid
flowchart LR
  Bots[GET /api/bots] --> Recent[facade.recentViews / history.recentBatch一回]
  Recent --> History[同actor・options / 既history root]
  Full[既全件caller] --> Views[facade.timelineViews / 入力順の逐次取得]
  Rooms[GET /api/rooms] --> Refresh[rooms.refresh / 返値と実completion]
  Refresh --> RoomView[rooms.messageView / 各Roomを逐次取得]
  Views --> History
  RoomView --> History
  History --> Result[返値と元Promiseの実completionを待つ]
  Result --> Next[次の履歴へ / 全件・入力順を保持]
  RoomView --> Prepared[取得済みIndexを既sources第3引数へ]
  Prepared --> Cards[既recent・usageカード合成]
```

以前の一覧内Promise.allは9件以上で同時にmembers logical8へ新rootを予約し、一覧自身で受付拒否を起こせた。親集約だけを逐次化し、結果の射影で保持された元completionまで待って次を発行する。Mapの重複IDは既来どおり最後の値、Roomはrefresh後の一覧を捕捉して最後に現投影を再検査する。messageViewのない既readerではsourcesの既fallbackを維持する。新しい件数制限・再試行・容量変更・一括snapshot保証は加えない。

同actor/options identity・既認可・全件/順序/公開shape・元結果/実completionの拒否を保持し、失敗後の後続発行は止める。部分結果を成功へ変換しない。閉鎖/別要求の混雑は既拒否のまま。子writer/stream/channel/controller/members内部は不変で、facade内部の正本は[会話process](../conversation/process.md)、lease解放は[execution入場](../execution/members-admission.md)。Rootの2026-11-04裁定とN102明示許容により、この差分だけ親集約loopをintegrationが修理する。本番全503/MCP/初回unhealthyの単独原因や本番回復をこの局所反例から証明しない。

## 会話の初回ページと一覧の直近表示

```mermaid
flowchart LR
  Message[GET bots/rooms messages] --> Cards[親usageカードのsnapshot / IDと時刻だけ子へ]
  Cards --> Page[facade.messagePage / history.page]
  Page --> Child[N102の同snapshot索引 / 既timelinePage]
  Child --> Stream[既history stream / ページ又は直近列だけ]
  List[GET bots] --> Recent[facade.recentViews / history.recentBatch一回]
  Rooms[GET /api/rooms] --> RoomRecent[rooms.recentViews / history.recentRooms一回]
  RoomRecent --> Stream
  Recent --> Stream
  Stream --> Validate[N102閉DTO検証 / 元実completion待ち]
  Validate --> Restore[同snapshotカード参照を親本文へ復元]
  Restore --> HTTP[既webMessage / 秘密入力guide / 公開JSON]
  Export[既export・全件caller] --> Full[既list2 / 全件・既usage合成]
```

親は`history.page`へkind/id、URLから得たlimit/before/after文字列又はnull、Botのsecret/question二列又はRoomのsecret一列のid/atだけを渡す。本文は親が同snapshotで保持し、子が返したsource/indexを作者の閉DTO検証後に同位置へ戻す。子は履歴本文だけをsource:0で返す。既limit既定値・上限・小数・未知cursor・after全差分・同時刻順・has_more/remaining_beforeはN102が既timelinePageを使い保持する。guide取得の部分失敗も従来どおりカードを失わない。 a471-page-request-bound: cardsは親がページに入り得る分（各列の最後のlimit件。before/afterは基準時刻の前後）だけに絞り、絞って除いた各列の古い件数を入力`skipped`（cardsと同順の整数列、省略は全0）で渡す。子はskippedをremaining_beforeとhas_moreの判定に足す。基準時刻が分からない読み出しは従来どおり全件を渡す。詳細はmachine-stream.mdの「History pages of a long stream」。

`recentViews`は入力順・重複を含む子のrecentBatch列を検証し、Mapの最後の値と既TimelineIndexへ戻す。GET botsだけがこの窓口を優先し（GET /api/roomsはRoom用の`rooms.recentViews`／`history.recentRooms`を一回だけ呼び、Roomごとの全件逐次取得をしない）、usage合成、認可/read pin、await後の在席/pending再確認と公開shapeは既members handlerのまま。timelineViews/timelineViewとRoom一覧の全件契約、exportは保持する。page/recentBatchは元actual completionを保持して待ち、失敗を空pageへ変えない。子の接点・DTO・stream分類の正本はN102の[会話process](../conversation/process.md)、共通coalesceはruntimeの[module IPC](../runtime/module-ipc.md)を参照する。

## 実行失敗の診断接続

```mermaid
flowchart LR
  Execution["execution: 設定適用 / ターン追跡の失敗"] -->|"reportError: code/module/diagnostic_log"| Assembly["application-services: 共通診断へ接続"]
  Assembly --> Diagnostics["Diagnostics.record: 固定codeとmoduleを検証"]
  Diagnostics --> Store["logs/diagnostics.json: 原子的保存"]
  Store --> Admin["認証済みGET /api/admin/logs"]
  Admin --> BugHub["BugHub: 通常取込"]
```

executionは`SERVER_MODEL_CONFIGURATION_FAILED`（bots）と`SERVER_TURN_TRACKING_FAILED`（queue）を報告する。固定fieldの`bellteam.execution-failure.v1` JSONに対象・工程・許可した元code・存在する終了値・wait結果・適用outcome/effectを含め、本文・stack・stdout/stderr・環境値を渡さない。正常timeout/runningは報告しない。発生判定と診断失敗で元操作を変えない責任はexecution、code登録・保存・管理GETと同じサービス実体への接続（HTTP既定Administrationも含む）はintegration。executionの接続情報へ既存のintegration.diagnostics窓口を登録し、新しい公開APIや保存先は追加しない。

この接続の本番反映と中央への実取込は未実施。隔離された保存・管理GETの確認を、本番BugHub登録済みの証明にしない。

通常deployとcleanup結果保存の接続は[担当と保存契約](deploy-cleanup.md)へ。

## 型付きHTTP503の受動診断

```mermaid
flowchart LR
  HTTP["業務HTTP: 認証→control→members 名簿（Owner GETはreadCached、他はrefresh）→feature"] --> Error["http-errors: 型付き503を選択"]
  Error --> Hold{"BOT_UPDATE_HOLD?"}
  Hold -- "はい（設計どおりの保留。解除が自己脱出）: 記録しない" --> Response
  Hold -- "いいえ" --> Cut{"応答先の接続が既に無い？（本体の停止で切られた要求）"}
  Cut -- "はい: 誰にも届かない503なので記録しない" --> Response
  Cut -- "いいえ" --> Safe["大文字定数code（全module・control段階含む）/ HTTP段階 / 型route（/api/schedules含む）/ 時刻"]
  Fork["Conversation: readForkUnavailableDiagnostic(request)"] -->|"fork.ask 503 の安全な相関項目"| Safe
  Safe --> Writer["既Diagnostics.record / SERVER_HTTP_503"]
  Writer --> Saved["既private診断保存 / 管理GET / BugHub通常取込"]
  Error --> Response["既status・JSON応答"]
  Error --> Text["message: publicMessage → 共通code文表 → error.message"] --> Response
```

早期returnしていた型付き503だけを既writerへ記録する。ただし`BOT_UPDATE_HOLD`（本体入れ替え中の設計どおりの保留。update-hold.md H2、`effect: not_started`、解除が自己脱出）は障害ではないので記録しない（応答の503とJSONは変えない。BugHub ef83d4ee、Tronny ruling a444m）。他の型付き503は従来どおり記録する。本体の停止（closeAllConnections）で接続を切られた要求が、停止中に閉じた会話子などへ当たって503を選んだ場合は、応答先の接続（`response.destroyed`又は`request.socket.destroyed`）が既に無く、誰にも届かないので記録しない（BugHub ef83d4ee、停止の窓。生きた接続への同じcodeは従来どおり記録する）。任意のerror.message/stack/header/body/queryや対象IDは記録せず、未知codeはunknown、routeは固定型又は`/api/other`。HTTP段階はhandlerの進行位置で、members内部の失敗phaseではない。親拒否分類・live数・失敗phaseを同一判定へ結び付ける既公開口が無いためunknown/nullを保持し、catch直後のcapture/snapshotから補完しない。既集約はSERVER_HTTP_503/serverの1行でcountと最新診断を保持し、旧500/Apple診断の集約・状態を変えない。診断保存失敗は固定文だけをstderrへ残し元HTTP応答を返す。認可・既入場上限・既処理・status/JSON・再送方針は不変。自然再発や実席probeは検証条件にしない。更新用ソケット（`/run/bellteam-updater/update.sock`、`/run/bellteam-container-updater/update.sock`）の`UNREADABLE`のうち理由`ENOENT`は、本体入れ替え直後にmodule-installerがソケットを作り直すまでの設計どおりの窓なので、503は返すがSERVER_HTTP_503として記録せず、1行をstderrへ出す（ef83d4ee）。container-updater（`/run/bellteam-container-updater/update.sock`）は本体入れ替え中に自分を再起動して開いた接続を閉じるため、そのソケットの理由`CONNECTION_CLOSED`も同じ窓として記録しない（ef83d4ee 6回目）。host側ソケットや他の理由・pathは従来どおり記録する。クライアントが本文を送る途中で切った`ECONNRESET aborted`は応答先がもう無いので、500にも記録にもしない（401cb849）。

**Answer before record (bug-95bbb8b629ab-r12).** For a typed error answered with 503, `respondHttpError` sends the response first and then awaits `diagnostics.record()`. The response carries nothing from the report, so the client no longer waits for the diagnostics child and its file write (126 ms per queued report at 2026-12-31 10:24 JST, after the stall). `response_selected_at` is unchanged; a failed record still writes one stderr line. The 500 path keeps record-then-answer because its headers come from the report. Limit: a Body stop between the answer and the save loses that record.

| State \ event | answer written | record saved | record fails | Body stops |
| --- | --- | --- | --- | --- |
| selected 503 | recording | — | — | nothing sent, nothing saved |
| recording | — | done | done (stderr line) | answered; record lost |

**`GET /api/rooms` stays a fresh read (decided in the same design).** The fresh read is deliberate (PR287 pin). With the module IPC acknowledgement timer removed ([module-ipc](../runtime/module-ipc.md) "Body stall"), a Body stall no longer turns it into 503, and serving it from `readCached` would not have saved `GET /api/bots` in the same seconds.

For a recorded fork 503, Integration reads the [Conversation marker](../conversation/fork-inquiry.md) from the same HTTP request and copies `request_id`, `fork_target_kind`, `fork_failure_stage`, and `fork_cause_code` into the existing structured diagnostic. The server-generated UUID joins it to the Conversation stderr record. The shared diagnostic contains the target classification and excludes the raw Bot ID, delivery ID, and request values. The marker is independent of response generation and diagnostic eligibility.

遅い要求と途中で切られた要求（t20、BugHub 44906d23/4783ee40/c882af7b）：公開入口の`/api/`要求のうち、60秒以上かかったもの（応答を返し終えた遅い要求も、60秒以上待った相手が応答前に切ったものも）を`SERVER_HTTP_SLOW_OR_ABORTED`（schema `bellteam.http-slow.v1`）として既Diagnosticsへ記録する（`recordSlowOrAborted`、src/http-request-log.mjs）。項目はmethod・route型（`httpRouteType`、503と共通。IDやqueryは残さない）・開始時刻・所要時間・応答headerを送ったか・応答を返し終えたか・status。`/api/events`とtext/event-streamの応答は閉じて終わるので記録しない（content-typeは`setHeader`でも`writeHead(status, {headers})`でも読む。8c6fded6：`writeHead`で開く他のSSEが`/api/other`として1942回記録されていた）。内部入口（席）は対象外。60秒に満たないうちに相手が切った要求は記録しない（a419、8c6fded6：読む担当がおらず、BugHubの案件を「遅い」だけでなく短い切断でも再開させていた）。その切断は既存の本体ログ行（BellTeam read/write の `aborted Nms`、pathつき）に残り、それはそのまま。route型は本体の固定のroute系列（`/api/updates/*`、`/api/message-files/*`など。IDやqueryは含まない。表にない経路は従来どおり`/api/other`）まで細かくし、応答のcontent-type（型名だけ。`writeHead`のheaderも読む）も1項目`response_content_type`として残す（8c6fded6：全部`/api/other`だったため、60秒の要求がどの経路か読めなかった）。fingerprintは符号とmoduleだけなので案件の分かれ方は変わらない。

型付きエラーの応答messageは、`publicMessage`が無ければ`http-errors`の共通code文表を引く。module IPCは文を運ばず（`Error(code)`とstatusだけ）、親の表が利用者向けの日本語を戻す。IPC payloadは広げない。表の行：`HARNESS_AUTH_ACCOUNTS_UNAVAILABLE`→「アカウントの保存場所を用意できませんでした。少し待ってから、もう一度お試しください。」（usageのaccounts.prepare失敗の正規化、2026-11-08 F-ACCT）。同じcodeは子process経由でも同一process経由でも同じ文になる。

## Member-list HTTP diagnostic correlation

```mermaid
flowchart LR
  Client["Public GET /api/bots"] --> Entry["Body HTTP entry: server-made UUID and admission time"]
  Identity["Body distribution identity + ready Members/Execution controller snapshots"] --> Entry
  Entry --> Features["Authorization and normal Members read"]
  Features --> Catch["Existing 500 handler: HTTP stage + typed SDK close when present"]
  Catch --> Record["Existing Diagnostics.record / SERVER_HTTP_500"] --> Admin["Existing admin read / BugHub"]
  Catch --> Reply["Existing 500 status/body and diagnostic headers + request ID"]
  Entry --> Timings["Per-request timer: authorization and writeHead"]
  Features -->|Members measure callback: profiles.read, runningBots, recentViews, timeline| Timings
  Timings -->|Response close: freeze the stage snapshot| Slow["Existing Diagnostics.record / SERVER_HTTP_SLOW_OR_ABORTED"]
  Slow --> Admin
```

The diagnostic captures only immutable Body source and available Members/Execution version and origin at request entry. A running standalone module is named by its verified archive digest, a built-in by its Body source; a missing identity stays unknown. The separately recorded HTTP handler stage is distinct from the MCP phase and does not affect diagnostic grouping. SDK `ConnectionClosed` is reported as the fixed `MCP_CONNECTION_CLOSED` code. The server-generated request ID joins the response, existing Body error line and stored record. No client header, approval or input text is used for the new fields. Actual child-process exit status, signal and the failing connection's Aiterm version are unavailable at this port and are not inferred from current host selection. The existing response and retry behavior are retained.

The public `GET /api/bots` slow or aborted record reuses the same server-generated `request_id`. Integration times authorization and `writeHead` and supplies Members an optional `measure(stage, run)` callback for the roster stages. At close, `roster_stages` contains each entered stage's `started_after_ms`, `elapsed_ms`, and `completed` flag. Active stages use elapsed time at close. `runningBots` and `recentViews` retain their independent timings. A stage absent from the snapshot had not begun at close. The existing 60-second threshold and diagnostic grouping apply. The timer records the fixed stage names and timing values only.

型付き503の`error.code`は、大文字・数字・`_`だけの定数（`/^[A-Z][A-Z0-9_]{2,63}$/`）ならそのまま保存し、それ以外はunknownとする（2026-11-08、BugHub ef83d4ee）。旧allowlistはmembers IPCの符号だけで、control段階（更新・初期設定・認証・利用設定module・Web/通知公開）や他moduleのIPC符号（`USAGE_NOT_ACCEPTED`等）が全てunknown・route `/api/other`に潰れ、担当を特定できなかった。codeは製品内の固定符号で、本文・入力値・IDを含まない。routeの型・message/stack/query非記録・status/JSON応答は不変。

GET `/api/schedules`の型付き503も固定routeのまま保存する。queryや任意pathは残さず、未登録routeは`/api/other`を保つ。既HTTP→Diagnostics保存/reloadの局所確認に同routeを含める。これは診断分類の修理であり、予定取得503の原因特定や回復を示さない。

## 本番更新入口の旧profile保存

```mermaid
flowchart LR
  Deploy["integration: scripts/deploy.sh"] --> Inspect["実旧CID・Compose・readonly profileを照合"]
  Inspect --> Read["既server UID1001:GID1001でstat/cat"]
  Read --> Saved["旧normal/profileをprivate保存世代へ固定"]
  Saved --> Installer["runtime: 既installerへ旧normalを引渡し"]
```

更新前の旧profileはmode444又は644の同じreadonly bindの公開fileだけを読む。Host上の元fileのmodeやmountを変更せず、保存世代に読取可能な644のコピーを固定する。normalはbellteam一serviceのまま検証し、同梱backendは別固定modelとして既public installerへ寿命管理を委譲する。Docker execが継承する本体の鍵環境を席UID1000のprocessへ渡さないため、既本体serverのUID/GIDを明示する。旧CID・開始時刻・Compose hash・profile mount/保存modeの照合は維持し、保存後にmainを取り込む。runtime内部の移行・復旧・停止条件は変更しない。範囲はこの非定期deploy入口の2読取で、Host全体の監査や過去の漏出有無を断定しない。

## 応答不明のMCP要求文脈

```mermaid
flowchart LR
  Client["execution: Clientのconnect/call失敗"] --> Context["execution.mcpRequestContext
固定tool/phaseを検証、frozen例外も保持"]
  Context --> Http["integration: diagnosticRequestContext
mcp_request補助JSONのみ追加"]
  Http --> Store["既Diagnostics.record / 保存 / 管理GET"]
```

`src/mcp-request-context.mjs:mcpRequestContext(error)`から返る安全な新objectだけを保存する。phaseはconnect/call、toolは実行担当が列挙した正規名、call失敗だけoutcome=unknown。本文・args・meta・自由message・IDは含めず、不正/未知metadataはnullとして省略する。既failure_stageの判定、HTTP返却、診断集約キーは変えない。Client/Transportの再送判断やWeakMap保持はexecutionが所有し、共通writerは例外propertyを直接読まない。元の過去診断の欠測を後付けせず、補助情報から本文未送信や成功を推測しない。

## 共通Update状態と受付（段階接続）

`update-center`が現在のWeb受付/通知controller一実体から稼働情報を合成し、正式catalogと耐久更新executorの供給を区別する。厳密JSON schema/null/有限例は`src/update-center-contract.mjs`を正本とする。Owner用GET `/api/updates`、POST `/api/updates/plans`、POST `/api/updates/operations`、GET `/api/updates/operations/:requestId`を既認証/HTTPへ登録し、内部Bot HTTPは403。未供給catalogはpublished:null、耐久executor未供給はcapability:false/plans:[]/操作503を返す。メモリだけの受付を永続acceptedへ見せ替えない。実行部品（runtime-*）の行・job・計画/操作は`?runtime=1`の読取にだけ返し、既公開Web/Appleと既SSEには出さない（[runtime正本](../runtime/runtime-updates.md#inventory-plan-and-start-slice-d)）。

```mermaid
flowchart LR
  Owner[Owner認証] --> API[共通Update HTTP]
  API --> State[update-center: 現在版と供給状態]
  State --> Gateway[既Web controller]
  State --> Push[既通知 controller]
  Catalog[distribution: 正式catalog provider 未供給] -.-> State
  Worker[runtime: 耐久Host受付とledger 未供給] -.-> API
  State --> Events[既SSE messages / type updates]
  Events --> UI[Web: GETで状態再同期]
```

container以外の機能を停止する副作用はGETにない。各moduleの個別更新未対応は理由付きで返す。公開版や稼働source不明を架空versionで埋めず、通知providerの利用不可と版採用を分ける。既moduleの更新窓口からは同じUpdate変更通知を発行する。正式providerとHost設置の実受入が残り、この段階を全体更新完成とはしない。

## 通知processの共通接続（実装中）

通知内部はusage、起動・交換・排他はruntime、署名資材はdistributionを正本とする。共通assemblyはruntimeの`createNotificationsProcess`とusage facadeを各一実体だけ生成し、親の旧PushNotifications writerを作らない。診断は既Diagnostics一writerへ接続し、子の終了まで応答窓口を残す。親のbots/環境/会話やカードの本文は子へ渡さない。

```mermaid
flowchart LR
  Owner[既Owner認証] --> HTTP[GET/POST notifications-release]
  HTTP --> Controller[runtime: 同じnotifications controller]
  Assembly[application-services: 一実体を組立て] --> Controller
  Assembly --> Facade[usage: DTO射影・同期callback失敗分離]
  Facade --> Controller
  Controller --> Child[usage: 通知専用process / 唯一writer]
  Child --> Diagnostic[通知専用の許可report]
  Diagnostic --> Writer[integration: 既Diagnostics writer]
  Internal[内部HTTP/MCP] --> Denied[403]
```

公開GETはcontrollerのsnapshot（採用版/更新結果/通知利用可否）をそのまま返す。POSTはSHA64又はimage内の既知版を表す固定literal `builtin` のversionIdだけを受け、reserveで重複/設定適用中を409・停止中を503とし、202応答finish後にstartする。finish前断線はcancelし、acceptedを交換成功へ読み替えない。固定資材配置や任意path/UID/commandをHTTPから受けない。通知だけの交換・失敗から親runtime.close/transport.closeへ到達せず、本文を再送しない。

公開schemaと保存責任はRootの通知契約v1に従う。独立UIDのOS隔離や実AI保持はこの共通接続から成立しない。直接確認は認証/内部403/入力400/二重409/202finishと断線/GET結果、共有factoryと診断接続に絞る。

## 公開Web受付の二プロセス化（初回差分）

```mermaid
flowchart LR
  Browser[Web / Apple / Windows] --> Gateway[別Node process: 公開TCP受付・Web資材]
  Gateway -->|HTTP bytes + x-bellteam-peer / 非公開Unix socket| HTTP[業務process: 既HTTP認証・機能handler]
  Gateway -->|資材取得前のsession認証| HTTP
  Seat[Bot MCP / 内部API :4181] --> Internal[業務process: 既内部HTTP/MCP]
  HTTP --> Services[同じservice・writer・実行job]
  Internal --> Services
  Services --> Native[Aiterm stdio / native AI]
  Assembly[application-runtime: 組立て・明示start/close] --> Gateway
  Assembly --> HTTP
  Gateway -. 終了・異常終了は受付接続だけ .-> Disconnected[公開接続断 / 自動再送なし]
  Assembly -->|IPC asset-version 新版key/root → ack| Gateway
  Browser --> Next[交換中の新受付子: 同portへreusePort・旧版資材もassetCatalogで持つ]
  Next -->|ready.probePortへのGET /合格と採用記録の後| OldClose[旧受付子へclose]
  OldClose -.-> Disconnected
```

初回は公開Web/APIのnetwork受付と静的資材を別processへ移す。機能handlerと認証判断、内部MCP/HTTP、SSEのwatch、全writer/実行job/Aiterm接続は既業務processへ残す。全API業務の独立更新や内部MCP受付の分離を完了したとは扱わない。

`application-runtime`はprivate0700の一時directoryでUnix socketを作り、同じUIDの受付子を起動する。子へ渡すのはsocket/port/固定appRootに由来する引数だけで、親の環境・FD3/4・IPC以外の参照を渡さない。UID1000の席はsocketへ直接接続できない。初回は同UID1001内の寿命分離で、業務間の権限分離ではない。supervisor/server-start/installerの変更はこの差分に含めない。

公開method/path/query/body、Host/認証header、status/業務headerとJSON bytesを既handlerへ渡す。接続固有headerだけ除く。相手名（SEC-049、usage契約）：受付は利用者が送った`x-bellteam-peer`・`x-bellteam-peer-uid`を捨て、`x-bellteam-peer`に接続の相手address、相手がこのコンテナ内のsocket（同network namespaceの`/proc/net/tcp`に載る。受付はIPv4だけ）なら`x-bellteam-peer-uid`にそのUIDを付ける（読めない・曖昧は`unknown`）。接続ごとに一度だけ読む。Owner判定は業務process（usage `authMode`）が持つ。Web資材は既web.assets公開登録とstaticFileを再利用し、既session認証成功後だけ子の固定資材から配信する。staticFileが資材を返す成功応答（200）は`X-Frame-Options: DENY`と`Content-Security-Policy: frame-ancestors 'none'`を付け、他サイトの枠内表示を断る（a119。アプリのログイン画面は枠ではなく最上位で開く）。新しい公開API/ID/queue/再試行を追加しない。

SSEは業務側からstreamで中継。受付停止時はSSE接続を切断し、正常EOFへ変換しない。更新後は既Webの再接続・履歴GETへ戻る。受付済み操作は接続断で再発行せず、返却前断線は結果不明のまま。非stream要求は通常終了でdrainする。5秒以内に受付子が終了しなければ、その子だけをSIGKILLし、stdioの回収後にGATEWAY_DRAIN_TIMEOUTを返す。業務側の実行jobは取消さない。親全体closeはこの失敗も集めて後続資源の終了を続ける。子の異常終了は自動で業務closeへ接続しない。

受付子の交換は重ねて行う（BugHub 95eef79b、Owner 2026-11-08「部品交換は呼び手に見せない」）。受付子は公開portを`reusePort: true`（Linux SO_REUSEPORT）でlistenするので、新子は旧子の横で同じportへbindできる。並ぶ間はどちらの子にも要求が届くので、両方が双方の資材版を解決する：親は新子を起こす前に旧子へIPC `{type:'asset-version', version, root}`（新版のkeyと準備済みroot）を送り、旧子は起動時の旧版と同じく`<root>/web/assets.mjs`を読んで、要求ごとに引く版表へ足し、`asset-version-ack`を返す。新子は旧版を既存のassetCatalog引数で起動時から持つ。内蔵版のkeyは子ではなく親が決めて渡すので、旧子に先に知らせられる。親はこの応答を5秒待つ。応答が無い・error・IPCが無い旧子は版を共有できない子として、下の従来の順で交換する。親は新子を起こしてready確認と採用記録を済ませてから、旧子へcloseを送る。公開portに受け手のいない瞬間は無く、新旧どちらのページの`?v=`資材もどちらの子で404にならない。旧子に開いていたSSE・要求は上の通り切断/drainされ、呼び手は再接続して新子へ着く。ready確認は新子だけに宛てる：新子は公開portのlisten成功後、`127.0.0.1`の一時portを一つ開いて`ready.probePort`で知らせ、そこへ来た一接続を同じHTTP serverへ渡してからその一時portを閉じる。親は `GET /healthz` をこのportに送り、新子からBodyのUnix socketまでの転送を確認する。認証の初期化は受付開始後に行うため、この確認は利用者セッションに依存しない。公開portで旧子が答えても新子の合否にならない。新子が起動・ready・`GET /healthz`・採用記録のどこで失敗しても新子だけを回収し、旧子は止めずに配り続ける（戻しの再起動も、lifecycle回収も無い）。意図して止めた旧子・捨てた新子は異常終了として数えない。親closeは存在する全受付子（交換中は二つ）を止める。採用記録を書いている間に新子が終了していたら、親は新子を採用せず旧子を止めない。採用記録を旧子の版へ書き戻し、交換は失敗として返す（受け手のいない成功は作らない）。旧子か新子のどちらかがSO_REUSEPORT無しでbindしている（この変更より前の受付子、本番で最初の交換の旧子、古い版への戻し）と新子のbindがEADDRINUSEで終わる。親はこれを子のstderrで見分け、従来の順（旧子停止→新子起動、失敗時は前版へ戻す）で交換を完了する。この場合と資材版を共有できない旧子の場合だけ短い空白が残る（共有できない旧子は応答待ちの5秒も加わる）。運び手は親の順序・資材版の通知がBODY、listen指定・`probePort`・`asset-version`受付がWEB-GATEWAYで、空白が消えるのは両方が稼働した後の交換から。

他サイトからの書き込み（a115、CSRF）：業務processの公開入口は認証の後、GET/HEAD/OPTIONS以外で`Sec-Fetch-Site`が`same-origin`/`none`以外、または`Origin`付きで`text/plain`・`multipart/form-data`・`application/x-www-form-urlencoded`の要求を403 `CROSS_SITE_REQUEST_FORBIDDEN`で断る（`crossSiteWrite`、src/http-response.mjs）。自前のWeb画面・アプリ・席はJSONか本文なしで、この印を付けない。`Sec-Fetch-Site`の無い古いブラウザ（Safari 16.4未満）向けに、`Origin`が要求自身のHostとも設定済み公開URLとも違う書き込みは本文なしでも断る（a128。`null`や壊れたOriginも他サイト扱い）。内部入口は対象外。

全体closeだけが受付子→既loop/HTTP/features/transportの終了を持つ。受付子のclose/startは業務graphの再生成を伴わない。起動・自動回収では受付子を二重起動せず、終了を確認して次を起動する。版交換だけは上の重ねた交換で新旧二つが一時的に並ぶ。子起動失敗・port競合は元例外を返し、実行中業務を停止しない。独立配布物の署名/配置/版切替と実席保持は後続工程で、このsource分離の成功へ補完しない。

影響範囲：application-runtimeと新HTTP gateway/entry/process、application-runtime直接試験とgateway process直接試験。HTTP handler、MCP schema、service、writer、各担当内部と保存形式は変更しない。packagerはsrc/web全体を収録するため新fileの個別追加不要。app factoryの既server戻り値は非公開listenerとなり、公開addressはgatewayが返すため、その唯一の直接callerである試験を合わせる。現行公開HTTP/MCPの利用者にはaddress形式を露出しない。

## Public device-role port

The [Usage device-role port](../usage/device-roles.md) runs in the body. The public gateway forwards its existing `/api/` traffic to the parent HTTP listener. `createApplicationRuntime` supplies the handler to the public listener only. `createBellTeamServer` dispatches the `/api/device-roles` namespace before ordinary body authorization. The Usage handler passes the original signed request to the library. The internal listener and adjacent public namespaces use their normal authentication and dispatch.

```mermaid
flowchart LR
  GW[Existing public gateway] --> Public[Public body HTTP]
  Public -->|Device-role namespace| Roles[Usage device-role port]
  Public -->|Other requests| Auth[Existing body authorization]
  Seat[Internal seat HTTP] --> Internal[Existing seat dispatch]
```

## Web受付の固定版切替（親接続）

Owner向け既認証のGET/POST `/api/web-gateway-release`はversionIdのSHA64又は固定literal `builtin`を受ける。内部HTTP/MCPは403、同時要求は409、応答finish後だけ同gateway.replaceを開始し、finish前断線はnot_started。受付202を交換成功へ置き換えず、GETの実結果を使う。この既個別入口のメモリ受付と、共通Updateの耐久plan/start/get/UUIDは別に保持する。

```mermaid
flowchart LR
  Owner[既Owner認証] --> Control[Web固有reserve / completion]
  Ledger[共通耐久plan/start/get] --> Adapter[Web固有update adapter]
  Control --> Process[同gateway process]
  Adapter --> Process
  Process --> Runtime[runtimeの公開reader / 同port・OS終端]
  Process --> Web[Web固有builtin選択 / 実資材版]
```

source確認と共通登録は下の[親接点](#web受付の既知内蔵版への戻し)、builtinの選択/採用null/予約と固有adapterは[Web正本](../web/gateway-builtin.md)、署名descriptor/root配置・子起動停止/close-drain/同port交換は[runtime正本](../runtime/web-gateway-release.md)へ辿る。親は固定appRootと既prepareGatewayReleaseを使い、HTTP bodyへ任意path/command/UIDを追加しない。業務writer/job/native/親は対象module交換のために停止せず、初回親imageの導入や本番操作は別の既条件を保持する。

## 実装所有の境界（2026-11-03）

共通入口の認可・承認原本/profileと観測の接続・assembly、既契約内の通常main統合はモリーが持つ。公開契約の用途制限と裁定、全体設計・本番はRootが持つ。公開受付の`src/http-gateway.mjs`・`http-gateway-entry.mjs`・`http-gateway-process.mjs`と固有update adapterはWeb（アドミ）、`web-gateway-control.mjs`は共通入口が所有し、子の再起動とreadyの共通部品はruntimeのport越しに使う。OLRW固定root記録writer/有限watch/取消/OS observerはruntime（エピネル）の実装所有。Root候補1775fa5とruntime所有移管19fad7fの既成功証跡を引き継ぎ、未採用候補のsourceや実供給・実権限はこの移管から成立しない。

## Host Update adapterの接続

共通Updateはruntimeの固定Unix client一実体から正式catalogの選択とcurrent/previous requestIdを読み、既Owner認証と厳密schemaの後で同じHost plan/start/getへ委譲する。共通publicplan（current/target/期限/影響）はHost plan作成後にstate/update-plansへfsyncして保存し、停止後の同ID結果に結ぶ。Host ledgerの代わりに成功や202を作らず、結果不明を再発行しない。catalogの署名受入/期限とpublication feedの確認状態は別fieldで返す。未供給/未設置は既null/false/503。独立moduleの耐久executorと全体step計画が未供給ならそれぞれ理由付き無効を維持する。

```mermaid
flowchart LR
  Owner[Owner HTTP] --> Common[共通Update schema/本人確認]
  Common --> Plans[public plan fsync保存 / 同ID読取]
  Common --> Host[runtime固定Unix client一実体]
  Host --> Catalog[root正式選択/鮮度/失効/publication]
  Host --> Ledger[root plan/requestId/worker]
  Ledger --> Common
  Common --> SSE[既updates通知 / GET再取得]
```

### Module inventory truth and plan refusal reason (Z-a3, 2026-11-07)

Saved evidence: inventory advertised `notifications.capability.supported=true` while the single `POST /api/updates/plans` returned 503 `HOST_MODULE_INSTALL_UNAVAILABLE`. Source contact in the common parent at `13ae9e89`: `snapshot()` in `src/update-module-executor.mjs` projected module capability from ledger state only (not current, not closed/fault/active/blocked Host), never reading the Host module installer, while `prepareStep(planning)` read `moduleHost.moduleInstallCapabilities()` only for an unplaced archive and replaced any `supported:false` reason with `HOST_MODULE_INSTALL_UNAVAILABLE`. The runtime client's own reason (for example `HOST_MODULE_SOURCE_CHANGED` when the Host installer source differs from `/app/distribution.json`) was therefore unobservable through the public plan.

Repair within the existing public schema: the plan refusal keeps the Host capability reason as the 503 error code when it is a bounded code, else `HOST_MODULE_INSTALL_UNAVAILABLE`; `snapshot()` reads the Host module-install capability once per inventory only when at least one module component would otherwise be offered, and projects `{supported:false, reason}` onto those components so the notice does not say ready for a plan the Host will refuse. Current, closed, busy and faulted projections are unchanged, and no new field, state owner or retry is added. Known limit: an archive already placed by an earlier install step could still plan without the Host; the plan remains the final arbiter. The runtime client keeps bounded acquisition/read failure reasons on its side (runtime canonical).

```mermaid
flowchart LR
  Inv[GET /api/updates snapshot] --> Cap[moduleHost.moduleInstallCapabilities 一回]
  Cap -->|supported:false reason| Proj[module capability false + Host reason]
  Cap -->|supported:true| Ready[capability true / notice ready]
  Plan[POST /api/updates/plans] --> Prep[prepareStep ENOENT → 同capability]
  Prep -->|false| Err[503 error = Host reason]
```

本段階ではcontainer個別plan/start/getだけがHost durable受付へ接続する。全体step計画と独立moduleの耐久操作ledgerはまだ未接続で、scope=allと各moduleの共通実行は理由付き503/無効を維持する。既個別module APIのcontrollerは複製しない。publicplanはHostのcurrent/target/期限をそのまま保存し、再構築した共通serviceでも同requestId結果へ結ぶ。publication.catalogは検証済catalogの識別/期限、publication.checkは直近feed確認であり、取得失敗を更新無しへ変えない。

## membersの親Owner権限と初回画像gate（結合候補）

```mermaid
flowchart LR
  HTTP[公開HTTP既認証成功] --> Capture[親一実体のmethod限定opaque authorization]
  Capture --> Context[共通handler第4引数 context]
  Context --> Owner[Owner/rules公開操作第2引数]
  Capture --> Verify[同一親authorizeOwner / identityとmethod照合]
  Verify --> Channel[runtime channelがownerWrite booleanだけ注入]
  Internal[内部HTTP / 通常MCP / 外部body] --> NoGrant[authority生成なし]
  Response[要求終端/失敗] --> Revoke[親opaque権限を失効]
  Assets[同parent assets生成 / removals読取開始] --> Restore[assets.initialize完了]
  Restore --> Guide[onboarding初期化 / conversation初期化]
```

Owner権限は公開HTTPの既authorize成功後だけ、PATCH ownerとPUT user-rulesの許可methodへ束縛して捕捉する。親WeakMapのobject同一性で検証し、body/actor/owner自己申告・別object・別methodを拒否する。要求終了時は失効する。既Owner/rules公開操作へcontextを渡すが、grant/bearerは子へ送らない。初期専用grant空/unknownで専用proxyだけをfail closedとし、Owner HTTPは同controllerへ接続する。既internal互換callerは権限objectを得ない。

初回画像gate復元のPromiseをonboarding.initializeより前に待つ。親assetsは一度だけ構築し、module交換では再生成しない。N102の初回読取失敗を空一覧へ変換しない。Kiroのtransport.membersAdmissionは同じ親controllerへ注入する公開口で、既session/fast/onboarding contextを保持する。Host Update client一実体とpublicplan保存の接続も保持する。

## members投影の原子的採用（結合候補）

`GET /api/bots` uses the facade's default metadata snapshot and emits four avatar version fields and all four avatar keys as empty strings for required-string client decoders; image bodies are never sent. `?avatar=omit` remains accepted as a no-op; no query enables inline images. A legacy child missing version fields still uses the existing full-profile fallback internally, but HTTP discards its image bodies. The exact list/single-profile contract and body activation boundary are canonical in [members profiles](../members/profiles.md#default-list-snapshot). `clientListingState` still supplies active/pending/absent for the final membership recheck, and authorization keeps fresh `readMember`.

```mermaid
flowchart LR
  Channel[runtime: initialize又はlive leaseを検証] --> Projection[members-projection.accept / 作者DTO検証]
  Start[snapshot-start / generation+revision] --> Staging[未公開Mapへ一件ずつ蓄積]
  Projection --> Staging
  Staging --> End[snapshot-end 同generation/revision]
  End --> Swap[全件Mapを原子的採用]
  Swap --> Event[onChange / SSE再取得通知へ]
  Cut[途中切断/不正/未供給] --> Stale[旧採用Mapと旧generation/revisionをstale保持]
```

親投影は`createMembersProjection`の一実体。beginで次generationを固定するが表示中の旧generation/revisionは採用まで変更しない。画像本文・重複ID・異世代・revision不一致・再送を拒否し、件数の新上限は作らない。get/values/snapshotはcopyを返しcaller変更で正本を変えない。contextのinitialize/live lease・相関の実検証はruntime channelの公開責任であり、投影helperだけを本人確認に使わない。onChangeは全件採用後、世代・可用性・metadata内容が変わった場合だけ呼ぶ。同じ内容のrevision更新は通知せず、SSE→GET→snapshotの読取ループを作らない。controller/facade/SSEへ接続済みで、実交換の実物受入は別工程。

## members facade：fresh readと旧lease callback（結合候補）

```mermaid
flowchart LR
  Ingress[新HTTP/MCP・明示操作] --> Gate[同MembersAdmission.withLease]
  Old[既lease付きrefresh/startup] --> Existing[assertLease / 新root0]
  Gate --> Request[同controller request / 閉DTO]
  Existing --> Request
  Save[session/fast保存 callback] --> Assert[同live lease必須 / 新入場0]
  Assert --> Callback[同controller callback]
  Request --> Result[作者result validator / 不正はunknown]
  Callback --> Result
  Seat[席名札 botId または botId-1st/2nd-base36] --> Fresh
  Fresh[席MCP/transport requireMember] --> Read[profile.readをawait / 503と確認済404を区別]
  Read --> Request
  Display[会話既受付の表示名] --> Projection[旧名簿stale投影を維持]
```

`createMembersFacade({request,callback,admission,projection})`は親の同controller/channelを注入する。refreshは同leaseでfresh profiles.readのACK付き全件snapshotと小さいrevisionを受け、同generation/確定revision以上の投影を採用する。`listForClient` defaults to that metadata snapshot; only its internal legacy fallback restores full profiles with sequential `profile.read(includeDeleting:true)`. 認可readMemberはactiveだけのprofile.readを使う。get/has/valuesは表示投影で認可ではない。既context.membersLeaseは新入場もfinish追加もせず、context無しだけ所有leaseを実終端でfinish要請する。channelが送信前登録する実completionはcaller unknown後もliveに残り、再送せず旧callbackを終端まで通す。session/fast保存はcallback専用、lease無し/偽object/終了済みを拒否する。

Owner/rules更新ではcapturedAuthorizationを同channelへ渡し、子に値は送らない。未公開profile.remove/run/prepareResumeを推測で公開しない。通常bootstrapの初回移行後、application-servicesは同controllerをfeatures前にstartして全callerへ一facadeを渡す。初回bootstrapの旧BotRegistry/OwnerProfile/UserRulesは以後参照せず、専用Owner MCPもwriterを作らない。実物の独立交換受入は配布工程で確認する。

席MCP入口はreadMemberがある場合にfresh本人確認をawaitし、503を未登録400へ丸めない。名札の候補は名札そのもの、次にアカウント席名`<botId>-(1st|2nd)-<base36>`（base36は`[a-z0-9]+`、slotはexecutionのACCOUNT_SLOTS、名前の形はexecutionのharness-accountsが所有）の後ろ2区切りを外したBot ID。他の後ろ付き名（席が起こした子など）は未解決のままの順で、最初に確認済みmemberのものを席Botとする。候補の503は丸めず投げ、確認済404だけ次の候補へ進む。seatExecutionSourceは本物のAiterm session名（後ろ付き）をsourceSession/launch.session_idに保つ。Map型の既builtinは既本人確認を保つ。HTTP上限16MiB/席MCP4MiBは変更しない。assembly requireMemberもfresh結果を取得し表示投影を本人性の代用にしない。

## 予定claimの共通組立て（結合候補）

```mermaid
flowchart LR
  Scheduler[同parent BotScheduler] --> Gate[同transport.membersAdmission]
  Scheduler --> Global[aiControl.admit: 全体停止epoch捕捉]
  Gate --> Read[facade fresh refresh/list / 同lease]
  Read --> Claim[唯一writer claimDue / tuple照合・保存]
  Claim --> Snapshot[消化前の最新snapshot]
  Snapshot --> Check[全体停止を発行前再検査]
  Check --> Send[既messenger第2optionsに同lease]
  Send --> Refresh[配送fresh read / 同lease]
```

application-servicesはschedulerへ同transport.membersAdmissionとadmitWork:()=>aiControl.admit()を明示注入する。Bot claim/skipはfacadeでownerKind bot/ownerIdへ写像し同contextを転送、Roomは同parent writerへ渡す。claim後の全体停止は発行0/消化巻戻し0。commandJobs/03時/長時間commandは同parent schedulerに保持する。新結合試験は実scheduler+facade+MembersAdmissionで同lease継続とclaim後停止を確認し、native/実IPC/実予定発行の証明にはしない。作者715a79の成功群は再走しない。


削除とCLI実開始時のfresh読取：facade.removeは作者profile.removeへ同leaseを渡し、pending判定はremovals.readの明示receipt/intentだけを使う（失敗を不在にしない）。readCurrentBotIds(context)はprofiles.cli専用callbackであり、新rootに折り返さない。EpiのcreateMembersRuntimeEffectsへこの口を渡し、同唯一CLI Promise実開始時に最新botIdsから親固定projectを解決する。古いchild送信snapshotやCLI JSONを使わない。membersEffectの同一objectを保ちcallback creditも継承する。作者startMemberRemovalのstop引数位置衝突は本人へ修理依頼、未修理のまま通常採用しない。


members contextは作者4d7211a4の固定5field（generation/leaseId/rootId/ownerWrite/continuation）を使う。親channelだけがassertLease後のepoch差からcontinuationを注入する。共通projectionは同作者validatorを再利用し、initializeのleaseId:nullはcontinuation:falseだけを許す。既live leaseはtrueを保持し、channelによるlive/相関検証を投影helperで代替しない。facadeにcontinuationのcaller optionを追加せず、外部body/actorから継続権限を作らない。


## members assembly固定adapter（組立て候補）

`createMembersAssembly`は同MembersAdmission/同controller/同facade/同projectionを一組作る。onGeneration→begin、onProjection→accept、unavailable→stale、同親Owner authorityをchannelへ注入する。固定onEffectはlive lease/generationを確認し、wire5項目だけで作者DTO検証、元opaqueのmembersLease/membersEffectはruntimeへ保持。モデル・Room予定・画像gateは各所有者の公開methodへ、任意method/path/commandは拒否する。memory.ensureScopeは既HTTP/MCP callerだけが作成後に行い、childから追加しない。CLIqueue実開始時は専用callbackで最新IDsを読み、callBridgeはeffect実行時の保存済み設定を親だけが使う。

Members workspace routing follows the [remote-seat contract](../members/remote-seat.md). The read-only effect `terminals.workspaceRoot({terminalId})` uses the public Terminals registry's effective workspace root, or null when absent. The write-leased `terminals.workspace({terminalId, botId})` calls the Terminals provisioning port and projects the reply onto the closed Members result. The direct Terminals-to-Execution port carries `workspaceRevision` for launch binding. The older `terminals.read` result retains its closed shape.

```mermaid
flowchart LR
  Read["Members profiles.read / profile.read"] -->|"read pin: terminals.workspaceRoot"| Adapter["Parent Members assembly"]
  Write["Members profile.create / profile.update"] -->|"live lease: terminals.workspace"| Adapter
  Adapter -->|"effective root or null"| Registry["Terminals registry.get"]
  Adapter -->|"provision request"| Workspace["Terminals core.workspace"]
  Workspace -->|"reply projected to Members result"| Adapter
  Workspace -->|"direct provisioning with workspaceRevision"| Execution
  Registry -->|"persisted change: watchWorkspaceRoot"| Refresh["Mark cached projection stale and request profiles.read"]
  Refresh -->|"completed ACK snapshot"| Projection["Synchronous Members display projection"]
```

The parent subscribes after creating the Terminals core and refreshes any existing remote profiles. It also refreshes after a new Members generation becomes ready because its initialize snapshot has no live effects. On a root change it refreshes profiles bound to that terminal through the existing snapshot request. Until a complete replacement snapshot arrives, synchronous display reads use the last confirmed projection; fresh reads continue through the Members port. A failed background refresh leaves the existing read path able to refresh the stale cache. Shutdown removes the subscription.

For seat reassignment, Members can call `terminals.docs.sync({botId, from, to})` on a live lease. The parent forwards the two endpoint IDs and the Bot ID to Terminals `core.docs.sync`. A read pin cannot invoke the effect. Terminals receives the application's existing Bot root for the `container` endpoint and owns the non-destructive transfer. The parent forwards the contracted receipt fields, including reasons and conflicts, without transporting file contents on Members IPC. If the provider is unavailable, the effect returns the existing `TERMINALS_UNAVAILABLE` error.

For a Codex remote launch whose static instructions exceed the argv limit, Members calls `terminals.project.writeInstructions({terminalId, botId, body})` on a live lease (a read pin cannot). The parent forwards it to Terminals `core.project.writeInstructions`, which replaces `<workspaceRoot>/bots/<botId>/AGENTS.md` under the same workspace layout, Git-repo guard and pinned target as the docs transfer, and the parent returns the closed receipt `{terminalId, botId, observedAt, reason, action?, bytes?}` (a non-null `reason` means nothing was written). The body travels once on Members IPC and the ssh stdin and is never stored or logged by the parent. A missing provider returns `TERMINALS_UNAVAILABLE`.

```mermaid
flowchart LR
  Members -->|"live lease: Bot ID and endpoint IDs"| Adapter["Members parent effect: terminals.docs.sync"]
  Adapter -->|"same Bot ID and endpoints"| Core["Terminals core.docs.sync"]
  Core -->|"status, counts, paths and conflicts"| Adapter
  Adapter -->|"closed Members receipt"| Members
```

watchは確定投影の変更を既bots/owner/schedules SSEへ渡す口。表示名簿のsizeとprojectPathは親固定rootから解決する。application-servicesは初回bootstrap後に本組へ切り替えて旧writer参照を廃止する。初回read-only restoreの後だけ他servicesを作り、同parent assets/Room/transport/jobは交換で再生成しない。初期案内bot-guideだけは作者専用literal optionをfacadeのprofile.create top-levelへ保持する。


## members通常組立てと終了の接続

For remote fork launch context, Execution supplies `forkCwd` from the trusted parent seat binding. The facade forwards it only when supplied. Members compares it against the fresh workspace root when composing the instructions. Calls without a fork cwd use the existing [launch context request](../members/remote-seat.md#launch-context-execution---members).

```mermaid
flowchart LR
  Bootstrap[通常bootstrap 初回移行] --> Start[同MembersAdmissionでcontroller.start / read-only restore]
  Start --> Facade[一facade / Owner・rules・bots置換]
  Facade --> HTTP[HTTP/MCP fresh本人性 / 交換中503]
  Facade --> Projection[ACK snapshot採用 / 同内容revisionはSSEなし]
  Projection --> SSE[既bots-owner-schedules通知]
  Facade --> Assets[同parent assets / 初回removals待ち]
  Facade --> Effects[固定runtime・Room・model・assets adapter]
  Execution -->|"launchContext, optional forkCwd"| Facade
  Facade -->|"profile.launchContext, optional forkCwd"| Members[Members child]
  Dedicated[Owner専用MCP writer無し] --> Proxy[固定内部proxy / grant空unknownは403]
  Auth[Owner HTTP既認証] --> Opaque[親method限定opaque authority]
  Opaque --> Facade
  Close[親全体close] --> Transport[transport実終端まで旧lease保持]
  Transport --> MembersClose[同members controller.close]
  MembersClose --> Notifications[既通知close]
  Facade --> Inventory[同controller Update稼働表示 / 耐久module操作503]
```

profile一覧は単一巨大resultを作らず、fresh snapshotのreceipt確認後、画像だけ同leaseの単一profile読取を逐次行う。確認済404の競合消失だけ除外し、503/unknownを空一覧にしない。表示pendingは認可Mapから除く。初回read失敗/構築失敗では子controllerを閉じ、正常稼働を偽装しない。runtimeの設定CLIqueueは同live leaseのprofiles.cli callbackで実開始時に最新IDsを得る。callback/session/fast/初期案内は旧opaqueを保持する。

初期専用Owner grantが未確認なので固定内部proxyはMEMBERS_OWNER_GRANT_UNKNOWNで拒否する。通常席MCPのOwner更新権限を増やさず、任意body/role/comment/CLI JSONからgrantを作らない。Update inventoryは同controllerのcurrent/availableを読むが、共通module/all耐久executorは未接続のため理由付き無効を維持する。

同じ通常sourceの新tracked設定consumerには、同execution clientと固定state/configuration-intentsを注入し、公開受付前に保存済みpendingを復元する。親UID1001/0700/0600・非上書き・TTL無しを保ち、membersのwriterや交換cleanupへ移さない。親gateとconfigurationRequestsを同transportへ同時注入する。正式0.63.6 pinと同source-imageで配布し、旧席の不明解除や本番回復は別工程。原要求の公開契約は[execution正本](../execution/configuration-requests.md)。


## 正式module catalogの読取接続

```mermaid
flowchart LR
  Assembly[同createContainerUpdateClient一実体] --> Container[既container plan-start-get adapter]
  Assembly --> Modules[閉集合module catalog projection]
  Host[Host検証済selection / native platform / 署名・期限・失効] --> Modules
  Modules --> Check[component-source-artifactと固定compatibility検証]
  Check --> Inventory[共通inventory published-publication-comparison]
  Inventory --> Executor[接続済みmodule executor / 更新可否と総合表示]
  Executor --> Current[検証済み正式一致は更新不要 / provider未接続と区別]
  Current --> UI[既Owner GETとSSE再取得]
```

Hostの同read-only catalog窓口からweb-gateway/notifications/membersの正式選択だけを読む。発行元/署名/期限/失効はHost readerの責任で、共通側は閉じた選択schema・component/source/digest/immutable archive URL・platform・互換metadataを検証し公開JSONへ写像する。membersは厳密5keyと作者6値exact、旧moduleは厳密4keyを保持する。archiveの実bytesや現state検査をこのmetadata比較で代用しない。

source不明/current nullはunknown、正式公開未供給/取得不能はpublished null、署名catalogの受入と直近publication確認失敗を分離する。各componentの障害は他moduleの正式情報や実availabilityを消さない。比較可能なbuiltin source又はrelease digestの一致だけをup_to_dateとし、module executor/all coordinatorの未接続は理由付きcapability falseのまま。GETは実行plan/worker/署名を作らない。既containerの耐久plan/start/getと同Host clientを共有し、controllerを複製しない。

接続済みmodule executorは、公開情報の検証済み正式一致をcapability=false/UPDATE_ALREADY_CURRENTへ投影する。実行可能な更新が無くても、この取得済み一致をprovider未接続と表示しない。実publication失敗・未確認、閉鎖・fault・実行中・未確定Hostの拒否と最新operationの注意表示を保持し、表示のためにplan/start/ledger変更を行わない。


## currentWorkの共通一覧と読取MCP

```mermaid
flowchart LR
  Observer[execution: 既SeatTurns一回観測] --> Provider[同transport一実体のcurrentWork]
  History[一覧の履歴await完了] --> Current[現Bot・Room・参加者を再確認]
  Current --> Provider
  Provider --> Lists[GET botsの全6key / roomsのparticipants]
  Ingress[既席MCP本人確認 / seatExecutionSource捕捉] --> Closure[親closureだけがactor情報を渡す]
  Closure --> Binding[get_self.botのcurrentWorkBindingのみ]
  Provider --> Events[既watchQueue / 既SSE再取得]
  Lists --> UI[Web / Apple全体受入後の別差分]
```

公開schemaはsrc/current-work-contract.mjs一正本。HTTP一覧は最後の履歴await後に現登録Botを使い、退役を除き、Roomは現memberIdsの重複/非在席を除いた参加者だけを同snapshot cacheから返す。Room自身のsummary/working stateを生成しない。DTOはsource/summary・更新時刻・観測時刻を分離し、未供給/不正projectionはunknown全6key、本文やGoalから補完しない。既online取得以外のnative/AI呼出を加えない。

get_selfだけ既bot.currentWorkBindingを読取側の互換欄として返し、他Bot読取やHTTP一覧へprivate bindingを出さない。主agent向けMCPのupdate_work_summaryは登録とdispatchから撤去し、既名を直接呼んでもwriterへ到達しない。背景agentの状態所有・結果検証とwriterはexecutionが供給し、共通が第二writerや追加observerを作らない。

共通templateは旧186Bの本人更新義務を削除し、代わりの禁止文を追加しない。背景方式の未供給を本人更新へ戻さず、既表示DTO・10分の要約TTLは維持する。受信本文の自動転記・heartbeat・仕事開始の強制gateを足さない。

既watchQueueのSSE接続を再利用し二重watch無し。summaryを新たに読むことで正規AI/auth/Goalや設定発行へ到達しない。Apple実装の順序はOwner指定の全体受入後で、本schema供給から先行実装の許可へ拡張しない。


## conversationの親一括予約と派生reportの短命準備

```mermaid
flowchart LR
  Caller[削除・予定・跨module保存の固定caller] --> Reserve[module-operation-context: 同期reserve]
  FreshFacade[会話facadeの新しい呼び出し（引き継ぎなし）] -->|会話module交換中（a296）| ConvHold[会話交換のresume待ち / 60秒の出口] --> WhenOpen
  FreshFacade -->|members交換中| WhenOpen[MembersAdmission.whenOpen / resume直後・60秒の出口] --> Reserve
  WhenOpen -->|開始の瞬間に会話交換中| ConvHold
  FreshFacade -->|開いている| Reserve
  Reserve --> Members[同membersAdmission.enter]
  Reserve --> Conversation[同conversationAdmission.enter]
  Conversation -->|閉鎖・満杯| Release[同stackでmembers finish / 作用なし]
  Reserve --> Context[親opaque operationContext / 両lease]
  Context --> Facade[各安定facadeへ同object]
  Facade --> Channel[親channel options.operationContextを捕捉]
  Channel --> Effect[逆effectに同identity / wireには渡さない]
  Effect --> Facade
  Done[要求終端 finish] --> Completion[各gateの登録済み実completionは保持]
  Context --> Report[元会話lifetimeの固定派生report]
  Report --> Fresh[新members通常入場 / fresh本人・stop確認]
  Fresh --> Accepted[native受付まで同短命lease / 実AIは元会話lifetime]
  Replace[両module replace] --> Mutex[同module-exchange-mutex / 非queue busy拒否]
```

横断正本はRoot conversation-update-contract-20261103.md v1。`createModuleOperationContext({membersAdmission,conversationAdmission})`の`reserve()`は作用前に両方を同期取得する。どちらかの拒否でcallerを実行せず、片leaseで他のroot枠を待たない。公開contextはfreezeした`{membersLease,conversationLease}`だが、同じ値のJSON/cloneは権限にならず、親WeakSetと各gateで同identity/liveを検証する。親が認証済みmembers callerの既leaseを借用する場合は同identityを検証し、会話側の予約だけを所有する。子や外部DTOから借用leaseを生成しない。

`assert(context)`は元objectを返す。`finish(context)`は両leaseへ一度だけ終了を要求し、送信前に各所有者がtrackCompletionした実終端を早期解放しない。会話facadeの新しい呼び出し（引き継ぐoperationContext・leaseなし）は、members交換中だけ開始処理ごと`MembersAdmission.whenOpen`へ渡し、resume直後に同期でreserveする（[members-admission.md](../execution/members-admission.md)、2026-11-15 a127）。`withContext(operation, context?)`は未指定時だけreserveし、同期例外/Promise成功・失敗の終端で所有予約をfinishする。既contextなら入場/finish追加0。削除202の背景処理は明示reserve→背景実終端finally finishを使い、HTTP finishでは解放しない。通常会話の短いmembers準備をこの両予約でAI完走まで延長しない。

故障writer退役後の新作用は`assert`/`withContext`/`forMembers`からexecutionの`assertCurrentLease`でcurrentだけに限定する。`finish`は元opaqueの`assertLease`を使い、retiredの実終端処理を保持する。登録済みcontextの拒否を`forMembers`でnullへ変換せず、`conversationAssembly.memberRequest`の新reserveへ旧参照を付け替えない。未登録のmembers leaseだけは従来どおりnullを返す。gateとmoduleOperationsの実体・authority/ALS・実completionの所有は不変、[executionの世代契約](../execution/conversation-lifetimes.md)を使う。

親facadeは各controllerへ`options.operationContext`に同objectを渡す。runtimeが親enriched reverse-effectへ同参照を保持し、wireにはlease objectを出さない。各所有者がそのmoduleのlease/lifetimeを検証し、必要な跨module effectだけ元予約を共通assertで照合する。N102の安定Room facade第2引数とBelorta callerはこの元contextを伝搬する。body/actor/任意propertyから予約を補わない。

`createModuleExchangeMutex().runExclusive(operation)`は交換だけの一実体。競合は固定MODULE_EXCHANGE_BUSY/409/not_accepted/not_startedで未実行としqueueを作らず、例外でも解放する。両runtime controllerへ同instanceを渡し、prepare前から交換実終端まで保持する。conversation gateのroot8slotと配送lifetime分離はexecution、channelと60秒drain/旧resume/OScloseはruntime、業務writerはconversationが持つ。


親予約のconversation側はexecutionの`ConversationLifetimes`一実体へ結合する。root8creditと違い、このgateはAI lifetimeの8上限を持たない。members準備をfinishしてmembers drainが完了した後も、登録済みconversation delivery callbackは旧世代で通り、callback実終端までconversation drainがbusyとなる。派生reportは元conversation lease/source/delivery/operationContextを保持し、終了済みmembersLeaseを再使用しない。既transport.membersAdmission.withLeaseでreport専用の短命members予約を新規取得し、fresh本人確認からnative受付まで同leaseを渡す。閉鎖中は通常拒否し、自動再発行しない。これによりmembersの8枠をAI完走まで占有せず、新しい会話rootも作らない。実C/署名/本番の成立は配布原本で別に確認する。

## conversationの親actor捕捉（入口の配線前）

```mermaid
flowchart LR
  Ingress[既7入口の認証・本人確認] --> Capture[conversation-authority.capture method, actor]
  Capture --> Ceiling[N102の7tag閉method ceilingを検証]
  Ceiling --> Token[親WeakMapのmethod別opaque token / actorを固定]
  Token --> Channel[options.capturedAuthority / JSONへ渡さない]
  Channel --> Authorize[authorizeActor method, token / 同identityだけprojection]
  Authorize --> Wire[子へ閉actorだけ / operationContextは別検証]
  End[実root/effect/callback資源終端] --> Release[release token]
```

`createConversationAuthority()`は親組立てが一実体だけ所有し、認証済みOwner/席本人/scheduler/Bridge/onboarding/usage/observer入口から確定したmethod/actorでだけ`capture`する。body/paramsのactor・Owner宣言や汎用system actorから生成しない。methodごとに発行し、子と同じ`assertConversationRootAuthority`で上限を確認する。`authorizeActor(method,options.capturedAuthority)`は元factory/同object/同methodだけを受け、固定actorを返す。不明・clone・別method・終端済みtokenはfalse。原actorの後続変更は権限を変えない。

認証そのもの、親の席session/launch/source、両moduleのlive operationContext、停止世代・fresh membershipは別の既入口/各gateで検証する。このtokenはそれらの代わりではない。解放はHTTP/caller期限やroot8のacceptedではなくruntimeの実資源終端へ結合する。history親合成は公開ceilingを確認した上で実wire list2へ各methodのtokenを捕捉する。callbackはKiro登録exact5だけを使いroot tokenから新権限を作らない。全HTTP/MCP/Bridgeの捕捉・安定facade/dispatcherへの配線は後続結合であり、このfactoryだけで会話process成立とはしない。
## Web Pushのtrusted originと固定SW（廃止済み、a487n 2026-11-22）

ブラウザー版の廃止で、Web pushの送信・`/api/web-push/*`・`webPush`設定・`web-push-origin`・固定SWの配信は取り除かれた。経緯は[Web Pushの廃止](../usage/web-push.md)。

## 薄い親と全module共通の耐久更新

```mermaid
flowchart LR
  In[HTTP/MCP / 親で認証済み入力] --> Facade[同じ安定facade / 最小DTO]
  In --> Ledger[共通plan・同UUID operation ledger / 親が唯一writer]
  Ledger --> Adapter[componentごとの公開controller adapter]
  Adapter --> Runner[runtime: 共通runner/controller / 世代・close-drain]
  Runner --> Module[各moduleのfactory/dispatcher / 同state唯一writer]
  Module --> Done[実completion / 失敗・unknown]
  Done --> Ledger
  Ledger --> View[既Update HTTP/schema/SSE / backend結果]
```

親は業務データを直接書かず、安定facadeと公開controllerを組み立てる。共通ledgerはplan/同UUID・step/再開・結果を停止跨ぎ保持し、unknownから新要求を自動再送しない。runnerが旧世代の新入場を閉じ実root/effect/保存・OS子終端をdrainし、業務moduleが同state restore/唯一writerと入力検証を所有する。adapterはその既公開結果だけを親ledgerへ投影する。containerと登録済みmodule/allの共通executorを組み立て、各controllerの実結果を同じ台帳へ保存する。diagnostics内部は[Signalの正本](../diagnostics/README.md)へ移し、親の既diagnostics窓口は同facadeで維持する。

### 通常UIと連絡のreadonly入場

AIのlogical8leaseと、固定6methodのreadonly世代pinを分ける。pinは同gateのopaque identity/単一method/generationに束縛し、readもclose/drain/実completionへ参加する。既IPC root8は増やさず、projectionはprofiles.read、readonly effectはschedules.listの同roomだけ。facadeは既AIleaseの操作を同leaseのまま、通常fresh readをread pinへ渡す。listForClientはprofiles.read/profile.readの別pinを同generation/epochで同期捕捉して再利用する。mutation/callbackへpinを転用しない。

Owner GETの一覧/Owner/個別profile・画像・設定画・会話/queueは自身のfresh窓口を使い、不要な全profile snapshotを先に要求しない。会話/queueは対象をfresh readMemberで確認し、確定404と拒否/unknownを分ける。MCP/POSTの既fresh本人/対象認可は保持する。保存済み大画像の再取得でMEMBERS_NOT_ACCEPTEDを表示したOwner症状もこの読取経路へ含め、画像保存成功を取消したりnative故障と扱ったりしない。

### 同梱module serviceと既image CIの後片付け

```mermaid
flowchart LR
  Saved[runtime installerの固定saved model] --> Backend[module-installer.json / logsとdown volumes]
  Backend --> Normal[同saved normal.json / socket volumeを含むdown volumes]
  Normal --> Existing[既normal modelのlogs/down]
  Existing --> State[既CI専用の外部state volume回収]
```

既image CIはinstallerが作った固定modelだけを使い、module backendを先に終了してからnormalと共有socketを片付ける。saved model未作成時は既cleanupへ戻り、途中のlogs/down失敗でも既normalと専用stateの回収を試みる。任意project/volumeの探索・prune・追加試験群は加えない。backend/installerの実装はruntime、当接点は通常main/既CI接続が持つ。

### builtin現在版の親投影

```mermaid
flowchart LR
  Image[既readServerSourceCommit / 親にDI済みsource] --> Guard[currentTarget=builtin / currentVersionId=null / 固有source未供給]
  Guard --> Display[update-center現在版]
  Guard --> Adapter[update-module-adapters.current / planのfrom]
```

固有snapshotがbuiltin sourceを供給する場合はその値を優先する。明示builtin稼働かつ版IDがnullで固有source未供給の場合だけ、同imageから既読取済みの親sourceを現在版へ使う。明示release/未知target/ID未供給や不正sourceを既知版へ補完しない。catalog/公開版/capabilityを現在版から生成せず、runtime snapshot・source読取・HTTP DTOを追加しない。

### usage初回起動と共有交換mutex

```mermaid
flowchart LR
  Bootstrap[bootstrap: 共有exchangeMutex一実体] --> Usage[usage-assembly / 既usage-process]
  Bootstrap --> Services[application-services / 同bootstrap export]
  Services --> Members[members-assembly / 同一mutex]
  Services --> Conversation[conversation-assembly / 同一mutex]
```

通常bootstrapはusageのsettings初期化より前に共有mutexを作り、同じ実体をusage-assemblyとbootstrap exportへ渡す。application-runtimeは既bootstrapをapplication-servicesへ渡し、同じmutexをmembers/conversationへ供給する。bootstrapを使わない組立ては既定のmutexを一つ生成する。usageのauthority/admission/facadeは交換・子再起動で作り直さず、runtimeのcontrollerへ同mutexを転送する。runtime所有の子生成・終了・再起動・ready/restore/resumeとKiro所有lifetime回復hookは各担当の公開契約を使う。HTTP/ledgerの旧要求を再送せず、追加の公開APIや設定を作らない。

### module/all更新の実行と耐久結果

```mermaid
flowchart LR
  Plan[Owner固定plan / action省略時update] --> Check[同catalog・実current・期限・既prepareの互換確認]
  Check --> Journal[state/update-ledger / fsync済planと同UUID受付]
  Journal --> Steps[固定順のmodule step / containerは必要時のみ最後]
  Steps --> Public[同controllerのreplace実Promise / Host start-get]
  Public --> Verify[実snapshotのtargetと利用可能性]
  Verify --> Result[step・operation保存 / 既SSE再取得]
  Restart[親再起動] --> Unknown[未終端module stepはunknown / 自動再apply無し]
  Unknown --> Result
  Public --> Failure[runtime candidate失敗 / 閉じたmoduleDiagnostic]
  Failure --> Validate[runtime単一validator / component一致]
  Validate --> Private[既step.runtimeDiagnostic / private保存だけ]
  Private --> Result
```

candidate失敗と旧exit前drain timeoutの診断はruntimeの単一`validateModuleExchangeDiagnostic`で検証したコピーだけを任意private stepへ保存する。旧exchange-v1と閉drain-v1のunionをそのまま使い、schema別の意味・有限stageは[runtime正本](../runtime/module-process.md)に従う。共通writer/ledger field/公開DTOは追加しない。同じcomponent・厳密7key・1024UTF8 bytes以下の閉DTOだけを受け入れ、公開operation/errorへ投影しない。元例外とunknown判定を保持し、診断抽出失敗で元結果を変えない。保存済fieldは読込時も検証し、旧field無しを受け入れる。過去要求への後付け、同要求の再apply、自由message/stack/stderrの保存は行わない。

共通ledgerがplan/operation/stepの唯一writer。既web/通知/members controllerとroot所有資材の公開prepareを再利用し、子writer・新版資材配置を追加しない。未配置のENOENTだけは後述の既Host設置stepへ接続し、その他のprepare失敗は拒否する。catalogは通知protocol/state 2、members状態指紋、Web protocol 1を照合する。全体planは同catalogの更新対象を固定し、必要なcontainer stepだけ既Host計画を末尾へ付ける。個別旧container計画/結果照会を維持する。

戻しはplan入力のaction=rollbackで明示し、省略はupdate。operationは保存planのactionを使い、別action/targetをbodyへ受けない。個別moduleの直前に当ledgerが成功確認した交換だけ、元のbuiltin又は検証済archiveへ現データのまま戻す。全体/container戻しは未対応として拒否し、業務データ/Owner設定/unknownを巻き戻さない。途中のmodule実行が未確定ならunknown、Hostへ発行済みの最後stepは同requestId照会だけで追う。親終了は新受付を閉じ、既実Promiseを回収してからcontrollerを閉じる。

### memoryの同controller組立

既SeatRuntime.memoryModule一実体をmemoryの安定facade・Update inventory/adapter/ledgerへ渡す。親終了は共通更新の実終端を待った後、同memoryModule.closeで全短命席子のOS/結果終端を回収する。別MemoryService/SeatRuntimeを生成しない。memoryはP1/Node26、stateSchema:nullと業務の実7field完全一致。builtinSourceCommitが公開されない版はcurrentTarget:'builtin'（currentVersionId:null）を返し、Update inventoryは親が自分のimageから読んだsource（/app/distribution.json、公開設置では配布imageのcommit）をcurrentに出す（builtinで動くmemoryは同imageの/appのcodeを実行する）。adoption fileが無い公開設置でもcurrentはnullにならない（2026-11-20、審査用serverで使っている版を確認できない表示になった件）。現版不明を通知のsourceで埋めない規則は変えず、親自身のimage sourceだけを使う。実generationをprivate plan前提へ束縛し、最初のbuiltin戻し計画は作らない。DB/本文/索引は移送せず、同DBを読む固定版runnerのcodeだけ交換する。通常初回mountのruntime/配布差分と同sourceにする。

通知のUpdate利用可否はP2のAPNs/Web両status・applyErrorから単一の公開reasonへ投影する。旧P1のscalarだけを読んでP2のerror objectをreasonへ入れず、通知未設定でも更新inventory/planを読めるようにする。

初回の機能登録（親factory/controller・安定facade/effect・catalog・固定Cとmount）は通常imageへ組み立てて導入する。未登録moduleを既imageへ動的追加する機構は提供しない。この初回導入後の、登録済みcontrollerが対応するコード版交換/戻しだけを親再起動無しで実行する。共通ledger→実3controllerの公開HTTP交換と個別戻しは、人工公開catalog/C代替Node子で親PID・同port・保存bytes保持まで確認し、署名/実C/本番の既配布成果とは分ける。

既typed503の安全なroute正規化にroom/bot avatarを加え、queueと同じ固定code/HTTP段階/timeだけを既診断writerへ保存する。原request ID/本文/query/header/例外自由文は保存しない。22:50新room-avatar/全体queue事象は原code欠測のため根因未確定、PR287の前段profiles.read pin適用範囲と後段rooms/queueの担当確認を分け、過去の別scopeへ同根因を補完しない。

Owner GET /api/queueはexecutionの同期queueItems投影だけを使い、不要な全members refreshを先行させない。Owner認証は既入口のまま、内部Bot APIの既fresh処理は保持する。directReadでないfeature経路の名簿は、Ownerの`GET`（`/api/rooms`と`/api/rooms/`配下を除く）だけ`bots.readCached`（ACK済みの投影。使えない時と世代が違う時だけ読み直す、[profiles.md](../members/profiles.md)）を使い、内部Bot、`GET`以外、rooms配下は`bots.refresh`のまま（Stage-4 F7: 画面の定期読みが毎秒2回の全件読みを起こしていた）。room avatarはRoomRegistry.refreshの全room/member正規化に依存するため、前段freshを投影認可へ置き換えずPR287のprofiles.read pinを保持する。

### diagnosticsの親facadeと同controller

通常本体はSignalの閉5操作をEpi createDiagnosticsProcess一実体へ注入し、recordの保存ACK/row・listのasync配列と既管理APIを同じ安定facadeで渡す。undefinedの任意note/statusをDTOへ載せず、raw rowsの親cache/第二writerを作らない。先にdiagnostics writerを起動し、members/通知/HTTPの既report callbackを同facadeへ束ねる。親終了では他の業務とHTTPを終えてから同診断controllerを閉じ、起動失敗時も取得済みcontrollerを回収する。

同controllerのsnapshot/実generationをUpdate inventoryと共通ledgerへ渡し、固定stateCompatibility2fieldをcatalog/readerへ完全一致させる。初回親組立と固定C導入は通常image、登録後の子版交換/戻しだけ親無再起動。未登録版/reader不足/不明currentは推測で成功にしない。

通常supervisorはbootstrap namespaceのcreateDiagnosticsProcessをapplication-runtime→servicesへ渡し、独立writerを実起動する。factory未指定の既fixtureだけ旧classを保ち、通常本体がfallbackへ残らない。installed readerはEpi prepareModuleReleaseを同adapterへ注入する。

### usage段階組立の親接点

```mermaid
flowchart LR
ParentProfile[親自身のdistribution-profile / 固定developerAccessAllowed bool] --> Assembly[usage-assembly]
Assembly --> Bootstrap[developerのみsubscription.developerAccessAllowed / private bootstrap]
Bootstrap --> Usage[usage閉dispatcher / service factory / Subscriptions]
```

developerモードでは親の配布profileが持つ固定boolを初回・交換後のsubscription bootstrapへ渡す。envやHTTP入力を許可根拠にせず、public親のdeveloper指定は親自身のprofileで拒否する。通常subscriptionは旧archiveとの交換・戻しを保つため従来の2fieldだけを渡す。bootstrapのkey集合は`environment,seatRuntime,subscription`で固定し、新しい項目を足さない（旧usage archiveは未知keyを拒否してbackoffへ入る。開発者版のBody先行交換で`bootstrap.harnesses`が起こした、2026-12-13）。usageへ渡したい親の情報は、usageが親へ問い合わせる私的effectで渡す（版を問わず旧usageは問い合わせない）。usage側の閉field検証・constructorへの内部受渡しと同じ版で採用し、未指定の既callerは各moduleの既profileを使う。業務側の認可契約は[usage単体更新](../usage/usage-process.md)を正本とする。

`usage-assembly.mjs`は同controller・private ACK投影・method限定親authorityを一組だけ生成する。settings seed→subscriptions seed→既graph構築→services snapshot/activateの順で初回を結ぶ。親の認証済みHTTP/席入口だけがactorをcaptureし、bodyのbotIdは権限へ転用しない。呼出元のPromise期限後も実completionまでauthorityとleaseを保持する。設定applyのsystem callbackはAsyncLocalStorage内の元usageLease/usageEffectを同identityで渡し、別rootへ作り直さない。

通常bootstrapはこのcontrollerから設定seedを先に受け、subscriptions→members等の既graph→services snapshot/activateの順で起動する。通常経路では旧6serviceを別生成せず、明示factory未注入のfixtureだけ旧経路を残す。Owner HTTPは既authorize後、席HTTPは既名札をfresh解決した後にmethod限定actorをcaptureし、bodyのbotIdを権限にしない。秘密/質問GETはfresh readをawaitし、settings更新と各書込へ同contextを渡す。MCPから既内部HTTPへは捕捉済みseat名札を引渡す。

固定13effects（auth.removeAccountLoginを追加。auth.prepareAccount/listAccounts/callはauth.*とonboarding.{select,status,input,start,install}の根から受け、live-PTYのinput(text/submit|key)を通す）は業務担当のusage-parent-effectsへ委譲し、設定applyは同settings.onChange参照と保存epochを保持する。親通知snapshotから最新epochを推測して過去applyErrorを注入しない。update inventory/catalog/installed reader/adapter/耐久ledgerと親終了は同controllerを参照する。HTTP/実席MCP→内部HTTP→実Node子→保存/更新・個別戻しで親PID/portとカード保持を確認し、実C/署名/native/本番の成立とは分ける。

### Web受付の既知内蔵版への戻し

Web固有の[内蔵版戻し](../web/gateway-builtin.md)がprocess/control/adapterを所有し、共通台帳は同adapterを登録する。通常runtimeは固定/app/distribution.jsonをno-follow・root所有/単一link/書込不可・4096B以内・既schema/SHA40で確認し、同imageのbuiltinSourceCommitを一度だけDIする。controller snapshotやHTTP bodyからsourceを補完しない。確認不能はnull/current不明とし内蔵戻しを拒否する。共通catalog/plan/start/get/UUID/排他は従来のまま、個別module直前成功からのcode戻しだけ。SHAとliteral builtinは既Owner入口へ、all/container戻しとデータ巻戻しは提供しない。

### executionの実engineと親公開口

通常bootstrapはKiroのcreateExecutionAssemblyを注入する。親はEpi adoption storeのreadした2scalarと同store.saveを直接使い、検証済loadExecutionFactory・同native client・members gate・queue listener・requestStopを固定liveportsへ結ぶ。rooms/onboarding/messenger/authの遅い依存は固定method closureへ渡し、全graphとusage初期化後に同controllerをstartする。旧外側Transport/Goals/Admin/SeatTurns/IdleSessionsを通常経路へ別生成せず、会話SelfTurnsは保持する。

同期currentWork/session/queue等とasync dispatchは固有facadeのまま、親の同Update inventory/catalog/prepare/耐久ledgerへcontrollerを一つ登録する。保存compatibilityは本人export文字列bellteam.execution-state.v1とNode26/P1/stateSchema:nullのまま。Exchange drains pre-acceptance and administrative operations, then hands the same live SeatActivity to the successor while accepted turns and watches finish on the old engine. The previous engine serves project/runningBots reads until the successor is running. Durable file/dir fsync adoption ACK precedes new dispatch; the old engine retires in the background after its owned work ends. Close and install-proof retain the full drain. See the canonical [Busy exchange handover](../execution/host-factory.md#busy-exchange-handover-2026-11-08). The parent PID, SDK and native PTY remain open during exchange; only at application shutdown does the parent close the shared client once, after engine close.

新Owner HTTP→台帳→実reader選択/実engine交換・builtin戻しと同期投影/採用0600/同parent-portを検査し、C/root署名配置/実SDK/本番をこの人工I/O fixtureで補完しない。署名artifact/公開catalogの実物は配布担当の同source受入へ結ぶ。

executionのcapacity継続は既Messenger.sendmessage(input,options)へ親固定portを直結し、admissionCheckと返却delivery_id/実Promiseを同identityで保持する。user.turn用enqueueへ置換せず、継続対象や本文を親が再生成しない。

### 会話の親組立

`conversation-assembly.mjs`が同じConversationLifetimesと両module予約、method限定authorityを所有し、固有facade/閉effects/実controllerへ接続する。子だけが直接会話・Room・画像・observer状態を書き、親はreadonly履歴合成・FD reader・画像保存gate・認証済みactorを保持する。元RPCのactualCompletionとdelivery/background ACKまでauthorityを保持し、期限だけで成功終端へ読み替えない。membersからのRoom/画像逆effectも元membersLeaseへ会話予約を束縛し、202後のcleanupと同じ実終端まで保持する。

親はcreateModuleExchangeMutex一実体をmembers/conversation両assemblyへ渡し、両runtime controllerのreplaceが同runExclusiveへ入る。片側交換中に他方が新しい交換gateを閉じない。通常業務の予約は別のmoduleOperationsで維持し、mutexへAI完走をqueueしない。

#### 生存protocol-failed writerの退役通知

```mermaid
flowchart LR
  Fail[同admission初回current protocol失敗] --> Pending[同親closure / generation単一pending]
  Pending --> Idle[既waitForIdle解放event / 元throwは非待機]
  Idle --> Mutex[親共有mutex一回]
  Mutex --> Check[同controller generation / admission current failed再検査]
  Check --> Retire[Epi retireProtocolFailedWriter generation / local排他だけ]
  Retire --> Lost[正式writer ACKと実barrier / Q lost / available false]
  Lost --> Release[親mutex解放]
  Release --> Q[既Q timer / 同採用版restore ready resume]
```

Owner承認の生存protocol-failed会話子だけを対象とする。既onProtocolFailureの閉code/generationを同assembly内で捕捉し、元throw/保存ACKを待たせない。mutex busy時は既waitForIdleの解放eventへ同generation通知を保持し、取得競合だけ未発行のまま待ち直す。定期監視や固定delayは作らない。同controller/current generationとinspectAdmission().failedをidle後・排他内で再検査し、stale/親closeでは作用しない。合算unconfirmedをcurrent failedへ代用しない。

controller正式退役を一回呼んだ後の拒否/不明は再発行せず、既診断口へ固定CONVERSATION_PROTOCOL_UNCONFIRMEDだけを渡して非同期rejectを所有する。任意対象/HTTP/私有kill/failed解除/旧要求再送は追加しない。writer保存/effect終端と正式ACK・OS/IPC/全pipe/incoming/effect/reapedはruntime/conversationの正本が所有し、証明不能では停止しない。返値はQ lost接続時のsnapshotで新ready成功ではなく、親はmutex解放前に復帰readyを待たない。旧native/watch/opaque/同Bot占有/元unknownは既Qのまま保持する。

### 未配置moduleのHost設置step

```mermaid
flowchart LR
  Plan[公開plan / 固定catalog target] --> Probe[既reader prepare]
  Probe -->|ENOENTだけ| HostPlan[既Host capability / 固定install plan]
  HostPlan --> Journal[親ledgerへinstall planと別step UUIDを保存]
  Journal --> Issue[start intentをfsync後 / Host start一度]
  Issue --> Get[同step UUIDのHost getだけで追跡]
  Get -->|completed / executionとverification成功| Reader[既readerで実配置再検証]
  Reader --> Replace[同controller replace / 実結果確認]
  Crash[親中断] --> Unknown[公開結果unknown / install getのみ / replace再発行0]
```

新しい公開HTTP/MCP schema・保存writerを増やさない。公開operation UUIDと各設置stepのUUIDは別に耐久保存する。catalog/互換が固定され、既readerがENOENTとなった更新だけHost planへ渡す。改竄・不適合・権限エラーは設置で隠さない。戻しは既配置だけ使う。Host plan/operationはcatalog・component・source・SHA・planId・requestIdを照合し、containerRestart:falseを確認する。失敗/unknown/応答不整合ではreplaceせず、未確定Hostがある間は新更新を拒否する。再起動時は保存済みUUIDの結果照会だけ許し、既設置済みと判明しても中断moduleのreplaceは自動再発行しない。Hostが明示的に未受付と返した設置はfailedとして確定し、未知の受付と区別する。初回Host機構と同image installerの導入・本番承認は別条件。

会話子のStore固定診断はdispatcher→厳密なIPC union→親onDiagnostic→同Diagnostics writerへ保存する。MESSAGE_LOG_INVALIDのcode/物理line/byte offset/length/固定reasonだけを渡し、本文や自由例外を診断へ含めない。CONVERSATION_OBSERVATION_FAILEDは固定code表(moduleはconversation)に載り、子のexact {code, reason, target?}（targetは[observation](../conversation/observation.md#closed-reason-and-target)の閉じた形。reasonはcode形の語だけ。子が対象ごと・reason変化ごとに1回だけ送る）をMESSAGE_LOG_INVALIDと同じくdiagnostic_logのJSONとして保存する。行は既存どおりcode:moduleで1行に集約され、occurrence_countと最後のreasonが残る。module modeではfacadeのrecordは選択中のdiagnostics子へ渡り、子は自分のdiagnostics.mjsの固定code表で検証する。このcodeを含まない旧diagnostics子は拒否する（stderrのUNRECORDEDだけで会話処理は失敗しない）。配備順: このcodeを含むdiagnostics実装（新本体builtin、または同sourceから作ったdiagnostics module）を先に有効にし、その後でreasonを送る新conversation moduleへ交換する。本体#1071+#1072は新conversation moduleより前。旧fallback Storeも同じ診断writerへ接続する。

### 会話子診断の受領と保存結果の分離

```mermaid
flowchart LR
  Child["会話子 diagnostic(code-only / MESSAGE_LOG_INVALID位置 / CONVERSATION_OBSERVATION_FAILED reason)"] -->|"既IPC union検証"| Port["application-services: conversationDiagnosticPort"]
  Port -->|"code/module:conversation[/diagnostic_log: MESSAGE_LOG_INVALID・OBSERVATION_FAILEDのJSON]"| Record["Diagnostics.record（module mode: 選択中diagnostics子のdiagnostics.mjs）: 固定code表とmoduleを検証。OBSERVATION_FAILEDを含む実装が先に有効"]
  Record -->|"保存"| Store["logs/diagnostics.json"]
  Record -.->|"拒否・利用不可"| Stderr["stderr: CONVERSATION_DIAGNOSTIC_UNRECORDED {reportCode, reason}"]
  Port -->|"常に acknowledged"| Child
  Child -->|"quiesce は未完了呼出の完了を待つ"| Exchange["module-process replace / 交換"]
```

| Function | Input | Output | Kept contract |
| --- | --- | --- | --- |
| `conversationDiagnosticPort(diagnostics)` (application-services) | IPC検証済み会話診断 | 常に解決。`Diagnostics.record`の拒否・利用不可はcodeだけを固定stderr行へ退避 | IPC union検証、Diagnostics固定code表/module検証、保存DTO、本文/例外非転送 |

診断の保存は観測であり、会話処理・quiesce・module交換の成否ではない。`Diagnostics.record`の`DIAGNOSTIC_INVALID`（未登録codeなど）や`DIAGNOSTICS_*`利用不可を子のdiagnostic呼出へ返すと、子のquiesceが`Promise.all`で待つ未完了呼出の拒否として交換全体を`DIAGNOSTIC_INVALID`で止めていた（2026-11-08 conversation@96c07 job 9dad524c）。この拒否が守るもの（データ消失・誤接続・秘密露出・権限昇格・既存状態の上書き）は無いため、親の受領から外す。Diagnostics側の検証と保存契約は変えず、拒否された報告は保存しない。会話codeの固定表への登録はdiagnostics所有。

Impact: changed function is `conversationDiagnosticPort` only (new export of the existing inline `onDiagnostic` closure in `createApplicationServices`). Caller: `createConversationAssembly({ onDiagnostic })` → `createConversationProcess` → `createConversationParentChannel` diagnostic handler (unchanged). Edges changed: Port→Child acknowledgement no longer carries Diagnostics refusal; new Record⇢stderr fallback. Unchanged: conversation IPC union, child quiesce/drain, module-process replace, update executor reason mapping, Diagnostics table/validation/writer, members/usage/notifications diagnostic ports, module source lists. No guard added.

## 通話bridge配送と閉DTOの接続

```mermaid
flowchart LR
  Bridge[Bridge call-bridge.delivery.v1] --> Validate[call-bridge-server schema・配送field検証]
  Validate --> Project[検証済schemaだけを除去]
  Project --> Actor[application-runtime bridge actor捕捉]
  Actor --> Facade[receiveCallBridge / call.receive閉DTO]
  Facade --> Child[conversation dispatcher / writer / notify]
```

共通受口は外側schemaを検証後に除去し、残る配送fieldをそのまま会話窓口へ渡す。call.receiveはN102の閉DTOを維持し、追加fieldを許可しない。reply_required/seq・元エラーと423/404/502の分類は既契約を保持する。Bridge内部の保存/配送判断は[Bridge正本](../bridge/README.md)、本体受付の公開契約は[conversation/calls](../conversation/calls.md)を参照する。

## 正式候補の通知

L-1 receipt read contact (2026-11-08, parent owner Molly): existing authenticated GET `/api/notifications` forwards optional `attemptId`, `before`, `deviceOffset` to the existing APNs status request. The parent validates the existing configured/environments/error fields and option shapes, accepts additive plain JSON status/attempt/device fields, and forwards them unchanged within the existing 64KiB IPC envelope. Notification-child projection owns secret redaction and receipt paging/storage. Canonical contract: [usage update receipts](../usage/update-push.md#saved-apns-update-attempt-receipts-2026-11-08). Parent compatibility must ship in the next authorized body before the new notifications module; no new read route, notification send or update POST is added by this contact.

```mermaid
flowchart LR
  Runtime[既runtime start / close] --> Read[共通Updateを初回と60秒毎に読取]
  Read --> Snapshot[既Hostとmoduleの正式catalog / 公開snapshot]
  Snapshot --> Candidate[検証済み・期限内・更新あり / notificationCandidates]
  Candidate --> SSE[既updates SSE / clientは同GET]
  Candidate --> Dedupe[component別最新id最大9 / 既値保持]
  Dedupe --> Push[usage notifications.update / 既端末通知]
```

読取は一つずつ進め、閉鎖でtimerを止め進行中の読取を回収する。全clientを閉じても本体が動く間は既catalog readerを確認し、独自daemonやAI・永続queueは作らない。候補はcurrent/published非null、comparison=update_available、publication.check=verifiedとcatalog期限内から共通で選ぶ。既更新API v1へoptional notificationCandidates:[{componentId,id:published.version64}]だけを追加する。旧13例は有効で、clientは受けた候補IDだけを使い比較を複製しない。

component別の最新IDを最大9件だけ保持し、候補無し/一時失敗で消さない。起動時の候補は各一回、新IDのみ通知し、送信前に記録してunknownを再発行しない。再起動後の同候補通知は起こり得る。読取/通知失敗を更新実行へ変えず、利用者のplan/startは明示操作のまま。旧署名通知4f850855は新update種を拒否するので、L対応の新署名を正式catalogへ供給し、旧P2/state2だけで対応済みとしない。

## 本体とmoduleの更新client組立

```mermaid
flowchart LR
  Services[application-services] --> Factory[runtime createUpdateClients]
  Factory --> Container[container client]
  Factory --> Module[module client]
  Container --> Host[共通Host adapter / 本体planと同UUID結果]
  Module --> Catalog[共通module catalog]
  Module --> Install[module ledgerの設置step / 同step UUID結果]
```

親はruntimeの固定factoryが返すcontainerをHost adapterへ、moduleをcatalogとmoduleHostへ注入する。旧Hostでは同じclientを双方で使う。既hostUpdateClient注入のcallerも同一clientを双方へ維持する。専用mount判定・socket選択・通信失敗とunknownはruntimeが所有し、親から別clientへ再送しない。公開schema、plan/operationの状態所有、module stepと本体結果の照会先は既契約のまま。

## 子終了情報の親登録

```mermaid
flowchart LR
  Bootstrap[bootstrap / usage親] --> Reporter[一つのmoduleChildExitReporter]
  Services[services / conversation・members・診断・通知] --> Reporter
  Gateway[runtime / Web受付] --> Reporter
  Reporter --> Pending[component別最新report最大6 / volatile]
  Ready[既診断onState available / initialize ACK] --> Pending
  Pending --> Facade[同diagnostics facade.record / 唯一writer]
```

6factoryへ同一callbackを転送し、bootstrap初期化中から有限DTOを保持する。Signalの単一formatterで検証・本文を閉じた後、componentごと最新1件、同componentの保存は一件ずつ進める。診断不在/未readyは保留し、既onStateの復帰又は初期化ACK後にflush。保存ACKした同一entryだけを削除し、途中で来た新entryを消さない。明示not_acceptedだけ次の復帰に再試行でき、結果unknownは再recordしない。closeで新受付を止め保存中を回収、親消失後の未保存を復元済みとしない。別writer/永続queue/追加timer/元要求再送は作らない。観測・再生成はruntime、閉DTOと保存はdiagnosticsの正本へ従う。

## 自動設定操作の読取登録

GET `/api/bots/:botId/configuration-operations/:requestId` は既認証/対象freshを通し、実行担当の `administration.readConfigurationOperation` を作用無しで呼ぶ。返値はexecution正本の全10key validatorで同IDへ束縛し直体200、正規unknownを成功完了へ置換しない。不正ID/query/body400、対象なし404、未記録404、読取不能503。全Bot refreshは省き、対象readMemberを使う。HTTPからnative read/revoke/commit/launchを開始しない。

stop失敗は既502/BOT_STOP_UNCONFIRMED/messageを保持し、元errorのdata propertyから検証できたoptional automaticConfigurationApplication一欄だけを添える。投影不良・非対応は元失敗応答を維持し、任意errorや秘密をspreadしない。bot viewの許可欄転送はmembers、閉DTO/同期snapshot/記録はexecutionが所有。先行projectionだけで自動中断・設定・再開・native gateが実装済みとはしない。

## T：同親の会話admission診断read

```mermaid
flowchart LR
  Owner[公開Owner GET / 既認証] --> Graph[同serverOptions.conversationAssembly.admission]
  Graph --> Read[inspectAdmission / 同期readだけ]
  Read --> Validate[execution所有の単一閉validator]
  Validate --> DTO[admission: 閉15key / 生世代と本文なし]
  DTO --> Sample[商用有限script / 同origin・採取時刻・標準Docker親世代]
```

`GET /api/diagnostics/conversation-admission`は同実親graphに保持するadmissionだけを読み、認証前・内部席・POSTを拒否する。query/body400、provider欠落/不正DTO503。正常時は`{admission: bellteam.conversation-admission.v1}`を返し、executionの`validateConversationAdmissionDiagnostic`を再利用する。members refreshやadmission.enterを通さず、閉じた状態でも読める。close/quiesce/cleanup/finish・新writer・制御変更は0。opaque generationを公開せず、writerRevisionは同親の局所値として扱い、別親の同値へ補完しない。

`application-runtime`が既serverOptionsへ渡す同conversationAssemblyを使うため、別admissionの生成・別module読取・席からの対象指定を受け付けない。gatewayは既認証先へそのまま中継する。有限scriptは同originの読取時刻と標準Dockerの親世代を一緒に保存し、再作成をまたぐ値を同世代としない。この診断は実quiescence/同IDclose proofの代用ではない。実writer終端consoleは[runtime正本](../runtime/module-process.md#t終了report後の段階診断)、15keyの意味は[execution正本](../execution/conversation-lifetimes.md)を参照する。
## 同install-IDのinspectionと明示close入口

```mermaid
flowchart LR
  Owner[既Owner認証 / 明示POST] --> Grant[元requestのfresh認可 / 私有grant]
  Grant --> Inspect[共通executor / 元publicとinstall ID照合]
  Inspect --> Runtime[同moduleHost.inspectModuleInstall]
  Runtime --> Validate[既runtime閉validator / 元targetとunknown hash束縛]
  Validate --> Ledger[private step.installReconciliationへfsync]
  Read[Owner GET副資源] --> Ledger
```

`POST /api/updates/catalog-check`（空body、他methodは405、Owner認証/internal 403は他の/api/updates経路と同じ）は`updateCenter.checkCatalog()`→module catalog→既module clientの`checkCatalog`で公式catalog取得を一回要求し、200 `{publication:{status,checkedAt,error}}`を返す。取得失敗もstatus:failedの200。GET `/api/updates`は変更しない。

`GET /api/updates/operations/:requestId/reconciliation/:installRequestId`は共通ledgerの保存結果だけを返し、backend readやinspectionを発行しない。同URIの明示POSTは閉`{action:"inspect",originalOperationSha256}`だけを受ける。既Owner認証と同requestのfresh認可を通した私有grantが必要で、内部席/bodyのactorやgrant JSONでは発行できない。runtimeのinspection先行I/O v1と同validator/hashを使い、元UUID/plan/component/source/target/original unknown SHAへ束縛する。公開副資源は元phaseと閉inspection概要だけ、private target/storage/path/証明本文は出さない。

元operation DTO・installPhaseを変更せず、inspectionでbusyを解除しない。保存復元でも全receiptを同元stepとpublic operation hashへ束縛し、改竄を拒否する。初回はinspectionと以下のcloseだけで、recover/consumeは未提供。横断の意味はRootの同install-ID契約、runtimeの配置/排他/receiptは[module-installer](../runtime/module-installer.md)が所有する。

## Executor-local turns for ledger reads and writes (2026-11-08)

Production 2026-11-08 04:32 JST (body a74fe75c): the Update screen's `GET /api/updates` answered 409 `MODULE_EXCHANGE_BUSY` with no exchange running. Cause: `update-module-executor.mjs` `exclusive()` refused any second caller while one section was open. Inventory `snapshot()`, `operation(id)`, `plan`, `start` and inspection all use it, and the update center itself calls `snapshot()` every 60 s for notifications. The screen also reads `/api/updates` and each saved request result in parallel. Any overlap returned the busy code although no module was being exchanged.

| Function | Rule |
| --- | --- |
| `exclusive(operation)` | Sections take turns in arrival order (promise chain). A waiting caller is never refused because another section is open. Protects: concurrent ledger mutation/readback. Exit: each section ends when its bounded socket/file work settles; a failed section does not block the next. |
| Real exchange | Unchanged: `active` work, `hostPending` and `exchangeMutex` still answer `MODULE_EXCHANGE_BUSY` to plan/start, and inventory still projects it as `capability.reason`. |
| Legacy synchronous `reserveExchange` / `installReconciliation` read | Unchanged (still refuse while a section is open); not on the Update screen's open path. |

```mermaid
flowchart LR
  Timer[60 s notification snapshot] --> Turns[exclusive turns in arrival order]
  Screen[Screen open: GET /api/updates + saved result reads] --> Turns
  Plan[plan / start] --> Turns
  Turns --> Ledger[executor ledger read / save]
  Plan --> Active{active exchange or host pending?}
  Active -- yes --> Busy[409 MODULE_EXCHANGE_BUSY]
```

## Close-only original-ID ownership (K-PN97EU)

The existing three-key close_without_activation request retains the original public/install IDs and v1 saved decision/proof/fence. This bookkeeping action does not activate code, restore placement or certify unrelated native/writer termination.

| Function | Owner and failure |
| --- | --- |
| Reconciliation entry | Executor-local exclusive/exchange and no active updater work remain held through completion. A private assertion binds the original entry/progress/plan, apply-not-issued and claim identity across awaits |
| Mutating operation/inventory read | publicJobs/flush/interrupted reconciliation uses that same local owner; active work keeps its own writes. Existing busy refusal affects updates only, never Bot reception |
| Retained close | Same-ID start cannot admit/work/flush original reports. Matching incomplete claim only reads its recorded runtime fence, never creates another decision/finalize |
| Fresh close | Recheck Owner/current/catalog/local binding, save one claim, runtime final locks/fence, then matching common completion fsync. Preclaim refusal has no claim; uncertainty retains the same original intent |
| Normal lifecycle | No application-global mutex, execution quiesce or conversation drain is acquired here. Real module exchange and ordinary lifecycle retain their existing contracts |

```mermaid
flowchart LR
  Auth[Authorized same-ID close] --> Local[Executor-local owner / no active original work]
  Reads[Mutating jobs / flush / interrupted read] --> Local
  Local --> Claim[Exact original and apply-not-issued / one durable claim]
  Claim --> Runtime[Runtime A worker / storage final locks]
  Runtime --> Fence[Matching durable fence]
  Fence --> Save[Common completion fsync / original history unknown]
  Retained[Matching retained claim] --> Local
  Local -->|retained only| ReadFence[Read existing fence / no new finalize]
  ReadFence --> Save
  Live[Unrelated Bot/native work] --> Normal[Normal reception and lifecycle]
```

The local owner releases after its actual operation settles; a later explicit request can acquire it. An uncertain claim leaves blocking state only by matching same-ID fence readback and durable completion. GET projects saved reconciliation only. Runtime A owns worker/storage/predecessor-current attestation and its separate supply; no new public schema, native proof API, persistent lock store or recovery timer is introduced. Production actions require their own Root entry.


A new apply still fsyncs applyIssued first; legacy installPhase=unknown is before the durable completed-install barrier and cannot reach apply. Close records the actual current/capture/available value without changing availability. Parent close, expiry or Owner revocation prevents new finalization. Closed or ledger-faulted executors keep saved read projection available without further reconciliation writes; common completion is exposed only after its durable save.


## 全体の背景agent設定と独立した仕事要約投影

```mermaid
flowchart LR
  UI[Owner設定画面] --> Usage[usageの唯一設定writer / record revision]
  Usage --> ModelEffect[親backgroundAgent.models / harnessだけ]
  ModelEffect --> Models[HTTP modelsと同一のLiveModelCatalog]
  Usage --> Changed[保存後backgroundAgent.changed / configuration]
  Changed --> Configure[同graphの共有backgroundSummary.configure]
  Changed --> SSE[成功又は反映不明後のsettings通知]
  Projection[execution currentWork] --> Validate[共通6key + 任意reason validator / stateとsummaryStatusを別に検証]
  Validate --> Lists[既Bot/Room一覧とSSE再取得]
```

設定HTTP/厳密4key/Owner認可/sidecar保存はusage正本に従う。親effectsは同harnessの{id,efforts}配列だけを返し、保存済みrecordのconfigure実completionをawaitする。実worker未供給時はBACKGROUND_AGENT_UNAVAILABLEを返し、usageが保存済みAPPLY_FAILEDへ投影する。成功no-opを作らず、finallyで既settings/featureId backgroundAgent通知を出す。初期read/破損recordは背景機能の不足であり、主業務の起動失敗へ変換しない。

currentWorkは既6keyを維持。source背景自動生成background_agentの時だけworking/idle/unknown×current/missing/staleの9組を許可する。旧self_reportedはworking current/staleだけを維持し、新状態へ昇格しない。currentは一行1文字以上（長さの上限なし。2026-11-09 Owner裁定: 長さで捨てない）と更新時刻、staleは本文null/元更新時刻/source、missingは本文/更新時刻/source全null。observedAtはunknownだけdate又はnull、working/idleはdate。native非対応や15秒失効のunknownからworkingを補わず、親入力有効性の失効と区別する。未認識sourceや不正DTOは既unknown投影へ閉じる。GET/描画からAIは起動しない。

Optional 7th key `reason` (a41, 2026-11-13, contract with Kiro): why a working Bot counts as working. `reason: null | {kind: 'turn'|'schedule'|'background'|'subagent', detail: string|null, since: ISO|null}`. Absent or null = unknown reason (older engine or nothing to say); allowed only when `state:'working'`, otherwise absent or null. `detail` follows the summary line rule (non-empty, trimmed, one line, no length bound) and is a masked descriptor (`"<exe> <args>"` from Aiterm's own_work, or the same masking for a schedule command), never a raw command line. A malformed reason closes the whole DTO to unknown, like any other invalid key. The body schema and the Web reader accept the key before execution emits it (the body `readCurrentWork` turns any rejected DTO into unknown); Apple (`Decodable`) and Windows (System.Text.Json) ignore unknown keys and need no change to tolerate it. Showing the reason is each screen owner's later change.

共通schemaはsrc/current-work-contract.mjs、settingsの業務公開契約は[usage正本](../usage/background-agent-settings.md)、worker/私有入力と実終端はexecution正本を使う。親は同graph一実体と同世代read/configure/shutdownを接続し、設定画面・models読取の成功を実要約生成へ補完しない。


背景実体は親application-servicesでcreateTeamBackgroundSummary一回だけ構築し、共通projectはroot/shared/tools/bellteam-background-agent、実CLI排他はrunnerの同summary.lockを使う。execution assembly→generation→dispatcherへは閉portsにkeyを増やさず別引数で同実体を渡し、旧選択factoryが新機能を供給したと見せない。legacy transportも同参照を受ける。readInputは前後assertCurrent→元actor/parentをassembly.runへ保持→facade.store.workInput→実result/completion待ち。原authorityはJSONへ入れず、元leaseを新造しない。readの元例外を保ち、実completionは失敗時も回収する。

起動時は同世代settings.backgroundAgentConfigurationを読みconfigureする。未供給/破損recordで背景要約を開始せず、主業務の起動を止めない。保存後のconfigureは実workerへ届き、同revision不変/旧結果失効は唯一writerが所有。全体closeと起動失敗cleanupでは親がworker.closeをawaitしてから実execution/会話を閉じる。execution単体交換でworkerを再生成しない。runnerの現対応はClaudeのtool無しprintだけ、背景Codex/Grok/Cursorは固定unsupportedで代替0。主Botのharnessにはこの制限を掛けない。実vendor呼出/実表示/正式供給・本番は別確認。

```mermaid
flowchart LR
  Parent[親UID1001 / application-services] --> Prepare[既seat runner / cwdは既存root / base環境]
  Prepare --> Mkdir[固定mkdir / UID1000 / shared/tools下のproject0700]
  Mkdir -->|実終了成功をawait| Chmod[固定chmod 0755 / UID1000 / shared/toolsの1つだけ]
  Mkdir -->|失敗| Cleanup[既起動失敗cleanupへ伝播]
  Chmod -->|成功| Worker[同じ背景worker一実体を生成]
  Chmod -->|失敗・実directoryでない| Warn[警告して起動を続ける / 次の起動で再実行] --> Worker
```

shared/toolsはUID1000所有のため通常本体（UID1001）から直接作成せず、modeも変えられない。既[runtime席実行窓口](../runtime/execution.md)で固定`/usr/bin/mkdir -p -m 700 --`を実行する。未作成projectをcwdにせず既存rootを使い、env.shを評価しない。project directoryの既存mode/所有権は変更しない。seatRuntime無しの開発graphは従来の直接mkdirを使う。続けて`/usr/bin/chmod 0755 -- <root>/shared/tools`を毎起動実行する（`makeSharedToolsListable`）。0755への変更は`install.sh`の状態引き継ぎだけにあり、本体の入れ替えでは走らないため、更新した導入でも本体が一覧できるようにする。非再帰で`shared`は0711のまま、`shared`と`shared/tools`が実directoryの時だけ行う。projectのpath・summary.lock・業務入出力は不変。

## 提出済secretの管理caller

[退役の記録](submitted-secret-caller.md)（a490q4）: 親側のcallerと認可捕捉は外した。consume routeは503で閉じ、消費側はミカの第二PRで外す。

## 共通JSON保存

[共通JSON保存の機能・データフロー](shared-json-file.md)が`writeAtomic`の一時file所有・異常時回収の正本。保存値とACKは各callerが所有する。

## メッセージの受領入口

[受領入口の機能・データフロー](message-receipt.md)で直接送信と不要なRoom取得の境界、耐久受領/実行との接続を定める。

## R-resume existing startup and summary sender

Execution [restart-resume](../execution/restart-resume.md) owns saved prior-active selection and native reconnect. Parent retains exactly one execution.controller.start before directMessages.start. Existing execution factory receives the additive requestRestartSummary({botId,from,to,resumed}) callback (resumed:false = typed resume refusal; the parent sends a continue-from-docs/memory delivery instead of the gap question, and wake-on-delivery starts the seat fresh) (like backgroundSummary; older engines ignore it); parent enters the existing scheduler conversation actor and sends one conditional gap-summary question via the same durable messenger/history. No parent activity file writer, target selector, launch loop, task replay or fallback. Invalid/unknown interval is not invented. DFD: execution confirmed reconnect/known observation gap→actor-authorized existing sender→normal durable intake/callback/history. Native reconnect readiness is not business input acceptance. New-session memory/USER-start unchanged.


## Bot/profile read connection after admission removal

Application services reuse `directMessages.receipts.store` for direct timeline/timelineView/timelineViews and recentViews (the existing timelineViews Map port). These read-only methods use the same canonical JSONL and never reserve a conversation reference. Latest display selection remains with recentTimeline; no empty-history fallback is introduced. The writer/authority and room-history ports remain their existing owners. See the current conversation lifecycle DFD in runtime/module-process.md and conversation/flow.md.

## Durable updater jobs and restart-limit visibility

Canonical common function/data-flow and API contract: [update-jobs.md](update-jobs.md). Runtime owns disk jobs/client/probe/detector; Signal owns the closed problem projection and existing diagnostics writer; common assembly forwards their stored values.

## 結合入口が持つ付随ファイル（2026-12-10 割り当て）

本体の組立（application-services / application-runtime / http-server / mcp-tools）が直接呼ぶだけの小さな入口を、このモジュールが持つ。中身の契約は呼び先の担当にあり、ここは配線だけ。

| ファイル | 役割 | 呼び元 | 契約の正本 |
|---|---|---|---|
| src/application-features.mjs | usage の application-features を本体へ再公開する薄い入口 | application-runtime | usage/app-sessions.md |
| src/bughub-security.mjs | BugHub のセキュリティ記録口へ、鍵と呼んだ席を付けて送る道具 | mcp-tools, application-runtime | BugHub の契約（/api/security/v1） |
| src/container-memory-control.mjs | コンテナの memory 上限の読み書き（4〜1024 GB） | http-application-api, application-services | このモジュール（コンテナ memory 上限） |
| src/http-goal-api.mjs | ゴールの HTTP 入口（create/edit/pause/resume/clear）。実体は注入された service | http-server | 注入された service の持ち主（この入口は経路と入力検査だけ） |
| src/http-seat-approvals-api.mjs | 席の承認待ちへの Owner の回答入口。内部ポートは 403 | http-server | execution/seat-approvals.md |
| src/mcp-schema.mjs | MCP 道具の引数 schema と鍵検査の共通部品 | mcp-tools ほか | なし（部品） |
| src/room-row-fan-in.mjs | 本体が持つ機械席の行と Owner カードを、席のいる各ルームの統合ログへ追記 | application-services | conversation（rooms.md） |
| src/source-history.mjs | image の build 元 commit 履歴の読み出し（旧版 row 拒否に使う） | update-module-catalog | runtime/module-process.md |
| src/vendor/login-billing-home-guard.mjs | 取り込み済みの @kitepon/login-billing 0.19.3 ガード（改変しない） | home-login-front | usage/app-sessions.md |
| package.json | 本体の依存と npm scripts | 全体 | なし |
| .github/workflows/*（publish-server-image と publish-auth-mediation は distribution） | 配布の publish / promote / verify の実行定義。入口は各 workflow の dispatch | GitHub | distribution/update-catalog.md |

src/distribution-profile.mjs は distribution が持つ（開発者向け profile。一般配布物は distribution/server/distribution-profile.mjs）。

## Members facade: schedules.remove carries removedBy

`src/members-facade.mjs` `bots.removeSchedule(botId, scheduleId, context)` sends the parent→members effect `schedules.remove {ownerKind, ownerId, scheduleId, removedBy?}`. `removedBy` is `context.removedBy` (the calling Bot id, `owner` or `system`; omitted when unknown) and still travels with the operation context. The members child forwards it to `BotRegistry.removeSchedule` (members/schedules.md SC10), whose `onScheduleRemoved` effect returns it to `scheduler.releaseConnection`; this is the only path by which `schedules.selfRemoved` fills under the members module. Mixed versions: a members child older than this change rejects the unknown `removedBy` key (MEMBERS_INPUT_INVALID), so the members module must be swapped before or with the Body; an old Body against a new child omits the key and is unchanged.


## Stateful diagram gate (2026-12-18, Owner-approved; contract: bellteam/stateful-diagram-ci-gate-20261218, v2 after Eternity's audit)

Integration owns `scripts/validate-stateful-tables.mjs` and its wiring in `test/feature-map.test.mjs`; the CI trigger lives in distribution (`.github/workflows/pr-main.yml`, check `Feature map and ownership`). A module opts in by declaring `"stateful": {"table": "README.md", "watch": ["src/<mod>/"], "tests": ["test/<mod>*.test.mjs"], "terminals": ["Idle", "Done", "Failed", "Stopped"]}` in its own `module.json` (`watch` required; `terminals` optional, this list is the default); the module owns its table, tests and fixtures, integration only checks them. Node built-ins only, no npm dependency, no state, no network, no file writes.

| Entry (export) | Input | Output | Failure |
|---|---|---|---|
| `validateStateful(repoRoot)` (also CLI with no argument, and `test/feature-map.test.mjs`; runs on `pull_request` and `push`) | every `module.json` with `stateful`, its table file, tracked files matching `tests`, tracked `test/fixtures/**` | list of error strings, empty = pass | missing/empty `watch`, bad `terminals`, table file missing, a `tests` glob matching no tracked file are errors |
| `validateTable({module, markdown, testTitles, terminals})` | one table file, titles from `test(...)`/`it(...)` | error strings | see invariants |
| `scanFixtureText(text)` / `validateFixtures(repoRoot)` | fixture text (the repository is public) | findings | a real email (only `@example.test` allowed), a `/app/<hex id of 10+>` chat path, or a URL query holding a token/key/secret/signature/auth/session/code/password value is named with its file |
| `evaluateDiff({manifests, changedFiles, readBase, readHead, prBody})` (CLI `--diff <base>`; `pull_request` only; body read inside Node from `GITHUB_EVENT_PATH`) | PR changed files, base and head table text, PR body | error strings with a copy-pasteable hint | see PR gate |

Invariants of `validateTable` (every module with `stateful`):

| # | Invariant | Rejected when |
|---|---|---|
| 1 | one canonical table | not exactly one `<!-- stateful-table:start -->`/`<!-- stateful-table:end -->` pair, or another State/Event table outside the block |
| 2 | valid rows | the header is not exactly the six columns Row ID, State, Event, Next State, Exit/Abort, Test ID (in that order), a row has another cell count or an empty cell (write `-` when nothing applies), a Row ID is not `^[a-z0-9][a-z0-9-]*$` or repeats |
| 3 | closed graph and bounded exit | a Next State is neither a terminal nor a State of the table; or a non-terminal State has no row whose Event or Exit/Abort names stop/abort/timeout/fail/error/limit/expired (or 停止/時間切れ/上限/失敗) AND whose Next State is a terminal or AwaitingLogin, or whose Exit/Abort holds a named `ERROR_CODE` |
| 4 | 1-to-1 Test ID | a Test ID (comma-separated allowed) is `-` or matches no `test(...)`/`it(...)` title of the files matching the declared `tests` on token boundaries (not preceded or followed by a letter, digit or `-`) |

PR gate (`evaluateDiff`): a stateful module is triggered only when a changed file starts with one of its `watch` prefixes (packaging and workflow files in `source` never trigger it). A triggered module passes when the PR changed its table block between the merge base and HEAD, or when the PR body has `Stateful-Contract-Rows: <module>/<row-id>[, ...]` naming at least one existing row of that module and a changed file matches its `tests`; every entry must be module-qualified and name an existing row, so multi-module PRs never collide. A failure prints the module, the changed paths and the exact `Stateful-Contract-Rows:` line to paste. A PR with no watched change (docs, assets, tests only) passes untouched.

```mermaid
flowchart LR
  M[module.json stateful] --> V[validate-stateful-tables.mjs]
  T[module table file] --> V
  X[tracked test files] --> V
  Y[test/fixtures/**] --> V
  V --> F[test/feature-map.test.mjs]
  F --> C[pr-main.yml ownership job]
  P[PR changed files + GITHUB_EVENT_PATH body] --> D[evaluateDiff --diff]
  D --> C
```

## Body loop-stall line (bug-332bfe76b23b-r2, 2026-12-30)

The Body writes the same `BellTeam loop stall:` line as the conversation child, so a 5 s acknowledgement lost to a Body stall is read, not replayed. Log only: no behaviour, limit, guard or stored state changes.

```mermaid
flowchart LR
  Run["application-runtime start()"] --> Watch["watchLoopStalls({processName: 'body'}) (conversation loop-stall-log)"]
  Watch -->|"stall >= 500 ms"| Log["Body stderr line"]
  Close["application-runtime close(), after the last stop step"] --> End["call the returned stop function"]
```

| Port | Provider | User | Input -> output | State owner | Failure |
|---|---|---|---|---|---|
| `loop-stall-log` (`watchLoopStalls`) | conversation (N102) | integration / application-runtime | `{processName}` -> stop function | the watcher's own unref'd 100 ms timer and GC observer | none of its own: the timer never holds the process; a runtime closed before start has nothing to stop |

For each `/api` and `/mcp` request `http-server` calls `noteOperation("METHOD:route-type")` (`/mcp` for the MCP entry; no id, query or space), so `ops=` in Body lines names the requests started last ([module-ipc](../runtime/module-ipc.md) "Body and child stall records").
