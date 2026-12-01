# Ratchet共通ルール評価

担当：ギルティ。BellTeamの共通ルールを、ツール実行前に警告として知らせる部品。図の正本はこのファイル。接続情報は [module.json](module.json)、全体の流れは [data-flow X17](../../data-flow.md)、登録側は [cli-registration](../runtime/cli-registration.md)。

## 担当と窓口

| 範囲 | 担当 | 窓口 |
| --- | --- | --- |
| ルール、固定した上流 `bin/ratchet`、評価ラッパー、entries | ギルティ | 公開: `bellteam.harness-entries.v1 (ratchet)`（`/srv/bellteam/shared/tools/ratchet/current/harness-entries.json`） |
| CLIファイルへの書込（唯一の書き手）、entries読取 | モリー（runtime） | 上の窓口を読む |
| main採用 / 製品試験 / 本番 | エピネル / センチ / トロニー | |

## 機能図

```mermaid
flowchart LR
  Rules[rules/bellteam-rules.md v1] --> Eval[bin/bellteam-ratchet.mjs]
  Pin[固定した上流 bin/ratchet] --> Eval
  Eval -->|harness-entries.json| Runtime[runtime 単一書込口]
  Runtime -->|PreToolUse 登録| Harness[Claude / Codex / Cursor]
  Harness -->|hook stdin| Eval
  Eval -->|助言JSON（警告のみ）| Harness
```

## データフロー（1回の呼び出し）

1. harness が PreToolUse の JSON（ツール、入力、cwd）を `bellteam-ratchet.mjs hook <harness>` の標準入力へ渡す。
2. ラッパーが一時ディレクトリを作り、`cfg/user-guidance`（ルールファイル1行）と空の `state/` を置く。
3. cwd が Git 作業ツリー内ならそのまま評価。Git 外は上流が無反応なので、評価用の仮リポジトリを cwd として渡す。ツール呼び出し自体の作業ディレクトリは変えない。
4. `for/while/until … sleep N … done` と外部問い合わせ（npm view、gh、curl、wget、pip index、docker pull 等）を含むコマンドは、上流が単純コマンド単位で照合するため、評価用に目印 `bellteam-poll-loop` へ置き換える。実コマンドは変えない。
5. 上流を一時の RATCHET_CONFIG_DIR / RATCHET_STATE_DIR で実行（4秒で打ち切り）。該当すれば規則ID＋代わりの手段を1文で含む助言JSONを返し、ツール呼び出しは続行される。
6. 該当なし、失敗、タイムアウト、バイナリなし、不正入力は出力なし・終了値0。一時ディレクトリは削除し、ツール引数は保存しない。

## ルール（すべて警告）

wait-ci-in-foreground、poll-loop-in-foreground（`set_schedule` か自分のCLIセッションへ誘導）、no-sudo-git-in-user-repo、no-recursive-chown、no-os-package-install。止めるルールを足す時は、守る対象と回復手順を先に示す。

## 制限

- ループ検出は文字列の目安。一覧外のクライアントは `LOOKUP` に足すまで検出しない。
- Antigravity は、runtime が実機で非ブロックの助言表示を確認するまで entries に含めない。Grok は上流アダプタが無い。

## 導入と更新

`integrations/ratchet/install.sh <tools-root>/ratchet <版名>` が、固定版（`VERSION` の sha256）の上流を取得して版別ディレクトリへ置き、`current` を移す。試験は `integrations/ratchet/install.sh --in-tree` の後に `node --test test/ratchet-evaluator.test.mjs`（22件）。
