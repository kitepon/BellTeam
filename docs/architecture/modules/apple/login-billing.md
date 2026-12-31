# ログインと購読：ローカルの形への切替（a540）

[全体図](overview.md) / [接続とAI認証](requests-and-auth.md) / [購読と復元](lifecycle-and-platform.md) / [アカウントを削除](account-deletion.md)。正本の契約：Mint `login-billing/library-contract.md` 1.36 10章「ローカルの形」とライブラリの`docs/local-form.md`（Swift package `kitepon/login-billing`。現行の版とコミットは `Package.resolved` を参照。契約1.63以降：返事を受けた結果は `LocalOutcome` で、`take` は断られた購入の証明を投げずに `refused` で返す。BellTeam 自身の購読は今まで通り `awaitPaid` で支払いを読む。契約1.60の参加コードと戻りのリンク、1.61の届かない時の文。下の「参加コードと戻りのリンク」。以下は0.22.4からの経緯（契約1.53。QRやリンクの判定はライブラリの`isLibraryQR`だけ：`LocalAccount.open(link:)`は開かれた文字列をまずこれに渡し、trueだけを`answer`へ渡す。アプリの読み取りは無く、親の端末の読み取りはライブラリの`QRScannerView`。0.22.3は初回の経路でサインインが1回になる直し、`keepSignIn()`は使わない。0.22.2（契約1.51。0.22.1からの違いは、プライベートアドレスが5つ以上ある時もQRの先頭が既定経路のアドレスのままになること。契約1.50 11.12。QRは`https://login-billing.kitepon.dev/join/dev.kitepon.bellbot#lbq4…`のリンクで、スマホ自身のカメラがアプリを開く。LocalRulesの`appId`・associated domain `applinks:login-billing.kitepon.dev`・開いたリンクをそのまま`answer`へ渡す入口`LocalAccount.open(link:)`（`onOpenURL`・`onContinueUserActivity`、確認シートは根の`LocalLinkHost`が持つ）。案内文はBellTeam自身の2文（`LocalAccount.signInGuidance`＝「QRを出す」ボタンの前、`qrGuidance`＝QRの横。全クライアントで同文）。両端末が0.22.xでなければQRは読めない）。0.21.1はMintが受け入れ済み（タグv0.21.1、契約1.48。両端末が0.21.1でなければQRのやり取りは`request_invalid`で終わる。0.20.5〜：`answer`はサインインのシートを開かず、サインインしていないスマホは`signin_required`を返す。ハッシュ不一致は`request_invalid`（以前は`other_request`）、相手の切断は`connection_closed`、証明の欠落は`proof_invalid`。BellTeamは`freeAccounts`・keyholesを設定しない（裁定なし）。0.20.4は受け入れ済みの前版：契約は変わらない。0.20.3は契約1.40：サインインが残っていない端末では`paidUntil`は何も返さない）。0.20.4で`QRScannerView`が、ローカルの形のQR（`lbq4:`、WindowsのQRを出すが出す形）も通す（0.20.3は`lbq1:`・`lbq2:`だけを通し、他のQRは黙って無視していたため、WindowsのQRを読み取れなかった）。1.37のsecret対応・監査の修理・Apple Root CA G3の内蔵を含む）。最初の画面（行first-screen-parent-approval、オーナー2026-11-24）：この端末の購読の確認が済んで払っていない間は、サーバーの設定より前の最初の画面に`FirstApprovalView`（`ReadyGate`が根で出す）を出す。サインイン前＝アプリ名・Coreの1行（「AIのチームに、スマホやPCから指示できます。」）・最初のサインインの文・「Appleでサインイン」「Googleでサインイン」（押すとサインインしてQRを出す、サインインのシートは1回）。サインイン後＝「使っている端末の承認を待っています」・QR・「H:mm まで有効」・QRの文・「やめる」。どちらの状態でもこの端末の購入と「購入を復元」を下に置く（サーバー不要）。設定の「利用と課金」の`StoreAccountCard`には「サインアウト」（他のOSと同じ言葉・同じ結果）を「アカウントを削除」の上に置く：この端末のサインイン（受け取った返事）を終え、`signedOutKey`を立てて、最初の画面へ戻る。立っている間はこの端末のStoreの購入を読まない（購入は消さない）。「購読する」「購入を復元」「スマホの返事」で下ろす。Tronieの裁定（2026-11-23、オーナーの言葉）：課金はクライアントだけで確かめる。サーバーも運営も課金に関わらない。Apple（iPhone・iPad・Mac Catalyst）は同じコード・同じ仕様。状態：コードあり、build 189をTestFlightへ上げる（行 a540-apple）。App Reviewへは別途。

