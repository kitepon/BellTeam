# 利用設定・通知の処理と保存順序

[担当図と公開契約](README.md)の詳細。矢印は呼出しまたは渡す値、破線は保存後の通知。応答・保存・Bot受付・Bot処理完了を分ける。既存のsupport-details.mdからusage所有章を移管した。

Shared Settings includes the [rate-limit fallback configuration](rate-limit-fallback.md) read by Execution and edited by native apps.

## 秘密入力：値の保存とBotへの知らせは別

```mermaid
flowchart TD
  Ask["Botが秘密入力を依頼"] --> Create["依頼Bot・部屋・項目を検証"]
  Create --> Pending["pendingの依頼を保存"]
  Pending -.-> Card["カード・SSE・端末通知"]
  Card --> Owner{"Ownerの操作"}
  Owner -->|"登録"| Value["値を検証<br/>専用ファイルを新規作成"]
  Owner -->|"断る"| Cancel["cancelledを作る"]
  Value --> State["submittedまたはcancelledを保存<br/>notification pending"]
  Cancel --> State
  State --> Notify["場所と結果だけを<br/>Owner発言としてBotへ受付"]
  Notify --> Result["notification sent / failedを保存"]
  Result --> Reply["公開状態をHTTPへ返す"]
  Pending -->|"依頼Botの取下げ"| Withdraw["withdraw → finish<br/>所有を確認してcancelled保存<br/>notification not_needed"]
  State -->|"入力済みBot依頼: 依頼Botのcancel_secret_request<br/>またはOwnerの取消"| Erase["erase<br/>（botId付きのsubmittedだけ。端末鍵の依頼はここへ来ない）"]
  Erase --> EraseCred["SecretCredentials.eraseRequest<br/>結び付いた鍵を失効（unbound）<br/>保存値ファイル・1Password参照記録を削除<br/>1回用のメモリ値を削除"]
  EraseCred --> EraseSave["finishRequest(from: submitted)<br/>cancelled保存・pathを外す<br/>Bot取下げはnot_needed、Owner取消は通知"]
  EraseSave -.->|"以後のuse_secret"| Closed["SECRET_REQUEST_CLOSED"]
  State -->|"依頼Botのuse_secret"| Seat{"internal HTTPで席を確定<br/>本文botIdは使わない"}
  Seat -->|"分身・未確定"| Refuse["403で拒否<br/>コマンドを起動しない"]
  Seat -->|"本人の席"| Use["所有・submittedを確認（pendingはSECRET_REQUEST_PENDING 409）<br/>system限定capabilityで<br/>read/resolveValue"]
  Use --> SeatRun["依頼Bot自身のprojectで席UIDのコマンドを起動<br/>値は標準入力へ渡してEOF"]
  SeatRun --> UseReply["終了コードと出力を返す<br/>出力中の値は伏せる"]
```

