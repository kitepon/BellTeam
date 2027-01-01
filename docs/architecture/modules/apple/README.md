# Appleアプリとの接点

担当：ラピ。Apple各画面と配布。

部品・接続・データの流れの図は[module.c4](module.c4)（`node diagrams/bin/diagrams.mjs show` で一覧、`show <id>` で1枚）。状態遷移はSwiftの隣の`*.machine.json`で、コードがそれを読んで動く（図は`show <機械のid>`）。ほかの資料は[iOS README](../../../../ios/BellBot/README.md)と[iPad設計](../../../ipad-app.md)、実装はios/BellBot。

範囲を絞ったページ：[予定一覧の取得](schedule-list.md)、[メンバー画像の保存と表示の更新](avatar-save-display.md)、[一覧の再取得の赤字](list-refresh-error.md)、[通信失敗の診断で残す経路の型](diagnostic-routes.md)。

本体への提供窓口はなく、利用側としてHTTP /api/*とSSE /api/eventsを使う。MCP利用はない。会話はN102、設定/通知はミカ、モデル操作はキロ、更新実行はエピネルへ、共通HTTP/SSEの実装はモリーへ接続する。担当のラピはBellTeam bot（bot-ed14f4f7）で、連絡はsendmessageとcall-bridgeで直接届く。

商用更新はWebとの共通状態設計へ接続し、Update画面・SSE updates・push kind=updateは[Update画面](update.md)で実装済み。ロゴ右を置けない画面の通知帯は未採用の代替案で、Ownerの配置指示を変更したことにしない。

[接続情報](module.c4) / [共通の変更手順](../../module-ownership.md)

## Apple QA sign-in

The public BellTeam Apple app carries no AutoFill Credential Provider extension and no AutoFill entitlement. The F26 AutoFill client is a standalone OSS developer tool (https://github.com/kitepon/bellteam-direct-entry-apple); its boundary is in [auth-mediation](../auth-mediation/README.md), section "Boundary: standalone OSS AutoFill client".

## Apple内部の調査への索引

固定HEAD `4e01fadcb5edcaa74c010436a47be9cb26eabeec` の実装調査が以下にある。調査範囲・未調査は各文書の末尾を参照。

- [全体機能図と本体への公開接点](overview.md)：入口、platform配置、会話、設定、認証、通知、購読、端末保存、診断、試験とpack構成。
- [状態の所有とHTTP・SSE同期](state-and-sync.md)：Models/AppStore/BellAPI、受付・処理結果・画面反映、失敗・取消・後始末。
- [一覧・検索とメンバー・ルーム編集](members-and-rooms.md)：行の素材、検索語、draft、参加者/デフォルト送信先、保存と削除。
- [設定：機能図と利用者の導線（状態遷移）](settings-user-flow.md)：設定画面の正本。項目ごとの状態、ボタンを押した後に見えるもの、壊れた導線（⚠）。
- [設定・Ownerプロフィール・メンバー画像](settings-and-profile.md)：Owner/規範、追加機能、AI停止カード、画像選択・確認・取消。
- [ファイル・型・関数と試験の索引](function-index.md)：実装への行リンク、試験の対応、全文読了と本文未読の目録。
- [予定一覧の取得](schedule-list.md)：一括取得、差分取得、失敗の表示。
- [会話](conversation.md)：履歴の取得、下書き、添付、送信と配送表示、ルーム宛先、画像、停止と再起動、端末画面、書き出し。
- [質問・秘密入力・接続認証](requests-and-auth.md)：質問と選択回答、秘密入力、ログイン、初回利用、AI再認証。
- [goal](goals.md)：goal一覧、会話内goal、操作。
- [端末の登録とメンバーの端末・フォルダ](terminals.md)：F-SEAT-HOST P2。設定の「端末」（一覧・登録/編集・確認・ホスト鍵・鍵の状態・C8）とメンバー編集の「端末とフォルダ」、旧本体での一行表示。
- [メンバーの記憶と知識・キャラクターシート](memory-and-sheets.md)：メンバー編集から開く二つの画面。長期記憶・知識の追加と検索、キャラクターシートの画像一覧、旧本体での一行表示。
- [状態機械の実行部（Swift）](state-machine-runner.md)：*.machine.jsonをiPhone・iPad・Macで動かす共通部品。
- [相関図](work-graph.md)：作業中のメンバーと依頼の流れのネイティブ描画（iPhone/iPadはタブ、Macは別窓）。
- [席の許可待ち](seat-approvals.md)：席がツールの許可画面で止まった時の一覧の札・席の画面のカード・答える（本体の`/api/seat-approvals`）。
- [UI text resources（string catalogs）](strings.md)：多言語化の第1段。文言はstring catalogにあり、日本語が原文。検査と配置情報のscript。
- [決裁箱（Approval Box拡張）](approvals.md)：決裁箱の入口（左メニューの先頭の固定行）・一覧・詳細・答える・工程とのつながり・つなぐ。iPhoneは押し込む画面、iPadは詳細の列、Macは別窓。
- [工程表（Lattice）](lattice-chart.md)：工程表の一覧・ブロック一覧と1枚の工程表のネイティブ描画（iPhoneは相関図タブの切り替え、iPadはサイドバー、Macは別窓）。
- [初回画面の関所・無料で始める・価格・サインアウト出口（F10/F12）](ready-gate.md)：ReadyGate、MonthlyOffer、AccountExitButtonsの機能・データの流れ・状態遷移。
- [セッション一覧の画面（a529a。Apple/Macが他OSの基準）](sessions-screen.md)：置き場所・文言・規則。
- [ログインと購読：ローカルの形への切替（a540）](login-billing.md)：課金はこの端末のStoreとQR（同じLANで購読しているiPhoneの返事）だけで確かめる（ライブラリ0.21.1、契約1.48）、本体へはコンソールのコードで入る。
- [背景復帰・通知・購読・platform配置](lifecycle-and-platform.md)：SSE再接続と背景復帰、push拡張、購読と復元、端末保存とlogout、iPhone・iPad・Macの差。
- [試験の対応表](tests.md)：XCTestと独立チェックの本文から、各試験が確かめる契約。
- [Update画面](update.md)：商用更新の表示、計画と実行、結果照会、SSE `updates`、push `kind=update`。
- [責務整理の設計](refactor-design.md)：整理候補の採否、比較、全caller・試験、PRの順番。

## 整理候補

今回の調査で記録した7件の所在は[索引](function-index.md#整理候補)を参照。

## 未調査

各ページの未調査事項と[Swift読取目録](function-index.md#読取範囲と本文未読のswiftファイル)を参照。本体内部と実行検証は今回の調査に含めない。