## 形

出てくるのは2台だけ。**払っている端末は自分のStoreで確かめて開く**。払っていない端末は**QR**（要求のid・自分のローカルアドレスとポート・1回限りの鍵）を出し、**購読しているiPhone**がそれを読んで、同じアカウントか・自分のStoreの購入があるかをその場で確かめ、鍵で封をした返事を**同じLANの中で直接**送る。受けた端末が返事を自分で確かめる（Appleの署名つき取引、またはPlayの署名と、サインインの証）。期間が終わったら、新しいQR（自動更新はしない）。運営のサーバー・BellTeam本体による中継・AppleのWebページ・ホームのローカルモードは無い。

## 責務（機能図）

| 部品 | 持つもの | すること | 担当 |
| --- | --- | --- | --- |
| LocalForm（ライブラリ、そのまま） | この端末のサインイン（provider・subject）と受け取った返事（Keychainの専用サービス） | `makeRequest`（QRを出して待つ）、`accept`、`paidUntil`、`answer`（QRを読んで返す）、`ownPurchases`、`purchaseLocal`、`signOutLocal`。Apple署名の検証・トークンの検証・封印・LAN通信 | Purika（変更しない） |
| LocalAccount（アプリ、`Core/LocalAccount.swift`） | `paid`（この端末のStoreの購入、または受け取った返事の期間）、`checked`、QR表示中の要求、確認シートの継続 | `start`（前面復帰・起動：自分のStoreを`verifyAppleTransaction`で確かめ、なければ`paidUntil`）、購入・復元、QRを出す／読む、`removeLocal`。ライブラリの規則（`LocalRules`）を設定する：Appleのbundle id・商品ID・Sandbox許可、Playの公開鍵（Sielo、a540-play-license-key）、Googleのクライアントid（Pinocchio、a540-google-clients） | Rapi |
| 受け取った返事の置き場所は2つ | 最初の画面の参加（`form`、Keychain service `dev.kitepon.loginbilling.local`）と設定の役割カード（`RegisteredDeviceRecovery.form`、`…local.roles.bellteam`） | `start` は自分のStoreを読み、無ければ二つの `paidUntil` のうち期限が後の方を使う。登録が成功するたび（`finishEnrollment`。待ち受け・保存したadd・再試行ボタンのどれでも）`LocalAccount` が `signedOutKey` を消して `start` を呼ぶ。開いた戻りリンクは役割カードの要求にも渡す。サインアウト・アカウント削除・親に外された時は両方の `signOutLocal` を行う。役割カード側の読み出しは接続先が無くても作れる（起動直後も同じ結果） |
| BillingStore / AppAccess | 本体の`GET /api/subscription`の`setupComplete`だけ | AI利用はこの端末の確認（`LocalAccount.paid`）か初期案内だけで開く。サーバーの`accessMode`・`entitlementState`は読まない（本体は課金を判断しない、a540-server）。壁（`ReadyGate`）は、この端末のStoreを読み終えて何も払われていない時で、かつ親に外された（`removedByParent`）か、サーバー未設定・「購読せずに始める」未選択の時だけ（F10。サーバー設定済みの期限切れ端末と無料の初期案内は壁を通り、AI利用だけ`requirePaidAccess`が止める。詳細は[ready-gate.md](ready-gate.md)） | Rapi |
| 共有拡張 | 共有Keychainの`paidUntil` | アプリが`LocalAccount.paid`の変化ごとに書いた期限が今より先の時だけ送信を許す（サーバーに聞かない） | Rapi |
| AppStore / ServerLogin | Same-body URL and server session credentials | The installed body selects the connection path. Trusted local connections use the authenticated session directly. Cloudflare Access uses the web sign-in for the same origin. Show console codes only for a body that advertises Home or legacy console login. Store verification and QR authorization use the separate LocalAccount flow. | Rapi |

## データの流れ

