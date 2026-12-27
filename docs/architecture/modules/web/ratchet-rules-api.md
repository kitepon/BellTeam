# 禁止ルールAPI（設定画面向け）

担当：アドミ（web）。Owner要望（2026-12-03）: アプリの設定画面から禁止ルールを見て、追加ルールを編集する。画面は各アプリ担当（Apple・Windows・Linux・Android）。ブラウザ画面は無い。図の正本はこのファイル、接続は [module.json](module.json)。

## 機能図

```mermaid
flowchart LR
  App[各アプリの設定画面] -->|GET/PUT /api/ratchet-rules, POST .../validate| Gw[web-gateway /api/*の転送]
  Gw --> Api[src/http-ratchet-rules-api.mjs Owner専用]
  Api --> Port[src/ratchet-rules-port.mjs]
  Port -->|bellteam.ratchet-rules.v1 (ratchet): get / validate / put --expect| Ratchet[ratchet: bellteam-ratchet-rules.mjs]
  Ratchet --> Custom[(custom-rules.md)]
```

窓口CLIの場所は順に: 環境変数`BELLTEAM_RATCHET_RULES_CLI`、社内の共有道具`/srv/bellteam/shared/tools/ratchet/current/bin/bellteam-ratchet-rules.mjs`（在れば）、本体に同梱の`integrations/ratchet/bin/bellteam-ratchet-rules.mjs`（公開版のサーバーimage。上流ELFは image のbuildで`install.sh --in-tree`が同じ場所へ置く）。同梱CLIを起動する時だけ、`BELLTEAM_RATCHET_PROFILE`が未指定なら`public`を足し、社内の組み込みルールを一覧に出さない（他の環境変数は引き継ぐ）。

ファイルは触らない。読み書きと検査はすべて ratchet の窓口（CLI）を通る。保存した変更は次のツール呼び出しから効く（ratchet 側の契約）。認可は本体のOwner認可（内部ポートは403）。誰が・いつ変えたかの記録は今回は持たない（利用先なし）。

## HTTP契約

Owner認証が要る。内部（Bot）ポートは `403 {error:"RATCHET_RULES_OWNER_REQUIRED"}`。メソッド違いは `405 METHOD_NOT_ALLOWED`。

| 要求 | 本文 | 成功 | 失敗 |
| --- | --- | --- | --- |
| `GET /api/ratchet-rules` | なし | 200 `{builtin:{text,rules}, custom:{text,hash,rules}}`。`builtin`は読み取り専用。`hash`は追加ルール本文のsha256、ファイル無しは`"none"`。`rules[]`は`{id,level,when,say,fix,match,ok[],bad[]}` | 503 |
| `POST /api/ratchet-rules/validate` | `{text}` | 200 `{ok, errors:[{code,line,message}], rules}`。保存しない | 400, 503 |
| `PUT /api/ratchet-rules` | `{text, expect}`。`expect`は直前の`GET`の`hash`（無しなら`"none"`）で必須。空`text`は追加ルール全消去 | 200 `{ok:true, hash, rules}`（新しい`hash`を次の`expect`に使う） | 400 `RATCHET_RULES_INVALID_REQUEST`（本文不正）/ `RATCHET_RULES_EXPECT_REQUIRED`、409 `RATCHET_RULES_CONFLICT {hash}`（読んだ後に変わった。読み直す）、422 `RATCHET_RULES_INVALID {errors}`（検査に通らない。保存されない）、503 |

503 `RATCHET_RULES_UNAVAILABLE`は窓口のCLIが無い・応答不正・時間切れ。本文は128 KiBまで（窓口の上限は64 KiB）。

## 試験

`test/ratchet-rules-api.test.mjs`: 実CLIと一時ファイルで、読む・検査・`expect`必須・不正422・保存・古い`hash`409・メソッド・Bot403・CLI無し503。窓口内部の試験は ratchet（`test/ratchet-rules-port.test.mjs`）が持つ。