| 処理 | caller → 実関数 | 読むもの / 変更するもの | 失敗時・返却 |
| --- | --- | --- | --- |
| 依頼 | MCP `request_secret` → `internalApi.requestSecret` → `createControlApi` → `createUsageApi` → `SecretRequests.create` | Bot台帳・任意roomの参加者を読む。`state/secret-requests/<id>.json`へ保存 | 検証失敗は作成前に返す。保存後に`onRequest`を呼ぶ |
| カード | `create/get/initialize/save` → `CardTimelines.put` → `timelineView` | itemをBot/room別の表示索引へ投影 | 索引は正本ではない。値そのものを含まない |
| 値の提出 | Web `openSecretInput.finish` / Apple → public HTTP → `submit` → `finish` | `busy`で同じ依頼の同時処理を抑え、`state/secret-values/<toolId>/secrets/<id>`を0600/`wx`で新規作成。`oneTime`の依頼はファイルを作らずchildのメモリだけに置き、`resolveValue`の1回目で取り出して消す | 値・NUL・byte長を検証。既存ファイルを上書きしない。`oneTime`は1Password参照を拒否 |
| Owner取消 | public HTTP → `cancel` → pendingは`finish`、`botId`付きのsubmittedは`erase` → `SecretCredentials.eraseRequest` → `finishRequest(from: submitted)` | pendingは状態だけを変更。submittedは結び付いた鍵を失効し、保存値ファイル・1Password参照記録・1回用のメモリ値を消してから取消を保存（`path`を外す）。どちらも依頼Botへ通知 | pendingは値ファイルを作らない。端末鍵の依頼（`botId` null）は今までどおり`finish`でpendingだけ |
| Bot取下げ | MCP `cancel_secret_request` → internal HTTP → `withdraw` → pendingは`finish`、submittedは`erase` → `SecretCredentials.eraseRequest` → `finishRequest(from: submitted)` | `botId`一致を確認。入力済みなら`SecretCredentials.eraseRequest`で結び付いた鍵を失効し、保存値ファイル・1Password参照記録・1回用のメモリ値を消す。取消と`not_needed`を保存し、`path`を外す | 自分への新しい配送を起こさない。消した後の`use_secret`は`SECRET_REQUEST_CLOSED` |
| Botが値を使う | MCP `use_secret`（分身は`forkWritesProject`で拒否）→ `internalApi.useSecret`（席header付き）→ internal HTTP `/use`（`resolveInternalSeat`で席を確定。未確定403 `BELLTEAM_SEAT_UNRESOLVED`、分身403 `FORK_PROJECT_WRITE_REFUSED`。本文のbotIdは使わない）→ 組立ての`secretRequests.useValue`（[secret-use.mjs](../../../../src/secret-use.mjs)）→ usage facadeの`secrets.get`/`secrets.resolveRequest`（それぞれ新しいmethod限定system capability）→ 依頼Botのmembersプロフィールに`terminalId`が無ければ`createSeatProcessRunner(依頼Botのproject)`、有れば`terminals :: connection.runOnTerminalStdin({botId, terminalId, cwd: projectRoot, command, args, stdin, timeoutMs})`（リモート席。2026-12-03 Owner案A。端末の確認は端末側が行う）。terminals接続口が無い設置は503 `SECRET_USE_UNAVAILABLE`で、コンテナ内では走らせない | 確定した席のBotと依頼の`botId`一致・submittedを確認（pendingは409 `SECRET_REQUEST_PENDING`＝入力待ち。取消・使用済みは`SECRET_REQUEST_CLOSED`）。値は本体プロセスのメモリから席UID（seat-exec）の子の標準入力へだけ渡す。`oneTime`はこの1回で消える。保存値は何度でも使える | 値をMCP引数・HTTP応答・診断へ出さない。応答の出力中の値（前後の空白を除いた形）を`[secret]`へ置換。出力上限1MiB・10分で停止。席runtimeの無い設置は503 `SECRET_USE_UNAVAILABLE`。リモート席の失敗は固定コードのまま返す（`TERMINAL_NOT_REGISTERED`/`TERMINAL_OS_UNSUPPORTED` 409、`TERMINAL_UNAVAILABLE` 503、`TERMINAL_TIMEOUT` 504、`OUTPUT_TOO_LARGE` 413、`COMMAND_INVALID` 400）。値は引数・環境変数・一時ファイル・ログへ出ない。1回限りの値は、解決の後の失敗でも使い切りになる（ローカルと同じ） |
| 結果を知らせる | `finish` → 組立ての`notify` → `secretCompletionMessage` → `messenger.enqueueUserTurn` | `path`と結果を通常会話へ保存。秘密値は渡さない | ここでの`sent`は会話の受付まで。通知例外は`failed`として保存して返す |
| HTTPの失敗 | `respondHttpError`のsecret専用分岐 | 既知エラーは404/409/400。不明エラーは固定文だけをDiagnosticsへ | 例外本文/stackを診断へ渡さない。500 `SECRET_OPERATION_FAILED`。この分岐は一般500用の相関3headerを付けない |

Webの入力値は送信前・画面非表示・dialog終了時に空にする。POSTはredirect拒否/no-store。HTTPはinternalからの値登録を拒否し、publicでは接続・Content-Type・cross-siteを確認する。これらは[secret-input.js](../../../../web/secret-input.js)、[usage/http-api.mjs](../../../../src/usage/http-api.mjs)、[secret-requests.mjs](../../../../src/secret-requests.mjs)がそれぞれ持つ責任である。

値ファイル作成後に状態保存が失敗する場合、HTTPエラーだけから「値は未保存」とは言えない。`finish`は値ファイルと依頼状態を一つのtransactionにしていない。現状の順序を図に残し、今回の図整理で自動再送やrollbackを加えない。

## 質問：回答の保存後に会話へ渡す

```mermaid
sequenceDiagram
  participant Bot as 依頼Bot
  participant Question as OwnerQuestions
  participant Disk as 質問の正本
  participant UI as Owner画面
  participant Talk as 会話の受付
  Bot->>Question: ask_owner（質問・選択肢）
  Question->>Disk: openを保存
  Question-->>UI: カード・変更通知・push
  UI->>Question: answer（choiceまたはtext）
  Question->>Question: open・同時操作・選択肢を確認
  Question->>Disk: answeredと回答文を保存
  Question->>Talk: ownerAnswerMessageをenqueueUserTurn
  alt 会話の受付成功
    Talk-->>Question: 受付結果
    Question-->>UI: answered
  else 会話の受付失敗
    Talk-->>Question: 例外
    Question-->>UI: HTTPエラー（answeredは残る）
  end
```

`runBellTeamTool.ask_owner → internalApi.askOwner → createControlApi → OwnerQuestions.create`が作成経路。`web/owner-question.js:renderOwnerQuestion.send → answer`が回答経路。保存は`state/owner-questions/<id>.json`、表示は既存`CardTimelines`、新規依頼の端末通知は`PushNotifications.question`である。