```mermaid
flowchart TD
  Updates["Transaction.updates（Storeが後から届ける更新・復元）"] --> Open
  Open["起動（ready到達時）・前面復帰: LocalAccount.start"] --> Own["この端末のStore: ownPurchases → verifyAppleTransaction<br/>（商品・bundle・期限・Sandbox許可）"]
  Own -->|有効| Paid["paid（期限つき）→ アプリを開く・共有拡張へ期限を書く"]
  Own -->|無い| Acc["受け取った返事: paidUntil（再確認）"]
  Acc -->|有効| Paid
  Acc -->|無い・終了| Wall["最初の画面 Layer 1（FirstApprovalView）: Appleでサインイン（親）／別の端末から参加する（子）／購読する"]
  Wall --> Buy["購読する: purchaseLocal（この端末のStore）"] --> Own
  Wall --> Req["QRを出す: makeRequest(apple|google)<br/>Appleサインイン（シート）→ 同じLANでQR"]
  Req -->|"購読しているiPhoneが直接返す"| Acc2["awaitPaid → accept（署名・同一アカウントを自分で確かめる）→ 保存"]
  Acc2 --> Own
  Paid --> Ap["承認する側: QRを読む → answer(qr, confirm) → 自分のStoreの購入の証明を封印して返す"]
  Ap -->|"signin_required（このスマホがサインインしていない）"| SI["signInLocal(apple)（Appleのシート）→ 同じQRでもう一度answer（1回だけ。承認の問いは1回で、答えは2回目へ持ち越す。終わりは根のアラート: 返事を送った（題「別の端末を承認しました」）／理由とコード（題「承認できませんでした」。購読のない端末も、この題で「この端末には購読がありません」）。全OS同じ仕様: 承認のあとは必ず結果の1行）"]
  SI --> Ap
```

## 利用の状態遷移（`LocalAccount.paid` / `checked`）

```mermaid
stateDiagram-v2
  [*] --> Unread: 起動（checked=false、壁は出さない）
  Unread --> PaidOwn: start()でこの端末の購入を検証できた
  Unread --> PaidParent: 自分の購入が無く、親の返事が期限内
  Unread --> Unpaid: どちらも無い（検証で拒否した購入は文を出す）
  Unpaid --> PaidOwn: 購読する・復元の返した証明を検証できた
  Unpaid --> Unpaid: 購入が失敗・取りやめ・証明の拒否
  PaidOwn --> Unpaid: 再読込で期限切れ・取り消し、またはサインアウト
  PaidParent --> Unpaid: 再読込で期限切れ・親に外された
  Unpaid --> PaidParent: 親の返事を受け取った
```

- `start()`は起動・前面復帰・Storeの更新のたびに走り、同じ判定をやり直す。
- 再起動をまたぐのはサインアウトの印（`bellbot.localSignedOut`、立っている間は自分の購入を読まない）と、受け取った返事。`paid`は保存しない。
- AI利用は`PaidOwn`・`PaidParent`か初期案内だけが通る（`requirePaidAccess`）。壁は`checked`かつ`Unpaid`の時だけ候補になる。

## 最初の画面の置き方（契約1.74 11.2・11.12・11.13：親は一層、子は二層、サインインは設定で）

```mermaid
flowchart TD
  L1["Layer 1（根の最初の画面）: 親の「この端末で始める・再開」と子の「他の端末から参加する」だけ。Apple／Googleのサインイン・設定・復旧の操作は置かない"] -->|親| Read["LocalAccount.startHere: Storeのcurrent entitlements（start）を読む"]
  Read -->|有効| Own["0円で再開: ensureUnboundKey → entry（サーバーがあれば me、無ければ start）"]
  Read -->|なし| Buy["中間シートなし・同じ1タップで purchaseLocal（ストアのネイティブ購入シート）→ 返った .purchased(own) をその場で verifyAppleTransaction → ensureUnboundKey → entry"]
  Own --> Pend["サーバーが未設定、または openEntry が失敗したら entryPending を残す（成功するまで消さない）。自分のStore購入がある端末だけが後で resumePendingEntry で openEntry を実行する"]
  L1 -->|子| L2["Layer 2: Apple／Googleを選ぶ（Googleは本体にGoogleクライアントIDがある時だけ）"]
  L2 -->|1回押す| Req["LocalAccount.showRequest(provider) = makeRequest 1回（サインインはその中の1回、鍵つき）→ QR。参加コードは求めた時だけ boundCode()（ChildBoundCodeView）"]
  Req --> Wait["承認待ち: 「親となる端末…のカメラでQRコードを読んでください」。awaitOutcome の add を pendingAdd（UserDefaults）へ保存"]
  Wait --> Flush["resumePendingEntry: pendingAdd があり、本体のセッションが onboarding／ready になったら sendAdd（順不同・再起動後も）。子として台帳に載る（§11.13 recoverParent の前提）。失敗は add を残し「この端末の役割」に再試行・出し直しと理由を出す。次の変化か起動でもう一度"]
  Set2["設定の「QRを出す」で受けた add も同じ pendingAdd"] --> Flush
  Flush -->|signOut／removeLocal| Drop["pendingAdd と entryPending を消す"]
  Set["設定「利用と課金」: 別の端末を承認する（StoreAccountCard の1か所だけ。QR読み取り・貼り付け）・子の recoverParent・購読の管理"] -->|最初の承認でsignin_required| Bind["LocalAccount.pickProvider（Googleがある時だけ Apple／Google を聞く）→ registeredRecovery.form.signInLocal → DeviceKeys.use が unbound の鍵をaccountHashへその場で結ぶ → 同じQRでもう一度answer"]
```

