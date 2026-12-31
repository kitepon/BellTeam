# Ratchet共通ルール評価

担当：ギルティ。上流Ratchetを改造せずに使い、BellTeamの共通ルールをツール実行前の警告または拒否として知らせる。図の正本はこのファイル。接続情報は [module.json](module.json)、全体の流れは [data-flow X17](../../data-flow.md)、登録側は [cli-registration](../runtime/cli-registration.md)。

## 担当と窓口

| 範囲 | 担当 | 窓口 |
| --- | --- | --- |
| 固定した上流 `bin/ratchet`（版と両アーキテクチャのsha256は `VERSION`）、ルール、固定設定、entries | ギルティ | 公開: `bellteam.harness-entries.v1 (ratchet)`（`/srv/bellteam/shared/tools/ratchet/current/harness-entries.json`） |
| CLIファイルへの書込（唯一の書き手）、entries読取 | モリー（runtime） | 上の窓口を読む |
| main採用 / 製品試験 / 本番 | エピネル / センチ / トロニー | |

## 公開窓口

- `bellteam.harness-entries.v1 (ratchet)`: 登録用の read-only entries（runtime が読む）。
- `bellteam.ratchet-rules.v1 (ratchet)`: 禁止ルールの閲覧・検証・更新（設定画面の API が使う）。CLI `node <current>/bin/bellteam-ratchet-rules.mjs get | validate | put [--expect <hash>]`。入力は標準入力のテキスト、出力は1件のJSON（終了値0＝実行できた、`ok` で成否。2＝使い方・内部エラー）。

## ルール窓口（bellteam.ratchet-rules.v1）

| 項目 | 内容 |
| --- | --- |
| 組込みルール | `rules/bellteam-rules.md`（版管理・読み取り専用）。`get` が全文と要約（id/level/when/say/fix/match/ok/bad）を返す |
| 追加ルール（編集可） | `/srv/bellteam/state/ratchet-rules/custom-rules.md`（`BELLTEAM_RATCHET_CUSTOM_RULES` で差替え可）。書き手は本体（`put`）だけ、席は読むだけ。`config/user-guidance` の2行目に載っており、無ければ追加ルールなしとして扱う |
| `get` | `{builtin:{text,rules}, custom:{text,hash,path,rules}}`。`hash` は本文の sha256、ファイル無しは `none` |
| `validate` | 保存せずに検査して `{ok, errors:[{code,line,message}], rules}` |
| `put [--expect <hash>]` | 検査に通った時だけ、同じディレクトリの一時ファイルから `rename` で原子的に置換。直前の版を `custom-rules.md.prev` に1つ残す。`--expect` が現在の hash と違えば `{ok:false, conflict:true, hash}`。空テキストで追加ルールを全消去 |
| 検査 | 64 KiB 以下／NUL なし／`ratchet lint --json` の error なし（構文・正規表現・ok/bad の例）／`when` は run・write・read／`level` は shadow・warn・enforce／`kind:`・`check:`・`command:` は不可／id は重複不可で、組込みと同じ id は不可（組込みが優先され無視されるため）／`enforce` は `say:`（守る対象）と `fix:`（回復手順）が必須 |
| 反映 | hook は呼び出しごとに `config/user-guidance` が指す2つのファイルを読む。保存した変更は次のツール呼び出しから効く。検査に通らないテキストは保存されないので、hook は壊れない |

使う側（設定画面の API）は `get` で読み、編集後に `validate`、保存は `put --expect <get の hash>`。誰が・いつ変えたかの記録と認可は呼び出し側（API）の責任。

## 公開版プロファイル（`BELLTEAM_RATCHET_PROFILE=public`）

公開サーバー画像の登録（`config/ratchet-harness-entries.json`）だけがこの値を付ける。利用者自身のリポに BellTeam 社内の決まりを当てないため。

| 項目 | 公開版（値あり） | 社内（値なし。host overlay が `shared/tools/ratchet/current` の登録に差し替える） |
| --- | --- | --- |
| ルール | `config/ratchet/user-guidance` は `custom-rules.md` の1行だけ | 組込み＋`custom-rules.md` |
| ラッパー | 上流を呼んで結果を返す（`[custom-rules-too-large]` の拒否と `[custom-rules-unavailable]` の警告は公開版でも出す）。図先行・バグ原因ロック・push/CI/PR/出荷のゲート・構文拒否・読んだ記録は動かない。図の関所（Diagram gate）だけは公開版でも動く（一覧が無ければ無言） | 全て動く |
| ルール窓口 | 同じ値を付けて起動すると `builtin` は空、組込み id との重複検査も無し。付けるのは呼び出し側（`src/ratchet-rules-port.mjs`、担当 web） | 組込みを返す |

公開版の上限: 追加ルールは上流が評価するので、本体内の席では Git の作業場の中だけで効く（席の project フォルダは本体が `git init` する）。別の端末の席は「別の端末の席の追加ルール」を参照。

## 別の端末の席の追加ルール（F24）

状態: 本体の route（`POST /api/seat-mcp/ratchet`）、`src/remote-seats.mjs` の登録、terminals の書込窓口まで結線済み。端末実機での発火は harness ごとに確かめる。

上流 Ratchet は PreToolUse の内部期限（100 ms）を超えると、無出力の終了値0で呼び出しを通す。ラッパーと `evaluateRemote` はどちらも `RATCHET_DEADLINE_SCALE=100` を渡し、上限を自分の 4 秒の打ち切りにする（超過は、端末の席でも本体内の席でも `[custom-rules-unavailable]` の警告になる）。大きさで黙って通る呼び出しは「大きすぎる呼び出し」で止める。

設定画面で保存した追加ルールを、登録した端末の CLI 席にも当てる。評価器とルールは本体の1か所だけに置き、端末へは配らない。

```mermaid
flowchart LR
  H[端末の席の PreToolUse hook: node -e の1行、ファイル配布なし] -->|hook の stdin + Git の根 + X-Bellteam-Ratchet-Git| F[Aiterm の reverse forward]
  F -->|POST /api/seat-mcp/ratchet?harness=h、席の資格情報| I[本体の remote seat listener]
  I -->|evaluateRemote| E[bellteam-ratchet-remote.mjs]
  E -->|公開版プロファイル、本体内の目印 Git フォルダ| U[同梱の上流 bin/ratchet]
  C[(state/ratchet-rules/custom-rules.md)] -->|read-only| U
  E -->|hook 出力そのまま| H
```

### 契約（`bellteam.ratchet-remote.v1 (ratchet)`、`bin/bellteam-ratchet-remote.mjs`）

