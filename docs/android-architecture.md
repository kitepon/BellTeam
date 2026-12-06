# Androidアプリの機能図と作業手順

担当はネオン（`bot-208dcbab`）。この文書をAndroid製品内部の機能図とデータの流れ図の正本とする。本体側の接続登録は[Androidアプリ](architecture/modules/android/README.md)、担当と変更手順は[機能担当と変更の手順](architecture/module-ownership.md)を参照する。

オーナー指示（2026-11-17、task a350）：全プラットフォームで仕様は1つ。見た目と操作はMac版（`ios/`）に揃え、BellTeamのAndroid版をGoogle Playの内部テストへ出す。コードは[Linuxアーキテクチャ](linux-architecture.md)と同じ方針で、`windows/BellTeam.Core`（plain `net10.0`、所有はアニス）をProject参照で使い、画面はAvalonia 12（`net10.0-android`）で作る。Androidで新しく書くのは「携帯の形」の殻（`PhoneShell`）とAndroid固有の入口だけとする。

## 機能図

### BellTeam device roles

Android links the [shared settings card and role flow](linux-architecture.md#bellteam-device-roles). Its adapter uses the selected body's HTTPS origin and the Android `Keyholes` and `LocalForm` bindings in the pinned package. The Android Keystore holds the BellTeam role key under a separate storage name. The ordinary Play purchase form keeps its existing storage and lifecycle. The role card requires HTTPS.

```mermaid
flowchart LR
  user[利用者] --> shell[PhoneShell<br/>1画面ずつ：会話一覧 → 会話<br/>android/BellTeam.Android]
  shell --> views[画面部品<br/>ConversationRow・MessageCard・MarkdownView・起動の各画面ほか<br/>linux/BellTeam.Linux の .cs をリンク]
  views --> ws[会話の状態・一覧・送信・SSE・再接続・下書き<br/>Workspace&lt;TImage&gt; in BellTeam.Core]
  shell --> core[通信・モデル・設定<br/>windows/BellTeam.Core]
  ws --> core
  core -->|HTTP API・SSE| integration[BellTeam共通入口<br/>モリー]
  core --> local[アプリの私有領域の設定<br/>settings.json]
  shell --> account[AccountCard・AccountStore<br/>Play購入の確認・購入・QRの要求・返事の確認・サインアウト<br/>a540 契約1.36 §10 ローカル形式のA部]
  account --> approve[ApprovePanel（Playの購読を持つスマホ）<br/>QR読み取り・確認・自分のPlayの購入を直接送る]
  approve -->|QR| scanner[Googleのコードスキャナー<br/>Play services]
  shell --> abx[決裁箱（Approval Boxのクライアント）<br/>ApprovalsHub・ApprovalsWindow・ClientApprovalSource（Kitepon.ApprovalBox.Client）<br/>linux/BellTeam.Linux の .cs をリンク]
  abx -->|IApprovalSource：ClientApprovalSource＝Kitepon.ApprovalBox.Client（部品がpeer_channelを読んで/v1か/pc/v1を選ぶ）| abxsrv[Approval Box<br/>/auth/v1・/v1・（/pc/v1）]
  abx -->|by-decision・by-task・connection（idと連携だけ）| core
  account -->|サインイン・要求・返事の確認・Play購入| lib[login-billing android部<br/>Kitepon.LoginBilling.Android LocalForm]
  approve -->|AnswerAsync・OwnPurchasesAsync| lib
  lib <-->|同じネットワーク（同じLAN）・直接・暗号化| peer[相手の端末<br/>QRを出す端末 / 購読しているスマホ]
  lib -->|Googleのサインインだけ| google[Google Credential Manager]
  shell --> access[Accessログイン<br/>WebView・CookieManager]
  access -->|CF_Authorization| core
  shell --> fallback[Compact SettingsWindow: shared Fallback page]
  fallback --> core
  shell --> memory[Compact SettingsWindow: shared memory control page]
  memory --> core
  shell --> roles[PhoneSettingsPage → AccountStore → Keyholes]
  roles -->|Signed role requests over HTTPS| integration
  shell --> android[Android入口<br/>MainActivity・AvaloniaAndroidApplication<br/>戻る・安全領域・平文http許可]
  release[配布 apk/aab<br/>Google Play 内部テスト] --> device[Android端末]
  integration --> server[BellTeam本体の各機能]
```

- Linux版の画面部品は、`BellTeam.Android.csproj` が `linux/BellTeam.Linux/*.cs`（`Program.cs`・`App.cs`を除く）をそのままコンパイルして使う。画面の直しは1か所（Linux側）で両方へ届く。窓（`Window`）に載る画面は携帯では使えないため、`PhoneShell` が1画面ずつの頁として載せ直す。
- エラー帯：`PhoneShell`は`ConnectionError`・`ActionError`を、頁の外側（頁の下、全頁共通の1本）の帯に出す。会話・設定・一覧のどの頁でも同じ帯が見える（Macの窓全体の帯と同じ。Core・共有部品は変えない）。
- `BellTeam.Core`の所有者はアニス。Coreを変える時は小さなPRでアニスをレビューに入れ、Windowsの挙動を変えない（Linuxと同じ合意）。
- アセンブリ名は `BellTeam`（WindowsとLinuxと同じ）。Coreの`InternalsVisibleTo("BellTeam")`と`avares://BellTeam/`の資源が同じ名前で届くため。
- 本体の状態は共通入口のHTTP APIとSSEだけで使う。本体の内部状態を直接読み書きしない。
- The phone shell uses the [shared conversation seat controls](linux-architecture.md#conversation-seat-controls). The bar follows the selected member and the active connection, reads capabilities and seat observations through Core, and uses the same catalog and profile write as the Linux bar.
- The active member’s conversation has a stop button beside the composer. The shared Workspace calls the [public stop API](ai-control.md), then displays the shared receipt above the composer. HTTP 202 reports a sent stop request. HTTP 200 with confirmed interruption and a preserved session reports interruption. The next ordinary message goes to the same conversation through `SendAsync`.

## データの流れ

```mermaid
flowchart TD
  input[タップ・文字入力・戻る] --> shell[PhoneShell]
  shell -->|ConnectAsync・SelectAsync・SendAsync・StopCurrentAsync・LoadOlderAsync| ws[Workspace]
  ws -->|HTTP要求| api[BellApi ほか]
  api -->|JSON| server[(BellTeam本体)]
  server -->|SSE| sse[SseReader]
  sse --> ws
  ws -->|Entries・Messages・状態の更新| shell
  shell --> rows[ConversationRow・MessageCard]
  shell --> fallback[Shared Fallback draft and selectors]
  fallback -->|Owner GET and revisioned PATCH| api
  api -->|409 or write outcome unknown| fallback
  api -->|Latest server settings for comparison| fallback
  settings[(settings.json<br/>アプリの私有領域 BellTeam/)] <--> local[SettingsStore]
  shell --> local
  local --> api
  access[AccessSession CookieContainer] -->|CF_Authorization| keyholes[Android Keyholes HTTPS transport]
  tokens[KeystoreSessionTokenStore] -->|Optional Bearer, read for the selected origin| keyholes
  shell -->|Settings: selected body origin| keyholes
  keyholes -->|Login-Billing-Key and existing session credentials| server
  back[戻るボタン] -->|会話 → 一覧| shell
```

- 接続先は`SettingsStore`の`ServerUrl`（`SpecialFolder.LocalApplicationData`＝アプリの私有領域）に保存する。起動時に保存があれば`StartupRoute`に従って自動で接続し、無ければ接続先の入力画面（Mac版と同じ）を出す。入力した住所が`ServerOrigin.Parse`で拒まれたら（`ConnectToAddress`が`ArgumentException`を受ける）、接続を始めず保存もせず、その文を`StartupFailureView`（「再試行」＝今の接続先へ、「接続先を変える」＝入力画面へ）に出す。
- 画面の部品が窓に頼る3つ（転送のシート・メンバー間の連絡のシート・画像ギャラリー）は、Linux側の`IMessageHost`（`ISheetHost`を含む）に分けた。カードは見た目の祖先から`IMessageHost`を探して頼み、Linuxでは`MainWindow`、Androidでは`PhoneShell`が答える（シートは頁の上に重ね、ヘッダー右の「転送」などの保存ボタンは`ISheetSave`に従う。ギャラリーは全面）。返信の帯（`Workspace.Quote`）は入力欄の上に出す。戻るボタンはギャラリー → シート → 頁の順に閉じる。
- 窓の画面を頁にする：Avalonia `Window`はAndroidで作れない（`NotSupportedException`）ため、Androidプロジェクトは`namespace BellTeam.Linux`の中に携帯用の`Window`（`WindowShim.cs`。`ContentControl`）を置く。同じ名前空間の型が`Avalonia.Controls`の取り込みより優先されるので、リンクしたLinuxの`EditorWindow`・`ApprovalsWindow`・`LatticeWindow`・`WorkGraphWindow`などは変更なしに頁として使える。`Show()`で`PhoneShell`の頁の積み重ねへ載り、`Close()`で外れる。コントロールから窓を探す所は`OwnerWindow.Of`（Linuxは`TopLevel`、Androidは視覚の祖先）に一か所化した。`MainWindow`・`Launcher`・描画確認（`*Render`・`*Fixture`）・`SingleInstance`はAndroidへリンクしない。頁の戻るは`IPageBack`（決裁箱の詳細→一覧）を先に聞く。
- 狭い画面向けの並べ方（`Compact`）：決裁箱は一覧と詳細を1列ずつ切り替え（詳細は上の集計を外し、つながりを詳細の下へ）、工程表の一覧は幅いっぱいのカードを縦に並べる。Linuxの並べ方（3列・折り返し）は変えない。一覧画面の入口は「決裁箱（件数）」「工程表」。相関図（`WorkGraphWindow`）の頁も同じ仕組みで開く。エミュレーターで、作業中のメンバーの顔写真・輪・名前・依頼の線と吹き出しまで描かれる。作業中の輪の色は依頼の線と同じく顔写真の代表色（無ければ`bot.color`）で、LinuxとAndroidは同じ`WorkGraphView`。AndroidのSkiaは、角丸の矩形へ`ImageBrush`で顔写真を描くと細い切れ端しか出さない（途中で相関図が空白に見えた原因と考えられる）ため、顔写真は角丸のクリップの中へ`DrawImage`で描く（Linuxも同じ描き方）。
- 通知（閉じている間のFCM。契約は[FCM通知](architecture/modules/usage/fcm-push.md)、サーバー側はミカ）：アプリは起動のたびと`onNewToken`でFCMの端末トークンを`POST /api/notifications/android/devices {token, server, previousToken?}`で今つないでいるサーバーへ登録し、ログアウトとつなぎ先の変更の前に`POST …/android/unregister {token}`で外す（`PushRegistration`。3秒で打ち切り、つながらなくても切り替えを止めない）。サーバーがFirebaseの鍵を持たない間の503・拒否の400は静かに記録するだけで、再試行は次の起動に任せる。`google-services.json`（Firebaseの設定、シエロのa379。gitに入れず`~/.config/bellteam-android/`に置く）が無いと`FirebaseApp`が無く、登録は動かない（デバッグビルドと起動は通る）。`android/build-release.sh`は、このファイルが無ければ止まり、できたAABに`google_app_id`が無くても止まる（0.1.39・0.1.41・0.1.42は設定なしで出た）。通知チャンネル`bellteam_messages`（重要度high）を起動時に作る。アプリが閉じている間はシステムが題名と本文を出し、タップで`MainActivity`が`data`を引数に起動する。`PushRouter`がそれを受け、つながり次第`kind`/`roomId`/`botId`の会話を開く（別のサーバーのものは捨てる。iOSと同じ）。アプリが開いている間は`BellPushService.OnMessageReceived`が自分で通知を出すが、いま見ている会話のものは出さない。更新通知（`kind: update`、サーバー側はミカのa381）は題名「BellTeam」・本文「更新があります。Updateで確認してください。」で届き、タップすると設定の「アップデート」の頁を開く（今つないでいるサーバーのものだけ。自動では更新しない。端末登録に`proof`は送らない）。送り主の顔写真はv1では送られない。
- 設定：Androidの設定の頁（`PhoneSettingsPage`）は接続・利用と課金・機種変更（Linuxと同じ`PurchaseEntry`）・アプリの版をAndroid用に描く。その上の「チーム・AI・端末・表示などの設定」は、Linuxの`SettingsWindow`を共通6セクション見出し構造（最上段「要対応」・最下部単独「全体停止」・空セクション見出し非表示）のまま携帯の形（`compactHidden`：頁の一覧 → 選んだ1頁。戻るは`IPageBack`）で開く。Linux版が自分で描く利用と課金・機種変更・アプリの版だけ一覧から外し、`接続`（携帯の一覧では `PhoneSettingsPage` の `接続` カードとの重複を避けて「外部接続（Cloudflare Access）」と表示）と `通知` は一覧に残してページ内のデスクトップ専用行だけ非表示にする（これにより Android からもサーバー側の外部接続 `cloudflare`・通知送信 `notifications` へ到達できる）。AIのCLIの導入（a451。AIの認証と切替の「最新版を入れる」・要対応の帯・初期設定・Botの編集）は、このLinuxの画面を共通部分としてそのまま使い、[Linuxアーキテクチャ](linux-architecture.md)に従う。
- The Advanced page of the compact Settings list opens the [shared memory control page](linux-architecture.md#memory-control-settings) (Owner only; budget values and the container memory limit with a restart confirmation). It is the Linux page, unchanged.
- The compact Settings list opens the [shared Fallback page](linux-architecture.md#rate-limit-fallback-settings) with the same editor, validation, and save recovery as Linux. During recovery the compact page keeps the draft and shows the latest server settings before offering a choice.
- The compact Settings list exposes the [Prohibition Rules view](linux-architecture.md#prohibition-rules-settings) directly as a top-level item (`禁止ルール`) under `あなたとチーム`: the same Linux view, built-in rules read-only, custom rules validated and saved on the shared Core client.
- メンバー編集：メンバーとの会話の見出し右の歯車で、Linuxの`MemberEditorWindow`（名前・テーマ色・AI・端末とフォルダ・予定など）を頁として開く。キャンセル／保存はその画面のもの。頁の上には、そのメンバーが作った工程表ごとの「工程表「名前」を開く」ボタンを出し（Androidにはインスペクターが無い。Linuxの`MemberCharts`を`openChart`付きで渡す）、押すと工程表の頁でその工程表を開く。
- リンク：メッセージ・案内文のリンクと設定のリンクは`ExternalLink.Launch`で開く。Linuxは.NETのシェル実行（xdg-open）、Androidは起動時に`ExternalLink.Opener`へ`ACTION_VIEW`のIntentを入れる（シェルが無いため）。失敗は呼び出し側が平易な文で示す。
- ファイルの添付：入力欄左のクリップでシステムのファイル選択（`StorageProvider`、種別の絞り込みなし）を開く。画像以外のファイルも選べ、`files[]`で送る（Coreの`ImageFile`／`BellApi.SendAsync`、20MBまで）。選ばれたファイルは内容URIなので、アプリのキャッシュへ写してから`Workspace.AttachFilesAsync`へ渡す。入力欄の上に縮小画像（画像以外はファイル名）と取り消しを並べる。
- サーバーのコードログイン（a485・C-04。[linux-architecture.md](linux-architecture.md)のコードログインの項と同じ`ConnectView`・`HomeSessionEnd`）：サーバーが`GET /api/home/session`でホームの答えを返す（`SessionLoginRequired`）なら起動画面は`ConnectView`になり、鍵は`KeystoreSessionTokenStore`が持つ。コードを送る`BellApi`はAccessのクッキーを持たせて作る。設定の2か所のサインアウトは、プッシュの登録解除のあと、Accessを消す前に`HomeSessionEnd.EndAsync`で自分の行を終わらせる。ホームの答えが無いサーバーは下のAccessの流れのまま。
- Cloudflare Access（HTTPSの外部接続）のログイン（Windowsの`DesktopAccess`・`AccessLoginView`と同じ流れ）：`Workspace`が「ログインが要る」（`NeedsLogin`）と判定すると、起動画面がAndroidの`WebView`のログイン頁（`AccessLoginPage`）に替わる。WebViewの`CookieManager`が`CF_Authorization`を次の起動まで保つ。頁を読み終えるたびにそのクッキーをCoreの`AccessCookies.Replace`で`AccessSession.Cookies`（`BellApi`が送る`CookieContainer`）へ写し、`GET /api/session`が`authenticated`を返したら接続し直す。接続の前（`prepareConnection`）にも前回のログインを写す。設定の「サインアウト」（Accessの接続先だけ）は`CookieManager`とコンテナを空にして`Workspace.SignOut`を呼ぶ。HTTPSでない接続先にはログインを出さない。
- LAN上のサーバーは平文のhttpなので、Androidの`UsesCleartextTraffic`を有効にする（接続先の検査は`ServerOrigin`が行い、httpsかlocalhost・LANのhttpだけを通す）。
- アプリが背景にある間はSSEを閉じる（`MainActivity.OnPause` → `Workspace.PauseListening`）。通知はFCMが届ける。前面へ戻ると（`OnResume` → `ResumeListeningAsync`）一覧を1回読み直してSSEを開き直す。接続・開いている会話・一覧は保つ。
- 会話のカード画像は幅の2倍（460px）で復号し、全画面ビューアだけが原寸で復号する（Linux/Android共通の`RemoteImage`）。会話一覧の行はメンバーとルームの数だけで、行を作り直さず更新する。
- ルームの既定Botアバター表示と、メンバーの小画像・大画像・ルームアイコンの削除は、Linux版と同じ部品（`AvatarActionsView`・`AvatarPicker`・Core`ConversationEntry.FallbackBot`）をそのまま使う。
- ワークスペース枠：Linux版と同じ`WorkspacePanel.OpenAsync`（フォルダのボタンとメッセージ本文の絶対パスの押下）が取ったチケットの`openPath`を、`WorkspacePanelPage`のシステムWebViewで開く（`WorkspacePanel.Show`をPhoneShellが差し替える）。パネルのセッションはサーバーが付ける`HttpOnly`のクッキーで、Accessログインと同じWebViewのクッキー保管に残る。戻る操作はパネルの履歴を先にたどり、別サイトへのリンクはシステムのブラウザで開く。
- アプリのアイコンはブランド正本から作る。ランチャーのAdaptive Iconは`bellteam-icon-transparent.svg`を432px・安全域66%の前景（`drawable-nodpi/ic_launcher_foreground.png`）に、背景を`#0B0E1D`の単色にする。通知の小アイコン`ic_stat_bell`は`bellteam-icon-monochrome.svg`の白単色のVectorDrawable。アプリ内の画像（埋め込み`BellTeam.png`）はLinux版と同じ`bellteam-icon-dark`のPNG。
- 書き込み（POST・PUT・DELETE）は自動で再送しない。SSEと一覧の読み直しは、Coreの上限付きバックオフ（`ReconnectBackoff`）で再試行を続ける。起動の失敗画面は同じ間隔で自動再試行し、回数の上限で打ち切らない。

## 画面の文言（多言語対応 第1段）

- 予定・ゴール・会話の書き出し（UX監査第1段 F13）：会話一覧の入口に「予定」「ゴール」を足し、Linuxの`SchedulesPage`・`GoalsPage`をそのまま1ページとして開く（編集は既存のシート）。会話の上部に「会話を書き出す」を足す：保存先はAndroidの保存選択（パスでなく内容アドレス）で選び、ワークスペースの`ExportAsync`が一時ファイルへ書いたものを選んだ先へ写して一時ファイルを消す。状態の持ち主と接続は変わらない。
- メンバー・ルームの作成と編集、プロフィールと操作、共有先（UX監査第1段 F13 続き）：入口に「+ メンバー」「+ ルーム」を足し、Linuxの`MemberEditorView`・`RoomEditorView`をシートで開く。ヘッダーの編集はルームなら`RoomEditorView`、メンバーなら既存のメンバー編集ページ。ヘッダーの情報ボタンはLinuxの`ProfileView`（再起動・チャートの各ボタン・Botの画面を見る）を1ページで開き、PhoneShellが`IInspectorHost`を担う（アバター切り抜きはスマホ未対応で取り消し扱い）。「Botの画面を見る」は`ScreenView`を1ページで開き、閉じるとプロフィールへ戻す。他アプリからの共有（ACTION_SEND text/plain）は`ShareIntake`が2分預かり、接続後にLinuxと同じ共有先シートを開く。サーバー案内ボタンも案内ページを開く。
- ブロック一覧・稼働中に数えない処理・予定コマンドの折りたたみ（UX監査第1段 F13）は、LinuxのLatticeWindow・SettingsWindow・ScheduleEditorsと同じコードで、Androidの工程表ページと詳細設定からそのまま開く（図は[linux-architecture](linux-architecture.md)）。
Androidの画面はLinuxと同じ画面部品なので、文言の置き場もLinuxの資源を取り込む（`LinuxStrings`＋`linux/BellTeam.Linux/Resources/Strings.resx`を`BellTeam.Android.csproj`でリンク）。Android固有の文言（通知の名前など）は`android/BellTeam.Android/Text/Strings.resx`（`AndroidStrings`）。マニフェストとアプリ名に日本語は無いので、`strings.xml`は今は置かない。触るのは画面の文言の置き場だけで、機能・入出力・状態・接続・失敗の扱いは変わらない。詳しい規則は[linux-architecture.md](linux-architecture.md)の「画面の文言」。

## 現在の範囲と順序

1. 済：接続先の入力・起動の各画面（Mac版と同じ。キーボードの上に持ち上げ、入力欄を表示位置へ送る）・会話一覧（アバター・在席・要約）・会話（履歴・返信/転送/コピーの印・送信）・戻る・設定の頁（接続・利用と課金・アプリの版）。エミュレーター（API 36）で本番サーバーに接続して確認。
1b. （取り下げ：a492のHomeConnectionによる本体サーバーへのログインは、a540でLinuxとAndroidから外した。運営のパスが無いと成り立たないため。サーバーへ入る道は上のコンソールのコードとアプリの追加だけ。）
1c. 決裁箱用の2つ目のログイン部品（a515n、login-billing 0.18.0・契約1.24。開発版で何も出荷しない）：`ApprovalBoxAccount`が、BellTeamのものとは別の`LoginBilling`を1つ持つ（接続先は`product.json`の`approvalBoxAuthUrl`＝`https://approval-box.kitepon.dev/auth/v1`、保管は`storageName`＝`approvalbox`で、フォルダもKeystoreの鍵の別名もBellTeamと別。ウェブのサインインだけで、ネイティブのGoogle・購入・領収書は使わない）。2つは何も共有せず、片方をサインアウトしてももう片方は残る。ウェブの戻りは各部品が自分のAuth Tabの起動口を`MainActivity.OnCreate`で登録し、検証済みリンクの`Intent`は先にBellTeam側、受けなければ決裁箱側へ渡す。戻りのアドレス（`approvalBoxWebReturn`）は決裁箱の運営側が一覧に載せるセッションスキーム`approvalbox-websignin`で、正確な文字列は`approvalbox-websignin://return`（ナユタ 2026-11-22。サーバーはスキームだけを見る。httpsの`/app/websignin`は決裁箱自身のアプリ用で、BellTeamは使わない）。画面と`/pc/v1`への接続は、デルタの設計（peer-channel-signin.md）とアニスのピアチャネル部品に従って別工程（a520）で作る。
1e. （取り下げ：a529nの端末の一覧`HomeSessionsCard`は、a540でLinuxとAndroidから外した。ホームのセッションが無いため。）
1i. カードの文言（a540、ラピの最終表。トロニー裁定 2026-11-23：支払うスマホがAndroidでもよい所は「iPhone」でなく「スマホ」）：カードの題「BellTeamの購読」・状態の1文（購読はまだありません。／購読中です。（…まで））・「購読しているスマホで確認する」・注意文・「QRを出す（Google）／（Apple）」・QRの読み上げ名「確認用のQRコード」・「スマホの返事を待っています（{QRが切れる時刻}まで）」・「購読を確認しました。」・期間が終わった時の「購読の期間が終わっています。新しいQRを出してください。」・失敗の文（ライブラリのコードごと）は、すべてCore（`LocalFormText`・`StoreAccountText.Approve*`。アニスが表のとおりに置いた共通ファイル。Windowsも同じ文）で、`AccountCard`と`ApprovePanel`（承認する側の「別の端末を承認する」「別の端末を承認しますか」「承認」「やめる」「確認の返事を送りました。」「この端末には購読がありません。先に購読してください。」も表のとおり。QRの読み取りはGoogleのコードスキャナーの画面なので、その題と閉じるはそちらのもの）は使うだけ。表に無い「10分」の補足行は出さない。QRの切れる時刻は、QRを出した時刻の10分後（`LocalForm.ListenMinutes`）。
1j. 決裁箱の端末部品（a520a。ピアチャネルの端末部品は`Kitepon.ApprovalBox.Client`の`PeerChannel`（Linuxと同じ.NET部品））：`linux/BellTeam.Linux/LinuxAccountAbx{Device,Files,Host}.cs`をAndroidへリンクして使う（`LinuxApprovalBoxDevice`に`platform="android"`を渡す。登録簿の保護は`software`＝アプリ専用の領域のファイル、Keystoreは未使用）。サインインは決裁箱の子の参加で、`AndroidApprovalBoxDevice.cs`が`ChildJoinOptions`の`Form`にAndroid用の決裁箱のログイン部品を渡す（1nと同じ。passも`IApprovalBoxAccount`も無い）。ネイティブエンジンlibdatachannel v0.24.6は`android/native/prebuilt/{arm64-v8a,x86_64}`（レシピと確認は`android/native/README.md`）で、csprojの`AndroidNativeLibrary`でAPKに入る。`PhoneShell`はApplication.OnCreateで作られ（Activityより前）、`ApprovalBoxAccount`はApplication.Contextで作る。決裁箱はApproval Boxのクライアントで、常に動く（旗もスイッチのファイルも無い。デルタの契約client-v0.5.md、オーナー裁定 2026-11-24）：口は`IApprovalSource`（実装は`ClientApprovalSource`）で、部品がApproval Boxの`/v1`を子の端末の署名つき要求で読み、サーバーの`GET /v1/auth/config`が`peer_channel`をtrueにした時だけ、この端末の`/pc/v1`のセッション（ネイティブエンジンが要る）へ移る（詳しくは`linux-architecture.md`の第5・第6段）。デバッグ版でファイル`files/approval-box-device`に決裁箱の接続先を書くと、その開発サーバーへ向く（実験用）。画面はLinuxと共有の`ApprovalsHub`・`DeviceStrip`（9つの状態）。2026-12-12のルート削除（a490h2n）以後、一覧と入口の件数は決裁箱の口（`IApprovalSource`）だけから作り、サーバーの`/api/approvals`の一覧・答え・保留・添付・events・summaryは使わない（結びつきのバッジは`by-decision`、「工程表との連携」は`connection`・`connect`だけ。詳しくは`linux-architecture.md`の第3段b）。product.jsonに決裁箱の接続先が無い時だけ「この端末では、決裁箱をまだ使えません。Approval Boxのアプリで答えてください。」の1枚を出す。`peer_channel`がtrueになってもエンジンが無い版は「この版では、決裁箱をまだ使えません。アプリを更新してください。」と「今すぐ試す」。サインイン・承認依頼・「アカウントを削除」（`DeleteLocalAsync`）の配線はLinuxと同じ。確認済み（a490h2n、2026-11-23）：x86_64のエミュレーターで、決裁箱のローカル開発サーバー（`approval-box`の`dev:server`、adb reverseの8788）に対し、サインイン→未承認（16文字のコードとQR）→`dev:admit`で承認（登録簿v3）→`Live`→コネクタが出した申請を端末で受信→答える→コネクタへ答えが届く、までの一周が通る。画面（サインインの案内・承認待ち・一覧・申請の詳細と答える）も目視済み。この確認のために、スイッチのファイル`files/approval-box-device`の中身が空でなければそれを決裁箱の接続先（例`http://127.0.0.1:8788/auth/v1`）にし、デバッグ版だけはその時`SignInForTestingAsync`（開発サーバーの偽のid token、Apple・`dev-person`）でサインインする（`ApprovalBoxAccount.LabUrl`）。実際のWebサインインはAuth Tabが要り、Chrome 133のエミュレーターでは`return_not_received`（ライブラリが先に断る）になるため、実機のGoogleサインインの通しは未確認。arm64：ライブラリ`libdatachannel.so`（arm64-v8a）は、Android 16のx86_64イメージのARM変換（libndk_translation）の上で、`android/native/loopback-check.c`（同一プロセスの2つのピア接続がloopbackでつながり、データチャネルが開いてメッセージが届く）に通った。アプリ全体は、arm64だけのAPKをその変換の上で動かすと最初の画面操作で応答なしになり（決裁箱の部品を切っても同じ）、arm64のアプリの中での通しは未確認。未確認：実機のarm64、実際のGoogleサインインから`Live`までの通し（AIが持てるテスト用アカウントが無い）。画面の幅：`ApprovalsDeviceStrip`は文言を折り返しボタンを画面内に収め（横積みのStackPanelをGridにした）、承認コードは折り返して全桁を出す。
1g. 「アカウントを削除」（a540。置き場と文はラピの最終表[account-deletion.md](architecture/modules/apple/account-deletion.md)をそのまま写す。ポリ承認済み。変えてよいのは購読の1文だけ：「購読はGoogle Playのものなので、この操作では解約されません。解約はGoogle Playの「定期購入」から行ってください。」）：`AccountCard`の最後（区切り線の下、危険色のボタン1つ）に、サインインの有無にかかわらず出す。確認の題・本文・「削除する」「やめる」はカードの中。文の本体はCoreの`AccountDeletionText`（アニスの共通ファイル。Windowsも同じ文）。BellTeamはどのサーバーにも何も持たないので、削除はローカルのサインアウトと決裁箱のサインアウトだけ。実行は`AccountDeletion.Run`（PhoneShellが`DeleteAccountAsync`を入れる）で、順序はラピの表のとおり：⓪最初に、生きている接続でFCM登録を取り消す（サーバーが端末のトークンを持ち続けると削除後も通知が届くため。失敗したら部分「通知の登録」で止める。接続していない時は飛ばす）。①2つのサインアウトを両方試す（決裁箱＝`ApprovalBoxAccount.SignOutAsync`、BellTeamの購読の確認＝`signOutLocal`＝この端末のサインインと受け取った返事を消す。通信は要らない。通ったものは通ったまま残る）。どちらかが失敗したら止める：何にも触れず、失敗の本文だけを出す（題「アカウントの削除を終えられませんでした」、部分は「決裁箱のサインイン」「BellTeamの購読の確認」、理由は「ネットワークにつながっていません」「決裁箱の運営に届きません」「処理できませんでした」の3つ）。②両方が通った時だけ、接続（トークン・Accessのログイン・`model.SignOut`・保存した接続先）を外し、最初の画面（アカウントの関門）の上に結果の通知を1回出す（題「アカウントを削除しました」）。押し直すと残りだけをやり直す。ほかの端末のサインインは止めない。サーバーの会話と設定、決裁箱のアカウントは残る。
1f. リリースの注意（トロニー裁定 2026-11-23。リリース担当へ）：(a) 最低APIは24から26に上がる。login-billingのAndroid部（AARの`uses-sdk minSdkVersion=26`）がそう要求するため。Android 7.x（API 24・25）の端末にはインストールできなくなる。(b) a540で運営のWorkerは使わなくなった（`loginBillingWorkerUrl`・`-p:LoginBillingWorkerUrl`は不要）。`product.json`の該当キーは決裁箱の接続先と共有のファイルに残る。(c) ローカル形式はAndroid 17の`ACCESS_LOCAL_NETWORK`を宣言し、`MainActivity.OnCreate`で`RegisterLocalNetwork`を呼ぶ（契約1.36の義務）。(d) Play公開に必要な値（Playのライセンスキー・Googleクライアントid）はCoreの`LocalFormIds`にある。
The Android conversation uses the same [seat controls and capability inspector](linux-architecture.md#conversation-seat-controls) as Linux. AI authentication also shares the [account limit reset](linux-architecture.md#account-limit-reset) confirmation and result display, for the Claude slots and the Antigravity account alike.

1k. 席のツール承認（seat-approval-clients。[linux-architecture.md](linux-architecture.md)の同名の項と同じ。Coreはアニス）：`SeatApprovalBar`（Linuxの部品をそのままリンク）を`PhoneShell`の会話の頁、メッセージ欄の上に重ねて出し、一覧の行は`ConversationRow`の「承認待ち」。エミュレーター（API 36）で、本番につながない仮のサーバー（`http://10.0.2.2`）に対して一覧の印と会話の項目を確認済み（[会話](assets/screenshots/android/android-seat-approvals.png)・[一覧](assets/screenshots/android/android-seat-approvals-list.png)）。コマンドは等幅の指定だが、このエミュレーターでは等幅フォントが当たらず比例フォントで出る。
1n. 決裁箱の子としてのつなぎ（abx-child-join-embed）：決裁箱ウィンドウはLinuxと同じコード（`ApprovalsWindow`・`IApprovalSource.Join`・`LinuxApprovalBoxDevice`）なので画面も同じ。詳細は[linux-architecture.md](linux-architecture.md)。Androidはログイン部品（Kitepon.LoginBilling.Android 0.22.4）の上に自前の`AndroidChildJoinForm`（`IChildJoinForm`。部品のデスクトップ用はAndroidで動かない）を持つ：`LocalForm`（保管名`approvalbox_child`、`LocalKeyholes("child")`、`AppId`＝dev.kitepon.approvalbox）と`Keyholes`（鍵はAndroid Keystore）を決裁箱用に別に1組持ち、BellTeam自身の`LocalForm`とは鍵もサインインも共有しない。サインインの識別子はBellTeamと同じ（GoogleのWebクライアント、Appleのサービスid）。決裁箱のサインイン（`ApprovalBoxAccount.Billing`、Auth Tabの戻り）は外した。`MainActivity.OnCreate`が`RegisterLocalNetwork`をこの形にも呼ぶ。本物のサインインと親のスマホでの通しは未確認。
1m. 最初の画面（first-screen-parent-approval。オーナー2026-11-24。[linux-architecture.md](linux-architecture.md)と同じ並び）：承認・購読のない間の最初の画面（`AccountGate`が開く`AccountCard(firstScreen: true)`）は、サインインの前に「BellTeam」・1行・`FirstSignIn`・「Appleでサインイン」「Googleでサインイン」（Playの商品が読めれば購入ボタンをその下に）、サインインの後に「使っている端末の承認を待っています」・QR（260px）・「H:mm まで有効」・`LocalFormText.Qr`・（購入ボタン）・「やめる」。Playに尋ねられない端末はこれまで通り画面を出さずに進む。確認用に、デバッグビルドだけ`adb shell am start … --es bellteam.gate first|qr`で、PlayにもQRの要求にも触れずに2つの画面を出せる。見え方：[最初の画面](assets/screenshots/android/android-first-screen.png)・[承認待ち](assets/screenshots/android/android-first-screen-approval.png)（エミュレーター）。
1n. ログイン画面の2層（契約1.68 §11.12、オーナー2026-12-03、login-screen-168-linux-android）：`AccountCard`（最初の画面も設定のカードも）は、第1層に親のベンダーのボタン「Googleでサインイン」（`ParentAsync`＝`SignInLocalAsync`だけ。登録済みアカウントは`PaidUntil`で課金済みになる）と「別の端末から参加する」（サインイン不要）を並べ、後者で第2層（AppleとGoogle。どちらも`MakeRequestAsync(provider)`を1回だけ。先に`SignInLocalAsync`を呼ばない＝二重サインインの禁止）を開く。第2層には「戻る」。言葉は`LocalFormText.JoinFromOther`（契約の文）・`JoinLead`・`JoinBack`（BellTeamの文。ラピの表に合わせる）。この版のAndroid部品（0.29.5）には`StartAsync`が無いため、第1層のサインイン後の入口開始は呼ばない。Linuxは子の参加だけで、`LinuxAccountCard`は元から契約どおり（第2層だけ、`MakeRequestAsync`1回）。
1o. 機種変更（契約1.69 §11.13、オーナー2026-12-03、device-replacement-169-android）：(1) 購入の前の注意：`AccountCard`の購入ボタン（最初の画面と設定のカードの両方）は、押すと先に`WarningPanel`（題「購入の前にお読みください」・親と登録した全ての子を失うとサーバー側のデータは復元できない理由＝運営サーバーに個人を特定できる情報を暗号化の有無にかかわらず一切持たない個人情報保護の方針・自前サーバーのデータはそのサーバーに残る・購読はGoogle Playが管理・子の端末を1台以上登録する強い推奨）を出し、「理解して購入に進む」でだけ`PurchaseAsync`を呼ぶ（「やめる」で戻る）。(2) 引き継ぎ：第2層（子の参加）にチェック「機種変更で、この端末を新しい親にする」を置き、入れると`MakeRequestAsync(provider, handOver: true)`（既定は子）。(3) 昇格：既存の端末の役割のカード（`DeviceRoleCard`、`RecoverParentAsync`、「これまでの親端末の登録が外れます」）で満たす。言葉は`LocalFormText.Warn*`・`HandOverCheck`（ラピの表に合わせる）。
1p. 第1層の無料期間（契約1.68 §11.12、オーナー2026-12-03）：Playの商品（`ProductInfo`）の最初のオファーに、価格0の期（無料期間）があるときだけ、第1層の「Googleでサインイン」の上に「最初の{期間}は無料です。」を出す（`StoreAccountText.FreeFirst`、期間はオファーのISO 8601から。1か月・7日間など）。アプリ側に試用の状態は持たない。商品を読めない時や無料期が無い時は何も出さない。
   Google Playの審査用アカウント（トロニー裁定 2026-11-28。サクラが選んだ共有のテスト用Googleアカウント）：購入なしで全機能を使えるよう、ストア用ビルド（Release）だけ`AccountStore`の`LocalConfig.FreeAccounts`にそのアカウントのハッシュ（小文字16進のSHA-256「google:<subject>」。`LocalSignIn.Account`で1回読んだ値。subjectは持たない）を載せる。デバッグビルドは空。ライブラリ0.26.0は、載っているアカウントがサインインすると購入なしで購読済み（`LocalPaid`のStore=`free`）にする。最初の画面の「Googleでサインイン」は、サインインの直後に`PaidUntil()`が購読済みなら承認待ちのQRを作らずに終わり、「サーバーにつなぐ」が出る。ゲートの「続ける」は`ReloadAsync`が「操作の前に資格があったか」を`RunAsync`から受け取って`EntitledChanged`を上げる（操作の中で購読済みになってもボタンが出る）。エミュレーター確認（2026-11-28、Releaseの設定、Playの購入履歴を無視する一時パッチで購入なしの状態を作った）：Googleでサインイン→「購読を確認しました」→「サーバーにつなぐ」→接続の画面、再起動後も通る。
1l. QRの文とカメラからの開き方（lb0220-clients。login-billing 0.22.4・契約1.50の11.12）：ローカルの設定に`AppId`（dev.kitepon.bellbot）を渡し、QRは`https://login-billing.kitepon.dev/join/dev.kitepon.bellbot#<lbq4>`。文言はBellTeam自身の2文で[linux-architecture.md](linux-architecture.md)と同じ並び（サインインのボタンの前と、QRの真下。Coreの`LocalFormText.FirstSignIn`・`LocalFormText.Qr`）。`MainActivity`にApp Linkの`IntentFilter`（https・login-billing.kitepon.dev・パス前方一致/join/dev.kitepon.bellbot・`AutoVerify`。`assetlinks.json`はライブラリの置き場にあり、dev.kitepon.bellbotの署名2つが載っている）。起動と`OnNewIntent`の両方で`JoinLink.Accept`がリンクを2分だけ預かり、`PhoneShell.RouteJoin`（接続できた時も）が設定の頁を開くと、Play購入を持つ端末の`ApprovePanel`が、スキャナーが読んだ時と同じに`LocalForm.AnswerAsync(activity, リンク, 確認)`へそのまま渡す（ライブラリはリンクも素のQR文も受ける。確認の問いは今まで通り）。購入を持たない端末は何もしない。エミュレーターでは、App Linkの宣言（autoVerify）がパッケージに載り、リンクがこのアプリの`MainActivity`へ届くところまで確認（デバッグ署名は`assetlinks.json`に無いので自動検証は通らず、利用者の選択で有効にして試した。Play経由の版で検証が通るかは未確認）。リンクの先の承認の通し（Play購入のある端末）は未確認。
1m. 承認のあとの1行（トロニー裁定 2026-11-27、Macが基準。リンクが設定ページを開いたまま届いた時は、開いている欄がそのまま受け、ページは作り直さない）：承認したスマホには、成功なら「確認の返事を送りました。」、許可しなかった時は「許可しませんでした。」、失敗は平易な1文が、承認の欄にそのまま残る。欄（ApprovePanel）はカードの寿命の間1つを使い回し、カードが読み直して描き直しても、確認の問いと結果の行は消えない（作り直していた時は、前面へ戻るたびに結果が消えた）。
2. 課金（a540、login-billing 0.22.4・契約1.48。0.21.1はミントが受け入れた版。オーナー裁定 2026-11-23）：サーバーは一切使わない。運営も、本体による中継も置かない。AppleのサインインがこのスマホやPC自身で通るための静的な戻りページ（`https://login-billing.kitepon.dev/apple-return`）はライブラリの置き場のもので、本体のものではない。出てくるのは2台だけ：QRを出して入りたい端末と、購読しているスマホ。設定の頁の`AccountCard`が、Androidの2つの役を持つ。`AccountStore.Local`が`Kitepon.LoginBilling.LocalForm`を1つ持つ（Googleの`serverClientId`はWebクライアント。受け付けるaudienceと店の規則はCoreの`LocalFormIds`：BellTeamのGoogleクライアントid一覧・PlayのライセンスキーとAppleのバンドル・商品id・AppleのServices ID `dev.kitepon.bellbot.signin`。`LocalConfig.AppleWeb`にそのServices IDと戻りページを渡すので、このスマホもAppleのWebサインインで自分で通る。`log`には、Appleの戻りごとの1行（時刻・届いた項目・Appleのエラーコード。トークン・code・subjectは入らない）をこのアプリ自身のログファイル（アプリ専用の`files/apple-return.log`。Linuxと同じ`AppleReturnLog`）へ1行ずつ足すだけのものを渡す。システムのlogcatには書かない。どこへも送らない。`freeAccounts`は設定しない。購読しているスマホも同じ版0.21.1が要る）。（Playのキーが空の間は画面が「購読の接続先がまだ決まっていません。」を出す）。(1) Playの購読を持つスマホ：開くたびと前面に戻るたびに`OwnPurchasesAsync`で自分のPlayの購入を確かめ（商品id `dev.kitepon.bellbot.monthly`）、持っていれば「購読中です」と`ApprovePanel`を出す。`ApprovePanel`は「QRを読み取る」（Googleのコードスキャナー。こちらはカメラの権限を持たない）で相手の端末のQRを読み、`AnswerAsync`が同じアカウントかを確かめ、「このログインを許可しますか？」（自分で始めたログインだけ許可）に「許可」「許可しない」で答えたあと、自分のPlayの購入を同じネットワーク（同じLAN）の中で直接送る（`signin_required`ならGoogleでサインインして1回だけやり直す。やり直しの途中でサインアウトされて再び`signin_required`なら「サインインしてから、もう一度お試しください。」。サインインをやめたのは本人の選択なので何も出さない。0.21.0以前の相手との食い違いは`request_invalid`・`other_request`で出るので、「相手のBellTeamが古い可能性があります。2台とも最新版に更新して…」と更新を促す）。結果は許可した・許可しなかった・購読がない。(2) 購入を持たないスマホ：Playの商品が読めれば購入ボタン（`ProductDetailsAsync`→`PurchaseAsync`）、「Googleでサインインして、スマホで確認する」（`SignInLocalAsync`→`MakeRequestAsync("google")`）、「QRを出す（Apple）」（`MakeRequestAsync("apple")`。このスマホがAppleのWebサインインを自分で通し、そのトークンをhelloに載せる）を出す。QRは`QrView`がQRCoderで描き、待ち時間は10分、「やめる」で取り消す。返事は`AwaitPaidAsync`がストアの署名つき証明を自分で確かめ、有効期限を記録する（保管はライブラリの保護領域。表示・ログ・送信をしない）。失敗の言葉はCoreの`LocalFormText.Failure(code)`で（購入の失敗`purchase_failed`・`purchase_unverified`は、コードを出さず「購入を完了できませんでした。もう一度お試しください。」。iPhone・Macと同じ文。トロニー裁定 2026-11-24）、次は新しいQR（自動更新はしない）。期間が終われば`PaidUntil()`が空になり、関門が新しいQRを求める。初回起動は`PhoneShell.BeginAfterAccountAsync`が先にアカウントを求め（7e）、自分の購入か記録した期間が有効な端末、または確かめられない時（値が無い・Playに尋ねられない）はそのまま次へ進む。パスもアカウントの番号もホーム部品も無い。成り立つ最低条件は同じネットワーク（同じLAN）（「ローカルネットワークへのアクセス」の許可。拒まれたら`local_network_denied`の文で案内）。パッケージは`android/fetch-login-billing.sh`が版とsha256を確かめて`android/packages-local`へ置く。実機でのGoogleサインイン・PlayのライセンステストでQRの往復を通した確認は未了。
3. 次：通知（サーバー側のpush＝FCMの対応が要る）。Avaloniaの`Window`はAndroidで作れない（`NotSupportedException`）ため、それらの画面は窓の継承を外した頁に分けてから載せる。
4. 配布：署名鍵・AABのbuild・Google Play Consoleの内部テストへのアップロード（Play Consoleの操作はオーナーのアカウントが要るため、トロニー経由で申請する）。

アプリID（`applicationId`）は`dev.kitepon.bellbot`。Appleの`bundleId`と`services/subscriptions/product.json`の名前に揃える。Google Playは公開後にアプリIDを変えられない。

## 開発の手順

- .NET 10 SDK（`~/.dotnet`）、`dotnet workload install android`、JDK 17、Android SDK（`~/Android/Sdk`）が要る。`dotnet build -c Debug -t:Install -p:AndroidSdkDirectory=$ANDROID_HOME -p:JavaSdkDirectory=$JAVA_HOME` で接続中の端末またはエミュレーターへ導入する。
- 画面の確認は端末で行う（`adb exec-out screencap -p`）。本番のサーバーへつなぐ時は、送信など書き込みを伴う操作をしない。
- 会話の過去ログ（a471-linux-android-older-button。契約は[machine-stream.md](architecture/modules/conversation/machine-stream.md)「History pages of a long stream」、仕様は全クライアント共通）：会話の上に「以前のメッセージを読む」ボタンは置かない。古い分はLinuxの窓と同じ`HistoryPaging.NeedsOlderPage`で、スクロールの動き・表示の大きさの変化・最初の描画のあとに`PhoneShell.PrefetchOlderAsync`が読む（位置は読む前後で保つ。読むかどうかは描いた高さで決め、最初の頁を読んだあとにもう一度確かめる〔a471-fill-drawn-linux〕。読みに失敗したら次のスクロールでまた読む）。
- 見ている行が動かないこと（a471-scroll-jump-linux）：古い頁を上に足す読み込み（`PhoneShell.LoadOlderPreservingPositionAsync`）は位置を手で戻さず、`MessageCard`が登録するスクロール固定に任せる。読んでいる間にスクロールを続けても、上の行の高さが変わっても、見ている行は動かない（Linuxの窓と同じ。測定と試験はLinux側、`ScrollJumpTests`）。
- 通知の小アイコン（a471-android-push-icon-crash）：アプリ自身のアイコンを持たないので、`ApplicationInfo.Icon`は0で、アプリが開いている間に届くプッシュは`Notification.Builder`の「小アイコンが無い」例外でアプリを落としていた。`Resources/drawable/ic_stat_bell.xml`（白い鐘のベクター）を足し、`BellPushService`はそれを小アイコンに使う。エミュレーターで本番のプッシュを受け、落ちずに通知が1件出ることを確かめた。
- 会話は最新行を錨にして並ぶ（a471-open-newest-android。Linuxの窓と同じ契約と同じ`NewestColumn`（`linux/BellTeam.Linux/NewestColumn.cs`をAndroidが取り込む）を`PhoneShell`が持つ）：開く・送る・新着・取り直しにスクロール命令も追いつきの動きも要らず、最新行が最初の枠から下にある。読み戻している間は何も動かない。33px刻みの`BottomFollower`は廃止した。古いページは、表示の上の描いた高さが`max(1画面, 上向きの速度の2秒分)`に満たない間だけ読み、開いた直後は描いた行が1画面に満たない間だけ読む（`HistoryPaging.NeedsOlderPage`・`NeedsFirstScreen`、`PhoneShell.NeedsOlder`。最初の表示後の背景の読み込みは廃止）。
- 最新へ戻るボタン（a471-latest-button-android。latest-jump-circle：文字のない小さな円（40）の下矢印だけで、会話の右下・入力欄のすぐ上に浮かせ、ログをほとんど隠さない。Appleと同じ見た目。Linuxの窓と同じ動き）：`PhoneShell`が会話の下に重ねて持つ。アクセシビリティ名は、普段は「最新へ」、下へ行が届くと「新着メッセージ」。最新から80px以上離れて読んでいる間に出て、読んでいる間に下へ行が届くと名前が変わり（見ている行は動かさない）、押すと`NewestColumn.FollowNewest`で最新へ戻って追従に戻る。最新の近くへ戻ると消える。