状態の置き場：親の鍵は`LocalAccount.keys`（Keychain `dev.kitepon.loginbilling.keyholes.bellteam`）が持ち、Layer 1（`ensureUnboundKey()`、サインインなし）と役割のフォーム（最初のサインインで結ぶ）が同じものを使う。entryの開始は`RegisteredDeviceRecovery.openEntry`（Layer 1）と`startParent`（設定。どちらもサインインなし）。Layer 1の押した結果は、スピナー・文・エラーを押したボタンのすぐ下のカードの中に出す（`first-screen-busy`・`first-screen-message`・`first-screen-error`）。

iPhone・iPad・MacはGoogle Playで支払えず、Googleの親にもなれないため、Layer 1にGoogleの親ボタンは置かない（Owner 2026-12-03）。Googleは、既存のAndroid（Google）の親へ参加する子のLayer 2にだけある。禁止の配置：Layer 1にAppleやGoogleのサインインボタンや`signInLocal`を置く／購入前の中間シートや警告の長文（全端末を失う文を含む）を置く／Layer 2に機種変更の切替やリンクを置く／Layer 1の主ボタンと「他の端末から参加する」の間に脚注を置く／Layer 1に復旧・端末管理・サインアウトを置く／`signInLocal`のあとに`makeRequest`でQRを出す（サインイン二重）／Apple専用に固定してGoogleの親へ参加する道を消す。`LocalRules`（`googleClientId`・`play`・`audiences`にGoogleクライアント全部とServices ID）は今のまま契約に適合する。Layer 1の主ボタンの下に、ストアの初回無料特典を`LocalAccount.freePeriodNotice`（識別子`first-screen-free-period`）で1行告げる（全言語で1行・折り返さない：`lineLimit(1)`。文言は「最初の1か月無料、その後月980円（税込）」、解約は脚注）。文言は実際の特典（ASC購読6816773787のFREE_TRIAL・1か月・日本・終了日なし）に合わせ、製品側に試用状態は持たない。特典を変えたらこの文言も同じ差分で変える。文言：Layer 2は`signInGuidance`、QRの横は`qrGuidance`。設定の「利用と課金」の「QRを出す（Apple／Google）」は最初の画面の外なので変えない。Layer 1の特典の下に、`LocalAccount.dataNotice`・`subscriptionNotice`の2行（識別子`first-screen-footnote`）と規約・プライバシー・サポートのリンクだけを置く。Layer 1は主ボタン・無料期間の1行・「他の端末から参加する」を続けて置き、脚注・状態・規約リンクはその下に置く（契約1.75）。機種変更の引き継ぎは設定の「利用と課金・機種変更」の静かなリンク（`settings-handover`、`RegisteredDeviceRecoveryCard`）だけ。選択後はQRと参加コードの両方を出し、LANの返事（`awaitOutcome`）と貼り付けたリンクのどちらでも1回だけ登録を完了する。完了の文言は親の引き継ぎ用（子の文言を使わない）。承認する側は、QRでも参加コードでも`LocalApprovalSheet`が役割を受け取り、親の引き継ぎなら「この端末は親ではなくなります」と告げ、承認のあと`readRole()`で役割を読み直す。新しい端末がApple／Googleを選び、`requestCode(provider:handOver: true)`でQRと参加コードを出す。使えない親からの引き継ぎ（`recoverParent`）とは別の入口。古い親は「別の端末を承認する」で、子のコードも親のコードも承認できる（`confirmAddition`は役割で止めない）。試験の識別子：`first-screen-start`（親）・`first-screen-join`・`first-screen-join-apple`・`first-screen-join-google`・`first-screen-join-back`。