| 口 | 使う側 | 内容 |
| --- | --- | --- |
| `remoteHooks(harness)` | execution（`src/remote-seats.mjs`） | その harness の native の hooks オブジェクト。command は `node -e` の1行（本文は gzip。POSIX・cmd・PowerShell で同じ）。社内の席では既存の `ratchet-hook` の項目と並べる |
| 席の環境変数 `BELLTEAM_RATCHET_URL` | execution が起動時に渡す | **端末側の** `http://127.0.0.1:P/api/seat-mcp/ratchet`（P＝reverse forward の端末側ポート）。コンテナ側のポート（4183）を渡してはならない（Aiterm が書き換えるのは mcp_config の URL だけで、環境変数は書き換えない）。`remote` 経路は `route.url`、`terminal` 経路は Aiterm が持つ P（`forward_status` の `seat_forward_port`。端末の初回起動で未確定なら Aiterm に席の環境へ渡してもらう。担当キロ・エレグ）。P が分からないまま起動した席では、hook は「確認できませんでした」の警告を出す（無出力にしない）。資格情報は既存の `BELLTEAM_MCP_TOKEN` |
| `evaluateRemote({harness, body, botId, sessionName, git})` → `{status, output}`（200・400・413・500。route はそのまま返す。先に Diagram gate を判定する。body は `MAX_BODY`+1 まで読めばよい） | integration（seat listener の route） | 認証は seat MCP と同じ結び付き（main・fork とも）。ルールファイルに rule が無ければ、大きさに関係なく上流を起動せず空を返す。rule がある時の body は 4 MiB まで（超えたら 413）。シェルのコマンドが 65,536 バイト以上の時も 413（「大きすぎる呼び出し」）。hook は本文を削らない（`when: write` は `deny:` のパスに `pattern:` を組み合わせて本文も判定するため、削るとすり抜ける）。非同期に起動し、本体のイベントループを塞がない。何も保存しない |

配布: execution の部品 artifact は `scripts/web_gateway_artifact.py` の `EXECUTION_FILES`（担当モリー）が `integrations/ratchet/bin/bellteam-ratchet-remote.mjs` と `integrations/ratchet/harness-entries.json` を含む（`src/remote-seats.mjs` が静的 import するため）。`bellteam-ratchet-remote.mjs` に別ファイルの import を足す時は、同じ一覧にも足す。

