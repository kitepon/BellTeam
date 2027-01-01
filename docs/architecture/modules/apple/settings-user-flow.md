# 設定：機能図と利用者の導線（状態遷移）

[全体図](overview.md) / [設定・Ownerプロフィール（部品の責任）](settings-and-profile.md) / [AIの認証の状態機械](requests-and-auth.md#表示する認証の段階状態機械) / [端末](terminals.md) / [アップデート](update.md)。

この文書は設定画面の正本。**利用者が何をしようとして設定を開くか**から書く。部品の内部（draft・保存の順序・診断）は[settings-and-profile.md](settings-and-profile.md)・各機能の文書が持ち、ここは「どの画面で何が分かり、何を押し、どう抜けるか」だけを決める。iPhone（項目一覧→ページ）とMac/iPad（左に項目・右にページ）は同じ構造・同じ状態・同じ文で、配置だけが違う。

⚠印は、build 133（1.0.6）で導線が壊れている所。直す対象。

## 1. 利用者が設定を開く理由

| # | したいこと | 入口の項目 | 終わった状態 |
| --- | --- | --- | --- |
| U1 | AIが動かない・止まった。認証し直したい | AIの認証と切替 | そのAI（Claudeは1st/2nd）が「認証済み」 |
| U2 | メンバーを外のMac/PCで動かしたい・動かない | 端末 | 端末が「つながる」、鍵が「設定済み」 |
| U3 | 1Passwordの鍵や通話ブリッジを使いたい | 外部連携 | 「連携中」、読める保管庫が分かる |
| U4 | メンバーからの連絡をこの端末に通知したい | 通知 | 「この端末に届きます」 |
| U5 | サーバーを最新にしたい | アップデート | 「すべて最新です」 |
| U6 | 全員のAIを今すぐ止めたい・再開したい | 全体停止 | 「停止中」／「動作中」 |
| U7 | 名前・写真・チームの決まり・禁止ルールを直したい | プロフィール／チームの決まり／禁止ルール | 保存済み |
| U8 | 要約を書くAIや応答振り分けを選びたい | チーム補助AI | 保存済み |
| U9 | 購読を確かめる・買う・機種変更を引き継ぐ | 利用と課金・機種変更 | 「有効」 |
| U10 | 別のサーバーへ・ログアウト・Cloudflare設定 | 接続 | 接続先の選択画面／保存済み |
| U12 | 利用制限に達したときに切り替えるAIを決める | AIの認証と切替 | 保存済み |
| U11 | 会話の開き方・思考の表示・言語・版を見る | 表示／このアプリについて | — |

## 2. 機能図（項目・ページと、読む／書くサーバーの状態）

```mermaid
flowchart TD
  Home["設定のホーム<br/>（iPhone: 一覧 / Mac: 左の列）"] --> Attn["要対応の帯<br/>失敗・更新あり・停止中を上に集める"]
  Home --> S1["あなたとチーム"]
  S1 --> P["プロフィール"]
  S1 --> RU["チームの決まり"]
  S1 --> RA["禁止ルール"]
  Home --> S2["AIとメンバー"]
  S2 --> AI["AIの認証と切替"]
  AI --> AIR["AIごとの行（Claudeは1st/2nd）"] --> AIV["認証の画面<br/>状態機械は requests-and-auth.md"]
  AI --> FBEDIT["フォールバック（Pattern list → Edit → Save）"]
  S2 --> SUM["チーム補助AI<br/>（仕事の要約を書くAI + routing）"]
  S2 --> T["端末"]
  T --> TR["端末の行"] --> TD["端末の詳細<br/>接続先・つながるか・ホスト鍵・鍵"]
  T --> TA["端末を追加"]
  Home --> S3["通知と表示"]
  N --> NR["工程表の催促（既定）<br/>GET・PUT /api/lattice/reminders/default"]
  S3 --> N["通知（端末登録 + notifications）"]
  S3 --> D["表示（会話の開き方 + thinkingDisplay）"]
  Home --> S4["接続と外部連携"]
  S4 --> C["接続（サーバー・セッション + cloudflare）"]
  S4 --> INT["外部連携（1Password + callBridge）"] --> OPE["連携の画面"]
  Home --> S5["サーバー管理"]
  S5 --> UP["アップデート"] --> UPV["更新の画面（計画→実行→結果）"]
  S5 --> ADV["詳細設定<br/>（稼働中に数えない処理 a64 + diagnostics）"]
  Home --> S6["アカウントと端末引き継ぎ"]
  S6 --> B["利用と課金・機種変更"]
  S6 --> A["このアプリについて"]
  Home --> S["全体停止"]
```

| 項目 | 何をする | 読む（GET・SSE） | 書く（変更） | 状態の持ち主 |
| --- | --- | --- | --- | --- |
| プロフィール | 名前・紹介・写真・リンクを直す | `store.owner`、SSE `owner` | `PATCH /api/owner` | サーバー（Owner） |
| チームの決まり | 決まりを項目ごとに読み、全文を編集する | `GET /api/user-rules`（ホームとページが同じ値を共有） | `PUT /api/user-rules` | サーバー（規範） |
| 禁止ルール | AIが実行・書き込みの前に守らされる禁止ルール | `GET /api/ratchet-rules` | `PUT/DELETE /api/ratchet-rules` | サーバー |
| AIの認証と切替 | AIごとの公式認証と、利用制限時のフォールバック | `GET /api/harness-auth`、`GET /api/harness-auth/:h[?slot=2nd]`、`GET /api/accounts?limitScopes=exact`、`GET /api/settings/rateLimitFallback`、`GET /api/models`、SSE `settings` | `POST /api/harness-auth/:h/{start,input,cancel}[?slot=2nd]`、`PATCH /api/settings/rateLimitFallback`、`POST /api/accounts/:harness/:slot/limits/reset?limitScopes=exact` | サーバー（Aiterm・公式CLI・Usage） |
| チーム補助AI | 要約用のAI・モデル・エフォートと応答振り分け（`routing`） | `GET /api/settings`の`backgroundAgent`・`routing`、`GET /api/models` | `PATCH /api/settings/backgroundAgent`、`PATCH /api/settings/routing` | サーバー |
| 端末 | 外のMac/PCの登録・つながるか・鍵 | `GET /api/terminals`、`GET /api/terminals/:id/folders` | `PUT/DELETE /api/terminals/:id`、`POST …/check`、`…/trust`、`…/keys`、`…/authorize` | サーバー（つながるかは確認した時だけ） |
| 通知 | この端末を通知先にし、サーバーの通知送信（`notifications`）を設定する | `GET /api/settings`（通知の送信）、端末の通知許可（OS）、`BellNotifications`の登録結果 | `POST /api/notifications/register`、`PATCH /api/settings/notifications` | サーバーの機能設定＋この端末 |
| 表示 | 会話の開き方と思考の表示（`thinkingDisplay`） | 端末のAppStorage、`GET /api/settings`の`thinkingDisplay` | 端末のAppStorage、`PATCH /api/settings/thinkingDisplay` | この端末＋サーバー |
| 接続 | 接続先・ログイン方法・セッション管理・外部アクセス（`cloudflare`） | `store.serverURL`、`store.authMode`、`GET /api/settings`の`cloudflare` | 接続先の破棄、`PATCH /api/settings/cloudflare` | この端末＋サーバー |
| MCP | 使われているMCPを商用標準（変更不可）と個人用に分けて見せ、個人用を追加・削除する | `GET /api/mcp-servers` | `POST /api/mcp-servers`、`DELETE /api/mcp-servers/:id`、`POST /api/mcp-servers/sync` | サーバー（Body: personal-mcps） |
| 外部連携 | 1Password連携（`onePassword`）と通話ブリッジ（`callBridge`） | `GET /api/settings`の`onePassword`・`callBridge` | `PATCH /api/settings/onePassword`、`PATCH /api/settings/callBridge` | サーバー |
| アップデート | サーバーの部品を最新にする | `GET /api/updates`、保存した要求IDのGET、SSE `updates` | `POST /api/updates/plans`、`POST /api/updates/operations` | サーバー |
| 詳細設定 | 稼働中に数えない処理（a64）と不具合記録の読み取り窓口（`diagnostics`、その他未知の機能。廃止済み`webPush`は除外） | `GET /api/running-exclusions`、`GET /api/settings`の`diagnostics` | `DELETE /api/running-exclusions/:id`、`PATCH /api/settings/diagnostics` | サーバー |
| 利用と課金・機種変更 | 購読の状態・購入・復元・管理/解約・機種変更の引き継ぎ | `GET /api/subscription`、StoreKit | `POST /api/subscription/verify`、`POST /api/subscription/stripe/manage`、StoreKitの購入 | App Store＋サーバー |
| このアプリについて | 版 | Bundle | — | この端末 |
| 全体停止 | 全員のAIを止める・再開 | `GET /api/ai-control`、SSE `ai-control` | `PATCH /api/ai-control` | サーバー |

### Fallback page

The Mac settings pane is the reference. iPhone opens the same page from the settings list. The list shows the home selection and the ordered fallback targets for each pattern. When the home step is limited, the first usable fallback row is highlighted. The pattern editor offers CLI, model, and effort pickers. The first step is the home selection. Following steps are tried in order. Each pattern can contain up to five steps and the shared list can contain up to ten patterns. Moves and removals are available from the corresponding item menu. The editor applies changes to the page draft. The page Save action applies the entire draft to the server.

An invalid draft explains what to fix. A home with no effort filter overlaps every effort for that CLI and model. A concurrent change keeps the draft and shows the latest saved list for review. The user can take the saved list or explicitly overwrite it with the draft. Further concurrent changes return to the same review state.

## 3. 全項目に共通の状態と見せ方

すべての項目は次の語彙だけで状態を言う。ホームの各行は**右端に状態の札**、**題名の下にいまの状態の一行**（固定の説明文ではない）を出す。ページの先頭も同じ札と一行、その下に主ボタン1つ。

| 状態 | 札の色 | 意味 | 主ボタン |
| --- | --- | --- | --- |
| 未設定 | 灰 | まだ使っていない | 「設定する」系（項目ごとの動詞） |
| 設定済み／正常 | 緑 | 使える | なし、または「確かめる」 |
| 待ち | 紫 | 利用者の次の操作を待っている（コード待ち・公式サイトで認証の途中） | 「続ける」 |
| 確認中 | 紫 | サーバーや公式の応答を待っている | なし（自動で読み直す） |
| 完了 | 緑 | いま終わった | なし |
| 失敗 | 橙 | できなかった。理由を一文で | 「もう一度」系 |
| ログインし直す | 橙 | 資格情報が切れた | 「認証する」 |
| 確認できません | 橙 | 状態を読めなかった | 「読み直す」 |

- 失敗の一文は「何が起きたか＋利用者が次にすること」。生の符号・英文は閉じた「詳細」の中だけ。
- AIの本体（CLI）が入っていない（未インストール・入れられませんでした）AIも橙で要対応に数える（入れている最中は数えない）。各AIの行に本体の文と「最新版を入れる」を出す（requests-and-auth.md「AIの本体（CLI）の入れる・入っていない状態」）。
- 橙（失敗・確認できません）と更新あり・停止中の項目は、ホームの一番上の「要対応」の帯に重ねて出す。押すとその項目のページへ行く（AIの認証はそのAI・スロットの認証画面へ直接）。⚠B1（直した）`settings-attention-<項目>`の行を、iPhoneは一覧の最上段、Mac/iPadは左の列の最上段に出す。
- 状態を読めない時に「未設定」「未認証」と書かない。読めないことを言う。
- 札は設定のどこでも`BellBadge(text:tone:symbol:)`（`Design/BellTheme.swift`、色は`SettingsTone`：灰・緑・紫・橙）一つで出す。状態の語を色付きの文字だけで出さない（未設定も他の札と同じ形の灰の札）。
- 実装：行の一行と札は`SettingsSummary`（`Core/SettingsStatus.swift`）の純関数が決め、ホームの読み込みは`SettingsHomeState`（`Views/SettingsHome.swift`）が設定を開いた時・前面に戻った時・SSEで行う。AIの認証の札の語は行・画面と同じ`AuthenticationProgress`の語（ログインが必要・コード待ち等）を使う。
- 一覧の順（6セクション＋独立最下部）：
  1. **あなたとチーム**：プロフィール・チームの決まり・禁止ルール
  2. **AIとメンバー**：AIの認証と切替・チーム補助AI・端末
  3. **通知と表示**：通知・表示
  4. **接続と外部連携**：接続・外部連携
  5. **サーバー管理**：アップデート・詳細設定
  6. **アカウントと端末引き継ぎ**：利用と課金・機種変更・このアプリについて
  - （独立最下部）：全体停止

## 4. 利用者の導線（状態遷移）

### 4.0 ホーム

```mermaid
stateDiagram-v2
  [*] --> Home: 設定タブ（iPhone）／設定（Mac ⌘,）
  Home --> Page: 行を押す（Macは左の列で選ぶ）
  Home --> Page: 要対応の帯を押す
  Page --> Home: 戻る（iPhone）／別の行を選ぶ（Mac）
  Page --> SubPage: ページ内の行（AIの行・端末の行・1Password）
  SubPage --> Page: 戻る
  note right of Home
    各行: アイコン・題名・いまの状態の一行・状態の札
    「古いデータ」が何も消せていない時の一行は監査記録の注意で終わるので、切らずに全文を出し、札は下に置く
    ⚠B1（直した）全項目が「いまの状態の一行」と札を出す。旧記述：固定の説明文。札は通知・課金・全体停止の3つだけ
  end note
```

### 4.1 AIの認証（U1）

Claude や Antigravity で利用制限がリセットされたら、「AIの認証」で対象アカウントの「リセットを反映」を押す（Antigravity は上限中の時だけ行の下に解除予定とボタンが出る）。枠と制限を確認して反映すると、解除件数と残った制限が同じ行に出る。[送信と旧本体の扱い](requests-and-auth.md#claude-の利用制限リセットを反映する)。

段階・文・遷移は[requests-and-auth.md 状態機械](requests-and-auth.md#表示する認証の段階状態機械)が正本（checking / unknown / waitingSite / waitingCode / sendingCode / confirming / done / failed / needsLogin）。ここでは導線だけ。

```mermaid
stateDiagram-v2
  [*] --> List: AIの認証を開く（各行がGET）
  List --> AuthScreen: 行を押す
  state AuthScreen {
    [*] --> Read
    Read --> Done: 認証済み
    Read --> NeedsLogin: 未認証・期限切れ（signedOutAt）
    Read --> Failed: 失敗（理由）
    Read --> Unknown: 読めない
    NeedsLogin --> WaitingCode: 「認証する」
    Done --> WaitingCode: 「認証し直す」
    Failed --> WaitingCode: 「認証し直す」
    Unknown --> Read: 「状態を更新」
    WaitingCode --> WaitingCode: 「公式サイトを開く」→ブラウザ→戻る
    WaitingCode --> Sending: コードを貼って「認証コードを送る」
    Sending --> Confirming: 受付
    Sending --> WaitingCode: 送れなかった（理由＋「状態を更新」）
    Confirming --> Done: 3秒ごとに読み直す
    Confirming --> Failed
    WaitingCode --> Read: 「やめる」
  }
  AuthScreen --> List: 戻る（行は進行中なら「コード待ち」のまま見える）
```

- ⚠B2（直した：PR rapi/apple-auth-states）一覧のClaudeの行が`/api/accounts`の`loggedIn`で「認証済み」を出し、サーバーがコードを待っている間も終わったように見えた（11-11 20:01、開始24秒後に利用者が「済んだ」と判断）。
- ⚠B3（直した）待っている間の文が段階を問わず「公式サイトでの認証を待っています。」で、「コードを貼って送る」が言われていなかった。
- ⚠B4（直した）状態を見ただけの画面に「ログインの案内を取得できません」が出ていた。開き直した画面に「やめる」が無かった。
- ⚠B18（Root review、直した）一覧のどの行にも紫の主ボタン「認証し直す」が出ていた。→ 主ボタンはログインが必要・失敗・途中の行だけ。使える行は矢印だけ。
- ⚠B19（Root review、直した）1stの行に緑の「認証済み」と、橙の上限の行が2つ並んでいた。→ ログインの札とは別に上限を1行：「上限中・11/13 17:00に戻ります（いまは2ndで動いています）」。
- ⚠B20（Root review、直した）「使用中: アドミ BellTeam Webアプリ、アリス Lattice…」と名前と役職が並んでいた。→ 「52人が使用」だけ。
- ⚠U01（オーナー指示 2026-12-09）全AIを契約している利用者ばかりではないため、ログインしていないAI・Claudeの2つ目はホームの「AIの認証」行で要対応にも橙の「ログインが必要」の札にも数えない（`SettingsSummary.ai`が`needsLogin`を除く）。失敗・確認できない・未インストールは従来どおり要対応。ログインはAIのページと認証画面から行う。
- ⚠B5（直した）ホームの「AIの認証」行は全AI（Claudeは1つ目・2つ目）を読み、最も悪い段階を一行と札で出す（「すべて認証済み」「Claude 1つ目のアカウントのログインが必要です」）。旧記述：ホームの「AIの設定」行は、どのAIかがログインし直す必要があっても何も示さない。→ 行の一行は「すべて認証済み」／「Claude 1stのログインが必要」など最も悪い状態、札もそれに合わせる。

### 4.2 端末（U2）

```mermaid
stateDiagram-v2
  [*] --> TList: 端末を開く（GET /api/terminals）
  TList --> Empty: 登録なし
  Empty --> Add: 「端末を追加」（Macは「このMacを追加」も）
  TList --> TDetail: 端末の行を押す
  Add --> TDetail: 保存
  state TDetail {
    [*] --> Unchecked
    Unchecked --> Checking: 「つながるか確かめる」
    Checking --> Reachable: つながる
    Checking --> Unreachable: 眠っている・届かない（起きれば再開）
    Checking --> Refused: 接続を断った（リモートログインを確かめる／Macは「共有設定を開く」）
    Checking --> KeyMissing: 鍵が無い・入っていない（「鍵を設定」／「このMacにこの鍵を入れる」）
    Checking --> HostKey: ホスト鍵を確かめる必要（「ホスト鍵を確かめる」）
    Refused --> Checking: 直してから確かめる
    KeyMissing --> Checking: 鍵を入れてから確かめる（自動）
    HostKey --> Checking: 指紋を入れて信頼
    Unreachable --> Checking: もう一度
  }
  TDetail --> TList: 戻る
```

- ⚠B21（Root review、直した）項目の説明が「メンバーの席を動かすMacと、その鍵」で、一覧にはWindows・Linuxもある。→ 「Mac・Windows・Linux」。
- B6の材料（クラスト PR #1078、未採用）：`GET /api/terminals`・`/api/terminals/:id`の各項目に`lastCheck`（null=未確認、`{reachable:true,checkedAt}`=つながる、`{reachable:false,reason,action?,checkedAt}`=つながらない。reason・actionは`POST …/check`と同じ）。行の札は`lastCheck`と`checkedAt`で出す。旧本体は省略＝未確認。届くまで代わりの実装はしない（Root裁定）。
- ⚠B6 一覧の行は、その場で「確かめる」を押した端末にしか「つながる／つながらない」を出さない（確認結果はこの画面のメモリだけ）。開いた時は全部「状態なし」で、IDと「アドレス · OS · 持ち主」の文字の列になる。→ 行の札は鍵の状態（未設定・設定済み）と、最後に確かめた結果（サーバーが返す時刻付き）。確かめていなければ「未確認」と言う。
- ⚠B7（直した・つながるかを除く）ホームの「端末」行は「3台・鍵が未設定の端末が1台」を出す。つながらない端末の数は`lastCheck`（PR #1078）が届くまで出さない。旧記述：ホームの「端末」行は、鍵が未設定・つながらない端末があっても何も示さない。→ 「2台・1台つながりません」の一行と橙の札。

### 4.3 1Password（U3）

```mermaid
stateDiagram-v2
  [*] --> OPNot: 未連携
  OPNot --> OPChecking: tokenを貼って「保存して連携を確かめる」
  OPChecking --> OPOn: 連携できました（読める保管庫と鍵の数）
  OPChecking --> OPFail: 連携できませんでした（サーバーの理由）
  OPChecking --> OPNot: tokenが ops_ で始まらない（送らずに言う）
  OPFail --> OPChecking: tokenを貼り直す
  OPOn --> OPNot: 連携を外す
  OPOn --> OPFail: 後でtokenが失効（一覧の再取得で分かる）
```

- ⚠B8（直した）1Passwordはホームの1項目（`settings-row-onepassword`）になり、札（連携中・未連携・失敗）を出す。追加機能の一覧から外した。旧記述：1Passwordは「追加機能」の中にある。利用者は「1Password」を探すが、ホームには「追加機能：通知の送信などを使うための設定」としか無い。→ 1Passwordをホームの1項目にし、札（連携中・未連携・失敗）を出す。「追加機能」は残りの機能設定だけ（通知の送信など）。

### 4.4 通知（U4）

この端末に通知が届くには、3つが要る：サーバーで通知の送信が有効、端末のOSで許可、この端末の登録。

```mermaid
stateDiagram-v2
  [*] --> NRead: 通知を開く
  NRead --> ServerOff: サーバーで通知の送信が無効
  NRead --> OSOff: 端末の通知がオフ
  NRead --> NotRegistered: 許可済み・未登録
  NRead --> On: この端末に届く
  ServerOff --> ServerSetup: 「サーバーで通知を使う」→通知の送信の設定画面へ直接
  ServerSetup --> NRead: 保存して戻る
  OSOff --> OSSettings: 「端末の通知設定を開く」
  OSSettings --> NRead: 戻る（前面に戻った時に読み直す）
  NotRegistered --> Registering: 「この端末で受け取る」（未確定ならOSの許可を求める）
  Registering --> On: 登録できた
  Registering --> NFail: 登録できなかった（理由＋もう一度）
  NFail --> Registering: もう一度
```

- ⚠B9（直した）通知のページは開いた時と前面に戻った時にOSの許可とサーバーの設定を読み、4状態（サーバーで無効・OSでオフ・未登録・届きます）の札と一文を出し、その状態の主ボタン1つだけを出す。登録しているあいだはボタンが「登録しています…」、失敗の一文はボタンの下。旧記述：ページは「状態：…」の文字一行と、状態に関係なく常にある2つのボタン。登録済みでも「この端末で通知を受け取る」が並ぶ。開いた時の状態は「未設定」から始まり、ボタンを押すまで実際の状態を読まない。→ 開いた時にOSの許可とサーバーの設定を読み、上の4状態のどれかを札で言い、その状態の主ボタン1つだけ出す。
- ⚠B10（直した）サーバーで無効の時の主ボタン「サーバーで通知を使う」は通知の送信の設定画面を直接開く。旧記述：サーバーで無効の時は「追加機能で通知の送信を設定する」から一般の機能一覧へ飛び、そこから探させる。→ 通知の送信の設定画面へ直接行く。
- ⚠B11（直した）ホームの通知の札は4状態と失敗に従う。旧記述：ホームの札は「サーバーで無効」の時の「未設定」だけで、OSでオフ・未登録・登録失敗は出ない。

### 4.5 アップデート（U5）

段階と文は[update.md](update.md)が正本（確認中／更新を確認できませんでした／<名前>を更新できます／更新の前に→更新しています／更新しました／更新できませんでした／すべて最新です）。

- ⚠B12（直した）ホームのアップデート行は`UpdateContent`の見出し（「<名前>を更新できます」「すべて最新です」「更新しています」「更新できませんでした」…）と札を出す。旧記述：ホームの「アップデート」行は、更新があっても固定の説明文「サーバーの部品を最新にする」だけ。更新ありはロゴ右の小さな印にしか出ない。→ 行の一行と札に「1つ更新できます」「更新しています」「更新できませんでした」「最新」。

### 4.6 全体停止（U6）

```mermaid
stateDiagram-v2
  [*] --> SRead: 開く（GET /api/ai-control）
  SRead --> Running: 動作中
  SRead --> Stopped: 停止中
  SRead --> SUnknown: 読めない（「状態を再確認」）
  Running --> Stopping: スイッチをON
  Stopping --> Stopped: 全員止まった
  Stopping --> Unconfirmed: 止まったか確かめられない（N人）。「状態を更新」
  Unconfirmed --> Stopped: 読み直して確かめられた
  Stopped --> Running: スイッチをOFF
  SUnknown --> SRead: 再確認
```

今の導線は成立している（札・一行・失敗からの出口あり）。ホームの札も出ている。

### 4.7 プロフィール（U7）・仕事の要約を書くAI（U8）

```mermaid
stateDiagram-v2
  [*] --> Editing: 開く（読み込み）
  Editing --> Saving: 「保存」
  Saving --> Saved: 保存しました
  Saving --> SaveFail: 保存できませんでした（入力は残る）
  SaveFail --> Saving: もう一度
  Saving --> Partial: プロフィールは保存、決まりは保存できなかった
  Partial --> Saving: もう一度（決まりだけ送り直す）
```

- ⚠B13（直した）プロフィールはOwnerだけを保存する（決まりは別項目）。保存の失敗は「プロフィールを保存できませんでした。入力は残っています」、保存後の表示更新だけの失敗は「プロフィールは保存しました。画面の表示を更新できませんでした」と言い分ける。決まりの保存失敗は「決まりを保存できませんでした。…プロフィールには影響しません」。旧記述：プロフィールの保存は2つの要求（Owner・決まり）で、後ろだけ失敗した時に「どちらが保存されたか」を言わない。→ 一部保存を別の文で言う。
- ⚠B14（直した）「仕事の要約を書くAI」はホームの独立した1項目（`settings-row-summary`）で、一行に「Claude · haiku · CLIの既定」など選んでいる値を出す。AIの認証ページのカードは無くなった。旧記述：「仕事の要約を書くAI」は「AIの設定」ページの、認証の一覧の下のカードで、ホームからは見えない。→ ホームの独立した1項目にし、一行に「Claude Haiku · 低」など選んでいる値。

### 4.8 接続（U10）・利用と課金（U9）・表示・このアプリについて

- ⚠B15（直した）「別のサーバーにつなぎ直す」は「接続先を変えますか？ この端末の通知も止まります。サーバーの会話や設定は消えません。」の確認を挟む。旧記述：「別のサーバーにつなぎ直す」は確認なしの1回押しで、この端末の通知登録を外し、保存した接続先を消す。→ 「接続先を変えますか？この端末の通知も止まります」の確認を挟む。
- ⚠B17（直した）Mac/iPadのページの中の行は右のページの中で開く（原因：窓の詳細列は自前のNavigationStackを持ち、ページ内のNavigationLinkはその外側へ積まれて設定の列ごと置き換えていた。右ページが`SettingsPageNavigator`の自前の積み重ねを持ち、`SettingsNavLink`がそこへ積む。iPhoneは従来のNavigationLink）。ページの題は内容の先頭に出す。旧記述：ページの中の行（AIの行・端末の行・追加機能の行）を押すと、設定の項目の列ごと右側が新しい画面に置き換わる（撮影：mac-settings-ai-auth-*・mac-settings-terminal-*）。どの項目の中にいるかが見えず、戻り口は窓の上の小さな戻るだけ。→ 項目の列は残し、右のページの中で開く。ページの題（「Claude 1stアカウント」等）を内容の先頭に出す。
- ⚠B16（直した）接続先は「接続」だけ。「このアプリについて」は版だけ。旧記述：「接続」と「このアプリについて」が同じ接続先を表示する。→ 接続先は「接続」だけ。「このアプリについて」は版だけ。
- 利用と課金：開発者として利用中／有効／未購入の札と一行。購入・復元の失敗は理由と「もう一度」。今の札はホームにある。

### 4.8b 稼働中に数えない処理（a64）

Web（a63、user-paths.md 4.10）と同じ語・同じ札。Macが基準の見た目で、Windows（a65）が合わせる。

```mermaid
stateDiagram-v2
  [*] --> Read: 設定を開く／前面に戻る／ページを開く
  Read --> List: 200（承認済み・答え待ちのカード）
  Read --> Empty: 200で両方が空「いまは何もありません。メンバーの処理は、すべて作業中に数えます。」
  Read --> Old: 404/405 旧本体「本体を更新すると使えます」
  Read --> Fail: 503・通信・読めない応答「一覧を読めませんでした」＋「読み直す」
  List --> Confirm: 「一覧から外す」
  Confirm --> Removing: 確認で「外す」（ボタンは「外しています…」、他の外すは止める）
  Removing --> Read: 200／404「もう一覧にありませんでした」
  Removing --> Read: 503「一覧を読めないため、外せませんでした」／他「外せませんでした。もう一度お試しください」
  Fail --> Read: 読み直す
```

- ホームの一行：「N件」か「なし」、答え待ちがあれば「・答え待ちN件」。札は出さない（答え待ちはApproval Boxが知らせる）。読めない時は「確認できません」の橙の札で要対応の帯へ。旧本体は「本体を更新すると使えます」で札なし。
- 承認済みのカード：アイコン（処理＝`terminal`、子の席＝`person.crop.circle`）、処理の語（処理は「<exe> <args>」、子の席は「<AI名> の子の席「<session>」」か「（どの席でも）」）、対象（「全員」か名前、知らないIDはそのまま）、承認（`approvedAt`）、理由、提案（`from`の名前）、「一覧から外す」（赤の枠線、確認つき）。
- 答え待ちのカード：「追加の提案」／「外す提案」、同じ語（外す提案は一覧の`id`の項目、無ければ「（一覧にない処理）」）、追加なら対象、提案、出した日時（`filedAt`）、`approved`なら「承認済み。一覧に空きができたら載ります。」、それ以外は「Approval Boxで、あなたの答えを待っています。」。答えるボタンは置かない。
- 読む順：設定を開いた時・前面・ページ・外した後の読取は別々に走る。読取ごとに番号を取り、答え（成功も失敗も）は、その時点で一番新しい読取のものだけを反映する。外す前に始めた遅い読取が外した後の読取より後に終わっても、外した項目は戻らない。
- 実装：`Core/RunningExclusions.swift`（応答の型・語・ホームの一行・外す失敗の文。純関数）、`Views/RunningExclusionsPage.swift`（ページ）、読取は`SettingsHomeState.loadExclusions()`。

## 4.9 ボタンと、押した後に見えるもの

規則（Owner 2026-11-11 22:2x JST）：
- **押した結果は、押したボタンのその場に出る。** 待つ間はボタン自身が「…しています」になり、結果・失敗の一文はボタンのすぐ上か下。利用者に上下左右を探させない（スクロールしないと見えない所、別の列、画面の最下部に出さない）。
- **その状態で要るものだけを見せる。** 今の状態に関係ないボタン・欄は出さない。内部のID・生の値・符号・Aitermの文は出さない（必要なら閉じた「詳細」の中）。
- Mac/iPadの設定は「アプリの列｜設定の項目の列｜ページ」の3列。項目を押した結果は右のページに出る。ページの中の操作の結果は、そのページの中の押した所に出す（左の列や別の窓に出さない）。項目の列の札も同時に変わる。詳細列の幅が660pt未満の時（iPadの縦向きなど）は項目の列とページを並べず、iPhoneと同じ一覧→ページの1列にする（`SettingsView`の`narrow`。ページを開いたまま幅が変わった時は、一覧へ戻った時点で並びを切り替える）。
- 次の一手が別の画面にある時は、その画面へ直接行くボタンを、結果の一文の隣に置く。

| 画面 | ボタン | 押した後に見えるもの（目標） | 今（build 133） |
| --- | --- | --- | --- |
| ホーム | 項目の行 | その項目のページ。先頭に札・状態の一文・主ボタン | 直した（B1・S8）先頭は小さなアイコン・札・状態の一文・主ボタン（Mac/iPadはページの題も）。フォームのページ（表示・プロフィール）はフォームのまま |
| ホーム | 要対応の帯 | 対応が要る項目のページ（AIの認証なら該当のAIの認証画面） | 直した 一覧の最上段に「要対応」の帯（`settings-attention-<項目>`） |
| AIの認証の一覧 | AI・Claude 1st/2ndの行 | 認証画面。今の段階の一文と、その段階の操作だけ | 直した 仕事の要約を書くAIは別項目（B14）。旧：一覧の下に「仕事の要約を書くAI」のカードが常に並ぶ（⚠B14）。⚠ 撮影（mac-settings-ai）：2ndの行に「使用中: アドミ BellTeam Webアプリ、アリス Lattice Plan/lifecycle・席の…」と、メンバーの名前と役職の文が切れるまで並ぶ。札「認証済み」は小さな緑の文字だけ |
| 認証画面 | （開いた時） | 先頭に「Claude 1stアカウント」の名前と札、状態の一文。その状態の主ボタン1つ | 直した（S7）一つのカードに、名前（とメール）・札・状態の一文・その段階の操作だけ。旧：撮影（mac-settings-ai-auth-claude-1st）：先頭が「52人が使用」、続いて「認証済みです。」と、Aitermの「認証完了／公式CLIで認証完了を確認しました。」が二重。ボタンは別の区画に「認証し直す」「状態を更新」の文字だけ |
| 認証画面 | 認証する／認証し直す | 同じカードの中で、一文が「コード待ち」になり、そのすぐ下に「公式サイトを開く」→コード欄→「認証コードを送る」の順 | 直した 「認証コードを送る」は「送っています…」になり、失敗の一文はその直下。Aitermの題・本文は出さない。旧：待つ間の印と失敗の文はフォームの最下部（ボタンの下の別の行）。案内はボタンの上の別の区画。サーバーの文（Aitermの題・本文）と状態の文が二重に出る |
| 認証画面 | 公式サイトを開く | ブラウザ。戻ると同じ場所にコード欄があり、一文が「コードを貼って送る」と言う | ⚠B3（直した）一文が「公式サイトでの認証を待っています」だけで、終わったように読めた |
| 認証画面 | 認証コードを送る | ボタンが「送っています…」になり、その下に「公式の応答を待っています」→「認証済みです」 | 直した ボタン自身が「送っています…」、失敗の一文はボタンの直下 |
| 認証画面 | 状態を更新 | その場の一文が新しい状態になる。失敗はボタンの下 | 直した 読めない・失敗の状態と、押した操作が失敗した後だけ出る。失敗はボタンの下 |
| 認証画面 | やめる | 一文が「ログインが必要」等の読み直した状態に。コード欄は消える | ⚠B4（直した）開き直した画面では出なかった |
| 端末の一覧 | （開いた時） | 端末ごとに「つながる／つながらない／未確認」と鍵の札 | ⚠ 撮影（mac-settings-terminals）：「kite@192.168.1.12:22 · macOS · 自分の端末」と鍵の札だけ。つながるかは出ない |
| 端末の一覧 | 端末の行 | 端末の詳細。先頭に「つながる／つながらない（最後に確かめた時刻）」と鍵の札 | ⚠B6 行の題が内部のID（`terminalId`）、二行目がアドレス・OS・持ち主の生の値 |
| 端末の詳細 | つながるか確かめる | ボタンが「確かめています…」、結果の一文と、次の一手のボタン（鍵を設定・共有設定を開く・ホスト鍵を確かめる）がそのすぐ下 | 撮影で確かめる（[terminals.md](terminals.md)の確認結果の表の文） |
| 1Password | 保存して連携を確かめる | ボタンが「連携を確かめています…」、結果の一文は主ボタンのすぐ上 | 成立（[settings-and-profile.md 1Password](settings-and-profile.md#1password連携onepasswordusage-838)） |
| 通知 | （開いた時） | この端末の状態（届く／OSでオフ／未登録／サーバーで無効）の札と一文 | 直した 開いた時と前面に戻った時にOSの許可とサーバーの設定を読み、4状態のどれかを札と一文で言う |
| 通知 | この端末で受け取る | ボタンが「登録しています…」、結果の一文はボタンの下。登録できたらボタンは消える | ⚠B9 登録済みでもボタンが残る。失敗は別区画の帯 |
| 通知 | 端末の通知設定を開く | OSの設定。戻ると読み直した状態 | 直した OSでオフの時だけ主ボタンとして出る。前面に戻ると読み直す |
| 通知 | サーバーで通知を使う | 通知の送信の設定画面へ直接 | ⚠B10 一般の「追加機能」の一覧へ飛ぶ |
| アップデート | 更新する | 同じまとまりの中に「更新の前に」（対象・止まるもの）と「更新を始める」 | 撮影で確かめる（[update.md](update.md)の標準画面） |
| プロフィール | 保存 | ボタンが「保存しています…」、結果の一文はボタンのすぐ近く | 撮影で確かめる。⚠B13 一部保存を言わない |
| 接続 | 別のサーバーにつなぎ直す | 確認（「通知も止まります」）→接続先の選択画面 | ⚠B15 確認なしで接続先の選択画面へ |
| 全体停止 | スイッチ | スイッチのすぐ下の一文が「停止の指示を送っています」→「停止中」 | 成立 |

## 4.9b サブページの型（すべての設定のサブページ）

端末の詳細・追加機能の編集・1Password・仕事の要約を書くAI・AIの認証画面・決まりの編集は同じ型：

| 部品 | 決まり |
| --- | --- |
| 先頭 | アイコン・題名・一行の説明・札（`SettingsSubHeader`。項目そのもののページは`SettingsPageHeader`）。読み込み中も先頭は出す（空のカードに回転だけを置かない） |
| 内容 | カード（Formの区画）。上から詰め、幅は620ptまで（`settingsSubPage()`）。区画の間は一定の余白 |
| 主ボタン | 1つだけ。塗りつぶしの紫（`SettingsMainButton`、`BellPrimaryButtonStyle`で自前に描く：有効は紫の塗り＋白文字、押せない時は薄い紫。Macの窓がキーでなくても灰色にならない）。押している間は「…しています」。失敗の一文はそのすぐ下。保存を文字のリンクにしない |
| 副の操作 | 枠線だけ（`.bordered`）か文字。取り消せない操作（外す・登録を消す）は`role: .destructive`で、押すと確認する |
| 見せない物 | 保存した値（秘密も通常の値も）は「登録済み」の札と「変更」だけ。端末の宛先・Audience・MCPのURL・符号は閉じた「詳細」の中だけ。欄の名前と入力例（プレースホルダ）を同じ文字にしない |

- 追加機能の一覧：機能ごとにアイコン・名前・一行の説明・札・矢印。ページの先頭は「5つ使用中・1つ未設定」。
- 追加機能の編集：項目に`guide`があれば手順とhttpsのリンクを欄の上に出す。保存済みの秘密の欄は「変更」の隣に「削除」（赤）があり、確認の後 `PATCH /api/settings/:id` へ `enabled:false` とその欄の `""` だけを送って読み直す。
- 仕事の要約を書くAI：CLIは名前、モデルは表示名（`ModelChoice.label`）、エフォートは低・中・高。ホームの一行も同じ。
- 端末の詳細：先頭にアイコン・名前・OS・つながるか／SSH鍵／sudo鍵の札（折り返す流れで、どの端末も同じ並び）。接続先は`user@host:port`の1行で、残りは「詳細」。つながるかは`lastCheck`（#1078）が届くまで「まだ確かめていません」の灰の札を先頭に1度だけ出し、「つながるか」のカードは確かめた結果（または鍵の入れ直し）がある時だけ出す。主ボタン「つながるか確かめる」は別の行。外す・端末の登録を消すは赤の枠線で確認つき。ホスト鍵が信用済みなら「このMacを確かめる」は出さない。Claude Codeの更新は札つきの1行。端末の追加・編集のシートも同じ型（先頭、区画の余白、主ボタン「保存」とその下の失敗）で、欄の名前は「端末の名前（あとで変えられません）」。
- 利用と課金：先頭の札と一文が状態（開発者として利用中・購読中…）。ページには説明・3ストアの行（App Storeに購入・購入を復元）・再確認と、一行の控えめなリンク（利用規約・プライバシー方針・サポート）だけ。
- チームの決まり：`SECTION <topic>`の見出しの下に、`RULE <id>`を頭にしたカード。すべての節に小さな札（する・してよい・しない（赤）・例外・前提・目的・理由・いつ）。本文はOwnerの書いたまま（英文のまま）。
- 通知・1Password・利用と課金のホームの一行は、列の幅で切れない短さにする（「保管庫1件・SSH鍵15件」「この端末に届きません」「開発者として利用中」）。
- AIの認証画面：先頭にアカウント名・そのメール・上限の一行（Claudeの1つ目／2つ目で見分けられる）。
- Macの左の項目の列は、どの行も題名1行・状態1行で同じ高さ（長い状態は切る。全文はページの先頭）。iPhone・iPadの項目の行は状態を2行まで折り返す。
- コントラスト（4.5:1以上）：入力欄の例文は`BellTheme.prompt`、白い絵の橙・茶・水色・灰の札の下地は`BellTheme.iconTile`、「最新」の札は`mintText`、待ちの無い決裁箱の入口の下地は`muted`。

## 4.10 Webとの共通

§3の状態の語彙と札の色は、Webの設定（担当アドミ）と同じにする。同じ項目は同じ語・同じ色で言う（Root review 2026-11-11 E）。

## 5. 文字の一覧にしない規則（受入の基準）

- ホームの行の二行目は、その項目の**いまの状態**の一文。固定の説明文を置かない。
- ページの先頭は、札・状態の一文・主ボタン1つ。設定値の羅列（`LabeledContent`の並び）を主役にしない。
- 1つのページに主ボタンは1つ。状態に合わないボタンは出さない（登録済みに「登録する」を出さない）。
- どの失敗にも、その画面の中に出口（もう一度・読み直す・直す場所へ直接行くボタン）がある。

## 5.1 保存中と読めない時（Epinel #1114）

- 保存（PUT /api/user-rules、PATCH /api/settings/:id、1Passwordの確かめ）を押してから応答が出るまで、その画面の入力欄と切替は止める。押した後の書き換えは送った内容に入らず、成功で画面が閉じると消えるため。失敗したら入力欄は戻り、入力した値は残る（秘密の値は従来どおり送信前に消す）。
- ホームの「AIの認証」は、`/api/accounts`が404の時だけ旧本体として1行のClaudeで数える。404以外の失敗（5xx・通信・応答を読めない）は「Claudeのアカウント」を確認できませんとして数え、「すべて認証済み」と言わない（要対応の帯に出し、押すとAIの認証の一覧へ）。判定は`ClaudeAccountsRead.failure`。

## 6. 版と互換

旧本体（`/api/accounts`・`signedOutAt`・`session_id`・`onePassword`・`/api/terminals`の無い本体）では、その項目の札を「確認できません」にせず、旧来の1行・旧来の文に戻す（各機能の文書の旧本体の節）。