他の端末のサインアウト（契約1.75 11章、Mint裁定B5）：親端末の設定「利用と課金」の`RegisteredDeviceRecoveryCard`は、親の枝にだけ「ほかの端末をサインアウト」（`settings-sign-out-others`）を置く。確認のあと`RegisteredDeviceRecovery.client.signOutOthers()`（ライブラリ→サーバーの`POST /api/device-roles/keys/others`、自分以外の鍵穴を全て外し自分は残す、戻りは`removed`）を呼び、進行表示と結果の文（`settings-sign-out-others-result`）を横に出す。子の枝にはボタンを置かない（サーバーは子に403 `not_parent`）。A removed device returns to the first screen even with a server set ([ready-gate.md](ready-gate.md) 3a); the confirm dialog says so. Apple asks `keys/me` once on body entry and foreground return when this device runs on a parent reply. 状態の持ち主：鍵穴の登録はサーバー、画面は結果の文だけを持つ。失敗は`errorText`に出す。サーバーのルートは次のBodyリリースで利用者に届く。

役割カードの読み直し：親と表示している間はカードを出している限り5秒ごとに`currentRole`を読み、親でなくなった答え（未登録の`nil`を含む）を反映する（戻りのリンクの引き継ぎは相手の端末で後から終わり、この端末に合図が来ないため）。失敗はこの読み直しでは表示を変えない。`readRole`は、後の読みに追い越された古い読み（`CancellationError`）を文なしで捨てる。子の枝は「この端末は子端末です。」と役割を名乗り、「使えない親端末から引き継ぐ」は副ボタン（`.bordered`）。

## 機種変更の必須3点（契約1.69 11.13）

| 必須 | Appleの実装 |
| --- | --- |
| 1. 購入前の説明（契約1.74で改定） | 中間の確認シートも長い警告も置かない。最初の画面の主ボタンと設定の「購読する」は、Storeの有効な購読を先に読み、あれば0円で再開、なければ同じ1タップでストアのネイティブ購入シートを開く。ボタンの下には2行の脚注（自分のサーバーにデータが残る・購読はApp Storeで管理され自動更新・解約と復元もApp Storeから）と規約・プライバシーのリンクだけを置く |
| 2. 親の引き継ぎ（QR） | 設定の静かなリンク「機種変更で親を引き継ぐ」（Layer 2にはない）。Apple／Google選択後に`requestCode(provider, handOver: true)`＝`makeRequest(handOver:)`1回（先の`signInLocal`なし）で、QRだけをすぐ出す。参加コードは「参加コードを作る」を押した時だけ`RegisteredDeviceRecovery.boundCode()`で作る。QRの案内は今の親端末（`handOverQRGuidance`）。払っている古い親は、設定の「別の端末を承認する」（1か所）で読む |
| 3. 子から親への昇格 | 「利用と課金」の登録済みの子の画面（`RegisteredDeviceRecoveryCard`）が持つ`recoverParent`。通常のサインインでは呼ばない（変更なし） |

Layer 2・引き継ぎ・端末の役割の登録は、どれも鍵つきの要求で、QRの後に`boundCode()`（もう一度サインイン）を求めた時だけ呼ぶ。`LocalAccount.form`も`LocalKeyholes`（親の鍵と同じ`keys`）を持つので、Layer 2の端末は親のadd（`outcome.add`）を受け取り、`pendingAddKey`へ保存して、本体のセッションが使えるようになった時に`sendAdd`する（`ReadyGate`の`PendingEntrySync`が、サーバー・セッション・購入・`pendingAdd`・`entryPending`の変化で`resumePendingEntry`を呼ぶ）。保存の正本は`pendingAddKey`一つで、`RegisteredDeviceRecovery.pendingAdd`はその写し。

## 参加コードと戻りのリンク（login-billing 1.60・1.61。Android #2714 と同じ）

同じ iPhone に親のアプリと待つアプリがある時、カメラは自分の画面を読めないので、QR と同じ中身のリンクを文字でも渡す。

