# 公開版の購読仕様

合意した現行のゼロ PII 購読仕様（`kitepon/login-billing` ローカル形式、`a540` / `a485`）と実装の責務を記録する。ストア側の準備状況・検証結果は [subscription-setup.json](subscription-setup.json) が正本。2026-11-24 に廃止した運営 Worker（Durable Objects）および旧 Stripe 決済経路の履歴は [archive/subscription-worker-history.md](archive/subscription-worker-history.md) に退避した。

## 契約と利用権

- 利用者がサーバーを設置・運用し、AI 各社も本人の契約で利用する。
- 自己ホストのサーバー本体は無料（MIT ライセンス）で、Bot 間の配送や設定済み予定の実行に購読を求めない（ブラウザ版 Web UI は 2026-11-22 に終了済み）。
- 購入元は **App Store（iPhone・iPad・Mac）** と **Google Play（Android）** の 2 ストアのみで、Stripe は使用しない。料金はどちらのストアも **月 980 円（税込）、最初の 1 か月無料**。購読は 1 つのストアで足り、どちらで購入した購読も全ネイティブアプリ（iPhone・iPad・Mac・Android・Windows・Linux）で台数制限なく利用できる。各アプリの画面仕様は [クライアント契約](billing-client-contract.md) に従う。
- アプリの入手とセットアップ、最初のハーネス公式認証、案内役との初期設定、保存済み会話・画像の閲覧・書き出し・管理・削除操作は無料。初期設定完了後のアプリからの通常会話、質問回答、秘密入力の提出・取消、セッション再起動、予定の作成・編集・手動実行に購読確認を用いる。
- 購読の期限切れでもサーバー上のデータは一切削除せず、アプリ側の有料操作のみを止める。設定済みの予定や Bot 間配送は継続し、自動更新の停止だけでは支払済み期間を短縮しない。

## 購読確認の責務（ゼロ PII・自前サーバーを持たない方針）

- **運営 Worker と Stripe の廃止（2026-11-24、`a540`）**：「持っていないものは漏れない」方針のもと、ログイン・課金確認に運営の自前サーバー（Worker）を持たず、決済と本人アカウント紐付けをサーバーに残す Stripe も全廃した。
- **サーバー本体の課金非関与**：BellTeam サーバー（`src/subscriptions.mjs`、`shared/subscription.json`）は初期設定の完了フラグ（`setupComplete`）のみを保持し、レシート・決済状態・メールアドレス・Apple/Google ID などの個人情報や課金記録を一切保持・判定しない。
- **親端末でのストア検証（iPhone / iPad / Mac / Android）**：購読を購入した親端末は、自端末のストア（Apple StoreKit または Google Play Billing）の署名付き取引を端末内で直接検証して有料操作を解錠する（商品の識別子は [product.json](../services/subscriptions/product.json) および各アプリの `LocalRules` が正本）。
- **マルチ端末承認（`login-billing` ローカル形式）**：Windows / Linux や購読を持たない別端末（子端末）ではアプリ内課金を行わず、同一 LAN 内で QR コードおよびコピー可能な文字の「参加コード」を表示する。購読済みの親端末がその QR または参加コードを読み取り、同一アカウントと有効なストア購入を確かめたうえで封印した応答を LAN 内で直接返す（LAN 直接通信が届かない場合は封印された戻りリンクで受け渡す）。詳細な画面遷移は [クライアント契約](billing-client-contract.md)・[Apple ログインと購読](architecture/modules/apple/login-billing.md)・[Linux アーキテクチャ](linux-architecture.md)・[Android アーキテクチャ](android-architecture.md)・[Windows アーキテクチャ](windows-architecture.md) を参照。
- **鍵穴のみの端末役割管理と機種変更（契約 1.69）**：サーバー側のホームセッション（`/api/home/*`）および端末役割（`/api/device-roles`）はランダムな登録 ID・端末公開鍵・親子役割の「鍵穴」のみを保存する。個人情報を一切持たない設計上、登録端末をすべて同時に紛失するとサーバー側から復元できないため、購入直前の免責明示・QR による親引き継ぎ・登録済み子端末からの親昇格（`recoverParent`）を全対応クライアントで提供する。

## サーバー API と後方互換契約

- `GET /api/subscription` および `POST /api/subscription/refresh` は、既存・旧版クライアントとの後方互換のため課金を遮断しない一定の形（`setupComplete` に加え、`canUseAI: true`・`entitlementState: "active"`・`canPurchase: false`・`accessMode: "developer"` 等）を返すのみで、サーバー側での課金検証・購入制御は行わない（`src/subscriptions.mjs`）。旧スキーマの空キーはロールバック互換のため `shared/subscription.json` に残す。
- 旧来のサーバー経由 Stripe / Google Play 検証ルート（`POST /api/subscription/stripe/*`、`POST /api/subscription/google/verify`）は現行の `usage` モジュールには存在しない（[usage 正本](architecture/modules/usage/README.md)）。
- 認証済み API は、購読状態に関わらず会話・画像の閲覧と全件 JSON 書き出し（`GET /api/bots/:id/export`、`GET /api/rooms/:id/export`）を許可する。
- 端末への Push 通知は運営の外部中継サービスのみを通して本文・秘密値を含めずに送信し、利用者のコンテナへ Apple 等の秘密鍵は配布しない（[push-notifications.md](push-notifications.md)）。

## 公開・配布の状況

- ソースコードは MIT ライセンスで公開されており、一般配布の Docker イメージ（`ghcr.io/kitepon/bellteam-server`）と設置用ファイルは未認証で取得できる。
- Android 版は Google Play で公開中、Windows 版（`windows-app`）・Linux 版（`linux-app`）は GitHub Releases / 公式サイトで公開中、Apple 版（iPhone / iPad / Mac Catalyst）は TestFlight 配布および App Store 審査・公開手順に沿って運用する（ストア設定の詳細は [subscription-setup.json](subscription-setup.json) を参照）。
