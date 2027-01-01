# 設定・Ownerプロフィール・メンバー画像

[全体図](overview.md) / [設定の機能図と利用者の導線（正本）](settings-user-flow.md) / [状態と同期](state-and-sync.md) / [メンバー・ルーム編集](members-and-rooms.md) / [関数索引](function-index.md)。固定sourceは全体図に記載。以下のファイル名は`ios/BellBot/BellBot/`からの相対名。

## 設定画面の責任

```mermaid
flowchart TD
  Settings["SettingsView"] -->|"compact（iPhone）"| Phone["SettingsPhoneView<br/>NavigationStack + 項目一覧（insetGrouped）"]
  Settings -->|"regular（iPad・Mac）"| Split["SettingsSplitView<br/>左に項目（sidebar）、右に選んだページ"]
  Phone --> Page["SettingsPageView(page)"]
  Split --> Pane["SettingsDetailPane<br/>右ページと、ページ内の行を積む自前のNavigator"] --> Page
  Home["SettingsHomeState<br/>全項目の一行・札・要対応を読む"] -.-> Phone
  Home -.-> Split
  Page --> Profile["プロフィール: ProfileEditor<br/>Ownerだけのdraft"]
  Page --> AI["AIの認証: HarnessAuthenticationList"]
  Page --> Fallback["Fallback: RateLimitFallbackView"]
  Page --> Memory["メモリ制御: MemoryBudgetView"]
  Page --> Summary["仕事の要約を書くAI: BackgroundAgentEditor"]
  Page --> Terminals["端末: TerminalListPage<br/>terminals.md"]
  Page --> OnePw["外部連携の1Passwordの行（返す旧本体だけ）: OnePasswordSettingEditor"]
  Page --> Rules["チームの決まり: UserRulesPage<br/>読む表示 + 全文編集のsheet"]
  Page --> Ratchet["禁止ルール: RatchetRulesPage<br/>組み込み（読むだけ）と追加（全文編集のsheet）"]
  Page --> Mcp["MCP: McpInventoryPage<br/>商用標準（読むだけ）と個人用（追加・削除）"]
  Page --> Features["追加機能: FeatureSettingsList / Editor（1Passwordを除く）"]
  Page --> Push["通知: NotificationSettingsPage<br/>4状態と状態ごとの主ボタン1つ"]
  Page --> Session["接続: host・ログイン方法<br/>AppStore.changeServer / signOut"]
  Page --> Opening["表示: 会話の開き方Picker<br/>AppStorage conversationOpening<br/>言語Picker（端末の言語に合わせる＋43言語の自称）AppLanguage"]
  Page --> Billing["利用と課金: SubscriptionCard / BillingStore"]
  Page --> Retention["古いデータ: DataRetentionPage<br/>下の Old data"]
  Page --> Update["アップデート: UpdateContent(store.updates)"]
  Page --> About["このアプリについて: Bundleの版・接続先"]
  Page --> Control["全体停止: AppStoreのAI停止状態<br/>赤い別グループ"]
```

