# Ratchet共通ルール評価

担当：ギルティ。上流Ratchetを改造せずに使い、BellTeamの共通ルールをツール実行前の警告として知らせる。図の正本はこのファイル。接続情報は [module.json](module.json)、全体の流れは [data-flow X17](../../data-flow.md)、登録側は [cli-registration](../runtime/cli-registration.md)。

## 担当と窓口

| 範囲 | 担当 | 窓口 |
| --- | --- | --- |
| 固定した上流 `bin/ratchet`（版と両アーキテクチャのsha256は `VERSION`）、ルール、固定設定、entries | ギルティ | 公開: `bellteam.harness-entries.v1 (ratchet)`（`/srv/bellteam/shared/tools/ratchet/current/harness-entries.json`） |
| CLIファイルへの書込（唯一の書き手）、entries読取 | モリー（runtime） | 上の窓口を読む |
| main採用 / 製品試験 / 本番 | エピネル / センチ / トロニー | |

## 機能図

```mermaid
flowchart LR
  Rules[rules/bellteam-rules.md v1] --> List[config/user-guidance]
  List -->|RATCHET_CONFIG_DIR| Up[上流 bin/ratchet 無改造]
  Up -.->|harness-entries.json| Runtime[runtime 単一書込口]
  Runtime -->|PreToolUse 登録| Harness[Claude / Codex / Cursor]
  Harness -->|hook stdin| Up
  Up -->|助言JSON（警告のみ）| Harness
```

## データフロー（1回の呼び出し）

1. harness が登録された hook コマンド `env RATCHET_CONFIG_DIR=<current>/config XDG_STATE_HOME=/dev/null <current>/bin/ratchet hook PreToolUse --harness <h>` を実行し、PreToolUse の JSON（ツール、入力、cwd）を標準入力へ渡す。環境変数は固定の設定で、ツール入力は書き換えない。
2. 上流が cwd から Git の作業ツリーを探し、`config/user-guidance`（公式の opt-in 一覧）が指すルールファイルを読む。
3. 該当すれば、規則IDと代わりの手段を1文で含む助言JSONを返す。ツール呼び出しは続行される。該当なしは出力なし。
4. 評価できない時（内部エラー、タイムアウト、不正入力）、上流は出力なし・終了値0。バイナリが無い時は hook コマンド自体が失敗するが、harness はツール呼び出しを止めない（終了値2以外は非ブロック）。

## ルール（すべて警告）

wait-ci-in-foreground（`gh run/workflow watch`、`--watch`、`watch gh|curl`。`set_schedule` か自分のCLIセッションへ誘導）、no-sudo-git-in-user-repo、no-recursive-chown、no-os-package-install。止めるルールを足す時は、守る対象と回復手順を先に示す。

## 上流の制限（初回の範囲）

- **Git外の作業場**: 上流は Git の作業ツリーの外では何も評価しない。初回はGit管理下の作業場だけが対象。Git外へ広げるには上流の対応か、別途の承認が要る。
- **ループ形の待機**: 上流 v0.1.2 は単純コマンドを1つずつ照合し、`$(…)` や `bash -c` の中のコマンドも個別に見えるが、同じ行のコマンド同士を結ぶ公式のルール項目は無い。そのため `for … npm view … sleep 17 … done` の外側の形は検出しない（`sleep` や `npm view` だけを禁じると単発の照会や短い待機も止まるため、それはしない）。この禁止はルールファイルの文章として残し、機械で検出するのは `gh run/workflow watch`、`gh … --watch`、`watch gh|curl` だけ。
- **保存されるもの**: 上流 v0.1.2 は、該当した呼び出しのコマンド先頭512バイトを状態ディレクトリ（`$XDG_STATE_HOME/ratchet/…`）の `events.jsonl` へ書く。止める専用の設定は無い。登録コマンドは標準の `XDG_STATE_HOME=/dev/null` を渡し、状態ディレクトリを作れないようにしている。上流は記録の失敗で判定を変えない（ソースの明記: logging never changes a decision）ので、警告は出てコマンドはどこにも残らない。試験が目印付きコマンドで3 harness × 4回、警告と非保存を確認する。上流を更新する時は、この試験を通すこと。副作用: 同一セッション内の再警告の段階上げ等、状態を使う機能は働かない（警告のみなので影響なし）。
- **対応アーキテクチャ**: Linux x86_64 と aarch64。`VERSION` に両方のリリースsha256と展開後バイナリのsha256を固定し、`install.sh` が `uname -m` で選ぶ。
- **助言の長さ**: 助言は `say` の1文だけが表示される。
- Antigravity は、runtime が実機で非ブロックの助言表示を確認するまで entries に含めない。Grok は上流アダプタが無い。

## 導入と更新

`integrations/ratchet/install.sh <tools-root>/ratchet <版名>` が、`VERSION` に固定した上流（リリースのsha256）を取得して版別ディレクトリへ置き、`current` を移す。上流の更新は `VERSION` の版とsha256を替えるだけ。試験は `integrations/ratchet/install.sh --in-tree` の後に `node --test test/ratchet-evaluator.test.mjs`。
