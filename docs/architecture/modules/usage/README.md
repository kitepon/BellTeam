# 利用設定・通知

責任者：ミカ。

初期設定、認証案内、任意機能設定、質問/秘密入力、端末通知、購読。本体の案内と設定を持つ。

接続の正本は[module.c4](module.c4)。全体の[機能図](../diagrams/README.md)と[担当・変更手順](../../module-ownership.md)から、呼出元と依存先を辿る。

[Device roles and parent recovery](device-roles.md) defines the public keyhole port mounted in the BellTeam body, including private-LAN `http://` keyhole origins (login-billing 0.31.4).

Rabbit認証consumerの未配布候補は[認証runとOwner案内の契約](olrw-auth.md)。Rootからの固定参照注入専用で、通常HTTP/MCPの認証権限は拡張しない。

## Clone-seat origin (seat-clones SC8b)

[seat-clones](../seat-clones/README.md) is the design; this is usage's side. The asking clone is read from the resolved seat (`seat.clone`, supplied by integration), never from a tool argument or request body.

| Edge | Contract |
| --- | --- |
| seat → `POST /api/secret-requests`, `/api/owner-questions` | `createUsageApi` drops any body `cloneId` and adds the seat's; the card stores `cloneId` (absent = main seat) |
| answer / cancel → `conversation.messages` | `enqueueUserTurn({target:botId, message, cloneId?})` (effects `secret.completed` / `question.answered` carry the optional `cloneId`). Clone-or-main routing is conversation's SC4a, not usage's |
| seat → `/api/secret-requests/:id/use` | A clone's command starts in `seat.clone.cloneDir`; the environment still comes from the Bot project |

`cancel_secret_request` by the asking seat sends no notice, as before. Usage ships before clones are enabled.

## 機能内の正本

[AI CLIの導入状態と「最新版を入れる」](harness-cli.md)（a451）が、AIの認証・初期設定・実行制御・各アプリへ渡す契約の正本。

[Secret credentials](secret-credentials.md) (the 1Password source was withdrawn 2026-11-27) owns C5 source/handle/revision/resolution and availability; Owner terminal key cards bind exact scope and requestId, current selections/revocation persist, and trusted execution consumes values through a private callback.

[Secret request lifecycle for Approval Box mirroring](secret-mirror.md) defines the parent-side secret request lifecycle (`watchLifecycle` / `pending`, with `submit` / `cancel` under an Owner capture) that 決裁箱拡張 uses.

[Claudeアカウント別の認証](harness-accounts.md)に slot query・認証進行の分離・private accounts.prepare と旧1st互換を置く。

[提出済み認証コードの一回消費](submitted-secret-consumption.md)は2026-11-22に退役した。何を・なぜ取り除いたかの記録だけを置く。

[全体の背景要約agent設定](background-agent-settings.md)に、Ownerの三項目・全体一件record・モデル個別検証・revisionと実行側への接続を置く。

[会話子へのusage限定接点](conversation-effects.md)にrouting一資格の供給・失効と、親の通知/秘密カード境界を置く。会話独立更新のRoot固定契約v1に従い、実装の公開接点をN102・共通組立て担当と合わせる。
[残るusageの単体更新](usage-process.md)に6service factory・閉dispatcher・安定facadeとread-only restore/volatile handoffの接点を置く。runtime/通常assembly/同source実物への接続は別工程として区別する。

[サーバー上のアプリのセッション（a485）](app-sessions.md)に、ログイン・課金ライブラリの「自分の本体の中で動く部品」を子へ載せる接点（`/api/home`・`home.*` system呼出・`homeLogin`行・body側のguardとconsole）を置く。部品の仕組みと配線はライブラリ側、BellTeamは組み込むだけ。

[Web Pushの廃止（a487n）](web-push.md)（以前の別providerと公開契約はアーカイブ）。

[正式更新候補の端末通知](update-push.md)は工程Lの最小payload・共通候補判定との接続・既通知許可/重複/失敗と、同接続先Updateへの受入口の正本。