| 側 | 出すもの | すること |
| --- | --- | --- |
| 待つ端末（BellTeam 自身の QR：最初の画面と「利用と課金」） | QR の下に「参加コードを作る」。押すと「参加コード」・コード・「コードをコピー」・「QRを読めない時は、このコードをコピーして、親となる端末の「コードを貼り付ける」に貼り付けてください。」 | `LocalAccount.boundCode()`（`ChildBoundCodeView`）。戻りのリンクは `LocalForm.take` |
| 払っていて役割が親の iPhone・iPad・Mac（「別の端末を承認する」。子は払われていても出さない。契約 11.12） | 読めるカメラがある端末（`QRScannerView.isAvailable`）は QR の読み取り。その下に、カメラの有無を問わず（Mac も）貼り付け欄「コードを貼り付ける」・「このコードで承認する」。LAN で届かなければ、戻りのシート：「相手の端末には直接届きませんでした。次のリンクで、QRを出している端末に戻ってください。」・「リンクを開く」（理由の文は出さない。リンクで届かなかったことは解けるため、「同じネットワークで新しいQRを」の案内と矛盾する）・「リンクをコピー」 | 貼った文は `isLibraryQR` を通ったものだけ `approve` へ。`answer` の結果 `returnLink` を戻りのシートにする（確認シートと同じく根の `LocalLinkHost` が持つ。画面を問わず出る） |

契約 1.70 11.12（QR には必ずコピーできる文字コード）：BellTeam 自身の QR（最初の画面と「利用と課金」）は鍵つきの要求なので、QR の横の「参加コードを作る」で `boundCode()` を呼ぶ（鍵なしの要求は `LocalRequest.code` をそのまま出す）。決裁箱の子の参加（`ChildJoinView`）は、鍵なしならコードを出し、鍵付きなら QR の横の「参加コードを作る」で `boundCode()`（もう一度サインインのシートが出るので、押した時だけ呼ぶ。0.29.2 の読み）。Apple アプリが出すライブラリの QR はこの3画面だけ。

失敗の文は、ライブラリが文を持つ3コード（`LocalAccount.localWords`）はそれ、ほかは下の `LocalAccount.words`。

### 開いたリンク

```mermaid
flowchart TD
  In["このアプリで開いたリンク（onOpenURL・ユニバーサルリンク）"] --> Lib{"isLibraryQR"}
  Lib -->|いいえ| Drop["何もしない"]
  Lib -->|はい| Own["自分の QR を待っていれば LocalForm.take"]
  Own -->|"qr_invalid・request_gone（この要求の戻りではない）"| Child["決裁箱の参加を待っていれば ApprovalBoxLink.take"]
  Own -->|受けた・ほかの失敗| End1["待っている画面が結果を出す"]
  Child -->|受けた| End2["参加が進む"]
  Child -->|"qr_invalid・request_gone"| Left{"どれかが request_gone"}
  Child -->|ほかの失敗| Fail["根のアラートに理由"]
  Left -->|はい| Gone["根のアラート: QRの待ち時間が過ぎました"]
  Left -->|いいえ| Approve["approve（親として答える）"]
```

## 入口（本体に入る）

```mermaid
flowchart TD
  Boot["Same body URL → bootstrap: GET /api/home/session probe → GET /api/session"] -->|"Authenticated, including trusted local"| Ready["Read settings and setup, then existing conversations"]
  Boot -->|"Cloudflare Access authentication required"| Web["Sign in through Access at the same origin"]
  Web -->|"Matching Access cookie"| Boot
  Boot -->|"Advertised Home or legacy console login requires a code"| Code["ServerLoginView"]
  Code --> Post["POST /api/home/login/console or advertised legacy /api/login/console"]
  Post -->|"One-time token and session ID"| Keep["BellAPI Bearer token + shared Keychain"]
  Keep --> Boot
```

- 設定の「接続」：ホームの本体は端末の一覧（`GET /api/home/sessions`）と「ログアウトさせる」（DELETE）。パスを止める「締め出す」は無い。
- 失敗と回復：503 `SESSION_STORE_UNAVAILABLE`はトークンを残して1・2・4…30秒で再試行。トークンを消すのは確定した401だけ。コードの送信は非冪等なので自動では再送しない。

## 失敗の言葉（`LocalAccount.words`）