札は`BellBadge`（`Design/BellTheme.swift`）、サブページの先頭は`SettingsSubHeader`、主ボタンは`SettingsMainButton`、枠は`settingsSubPage()`（[型](settings-user-flow.md#49b-サブページの型すべての設定のサブページ)）。追加機能の編集は、保存した値を「登録済み」＋「変更」で出し、通常の保存値は閉じた「詳細」にだけ出す。端末の詳細は先頭に札3つ（つながるか・SSH鍵・sudo鍵）。

項目は`SettingsPage`（題名・旧来の一行・SF Symbol・色・`accessibilityID`）が一か所で持つ。一覧の各行はアイコン・題名・いまの状態の一行・札で、一行と札は`SettingsSummary`（純関数）が`SettingsHomeState`の読んだ値から決める（旧来の一行は、まだ読めていない時・データを返さない旧本体の時だけ）。一覧の最上段に要対応の帯（失敗・ログインし直す・確認できません・更新あり・停止中、`settings-attention-<項目>`）。各ページの先頭は`SettingsPageHeader`（札・状態の一文・主ボタン。Mac/iPadはページの題も）。Mac/iPadでページ内の行は右ページの`SettingsPageNavigator`へ積み（窓の詳細列の自前のNavigationStackへ積むと設定の列ごと置き換わるため）、iPhoneは従来のNavigationLink（`SettingsNavLink`が両方を受け持つ）。失敗は`SettingsBanner`で平易な文を出し、生の文は「詳細」の中だけに置く。全体停止は一覧の最下部の単独グループで赤く表示する。プロフィールはsheetでなくページとして開き、保存ボタンはフォームの中で、結果はそのすぐ下に出す。通知の状態は`BellNotifications`の`authorization`（OS）・`registered`・`failure`と、サーバーの機能設定から`NotificationState.decide`が決める。会話の開き方はrise/fadeの端末設定で、HTTPへ保存しない。表示ページの言語は`AppLanguage`（Core/AppLanguage.swift）が持つ：「端末の言語に合わせる」（既定）＋config/i18n-locales.jsonの43言語を各言語の自称（`Locale.localizedString(forIdentifier:)`）で並べ、選んだ値はUserDefaults（`bellteam.appLanguage`）と`AppleLanguages`へ書き、再起動なしで即座に反映する：`LiveBundle`（`Bundle.main`の差し替え）が選んだ.lprojから全文言を引き、モジュール内の`String(localized:)`は同じ.lprojと選んだロケールで引き、`LiveLanguage.revision`が変わると各窓の根が`.liveLanguage()`で組み直される（根の`\.locale`も更新）。選んだ直後に`AppStore.refresh`と`refreshSettings`を読み直し、サーバーの文も新しい`Accept-Language`で返る。文言を保つ`static let`は持たず、起動時に固定される文字列・書式を作らない（`static var`で毎回引く）。上書き中だけ`BellAPI.request`が`Accept-Language`を付ける。端末の言語に戻すと両方を消す。HTTPへ保存しない。Cloudflareの時だけ接続ページにログアウトを出す。UI試験は`settings-profile`と`settings-row-<page>`で入る。DEBUGの`-bellbot-preview-settings <page>`は試料データ（`AppStore.prepareSettingsPreview`）でそのページを開く。認証・購読・通知の実装全体は[全体図](overview.md)と[索引](function-index.md)へ接続する。

## Old data (data retention)

`Views/DataRetentionView.swift` and `Core/DataRetention.swift`. The contract is [data-retention.md "Settings screen and HTTP"](../runtime/data-retention.md); Apple keeps no copy of the policy. Place: server management, `SettingsPage.retention` (`settings-row-retention`), same page on iPhone, iPad and Mac.

```mermaid
flowchart LR
  Home[SettingsHomeState] -->|GET /api/retention| API[Body]
  Home -->|404 / 503: no entry| List[settings list]
  Page[DataRetentionPage] -->|reads the same answer| Home
  Page -->|PUT /api/retention/policy| API
  Page -->|POST /api/retention/destination, 90 s| API
```

| State \ event | GET ok | GET 404/503 | save / connect | refused (400/422) | Drive code waiting |
| --- | --- | --- | --- | --- | --- |
| Unknown (entry hidden) | Shown | Hidden | - | - | - |
| Shown | Shown, saved values | Hidden | Busy | - | - |
| Busy (buttons off) | - | - | - | Shown, reason from the closed list, input kept | - |
| Busy, answered 200 | Shown after GET | Hidden | - | - | - |
| Shown with `signIn` | Shown | Hidden | - | - | GET every 5 s while the page is open |

When the server lists the `lattice` kind, its period row carries one line: finished plans older than the period lose details and notes, titles and dates stay, a Git-history copy remains.

A failed GET other than 404/503 shows the entry and the page says it could not be read, with a reload button. `waiting: no_choice` replaces the delete sentence. `policy: null` selects nothing and save stays off. No confirmation dialogs.

## Shared rate-limit fallback

`RateLimitFallbackView` owns an in-memory draft scoped to this settings page and the current server. Usage owns the saved record. The existing model catalog supplies picker labels and effort options. Saved IDs remain visible if the catalog changes.

```mermaid
flowchart LR
  Settings[SettingsPageView] --> Page[RateLimitFallbackView]
  Page -->|GET /api/models| Catalog[Model catalog]
  Page -->|GET /api/settings/rateLimitFallback| Usage[Usage settings]
  Usage -->|revision and ordered patterns| Draft[Saved snapshot and local draft]
  Auth[HarnessAuthenticationList] -->|Exact account snapshot| Page
  Page -->|Ordered steps, Claude knownLimited and other provider scopes| Active[First usable fallback after a limited home]
  Active -->|Tint and emphasize the active row| Page
  Draft -->|edit and validate home overlap| Page
  Page -->|PATCH full draft and expectedRevision| Usage
  Usage -->|success: replace saved snapshot| Draft
  Usage -->|409 or unclear write: keep draft and read latest| Review[Review latest saved list]
  Review -->|Use saved list or explicitly save draft using latest revision| Page
```

A missing route or older Usage component gets an unavailable message. Read failures show the reason and retry. The page does not retry writes automatically. An empty list is a valid draft and clears the shared setting when saved. The [Usage HTTP contract](../usage/rate-limit-fallback.md) defines revision and matching behavior. For Claude steps, Apple reads the [Execution-owned `knownLimited` projection](../integration/README.md#account-limit-reset). An exact model-family row takes precedence over `all`. Execution projects live confirmed rows and a null recovery time is still limited. An empty array means clear. When the older server omits the projection, Apple leaves the pattern unhighlighted if deciding its active row would require that missing Claude result.

## メモリ制御（memory-budget PR 3）

`Views/MemoryBudgetView.swift`（`Core/MemoryBudget.swift`）。AIページ（`SettingsPage.ai`）のカード。契約は[execution/memory-budget.md](../execution/memory-budget.md)。オーナーだけが使え、403・404・503は「この版では設定できない」と表示する。

```mermaid
flowchart LR
  V[MemoryBudgetView] -->|GET/PATCH expectedRevision| S["/api/settings/memoryBudget"]
  V -->|GET| C["/api/settings/memoryBudget/container"]
  V -->|"POST limitGb + confirmContainerRestart (自動再送しない)"| A["/apply-container"]
  A -->|operation.requestId| P["GET /apply-container/:id (2秒、失敗時は倍々で30秒まで、無期限)"]
  P -->|phase completed or failed| V
```

- 設定値（limitGb・早期休止・催促保留・休止までの分）は画面内draftで、保存は`expectedRevision`付き。409と500は保存済みの値を読み直して見せる。早期休止＜催促保留を画面側でも確かめる。
- コンテナ上限の反映は確認ダイアログ（BellTeamの再起動）の後だけ。POSTの結果が分からない時は再送せず、サーバーが持つ操作を読み直す。再起動中の接続断は照会を続け、`completed`か`failed`で止まる。`failed`はサーバーが元の上限へ戻したか（rollback）を添えて表示する。

## AIが話す言語

契約は[owner-language.md](../../owner-language.md)。表示ページのアプリの言語のすぐ下に置く。アプリの表示言語とは別の、サーバーに1つの値。

```mermaid
flowchart LR
  Get["GET /api/owner の language"] --> Store["AppStore.owner.language"]
  Store -->|"無い / null（旧本体）"| Hidden["項目も見出しも出さない"]
  Store -->|"\"\" か言語id"| Picker["表示ページの選択"]
  Picker --> Patch["PATCH /api/owner {language}（それだけ）"]
  Patch -->|"成功"| Store
  Patch -->|"失敗"| Reread["GET /api/owner で保存値へ戻し、エラー文を出す"] --> Store
```

| 状態 | 事象 | 次 |
| --- | --- | --- |
| 保存値を表示 | 選ぶ | 保存中（選んだ値を表示、二度目は受けない） |
| 保存中 | 成功 | 返った値を表示 |
| 保存中 | 失敗 | 読み直した値とエラー文を表示（読み直しも失敗なら前の値） |
| 保存中 | 認証失敗 | ログイン画面 |

プロフィールの保存は`language`を送らない。

## Ownerと規範のdraft

| 所有と操作 | 確認した処理 |
| --- | --- |
| ProfileEditorの@State | name/profile/xUrl/githubUrl/avatar、links配列、cropSource、saving/errorText/saved（決まりは持たない） |
| load | name/profile/URL/avatar/linksをstore.ownerから複製。Ownerを別GETする処理はここには無い（決まりのGETは`SettingsHomeState.loadRules`） |
| リンク | LinkDraftのlabel/urlを編集。追加は空の要素、削除は配列index。送信時OwnerLinkRequestへmap |
| 画像 | AvatarImagePicker → AvatarCropEditorの既存形式callback → avatarへrender文字列。写真選択自体は本体へ保存しない |
| 検査 | saveでnameの空白除去後が空ならerrorText。保存ボタンはsavingで無効 |
| 取消・未保存 | 明示キャンセルはdismiss。Owner/規範へ書き込まない。未保存変更を確認する状態・dialog、AppStoreへのdraft退避は定義されていない |
| エラー | 認証失敗はrequireLogin。Owner PATCHの失敗は「プロフィールを保存できませんでした。入力は残っています」＋operationFailureMessageでdraftを保持。PATCH成功後の一覧refreshの失敗は「プロフィールは保存しました。画面の表示を更新できませんでした」 |

```mermaid
flowchart TD
  Draft["ProfileEditor.save<br/>名前を検査・draftから要求を作る"] --> OwnerPatch["PATCH /api/owner<br/>name・profile・画像・URL・links"]
  OwnerPatch --> Refresh["AppStore.refresh<br/>共通一覧とOwnerを再取得"]
  Refresh -->|"成功"| Done["AppStore.ownerが画面へ反映<br/>「プロフィールを保存しました」"]
  OwnerPatch -->|"失敗"| Error["「保存できませんでした」・draftを保持<br/>認証失敗はrequireLogin"]
  Refresh -->|"失敗"| Saved["「プロフィールは保存しました。表示の更新だけ失敗」<br/>Ownerは戻さない"]
```

OwnerResponseを受けても、その戻り値を直接store.ownerへ適用しない。通常の画面反映は後続refreshから。refreshの失敗時にOwner PATCHを取り消す呼出しは無い。

### チームの決まり（規範）

`Views/UserRulesView.swift`。テキストの正本はサーバーの`/api/user-rules`で、`SettingsHomeState.rulesText`が一か所で持つ（ホームの行・ページ・編集sheetが共有）。ページは`UserRulesDocument.parse`（`Core/UserRules.swift`）でRULES形式を読む：`SECTION <topic>`の見出し、`RULE <id>`の項目、`PURPOSE/FACT/WHEN/DO/MAY/NEVER/EXCEPT/WHY/DEFAULT/YOU ARE`の節の行（1行に並ぶ節は`; KEYWORD:`か空白2つ＋`KEYWORD:`で分ける）（字下げした続きの行は直前の節へ連結、`FORMAT`の説明と`RULES … v1`の行は決まりでない）。形式でない行（普通の箇条書き）はそのまま出す。「編集する」は全文エディタのsheetを開き、保存は`PUT /api/user-rules`（診断pathは`/api/user-rules`、PUT）。失敗は「決まりを保存できませんでした。入力は残っています。プロフィールには影響しません」とボタンの下に出す。ページは`SECTION <topic>`を見出し（`#`の注記付き）、`RULE <id>`をカードの頭に、すべての節を札付きで英文のまま出す。`NEVER`の札は赤。

### 禁止ルール（Ratchet）

`Views/RatchetRulesView.swift`・`Core/RatchetRules.swift`。ページが自分の状態（`RatchetRulesSnapshot`）を持ち、`GET /api/ratchet-rules`で組み込み（読み取り専用のカード）と追加（`custom.text`・`custom.hash`・カード）を読む。契約の正本は[web/ratchet-rules-api.md](../web/ratchet-rules-api.md)（アドミ）。ファイルは触らず、ほかの製品の内部を読まない。

```mermaid
flowchart LR
  Page["RatchetRulesPage<br/>GET /api/ratchet-rules"] --> Edit["RatchetRulesEditor（sheet）<br/>追加ルールの全文"]
  Edit -->|検査する: POST .../validate| Result["errors[{line,message}] か「問題ありません」"]
  Edit -->|保存: PUT {text, expect=読んだhash}| Out{"RatchetSaveOutcome"}
  Out -->|200 saved| Page
  Out -->|409 conflict| Latest["GETし直して最新を持つ。入力は残す"]
  Latest -->|最新の内容に置き換える| Edit
  Latest -->|入力した内容で上書きする: expectを最新hashへ| Edit
  Out -->|422 invalid| Errors["行ごとの errors を表示。保存されない"]
```

保存の答えは`BellAPI.saveRatchetRules`が`loginResponse`で状態と本文を取り、`RatchetSaveOutcome.read`が200/409/422だけを契約の答えとして読む（既存の`put`は409/422の本文を捨てるため使わない）。401は認証切れ、ほかの状態は設定の保存と同じ文のエラー（結果が確かでない時は「操作の結果を確認できませんでした」）。保存成功は`PUT`の`hash`・`rules`と送った全文でページを更新して閉じ、ページに「保存しました。次のツール呼び出しから効きます。」を出す。要求の間は入力欄と閉じるボタンを止める。読み込みの失敗は理由と「読み直す」。ホームの一覧の行は固定の一行（ライブ状態なし）。iPhone・iPad・Macは同じ画面（`SettingsPage.ratchet`、`settings-row-ratchet`）。

### MCP（Mcp inventory）

`Views/McpInventoryView.swift`・`Core/McpInventory.swift`。契約の正本はアドミの`docs/mcp-inventory-contract.md` Rev 2（`bellteam.mcp-inventory.v1`）。ページが自分の状態（`McpInventory`）を持ち、`GET /api/mcp-servers`で`items`と`sync`を読む。環境変数・ヘッダーの値は来ない（キー名だけ）。Ownerだけが使える（Botの口は`403 MCP_INVENTORY_OWNER_REQUIRED`）。置き場は設定の「接続と外部連携」の「MCP」（`SettingsPage.mcp`、`settings-row-mcp`）。iPhone・iPad・Macは同じ画面。

```mermaid
flowchart LR
  Page["McpInventoryPage<br/>GET /api/mcp-servers"] --> Com["商用標準（変更不可）<br/>origin=commercial。追加・削除なし"]
  Page --> Per["個人用<br/>origin=personal"]
  Per -->|"managedBy=host_file / cli_config"| RO["札「ホスト配置」「CLI直接登録」。読むだけ"]
  Per -->|"editable=true"| Del["削除（確認）: DELETE /api/mcp-servers/:id"]
  Page -->|"個人用MCPを追加"| Add["McpAddSheet<br/>id・名前・stdio(command+args+env) / http(url+headers)"]
  Add -->|"POST /api/mcp-servers"| Out{"McpWriteOutcome"}
  Del --> Out
  Page -->|"sync.state=apply_failed: 再同期"| Sync["POST /api/mcp-servers/sync"] --> Out
  Out -->|"200/201"| Reload["GETし直す（sync.stateを読む）"]
  Out -->|"400/403/404/409/413/422"| Why["理由を日本語で表示。入力は残る。何も変わらない"]
```

状態は持たずサーバーが持つ（`McpInventorySync`: Synced / Applying / ApplyFailed）。書き込みの後は必ず`GET`し直して`sync`を表示し、`apply_failed`ならエラー文と「再同期」を出す（次の追加・削除やBot再起動でも自動で抜ける）。書き込みは`BellAPI.loginResponse`で状態と本文を取り、`McpWriteOutcome.read`が200系と契約の拒否（`MCP_ID_RESERVED`・`MCP_ID_CONFLICT`・`MCP_NOT_EDITABLE`・`MCP_NOT_FOUND`・`MCP_INPUT_INVALID`）を読み分ける。401は認証切れ、ほかの状態は設定の保存と同じ文のエラー。追加フォームは引数を1行1つ、環境変数を`KEY=値`、ヘッダーを`名前: 値`で1行ずつ書き、形が違う行は送らずに行番号を示す。IDの形・予約語・ループバックのポートなどの検査はサーバーが持ち、クライアントは複製しない。要求の間は入力欄とボタンを止める。注記: 変更は待機中・新しく起動する席へ自動で反映される／gemini-webの席は個人用MCPでなくクラウドの`@Bellteam Mcp`を使う／MCPの本体の置き場はこの画面では扱わない。

### 役職（Job titles）

`Views/JobTitlesView.swift`・`Core/JobTitles.swift`。契約の正本は[members/job-titles.md](../members/job-titles.md)（HTTP表）。`diff`と`affectedBots`はサーバーが計算し、クライアントは差分を作らない。`job-titles`変更通知topic（SSE `messages`の`topics`）を受けると`AppStore.jobTitleChanges`が流れ、ページ・設定ホームの承認待ち件数（行のバッジ）・Botエディタの役職ピッカーが読み直す。再接続（`ready`）と全更新でも流れる。

```mermaid
flowchart LR
  Page["JobTitlesPage<br/>GET /api/job-titles + GET /api/job-title-requests?state=pending"] --> Req["申請カード: reason・diff・affectedBots"]
  Req -->|承認/却下| One["POST /api/job-title-requests/:id/approve|reject"]
  Req -->|まとめて| Bulk["POST /api/job-title-requests/decision {ids,decision}"]
  Page -->|追加/編集/削除（sheet, baseVersion付き）| Edit["POST/PUT/DELETE /api/job-titles"]
  Edit -->|409 JOB_TITLES_CHANGED| Page
  Bot["BotEditor 役職Picker"] -->|PUT /api/bots/:id/job-title| Page
```

承認・却下が拒否された時（単発の失敗、または一括の`results[].error`。`JobTitleDecisionResult.failureText`が`id: code`を行にする）は、ページの`decisionError`に入れ、赤いバナー（`job-title-decision-error`、文言は「操作を完了できませんでした。…」、詳細に拒否理由）を次の操作まで残す。読み込みの`error`とは別の状態で、`load()`は消さない（消すと拒否が無言になる）。成功時は「反映しました。」。

Bot DTOは`position`と`assignment`（同値、`assignment`優先）・`jobTitleId`・`jobTitle`を読み、画面の「担当」は`Bot.position`に`assignment`を入れて表示する。保存は`position`だけを送る（job-title前のサーバーは未知のキーを拒否するため）。

## AIControlCard

状態の所有者はAppStore。表示部品は`control.state`の4値をstatus(for:)で文言化し、Toggleを`setAIControlPaused`へ渡す。更新中はToggleを無効化する。stopping/unconfirmedは状態更新ボタン、aiControlが無く未読込中でもなければ再確認ボタンを表示する。unconfirmedの未確認Bot IDは件数だけを画面へ出す。

初回taskは`refreshAIControl`。PATCH失敗からのGET、readの順序とepoch、SSE `ai-control`、背景停止は[状態図](state-and-sync.md)を参照。画面が独自に停止済み値を作る処理は無い。

## 追加機能のdraft・秘密値・保存

```mermaid
flowchart TD
  List["FeatureSettingsList<br/>AppStore.featureSettingsを列挙"] --> Editor["FeatureSettingEditor"]
  Editor --> Read["loadSettings<br/>GET /api/settings"]
  Read --> Draft["enabled / fields / values<br/>非secretはvalue、secretは空"]
  Draft --> Write["save<br/>空secretを要求から除外"]
  Write --> Clear["画面のsecret値を消去"]
  Clear --> Patch["BellAPI.updateSetting<br/>保護sessionでPATCH /api/settings/:id"]
  Patch --> Session["GET /api/session<br/>AppStore.authModeを更新"]
  Session --> Reload["GET /api/settings<br/>AppStore.featureSettingsを更新"]
  Reload -->|"currentSetting.errorなし"| Close["dismiss"]
  Reload -->|"反映errorあり"| Stay["画面に反映エラーを表示"]
  Read -->|"失敗"| Error["errorText・再読込ボタン<br/>初回成功前は編集と保存を出さない"]
  Patch -->|"失敗・結果不明"| Error
  Session -->|"失敗"| Error
  Reload -->|"失敗"| Error
```

| 状態・操作 | 返却先と保持 |
| --- | --- |
| 一覧（`onePassword`） | 行は題名と状態バッジ（アイコン付き）。反映errorはcodeを付けずサーバーの平易な文だけ。行は`FeatureSettingDestination`が`OnePasswordSettingEditor`へ渡す。項目が無い旧本体の一覧には何も増えない |
| 一覧 | taskでrefreshSettings。読み取れない時はerrorText。各settingのstatusText、error.code/messageを表示 |
| 初回読取 | loaded=falseではフォーム項目を出さず、保存も無効。成功したsettingsに編集対象IDが無ければinvalidResponse |
| currentSetting | AppStore.featureSettingsから同IDを検索し、無ければ引数setting。反映error表示はこの現在値、編集中のenabled/valuesは別の@State |
| loadSettings成功 | fields/enabled/valuesを置き換え、loaded=true、errorText=nil。再読込成功も入力をこの読取値で置換 |
| 後続読取失敗 | loadedや既存fields/valuesを消す処理なし。errorTextを表示 |
| save | 秘密項目の空文字を送らない。他の項目は空でも送る。画面の秘密値はHTTP前に消す。PATCH応答のsettingは直接適用せず、sessionとsettingsを再取得 |
| 保存失敗 | 非秘密のdraftは残る。秘密値は既に消去済み。operationFailureMessageとsecretWrite診断。認証失敗はrequireLogin |
| 非active・画面終了 | clearSecrets。非秘密draftをAppStoreへ退避する経路は無い |
| 取消・未保存 | navigationで戻る。専用取消ボタンや未保存確認dialogは定義されていない |

### 1Password連携（`onePassword`、usage #838）

契約は[secret credentials「Settings 1Password連携 token field」](../usage/secret-credentials.md#settings-1password連携-token-field-2026-11-09-owner-ask-trony-un-hold)。Webの設定画面（`web/onboarding.js`）と同じ文・同じ状態にする。`FeatureSetting`は`guide`と`connection`を省略可・読めなければnilで読み、旧本体や崩れた本体でも一覧の読込を失敗させない。現行の本体は`onePassword`項目を返さないので、この節は返す旧本体だけに当たる。

```mermaid
flowchart TD
  List["設定の「外部連携」: 1Passwordの行（札 = 連携中・未連携・失敗）<br/>項目を返さない本体には行が無い"] --> Editor["OnePasswordSettingEditor<br/>Form（ヘッダ・案内・token・主ボタン）"]
  Editor --> Load["load: GET /api/settings<br/>enabled初期値 = enabled または 未設定"]
  Load --> View["ヘッダ: バッジ（連携中/未連携/失敗）<br/>連携中: 読める保管庫と鍵の数の一行<br/>案内: 未連携は開く、連携中は「作り方を見る」の中<br/>開いた時に失敗済みなら、結果の一行に1回だけ出す"]
  Editor --> Save["保存して連携を確かめる"]
  Save --> Check["OnePasswordState.tokenProblem<br/>ops_で始まらなければ送らない"]
  Check --> Patch["updateSetting<br/>PATCH /api/settings/onePassword {enabled, values:{token}}<br/>待つ間: ボタン「連携を確かめています…」（無効）＋結果の一行「1Passwordにつないで確かめています…」"]
  Patch -->|"応答 {setting}"| Line["OnePasswordResult.saved<br/>結果の一行（主ボタンの上）: 連携できました。+保管庫の一行（緑）/ 連携できませんでした。+error.message（赤）/ 連携を解除しました。"]
  Patch --> Reload["GET /api/settings<br/>store.featureSettings更新 → バッジ再計算"]
  Reload -->|"OnePasswordResult.refreshed"| Line
  Patch -->|"失敗（拒否を含む）"| Err["結果の一行は空。平易な文とsecretWrite診断（tokenは消去済み）"]
```

| 状態・部品 | 内容 |
| --- | --- |
| `OnePasswordState` | `error`があれば失敗、無くて`status=='enabled'`なら連携中、他は未連携。バッジは連携中=緑・未連携=灰・失敗=赤。接続の一行は連携中だけ（`connection`が無ければ「1Passwordにつながっています。」、鍵0件はWebと同じ次の一手の文） |
| 案内 | `guide.steps`を順に表示し、`link`は`https`の時だけ開く（`FeatureGuide.openableLink`）。連携の状態が変わった時だけ開閉し、読んでいる途中の案内は閉じない |
| token欄 | `SecureField`、`privacySensitive`、保存後も画面に返さない（一覧のtokenは空）。非active・画面終了で消す。空のまま保存できるのは、設定済みで連携の切替だけの時 |
| 保存 | `ops_`の検査（前後の空白は除く）→ PATCH → 一覧を読み直してバッジを更新。PATCH成功後に読み直しだけ失敗した時は「保存しました。表示を更新できませんでした」。非冪等の自動再送なし |
| 結果の一行（`OnePasswordResult`、Webの`showOnePasswordResult`と同じ） | 主ボタンの上、空の時は高さを取らない。確かめる間は`checking`で、一覧の再取得は上書きしない。確かめた後はPATCH応答の`setting`だけで決める（連携できました。+`connection`があれば保管庫の一行 / 連携できませんでした。+`error.message` / 連携を解除しました。）。拒否された要求（HTTPエラー）は空にし、理由はフォームのerror。失敗の理由はこの一行にだけ出し、ヘッダには出さない。画面を開いた時と一覧の再取得では、失敗なら出し、消えた失敗は隠し、他は変えない（`refreshed(by:)`）。旧本体は`{setting}`の形が同じなので変化なし |
| 旧本体 | `onePassword`項目が無い一覧は従来のまま（行も編集も増えない） |

試験は`TerminalsTests`（読込・バッジ・`ops_`・https・結果の一行）と`TerminalsUITests.testOnePasswordSettingBadgeGuideAndTokenCheck`。

## 仕事の要約を書くAI

`Views/BackgroundAgentSettingsView.swift`。ミカの公開契約v1（`/srv/bellteam/bots/bot-203444ca/docs/background-agent-settings-20261105.md`）を使う。追加機能の`FeatureSetting`には混ぜず、設定画面の独立した項目「仕事の要約を書くAI」（`SettingsPage.summary`、ページ本体は`BackgroundAgentEditor`）にする。AIの認証ページのカードは無い。ホームの一行は選択（「Claude · haiku · CLIの既定」）か未設定。

| 段階 | 入出力 |
| --- | --- |
| 読取 | `GET /api/settings`のトップ`backgroundAgent`を`AppStore.backgroundAgent`へ。キーが無い応答は旧版として編集不可、`{revision:null,selection:null}`は未設定 |
| 候補 | `GET /api/models`。モデルは対象harnessの`models`（Pickerの表示名は`ModelChoice.label`＝`display_name`、null・欠落・空ならid。tagと保存値はid）、エフォートはそのモデル個別の`efforts`。個別effortsが空の時だけ`""`（CLIの既定）。候補に無い保存値は「現在の候補にありません」と出し、選び直すまで保存不可。別の値で埋めない |
| 保存 | `PATCH /api/settings/backgroundAgent`へ`expectedRevision`（初回null）と`harness`・`model`・`reasoningEffort`の4キー。200の`backgroundAgent`で保存値とrevisionを更新。自動の再送はしない |
| 終了したAI（a365） | `GET /api/settings`の`backgroundAgentNotice`が有る時は、保存済みの選択が終了したAIである。注意文を見せ、CLI欄は保存済みの値を「（終了）」付きで残し、利用者が別のAIを選んで保存し直す。注意文はAppStore.backgroundAgentNoticeに持ち、PATCHへは送らない |
| 失敗 | 案内文を出し、入力中の選択は残す。409と500は`GET /api/settings`で保存値とrevisionを読み直し、保存済みの値を並べて見せる |
| 通知 | SSE `settings`で`refreshSettings`。編集中の選択は上書きしない |

保存の成功は、要約が作られたことを示さない。要約の状態はメンバー一覧の現在の仕事で見る。試験は`BackgroundAgentSettingsTests`。

## メンバー画像の共通部品

```mermaid
flowchart TD
  Detail["ConversationDetailView / DesktopInspector<br/>StateObject BotProfileImageState"] --> Hero["BotProfileHero<br/>小画像・大画像・結果表示"]
  Detail --> Modifier["botProfileImageActions<br/>sheetを画面の根へ付ける"]
  Hero --> Actions["openImageActions<br/>small / large"]
  Modifier --> Sheet["BotProfileAvatarActions<br/>画像情報と切り抜き途中状態"]
  Actions --> Sheet
  Sheet --> Read["GET /api/bots/:id<br/>render / source / crop・schema確認"]
  Read --> Pick["AvatarImagePicker / adjust<br/>選択または元画像から再調整"]
  Pick --> Crop["AvatarCropEditor<br/>render・source・cropを返す"]
  Crop --> Save["BotProfileImageState.saveImage<br/>選択をAppStore.profileImageDraftsへ保持"]
  Save --> API["BellAPI.saveBotAvatarSelection<br/>Core/BellAPI+BotSettings.swift:4<br/>選んだvariantの3項目だけPATCH"]
  API --> Result["saved / confirmed / different / unconfirmed"]
  Result --> Refresh["成功時は選択を消してrefresh<br/>不一致・不明は選択とエラーを保持"]
```

| 部品・関数 | 責任と戻り先 |
| --- | --- |
| BotProfileImageState | imageAction、cropSource/cropSettings、loadedLargeAvatar、保存中、variant別errorとpendingSelectionsを所有。AppStoreのID別draftをload/persist |
| BotProfileHero | 小画像はbot.avatar。大画像版が無い/空/小画像版と同じなら小画像を使う。それ以外は`GET /api/bots/:id/avatar-large?v=:version`。taskの版が変わると表示を読み直す |
| BotProfileImageActionsModifier | 同じimages参照を使いsheetへ渡す。保存中は操作とinteractiveDismissを無効化 |
| BotProfileAvatarActions.loadSettings | GET BotProfileResponse（`Core/BotSettings.swift:3`）。avatarLarge/avatarSource/avatarLargeSourceが欠けた旧schemaは独立画像編集を無効にし理由表示。loadは選択前prepareと調整操作で使う |
| cancelOperations / AvatarActionLifetime | 閉じる・非表示・busyでgenerationを無効化し調整taskをcancel。古い画像情報応答が状態を書き換えないようacceptsで照合 |
| adjust / adjustmentImage | pending選択があればそのsource/crop。無ければvariantの保存済みsource、source無しならrender。大画像が無ければ小画像。読めない時はerrorText |
| AvatarImagePicker | iPhone/iPadはPhotosPicker、Macはimage fileImporter。prepareがあれば成功後に選択を開く。非表示等でprepare taskをcancel。失敗はcallerのonFailure |
| AvatarCropEditor | 拡大・drag、crop範囲を保持。小512角/大1024角。画像選択用callbackはrender/source/crop、Owner/ルームの既存形式callbackはrenderだけを返す。キャンセルはdismissでcallbackしない |
| AvatarImage | 画像decode・file読取、表示寸法、offset制限、render JPEG、正規化cropの計算と復元、source画像のJPEG化。sourceは長辺1600以下・文字列300万以下 |
| BotSettingsRequest（`Core/BotSettings.swift:102`） | imageOnlyVariantでは対象render/source/cropだけencodeしてreturn。プロフィールや他方の画像を要求に入れない |
| saveBotAvatarSelection / confirmBotAvatarSelection（`Core/BellAPI+BotSettings.swift:4,24`） | PATCH成功はsaved。networkConnectionLost/timedOutだけGET照合へ。確認は対象3項目だけ。GET認証以外の失敗はunconfirmed |
| saveImage / confirmImageSave | 選択の一致をfinishで検査。saved/confirmedなら選択を除去し名簿refresh。不一致・不明は選択を保持して結果確認/破棄を表示。確認操作自体はPATCHしない |
| discardImageSelection | 対象variantだけdraftとerrorを消す。サーバー変更はしない |
| BotProfileAISection / BotProfileDetails | 共通のAI表示・操作callbackとプロフィール本文。「AIと操作」には、渡された工程表（そのメンバーが作ったもの）のボタンも並ぶ。通信は持たず、一覧の読み取りと開く操作は`DesktopInspector`が`AppStore`へ渡す（[工程表の入口](lattice-chart.md#入口)）。再起動callbackは各画面が持ち、利用権限確認とPOSTはAppStore.restartConversationへ渡す |

`saveImage`は成功結果を受けてpending選択を除去した後に一覧をrefreshする。refreshだけ失敗した場合は「画像を保存しましたが、表示を更新できませんでした」と別表示する。認証失敗では選択を保持してrequireLogin。`confirmImageSave`も確認成功と表示更新を別段階で扱う。

プロフィール本文・AI設定のメンバー編集は[BotEditor](members-and-rooms.md#メンバーdraftモデル候補画像)へ接続する。Owner/ルーム画像のdraftと、メンバー画像のvariant別未確認選択を同じ保存方式とは記述しない。

## 再起動の共有操作

```mermaid
flowchart TD
  Desktop["DesktopInspector.profile<br/>onRestartのTask"] --> Restart["AppStore.restartConversation(target:)<br/>Core/AppStore.swift:401"]
  Detail["ConversationDetailView.body<br/>onRestart"] --> Restart
  Section["BotProfileAISection<br/>押す → 「再起動しています…」（無効）→ 結果"] --> Desktop
  Section --> Detail
  Restart --> Access["authorizeAIUse(target:)<br/>購読・初期guideの確認"]
  Access --> Post["BellAPI.post(timeout: 180)<br/>POST target.path + /restart・EmptyBody<br/>サーバーは席が立ってから200"]
  Post --> Ack["APIAcknowledgement受領（200・旧本体の202とも成功）<br/>onRestartはtrueを返し「会話を再起動しました。」"]
```

利用権限確認またはPOSTのErrorはそのまま画面へ返す。Desktopは成功時に`errorText=nil`、失敗時に`operationFailureMessage`と`target.path + "/restart"`・POST・`.write`の診断を一回送る。詳細は失敗時に`localizedDescription`だけを表示する（成功でdismissしない。待つ間にsheetが閉じると結果が見えないため）。両画面とも`onRestart`は成功でtrueを返し、`BotProfileAISection`が待つ間のボタン（「再起動しています…」・無効）と成功の一行を持つ。共通操作はUI状態・画面遷移・診断・refresh・再送を持たない。サーバーの200は席が立った後なので、待ちの長さは要求のtimeoutだけが決める。

直接試験は[BillingStoreTestsの再起動6関数](tests.md#billingstoretestsswift)に対応する。Mac実画面用の`profile-terminal-ui-server.mjs`には購読・再起動の503/200応答・要求と診断の記録・resetを追加済み。`DesktopWorkspaceUITests.testMacInspectorRestartFailureReportsOnceAndSuccessKeepsInspector`は失敗文言・診断一回・POST一回、再操作成功時のerror消去・inspector保持とPOST計二回・診断計一回を検査し、[親のMac確認記録](refactor-progress.md#次の作業)で通過している。

## 整理候補

- **A-P1（解消）**：ProfileEditor.saveはOwner PATCHと共通一覧refreshだけを持ち、規範は`UserRulesPage`が別のGET/PUTと診断path（`/api/user-rules`）で持つ。
- **A-P2（PR4反映済み）**：`ios/BellBot/BellBot/Views/DesktopWorkspaceView.swift:323`と`ios/BellBot/BellBot/Views/ConversationDetailView.swift:43`。同じBotProfileAISectionの再起動callbackから`AppStore.restartConversation(target:)`を呼ぶ。成功・失敗後の画面処理は各callbackに残す。
- **A-P3**：`ios/BellBot/BellBot/Views/BotProfileComponents.swift:16,22,34`と`ios/BellBot/BellBot/Core/AppStore.swift:86`。variant別の画像選択をBotProfileImageState.pendingSelectionsとAppStore.profileImageDraftsの両方で保持し、loadDrafts/persistImageSelectionsで受け渡す。

## 未調査

- Owner・規範・追加機能の本体保存と反映、画像schemaの本体での生成・migration、AI再起動の内部実行。
- 実UIでの画像選択・前面復帰・切り抜き途中状態、未保存フォームのsheet/window終了、同時保存中の操作。PR4実装時の文書更新ではビルド・試験は未実行だった。後続のMacでの画像保存・再起動の確認結果は[親の確認記録](refactor-progress.md#次の作業)を参照し、その範囲外は未確認。
- AvatarCrop/ProfileTerminal/NetworkLifecycleProbe/BotSave等のXCTest本文・fixture。試験との対応は宣言で確認した範囲。

## 保存中の入力（Epinel #1114）

チームの決まりの編集（`UserRulesView`）、追加機能の編集（`FeatureSettingEditor`）、1Password（`OnePasswordSettingEditor`）は、`saving`の間は入力欄と切替を`.disabled(saving)`で止める。`saving`は要求を送る前に立ち、`defer`で戻る。成功で閉じる・失敗で残す挙動とエラーの扱いは変えない。試験は`TerminalsUITests.testOnePasswordInputsAreLockedWhileTheSaveIsPending`（fixtureの`patchdelay`）。

## 項目の無い機能は切替だけ（a479）

`fields`が空の機能（`thinkingDisplay`「AIの考えの表示」）の`FeatureSettingEditor`は、「有効にする」の切替と保存だけを描く。「設定」の見出しと「必要な項目を登録してから…」の案内は`fields`が一つ以上ある時だけ出す。保存は従来どおり`enabled`だけを送る（`values`は空）。`FeatureSetting.look`は`thinkingDisplay`に`brain`・紫・「AIが考えている内容を、会話に表示します。」（Webの案内と同文）を持つ。iPhoneとMacは同じ画面。試験は`TerminalsUITests.testFieldlessFeatureIsOneSwitch`。

## フォールバックのOpenCode

フォールバックのCLI欄の`opencode`は、`/api/models`に`opencode`がある時か保存済みの時だけ出す（普段使うAIと切り替え先の両方）。上限の判定は燃料ごと（`google-ai-plan/`はscope `trial`、`google/`は`credit`）。
