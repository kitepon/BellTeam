# 一覧・検索とメンバー・ルーム編集

[全体図](overview.md) / [同期](state-and-sync.md) / [プロフィール画像](settings-and-profile.md) / [関数索引](function-index.md)。固定sourceは全体図に記載。以下の実装名は`ios/BellBot/BellBot/`からの相対名。

メンバーの色は`Design/AvatarTone.swift`の一か所で決める（一覧・会話・ルーム・作業グラフ・予定・決裁箱・プロフィール・工程表）。アバター画像の代表色を使い、画像が無いか色が取れなければ設定の色。

## 一覧の素材と検索語の所有

```mermaid
flowchart TD
  Fetch["AppStore.refresh / refreshResourcesFromEvent<br/>bots・rooms・owner と画像を取得"] --> Models["AppStore.bots / rooms / owner"]
  PhoneInput["HomeView.searchField<br/>@State search"] --> PhoneFilter["Bot.displayName / Room.name<br/>大文字小文字を区別しない包含検索"]
  WideInput["DesktopWorkspaceView.sidebar<br/>@State search・FocusState searching"] --> WideFilter["同じ2フィールドの包含検索"]
  Models --> PhoneFilter
  Models --> WideFilter
  PhoneFilter --> PhoneOrder["recentFirst<br/>日時をparse・同日時は元の順<br/>→ pinnedFirst（Botだけ）"]
  WideFilter --> WideOrder["recent.atの文字列降順<br/>→ pinnedFirst（Botだけ）"]
  PhoneOrder --> PhoneRows["RoomRow / BotRow<br/>共通の行HomeRow・縦並び"]
  WideOrder --> WideRows["row<br/>引数subtitleを表示"]
  Models -->|"Bot.seatLaunch.line<br/>(null・欠落・不正は無し)"| Notice["SeatLaunchLine<br/>BotRow・SidebarRowLabel・会話ヘッダー"]
  Models -->|"Bot.limitWait.line<br/>(null・欠落・不正は無し)"| Notice
  PhoneRows --> Nav["ChatTargetを選択<br/>AppStore.chatPath"]
  WideRows --> Nav
```

