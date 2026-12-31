# 利用者が入れたAI CLIの置き場と、公式インストーラーの実行（a451、2026-11-19）

責任者：モリー（runtime）。利用設定（使う側・ボタン）はミカ（usage）、席が起動時にCLIが無い時の扱いはキロ（execution）。

オーナーの決定（2026-11-19）：箱のimageはどのAI CLI（Claude Code・Codex・Grok・Cursor）も含まない。利用者が自分で入れる。入れるボタンはAIの認証に置き、入れるのは各社の公式の最新版。この文書は**第1の列車**（imageはまだCLIを同梱したまま）の契約で、imageからCLIを外すのは第2の列車（a451-image-without-cli）。

## 事実（main b2fcee02）

- 置き場は既にある：`/home/bell/.local`（compose の named volume `cursor-cli`）。更新（本体・部品）で置き換わらず、コンテナのPATHの先頭（`/home/bell/.local/bin:/usr/local/bin:/usr/bin:/bin`）にある。rootfsは読み取り専用。imageの`~/.local`の中身は、volumeを**初めて作る時だけ**写る種。
- 席のPATHは `<project>/.local/bin : <project>/node_modules/.bin : コンテナのPATH`（`baseBotEnvironment`）。席のnpm導入先は席ごとの `<project>/.local`、`DISABLE_AUTOUPDATER=1`。
- 本体の席は `CLAUDE_CODE_BASH_EDIT_DIFF=0`（`env.sh` の後も維持）。Claude CodeがBashの編集差分用に `/tmp` へ残すgit写しは終了まで消えず、全席共有の `/tmp` を埋めるため。端末のリモート席へは付けない。
- 席の短命処理は `createSeatProcessRunner(project, {environment:'base'})` → `sudo -n bellteam-seat-exec -- node run-seat-command.mjs <project> --base-environment -- <command>`。特権入口 `scripts/seat-exec.c` はuid/gid 1000へ落とし、HOME=/home/bell・固定PATH・`DISABLE_AUTOUPDATER=1`を置いて `exec` するだけで、`project`を検証しない。

## 契約

1. **置き場**：`/home/bell/.local`（利用者の置き場）。各社のCLIは1つだけ、全席が使う。更新で消えず、置き換えられない。
2. **書き手**：インストール操作だけ（usageが依頼し、親が実行する）。席は入れない（`DISABLE_AUTOUPDATER=1`のまま、席のnpm導入先は席ごとのまま）。「最新版を入れる」が唯一の更新。
3. **席ごとの写しの掃除**：起動時の `removeSeatClaudeCopies` は `<bot.project>/.local` の中のClaude Codeの写しだけを消す。置き場の中を指す対象は消さない（解決後に `/home/bell/.local` の下なら拒否）。
4. **実行**：親が `createUserPlaceRunner()` を持つ。席の短命処理と同じ入口で、`project` を `BELLTEAM_HOME`（`/home/bell`）にして `base` 環境で動かす。結果の環境は置き場そのもの（PATH先頭 `/home/bell/.local/bin`、`npm_config_prefix=/home/bell/.local`、`npm_config_cache=/home/bell/.cache/npm`）。特権入口は変えない。
5. **窓口（親のeffect、usage子が呼ぶ）**：`cli.probe {harness}`、`cli.install {harness}`。harnessは `claude|codex|grok|cursor|antigravity|opencode` の閉集合。installerの表（vendorごとの公式コマンド）は**親だけ**が持ち、子は名前しか送らない（子が文字列やURLを送ると、席の利用者の権限で任意の実行になるため）。
6. **決して**しない：トークンを預かる・中継する、インストーラーを包む・改変する・版を固定する、出力や経路を子へ返す。

## 機能図

```mermaid
flowchart LR
  Button["AIの認証のボタン（Web・Mac・Windows・Linux）"] --> UsageApi[usage: 公開窓 / HarnessAuth]
  UsageApi --> Child[usage子]
  Child -->|"effect cli.probe / cli.install {harness}"| Effects["親: usage-cli-effects"]
  Effects --> Table["vendor表（親だけ）: harness → 公式コマンド（AntigravityはGoogleのLinux installer）"]
  Effects --> Runner["createUserPlaceRunner: sudo -n seat-exec → run-seat-command(project=/home/bell, base)"]
  Runner --> Place[("/home/bell/.local（volume cursor-cli）")]
  Place --> Seats["全席・Aiterm起動: PATH先頭 /home/bell/.local/bin"]
  Cleanup["起動時 removeSeatClaudeCopies: &lt;project&gt;/.local だけ"] -.->|"置き場は消さない"| Place
  Image["image: CLIなし（第2列車 2026-11-19）。空の ~/.local/bin だけ（新しいvolumeを席のUID 1000が書けるようにする種）"] -.->|"新しいvolumeの所有を写す"| Place
```

## データの流れ

```mermaid
sequenceDiagram
  participant U as usage子
  participant P as 親 usage-cli-effects
  participant R as UserPlaceRunner
  participant S as seat-exec(uid 1000)
  participant H as /home/bell/.local
  U->>P: cli.install {harness}
  P->>P: harness閉集合・同時1件・10分
  P->>R: vendor表のコマンド（固定）
  R->>S: sudo -n seat-exec -- run-seat-command /home/bell --base-environment -- sh -c
  S->>H: 公式インストーラー（HOME=/home/bell、Antigravityは ~/.local/bin/agy）
  S-->>R: 終了コード（出力は返さない）
  P->>R: cli.probe（command -v・--version、Antigravityは agy）
  R-->>P: 置き場の下か・版
  P-->>U: {version} か CLI_INSTALL_FAILED/NETWORK/TIMEOUT/UNSUPPORTED
```

