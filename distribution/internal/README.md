# 内部運用の外付け差分

オーナーのサーバーは、商用imageと同じdigestへ、内部profile（`src/distribution-profile.mjs`のbind）、既存HOME/data（`runtime/home`・`runtime/data`）、Cursorの外部volumeを追加して動く。この構成は更新の仕組みが保持するmodelにあり、このdirectoryにCompose差分は置かない。秘密・runtime・内部profileを公開imageへ含めない。公開と内部で移行・復旧の実装は共通。

`config/common-agents.md`も商用packageへ含まれる製品共通規範である。特定の内部メンバー名や、そのメンバーの在籍を前提とする手順は書かない。組織固有の担当者指定は、製品共通規範とは別のOwnerデータ`owner/user-rules.md`を正規のOwner設定経路で管理する。未設定のユーザー規範と空のメンバー構成で共通指示を生成できる構成を保つ。

内部の設置を内部にしている本体の環境変数は次の3つ。更新の仕組みが保持するmodelにあり、入れ替えを越えて残る。新しく設置する時は設定が要る。

| 環境変数 | 値 | 新しい設置での設定先 |
|---|---|---|
| `BELLTEAM_UPDATE_CHANNEL` | `candidate` | `.env`（`distribution/server/compose.yaml`が渡す） |
| `BELLTEAM_SUBSCRIPTION_ACCESS_MODE` | `developer` | 追加のcompose override（公開composeは渡さない） |
| `BELLTEAM_DIAGNOSTIC_INVESTIGATIONS` | `/srv/bellteam/bots/bot-7b140b27/integrations/bughub-event-audit-20261016/registration-investigations.json` | 追加のcompose override（公開composeは渡さない） |

サーバーの版は更新の仕組み（`/api/updates`）で入れる（[AGENTS.md](../../AGENTS.md)「本番と反映」）。本体が起動できない時の入口は`distribution/server/emergency-body.sh`（[emergency-body.md](../../docs/architecture/modules/runtime/emergency-body.md)）。

`runtime/server-only/state-data`をroot:1001/0750としてdirectory lockを取り、六つの本体stateをUID1001へ分ける。保守は`runtime`一つをbindし固定codeだけでdata/stateを移す。HOMEはmount内にあるが移行対象ではない。移行途中はdata rootをroot:root/0700にsealするため、旧imageも新imageも起動できない。手でchmodを戻さず、失敗原因を修理して同installerを再実行する。衝突した別内容は双方残し、保持する側を決めてから再開する。
