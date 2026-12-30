# プロフィール・画像の公開受付

[担当の正本](README.md)。所有データと起動読込は[registry](registry.md)、削除とpending再開は[deletion](deletion.md)、Owner個別規範は[instructions](instructions.md)を参照。

```mermaid
flowchart TD
  Mcp["共通MCP<br/>tool/key/caller確認"] --> Tools["members.profiles-mcp<br/>9説明/schema/handler"]
  Http["共通HTTP<br/>認証・エラー変換"] --> Profile["members.profiles-http<br/>Bot一覧/作成/profile/画像"]
  Tools -->|"プロフィールのみ"| Registry["BotRegistry<br/>検証・保存・個別指示"]
  Tools -->|"model/harness/effortあり"| Configure["execution.configuration<br/>既configure"]
  Tools -.->|"configurationLockedは入力schemaに無く<br/>TOOL_ARGUMENT_INVALIDで断る"| Refuse["registry/configureへ届かない"]
  Profile -->|"PATCH（固定印とピン留めもここだけ）"| Admin["execution.configuration<br/>Administration.update/view"]
  Admin --> Registry
  Admin -->|"view: 既適用状態とoptional自動操作snapshot"| Listing
  Admin -->|"botView: 同じoptional欄を保持"| Tools
  Tools -->|"画像path"| Image["conversation公開path解決"]
  Image -->|"MIME/data URL"| Registry
  Tools -->|"作成 (including antigravity)"| Create["profile/project保存"]
  Profile -->|"作成 (including antigravity)"| Create
  Create --> Memory["memory.ensureScope<br/>保存後の部分失敗を保持"]
  Profile --> Sheet["CharacterSheets<br/>runtimeの画像stream"]
  Listing -->|"a480: pinned/pinnedAt、ピン済みを先頭へ並べ替え"| Wire
  Listing --> Snapshot["listForClient default / profiles.read ACK stream<br/>metadata + four avatar versions"]
  Snapshot -->|"callers before the queued snapshot starts share it<br/>at most one running + one queued"| Registry
  Profile --> Listing["active/pending一覧<br/>履歴・稼働観測・適用表示"]
  Http -.->|"optional measure(stage, run) for public GET /api/bots"| Listing
  Snapshot -->|"profiles.read result"| Running["runningBots"]
  Snapshot -->|"profiles.read result"| Recent["recentViews"]
  Running -->|"Promise.all"| Timeline["timeline: per-profile timeline and view mapping"]
  Recent -->|"Promise.all"| Timeline
  Timeline -->|"current membership recheck and pin order"| Wire
  Listing --> Wire["GET /api/bots, with any query<br/>?profile=omit: four profile text keys absent<br/>four avatar fields present as empty strings<br/>four versions kept, bodies never sent"]
  Profile -->|"single-Bot GET / image routes"| Detail["readMember / full single profile<br/>authenticated image bytes + ETag"]
  Profile -->|"single-Bot GET ?avatar=omit"| Slim["readMemberSummary<br/>four image keys stripped<br/>hasAvatar / hasAvatarLarge"]
  Listing -->|"既HTTPのdeleting"| Apple["Apple利用側<br/>予定対象から削除中を外す"]
```

## 公開契約