| 表示 | タイトル・副題と補助表示の出どころ |
| --- | --- |
| iPhoneのBotRow | 名前は`displayName`。副題は`CurrentWork.label(currentWork)`（下の現在の仕事）を最大2行（幅80まで全文）で表示。カード外寸は不変（高さ87、アバター57固定）で、文字11.5pt・内側余白11・chevronを名前行へ移す文字配置だけで収める |
| iPhoneのRoomRow | BotRowと同じ行（`HomeView`の`HomeRow`、アバター57）を縦に並べる。名前はname、日時は`BellDate.short(recent.at)`、副題は`Room.listSubtitle`を1行。アバターは`Room.displayAvatar(bots:)`：ルーム自身の画像（または読込中の`avatarVersion`）が無ければ`defaultBotId`のBotの画像、それも無ければ従来の代替アイコン。表示だけで、ルーム設定（RoomEditor）は自前の画像を未設定のまま扱う（一覧・ルーム見出し・詳細・デスクトップ側の行も同じ） |
| Room.listSubtitle | `summary.text`（`GET /api/rooms`の`summary: {text, botId, at} \| null`。参加メンバーの仕事の要約のうち最新。省略可で、変化はSSE topic `rooms`の読み直しで反映。保存直後は前の値を保持）があればそれ。無ければ`recent.preview`。recent無し、または`recent.kind == "machine_event"`（機械席の行は一覧に出さない）ならpurpose、purpose空なら「チームで話す」 |
| iPad/MacのBot行 | `SidebarRowLabel`へ`displayName`と`CurrentWork.label(currentWork)`を渡し、副題を最大2行で表示（Roomは1行のまま）。アバターは従来の1.2倍（iPad 40→48、Mac 48→57.6）。副題11pt。一覧の列幅はiPadもMacと同じ320〜420（既定340）で、幅80の全文が2行に収まる |
| 現在の仕事 | `GET /api/bots`の`currentWork`。working+currentは本人の要約、working+staleは「作業中・要約期限切れ」、他のworkingは「作業中・要約未設定」、idleは「待機中」、unknown・欠落は「仕事状況を未取得」。文言はWebの`workLabel`と同じ。直近発言や予定promptは副題に使わない |
| iPad/MacのRoom行 | メンバーと同じ`SidebarRowLabel`の行へ`name`と`Room.listSubtitle`を渡す |
| RecentMessage.preview | messageの前後空白・改行を除き、空なら「画像」。太字・斜体・取り消し線・コード・コードブロック・見出し・引用・箇条書き・タスクの記号を外し、リンクは表示名、画像は代替テキストにする（snake_case、`2 * 3`、単独の`*`や`#`、URL、パスはそのまま）。改行は半角空白へ置換。何も残らなければ原文を出す。会話本文は変えない。副題専用の追加HTTPなし |
| 起動できない理由（`seatLaunch`） | `GET /api/bots`のBot項目`seatLaunch`（`null` \| `{code, action, terminalId, at}`。契約は[execution remote-seat](../execution/remote-seat.md)の「Launch notice」）。全項目を省略可で読み、型の違う項目は無いものとして扱い、`seatLaunch`自体が不正な値（文字列・数・配列など）でも名簿の読込は壊さず「無し」と同じ扱い。表示は赤い1行「端末で起動できません：<action>」で、`action`が空・空白だけ・無い時は`code`。両方空なら「端末で起動できません。」。`null`・欠落（旧本体）でも出さない。置き場所はiPhoneのBotRowとiPad/Macの`SidebarRowLabel`（副題の下。Roomには無い）と、Botの会話ヘッダー（ナビゲーションバー直下に同じ行を最大3行で折り返して出す。状態語は残す）。変更はSSE topic `bots`（既存の`requestRefreshFromEvent`）で読み直す。新しい取得・状態・保存は無い |
| 利用上限の待ち（`limitWait`） | `GET /api/bots`のBot項目`limitWait`（待っている時だけ`{resetAt}`。契約は[execution limit-wait](../execution/limit-wait.md)）。欠落（旧本体）・`null`・不正な値は「無し」で何も出さない。文は時刻があれば「利用上限で待っています。{time}から使えます」、無い・読めない時は「利用上限で待っています」。`{time}`は日付と時刻を、アプリの表示言語と端末のタイムゾーンで書く。「端末で起動できません：」は付けない。置き場所は`seatLaunch`と同じ3か所（行の副題の下と会話ヘッダー。Roomには無い）で、`SeatLaunchLine`を注意の色で使う。変更はSSE topic `bots`の読み直しで反映する |
| クローン数（`×N`） | 仕様は[work-graph behavior-spec.md](../work-graph/behavior-spec.md)の「Active clones」。`Bot.activeCloneCount`（省略可）が1以上の時だけ、`CloneCount.total`（本体の席＋クローン）を`CloneCountBadge`（`×N`のカプセル）として名前の直前に出す（iPhoneの`HomeRow`、iPad/Macの`SidebarRowLabel`）。札は縮まず、幅は名前が譲る。現在の仕事と無関係で、Roomには無い |
| ピン留め（a480） | 契約は[members/profiles.md](../members/profiles.md)のピン留め。`Bot.pinnedAt`（ISO文字列、`null`・欠落・不正は未ピン）を読み、`isPinned = pinnedAt != nil`。並びは`[Bot].pinnedFirst()`：ピン済みを`pinnedAt`昇順（同時刻は`id`）で先頭へ、残りは直前の並び（iPhoneはrecentFirst、iPad/Macは`recent.at`降順）のまま。iPhoneの`HomeView.bots`とiPad/Macの`DesktopWorkspaceView.visibleBots`が検索の後に適用（検索中もピン済みが先）。ピン済みの行はピンの印`PinMark`（`pin.fill`、ラベル「ピン留め中」）を名前の横に出す（iPhoneの`BotRow`、iPad/Macの`SidebarRowLabel`）。操作はBot行の長押し（Macは右クリック）の`botPinMenu`：「ピン留めする」／「ピン留めを外す」。押すと`AppStore.setPinned(bot, pinned)`が`PATCH /api/bots/:id`へ`{"pinned": bool}`を1回送り（冪等）、成功したら名簿を読み直して本体の順を取る（画面側で先に並べ替えない）。認証拒否はログインへ。それ以外の失敗は`AppStore.pinError`に理由を置き、`pinErrorAlert`の警告で「ピン留めを変えられませんでした」と出す（診断に`.write`で記録）。自動再送はせず、利用者が操作し直す。Roomにはピンが無い。新しい取得・保存の経路は無い |
| 稼働丸・ファスト表示 | BotPresenceDotは`Bot.isWorking`（`currentWork.state == working`。Web・相関図と同じ判定で、配達の列からは作らない）なら赤点滅、onlineなら緑、それ以外は灰色。fastModeはBotFastModeBadge。BotRowの日時は`BellDate.short(recent.at)` |
| 画像の項目 | 一覧の`avatar`（Bot・Room・Owner）は省略可で、無ければ空として読む。画像は`avatarVersion`付きの個別URLから取る。他の画像本体の項目（avatarLarge等）は一覧から読まない |
| 一覧上部・下部 | オンライン人数は`store.bots.filter(online).count`、ルーム件数はstore.rooms.count。iPhoneはOwnerの名前・画像、iPad/MacはOwner名も表示 |

