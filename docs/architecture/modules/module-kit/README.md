# 共通部品（module-kit）

担当：モリー。複数の機能が直接 import する小さな状態を持たない部品を、1 つの所有者の下に置く。図の正本はこのファイル。接続情報は [module.json](module.json)。

## 範囲と規則

| 項目 | 内容 |
| --- | --- |
| 中身 | `json-file`（JSON の読み書き）、`http-response`（HTTP 応答）、`runtime-home`（実行ホームのパス）、`seat-process` / `seat-command` / `resume-policy`（席の起動コマンド）、`module-ipc` / `module-streams` / `module-ready-probe`（子 module との IPC・ストリーム・準備確認）、`runtime-selection` / `bot-environment` / `module-child-restart` / `resume-storage` / `resume-pipe` / `aiterm-hooks` / `aiterm-native`（実行環境の選択・席の環境・子の再起動・resume の保存と受け渡し・aiterm の接続登録と実体探索。いずれも node 標準と module-kit だけを import する） |
| 入る条件 | 複数の機能が使う。状態を持たない。業務の判断を含まない。module-kit の外を import しない |
| 使い方 | どの機能も直接 import してよい。module.json の `uses` には書かず、接続線にも出さない |
| import の規則 | module-kit は src 全ファイルが `module.json` の `public` に載り、`test/module-imports.test.mjs` が module-kit への import を許す。module-kit 自身が外を import すると同じ試験が落ちる |
| 変更 | モリーが持ち、main 採用はエピネル。利用側が必要とする変更は利用側の担当がモリーへ依頼する。中身の追加は、2 つ以上の機能が使うと分かってから |
| 状態・失敗 | 状態は持たない。失敗は呼び出し元へそのまま返す（握りつぶさない） |

```mermaid
flowchart LR
  A["各機能（members / execution / conversation / integration / runtime ほか）"] -->|直接 import| K["module-kit（共通部品）"]
  K -.->|import しない| X["他の機能"]
```

## 移した部品の元の持ち主

`json-file` / `http-response` は integration、残りは runtime の source 一覧にあった。移動はファイルの置き場ではなく担当の登録だけで、`src/` のファイルは動かしていない。