| 所有窓口 | 入力と返却・失敗 |
| --- | --- |
| `profiles-mcp.mjs` | memberReadTools/memberWriteToolsとcallMemberTool。list_bots/get_bot/get_self/get_avatar/get_owner_profile/get_user_rules/update_user_rules/update_self/update_bot/set_avatar/create_botの説明/schema/handlerを所有。入力は`{name,args,from,registry,botView?,configure,memory,ownerProfile,userRules,store?,deliverMessage?}`（store/deliverMessageはupdate_user_rulesの直前Owner発言の引用と自動記録だけに使う） |
| 役職・担当（2026-12-10） | free-text `position` は `assignment`（担当）に改名。MCPは `assignment` と `jobTitle:{id,name}|null` のみ返し、`position` 入力は `assignment` を示して断る。`jobTitleId` は MCP/internal port/owner MCP から書けず、依頼（`request_job_title_change`）→人間承認のみ。HTTPは互換のため `position` と `assignment` を同値で返し、受付は `assignment` 優先。契約は[job-titles.md](job-titles.md) |
| MCP通常更新 | プロフィールだけならregistry.update。model/harness/reasoningEffortのいずれかを指定したら、他の同時変更も含め既configureへ渡す。返ったpending/failed/unknownを変換せず、現在値だけで適用成功にしない。update_selfの対象はfrom |
| Antigravity members | `create_bot`, `update_bot`, `update_self` and Owner HTTP accept `harness: antigravity`. Member list, profile and edit results use the ordinary member DTO without a retirement notice. Effort and fast-mode validation use the [picker's parent catalog](registry.md). The existing execution boundary selects machine mode. |
| AI設定の固定印 | `configurationLocked`（boolean）はOwnerの認証済みHTTP PATCH/GETと一覧項目で読み書きする。update_self/update_botの入力schemaに無く、含めた呼出しは共通のschema検査が`TOOL_ARGUMENT_INVALID`で断り、registryにもconfigureにも届かない（profiles-mcp.mjsは変えない）。get_self/get_botは台帳をそのまま返し、表示の契約は持たない（list_botsには出さない）。保存形式と既定falseは[registry](registry.md)。固定中のAI変更の拒否はexecution（a312）で、このfieldを読むだけ |
| ピン留め（a480） | Ownerが「ピン留めしたBotをメンバー一覧の上に出す」ための状態。**書込**：認証済みHTTP `PATCH /api/bots/:id` の `{"pinned": true}`（ピン）/ `{"pinned": false}`（解除）。boolean以外は断る。既ピンへの `true` は何も動かさない（位置を保つ）。返却は既PATCHどおり `{bot,…}` で、`bot.pinnedAt` を含む。**読取**：`GET /api/bots` の各項目は `pinned`（boolean）と `pinnedAt`（ピンした時刻のISO文字列、未ピンは `null`）を常に持つ。`GET /api/bots/:id` と PATCH の `bot` は `pinnedAt` だけ（`!= null` がピン済み）。**順序**：一覧は本体が並べて返す。ピン済みが先頭で、`pinnedAt` の古い順（ピンした順、同時刻は `id` 順）。残りは従来の並びのまま。クライアントが自分で並べ替える場合も同じ規則（ピン済み先頭→`pinnedAt`昇順→従来の順）にする。`pinned` を送らない古い本体は未ピン扱い。**保存**：サーバー側のBot別 `pinnedAt`（[registry](registry.md)）だけなので、全端末で同じ。Botを削除すれば一緒に消える。update_self/update_botの入力schemaには無く、MCPからは変えられない（固定印と同じ）。ピンはAIの実行・設定へ何も届かない |
| MCP読取 | list_botsは既定で運用項目のみ（id/name/assignment/jobTitle/cli/fastMode/role、リモート席はterminalId/projectRoot）、任意`query`で絞り、`detail:"full"`でprofileText/personality/speechStyleを足す（個別はget_bot）。 get_bot/get_selfは既botViewを使い適用観測を保持。list_botsは従来どおりactive台帳のみ。avatar本文を外し`hasAvatar`/`hasAvatarLarge`だけを返す共通整形（旧avatarUrlは4181で404のため廃止、画像はget_avatar）と認証/引数keyの検証はintegrationが維持 |
| 自動設定操作の表示 | HTTP一覧とget_self/get_botはexecution.viewのoptional `automaticConfigurationApplication`を保持する。HTTP単体profile GETも既viewを返す。閉DTO/同期snapshotの正本は[execution](../execution/automatic-configuration.md)。membersはDTOを生成・補完せず、欄不在とunknownをそのまま扱う。既configurationApplicationの意味・値を変えず、native作用や操作完了を推測しない |
| avatar | 既resolveBotImagePath、PNG/JPEG/WebP/GIF検証、data URL化→registry.updateの順を維持。HTTPのavatar/large/source経路とfallback/etagは既共有画像窓口を使用 |
| 画像の削除（`PATCH /api/bots/:id`、2026-12-06 Owner） | 小と大は別々に消せる。小: `{"avatar":"","avatarSource":"","avatarCrop":null}`、大: `{"avatarLarge":"","avatarLargeSource":"","avatarLargeCrop":null}`（片方だけ送れば、もう一方の画像・元画像・cropは変わらない）。画像だけ`{"avatar":""}`/`{"avatarLarge":""}`でも、registryがその側のSourceを空、Cropをnullにする。SourceかCropだけを送ると`BOT_AVATAR_CROP_INVALID`。消した後: `hasAvatar`/`hasAvatarLarge`はfalse、`avatarVersion`は空、大を消してもsmallがあれば`avatarLargeVersion`はsmallの版（HTTP avatar-largeと同じfallback）。試験: `test/avatar-clear.test.mjs` |
| 大小avatar（MCP, 2026-12-03 Owner） | `set_avatar {botId?, path, kind?: small(既定)|large}`：smallは`avatar`だけ、largeは`avatarLarge`だけをregistry.updateへ渡し、もう一方は変更に含めない（既registryが変えた側のSource/Cropだけを空に戻す）。kind不正は`BOT_AVATAR_KIND_INVALID`(400)。`get_avatar {botId?, kind}`（読取専用、fork席でも可）：fresh readMemberの完全profileから返す。`{botId,kind,hasAvatar,hasLargeAvatar,fallbackFromSmall,mimeType,bytes}`と、画像があればMCP image block（seat-mcp.mjsが結果のSymbol `MCP_IMAGE`をtext JSONの外へ出す。JSONには本文が入らない）。largeは専用が無ければsmallを返しfallbackFromSmall=true（HTTP avatar-largeと同じfallback）。未設定は画像なし。既存Botの保存値は読むだけで書かない。set_avatarの読取はコンテナ上のファイルだけ：ローカル席は相対（プロジェクト基準、Grokは既session探索）/絶対どちらも可、別端末席のファイルは読めない（既限界）。リモート席（Botに`terminalId`あり）の呼び出しは、realpath後に呼出元Botのプロジェクト内だけ読める（外は`IMAGE_PATH_INVALID`、SEC-173(c)）。コンテナ上の席は従来どおり絶対パスも可 分身の相対pathは本体projectでなく`cloneDir`から解決する（絶対pathは不変）。 |
| `profiles-http.mjs` | createMemberProfileApiがBot一覧/作成、GET/PATCH profile、avatar、character-sheet一覧/streamを所有。Bot項目（一覧と単体GET）の`account`/`seatLaunch`/`activeFallback`（`{harness,model,reasoningEffort}`、フォールバック中でなければnull、一覧のpending/削除中はnull）は親の`readSeatProjection`（integrationの`readSeatAccount/readSeatLaunch/readSeatFallback`）の値をそのまま載せる（未対応は項目なし）。利用上限で待っている間だけ、同じ両方の項目に`limitWait: {resetAt}`（時刻不明はnull）を載せる（executionの同期`transport.limitWait`、待っていなければ・pending/削除中・旧engineは項目なし）。既createBotApiはこのhandlerへ委譲し、execution/memory/conversationの残る経路を保持 |
| Old Antigravity model names | `normalizeProfile`, shared by read and save, applies execution's pure `antigravityModelId` to `harness: antigravity`: `<family>-<effort>` becomes the family, the saved effort wins. Only the spelling changes (not a configuration change, locked members included); no file is migrated, the next save writes it. Design: [limit wait](../execution/limit-wait.md). |
| HTTP更新/表示 | PATCHは既Administration.updateへ、GETと一覧の適用観測は既viewへ。返却/statusは既契約。モデルの稼働適用/Map/停止・再開はexecutionが持つ |
| List | `GET /api/bots` always includes `avatar`, `avatarLarge`, `avatarSource`, and `avatarLargeSource` as empty strings for required-string client decoders; image bodies are never sent, preserving all four `*Version` fields and crop metadata. `?avatar=omit` is accepted as a no-op; no query enables inline images. Pending receipts remain deleting=true/online=false, with current membership rechecked after asynchronous reads |
| Compact list (F71) | `GET /api/bots?profile=omit` (opt-in, independent of other params) leaves out the keys `profileText`, `personality`, `speechStyle`, `role`. An absent key means "not loaded", never blank: a client showing or editing a profile reads `GET /api/bots/:id` first (or keeps its earlier detail) and never displays or PATCHes a default `""` for it. Any other or missing value returns the list as before. ETag/304/gzip apply to each variant's own body. |
| Detail on demand | `GET /api/bots/:id` returns `200 {bot}` (the complete single profile including the four texts and the image bodies, plus `account`/`seatLaunch`/`activeFallback` when supported) or `404 {error:"BOT_NOT_FOUND"}`. Opt-in `?avatar=omit` (F99) reads through `readMemberSummary`: the keys `avatar`, `avatarLarge`, `avatarSource`, `avatarLargeSource` are absent, `hasAvatar`/`hasAvatarLarge` are added, no `avatar*Version` (the list has them), everything else is as in the default. An avatar editor or any caller that PATCHes the whole object must use the default GET: a client DTO defaulting `avatar` to `""` would delete the image. |
| List stage timing | The profile handler accepts an optional fourth argument `measure(stage, run)` from Integration for public `GET /api/bots`. It runs `run` once and preserves its result or failure. The stages are `profiles.read` for the roster fetch, `runningBots` and `recentViews` for the separate concurrent reads (including the legacy timeline lookup), and `timeline` for aggregate per-profile timeline and view mapping. Omitting the callback runs each operation directly. Integration owns the measured durations and logging. |
| Active clone count (SC6) | `GET /api/bots` item carries `activeCloneCount: n` only when `n >= 1`; absent otherwise and while the Bot is being deleted. `createMemberProfileApi` takes the optional `seatClones` facade and reads its synchronous `activeCounts()` once per list, after the async reads; no facade or no method means no key. Display only. Contract: [seat-clones SC6](../seat-clones/README.md#sc6-active-clone-count). |
| Addressable clones (clone chat) | `GET /api/bots` item carries `clones: [{cloneId, number?}]` for the clones the Owner can address now; absent when none and while the Bot is being deleted. Read once per list from the `seatClones` facade `addressableClones()` (same cache and rules as `activeCounts()`); only these two keys are copied, so `sessionName` never leaves the Body. Contract: [clone chat](../conversation/clone-chat.md). |
| Appleの一覧利用 | [Apple利用側](../apple/README.md)は既HTTPのdeletingを任意fieldとして読み、trueのBotを予定の期待集合へ含めない。[予定集合の契約](schedules.md#名簿と予定の対象集合)を参照。fieldなしは従来のactiveとして扱う |
| 作成 | registry.create後にmemory.ensureScope。記憶領域や後段生成が失敗しても、保存済みBotを勝手に消さず元の例外を伝える。偽の会話を発行しない |
| character-sheet | 正本直下の画像だけを扱う既CharacterSheets契約を維持。runtime公開streamへAbortSignalを渡し、HTTP切断で取消、metadata前/headers後の失敗を元どおり扱う。draftを正本へ昇格しない |

モデル一覧、fast、停止/再起動、native、自動適用の判断と完了/再開はexecution。membersは公開configure/update/viewの入出力を使う。キロと初回移管境界を合わせ、update_self/update_botをexecutionへ重ねて移管しない。native接点を追加する時はその公開結果の契約を別途調整する。

初回共有差分はmcp-toolsの登録/委譲、http-bot-apiの専用handler呼出だけ。公開export/全9説明とschema/順序、profile/画像保存形式は保つ。設定値や全Botの起動指示を実環境へ配布する操作はこのsource分離に含めない。

## 限定検証

member-profilesが通常保存/configure委譲の分岐と元receipt/例外、表示の適用観測とavatar非露出、作成後の部分保存、Owner生成失敗を専用窓口で確認する。既MCP/席/HTTP、モデル反映表示、avatar/設定画stream、profile並行更新、削除受付を直接境界として確認。共有入口の新しい全面実装や全試験再走を追加しない。

## 独立更新後の画像とfresh読取

投影/profiles.readは画像4fieldを持たない。HTTPのprofile/画像/設定画の対象確認とMCP get_bot/get_selfはfresh readMemberから完全な単一profileを読み、投影だけのavatarを返さない。MCPはその後既共通整形で画像本文を外しhasAvatar/URLを返す。失敗503を404へ丸めない。

HTTP list output never contains avatar bodies. The facade defaults to the confirmed metadata snapshot; only a legacy snapshot missing version fields uses the existing full-profile fallback to calculate versions. That fallback retains `includeDeleting:true`, distinct method pins, confirmed-404 filtering and unknown/503 propagation. Its images are discarded by the list handler. Single-Bot `GET /api/bots/<id>` without `?avatar=omit` still returns the complete profile for editor re-crop; the four authenticated image routes retain their fallback and ETag behavior.

members/errors.mjsのnormalizeMembersErrorは既固定semantic prefix/コードだけをcode/statusへ変換する。自由message/stack/入力値をwireへ渡さず、未登録errorはruntimeの既generic fallbackへ。受理後outcome unknownを変更しない。部分保存後のeffect失敗でも可能な限り最新metadata投影を先に送って、保存済み状態を古い表示へ隠さない。元例外は保持し成功へ丸めない。

## Parent reads that need no roster or images (2026-11-26, members-roster-per-dispatch)

The parent's `bots.readCached` returns the ACK-completed projection of the live generation without a members call; only an unavailable projection or another generation re-snapshots (`profiles.read`), and an unconfirmed re-snapshot still fails 503 `MEMBERS_PROJECTION_UNCONFIRMED`. The conversation effect `members.profiles.read` uses it, so a dispatch no longer rebuilds 144 records (~475 records/s). The HTTP entry uses it for Owner `GET` feature routes outside `/api/rooms*` (Stage-4 F7; [integration](../integration/README.md)); internal seats, other methods and rooms keep the fresh read. `bots.readMemberSummary` sends `profile.read {botId, summary:true}` (no image bodies) for existence-only callers (seat-mcp, http-conversation-api, conversation observer `current`, requireMember, direct receipt, conversation execution effects) and repeats once without `summary` when an older child answers `MEMBERS_INPUT_INVALID`; every other error propagates unretried. `readMember` stays the full read for the single-profile GET, image routes and get_bot/get_self. No new connection; the projection and the facade stay the only roster owners.

## Default list snapshot

既`profiles.read {}`の一件ずつACKする投影profileへ、`avatarVersion` / `avatarLargeVersion` / `avatarSourceVersion` / `avatarLargeSourceVersion`を付ける。各値は既avatarVersionの空文字またはSHA256先頭16hex。largeは既HTTP同様`avatarLarge || avatar`を使う。画像4本文を送らず、既hasAvatar/hasAvatarLargeとpendingの意味は保つ。共通hash/cacheはavatar-value.mjsへ移し（cacheは古い順に1件ずつ捨てる4096件。全消しだと144名・約576文字列の名簿が256件ごとに空になり、snapshotのたびに約1MBを再hashしてmembers部品のCPUの約23%を使った、2026-11-26）、http-assets.mjsの既avatarVersion exportを維持する。

The parent uses the ACK-completed snapshot of the same generation/revision by default, avoiding one `profile.read` per Bot. `listForClient({omitAvatars:false})` remains an internal legacy fallback, with no HTTP opt-in. The handler emits all four avatar keys as empty strings alongside the version fields, taking existing versions before computing missing legacy versions. Required-string Apple decoders retain their list contract without transferring image bodies. Fresh single-profile reads, membership/pending rechecks, authorization and failure semantics remain unchanged.

Deployment: both `src/members-facade.mjs` and the imported `src/members/profiles-http.mjs` execute in the body in the current assembly ([residency inventory M08](../../parent-residency.md)). Republishing or replacing only the members child cannot activate this caller change. Body activation belongs to Trony's existing approval boundary; this patch does not migrate handlers or restart the body.

Coalescing (BugHub MEMBERS_IPC_CAPACITY, t20): every `profiles.read` and every projection-changing root used to queue its own full snapshot behind the running one, so N concurrent callers made N sequential snapshots of one ACK round trip per Bot each. Their root calls held parent IPC slots (64) for the whole backlog, and the next HTTP/MCP read was refused with 503 `MEMBERS_IPC_CAPACITY`. Now a caller that arrives while a snapshot is queued but not started joins it and gets its revision; the queued snapshot refreshes the registry when it starts, so it already includes every joiner's prior write. A caller that arrives while a snapshot is running still waits for the next one. At most one snapshot runs and one waits; the projection stream, its context (the first queued caller, still live because it awaits the same snapshot), revisions and failure semantics are unchanged. A failed shared snapshot fails all its joiners, as each would have failed alone. The parent projection accepts a newer `snapshot-start` while an older one is unfinished and drops the older one: the child sends one snapshot at a time, so it was abandoned (for example after an IPC timeout). Before, that start was refused with `MEMBERS_PROJECTION_INVALID` and failed one more read. An equal or older revision is still refused, and an unfinished snapshot is still never adopted.

Existence checks (2026-11-26): `profile.read {botId, summary:true}` returns the same fresh `{bot}` without the four image strings (`hasAvatar`/`hasAvatarLarge` kept, no version fields). The callers that only confirm a member exists or is authorized (seat identity, conversation `current`, `requireMember`, direct receipt, HTTP `exists`) read about 1 MB per Bot without it. An older child rejects the field with `MEMBERS_INPUT_INVALID`, so the parent retries without `summary`. The roster snapshot itself is not skipped inside the child: only the parent knows whether its projection is still available (`projection.unavailable()` can run while the same child stays alive). Every roster-changing root already snapshots before it returns, so a conversation dispatch may read the parent's available same-generation projection instead of asking the child for a new snapshot.

単一配列をIPCへ追加せず、既streamの一件ごとの16MiB上限とactual completion寿命を維持する。600名metadataが合計16MiB超でも一snapshotで扱う。全体図の既registry接続内の修理なので、全体のport追加はない。

## Model pill display label (`feat-chat-model-pill-display-label-20261229`, design)

Owner, 2026-12-29 11:58 JST: the chat composer's model pill (configured model and `activeFallback`) shows the same name as the Fallback Settings screen (`gemini-pro-orchestrator` -> `Orchestrator (Carbon)`) on all four OSes, from the first chat paint.

The Settings name is the model catalog's `display_name` (`LiveModelCatalog`, `GET /api/models`). A catalog read spawns a CLI query and has taken over 100 s, so the Bot list never awaits one.

```mermaid
flowchart LR
  Reads["every successful catalog read<br/>(Settings, model change, miss fill)"] --> Labels["execution: LiveModelCatalog<br/>labels per harness, memory only"]
  List["members.profiles-http<br/>GET /api/bots, GET /api/bots/:id"] -->|"labelOf(harness, model), synchronous"| Labels
  Labels -->|"miss: one background read per CLI harness"| Aiterm["Aiterm CLI catalog"]
  Labels -->|"labels changed"| Events["integration: /api/events topics ['bots']"]
  List -->|"modelLabel"| App["apps: composer pill"]
```

### Contract

| Port | Shape and failure | Owner |
| --- | --- | --- |
| `labelOf(harness, modelId)` | Synchronous, never throws, never waits: `string` (the trimmed `display_name`, stored only when it is a non-blank string, never `""`) or `null`. A miss starts one background `forHarness(harness)` (single flight per harness), only for the CLI catalog harnesses (`CATALOG_HARNESSES`). That excludes retired or unknown harness names and `gemini-web`: its list read drives a browser tab and, signed out, runs the auto-login and opens the Owner's login pane, so a Bot list request must never start it. Its labels come only from reads someone asked for (Settings, model change); until then the raw ID shows. After a read ends (success or failure) a further miss of the same harness starts no new read for 10 minutes, so an unknown or removed model cannot cause a read per list request. A failed read keeps the labels already held. `HARNESS_NOT_INSTALLED` (including the start-up `checking` state, which spawns nothing) does **not** start the quiet time, so the next miss asks again. The map is updated inside `forHarness`, so every successful read feeds it. This is the contracted port `model-catalog`: `execution` `provides` it, `members` `uses` it (both `module.json`s and the execution catalog doc change with the implementation). | execution (model catalog) |
| `watchLabels(listener) -> stop` | Called with the harness whose label map changed. | execution |
| `GET /api/bots` item; `bot` of `GET /api/bots/:id`, `POST /api/bots` and `PATCH /api/bots/:id` | `modelLabel` beside `model`, and `activeFallback.modelLabel` beside `activeFallback.model`. The key is absent when the model is empty, the label is unknown, or no catalog port is wired. `model` stays the only value saved or sent back; `modelLabel` is never an input. `createMemberProfileApi` takes an optional `models` port. | members |
| wiring | Body passes the catalog to the Bot API; a label change sends `{all:false, topics:['bots'], botIds, roomIds:[]}` for the listed Bots whose harness or fallback harness (`readSeatFallback`) is that one, and nothing when there are none. Without `roomIds`, `http-events` widens the event to a full reload. | integration |
| pill text | `nonEmpty(modelLabel) ?? model`; while `activeFallback` is present, `nonEmpty(activeFallback.modelLabel) ?? activeFallback.model` and never the configured `modelLabel`. Windows and Linux/Android share one `BellTeam.Core` helper. An empty model keeps today's default wording; effort and fast mark are appended as today. An older Body sends no key, so the raw ID shows. | each app |

### State (one harness's labels)

| State | Event | Next |
| --- | --- | --- |
| empty (Body start) | `labelOf` miss, CLI catalog harness | reading; the response has no key |
| empty or held | `labelOf` miss, any other harness (`gemini-web`) | unchanged; the response has no key |
| reading | `labelOf` miss | reading (no second read) |
| reading | read succeeds | held; watchers called if the map changed |
| reading | read fails | previous map (or empty); quiet for 10 minutes |
| reading | `HARNESS_NOT_INSTALLED` / still checking | previous map (or empty); not quiet |
| held / empty, quiet over | `labelOf` miss, CLI catalog harness | reading |
| any | another successful catalog read | held with the newer map; watchers called if changed |
| any | Body restart | empty |

No persisted state and no guard: nothing is refused. Limits: the first list after a Body restart can show raw IDs until the background read ends and the `bots` event makes the app read again; a renamed model keeps its old label until some catalog read happens; a remote terminal seat is labelled from the Body's catalog and shows the raw ID when that catalog does not know it.

### Effort-suffixed Antigravity IDs

Cause (live, 2026-12-29 20:31 JST): the Antigravity catalog now lists model families with `efforts[]` (`claude-sonnet-5-5` with `low|medium|high`), while saved profiles and fallback entries still hold the older row IDs (`claude-sonnet-5-5-medium`). `labelOf` looks up the exact ID, so every such Bot had no `modelLabel`.

Aiterm states that for Antigravity "id is a family; older effort-including IDs stay accepted" (`agent_models`); its rows are `<family>-<effort>`. `execution` reads that older form when it fills the label map:

```mermaid
flowchart LR
  C["Aiterm agent_models antigravity-cli<br/>models[] {id, display_name, efforts[]}"] --> H["execution: holdLabels"]
  H --> E["id -> display_name"]
  H --> A["antigravity only: id-effort -> display_name<br/>for each effort of that model"]
  E --> M["labels(antigravity)"]
  A --> M
  S["saved model (unchanged)"] --> L["labelOf: exact lookup (unchanged)"]
  M --> L
```

| Input | Result |
| --- | --- |
| a listed `id` | its `display_name`; a listed ID always wins over a composed one |
| `<id>-<effort>`, effort in that model's `efforts[]`, harness `antigravity` | that model's `display_name` (`claude-sonnet-5-5-medium` -> `Claude Sonnet 5.5`) |
| a suffix the model does not list, a model with no efforts, a family no longer listed | `null`: the raw ID shows; a new read at most once per 10 minutes, as before |
| any other harness | exact ID only |

- Port `model-catalog` keeps its shape: `labelOf` / `watchLabels` and their callers do not change. No new state or event: the composed keys live in the same map and are compared by the existing change check.
- Member profiles now read and save the old form as the family ("Old Antigravity model names" above); this label rule remains for names held outside a member profile, such as fallback entries. The pill appends the saved effort field as today.
- Not taken: an alias field on `aiterm.agent-models.v1` would put the rule in its owner, but needs an Aiterm release for a mapping the current `efforts[]` already carries; rewriting saved profiles and fallback settings changes stored values and launch input in two other modules. If Aiterm changes the older form, the label falls back to the raw ID; nothing else depends on it.