`HomeView.search`と`DesktopWorkspaceView.search`は別々の画面内状態。検索はサーバーへ送信しない。name（Botの内部名）、id、position、role、purpose、会話本文は検索条件に含まない。空検索で全件、大文字小文字を区別せず`localizedCaseInsensitiveContains`を使う。検索語のtrimは行わない。iPhoneは消去ボタン、iPad/Macは消去と検索focus、⌘Kを持つ。

ルーム一覧とメンバー一覧は畳める（iPhoneは`HomeDisclosureStyle`、iPad/Macのサイドバーは`HomeSectionHeader`：見出しの末尾のシェブロンを押すと行だけが隠れ。サイドバーの行は`LazyVStack`の直接の子で、見える行だけを作る、見出しの件数は残る。畳んだメンバー見出しには、確認待ちの席があれば`SeatApprovalBadge`を足す）。畳み状態は端末のAppStorage（`HomeSection.storageKey`＝`bellteam.home.rooms.expanded`／`bellteam.home.members.expanded`、既定は開く）で、iPhoneの`HomeView`とiPad/Macの`DesktopWorkspaceView.sidebar`が同じキーを使う。決裁箱の行（`ApprovalsEntryRow`）は両画面とも検索欄の下・ルーム一覧の上で、畳みの影響を受けない。サーバーへは送らない。VoiceOverは見出しボタンの値として「開いています／閉じています」を読む。

HomeViewの並び（`pinnedFirst`の前）は`BellDate.parse`で日時へ変換し、欠損・不正日時はdistantPast。同じ日時は元の配列順を保つ。DesktopWorkspaceViewは`recent.at ?? ""`の文字列比較を使う。

## 開く場所と共通編集画面