評価の入力: `cwd` は本体の目印 Git フォルダに置き換える。端末の hook が添える `bellteam_git_root`（`cwd` から上へ `.git` を探した場所、無ければ `cwd`）の下を指すファイルパスは、そこからの相対（`/` 区切り）に直す。本体内の席の相対パスの扱いと同じになる。根の外の絶対パスは本体内の席と同じく一致しない。Windows のパスは `\` を `/` にそろえ、ドライブ文字の大文字小文字を区別せずに根と比べる。

### 状態と失敗

| 状態 | 出来事 | 結果 → 次 |
| --- | --- | --- |
| 席が起動済み | `BELLTEAM_RATCHET_URL` も `AITERM_SESSION_ID` も無い（BellTeam の起動ではない利用者の CLI） | 無出力 |
| 同上 | 200、rule に一致 | 上流の拒否・警告を返す（拒否は実行を止める） |
| 同上 | 200、一致なし・rule なし | 無出力 |
| 同上 | 接続できない・URL の P が不明・400・401・5xx・8秒超過 | **実行は止めず**、`[custom-rules-unavailable] 禁止ルールを確認できませんでした` の警告を出す（Antigravity・Grok で表示されるかは実機で確認する）→ 次の呼び出しで再試行（自己回復） |
| 同上 | 413（本体が 4 MiB 超、またはシェルのコマンドが 65,536 バイト以上） | **拒否**（`[custom-rules-too-large]`、分けて実行するよう示す）→ 小さくした呼び出しは判定される。大きさでのすり抜けを防ぐ |
| 本体 | 評価器が異常終了 | 500 → 上の警告 |

守る対象: オーナーが保存した禁止操作。止めない判断の理由: 本体に届かない間は MCP も使えず、全ツールを拒否すると席が復帰の操作もできなくなる（`guards.stopping-is-not-safety`、自己脱出なし）。知らせずに通すことはしない。

### 大きすぎる呼び出し（本体内の席と端末の席で共通）

上流 v0.2.0 は、大きすぎる入力を判定せず、無出力の終了値0で通す。実測（`RATCHET_DEADLINE_SCALE=100`、claude と codex の形）: シェルのコマンドは UTF-8 で 65,536 バイトまで判定し、65,537 バイトから素通し（`ratchet-shell` の `MAX_COMMAND_BYTES`）。標準入力全体は 4,000,000 バイトは判定し、4,200,000 バイトは素通し（`ratchet-hook` の `MAX_STDIN_BYTES` = 4 MiB）。書き込みの本文と codex の `apply_patch` は、65,536 バイトを超えても判定される。

| 条件（`config/user-guidance` が指すファイルに rule がある時だけ） | 本体内の席（ラッパー） | 端末の席（`evaluateRemote`） |
| --- | --- | --- |
| シェルのコマンド（`apply_patch`/`ApplyPatch` を除く `tool_input.command` / `toolInput.command` / `command` / `toolCall.args.CommandLine`）が 65,536 バイト以上 | 拒否 | 413 |
| hook の標準入力（端末の席では body）が 4 MiB 超 | 拒否 | 413 |
| 端末の body を書き換えた後の上流への入力が 4 MiB 超 | — | 413 |
| rule がどのファイルにも無い | 止めない | 200 の空 |
| ルールのファイルが無い以外の理由で読めない | `[custom-rules-unavailable]` の警告 | 500（端末で同じ警告） |

ラッパーの大きさの検査は、上流の評価に進む呼び出しだけに当てる（社内の席の編集・読み取りはその手前で終わる）。上流のバイナリが無い `ratchet-hook/` のミラーでは当てない（本体が判定する）。大きすぎる呼び出しは上流を起動せず、社内の機械ゲートの拒否があれば1つの拒否文に並べる（手順8d）。

上流の既知の上限（ラッパーは検査しない）: 1回の呼び出しで判定するシェルの単純コマンドは 4,096 個まで。4,097 個以上は無出力の終了値0で通る（実測: `a;` の繰り返しの末尾に一致するコマンドを置き、4,096 個は警告、4,097 個は無出力）。

拒否文は既存の `[custom-rules-too-large]` の1文のまま（新しい文言は足さない）。拒否の形は harness ごとの既存の `denyJson`。守る対象: 禁止ルールに当たる操作が、大きさだけですり抜けること。回復: 分けて実行する（小さくした呼び出しは判定される）。公開版プロファイルにも当てる。閾値は上流の境目より1バイト手前（65,536 は上流も判定するが、拒否側にそろえる）。

### harness ごとの登録（5つとも F24 の範囲）

`remoteHooks(harness)` は claude・codex・cursor・grok・antigravity の native の hooks を返す。`BELLTEAM_RATCHET_URL` も `AITERM_SESSION_ID` も無い実行（利用者が同じフォルダで自分の CLI を使う時）は無出力。

| harness | 端末の登録先（`<botDir>/` の下の project 範囲。利用者の全体設定は触らない） | 書く窓口 |
| --- | --- | --- |
| Claude | `<botDir>/.claude/settings.json` | 既存 `core.project.writeClaudeHooks` |
| Codex | `<botDir>/.codex/hooks.json`（Bot フォルダの project 信頼と `trusted_hash` は `codex app-server` で書く） | terminals（担当クラスト）の `core.project.writeHarnessHooks` |
| Cursor | `<botDir>/.cursor/hooks.json` | 同上 |
| Grok | `<botDir>/.grok/hooks/bellteam-ratchet.json` | 同上 |
| Antigravity | `<botDir>/.agents/hooks.json`（`agy acp` の実機発火が条件。読まない場合だけ `~/.gemini/config/hooks.json` の `ratchet` グループ） | 同上 |

Grok は project の `.claude/settings.json` も読むので、1回のツール呼び出しで2回判定されることがある。評価は呼び出しごとに独立で、拒否が重なっても結果は同じ。

呼ぶのは execution（担当キロ）の起動準備。本体の route と `EXECUTION_FILES` は integration・distribution（担当モリー）。route は無効・失効の資格情報に今と同じ 400 `BELLTEAM_SEAT_UNRESOLVED` を返してよく、hook は 400 と 401 を同じに扱う。各 harness の登録は端末実機で発火を確かめるまで完了としない。

## 機能図

```mermaid
flowchart LR
  Rules[rules/bellteam-rules.md v1] --> List[config/user-guidance]
  Custom[state/ratchet-rules/custom-rules.md] --> List
  Port[bin/bellteam-ratchet-rules.mjs get/validate/put] -->|検査後に原子的に置換| Custom
  Settings[設定画面のAPI] -->|bellteam.ratchet-rules.v1| Port
  List -->|RATCHET_CONFIG_DIR| Up[上流 bin/ratchet 無改造]
  Hook[bin/bellteam-ratchet.mjs ラッパー] -->|元のstdinとcwd| Up
  Up -->|ネイティブ警告| Hook
  Up -.->|harness-entries.json| Runtime[runtime 単一書込口]
  Runtime -->|PreToolUse 登録（Antigravity は hooks.json の ratchet グループ、Grok は Claude 登録を読む）| Harness[Claude / Codex / Grok / Cursor / Antigravity]
  Harness -->|hook stdin| Hook
  Hook -->|出力は最大1件（構文/バッククォート拒否または警告）| Harness
  Harness -->|編集/読み取りツールのhook stdin（パス、session_id）| Hook
  Manifests[(リポの docs/architecture/modules/*/module.json・README.md・module.c4)] -->|read-only| Hook
  Ledger[(OSの一時ディレクトリ bellteam-ratchet-reads/session)] <-->|読んだREADMEと module.c4 の id を足す・引く| Hook
  Shown[("state/diagram-gate/sessions/sessionName.json の tasks[].shownModules（書き手は lattice）")] -->|read-only| Hook
  Transcript[(Claudeの会話記録 transcript_path)] -->|read-only 補助| Hook
  Hook -->|持ち主の図が未読、または持ち主なしのコードは deny| Harness
  Hook -->|main/master宛て・force の push、PR一覧未確認の出荷は deny（ローカルの .git/HEAD と台帳だけで判定、通信なし）| Harness
  Hook --> |CI・リリースの前景待ち（watch、sleep の繰り返し、sleep 後の gh 照会）は deny。通信なし| Harness
  Hook --> |gh pr create と MCP create_pull_request: testgate verify-tree（ローカル。merge で未起動のチェックがある時は --tree で PR head を照合）| TG[(shared/tools/testgate/current)]
  Hook --> |gh pr merge / gh api .../merge / MCP merge_pull_request の直前だけ: gh pr view（3秒、失敗は拒否）。緑でないチェックがある時だけ gh api graphql をもう1回（3秒）。通信はこれだけ| GH[(GitHub)]
  Lock[("<BELLTEAM_ROOT>/state/bug-cause-locks/<botId>.json（書き手はサーバー UID 1001 の Lattice 側 src/lattice）")] -->|read-only、通信なし| Hook
  Hook --> |kind:bug の原因未記録の席は製品コードの編集を deny（読み・調査・試験・文書は通す）| Harness
  SeatFs[gemini-web SeatFs.bash] -.->|commandIssue / prCommandIssue / diagramIssue を呼ぶ| Hook
```

## データフロー（1回の呼び出し）

1. harness が登録された hook コマンド `node <current>/bin/bellteam-ratchet.mjs hook <h>` を実行し、PreToolUse の JSON（ツール、入力、cwd）を標準入力へ渡す。
2. ラッパーは元のバイト列と作業場所をそのまま上流 `bin/ratchet hook PreToolUse --harness <h>` へ渡す。固定の環境変数は `RATCHET_CONFIG_DIR=<current>/config`（公式の opt-in 一覧）と `XDG_STATE_HOME=/dev/null`（状態を書かせない）。ツール入力は書き換えない。
3. 上流が何か返したら（警告でも判定でも）そのまま返し、何も足さない。Cursor の何もない許可（`{"permission":"allow"}` だけ）は無警告として扱う。
4. 上流が無警告の時だけ、ラッパーが同じコマンド全体を調べる。まず壊れたシェル構文（`bash -n` 終了値2: 閉じ忘れた引用符や `$(...)` 等）または単一引用符・引用付きヒアドキュメント外の未エスケープのバッククォートコマンド置換（`` `...` ``）があれば、無人席での対話許可ダイアログ停止や意図しないコマンド実行を防ぐため、専用ツール・単一引用符・`xargs` への書き直し手順を添えて各ハーネスの PreToolUse 拒否形式で即時ブロックする。それに該当しない場合のみ、`for/while/until` のループが明らかに外部の照会と10秒以上の `sleep` を同じループ内に持つ場合に警告を1件足す。外部の照会: `npm view|info|show`、`pnpm view|info`、`yarn info`、`pip index`、`docker manifest|pull`、`gh run|pr|release|api|workflow`、公開ホスト名（ドットを含み、`localhost`・私的アドレス・`.local`/`.internal`/`.svc` 等でない）への `curl`/`wget`。宛先が曖昧（URL無し、変数、ドット無しのホスト名、私的名・アドレス）なら警告しない。`sh -c` は1段展開し、`echo`/`printf`/`grep`/コミットメッセージの文章は無視する。ネットワーク照会はしない。
5. 出力は最大1件。警告は既存の形のまま: Claude/Codex は `systemMessage`、Cursor は `permission: allow` + `user_message`（ツール呼び出しは止まらない）。手順4の構文/バッククォート拒否だけ、ラッパー自身が各ハーネスの PreToolUse 拒否形で出す: Claude/Codex/Grok は `hookSpecificOutput.permissionDecision: deny` + 理由、Cursor は `permission: deny` + `user_message`/`agent_message`、Antigravity は `{decision: deny, reason}`。理由の文は `[shell-syntax-or-backtick]` で、書き直し手順を含む。判定は `bash -n`（1秒で打ち切り、`bash` が無い・時間切れ・終了値2以外は拒否しない）と引用符を追う走査で、ツール名が `powershell`/`pwsh`/`cmd` の時は見ない。
6. Antigravity（`~/.gemini/config/hooks.json` の `ratchet` グループ、`PreToolUse`、matcher `run_command`）も同じラッパーを `hook antigravity` で呼ぶ（入力は `toolCall.args.CommandLine`、拒否は上流の `{decision, reason}` をそのまま返す）。Grok は専用の登録を持たない: Grok は `~/.claude/settings.json` の Claude 登録（matcher `Bash`）を読んで同じラッパーを `hook claude` で呼び、シェルのツール名 `run_terminal_command` は上流の Claude 用が知らないので、ラッパーが `Bash` に直してから上流へ渡す。いずれも同じルールファイルを使う。
7. 図先行の検査（編集系のツール。上流には渡さない）: ラッパーは入力の正規化後、ツール名が編集系なら自分だけで判定し、読み取り系・シェル系なら「読んだ記録」を足すだけにする。実機で取った入力の形（2026-12-13、codex 0.177.3 / cursor-agent 2026.12.10 / agy 1.5.30 / grok）: Claude `tool_name`＝Edit/Write/MultiEdit/NotebookEdit・Read、`tool_input.file_path`、`session_id`、`transcript_path`。Grok（Claude 登録を読む）`tool_name`＝search_replace/write（`file_path`）・read_file（`target_file`）、`session_id`。Codex `tool_name`＝apply_patch（`tool_input.command` に `*** Update File: <cwdからの相対パス>` 等の見出し）、読みはシェルの `Bash`（`cat ...`）、`session_id`。Cursor `tool_name`＝Write・Read（`file_path`）、`session_id`/`conversation_id`（`transcript_path` は null のことがある）。Antigravity `toolCall.name`＝edit_file/read_file ほか、`toolCall.args.Path`、`conversationId`。(a) 編集先の絶対パス（POSIX、または Windows の `^[A-Za-z]:[/\\]`。Windows は `path.win32`、相対パスは `cwd` からつなぐ）から親を上へたどり、`docs/architecture/modules/` を持つ最初のディレクトリをリポの根とする（無ければ通す＝BellTeam以外）。(b) 根からの相対パスが `docs/architecture/modules/` 配下、またはコード拡張子（`.mjs .cjs .js .jsx .ts .tsx .py .go .rs .java .kt .swift .sh .cs .c .h .cpp .rb .php .dart .sql`）でなければ通す。(c) 各 `module.json` の `source`/`parentSource`（完全一致またはディレクトリ前置）が持ち主を決める。持ち主なしのコードは deny（回復: `source` へ足す。`module.json` は対象外）。(d) 持ち主の図を読んだ記録が無ければ deny（回復: 拒否文が名指すファイルを読んでから再実行。下の「読んだ図」）。読んだ記録: OS の一時ディレクトリの `bellteam-ratchet-reads/<session_id>` に、hook 呼び出しの入力（読み取りツールの引数、シェルのコマンド、そのファイルそのものへの編集先）が `docs/architecture/modules/<id>/README.md` に触れていたら `<id>`、`…/module.c4` に触れていたら `c4:<id>` を1行足す（`\` と `/` は同一視、大文字小文字は区別しない）。コードの本文に README のパスを書いても記録されない。Claude は `transcript_path` の中の Read/Edit/Write 行も同じ意味で認める（Read の hook が未登録の古い席が詰まらないため）。`session_id` も読める `transcript_path` も無い入力は判定できないので通す。

   読んだ図（`[diagram-first]` が認めるもの）: README を読んでいれば、どの部品でも通る。図面管理の仕組み（[diagrams](../diagrams/README.md)）へ移行を終えた部品は、`module.c4` を読んだ記録か、持っている工程の `todo start` がその部品の図を表示した記録でも通る。移行前の部品は、これまでと同じく README だけ。「移行を終えた」は図面の道具を使わずに次の全部で決める: `module.c4` があり、`unclassified` の接続が無く、`module.json` に `stateful` が無く（状態遷移表が残っていない）、README に mermaid の図が無い。表示の記録は `state/diagram-gate/sessions/<sessionName>.json` の `tasks[].shownModules`（全文を表示した部品の id の配列。書き手は lattice で、関所の対象リポジトリの一覧が空でも書く）。項目が無い・ファイルが無い・他の席のものなら、読んだ記録だけで判定する。

| 部品の状態 | 読んだ記録 | 結果 -> 次 |
| --- | --- | --- |
| 移行前または移行済み | README | 通す |
| 移行済み | `module.c4` か `todo start` の表示 | 通す |
| 移行前 | `module.c4` か表示だけ | 拒否（README を名指し） -> README を読んで再実行 |
| 移行済み | 無し | 拒否（`module.c4` を名指し） -> 読んで再実行 |

   別の端末の席と gemini-web の席は、表示の記録を見ない（端末には state が無く、gemini-web は読んだ記録だけを渡す）。`module.c4` を読めば通る。

8. 機械ゲート（シェルのコマンド。通信も AI も使わず、コマンドの文字列とローカルのファイルだけで決める。`commandIssue(command, cwd, prListSeen, io)` を公開し、`diagramIssue` と同じ契約で他の席（gemini-web の `SeatFs.bash`）からも呼べる）。引用文・`echo`/`grep`/コミットメッセージの文章は見ず、`sh -c` は展開し、`;` `&&` `||` `|` 改行で区切って、`cd` を追う。拒否の理由は `[no-direct-push-main]` と `[release-pr-sweep]`。(a) `[no-direct-push-main]`: `git push`（`-C <dir>`・`-c` 付きも）で、`--force`・`-f`・`--force-with-lease`・`--force-if-includes`、`+refspec` があれば拒否。refspec の送り先が `main`/`master`（`HEAD:main`、`refs/heads/main`、`:main` を含む）でも拒否。refspec が無い（`git push`、`git push origin`、`git push -u origin`）または `HEAD` の時は、cwd から上へ `.git` を探し（worktree の `.git` ファイルは `gitdir:` をたどる）、`HEAD` が `refs/heads/main|master` なら拒否する。detached や `.git` なしは通す。回復: 作業ブランチへ push して `gh pr create`。(b) `[release-pr-sweep]`: 席のセッション台帳（手順7と同じ `bellteam-ratchet.mjs` の台帳）に、`gh pr list` を実行したコマンドを `gh-pr-list` として足す。`gh release create`、`npm publish`、リリースタグの push（`--tags`、`v<数字>.<数字>…` の refspec、`tag v…`）は、台帳に `gh-pr-list` が無い時だけ拒否する。回復: `gh pr list --state open` で未マージ PR と CI を確かめてから再実行（実行後は、意図して残す WIP の PR があっても通る）。`session_id` が無い入力は判定できないので通す。上流が警告だけ返した時もゲートの拒否が勝ち、上流の拒否はそのまま残す。
8a. CI・リリースの前景待ちゲート（`commandIssue` 内、通信なし、`[ci-wait-in-seat]`、全ハーネスと `ratchet-hook/` で deny）。次の4形を拒否する: (1) `gh run|workflow watch`、`gh run|pr|release|workflow … --watch`（`--watch=false` は通す）、(2) 行頭の `watch … gh|curl`、(3) `for/while/until` ＋ 10秒以上の `sleep` ＋ 外部照会のループ（従来の `pollLoop`。警告から deny に格上げ）、(4) 5秒以上の `sleep` の後に続く `gh pr|run|workflow|release checks|view|list|status|diff`（`&&`・`;` 区切り）。単発の `gh pr checks 123`・`gh run view`・`gh run list` と、sleep の後が gh でないもの（`sleep 5 && npm test`）は通す。回復: `start_process_wait`（`command="gh run watch <id> --exit-status"`、`checkAfterMinutes`、`connect`。着手済みなら `todo retract`）へ待ちを渡してターンを終える。`set_schedule` は数時間〜数日の再起動をまたぐ確認と固定の時刻だけに使い、当て推量の遅延の `kind="once"` は使わない。守る対象: 席が外部イベントの終了まで止まり、返信が届かなくなること。上流が警告だけ返しても、このゲートの拒否が勝つ。
8b. PR ゲート（`prCommandIssue(command, cwd, io)` と `mcpPrIssue(tool, args, cwd, io)` を公開。testgate が入っている席だけで働き、無い機械（オーナーの手元など）では何もしない）。(1) `gh pr create`・MCP `create_pull_request`: `node <shared/tools>/testgate/current/bin/testgate.mjs verify-tree --cwd <dir>` を呼び（ローカルのみ、8秒）、終了値1で `ok:false` なら `[pr-create-test-evidence]` で拒否（理由を添え、回復は `testgate run -- <テスト>` で同じツリーを通してから再実行）。`tree_id_unresolvable`（git の外）、タイムアウト、異常終了は判定できないので通す。**Draft は検査しない**: `gh pr create --draft`・`-d`・`--draft=true` と MCP `create_pull_request` の `draft: true` は verify-tree を呼ばずに通す（OS をまたぐ CI を Draft で先に流すため。Draft はマージできないので、守る対象は下の (2) が持つ）。(2) `gh pr merge`・`gh api …/pulls/N/merge`（GET 以外）・MCP `merge_pull_request`: `gh pr view … --json statusCheckRollup,createdAt,commits,isDraft,url,headRefOid` を1回だけ実行し（3秒）、PR が Draft（`isDraft` が true）なら、チェックを見る前に `[pr-merge-draft]` で拒否する（回復: `gh pr ready` で Draft を外し、CI が緑になってから再実行）。それ以外は全チェックが緑（CheckRun は COMPLETED かつ SUCCESS/NEUTRAL/SKIPPED、StatusContext は SUCCESS）でなければ `[pr-merge-green-ci]` で拒否する。ただし緑でない理由が「GitHub がジョブを起動しなかった」だけの時は、下の「ローカルCIでのマージ」で通す。読めない・3秒超過・gh なしは拒否（失敗は拒否側）。チェックが0件で PR か最新コミットが15秒未満なら、まだ登録されていない競合として拒否する。`gh pr merge --auto`（チェック待ちを GitHub に任せる）は通す。回復: `start_process_wait` で緑を待ってターンを終える。**このマージ確認だけが通信を使う例外**: 他のゲートは通信なしのまま、「明示的な外部通信コマンド（merge）の直前」に限り、CI の状態は GitHub にしか無いので読む（通常は1回。緑でないチェックがある時だけ、もう1回）。MCP の `create_pull_request` は hook の cwd のツリーを検査する（呼び出しの owner/repo が別クローンなら見ない）。MCP の登録 matcher は Claude と Codex の `mcp__*_pull_request` だけ（Cursor・Antigravity の MCP ツール名は実機未確認で、入れない）。
8c. バグ原因ロック（`bugLockIssue(file, io)` と `bugLockCommandIssue(command, io)` を公開。通信なし、`[bug-cause-lock]`。守る対象: 原因を一次根拠で特定する前の症状だけの修正（共通規範 completion.root-cause）。回復は下の1コマンドで、同じターンで解ける）。Lattice 0.130.0 は `kind: "bug"` の工程を `todo start` した時、原因が未記録なら席のロック台帳に足し、`lattice todo cause --plan <P> --task <T> --cause "<上流の仕組みと一次根拠>"`（緊急時は `--mitigation "<止血>" --followup "<plan/task>"`）で外し、`todo done`/`retract` と `session-context` で同期する。台帳は `<BELLTEAM_PROJECT の2つ上>/state/bug-cause-locks/<botId>.json`（例: `/srv/bellteam/bots/bot-x` なら `/srv/bellteam/state/bug-cause-locks/bot-x.json`。`bots/<botId>` は UID 1000 の持ち物で、書き手のサーバー（UID 1001）が書けず、席（UID 1000）に消されるため、`state/` 側に置く。ディレクトリ 0711・ファイル 0644 で、席の hook も gemini-web も読め、席は書き換えられない）の `{schema:"bellteam.bug-cause-lock.v1", botId, locks:[{project, plan, task}]}`。**書き手は Lattice 側（Flora の `src/lattice/`）だけ、Ratchet は読むだけ**で通信しない。ロックが有効なのは、schema が合い、`botId` がファイル名と `BELLTEAM_PROJECT` の末尾名の両方と等しく、`locks` が空でない時だけ。ファイルなし・壊れている・他の席のもの・`BELLTEAM_PROJECT` なしは「ロックなし」として通す（リモート席は台帳が共有されず、ロックなし。ガードにしない）。ロック中は、製品コード（拡張子は `diagram-first` と同じ一覧で、`docs/`・`test/`・`tests/`・`__tests__/`・`*.test.*`・`*.spec.*` を除く）への `Edit`/`Write`/`MultiEdit`/`NotebookEdit`/`apply_patch` を拒否し、シェルは `>`/`>>` の送り先・`tee`・`sed -i`・`perl -pi` の対象が製品コードなら拒否する。読み、調査・実行コマンド、試験、文書（`*.md` など）は通す。`git apply`・`patch`・スクリプト経由の書き込みは見ない（上限）。拒否文はロック中の plan/task と、上の `lattice todo cause` コマンドをそのまま書く（`bellteam` MCP の `lattice` 経由）。
8d. 拒否理由の一括返却（`denyAll(reasons)`、通信なし、ゲートは1つも緩めない）。1回の呼び出しで今失敗している拒否理由が複数あれば、最初の1件で止めず、全件を1つの拒否文に改行区切りで並べる。対象は、(1) `Edit`/`Write`/`MultiEdit`/`NotebookEdit`/`apply_patch`: 全対象ファイルの `[bug-cause-lock]`（1件）と `[diagram-first]`（ファイルごと、同文は1件）、(2) シェル: `commandIssue`・`bugLockCommandIssue`・`prCommandIssue` の3つ、(3) gemini-web の `SeatFs`（`write_file`/`edit_file`/`bash` の書き込み先）。理由が1件ならこれまでと同じ文面で、判定条件・拒否文・回復手順は変えない。ネイティブ（上流）の拒否はそのまま通す。守る対象は変えず、直す→再試行→次の拒否という往復（冷えた状態の編集で5回）を、拒否が全部見える1回に縮める（5→4）。
9. 上流が使えない時は上流の出力なしとして扱い、ラッパーの判定を出す。バイナリなし（`ENOENT`。ELF の無い `ratchet-hook/` のミラー）は無出力で、通常コマンドはそのまま実行される。それ以外の失敗（4秒超過、シグナル終了、終了値0以外、起動失敗）は、ラッパーの拒否が無ければ、実行を止めずに既存の `[custom-rules-unavailable]` の警告を1件出す（形は harness ごと: Claude/Codex/Grok は `systemMessage`、Cursor は `permission: allow` + `user_message`、Antigravity は `decision: allow` + `reason`。公開版にも当てる）。大きすぎる呼び出しは上の「大きすぎる呼び出し」の拒否が先。上流の状態は保存しない（保存するのは手順7の読んだ記録だけ）。

### ローカルCIでのマージ（`[pr-merge-green-ci]` の出口）

オーナー裁定（2026-12-26）: GitHub Actions が料金の上限でジョブを起動できない時は、ローカルマシンの CI でマージする。守る対象は変えない（試験を通していないコードを main に入れない）。GitHub の試験が実際に走って落ちた時と、実行中・順番待ちの時は、これまでどおり拒否する。

```mermaid
flowchart TD
  M[gh pr merge / gh api merge / merge_pull_request] --> V[gh pr view]
  V -->|読めない| D[拒否]
  V -->|Draft| D
  V -->|全チェック緑| OK[通す]
  V -->|緑でないチェックあり| Q[gh api graphql: head のツリーと各チェックの annotation]
  Q -->|読めない・ページ残り・head 不一致| D
  Q -->|緑でないものに、起動した失敗・実行中・StatusContext が1つでもある| D
  Q -->|緑でないものが全部「起動していない」| T[testgate verify-tree --tree head のツリー]
  T -->|記録あり| OK
  T -->|記録なし・判定不能| E[拒否: head を testgate run で試験するよう案内]
```

| 状態（`gh pr view` の後） | 出来事 | 次 |
| --- | --- | --- |
| 緑でない | 全部が「起動していない」＋ head のツリーの合格記録あり | 通す |
| 緑でない | 全部が「起動していない」＋記録なし | 拒否。head を取り出して `testgate run -- <全テスト>` を通し、同じ merge を再実行する（出口） |
| 緑でない | 起動した失敗・実行中・順番待ち・StatusContext の非成功が混じる | 拒否。直して push するか、緑を待つ（出口は従来どおり） |
| 緑でない | 2回目の読み取りが失敗・3秒超過 | 拒否。同じ merge の再実行で読み直す |

- **「起動していない」**: CheckRun が COMPLETED で緑でなく、`annotationLevel` が `FAILURE` の annotation が1件以上あり、その全部の message が `The job was not started because` で始まる。`NOTICE`・`WARNING` は判定に使わない（実物: kitepon/kiterecall PR #1 の macOS の job は、料金の `FAILURE` と混雑案内の `NOTICE` を同時に持つ）。走って落ちた job は終了値やタイムアウトの `FAILURE` annotation を持つので通らない（料金の上限の実物: kitepon/kitetab PR #11 の `changes`。後続の job は SKIPPED で、従来から緑扱い）。
- **時間**: `gh pr view`・GraphQL・`verify-tree` は各3秒まで（hook の10秒の中に収める）。`verify-tree` は終了値0かつ `ok:true` の時だけ合格で、判定不能は拒否。
- **読み取り**: 1回の GraphQL で `headRefOid`、head commit の `oid`・`tree.oid`、`statusCheckRollup.contexts(first:100)`（CheckRun の annotations、`hasNextPage`）を取る。owner/repo/番号は `gh pr view` の `url` から作る（番号・URL・ブランチ指定のどれでも同じ）。
- **合格記録**: `testgate verify-tree --tree <tree.oid>`（席の `~/.local/state/testgate/log.jsonl`）。合格の基準は PR 作成ゲートと同じ。手元の作業木ではなく head commit のツリーと照合するので、別の commit の合格では通らない。
- **限界**: 見えるのはマージするマシンの記録だけで、記録の末尾2000行まで。複数 OS で通したかは判定しない（どの OS で通すかは、その製品の担当の責任）。GitHub が料金以外の理由で起動しなかった場合も同じ扱い。

## Diagram gate (`[diagram-gate]`)

Contract: `no code without the diagrams of its goal` (sections 5, 7, 9 P4/P6). Ratchet only reads; the lattice module writes the two files, the BellTeam host writes the list. Code: `diagramGate` in `bin/bellteam-ratchet-remote.mjs` (shared by the wrapper and `evaluateRemote`, so the execution artifact needs no new file). It runs in both profiles; with no list it is silent.

```mermaid
flowchart LR
  H[harness PreToolUse] --> W[wrapper bellteam-ratchet.mjs]
  T[remote terminal hook node -e] -->|hook stdin + header X-Bellteam-Ratchet-Git| I[seat-mcp ratchet route]
  I -->|evaluateRemote: botId, sessionName, git| G[diagramGate]
  W --> G
  C[(state/diagram-gate/config.json)] -->|read| G
  S[(state/diagram-gate/sessions/sessionName.json)] -->|read| G
  G -->|locked sessions only: .git origin, local git diff| R[(seat clone)]
  M[(docs/architecture/modules module.json)] -->|owner of the file| G
  G -->|deny, or warnOnly warning| H
```

State directory: `<BELLTEAM_ROOT, else two above BELLTEAM_PROJECT>/state/diagram-gate`. Seat: `sessionName` = `AITERM_SESSION_ID`, `botId` = last part of `BELLTEAM_PROJECT` (remote: the credential binding). No session name (the user's own CLI) = silent.

### Data flow of one call

1. Read `config.json`. Missing or empty, or `listedRepos` empty: nothing.
2. Read the session entry. Any task with `recorded: true`: open, nothing more runs (no git process for open sessions).
3. Find what the call writes, then keep it only if it is a code file (not a diagram file, `*.md` or `*.c4`) of a listed repository. `*.c4` is the diagram itself, so refusing it for lack of diagrams would be circular. `*.machine.json` stays judged: running code loads it, so changing it changes behaviour.

| Place | Writes | Repository |
| --- | --- | --- |
| edit tools, `apply_patch` | the edited paths | `git -C <nearest existing folder>` (`rev-parse --show-cdup`, `config --get remote.origin.url`, 2 s each) -> `owner/repo` on github.com |
| shell redirect, `tee`, `sed -i`, `perl -pi` | the targets, following `cd`; quoted `>` and heredoc bodies are text | same, per target |
| `git commit` | staged files; with `-a` also modified ones; named paths; paths of an earlier `git add` in the same command | the `cd`/`-C` directory |
| `patch_files`, `push_files`, `create_or_update_file`, `delete_file` | `path`, `files[].path`, `changes[].path`; none readable = code | `repo: "owner/name"`, or `owner` + `repo` |
| `gh pr create`, MCP `create_pull_request` (drafts too) | `git diff --name-only <base>...<head>`. Base: `-B` or argument `base` (`origin/<base>` first), else `origin/HEAD`, `origin/main`, `origin/master`. Head: `-H` without `<owner>:`, else `HEAD` | `-R`/arguments, else the directory |

One parser (`gateWrites`, self-contained) reads the call on the server and on a terminal. The command is split outside quotes; heredoc bodies are text.

4. Refuse (or warn with `warnOnly: true`). One text: the file, the module that owns it (`module.json`, compared by `botId`), whether a held task is branched, and one command. The refusal joins the other refusals (`denyAll`); a refusal beats a warning, on edit tools too.

| Session and held tasks | Command named |
| --- | --- |
| a fork or helper session (name is not `<botId>`, `<botId>-<1st or 2nd>-<id>` or `...-clone-<12hex>`) | none: write from the main or clone session that holds the task |
| no task held | `todo start` |
| a held task branched | `todo diagrams need` |
| not branched, another Bot owns the module | `todo diagrams need`, noting that `set` works when the goal's audited diagrams are already on origin |
| otherwise, also when no module is known | `todo diagrams set` |

The session name must match `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` before it names a file; otherwise the call is treated as not from a seat.

Warning form (the model must see it): Claude, Codex and Grok `hookSpecificOutput: {hookEventName: "PreToolUse", additionalContext}` plus `systemMessage`, never `permissionDecision` (`allow` would skip the permission prompt); Cursor `permission: allow` + `user_message`/`agent_message`; Antigravity `decision: allow` + `reason`.

MCP matchers for the four write tools are added to the Claude and Codex entries (Cursor and Antigravity MCP names are unverified, as for the PR gate).

### Remote terminals

The Body cannot see the terminal's repository. The terminal hook runs the same parser and adds the header `X-Bellteam-Ratchet-Git`: `{origin, root, stagedCode, branchCode}`. `origin`/`root` come from the first write that is not a diagram file and whose folder has an origin (edited path, shell write target, then the directory of `git commit` / `gh pr create`), so a diagram file or `/tmp` file listed first, or `cwd` above the clone, hides nothing. Credentials in the URL are removed. The command travels gzip-compressed to stay under the Windows `cmd` line limit. The route calls `evaluateRemote({harness, body, botId, sessionName, git})` (`git` = the raw header string, parsed here; names agreed with Molly, `molly/ratchet-binding` @ `2eee2a4c`). The gate is judged before the "no custom rules" early answer. The mirrored wrapper on a terminal finds no state directory there and stays silent.

### State x event

```mermaid
stateDiagram-v2
  [*] --> locked: repository listed, no entry, no task or no recorded set
  locked --> locked: code write refused (warnOnly passes with a warning)
  locked --> open: todo start / diagrams set / diagrams need
  open --> open: any write passes
  open --> locked: the recorded task ends
```

| Session state | Event | Result -> next |
| --- | --- | --- |
| list missing or empty | any write | silent |
| list or entry exists but is unreadable, not JSON, or of another schema or seat | code write | passes with a warning (stderr log too) -> re-read at the next call |
| locked (no entry, no task, or no recorded set) | code write in a listed repository | refused (`warnOnly`: passes with the warning) -> `todo start` / `diagrams set` / `diagrams need` |
| locked | diagram file (`*.md`, `*.c4`), read, other folder, unlisted repository | silent |
| open | any write | silent |
| any | git, origin or diff cannot be read | that call is not judged, passes |
| any | seat or Body restart | nothing kept in Ratchet; next call re-reads the files |

Protects: the Owner's order (no code without the diagrams of its goal). Self-exit: the three commands above, none needs the Owner; taking the repository off the list ends it.

Known limits: a commit made inside a script the hook cannot see; a remote body over 4 MiB with no custom rules is not judged by the gate and gets no answer from it (the commit still is judged); a remote call is judged against the one repository in the header; a remote refusal cannot name the module.

## Restriction rule reminder (`[restriction-rule]`)

In-house only. The rule on restrictions (`RESTRICTION_RULE` in `bin/bellteam-ratchet-remote.mjs`) is shown to the model once per session, the first time code is written (edit tools, `apply_patch`, shell write to a code file, file-writing MCP tools) or `diagram-first` / the diagram gate answers. It never refuses: a refused call carries the text inside its refusal reason, a passing call gets the warning form of the diagram gate. "Shown" is one line in the read ledger; without a session id, or when the ledger cannot be written, nothing is shown.

| Event | Result -> next |
| --- | --- |
| not shown, first code write or diagram answer | text added to the answer -> shown |
| shown, anything | answer unchanged |
| not shown, other call / ledger not writable / no session id | answer unchanged -> not shown |

| Seat | Who shows it | Ledger |
| --- | --- | --- |
| container, or a terminal without `BELLTEAM_RATCHET_URL` | the wrapper (not with `BELLTEAM_RATCHET_PROFILE=public`) | `<tmp>/bellteam-ratchet-reads` |
| terminal with `BELLTEAM_RATCHET_URL` | `evaluateRemote` on the Body; the mirrored wrapper stays silent | `<tmp>/bellteam-ratchet-reads-body` (the server is another user) |

`evaluateRemote` shows it only where `shared/tools/ratchet/current/harness-entries.json` exists (in-house install).

## ルール（助言は警告、`ci-wait-in-seat`・`pr-create-test-evidence`・`pr-merge-green-ci` は拒否、`no-abx-receive-in-seat`・`no-ci-watch-in-seat` とラッパーの `shell-syntax-or-backtick`・`diagram-first` だけ拒否）

no-direct-push-main（ラッパーの止める判定。守る対象: 共有ブランチ `main`/`master` の履歴と、ブランチ保護が使えない Private リポでの直 push。手順8(a)。回復: 作業ブランチ → `gh pr create`）、release-pr-sweep（ラッパーの止める判定。守る対象: 出荷時に緑の PR を置き去りにすること。手順8(b)。回復: `gh pr list --state open` を実行して再試行）。

ci-wait-in-seat・pr-create-test-evidence・pr-merge-green-ci・bug-cause-lock（ラッパーの止める判定。守る対象と回復は手順8a・8b）。

diagram-first（ラッパーの止める判定。守る対象: 図のないコード変更（共通規範 diagrams）。持ち主の図が未読（README、移行済みの部品は `module.c4` か `todo start` の表示でもよい）、または持ち主なしのコードへの `Edit`/`Write` を拒否し、回復は拒否文が名指す図を `Read`／`source` へ登録、のどちらか。文書・設定は止めない）。

shell-syntax-or-backtick（ラッパーの止める判定。守る対象: 無人席が対話の許可ダイアログで止まること、意図しないコマンド実行。壊れたシェル構文と、単一引用符・引用付きヒアドキュメント外の未エスケープのバッククォート置換を拒否し、回復は引用符/括弧を直す、リテラルは単一引用符かエスケープ、専用の検索/ファイルツールか `xargs` を使う、のいずれか。直したコマンドは次の呼び出しでそのまま通る）。

no-abx-receive-in-seat（止めるルール。守る対象: 席の停止と返信の消失。`approval-box-receive.mjs` の起動を拒否し、回復は `request_decision` → Owner へ通知 → ターンを終える。読むだけの操作は通る）、no-ci-watch-in-seat（止めるルール。Owner の規範 `waiting.no-watch-blocking` の機械的な実施。守る対象: 席の停止と返信の消失。コマンド先頭（`nohup`・`bash -c`・`-R repo` 付きも）の `gh run watch`、`gh workflow watch`、`gh run|pr|release|workflow … --watch` を拒否し、回復は `set_schedule`（一回きりの確認コマンドか待つ工程へ接続）→ ターンを終える。`--watch=false`、`gh pr checks 9`、引用文中の文字列は通る。複合コマンドは上流が単純コマンドごとに見るので `cd x && gh run watch` や `while …; do gh run watch; done` も拒否される）、wait-ci-in-foreground（警告のまま。`watch gh|curl` の形。`set_schedule` か自分のCLIセッションへ誘導）、no-sudo-git-in-user-repo、no-recursive-chown、no-os-package-install。止めるルールを足す時は、守る対象と回復手順を先に示す。

## 上流の制限（初回の範囲）

- **リモート席への配布**: 追加ルール（禁止ルール）は本体が評価する（「別の端末の席の追加ルール」）。社内の席の図先行・構文拒否などのローカルのゲートは、従来どおり `shared/tools/ratchet-hook/`（`install.sh` が作る、ELF もシンボリックリンクも無い軽いコピー）をミラーして動かす。組込みルールの上流評価は、リモート席では働かない。
- **図先行の検査の範囲**: 5ハーネス（Claude、Grok、Codex、Cursor、Antigravity）× 3 OS（Linux、macOS、Windows）。登録の matcher は `harness-entries.json`（Claude 登録に Grok のネイティブ名 `read_file|search_replace|write` を足し、Codex は `apply_patch`、Cursor は `Read|Write|Edit|StrReplace|Delete|MultiEdit|NotebookEdit`、Antigravity は読み・書きのツール名一覧）。実機で拒否と回復（README を読んで再実行して成功）まで確かめたのは Codex・Cursor・Antigravity・Grok。Claude は同じ拒否形を Codex・Grok で確認済みで、この環境の Claude CLI は認証切れのため実機の再現はできなかった。実機で入力を見ていない編集ツール名（Antigravity の `write_file`・`write_to_file`・`replace_file_content` 等、Cursor の `StrReplace`・`Delete`、Grok の `write` 以外）は、上流 Ratchet 0.2.0 が `ratchet sync` で登録する matcher の名前と引数名（`Path`・`TargetFile`・`file_path`・`target_file`・`path`）に従う。Windows と macOS の実機は無く、Windows は偽の Windows ツリー（`C:\\...`）の試験、一時ディレクトリは `os.tmpdir()` で確かめた。持ち主は `module.json` の `source` だけを見るので、図の内容の正しさは検査しない（それは完了時の図確認）。拒否の理由は `[diagram-first]`。

- **Git外の作業場**: 上流の標準ルール（`gh run watch` 等、sudo git、再帰 chown、OSパッケージ導入）はGit外では評価されない。ラッパーのループ警告はGitの内外を問わず働く。
- **ループ形の待機**: 上流 v0.2.0 は単純コマンドを1つずつ照合し、同じ行のコマンドを結ぶルール項目が無い。そのためループ全体の検出は BellTeam 側のラッパーが持つ（上の手順4）。文字列の目安で、シェルの解析ではない。見えないもの: `sleep $n` のような変数、呼ばれたスクリプトや関数の中の照会、複数回のツール呼び出しに分かれたループ。宛先が曖昧な待ち（社内サービス名など）は警告しない。
- **保存されるもの**: 上流 v0.2.0 は、該当した呼び出しのコマンド先頭512バイトを状態ディレクトリ（`$XDG_STATE_HOME/ratchet/…`）の `events.jsonl` へ書く。止める専用の設定は無い。登録コマンドは標準の `XDG_STATE_HOME=/dev/null` を渡し、状態ディレクトリを作れないようにしている。上流は記録の失敗で判定を変えない（ソースの明記: logging never changes a decision）ので、警告は出てコマンドはどこにも残らない。試験が目印付きコマンドで3 harness × 4回、警告と非保存を確認する。上流を更新する時は、この試験を通すこと。副作用: 同一セッション内の再警告の段階上げ等、状態を使う機能は働かない（警告のみなので影響なし）。
- **対応アーキテクチャ**: Linux x86_64 と aarch64。`VERSION` に両方のリリースsha256と展開後バイナリのsha256を固定し、`install.sh` が `uname -m` で選ぶ。
- **助言の長さ**: 助言は `say` の1文だけが表示される。
- **Antigravity**: 上流には警告の出力経路が無い（`systemMessage` は捨てる）ため、助言だけのルール（`wait-ci-in-foreground`、sudo git など）は Antigravity では表示されない。ループ警告はラッパーが `systemMessage` で出すが、`agy acp` が表示するかは未確認。拒否ルールは `{decision: deny, reason}` で効く（`agy acp` 1.5.25 で `PreToolUse` が `run_command` で発火し `decision` が使えることをエレグが実機確認、`UserPromptSubmit` は発火しない）。上流ルールの助言はこの経路に載せていない。`[custom-rules-unavailable]` の警告（ラッパーと端末の席）は `{decision: allow, reason}` で出すが、`agy acp` が表示するかは実機で未確認。
- **Grok**: Grok 1.0.89 は `~/.claude/settings.json` の `PreToolUse` を実機で発火し、`tool_name: run_terminal_command` と `tool_input.command` を渡す（Claude 形と Grok 形の両方のキー）。Cursor の `~/.cursor/hooks.json` は Cursor 自身の書き方では走らないので二重にならない。

## 導入と更新

`integrations/ratchet/install.sh <tools-root>/ratchet <版名>` が、`<tools-root>/ratchet-hook/`（上の軽いコピー）も同時に置き直し、`VERSION` に固定した上流（リリースのsha256）を取得して版別ディレクトリへ置き、`current` を移す。上流の更新は `VERSION` の版とsha256を替えるだけ。試験は `integrations/ratchet/install.sh --in-tree` の後に `node --test test/ratchet-evaluator.test.mjs`。