`local_network_denied`・`not_answering`・`unreachable_same_wifi` は、表示言語が日本語ならライブラリの `LocalWords.ja` の文をそのまま、ほかの言語ならアプリの訳文を出す（`LocalAccount.localWords`。下の列の文は、この3コードには使わない）。`unreachable_same_wifi` は、`LocalAccount.words`（承認などの失敗の文）で、その下に参加コードを使う案内（`JoinCodeWords.ownHint`）を改行して足す（Android `ApprovePanel` と同じ。戻りのリンクのシートと参加画面の文には足さない）。別のアカウントです（`other_account`）／QRの待ち時間（10分）が過ぎました（`request_expired`・`request_gone`）／相手が返事を受け取りませんでした（`device_refused`）／購読の期間が終わっています（`ended`）／QRが正しくないか相手のBellTeamが古い（`request_invalid`・`other_request`。0.21.1では版の違う2台はここで終わるので、両方を最新版にするよう言う）／相手との接続が途中で切れました（`connection_closed`）／サインインしてからもう一度お試しください（`signin_required`、承認でサインインをやり直した後にもう一度出た時だけ。やめた時（`signin_cancelled`）は何も出さない：本人の選択）／サインインできませんでした（`signin_failed`）。コードの文字列はそのまま見せない。

## 権限と設定

- `LocalRules.audiences`：バンドルIDと、BellTeamのGoogleクライアントID7つ全部（Web・iOS・Android・Desktop。`LocalAccount.googleAudiences`、Windowsの`LocalFormIds.GoogleClientIds`と同じ並び）。Playの購入の公開鍵（Sielo `a540-play-license-key`）はパッケージ名`dev.kitepon.bellbot`で`PlayRules`に入る。
- Info.plist：`NSLocalNetworkUsageDescription`（LANのBellTeam＋同じLANの端末との購読の確認）、`BellTeamGoogleClientID`と、そのクライアントの逆順のURLスキーム（`CFBundleURLTypes`）。Mac Catalystのサンドボックスは`com.apple.security.network.server`を足した（QRの受け手がLANで待つため）。`com.apple.developer.applesignin`は今までどおり。
- 一つの設定：`LocalRules.apple.sandbox = true`。TestFlight・App Reviewの購入はSandboxで、出荷版でも通すため（shortcut：本番だけのビルドができたら外す）。

## 外したもの（運営が無くなったため。Mintの裁定、Tronie経由 2026-11-23）

`StoreAccount`（店のパス・K・購入の印・承認した端末の一覧）、`approveQr`の承認画面、`HomeLoginModel`／`HomeLoginView`／`connectHome`／`reproveHome`／`endHome`、運営のWorkerの接続先（`BellTeamLoginBillingURL`）、旧StoreKit経路、`entitlementState`の壁・`accessMode: developer`の読取り、ServerLoginの電話の承認（`/api/login/start`・ポーリング）。`pass_changed`の扱いもコードごと消えた（ライブラリ0.20.0にパスは無い）。決裁箱の2つ目のパス（`ApprovalBoxLink`）は別製品の接続で、そのまま残る。

## まだ実機で確かめていないこと（ライブラリの未実証と同じ）

実際のSandbox取引を別の種類の端末が受け入れること、Googleのサインイン（iOSクライアントの設定の反映待ち）、ローカルネットワークの許可の初回の挙動、Macのサンドボックスでの待ち受け。カメラが無いシミュレーターではQRの読み取りは動かさない。

## B5 access after removal (1.75 §§11.4, 11.7, 11.9, 11.12)

The Store and the local approval are independent. Only the local form checks a purchase. The body owns registration and never grants payment. A reply can itself carry an Apple purchase, so LocalAccount records its source when reading it.

```mermaid
flowchart TD
  Op["AI use or schedule run/save → BillingStore.requirePaidAccess"] --> Source{"Access source"}
  Source -->|Initial guide or own Store proof| Allow["Continue under the existing local policy"]
  Source -->|Reply from a registered device| Check["LocalAccount → signed KeyholeClient.me on this body"]
  Card["Read role or attempt child recovery in Settings"] --> Check
  Check -->|Registered| Continue["Use current role and existing local entitlement"]
  Check -->|Network or protocol failure| Error["Report operation failure, keep role and proof"]
  Check -->|Confirmed not_signed_in| Drop["Discard the previous child role and its accepted reply"]
  Drop -->|Own Store purchase| Stay["Keep access and server connection, show enrollment controls"]
  Drop -->|Reply alone| Wall["Publish loss of access → ReadyGate → FirstApprovalView"]
  Wall -->|New request and actual parent reply| Add["Verify reply, send signed add → registered child"]
```