| 入口 | 行先・選択状態 |
| --- | --- |
| HomeViewの＋ | BotEditor(initial:nil) / RoomEditor(initial:nil)のsheet |
| DesktopWorkspaceViewの＋ | 同じ2つのsheet |
| iPhone/iPadの会話詳細 | [Views/ConversationDetailView.swiftのConversationDetailView](../../../../ios/BellBot/BellBot/Views/ConversationDetailView.swift#L4)からBotEditor / RoomEditorのsheet（同64行） |
| DesktopInspector | Roomはsheet。MacのBotは`openWindow(id: member-editor, value: target.id)`、iPadのBotはsheet |
| MacのMemberEditorWindow | AppStore.botsでIDからBotを求め、共通BotEditorへcloseWindow callbackを渡す |

デスクトップの会話選択は`chatPath.last`を読む。行を押すとselectedTab=0、chatPath=[target]、compactColumn=detail。詳細欄からルーム参加者のBotへ移る操作もchatPathを書き換える。

## メンバーdraft・モデル候補・画像

| 所有者 | 入力と更新 |
| --- | --- |
| BotEditorの@State | name/position/role/profileText/personality/speechStyle、harness/model/customModel/effort/fastMode/configurationLocked/color、画像一式、保存結果・エラー、削除結果未確認 |
| 初期値 | initでinitialの保存済みプロフィール・モデル等を代入。既存Botでも候補GETを待たずフォーム値を持つ |
| 設定の適用状態（`configurationApplication`） | `GET /api/bots`のBot項目`configurationApplication`（`{state: pending \| accepted \| failed, message, …}`。契約は[execution configuration-requests](../execution/configuration-requests.md)の「Application view」）。`state`と`message`だけを省略可で読み、型の違う項目は無いものとして扱い、項目自体が不正でも名簿の読込は壊さない。既存メンバーの編集画面の「AI」節の最後に、Webの`renderBotConfigurationStatus`と同じ文を1行出す（新規メンバーには出さない）：`pending`=「現在の作業が終わった後に設定を反映します。適用はまだ確認できていません。」、`accepted`=「CLIが設定変更を受け付けました。」、`failed`=サーバーの`message`（赤。空なら出さない）。行の頭に状態の印を付ける（トロニー 2026-11-10）：`pending`=時計（灰）、`accepted`=チェック（緑）、`failed`=警告（赤）。記録なし・他の値は印なしの灰、記録なし（旧本体を含む）と他の値=稼働中なら「保存した希望設定です。稼働中のCLIへの適用は未確認です。」・停止中なら「次回の起動に使う希望設定です。」。表示は開いた時のBotでなく`store.bots`の今の項目を読むので、保存後の再取得とSSE topic `bots`の読み直し（既存の`requestRefreshFromEvent`）で書き換わる。新しい取得・状態・保存は無い。純関数は`ConfigurationApplication.line(for:)`と`symbol(for:)` |
| AppStore.botEditorDrafts | 既存Botだけ、Bot IDをキーにBotEditorDraftを保存。settings変化や画像選択からpersistDraft。loadで復元。新規Botのdraftはこの辞書に書かない |
| 端末とフォルダ | `terminalId`・`projectRoot`の@State。対応サーバー（端末一覧200かつメンバー応答に項目あり）の時だけ送り、保存前に組の規則を検査する。端末を選ぶとフォルダ欄を`/Users/<端末のユーザー>/BellTeam/<名前のslug>`で埋め、保存の`FOLDER_*`拒否（`{error: code}`だけ）は符号ごとの文とフォームのフォルダで出し、`FOLDER_MISSING`だけ「このフォルダを作って保存」（同じ保存＋`createFolder:true`、保存済みの設定には入れない）を出す。フォルダ欄は選んだパスの読み取り専用表示＋「フォルダを選ぶ」（端末のホームから始まるシートで選ぶ・作る、[S6](terminals.md#フォルダ選びs6crust-887)）で、文字入力は畳んだ「ほかの方法 > パスを入力」の中だけ。フォルダの一覧の経路が無い旧本体は文字入力の欄を最初から出す。詳細は[端末](terminals.md#メンバー編集端末とフォルダ) |
| モデル候補 | loadで`GET /api/models`、catalogとmodelErrorText。候補に無い保存済みmodelはcustomModelに保持して「その他」へ。Pickerの表示名は`ModelChoice.label`（`display_name`を前後空白除去し、null・欠落・空ならid）。選択値・tag・保存値・customModel判定は常にid |
| CLIの候補 | Codex・Claude・Grok・Cursor・Antigravity を表示する。`GET /api/models` の`models`に`gemini-web`がある時（サーバーが開発者環境で返した時）だけ、同じ Picker に「Gemini Web」を足す（商用のサーバーは返さないので出ない。[gemini-web §6・§7](../gemini-web/README.md)）。未知の保存値は切り替えるまで Picker に残す（`gemini-web`の席を商用サーバーで開いた時は「（終了）」で残る）。送信には [Members のID](../members/registry.md)（Antigravity は `antigravity`、Gemini Web は `gemini-web`）を使う。実行時の機械モードは本体が選ぶ。モデル候補が無い場合も既存の「CLIの既定」で保存できる。プロフィールとシートの承認の出どころは Antigravity・Gemini Web を表示名で出す。「AIの認証」の行はサーバーの`/api/harness-auth`の一覧と名前をそのまま出す（`gemini-web`もサーバーが返した時だけ並ぶ。クライアント側の追加は無い）。 |
| CLI・モデル変更 | Changing the CLI clears model and effort and displays 「CLIの既定」 in both pickers. Changing the model clears an effort outside its choices. The effort picker uses the same `EffortText.label` as the profile and fallback screens, and keeps raw IDs as tags, including a saved effort outside the catalog. |
| AI設定の固定 | 「固定」Toggle（`ai-configuration-lock-toggle`）はファストモードの下に置き、`Bot.configurationLocked`（一覧DTO。Optional、nil=古い本体が返さない）が非nilの既存メンバーにだけ出す（新規・nilは非表示）。Toggleの値は`BotSettings.configurationLocked`でPATCH/GETする。補足文は「オンにすると、AIからのCLI・モデル・エフォートの変更を断ります。ここでの変更はそのまま使えます。」（本体の断りの文言と同じ3項目）。固定中もオーナーのharness/model/effort操作は止めない（Toggleは他の欄を無効にしない）。固定中のAI変更の断りは本体（a312）が持つ |
| ファストモード | HarnessModels.fastModeUnavailableReasonがcatalog error、fastUnavailable、既定モデル/選択モデルのfastを参照。未知の非空モデルIDの可否は本体へ渡す。理由は赤字で出すが、モデル候補の読込中は進捗表示だけにして赤字を出さない |
| 記憶とキャラクターシート | 既存メンバーだけに節「記憶とキャラクターシート」の2行（`MemberToolRows`）。`BotEditor`の`NavigationStack(path: $toolPath)`へ`MemberToolScreen`を積み、`MemberMemoryScreen`・`CharacterSheetScreen`が開く。編集中の入力は残る。削除の受付中・結果不明は2行とも無効（Webと同じ）。詳細は[記憶と知識・キャラクターシート](memory-and-sheets.md) |
| 画像 | BotEditor内の画像UIは新規作成時に表示。小/大のrender/source/cropと変更flagを持つ。既存Botの画像操作はBotProfileComponentsを使用 |
| 画像schema状態 | 新規ではappearanceLoaded=true、store.botsにavatarLargeVersion付きBotがいればappearanceSchemaAvailable=true。既存ではappearanceLoadedをdraftから復元する経路がある。loadのHTTPはモデル候補GETであり、Bot画像情報のGETではない |

BotSettingsRequestは小/大画像を変更flagに応じて送る。fastModeはinitial.fastMode（新規はfalse）から、configurationLockedはinitial.configurationLockedから変えた時だけ送る（nilなら送らない）。確認の読み直し（confirmBotSettings）は、送っていないconfigurationLockedを本体の現在値として比べる。name/position/model/reasoningEffortはnormalizedで前後空白を除く。画像保存の詳細は[設定・プロフィール](settings-and-profile.md#メンバー画像の共通部品)へ接続する。

## メンバー保存：受付・照合・再取得

```mermaid
flowchart TD
  Pick["BotEditor effort selection<br/>CLIの既定 = empty string, 中 = medium"] --> Form["BotEditor.save<br/>名前を検査・submittedSettingsを保持"] --> Existing["既存: BellAPI.saveBotSettings<br/>PATCH /api/bots/:id"]
  Form --> New["新規: POST /api/bots"]
  Existing -->|"成功"| Saved["saveResult = saved"]
  New -->|"成功"| Saved
  Existing -->|"接続喪失・timeout"| Confirm["GET /api/bots/:id<br/>送った内容を照合、PATCH再送なし"]
  Confirm --> Result["confirmed / different / unconfirmed<br/>画面を開いたまま結果を表示"]
  Result --> Manual["different / unconfirmedの確認ボタン<br/>confirmSave → GETで再照合"]
  Saved --> Refresh["AppStore.refresh<br/>名簿・ルーム・Owner・queueと画像"]
  Refresh -->|"成功"| Close["close<br/>既存Botのdraftを削除して閉じる"]
  Refresh -->|"失敗"| Retain["保存済み結果・入力を残し<br/>errorTextを表示"]
  Existing -->|"その他失敗"| Retain
  New -->|"失敗"| Retain
```

`saveBotSettings`のGET照合はBotSettings.normalizedと応答を比較する。変更していない小/大画像は応答の現在値をexpectedへ採用する。照合GETの認証失敗はthrow、それ以外はunconfirmedを返す。BotEditor.saveは戻り値がsavedの時だけ後続refreshへ進むため、confirmedから自動で閉じる経路は無い。`confirmSave`自身も結果表示までで、一覧refreshやcloseは呼ばない。

保存中はフォームと明示close/saveを無効にする。settingsが変われば保存結果とsubmittedSettingsを消してdraftを更新する。BotEditorの明示「キャンセル/閉じる」はcloseでdraftを削除する。未保存変更の確認ダイアログはこの画面に定義されていない。認証失敗時はrequireLoginへ渡し、既存BotのAppStore内draftは保持する。sheetやwindowのOS操作で閉じた時の実効挙動は未調査。

## 役職の初期値（BotEditor）

役職の一覧はサーバーが持ち、アプリの言語で名前が変わる。既定の役職は固定の`id: "general"`（`[JobTitle].generalId`）だけで探す。

```mermaid
stateDiagram-v2
  [*] --> NoList: BotEditor開く
  NoList --> NoList: 取得失敗・routeの無いサーバー（Pickerを出さず、何も送らない）
  NoList --> Preselected: 一覧を取得（新規作成・未操作ならgeneralIdを選ぶ）
  Preselected --> Preselected: job-titles通知で読み直す（操作前だけ初期値を入れる）
  Preselected --> Chosen: ユーザーが選ぶ（「なし」を含む）
  Chosen --> Chosen: 読み直しても選択を保つ
  Preselected --> [*]: 保存（現在値かgeneralIdと同じなら送らない）
  Chosen --> [*]: 保存（違えば PUT /api/bots/:id/job-title）
```

## ルーム一覧の副題の関数

```mermaid
flowchart TD
  Sub["Room.listSubtitle"] -->|"summary.textあり"| Summary["そのまま"]
  Sub -->|"recentあり・machine_event以外"| Preview["RecentMessage.preview"]
  Sub -->|"それ以外"| Purpose["purpose／「チームで話す」"]
  Preview -->|"message空"| Image["「画像」"]
  Preview --> Plain["RecentMessage.plain：FoundationのMarkdown解析で記号を外し、段落を半角空白でつなぐ"]
  Plain -->|"何も残らない"| Raw["改行だけ半角空白にした原文"]
```

## ルーム一覧の副題の状態

```mermaid
stateDiagram-v2
  [*] --> Shown: 行を描く（状態を持たず毎回計算）
  Shown --> Shown: rooms再読込（新しいrecentから計算し直す）
  Shown --> [*]: 行が画面から消える
```

## ルーム編集とメンバー選択

```mermaid
flowchart TD
  Initial["RoomEditor.populate<br/>initialのname・purpose・画像・参加ID・デフォルト送信先"] --> Draft["画面の@State<br/>members: Set of String<br/>defaultBot: String"]
  Bots["AppStore.bots"] --> Toggle["全BotのToggle"]
  Toggle -->|"選択"| Draft
  Toggle -->|"デフォルト送信先を解除"| Empty["membersから除去<br/>defaultBotを空にする"]
  Empty --> Draft
  Draft --> Picker["デフォルト送信先Picker<br/>選択membersに含まれるBotと「最初のメンバー」<br/>説明はRoom.defaultRecipientNote(選んだメンバーのposition)"]
  Picker --> Draft
  Draft --> Save["名前を検査<br/>memberIdsはsorted、空のdefaultBotは送らない"]
  Save --> API["POST /api/rooms<br/>またはPATCH /api/rooms/:id"]
  API -->|"RoomResponse"| Apply["AppStore.applySavedRoom<br/>前回recentを残して一覧へ適用・閉じる"]
  API -->|"失敗・結果不明"| Stay["alertを表示<br/>画面内の入力を保持"]
```

デフォルト送信先（ルームv2、`defaultBotId`）はPickerで参加メンバーから選び、編集時は`Room.defaultMemberId`（未設定・外れは最初のメンバー）を初期値にする。保存は空なら送らず、参加者を外すとそれがデフォルトなら空に戻す。説明文は選んでいるメンバー（「最初のメンバー」はsortした参加IDの先頭）の役職を括弧で示し、役職が空なら括弧を出さない。ルームの代表Botという項目は無く、`representativeId`は読まず送らない。選択IDはRoomEditorだけが保持し、AppStoreへ保存前に書かない。選択候補はstore.botsの全件で、deletingを除外する条件はこのToggle列には無い。

ルーム保存は一覧GETを待たずRoomResponseからapplySavedRoomしてdismissする。recentは既存roomの値を保持し、応答のavatarVersionを新しいRoomへ渡す処理はapplySavedRoom内に無い。その後のSSE/共通一覧GETは別経路。保存失敗時は入力と画面を残し、invalidResponseやURLErrorでは結果未確認の案内を出す。再送・照合GETを自動では行わない。認証失敗はrequireLoginへ渡す。RoomEditorのdraftをAppStoreへ退避する処理は無い。

画像を消す操作：RoomEditorの「写真を削除」は`avatar`を空にし、保存の`PATCH /api/rooms/:id`が`avatar: ""`を送ってルームを`defaultBotId`のBotの画像へ戻す（編集中のプレビューも同じ）。BotEditor（編集時）の「小画像を削除」は`avatar`・`avatarSource`を空・`avatarCrop`をnilにして`smallAvatarChanged`を立て、「大画像を削除（小画像と同じに戻す）」は`avatarLarge`系を同様に空にして`largeAvatarChanged`を立てる。保存は既存の`PATCH /api/bots/:id`で、変えた側の画像だけを送る（小・大は独立）。

キャンセルはdismissのみ。未保存変更の確認、AppStoreへの保存前適用は無い。画像の切り抜き結果もRoomEditor.avatarに留まり、保存ボタンでRoomRequestへ含める。

## 削除：受付と完了を分ける

| 段階 | メンバー | ルーム |
| --- | --- | --- |
| 確認 | AI停止、設定・会話・予定・記憶とルームからの除去を説明するalert | ルームの設定・履歴を削除し、参加メンバーは残すと説明するalert |
| 要求 | BotEditor.deleteMember → AppStore.requestBotDeletion → DELETE /api/bots/:id | RoomEditor.deleteRoom → AppStore.deleteRoom → DELETE /api/rooms/:id |
| API成功 | 現在一覧にいるIDをpendingBotDeletionIDsへ。フォーム編集・再削除を止め、結果確認を表示 | applyDeletedRoomで一覧、chatPath、そのルームのConversationDraftをclearして除去しdismiss |
| 完了の観測 | confirmBotDeletionのrefreshまたはSSE後の一覧GETでID消失。applyFetchedBotsがdraft・選択等を整理。BotEditorはstore.bots.map(id)の変化でclose | DELETE成功後にAppleの状態を整理。追加の一覧消失確認を挟まない |
| 拒否・結果不明 | errorText。結果不明ならdeletionResultUnconfirmedを立てる。入力・一覧・選択を残し、確認GETを案内 | errorTextのalert。一覧・選択・draftを残す |
| 確認操作の失敗 | 「削除結果を確認できませんでした」、IDがまだあるなら未完を表示 | 独立した確認操作なし |

削除の意味は画面とAPI境界から確認した範囲。本体内の削除手順の証明には使わない。

## 整理候補

- **A-M1**：`ios/BellBot/BellBot/Views/HomeView.swift:9, 19, 206, 245`と`ios/BellBot/BellBot/Views/DesktopWorkspaceView.swift:16, 151, 156`。両画面が名前検索・recentによる並び・副題の決定をそれぞれ持つ。日時比較方式、peer置換、空副題の固定文が異なる。

## 未調査

- 本体のメンバー/ルーム保存・削除、モデルの実適用、削除完了の内部条件。
- 実UIの未保存状態、sheetのスワイプ終了、Mac windowの閉じる操作、再認証後の画面再生成、複数windowの同時編集。ビルド・試験は未実行。
- BotSave/MemberDeletion/RoomDeletion/ProfileTerminal等のXCTest本文・fixture。索引には宣言で確認した対象だけ記載。