`OwnerQuestions.answer`は秘密入力の`finish`と違い、通知失敗を保存した`failed`値に変換せず例外を返す。画面の「送れませんでした」は回答未保存の証明ではない。再取得したカードはansweredになり得る。共通化できるのは既存の表示索引であり、回答・秘密値・通知失敗の状態機械は同一にしない。秘密入力にも質問にも新しい永続配送キューはない。

提出済みrequestを元sessionへ入力する一回消費の経路は退役した（[退役の記録](submitted-secret-consumption.md)）。通常の秘密保存/通知と既setup入力の内部拒否は保持する。

## Language of the message the Bot gets

The answer of a question and the submit / cancel of a secret carry the Owner app's language: `createUsageApi` reads `Accept-Language` (never the body), passes a non-ja locale to `answer` / `submit` / `cancel`, and the card stores it as `locale`. `ownerAnswerMessage` and `secretCompletionMessage` render from the catalog (`src/usage/messages/`); no `locale` = Japanese (Approval Box mirroring sends none). The facade asks an older usage child once more without `locale`, so body and usage update in either order.

## Rabbit認証consumer候補

[run・操作intent・Owner専用guide](olrw-auth.md)を参照する。秘密カード作成時の最初の更新通知より後にrunの案内が読取可能になるため、SecretRequests.notifyOwnerGuideはguide同期後に既存changeイベントを一回発行する。payloadは既存のtopic/bot/roomだけで、URLや新しい保存項目を加えない。

## 認証：公式CLIの状態を保持するのはAiterm

```mermaid
flowchart TD
  Setup["初回設定<br/>選択・認証・案内開始"] --> Onboard["Onboarding<br/>案内の段階と認証session"]
  Settings["設定画面<br/>認証し直し"] --> Auth["HarnessAuth<br/>CLI別の認証session"]
  Onboard --> Action{"認証の操作"}
  Auth --> Action
  Action -->|"入力を送る"| Response["bindingとpromptを確認"]
  Action -->|"開始・状態確認・取消"| Native
  Response --> Native["Aiterm agent_auth<br/>公式CLIの認証"]
  Native --> Receipt["型付き結果と失敗の判定"]
  Receipt --> Save["呼出元がsessionとreceiptを保持"]
  Save --> UI["authUiで公開用に整形"]
  UI --> Render["Web renderAuthFlow<br/>リンク・コード・選択肢"]
  Onboard -->|"認証済みを確認後"| Guide["案内Botへの会話受付<br/>初期設定完了の保存"]
```

| 処理 | 実関数 / caller | 所有と境界 |
| --- | --- | --- |
| 初回状態 | `Onboarding.initialize/status/snapshot` ← GET setup | `state/onboarding.json`（席分離なしではshared）。既存Botがある導入では案内を再要求しない。記録の項目は`phase,harness,harnesses,guideBotId,complete,auth`の6つで固定（親が厳密に見る）。Antigravity（ホストの`agy acp`）は、ホストに`agy`がある間だけ初期設定の選択肢に加わる（`harnesses[]`の5番目、専用アカウントの注意つき）。再起動直後は`agy`が未確認なので、保存に`antigravity`が残っていて案内会話の前なら、選択なしとして読む（ファイルは変えない）。初期設定の認証はSettingsと同じ`HarnessAuth`（唯一の進行役）が行い、このクラスは状態とセッションidだけを持つ |
| CLIを選ぶ | `POST /api/setup/harness` → `select` → (`not_installed`時は続けて`install`) → `bots.create/update` → `callAuth(start)` | 旧authSession取消→harness保存→案内Bot準備→未導入ならHTTP境界から自動で`onboarding.install`を開始（失敗時は`POST /api/setup/install`で再試行可）→導入済みで認証開始→session保存。途中失敗を一括rollbackしない |
| 案内を始める | `start` → `callAuth(status/cancel)` → `startConversation` | 認証済みを確認。アプリの言語（`Accept-Language`、jaは無し）の案内文で始め、その言語を状態ファイルに残す。会話受付後にstartedを保存。案内Botは定番テンプレートから最初のAIチーム作成・体験を優先し、追加機能設定はその後に進める。`prepareStartup`は未完案内Botの指示だけを追記 |
| 案内終了 | `complete` → `Subscriptions.completeSetup` → `save` | 内部MCP `complete_setup`はcallerのbotIdを渡し案内Bot一致を検証。publicは既存guideを使用 |
| 認証一覧と状態 | `HarnessAuth.list/status/observe` ← harness-auth GET | membersは台帳から数える。`sessions/receipts`はメモリ。認証情報本体は公式CLIが持つ |
| 認証開始・取消 | `start/end/cancel` → `call` | relogin対応、session有無、旧資格情報を失う警告を保持。end成功後にMapから削除 |
| 入力 | 両サービス`input` → `authResponse` → `call/callAuth(respond)` | 最新公開UIとbinding/session/prompt digestが一致する入力だけを送る。typed失敗のnot_issued/unknownを区別 |
| native応答 | `call/callAuth` → `authReceipt` → typed失敗/schema/status判定 | Aiterm結果を検証してからauth/receiptsへ保存。schema/statusの同順判定はauth-uiが所有し、各serviceは状態を保存する |
| 画面 | `openOnboarding` / `harnessAuthItem` → `renderAuthFlow` | UI部品は既に共通。pollは3秒、非表示・終了・errorで止め、revisionで古い取得結果を捨てる。入力エラー後は同入力を自動再送しない |