[処理と保存順序](flows.md)に秘密入力・質問・認証・設定適用・通知/購読の図と実関数を置く。旧support-detailsの所有章は参照リンクへ置換した。共通診断writerは[統合の詳細](../../support-details.md#診断観測集約調査注記を分ける)を参照する。

[通知の独立process化](notification-process.md)に基準03c952bfの全caller・writer/停止境界、固定契約v1の公開factoryと実装・直接結合を置く。単独交換と固定資材の実物受入は継続中である。

```mermaid
flowchart TD
  HTTP["共通HTTP受付・認証・失敗変換"] --> API["usage.createUsageApi<br/>route・入力上限・公開JSON"]
  MCP["共通MCP<br/>引数key・席本人・台帳確認"] --> Tools["usageTools / usageToolHandlers<br/>説明・schema・呼出元を付与"]
  Tools --> Internal["既存の内部HTTP接続"]
  Internal --> API
  API --> Services["Onboarding / HarnessAuth / FeatureSettings<br/>SecretRequests / OwnerQuestions<br/>PushNotifications / Subscriptions"]
  Services --> State["usageの設定・カード・値・端末・購読状態"]
  Settings["FeatureSettings.onChange"] --> Apply["usage.createApplicationFeatures<br/>設定適用・機能別診断内容"]
  Apply --> Runtime["runtime.cli-registration"]
  Apply --> Execution["execution.configuration<br/>既存ターン後の反映"]
  Services --> Native["aiterm.native / agent_auth"]
  Services --> Talk["conversation.messages<br/>会話受付"]
  Apply --> Diagnostics["integration.diagnostics<br/>共通writer"]
```

## 公開入出力

| 窓口 | 入力・既caller | 出力・失敗の意味 |
| --- | --- | --- |
| auth | Web/Appleのsetup/harness-auth HTTP、席MCP complete_setup → 内部HTTP。Onboarding/HarnessAuthへ委譲 | 公開段階・auth_ui・typed失敗。内部のsetup/harness・setup/auth/inputとharness-auth変更は拒否し、setup/start・completeは維持。Aitermの本人性やvendor認証内部を所有しない |
| setup / harness-auth / settings / notifications language | `GET /api/setup`, `/api/setup/*`, `/api/harness-auth/*`, `/api/settings*`, `/api/notifications*` + `Accept-Language` | 本文の文とtyped errorの文を、`src/usage/messages/<locale>.json`の同じ文から呼び出し元の言語で返す（`resolveLocale`。未対応言語・ヘッダ無し・`ja`は日本語のまま）。usage IPCはerrorのcodeだけを運ぶので、HTTP入口でcode→keyの表（`ERROR_MESSAGE_KEY`）から文を戻す。Aitermの文など、カタログに無い文は変えない。設定の題・項目名・typed errorの文（feature-settings、背景agent、メモリ、フォールバック、Android通知の状態）も同じカタログのキーから作り、`{label}`付きの文はテンプレートとして照合して戻す（プッシュ本文はこの範囲外） |
| モデル一覧のエラー文の言語 | `GET /api/models` + `Accept-Language`（入口の`http-application-api.mjs`が`localizingModelsResponse`を通す） | 各CLIの`error.message`だけを呼び出し元の言語にする。未導入・導入中・失敗はカタログの同じ文、確認中は`models.checking`、一覧の取得失敗は`models.listFailed`（詳細は本体のログに残る）。ただし実行側の文がログインの手順（OpenCode・Gemini Web）の時は、その手順を`models.signIn.*`で返す（カタログの`ja`は実行側の文と同じ）。OpenCodeのモデルは`fuel`から`display_name`の燃料名（`models.fuel.*`）を同じ言語で作り直す。`ja`・ヘッダ無しは不変 |
| 案内役の初期値の言語 | `POST /api/setup/harness` + `Accept-Language` | 案内役は`config/setup-guide.json`の日本語で作る。`ja`・未対応言語・ヘッダ無し以外は、選択の直後に、初期値のままの名前・担当・プロフィール・性格・口調・役割だけをカタログの`onboarding.guide.*`へ`bots.update`する（利用者が変えた項目と開始済みの設定は変えない） |
| 案内役の会話の言語 | `POST /api/setup/start` + `Accept-Language` | `ja`・未対応言語・ヘッダ無し以外は、最初の依頼と起動指示の「初期設定の案内」を、カタログの`onboarding.guideInstructions`・`guideSection`の呼び出し元の言語で渡す。言語は初期設定の状態ファイルに保存する（snapshotには出さない）。facadeは`locale`を断る旧usage子には`locale`無しで送り直す |
| settings | GET/PATCH settings、get_settings/update_settings → FeatureSettings。席（`update_settings`と内部PATCH）は`cloudflare`を変えられない（403 `SETTINGS_FEATURE_OWNER_ONLY`、SEC-173 b）。Cloudflare AccessはOwnerの公開HTTPだけが保存する | 公開値は秘密を伏せる。各fieldは`required`（有効化に必須か）を持つ。詳細は[flows](flows.md#任意機能設定を保存したことと適用できたことを分ける)。内部は本人の提出済みsecretRequestIdだけ。保存後の適用失敗はFEATURE_APPLY_FAILEDで保存値と公開エラーが残る |
| notify | Messenger/RoomMessengerのdirect/roomとカード作成のsecret/question callback、notifications端末HTTP | 本文/秘密値なしの通知。通知失敗を会話保存失敗へ変換しない。端末表示完了は保証しない |
| 質問/秘密 | ask_owner/request_secret/get_secret_request/cancel_secret_request/use_secretとowner-questions/secret-requests HTTP | 作成は内部、提出/回答は公開。Bot取下げは本人のpending/submitted依頼（submittedは値を消す）。秘密はsubmitted + notification failedを返し、質問はanswered保存後の会話受付例外をそのまま共通HTTPエラー変換へ渡す |
| home login | Apple/Windows/Linux/Androidの`/api/home/*`（nonce・prove・console・session・sessions・addresses）。bodyがpeerとbearerだけを`home.handle`へ渡す。hostの`bellteam-console` → body所有のunix socket → `home.console` | ライブラリのhome wire v1そのまま（`{error: CODE}`、判定不能は503でtokenを消さない）。Enforcedではbodyのguardが`Authorization: Bearer`を判定し、Cloudflare JWTはもう持ち主の証明にならない。別の端末の持ち主・パスは持たない |
| 購読（a540） | subscription GET/refresh（取り付け済みアプリ向けの一定の応答）、setup-test | 契約を確かめず何も止めない（課金を確かめるのはアプリだけ）。購入・復元・Stripe・Google・購読の管理の道筋は無い。動作確認はexecution.turnを使用 |

HTTP handlerは未一致の時だけfalseを返す。既存のstatus/JSON・prefix判定・method拒否・本文byte上限・秘密値のHTTPS/Content-Type/cross-site確認を保持する。共通HTTPの認証前処理、制御系の台帳refresh前の早期返却、秘密専用エラーと一般500の変換順は変更しない。

## 所有データ

| 所有者 | 正本・メモリ状態 |
| --- | --- |
| Onboarding | 通常shared/onboarding.json、seatRuntimeではstate/onboarding.json。案内段階・authSession |
| HarnessAuth | sessions/receipts Map。資格情報本体は公式CLI |
| FeatureSettings | shared/tools/bellteam-settings/settings.json、適用errorsとpending Promise、親インスタンス内routingEpoch（永続化/公開listへ追加しない） |
| SecretRequests | state/secret-requests/*.json、state/secret-values/<toolId>/secrets/<id>（0600、新規作成）、private secret-sources/secret-credentials、state/secret-module-values/<handle>（0600、module-written。R7）、parent-only secret-native-credentials、busy、表示索引 |
| OwnerQuestions | state/owner-questions/*.json、busy、表示索引。通知例外でも回答済み状態は残る |
| PushNotifications | state/push-devices.json、provider/inflight/設定エラー。鍵は持たず、外部relayだけを通して送る（[notification-process](notification-process.md#通知の送り先は外部relayだけ2026-11-27-トロニー裁定)） |
| HomeLogin（a485） | state/login-home.json（0600・原子的置換・子だけが書く）：持ち主（アカウントkまたはconsole）・enforced・登録済み接続先・nonce秘密・セッション（tokenのhash・ticket・権利・最終使用）。bodyのstate/login-enforcedは一度書いたら消さないmarker。setup code/console codeはメモリだけ |
| Subscriptions | 通常shared/subscription.json、seatRuntimeではstate/subscription.json。案内の完了（setupComplete・setup）だけ。課金の状態は持たない（a540）。旧形式のキーは読み戻し用に空で残す |

秘密値と依頼状態は単一transactionではない。値ファイル作成後の状態保存失敗は「値が無い」と判断しない。保存先・永続形式・再送方針は今回変更しない。

## 他担当との境界

台帳はmembers.registry、会話受付とroom資格の正本はconversation、設定登録の機構はruntime.cli-registration、席の設定適用と動作確認はexecution.configuration/turn、公式認証はaiterm.nativeを使用する。機能別の診断内容をusageからintegration.diagnosticsへ渡し、共通writerは変更しない。module.jsonに既存の診断・実行依存を追加したのは、従来コードが既に使っていた接点の記載漏れを補うため。

Webはアドミ、Apple画面はベル、native認証はエレグ。usage内部の修理でこれらの内部データ/実装を書き換えない。公開契約の変更時は両担当と入出力を合わせる。

## 実装・caller・検証範囲

- src/usage/http-api.mjsが担当HTTP、src/usage/application-features.mjsが設定適用、src/usage/mcp-tools.mjsが担当説明/schema/dispatchを所有する。module.jsonの既serviceもusage所有のまま。
- 共有http-application-api.mjsはusage handlerの接続、application-features.mjsは互換export、mcp-tools.mjsは公開登録/呼出だけ。直接callerはhttp-server.mjs、application-runtime.mjs、seat-mcp.mjs。application-services.mjsは同一serviceの生成とcallback接続を持つ。
- HTTP/MCP内部のusage機能変更は上記所有sourceと担当試験で更新できる。初回共有差分はトロニーが統合する。共通HTTPエラー変換/診断writerと他機能の移管は今回の分離範囲に含めない。
- 限定検証はusage-module、onboarding-http、auth-flow、harness-auth、secret-requests、owner-questions、feature-settings、push-notifications、subscriptions、application-runtime、http-feature-routing、mcp-tools、seat-mcp。外部の実認証/APNs/購入、本番/一般配布の反映は行わない。
- fixture・設定形式・既export・HTTP/MCPの公開payloadは不変。新試験は公開module経由で保存成功と通知/適用失敗、後続の明示操作と独立利用を確認する。図は所有位置と実関数の接続を更新し、状態遷移は保持した。

2026-11-02の分離差分で上記14ファイルの120試験が全件成功した。基準341535dとの比較で公開MCP定義全体・HTTP処理本文・設定適用本文の同一性を確認。20moduleから全体図を再生成し、担当図と旧索引のローカル29リンクを確認した。本番/一般配布は保留のまま。

## 通常親への単体更新接続

[親組立の正本](../integration/README.md#usage段階組立の親接点)が同usage controller/private投影を通常bootstrapへ接続する。初回の親imageへの登録が必要で、登録後の対応code交換/個別戻しは共通台帳を使い親を再起動しない。旧classは明示未注入のfixtureだけ。親の認証済み入口がmethod限定opaqueを捕捉し、子からactorを自己申告しない。12effectsと同保存epochのapplyは[固有契約](usage-process.md)へ、runner/readerとOS終端はruntimeへ辿る。