## cli.probe / cli.install

| 窓口 | 入力 | 出力 | 注 |
| --- | --- | --- | --- |
| `cli.probe` | `{harness}` | `{installed, version|null, source:'user'|'image'|null}` | 置き場の環境で `command -v`、次に `<cli> --version`（10秒、ネットワークなし）。解決した場所が `/home/bell/.local` の下なら`user`、そうでなければ`image`。経路や生の出力は返さない。見つからない（`command -v` の終了3）か、動いたが版を出さない時だけ `installed:false`。タイムアウト・シグナル・終了コード3以外の失敗（OOM killの137など）は答えにならず `CLI_PROBE_UNDETERMINED` で失敗し、`HarnessCli.recheck` は前の答えを保つ。 |
| `cli.install` | `{harness}` | `{version}` かコード | 10分。親が同時に1件だけ受ける。出力は返さない。成功後に親が再probeして版を返す。 |

vendor表（親だけ）：`claude` / `codex` は `npm install --global --prefix /home/bell/.local [--allow-scripts=@anthropic-ai/claude-code] @anthropic-ai/claude-code@latest` / `@openai/codex@latest`（npm 12は許可のないinstallスクリプトを飛ばし、claude-codeのpostinstallが入れる本体が無いまま終了コード0になるため、claudeだけ許可を付ける。a451x、Rapiの実機）。installが終了コード0でも再probeで動かなければ、置き場の `bin/<cli>` を消す（置き場がPATH先頭なので、動かない物が動く同梱CLIを隠さないため）。`grok` はx.aiの公式installスクリプトを実行し、できた `~/.grok/bin/grok` を `~/.local/bin/grok` へ写す。`cursor` はcursor.comの公式installスクリプト（`~/.local/bin/cursor-agent`）。`antigravity` は[Googleの公式Linuxインストーラー](https://antigravity.google/docs/getting-started?tab=cli)で `~/.local/bin/agy` に導入し、同じユーザー環境で `agy --version` を再確認する。`opencode` は `npm install --global --prefix /home/bell/.local @opencode/cli@latest` の後、同じ置き場の `lib/node_modules/@opencode/cli/postinstall.mjs` を `node` で実行する（npmがinstallスクリプトを飛ばしても実行ファイルが入る。opencode-seat.md）。vendorの変更はこの表の1行。

## 第2列車：imageからCLIを外す（a451-image-without-cli、2026-11-19）

- DockerfileはClaude Code・Codex・Grok・Cursorのどれも入れない。`/home/bell/.local/bin` を空のまま（bell所有）置く。新しいnamed volumeはimageの所有を写すので、席のUID 1000が置き場へ書ける（空の `.local` が無いとvolumeはroot所有になり、入れられない）。既存のvolumeは中身をそのまま持つ。
- `runtime-codex` / `runtime-claude-code` のbuiltin成分は、背景要約などから素の名前（`claude` / `codex`）でPATHを通って置き場へ届く。置き場に無ければ「入っていない」の案内（キロの a451-launch-not-installed）になる。
- Codexの親配送hook（`src/aiterm-hooks.mjs` の `codexBinary`）：releaseの成分は自分の経路。builtinは、置き場（`<home>/.local/bin/codex`）→ imageの接頭辞（`/usr/local/bin/codex`）の順で実在する最初の物の絶対経路を使う（`aiterm-mcp` の `ensureCodexParentSteer` と native の `codexBinary` は絶対経路が要る）。どこにも無い間は、native登録には置き場の経路（「最新版を入れる」が入れる場所）を渡し、旧登録は何も登録せず待つ（失敗として報告しない）。入れた後の旧登録は、次の configure（本体の起動・E2の適用）で登録する。
- Cursorの更新入口 `cursor-update-entrypoint.sh` は何もしない。置き場の書き手は「最新版を入れる」だけ（契約2）。installerのcursor-update段は空の動作として残す（後の掃除でinstallerとtestごと外す）。
- 更新の説明（カタログの変更点）：「AIのCLIは本体に同梱しなくなりました。AIの認証で、使うAIごとに「最新版を入れる」を1回押してください。動いている席は、置き場のCLIで続きます。」

## コードを呼ぶ側と、CLIを自分で呼ぶ同梱の道具

席・要約・モデル一覧・認証・案内役はAitermが起動する。ほかにCLIを呼ぶ物：`src/rtk-hooks.mjs`（`codex app-server`）、executionの背景要約、host側の `scripts/deploy-host.sh` の版確認、Throughline（リバリンに確認）。CLIが無い時の扱い（失敗にせず、AIの認証を案内して待つ）はキロの a451-launch-not-installed。

## 版の順序

親（本体）が先、usage子は後。親がeffectを知らない時、子のeffectは拒否され、ミカの側が `CLI_INSTALL_UNSUPPORTED` にする（module-ipc.md の a399 の規則）。