For Antigravity Settings, the body reads the local Aiterm MCP handshake and passes the capability to Usage for listing and starting auth. Usage checks the official login status, requests relogin for an already authenticated account, and keeps the new session for polling, confirmation, completion and cancellation. The parent dispatches relogin through the same prepared MCP connection whose handshake it checked. A replacement before dispatch ends that attempt before issuing the request. Confirmation uses the existing typed input binding. See [the Antigravity Settings contract](harness-cli.md#antigravity-machine-seats).

コードは[onboarding.mjs](../../../../src/onboarding.mjs)、[harness-auth.mjs](../../../../src/harness-auth.mjs)、[auth-ui.mjs](../../../../src/auth-ui.mjs)、[Web認証部品](../../../../web/auth-flow.js)。GETの状態取得でも、認証完了した旧認証端末を閉じる副作用がある。単なるDB読取りとして扱わない。

CLIのログインは、この認証カード（各CLIが公開するログイン方法）だけで行う。ホストの`~/.codex/auth.json`・`~/.grok/auth.json`・`agent_id`をコンテナへ写す経路は持たない（`scripts/seed-auth.sh`は2026-11-14 bd17で削除。製品の境界の決まり、洗い出し53行目）。

## OpenCode: the switch and the sign-in row

The seat's contract is [OpenCode seat](../../opencode-seat.md). Every distribution. Usage's side of it:

| Piece | Behaviour |
| --- | --- |
| Setting `openCodeCredit` | One secret field `apiKey` and a guide, titled 「OpenCodeでGemini APIキーを使う」. Default off. Only the Owner's public PATCH changes it (a seat gets 403 `SETTINGS_FEATURE_OWNER_ONLY`), because the key spends money |
| Stored | `settings.json` holds `{enabled}` only while on; the key is in `opencode-key.json` (0600, `{apiKey, revision}`), which an older server never opens |
| Execution's read | `settings.configuration('openCodeCredit')` = `{enabled, apiKey, revision}` (`apiKey: ''` = none). After a save the parent calls `transport.openCodeCreditChanged(enabled)` and does not await it |
| harness-auth row `opencode` | Server and terminals (`?terminalId=`). `startTerms` on the row and every snapshot; a start without `terms_shown: true` is refused with 409 `HARNESS_AUTH_TERMS_REQUIRED`. Sign-in is `agent_auth opencode-machine` with `allowed_providers: ['google-ai-plan']`. No sign-out |
| Install | `cli.probe` / `cli.install` with `opencode`, this server only; the command is runtime's (`usage-cli-effects.mjs`). Until runtime has it, no server row appears |

### OpenCode: functions

```mermaid
flowchart LR
  App[Apps: Owner] -->|GET / PATCH /api/settings| Api[usage/http-api]
  App -->|"/api/harness-auth/opencode/start {terms_shown}, status, input, cancel (?terminalId)"| Api
  Api -->|no terms_shown| Refuse[409 HARNESS_AUTH_TERMS_REQUIRED, nothing started]
  Api --> FS[FeatureSettings openCodeCredit]
  Api --> HA[HarnessAuth opencode row and snapshot with startTerms]
  HA -->|"agent_auth opencode-machine, google-ai-plan"| Aiterm[parent effect: Aiterm here or on the terminal]
  FS -->|settings.changed| Parent[parent: application-features]
  Parent -->|not awaited| Exec[execution: openCodeCreditChanged]
```

### OpenCode: data flow

```mermaid
flowchart LR
  Owner["Owner's app"] -->|"enabled, apiKey"| FS[FeatureSettings]
  FS -->|"{apiKey, revision}, first"| Key[("opencode-key.json 0600")]
  FS -->|"{enabled}, only while on"| Set[("settings.json")]
  FS -->|"title, configured, guide; never the key"| Owner
  FS -->|"projection: {enabled, apiKey, revision}, private IPC"| Proj[parent projection]
  Proj -->|settings.configuration| Exec[execution]
  Aiterm -->|sign-in URL and screen| HA[HarnessAuth]
  HA -->|"status, url, startTerms"| Owner
  Owner -->|"pasted 127.0.0.1 address, never logged"| HA
```

### OpenCode: states of the setting

```mermaid
stateDiagram-v2
  NoKey: no key, off
  Off: key, off
  On: key, on
  [*] --> NoKey: start with no key file, or an unreadable one (setting error)
  [*] --> Off: start with a key
  [*] --> On: start with a key and enabled in settings.json
  NoKey --> Off: key saved
  NoKey --> On: key saved with enabled true
  NoKey --> NoKey: on without a key, refused FEATURE_UNCONFIGURED
  Off --> On: on
  On --> Off: off, the key stays
  On --> On: another key saved, new revision
  Off --> Off: another key saved, new revision
  Off --> NoKey: apiKey empty
  On --> NoKey: apiKey empty with enabled false
  On --> On: settings.json write fails, old key file put back
```

## 任意機能：設定を保存したことと適用できたことを分ける

```mermaid
flowchart TD
  Input["Owner設定 / Bot update_settings"] --> Validate
  Validate["項目・型・値・入力元を検証"]
  Secret["提出済みbellteam-settings依頼"] --> Read["依頼Bot・提出状態を確認<br/>秘密入力の解決窓口から値を受け取る"]
  Read --> Validate
  Validate --> Save["設定の正本を保存"]
  Save --> Apply["onChangeで対象機能を適用"]
  Apply --> Route["routing<br/>epochと会話子の新発行gateを更新"]
  Apply --> CF["cloudflare<br/>公開認証器を差し替える"]
  Apply --> Diag["diagnostics<br/>管理HTTPを閉じて開く"]
  Apply --> Call["callBridge<br/>socket・CLI登録を更新（合言葉は持たない: 2026-11-28）"]
  Apply --> Push["notifications<br/>進行中送信を待ちprovider変更"]
  Call --> Pending["稼働席はターン後に閉じる予約"]
  Apply --> View["設定公開値・適用エラー・SSE"]
  Pending -.-> View
```

`FeatureSettings.update`は入力検証、秘密入力による保存値の解決、設定の保存、適用を接続する。公開`list`は秘密値を空文字にし、`configuration`は本体内の適用先にだけ実値を渡す。内部HTTPはsecret直値を許さず、MCPが確定したbotIdと提出済みrequestIdで読む。外部HTTPではOwnerのvaluesを受ける。`onePassword`（1Password連携）は2026-11-27に外した（BellTeamは1Passwordを読まない）。保存済みの `onePassword` は読み込みで捨て、読み手は古い子の一覧も受ける。経緯は[secret credentials](secret-credentials.md)の2026-11-27の節。

### Settings feature `thinkingDisplay` — AIの考えの表示 (a479, 2026-11-21, Owner 18:0x via N102)

An 8th feature in the same list: plain switch, `fields: []`, no secret, default `enabled:false` (false = thinking hidden, true = shown). Always configured, so its status is only `enabled`/`disabled`, never `unconfigured`; a fresh install and a stored file without it both start disabled (`lateFeatures`, same migration as `webPush`/`onePassword`). `settings.update` accepts `{enabled}` only: any `values` key or `secretRequestId` is refused (`FEATURE_INPUT_INVALID` / `FEATURE_SECRET_REQUEST_INVALID`). The MCP `update_settings` enum is unchanged, so a Bot cannot flip the Owner's display choice.

```mermaid
flowchart LR
  Client[Web / Apple / Android / Linux settings list] -->|PATCH /api/settings/thinkingDisplay {enabled}| FS[FeatureSettings thinkingDisplay]
  FS -->|settings.json 0600, sole writer| File[(bellteam-settings/settings.json)]
  FS -->|onChange -> settings.changed effect + settings projection| Parent[body: settings.configuration('thinkingDisplay').enabled]
  Parent -->|onChange id thinkingDisplay (no usage-side apply)| Conv[conversation MachineStream.displayChanged, N102]
```

Ships apart (module-ipc.md "Records between halves that ship apart"): the body ships before the usage module. The body reads a settings list, projection row and handoff with or without `thinkingDisplay` (7 or 8 features; the 7 older ones stay required), and accepts the usage child's `stateCompatibility.settingsFeatures` in either form, so the shipped 7-feature usage child still starts under the new body. Against such a child `settings.configuration('thinkingDisplay')` is `FEATURE_NOT_FOUND` (404): the reader treats it as hidden. An older child reads a stored file that already has `thinkingDisplay` as invalid, so after the new usage module has run, rolling usage back needs the stored key removed (the file's only writer is the usage child). `BUSINESS_STATE['usage']` lists the 8 features, so a body with it reads only an 8-feature usage row as compatible.