A missing local key or an add still awaiting acceptance is not evidence of removal. The access check does not start an entry, retry a purchase, sign out of the body, or poll. Publish the new expiry to the share extension on the same transition. Rejoining requires fresh parent approval.

## BellTeam device roles on Apple

The account screen receives a role-enabled Swift `LocalForm` and `KeyholeClient` from the BellTeam device-role integration. Both use the same registered device key on the original BellTeam body. The keyhole base is that body’s origin plus `/api/device-roles`. Its protected session reuses the existing Access cookie store without forwarding redirects or attaching a BellTeam sign-in token. The account card checks `keys/me` before offering recovery. Ordinary BellTeam purchase checks and body sign-in stay in their existing paths.

```mermaid
flowchart TD
  Screen["Account card with registered BellTeam role context"] --> Role["KeyholeClient.me"]
  Role -->|Registered child| Confirm["Confirm that the previous parent devices will be signed out"]
  Confirm -->|Confirm| Recheck["Re-read current role. Apply B5 if removed."]
  Recheck -->|Still child| Recover["LocalForm.recoverParent with the selected provider"]
  Recover -->|Same entry becomes parent| Parent["Approve another device by pasting its bound code"]
  Role -->|Registered parent| Parent
  Parent --> Check["Settings 別の端末を承認する (StoreAccountCard, the one approval box) → LocalAccount.approve → LocalForm.answer verifies the same account and asks for approval"]
  Check -->|Approved| Return["Show the sealed return link to the requesting device"]
  Role -->|no_key or not_signed_in| Enroll["Choose initial parent or join as a child"]
  Enroll -->|"Initial parent (own Store purchase only)"| Start["ensureUnboundKey → signed keys/start (no sign-in)"]
  Enroll -->|Child| Request["Role form makeRequest → boundCode"]
  Request -->|Parent approves child code| Paste["Paste sealed return link into the role card"]
  Paste --> Take["Role form take → keep signed add until accepted"]
  Take --> Accept["KeyholeClient.sendAdd → signed keys/accept"]
  Start --> Parent
  Accept -->|Registered child| Confirm
  Accept -->|Failed| Pending["Keep the exact signed add"]
  Pending -->|Retry| Accept
  Pending -->|Discard and start over| Reconcile["Read keys/me with the same device key"]
  Reconcile -->|Already a child| Confirm
  Reconcile -->|Already a parent| Parent
  Reconcile -->|not_signed_in, then provider selected| Request
  Reconcile -->|Lookup failed| Pending
  Recover -->|Refused| Error["Show the refusal and leave account and purchase intact"]
```

The library checks fresh sign-in against the registered key’s provider and account binding. Recovery changes the role of the registered key. BellTeam keeps the existing body, account, purchase and data. The return link carries a signed device add. The receiving device uses the keyhole acceptance contract. Enrollment is explicit. Starting a parent creates a new entry. Starting a parent from this card is offered only with this device's own Store purchase (`hasOwnStoreContract`); an unsubscribed or parent-reply-only device keeps child enrollment and the working-parent hand-over, and buying or restoring shows the button. The card re-reads the role when the account's work ends, so an entry started by 「購読する」 appears at once. Joining a child uses an existing parent’s signed add, with a retry for the exact add already taken from its link. A fresh request signature does not renew the signed add. Discarding it first reads the device’s current role so a lost acceptance response does not start a second enrollment. The card clears the add when that read confirms registration, or returns `not_signed_in`. Without the local signing key, the device cannot retry an add bound to that key. The role form does not update the legacy purchase form. A keyless BellTeam device has no registered entry to recover.

## First screen exits, return-link paste, copy (audit phase 1)

`FirstApprovalView` shows `AccountExitButtons` (サインアウト → `signOutLocal`, アカウントを削除 → `AppStore.deleteAccount`), each behind a confirmation, without paid state; the subscription card uses the same view. Both waiting-QR screens show `ReturnLinkPasteBox`: the pasted text goes to `LocalAccount.takePasted` → `isLibraryQR` → `LocalForm.take` while the request is open (no product-side `lbr1` parsing); refusals use `LocalAccount.words`. The purchase warning carries the 24-hour auto-renewal and cancel steps; terms/privacy links come from `product.json` (`termsUrl`, `privacyPolicyUrl`); About shows operator, contact and the legal notice link. The first screen states the Docker server and own-AI requirement (`FirstScreenWords.requirement`) before the purchase.