| 対象 | 状態の持ち主 / 呼ばれる関数 | 失敗後に残るもの |
| --- | --- | --- |
| 設定正本 | `FeatureSettings.save` → `shared/tools/bellteam-settings/settings.json` | save後のonChange失敗でも設定は残る。`errors`はメモリ、公開値に適用失敗を付ける |
| 必須項目（2026-11-11 Trony依頼・Admi合意） | `FeatureSettings.list` → `fields[].required` | 有効化に要る項目は`required:true`。`configured`の判定と同じ規則で、cloudflare.publicUrlだけfalse（旧APNs設定がある間のnotifications.relayUrlは2026-11-27に外した）。足りない項目は`required && !configured`。保存値・status・PATCHは変えない。旧本体の応答にkeyが無ければ画面は「不明」とし、何も主張しない |
| 必須項目の親検証 | 親`usage/projection.mjs:usageSettingValid` | 親の閉検証は`required`を任意booleanとして受ける（旧子のkey無しも通す）。`settings`の行は閉じた一覧のままなので（`runtime/module-ipc.md`「Records between halves that ship apart」の残す拒否）、旧親は新子の行を拒否する。親の変更を含む本体releaseを新usage moduleより先に入れる |
| 初期取込み | `initialize` | 保存済みJSON優先。無い時だけ環境から作る（旧APNs設定は読まない、2026-11-27）。橋が書いた認証ファイル（旧`shared/tools/call-bridge/headers`）は読まない（bd11）。callBridgeは`url`だけを持つ（旧い保存値の`token`は読み込みで捨てる、2026-11-28） |
| 起動時適用 | `createApplicationFeatures.initialize` | diagnostics/callBridge/notificationsの各失敗を記録し、他の適用を続ける |
| Cloudflare | `configureCloudflare/authMode/authorize` | localと公開JWT認証の選択。JWT検証は`cloudflareAccessAuthorizer` |
| Owner判定（SEC-049 2026-11-15、a131で席の部分を外す） | `authMode`が受付の`x-bellteam-peer`（[integration契約](../integration/README.md#公開web受付の二プロセス化初回差分)）を読む | Hostは利用者が選ぶので単独では決めない。①Cloudflare無効→local。②Hostが内側の名前でない→cloudflare。③相手名があり、そのaddressが同じネット（loopback/private/link-local）でない→cloudflare（Cloudflare有効の本体へ公開addressから:18891へ直接つなぎ、Hostに内側の名前を名乗ってもOwnerにならない。外から閉じる唯一の部分）。④それ以外→local。⑤相手名なし＝非公開socketの直接呼び出しか旧受付→従来のHost判定。`x-bellteam-peer-uid`は読まない：コンテナ内の席は全員sudoでき、席がOwnerになれる残りはOwnerが受け入れた（2026-11-15 09:50）。席だけを止める判定は守るものが無いので外した（a131、Trony裁定・共通規則guards.remove-unnamed）。コンテナ内の接続（席・docker exec）は#1473前と同じく、Hostが内側の名前ならlocal |
| 通話 | `configureCalls` → `listenCallBridge/writeHarnessConfig` → `runningBots(全メンバー)`を1回 → 動いている席ごとに`stopForConfiguration` | header/socket/登録変更後の席反映は背景処理。設定HTTP200だけで全席の再読込完了としない。席を閉じられなかった失敗は診断SERVER_CALL_CONFIGURATION_FAILEDのみで、設定errorにしない（席は次のcloseIdle/再起動で新しい登録を読む） |
| 自動振分け | 保存成功でroutingEpochを更新し、組立てが注入する`conversationUsageChanged`の同epoch ACKを待つ。資格は許可された`usage.routing.read`だけ | 適用失敗でも保存値/epochは戻さない。readyで資格を取得しない。従来の同process組立ては未注入互換を保持 |
| 通知 | `PushNotifications.configure` | 旧providerを外す→inflight待ち→close→新provider。失敗時はproviderなし・診断ありになり得る |

実装は[feature-settings.mjs](../../../../src/feature-settings.mjs)と[usage/application-features.mjs](../../../../src/usage/application-features.mjs)。設定エラーを消すために保存値を架空の旧値へ戻す変更はしない。

## 通知と購読：サーバー会話の成功とは別の機能

[通知の独立process化](notification-process.md)に通知だけの全caller・状態所有・停止と結果不明の境界、必要な接点の案を示す。下図は現行の同一process内の処理である。

```mermaid
flowchart LR
  Saved["保存済みの発言 / 新規入力依頼"] --> Event["direct・room・secret・question<br/>汎用の知らせを作る"]
  Event --> Publish["登録端末ごとにpublish"]
  Devices["端末登録<br/>token・環境・server"] --> Publish
  Publish --> Relay["通知中継<br/>公開payload（証明なし）"]
  Publish --> APNs["外部relay<br/>（2026-11-27 直送は無い）"]
  Relay --> Result["受付 / エラー / 登録失効"]
  APNs --> Result
  Result --> Diag["通知だけの診断・端末登録更新"]
  Setup["案内の完了・旧動作確認"] --> Status["購読の応答<br/>契約を確かめず何も止めない（a540：課金を確かめるのはアプリだけ）"]
```

| 機能 | caller → 関数 | 保存・返却の意味 |
| --- | --- | --- |
| 端末登録 | HTTP → `PushNotifications.register/unregister/save` | `state/push-devices.json`。token/環境/serverを検証、previousTokenを置換 |
| 返信/入力依頼 | `Messenger/RoomMessenger/SecretRequests/OwnerQuestions` → `direct/room/secret/question` → `publish` | 本文・秘密値を含まない通知。publishは呼出し元へ配達完了を返さずinflightを所有 |
| 通知結果 | provider.send → `recordFailure` / `unregister` | APNs失効は登録を除く。他は通知種別の診断。通知診断保存失敗も会話配送の再送にはならない |
| 通知終了 | `configure/close` → inflight待ち→provider.close | providerを変える前に既送信を待つ |
| 中継 | `NotificationRelayProvider.initialize/send/call` | 環境一覧とacceptedを検証。証明・札は付けない（a540）。30秒timeout、ここで反復再送しない |
| APNs | `APNsProvider.create/send/close` | 環境別署名Promise・接続を共有。idle接続は閉じ、次の送信で作る。15秒request timeout |
| 購読の応答（a540） | HTTP GET /api/subscription と POST /api/subscription/refresh（取り付け済みアプリ向けの同じ応答） → `Subscriptions.current/status` | 契約を確かめない一定の形（`entitlementState:active`・`canUseAI:true`・`canPurchase:false`・`accessMode:developer`）。購入・復元・Stripe・Google・購読の管理の道筋は無い。サーバーは課金の状態を持たず、何も止めない |
| 旧動作確認 | HTTP setup-test → idle確認 → `runSetupTest` → `transport.setupTest` | 返信を確かめてsetupCompleteを保存。Onboardingの案内完了とは入口が異なる |

BellTeamは運営のログイン・課金サーバーを持たない（2026-11-24 オーナー決定「ログイン、課金確認に自前のサーバーを使わない」、契約1.42）。`services/subscriptions`のWorker・開発用オペレーター・共通ライブラリ0.19.3の固定は本体から取り除いた（鍵・kKey・Durable Objectを持つWorkerはもう無い）。残るのは、取り付け済みの1.0.x アプリが読む旧い検証Worker（`bellteam-subscriptions`。本体のリポジトリには置かない。止めるのは行`a540-old-verify-stop`）だけである。通知中継は本体図の外で、札も課金確認も使わない（`services/notifications`）。 BellTeam本体が所有する[subscriptions.mjs](../../../../src/subscriptions.mjs)と[push-notifications.mjs](../../../../src/push-notifications.mjs)の公開応答だけを扱う。端末へ表示されたかは通知の受付だけでは分からない。

## サーバー上のアプリのセッション（a485）

[app-sessions](app-sessions.md)が正本。ライブラリのhome part（vendored）を子が持ち、bodyは配線だけを持つ。

```mermaid
flowchart TD
  App["アプリ<br/>POST /api/home/login/prove など"] --> GW["gateway<br/>peerとauthorizationを転送"]
  GW --> Body["body http-server<br/>/api/home/* は認証前に子へ"]
  Body -->|"home.handle{method,path,bearer,body,peer}"| Child["usage child<br/>createHomeHandler + createHomePart"]
  Child -->|"prove/take, ticket/check（匿名）"| Worker["Operator（BELLTEAM_HOME_OPERATOR。BellTeamは運営しない）"]
  Child -->|"state/login-home.json（原子的置換）"| File[("login-home.json")]
  Child -->|"publish: homeLogin{bound,enforced,hashes}"| Row["body projection"]
  Row --> Guard["authorize: Legacyは従来どおり<br/>Enforcedはguard(set, headers)"]
  Row -->|"first enforced"| Marker[("state/login-enforced")]
  Timer["body timer 60 s"] -->|"home.sweep{used, streaming}"| Child
  Timer -->|"unbound: home.setupCode"| Print["body stderr（docker logs）"]
  Console["bellteam-console（host）"] -->|"unix socket 0600"| Body
  Body -->|"home.console{op}"| Child
  Row -->|"集合から消えたsession"| SSE["そのsessionの/api/eventsを閉じる"]
```

| 順序 | 保証 |
| --- | --- |
| 先に保存、後で公開 | 子はlogin-home.jsonを置換してから`homeLogin`行をpublishする。保存失敗は503 `SESSION_STORE_UNAVAILABLE`で、集合は変わらない |
| bodyが先、usageが後 | 行は任意項目。行が無い子（旧usage）はLegacyのまま。enforced markerがあるのに行が無い・未読込は503で、開かない |
| 判定不能は終わりではない | operatorに届かない間は最後の権利を保つ（上限なし）。確定した401だけがsessionを終わらせる。tokenを消すのもアプリ側の401だけ |
| 子は時計もstderrも持たない | sweep・setup code・consoleはbody駆動のsystem呼出。usage交換でメモリのcodeは消え、次のtickで新しいsetup codeを出す |

## 確認範囲

保存順序と公開返却は既存sourceを保持した。外部のnative認証・通知配信・購読検証サービスは合成応答の境界外。関連試験と分離状況は[担当正本](README.md)を参照する。

## 担当試験fixtureの生成と回収

| 機能 | 入力→保存→通常/異常終了 | 保持/回収の所有 |
| --- | --- | --- |
| OwnerQuestionsの試験service | Node testのcontext→mkdtempで合成root作成→initialize/create/answer/HTTP接点→test終了（正常/assert失敗の両方） | rootを作った直後にt.afterへrm(recursive)を登録。通知/質問本番stateには適用しない |
| その他の担当fixture | secrets/settings/onboarding/subscriptions/Web Push/認証consumerの合成root→既t.after/finally | 既終了hookを維持。製品の唯一秘密/unknown claimをfixture回収へ混ぜない |

機能図はusage内の試験生成・終了管理、データフローは合成入力→一時root→検証→終了hook→root回収。OwnerQuestionsは未登録だった終了hookだけを既fixtureパターンへ揃え、5本の試験のcallerが同じtest contextを渡す。製品HTTP/公開schema/質問保存順序を変更しない。

## Ordinary startup after member creation

DFD: parent authoritative member creation → later system-authorized onboarding.prepareStartup({botId}) → existing members.read effect under same root context/inherited lease → authoritative parent refresh → closed identity list → child registry replacement → exact target lookup → existing instruction append. Initialization-only cached membership cannot authorize or reject this operation. Missing current target/refused refresh stops before append; unauthorized actors stop before the effect. No new port/store or stale fallback.

## Secret source resolution (C5)

[Secret credentials](secret-credentials.md) (2026-11-27: stored values only; the 1Password references it describes were withdrawn) extends every secret submission to stored values or private sources. It is canonical for the new function/data flow, target-bound handles, source recovery, and private consumer resolution. Existing stored file compatibility remains; managed consumers resolve through secret input instead of reading private source state.

## 通話ブリッジの合言葉を設定に置かない（2026-11-28 サクラ・トロニー依頼、Owner「鍵は認証仲介の外に置かない」）

席のCLIが使う通話ブリッジのMCPの入口は本体の `relayCallBridge`（`src/seat-mcp.mjs`、持ち主は統合 module。口は `src/auth-http-stream.mjs`）で、合言葉は持たず、`Authorization: Bearer` は認証仲介が足す。

```mermaid
flowchart LR
  Seat["席のCLI: 本体のMCP入口（合言葉なし）"] --> Relay["relayCallBridge: 席名の名札 X-Call-Bridge-Caller-Id を付ける"]
  Relay -->|"{op:http-stream, name:call-bridge-mcp-bellteam, method, path=/mcp, headers, body} 本体専用の呼び出し元ソケット callers/bellteam-body"| Mod["認証仲介: 許可の確認 → Authorization: Bearer を足して https://call.kitepon.dev へ"]
  Mod -->|"答え1行 granted → 枠 tag5 {status,headers} / tag1 本文 / tag4 心拍 / tag3 終わり"| Relay
  Relay -->|"状態・許可済みの応答header・本文を流す"| Seat
```

| 項目 | 契約 |
| --- | --- |
| 設定 | `callBridge` は `url`（https、末尾 `/mcp`）だけ。`token` は無い。旧い保存値の `token` は読み込みで捨てて保存し直す。URLが空なら無効 |
| 要求 | 席が付けてきた `Authorization` と名札は流さない。流すのは `accept`・`content-type`・`last-event-id`・`mcp-protocol-version`・`mcp-session-id`・`mcp-method`・`mcp-name` と、本体が付ける名札だけ（認証仲介の項目 `http_allow_headers` と同じ一覧）。本文は9 MiBまで（超えたら413） |
| 応答 | 状態と、許可した応答header（`content-type`・`cache-control`・`mcp-session-id`）と本文を、ためずにそのまま流す。待ち時間に上限は置かない（認証仲介側の `http_stream_max_seconds` = 86400で切れる） |
| 失敗 | 認証仲介が断る（denied / unknown-caller / not-registered）→ 502 `CALL_BRIDGE_AUTH_FAILED`（席のCLIが自分で認証を始めないよう、401は返さない）。ソケットが無い・認証仲介が止まっている・混んでいる → 502 `CALL_BRIDGE_UNREACHABLE`。流れの途中で切れたら席側も切って再接続させる。自力の出口は、認証仲介が戻れば次の要求がそのまま通ること |
| 同時 | 認証仲介の流れの枠は全体で8本（`run` と共有）。9本目は `CALL_BRIDGE_UNREACHABLE` で、席は後で再接続する |
| 識別 | 本体専用の呼び出し元ソケットは0660・グループ1001（本体）。席（uid 1000）は開けない。開けると席が本体の合言葉で橋を呼び、名札を偽れるため |
