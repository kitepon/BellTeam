# CLI登録・共有設定の更新

Z-b2 keeps persistent MCP/hook registration descriptors on the original image Aiterm paths, because Aiterm updates only with the body image. Ordinary MCP is exactly the image Aiterm's `setup-node` entry `mcpRegistration()` (node plus that package's index.js; entries come only from the package.json `exports`, [Aiterm public entries](runtime-updates.md#aiterm-public-entries-bd05)), including the existing mcp-lazy wrapper recognised by Aiterm's sameRegistration; plain aiterm-setup therefore sees the same registered shape and this slice does not trigger replacement that drops BellTeam's Codex/Grok timeout. Native setup receives the image `execution-native-server` entry, scope and provider; hooks come from the image `execution-native-setup` / `setup-integrations` entries. A recover to previous-normal finds those same installation paths in the older image; no new /app adapter path is persisted and no older-body rewrite is required. Superseded PR adapters were never deployed or written to shared HOME. Functions, DFD and precise limits: [Aiterm consumer binding](runtime-updates.md#aiterm-consumer-binding-slice-c).

Per-connection MCP paths and handoff imports remain immutable. Codex/Cursor pass BELLTEAM_RUNTIME_GENERATION (including empty builtin), CODEX_BIN and CLAUDE_BIN; Cursor's bridge removes unresolved placeholders for these names. The non-native lazy wake helper remains the sibling of the original registered Aiterm entry. Codex hook setup uses the selected CLI capture; Aiterm setup/helper code remains image-owned. This does not certify additional Z-c state or vendor compatibility.

責任者：エピネル。公開窓口は[runtime](README.md)の`cli-registration`。

[H1接続候補](resume.md)の対象では固定state baseを管理MCPへ登録し、relayで失わず、Codex/Cursorの任意env継承から分ける。通常launch/commandのBot env読込後も固定値を検証する。hookの公開setup/既scopeを使い、設定Promiseの成功を現在の全hook実適用へ補完しない。H1非対象の既存動的設定と管理外項目は保持する。

## Clone seat launch (seat-clones s2)

```mermaid
flowchart LR
  Exec["execution: AitermClient.call<br/>launchProject + cloneEnv"] -->|stdin: launch.cwd, cloneEnv| Launcher["run-seat-aiterm-launch (seat user)<br/>env loaded from the Bot project"]
  Launcher -->|cwd = project/work/.clones/cloneId<br/>env_vars include THROUGHLINE_*| Aiterm["Aiterm agent_launch"]
  Launcher -->|anything else| Refused["SEAT_LAUNCH_ARGUMENTS, not_started"]
```

`cloneEnv` is exactly `THROUGHLINE_SESSION_KIND=clone`, `THROUGHLINE_CLONE_ID` (12 hex) and `THROUGHLINE_PROJECT_PATH` (the Bot project); resume passes the same names. The clone folder and `cloneEnv` are accepted only together (`cloneLaunchCwd` in `seat-command.mjs`); terminal and remote launches have no clone form. Bot projects are git repositories, so Codex finds the project `AGENTS.md` from the clone folder (checked with codex 0.177.3); Claude reads parent folders.

## writerの所有と完了

```mermaid
flowchart TD
  Registry["members: onChange(bots) / 初期登録"] --> Owner["bootstrapの同一SeatRuntime"]
  Feature["usage: 通話設定の初期化 / 変更"] -->|"application-runtimeの登録callback"| Owner
  Owner --> Serial["configureHarnesses / writeHarnessConfigを順に実行"]
  Serial --> Current["開始時の台帳からid/projectを投影"]
  Current --> Child["短命の席processを一つ実行"]
  Child --> Read["現在設定を読取 / 管理節をmerge"]
  Read --> JSON["Claude/Cursor JSON: writeAtomicで完成fileをrename"]
  Read --> TOML["Codex/Grok: 既存の管理節更新<br/>Codexは裸キーと引用キーを同じMCP名として置換"]
  Read --> AGY["Antigravity global JSON: Aiterm stdio only"]
  AGY -->|Success or redacted diagnostic| Hooks
  JSON --> Hooks["configure時だけ公開install / hook登録"]
  TOML --> Hooks
  Hooks --> Done["子の完了 / 元の例外を呼出元へ"]
  Done --> Serial
```

`SeatRuntime.configureHarnesses(bots, aiterm, callBridge)`はMCPとhookまで、`writeHarnessConfig`はMCP設定まで。両者は同じ本体実体のPromiseで順番を持ち、子の完了前に次の設定用子processを開始しない。メンバーの構造や記憶操作はこの順番へ入れない。先行失敗は呼出元へrejectし、その失敗で後続要求を止めない。待機中の台帳変更を古いproject一覧で上書きしないため、id/projectの投影は子の開始時に行う。

共有JSONは`.claude.json`、`.cursor/mcp.json`、`.gemini/config/mcp_config.json`。Claudeの2ndアカウントroot（`$HOME/.bellteam-accounts/claude/<slot>/`）へは書かない。そこの`.claude.json`は1stの`$HOME/.claude.json`へのlinkで、ここでrenameすると link が通常fileに置き換わり、1stの`oauthAccount`を持つ別fileになる（execution/harness-accounts.md「Deployment order」、2026-11-09 #754）。同じdirectoryへ0600で完成文書を書いてrenameし、既存読者に空や途中のJSONを見せない。BellTeam管理MCPと既存のproject trust以外の項目は既存merge規則で保持する。3file全部の同時公開や停電時のfsync完了を保証する契約にはしていない。

端末での起動（一本の起動経路、2026-11-09 Owner裁定・トロニー伝達）: `launch.terminal`（`{ref, target, trustRevision, credentialRevision}`、terminalsの`connection.target`をそのまま）がある起動では、`src/run-seat-aiterm-launch.mjs`は従来どおりserver上の席project（`process.cwd()`）で動くが、`launch.cwd`は端末側の絶対pathを受け付ける。`env_vars`はstdin requestの`privateEnvNames`（1〜16個、変数名形式、重複なし）だけにし、server側のPATH/HOMEなどを端末へ送らない。`privateEnv`（stdinだけ、`privateEnvNames`に含まれる名前、空でない文字列、`CLAUDE_CODE_OAUTH_TOKEN`は不可でloginは従来の`claudeLogin`だけ）を自分のprocess envへ入れ、名前ごとに値があることを確かめてからAitermへ渡す。値はargv・file・logへ出ない。どれかが合わなければ`SEAT_LAUNCH_ARGUMENTS`でAitermを呼ばずに失敗する。`launch.terminal`の無い起動は従来どおり（`cwd`は席project、`privateEnv*`は不可）。

席の起動とClaudeアカウント（execution/harness-accounts.md「Login per slot」、2026-11-09 #756）: 親（execution）は`agent_launch`の起動に、使うloginのslot名（`claudeLogin: '2nd'`）だけを渡し、tokenは渡さない。席ユーザーで動く`src/run-seat-aiterm-launch.mjs`が、受け継いだ`CLAUDE_CODE_OAUTH_TOKEN`を消し、`claudeLogin`があればそのslotの`<BELLTEAM_HOME>/.bellteam-accounts/claude/<slot>/oauth-token`（席ユーザー0600）を読んで自分のprocess envへ入れ、`env_vars`には変数名だけを載せる。tokenが無い・形式違いならその起動は`ACCOUNT_LOGIN_UNAVAILABLE`で失敗し、1stのloginで起動しない。配布順: この本体（#756以上）が先に本番、その後に`claudeLogin`を送るexecution module。古い起動側は`claudeLogin`を無視して2ndの席を1stのloginで起動するため。

本番の所有実体はbootstrapの一つ。子入口`run-seat-runtime`の2操作と、低層`harness-config`の関数はその実行部。`application-features`の直接writer既定は席proxyなしの互換構成と隔離試験に残る。独立した複数SeatRuntimeや複数本体を同じhomeへ向ける排他は提供しない。新しい本番callerは同じ登録窓口へ接続し、低層writerを別processで直接呼ばない。

外部CLIや手動ツールによるread-modify-writeと排他する契約はない。外部writerによる途中JSON/更新消失まで今回の修理で解決したとは扱わない。不正な既存JSONは元例外を返し、空設定へ置換しない。Andersonの元例外のJSON名と競合相手は未確定のまま。

設定失敗時の削除結果はmembers所有。runtimeは既存のPromise/rejectとname/message/code/statusを保ち、削除cleanupの成否へ変換しない。HTTP/MCPの受付、本体設定文書の公開、既存CLIへの反映はそれぞれ別の結果である。

限定検証は`seat-harness-config`（非重複、現在台帳、先行失敗、他の席操作の独立）と`harness-config-atomic`（3JSONの旧読者、管理外項目、0600）。関連する既存登録形式と通話設定の試験を使う。本番configの実物変更・実席起動は不要。

## CLIごとの違いは登録箇所へ閉じ込める

```mermaid
flowchart TD
  Profiles["現在のBot project一覧"] --> Config["writeHarnessConfig"]
  Registration["Aitermの公開登録<br/>callBridge有効設定"] --> Config
  Config --> Direct["BellTeam / 通話<br/>内部HTTPと席header"]
  Config --> Native["Aiterm<br/>同梱native入口とmcp-lazy"]
  Direct --> Files["CLIごとのTOML / JSON<br/>管理節だけ更新<br/>Grok trusted_folders.tomlは足すだけ"]
  Native --> Files
  Files --> Hooks["configureHarnesses<br/>Throughlineと既存hook登録"]
  Hooks --> Use["次のCLI起動・道具の呼出し"]
```

| 段階 | 関数 | 差分と保持範囲 |
| --- | --- | --- |
| 起動準備 | `restoreBotEnvironmentsInBackground/restoreBotEnvironments/removeSeatClaudeCopies` | CLI写しの除去後、setupを背景で各Bot順に一回ずつ実行（bootstrapは待たず、先にlistenして/healthzへ答える）。一席の失敗・例外は報告して続行。`environment/setup.sh`の無いBotのready gateは順番の走査の前に開き、前のBotのsetupを待たない（2026-11-15 a149d、Z30試験で無setupの席が44秒待った）。読めない場合は従来どおり走査で開く。除くCLI写しは既知packageとそれを指す入口に限定 |
| 席起動の待ち | `AitermClient.launchOptions` → `ready(project)` | 席のagent_launch（wake・再起動・起動時resume）は全てtransportがlaunchOptionsを先に呼ぶ。ここでそのBotのsetup終了（成功も失敗も）まで待つ。`AitermTransport.wake`と`resumePreviouslyActive`、直接配送の入口（`direct-receipt-assembly`のdispatch。保存済み受付の起動時drain・予定のprompt・Bot間sendmessageが全てここを通る、2026-11-15 a149c）はmembers leaseを取る前に同じ`environmentReady(project)`を先に待ち、起動直後の一斉配送がlease枠（64）を埋めない。登録の無いBot（起動後のcreate_bot等）は即時。出口はそのBotのsetup実行の終了。各setupは`SETUP_DEADLINE_MS`（600秒）の期限付きで、超えたら既存のseat runner signal → run-seat-setupのSIGTERM→SIGKILL回収で止め、`failed (deadline 600s)`として報告し、gateをfinallyで解く。固まったsetup.shが自分と後続Botの席を無期限に止めることはない |
| setup結果 | `run-seat-setup` | base環境でsetup.sh、本人setup.logへ出力。親へpresent/codeだけ返す。取消時の直子終了は150ms、外側group停止と役割が別 |
| MCP登録 | `writeHarnessConfig` | BellTeam/bridge/Aitermの管理項目。Codex/GrokはTOML、Claude/Cursor/AGYはJSON |
| CLI差異 | `tomlSeat/jsonSeat/aitermFor`等の局所関数 | Codex env_http_headers、Grok/Claude展開header、Cursor env参照、AGYはstdio中継。形式差を各機能serviceへ広げない |
| native遅延起動 | `relayedAiterm` | mcp-lazyは起動後idle停止なし。nativeでは旧profile/旧tool cache/wakeを使用しない。独立製品の実装は変えない |
| 管理節の置換 | `writeCodexConfig/writeGrokConfig/mergeMcpConfig` | BellTeam管理MCPと対象project trustを更新、他MCPを保持。Codexでは `config/batchWrite` が引用符付きで書いたMCP表も同じキーとして扱い、管理対象の表と子表を取り除いてから現在の登録を書き出す。無効MCPの扱いはplatform条件を維持 |
| Grokの信頼フォルダ（2026-12-10 r12g） | `trustGrokFolders`（`~/.grok/trusted_folders.toml`） | Grokは信頼していないフォルダのプロジェクトAGENTS.mdを読まない。Codexの`trust_level`・Claudeの`hasTrustDialogAccepted`と同じく、現在のBot projectのうち表に無いものへ`[folders."<project>"] trusted = true`を足す。既にある項目（利用者が決めたものも含む）と他の節は書き換えず、足す物が無ければ書かない。0600 |
| Claude初回画面の省略（2026-11-12 a15） | `mergeMcpConfig`（`~/.claude.json`の`hasCompletedOnboarding: true`）、`acceptBypassPrompt`（`~/.claude/settings.json`の`skipDangerousModePermissionPrompt: true`） | Webでログインしただけの新しい環境では、Claude Codeを一度も手で起動していない。最初の席が初回案内（テーマ・Security notes）と「Bypass Permissions」の確認画面で止まり、配送が終わらない（Centi 95a8 lab）。BellTeamは全Claude席を`--dangerously-skip-permissions`で起こし、容器が隔離の境界なので、この2つをBellTeamが答える。他の項目は保持。利用規約の更新への回答は書かない（アカウントの持ち主が選ぶ。Aitermの`vendor_onboarding_required`案内のまま） |
| hook登録 | `configureHarnesses` | Throughline install --own-files（Throughline自身のファイルだけ。hookは書かない）の後、Cursor instructions、製品のE1（RTK/testgate、native登録のAitermのhookを含む。下のbd14）、旧登録の時だけAitermの公開登録関数を個別登録。後三者の失敗は報告し続行。Throughline installまで成功扱いに広げない。製品E1の位置はRTK writerが走っていた所と同じで、各hookのevent順と配列順が変わらない |

全体指示はOwner/profile/rulesと製品規範、個別指示はBotのプロフィールと短期記憶という別の元データを持つ。CLI設定文書が変わったことと、既に起きているCLIが読み直したことを分ける。任意機能からの再設定は[利用支援](../../support-details.md)の背景反映へ接続する。

## OpenCodeの席の登録（opencode-seat.md）

```mermaid
flowchart LR
  Config["writeHarnessConfig"] -->|"aiterm。bellteam・call-bridgeは外す"| File[("~/.config/opencode/opencode.json の mcp.servers")]
  Entries["configureHarnessEntries"] -->|"各製品のclaude項目（mcp-lazy包み込み後）と個人MCP"| File
  Members["members: global.writeInstructions"] -->|"共通規範の全文"| Rules[("~/.config/opencode/AGENTS.md")]
  Launch["execution: 席の起動"] -->|"bellteam・call-bridge（席header）"| Seat["opencode acp"]
  File --> Seat
  Rules --> Seat
```

| 窓口 | 内容 |
| --- | --- |
| 形 | `mcp.servers.<名前>` = `{type:'local', command:[...], environment}` か `{type:'remote', url, headers}`（OpenCode 2.7.0の`opencode mcp add --global`で確認） |
| 道は1つ | `bellteam`・`call-bridge`は起動時だけ。ほかの共有MCPはこのファイルだけ |
| 保持 | 管理外のサーバーと他の設定は残す。外すのは個人MCPの削除分と`bellteam`・`call-bridge` |
| 失敗 | 読めないファイルは書き換えず、理由を記録して続ける |
| 限界 | claude項目の`headersHelper`はOpenCodeに対応する形が無く、書かない。hookは入らない（Throughline・Ratchet・RTK・Latticeのhookはこの席で動かない） |

状態は持たない。起動時と再同期のたびに書き直し、再起動の後も同じ手順で揃う。

## hookは所有する登録項目だけを更新する

```mermaid
flowchart TD
  Config["configureHarnesses"] --> Throughline["Throughline公開install --own-files<br/>自分のファイルだけ"]
  Throughline --> Cursor["Cursor instructions hook"]
  Cursor --> Products["製品のE1（E2順。RTK/testgateを含む）<br/>harness-entries.mjs"]
  Products --> Merge["既存hookの同じ位置へ登録<br/>他の項目を保持"]
  Merge --> Trust["Codexだけ公式App Serverで<br/>対象handlerのhashを信頼"]
  Config --> Vars["native登録の値<br/>scope・provider・Codex本体"]
  Vars --> Products
  Products --> AitermE1["E2の最後 aiterm<br/>aiterm-setup harness-entries（同じnative scopeとprovider）"]
  Config --> Legacy["旧登録（--execution-interrupt無し）だけ<br/>Aiterm同梱の公開登録関数"]
```

hookのファイルは、製品のE1を適用する`harness-entries.mjs`が一つの書き手として更新する（下のbd14）。RTK/testgateの項目はRTKのE1（E2の`rtk`）だけが運び、BellTeam自身のRTK writer（`configureRtk`）は退役した。`trustCodexHook`はhooks/listのsourcePath/key/currentHashに一致したhandlerだけをconfig/batchWriteし読戻す。`codexAppServer`は設定用stdio接続をfinallyで終了し、thread/turnを作らない（どちらも`rtk-hooks.mjs`に残る）。接続の状態は`open -> dead(理由)`：要求ごとの期限30秒（`CODEX_APP_SERVER_TIMEOUT`、childを`SIGKILL`）、childの`error`（起動失敗の`ENOENT`はそのまま）、`exit`（`CODEX_APP_SERVER_EXITED: <code>`）で`dead`になり、待ち中の要求を全部失敗にする。`dead`の後の要求はその場で同じ理由で失敗する。stdinのerrorは理由にしない（本当の理由は`error`/`exit`が運ぶ）。自己復帰は次の呼び出しが新しいchildを起こすことで、再試行はしない。

## Testgate PreToolUse registration (bd13)

BellTeam's registration follows the [testgate registration contract v1, release 0.3.32](https://github.com/kitepon/testgate/blob/v0.3.32/docs/registration-contract.md). Testgate owns hook behavior and its release lifecycle; Epinel owns the BellTeam container registration. Since the bd14 second switch the item reaches the seat through RTK's E1 (`rtk` in E2), which always names the testgate entry: BellTeam no longer chooses between testgate and `rtk hook H`, so the unreadable-path fallback below is retired with `configureRtk`. Terminal registration belongs to Drilly and uses the terminal's own installation root. This section documents only the BellTeam side of the boundary.

```mermaid
flowchart TD
  Contract["testgate registration contract v1<br/>release 0.3.32"] --> Select
  Path["RTK harness-entries.json (E1, owner Drilly)<br/>names node .../testgate.mjs hook H"] --> Select["harness-entries.mjs<br/>owned item = E1 command or owns.commandIncludes"]
  Select --> Same["replace the existing RTK item<br/>at the same position"]
  Same --> Harnesses["Claude / Codex / Cursor / Grok"]
```

| From → to | Data and rule | Owner |
| --- | --- | --- |
| Testgate contract → RTK E1 → BellTeam registration | For `H` in `claude`, `codex`, `cursor`, `grok`, RTK's E1 carries `node /srv/bellteam/shared/tools/testgate/current/bin/testgate.mjs hook H`; BellTeam writes it as given. | Testgate owns the v1 entry contract; Epinel owns the container registration. |
| `harness-entries.mjs` → harness hook file | Replace the single existing PreToolUse RTK item in place. Never add a second item. The stable v1 path, argv, stdin/stdout behavior, and passthrough on internal failure remain unchanged; testgate never exits 2. | BellTeam owns its item and position. |
| Testgate release → next hook invocation | A release updates the `current` link only; it needs no hook re-registration or Codex re-trust. A v2 change is announced to Epinel and Drilly with a v1 compatibility period. | Testgate owns release/distribution; BellTeam consumes the stable entry. |

`aitermExecutionRegistration`はAitermの`localParentWorkerRuntime.scope`からstate root/socketを受け、BellTeam側で規則を複製しない。`configureAitermHooks`はnative登録ならその公開setup/argument parser、旧登録ならmergeClaudeParentHooks/mergeCursorParentHooks/ensureCodexParentSteerへ渡す。旧Codex登録の確認が一時的なCLI起動を含むことと、通常のBot起動を区別する。ここではいずれも実行していない。

実装：[application-runtime.mjs](../../../../src/application-runtime.mjs)、[bootstrap.mjs](../../../../src/bootstrap.mjs)、[seat-runtime.mjs](../../../../src/seat-runtime.mjs)、[harness-config.mjs](../../../../src/harness-config.mjs)、[rtk-hooks.mjs](../../../../src/rtk-hooks.mjs)、[aiterm-hooks.mjs](../../../../src/aiterm-hooks.mjs)。参照する確認先はapplication-runtime、seat-command/process/stream/stdio/memory、character-sheets、harness-config、bot-environment、runtime-home、rtk-hooks、aiterm-hooks。native長命実行は[配送詳細](../../delivery-details.md)、通常installer/backupは[供給詳細](../../distribution-details.md)へ接続する。

Antigravity reads its documented global MCP file at `~/.gemini/config/mcp_config.json`. The seat runtime replaces its managed `aiterm` stdio entry with the existing Aiterm setup registration and preserves the other entries and document keys. A read, parse, or write failure leaves the existing file in place, reports through the redacted registration diagnostic, and lets startup and the other registrations continue. The companion Execution launch port supplies the local seat-bound `bellteam` and enabled `call-bridge` HTTP connections through the public launch request. Aiterm resolves the seat and launch headers for each launch. Those connections are outside the shared home writer.

```mermaid
flowchart LR
  Members[Active Members renders owner profile + user rules + common text] -->|global.writeInstructions| Writer[Runtime writes the shared effective HOME]
  Writer --> Main[.gemini/AGENTS.md]
  Writer --> Parts[.gemini/config/rules/bellteam-global-N.md]
  Main --> ACP[Antigravity ACP global instruction loading]
  Parts --> ACP
  ACP --> Normal[Normal local seat]
  ACP --> Temporary[Temporary local fallback seat]
```

```mermaid
flowchart LR
  Module[Selected execution module] -->|EXECUTION_LOCAL_SEAT_MCP| Loader[Runtime execution loader]
  Loader --> Parent[Parent assembly]
  Internal[Configured internal loopback port] --> Parent
  Settings[Current Call Bridge settings] --> Parent
  Parent -->|localSeatMcp when supported| Dispatcher[Execution dispatcher]
  Dispatcher -->|local Antigravity launch MCP| Aiterm
```

The Runtime loader reads `EXECUTION_LOCAL_SEAT_MCP === true` from the selected execution factory. Integration then passes `ports.localSeatMcp = { internalPort, callBridgeEnabled() }` at dispatcher creation. The port comes from the same environment and default as the internal listener. An ephemeral listener setting does not advertise a fixed local MCP endpoint. The bundled direct transport receives the same settings when a fixed port is configured. The callback reads the current configuration at use time. Selecting an older engine, including during rollback, omits the port.

## One writer per CLI file: product harness entries (bd14, Trony GO 2026-11-14)

Owner rule diagrams.product-boundary. The writer inventory (2026-11-14) found seven seat CLI files with four or more writers each: BellTeam, Throughline install, Approval Box setup, the Aiterm steer setup, typesafe/xarticle register-mcp, Caveat and its maintainer, the mcp-lazy wrap, and Peertable. They do unlocked read-modify-writes, several of them at container start in parallel with `configure(bots)`. Target:

```mermaid
flowchart TD
  subgraph Products["Other products (each lead owns its side)"]
    PE["<product> harness-entries --json<br/>or /srv/bellteam/shared/tools/<id>/harness-entries.json"]
  end
  Reg["config/harness-products.json<br/>(BellTeam: which products, in which order)"] --> Collect
  Ratchet["Ratchet's read-only E1<br/>ratchet/current/harness-entries.json"] --> Collect
  TLVersion["Throughline --version"] -->|"0.23.0 or newer: request --antigravity"| Collect
  PE -->|"bellteam.harness-entries.v1"| Collect["CLI registration: collect + validate<br/>(seat runtime chain, one pass)"]
  Own["BellTeam's own entries<br/>(bellteam, call-bridge, aiterm, cursor instructions)"] --> Collect
  Collect --> CLIcmd["CLI-rewritten files: only the CLI's public command/API<br/>claude mcp add-json/remove --scope user (~/.claude.json)<br/>codex app-server config/batchWrite (~/.codex/config.toml)<br/>grok mcp add/remove --scope user (~/.grok/config.toml MCP)"]
  Collect --> Files["CLI registration files: ONE BellTeam writer, atomic, ordered by registry<br/>~/.claude/settings.json hooks, ~/.codex/hooks.json, ~/.cursor/hooks.json,<br/>~/.cursor/mcp.json, ~/.cursor/cli-config.json permissions.allow, ~/.gemini/config/mcp_config.json, ~/.gemini/config/hooks.json"]
  Files -->|"effective HOME: .gemini/config/hooks.json"| AgHook["Antigravity ACP runs the product's named hook group"]
  AgHook -->|"Stop stdin, workspacePaths, inherited THROUGHLINE_HOME"| TLStore["Throughline capture and storage"]
  TLStore -->|"same workspace and store"| TLReader["throughline handoff-context --project WORKSPACE --sessions recent"]
  Files --> Trust["Codex: hooks.state trust re-issued for every moved position, same pass"]
  Files -->|Claude, Codex, Cursor PreToolUse| RatchetHook["Ratchet advisory hook in the tool call's working directory"]
  Members["members module (Belota)"] --> Rules["AGENTS.md / CLAUDE.md in CLI homes: ONE writer"]
```

| Step | From → to | Data | Owner |
| --- | --- | --- | --- |
| E1 | product → BellTeam | `bellteam.harness-entries.v1` (v1.1 below), printed by the product's own CLI (`<product> harness-entries --json`, read-only: no init, no network, no file write (one narrow exception: Aiterm's `aiterm-setup harness-entries` writes only Aiterm's own `~/.config/aiterm-mcp/codex-parent-hooks/config.json`, which its Codex hook reads; every CLI file stays BellTeam's); may take `--home <seat home>` and the product's own scope flags) or placed by a shared tool as `/srv/bellteam/shared/tools/<id>/harness-entries.json` (atomic, its own file). | the product |
| E2 | `config/harness-products.json` | the ordered list of products BellTeam reads and how (command or file). The order fixes hook positions, so Codex trust stays valid. `config/harness-products.json` holds commercial standard products only (lattice, throughline, rtk 1.2.1, approval-box, aiterm; the order fixes hook positions and aiterm stays last; rtk: `config/rtk-harness-entries.json`, `/usr/local/bin/rtk hook <harness>` for claude, codex, cursor and antigravity; Grok has no rtk hook). Host-only products come from the optional overlay `/srv/bellteam/shared/tools/harness-products.local.json` (same `product` replaces in place, `after: <product>` inserts, else appended; absent = silent; contract and the overlay content: [mcp-inventory.md](mcp-inventory.md)); an item with `optional: true` (approval-box: the body publishes its file later) is silent when its file is absent. At most one `rtk` item is active per place. | BellTeam |
| E3 | CLI registration → CLI files | MCP entries go through the CLI's public command or API (P1). Hooks and the MCP files no CLI writes go through BellTeam's single atomic writer (P2), merged by product tag; entries from a product absent from E2 are not touched. `settings` keys only from a fixed allowlist. | BellTeam |
| E4 | members → CLI homes | AGENTS.md / CLAUDE.md: one implementation (members-project-files.mjs); the body's old second writer (global-instructions.mjs) is gone. For Antigravity, the same operation writes the first part to `~/.gemini/AGENTS.md` and later parts to `~/.gemini/config/rules/bellteam-global-N.md`. Both normal and temporary ACP use this shared effective HOME. `CLAUDE.md` (`~/.claude` and each Bot project) is the constant `@AGENTS.md` written by the writer (no file read; since 2026-12-10); no other CLI file gets it. `config/common-claude.md` is retired: no reader, no packaging line (it is deleted by members after this lands). Project body: `project.writeInstructions` / `project.prepareStartupContext` take an optional `split:'antigravity'`; runtime composes `AGENTS.local.md` first, then cuts the body at 24,000 B per file (frontmatter included): part 1 stays in the project `AGENTS.md`, later parts become `<project>/.agents/rules/bellteam-project-N.md` (N from 2, `trigger: always_on`, 0600, same O_NOFOLLOW/owner/nlink checks) and surplus N>=2 files are removed on shrink and on every non-split write. Project instructions have one renderer, members (the dispatcher, with the members-owned master); runtime receives only `{botId, body}` (and the startup body) through `project.writeInstructions` / `project.prepareStartupContext`, and no runtime file imports `members/*` (2026-12-10, Owner ruling). | Members (render) / Runtime (write) |

Ratchet publishes the read-only E1 at `/srv/bellteam/shared/tools/ratchet/current/harness-entries.json`. Runtime reads it through the existing E2 order at the end of the pass so existing hooks keep their positions. Claude and Codex receive their native `PreToolUse` groups and Cursor receives its native `preToolUse` handler. The existing ownership match updates only Ratchet commands on subsequent passes. Ratchet gives advice through each harness's hook response. A missing or invalid E1 uses the existing diagnostic and preserves the seat's settings. The published E1 scopes registration to those three harnesses.

E1 v1.1 (2026-11-14, from the leads' answers: Moran, Elegg, Nayuta, Drilly, Noah, Shiratsuru, Rapunzel):

```
{ schema: 'bellteam.harness-entries.v1', product, version,
  mcpServers:  { <name>: { <harness>: <native entry, exactly as that CLI stores it> } },
  hooks:       { claude|codex: { <event>: [ <native group: {matcher?, hooks:[<native item>]}> ] },
                 cursor: { <event>: [ <native item> ] },
                 grok: <the whole native content of ~/.grok/hooks/<product>.json>,
                 antigravity: { <product>: { enabled?, <event>: [ <native handler> ] } } },
  permissions: { cursor: { allow: [ 'Mcp(<server>:<tool>)', ... ] } },
  settings:    { codex: { 'features.hooks': true } },
  owns:        { commandIncludes: [ '<substring>', ... ] } }
```

- Native and verbatim. A harness key that is present is a target; an absent key means no entry for that CLI (for example no Antigravity or legacy Gemini entry). BellTeam copies each native entry, group and item as given, with no field allowlist inside it, so `type`, `asyncRewake`, `timeout` (the CLI's own unit), `shell`, `env` (non-secret literals), `startup_timeout_sec`, `enabled`, `headersHelper`, `env_vars` (names only), `version` and Windows command forms stay as today. Secret values never appear: a value is named (`env_vars`) or read by the product's own helper.
- Merge inside an item (Noah, 2026-11-14). For an MCP entry, the keys E1 declares are the product's and win (`command`, `args`, `type`, `url`, ...). Existing keys E1 does not declare stay as they are: user env keys, `enabled`/`disabled`, startup and tool timeouts, unknown fields. `env` merges key by key; on a conflicting key E1 wins, and `env:{}` clears nothing. The merged whole entry goes through the provider's command or API (Codex: `config/batchWrite` with `upsert`). For a hook item matched as the product's, E1's declared fields replace the existing ones, undeclared fields and the native group metadata stay, and the `command` string is E1's exactly. A product that needs a command prefix publishes it in its command.
- Patch only what the product owns. BellTeam records, per product and file, the items it wrote last time (its own state, `<seat home>/.bellteam-cli-registration/applied.json`: the seat user writes it, `{ <product>: { version, entries: ["<harness>:<server>"] } }`). On the first switch, the product's items are those equal to its E1 items or whose command contains one of `owns.commandIncludes`; they are replaced in place, at the same position. Everything else stays untouched: other products, user fields, unknown fields and group metadata.
- MCP: through the CLI's public command or API (`claude mcp add-json --scope user`, codex app-server `config/batchWrite`, `grok mcp add --scope user`) with the native entry. Cursor and Antigravity MCP files, the hook files and `~/.cursor/cli-config.json` `permissions.allow` (merged by product; `deny` and other entries kept) go through BellTeam's single atomic writer.
- `settings` comes from a fixed allowlist. `codex features.hooks: true` is set only when the key is absent, and never flips an explicit false.
- One owner per item. The RTK/testgate PreToolUse item is published by RTK only (Drilly; testgate agreed, Shiratsuru 2026-11-14): `rtk` is in E2 and `testgate` is not. Peertable needs no seat registration (Rapunzel) and is not in E2.
- Transform step (mcp-lazy, Leona). For each E2 entry marked `wrap: 'mcp-lazy'` (today: `approval-box` for claude, cursor, codex and grok; `lattice` for claude, codex, grok, cursor and gemini, with the E2 field `idleStop: '10m'`), BellTeam sends the raw native MCP entry per client through `mcp-lazy wrap-entry --json --relay <BellTeam's relay path> --env MCP_LAZY_CACHE_DIR=$HOME/.cache/mcp-lazy/approval-box-<client> --env MCP_LAZY_IDLE_STOP=<E2 idleStop, default 0>` and writes the returned entry. This is a pure stdin-to-stdout transform: it keeps no metadata and writes no file. Rolling back means re-applying the raw E1. The relay path is BellTeam's (the image's mcp-lazy install). The transform runs when BellTeam's relay (`aitermRelay`, the image's `/usr/local/bin/mcp-lazy`) is executable; otherwise the raw E1 entry is written. The old "Aiterm >= 0.51.0" gate and the SHA256SUMS check are not carried over (Trony 2026-11-14: the image ships its own Aiterm, far above 0.51.0, and has no SHA256SUMS, so neither ever acts today). The old reapply script, its setup.sh lines and its state retire through their owner (bot-7b140b27) after Molly's E2 equality ("applied") message.
- Third-party CLIs (Owner ruling 2026-11-14, via Trony). Claude Code, Codex, Grok and Cursor use the available public commands or documented configuration where required. Antigravity provides a documented global MCP file. Where one of them has a public command or API, BellTeam uses it (P1). Where none exists (the hook files, `~/.cursor/mcp.json`, `~/.cursor/cli-config.json`, Claude's `settings.json` keys), the access is confined to ONE place, BellTeam's CLI registration (`harness-config.mjs` and its single writer), and is marked as a **third-party, unofficial dependency** on that CLI's file format: it can break when the CLI changes, and that is fixed here only. BellTeam's own products (Aiterm, Throughline, Approval Box, Lattice, call bridge, testgate, RTK) use contracted interfaces only (E1).
- Order: products in E2 order, items in E1 order. Codex `hooks.state` trust is re-issued by BellTeam for every moved position in the same pass.
- Antigravity uses the [documented global hook file](https://antigravity.google/docs/hooks) in the ACP seat's effective `HOME`. Its native format is a root map keyed by group name. An E1 may declare the group named by its own registered product ID. A different name rejects the whole E1 before any writes for that product. Other groups and keys absent from the declared group stay intact. For Throughline, `hooks.antigravity.throughline.Stop` is an array of native command handlers. Write atomically and skip an unchanged file. The hook process receives the ACP workspace in `workspacePaths` and inherits `THROUGHLINE_HOME` from the seat runtime. Throughline chooses the workspace and stores capture behind its own CLI contract. The short-term reader uses that workspace as `--project` and the same inherited storage root. An E1 without Antigravity hooks leaves the global hook file as it is.
- The Throughline E2 command keeps the legacy arguments as its baseline. Runtime uses the installed binary's `--version` result to append `--antigravity` for released versions starting at `0.23.0`. Older or unrecognized versions use the existing no-flag command so the four existing hook hosts continue to register.

Switchover, with no seat-visible change (Trony condition 2: every seat keeps the same MCP servers, hooks and rules): for each product, (1) the product publishes E1 with exactly the entries it writes today, and E1 alone changes nothing; (2) BellTeam adds the product to E2 in a body PR, applies it, and verifies in Centi's lab that the seat files are byte-equal to today's; (3) after that body is LIVE, Molly sends the product's lead ONE "applied" message, and only then does the product retire its writer for BellTeam seat homes (managed deployment only; standalone install and uninstall stay the product's own). Until (3) ends, both sides write identical content. Startup maintainers owned by another Bot (for example Trony's caveat maintainer and mcp-lazy reapply) retire through their owner, in the same serialized order. A product not yet switched keeps writing as today. Failure: an E1 that is missing, invalid, or that names a key another product owns is reported and leaves that product's current entries untouched (no partial removal); the next configure retries. No new guard: an invalid E1 keeps the last good state, which is the named protection against data loss and overwriting existing state, and the next pass leaves that state on its own.

First slice (MCP, 2026-11-14) and second switch (hooks, RTK, 2026-11-14): E2 is [config/harness-products.json](../../../../config/harness-products.json) (shipped in the image through `scripts/package-server.mjs`; a missing E2 is reported as an error, never a silent no-op, after the Z4 lab found it absent) (today `xarticle`, `typesafe`, `throughline`, `rtk`: a shared-tool `harness-entries.json` for xarticle, typesafe and rtk, and for `throughline` a command, `["throughline", "harness-entries", "--json", "--home", "{home}"]`, run through the injectable `run` with the seat environment, `{home}` replaced by the seat home, stdout parsed as the E1; a failed command or unreadable output is the same "E1 unusable, keep current state" report as a bad file, through `safeMessage`). Third switch (Throughline): `throughline` sits before `rtk`, where `throughline install` (which still runs first and still writes the same hooks) and the RTK pass put them, so each event, key and array order is unchanged and an in-place replacement finds the items `install` wrote. Code: [harness-entries.mjs](../../../../src/harness-entries.mjs), called from `configureHarnesses` where the RTK writer ran, after Throughline install and the Cursor instructions and before the Aiterm hooks (try/catch + report like Aiterm; `productEntries`, `run` and the app-server are injectable). That position keeps every hook event's key and array order as it was: RTK's PreToolUse group lands after Throughline's events and before Aiterm's, in each file. The hooks tests freeze the bytes the old `configureRtk` wrote (`test/fixtures/rtk-switch.json`) and assert the new pass reproduces them and writes nothing on a seat that already has them. Tests: [harness-entries.test.mjs](../../../../test/harness-entries.test.mjs).

Fourth switch (Aiterm, 2026-11-14): `aiterm` is the last E2 item, a command `["aiterm-setup", "harness-entries", "--json", "--home", "{home}", "--state-root", "{stateRoot}", "--socket", "{socket}", "--steer-provider", "{steerProvider}", "--codex-binary", "{codexBinary}", "--clients", "claude,cursor,codex"]` (Aiterm >= 0.70.58, the image's global `aiterm-setup`, the same root as `AITERM_ROOT`). Last, because the Aiterm hooks were written after every product: each event's key and array order stays. `configureHarnesses` gives `productEntries` the values (`vars`) of the native registration it already reads: `parseNativeExecutionArguments` (Aiterm's `execution-native-server` export) of the registration args gives `stateRoot`/`socket`/`steerProvider`, and the codex binary is the selected CLI capture's `runtime-codex` bin (as `configureAitermHooks` did). A command part with a `{name}` that has no value makes that product's E1 unusable (reported, current state kept), so a seat without a native registration keeps its hooks. Aiterm owns and writes only its own `~/.config/aiterm-mcp/codex-parent-hooks/config.json` inside `harness-entries`; BellTeam writes the CLI files and the Codex trust (the general Codex trust row below). `configureAitermHooks` keeps only the old (non-native) registration branch (`mergeClaudeParentHooks`/`mergeCursorParentHooks`/`ensureCodexParentSteer`); with a native registration `configureHarnesses` no longer calls it. What leaves with Aiterm's writer: the `restart_required` report (Aiterm's `stale_processes` list is `[]` from `harness-entries`; hooks change only with a new image, which restarts every seat), and Aiterm's own vacated-trust cleanup (items are replaced in place, so no position is vacated). Proof: the hook files `configureNativeExecutionHooks` writes (real Aiterm 0.70.58 and Codex app-server on temp homes, from an empty seat, a seat holding the Aiterm hooks and a seat holding every other product but not Aiterm) are frozen as `test/fixtures/aiterm-switch.json` with the E1 `aiterm-setup harness-entries` printed; the new pass reproduces the Claude and Cursor files and Aiterm's `codex-parent-hooks/config.json` byte for byte, writes nothing on a seat that has them, and writes the Codex `hooks.json` with the same content in BellTeam's 2-space format (Aiterm's own writer printed it as one compact line; a file that already holds the items is not rewritten).

Fifth switch (Approval Box, 2026-11-14): E2 item `{ "product": "approval-box", "command": ["{home}/.approval-box/bin/approval-box", "harness-entries", "--json"], "wrap": "mcp-lazy" }`, placed before `aiterm` (Cursor's afterMCPExecution/postToolUse hold Approval Box before Aiterm today; existing seats keep every position through in-place replacement). E1 (Approval Box >= 0.1.37, Nayuta) carries the raw MCP entry for claude, codex (`env_vars: ["CODEX_HOME"]`), cursor and grok, the Claude and Cursor hooks (`owns.commandIncludes`: `approval-box-claude-hook.mjs`, `approval-box-cursor-hook.mjs`) and `permissions.cursor.allow`. The MCP entries go through the transform step above for all four clients, Claude included: today Claude's entry is found raw on production seats because another writer races the old wrap script after container start (Trony 2026-11-14, setup.log shows it wrapped at start); wrapped is the Owner-approved design (K-LR5X7Z, K-Q57MLE), so Claude's `approval-box` entry changes from raw to wrapped and the other three stay byte-equal. Cursor permissions: `~/.cursor/cli-config.json` `permissions.allow` gains each E1 item that is missing, appended in E1 order; existing items (other products', the user's, `deny`) and every other key stay; the file is written through `writeAtomic` only when an item is added, and the product records `cursor:permissions` in `applied.json`. `permissions` for any other harness, or any key other than `allow`, is reported and skipped (the rest of the product still applies). Removing an allow item the product no longer publishes is not done in this slice. Proof: the real E1 (`approval-box harness-entries --json`, 0.1.37) and the real `mcp-lazy` 0.4.0 `wrap-entry` output per client are frozen as `test/fixtures/approval-box-switch.json`; on a temp copy of this machine's seat files (real `claude`, `grok` and Codex app-server pointed at the temp home) the pass left the Claude `settings.json` hooks, Cursor `hooks.json`, `cli-config.json`, `mcp.json`, `~/.codex/config.toml` and `~/.grok/config.toml` byte for byte (not rewritten), changed only `~/.claude.json` `mcpServers.approval-box` (raw to wrapped; the CLI's remove then add-json moves the key to the end of `mcpServers`), and a second pass wrote nothing. After LIVE, Molly tells Nayuta ("applied": `setup --no-register`) and Trony (remove his setup.sh reapply lines and retire `reapply-approval-box.sh`) in the LIVE messages.

Approval Box E1 source (one port, 2026-11-26, Delta P5 / ruling B): the E2 item is now `{ "product": "approval-box", "file": "/srv/bellteam/state/approval-box-entries/harness-entries.json", "wrap": "mcp-lazy" }`. The file is published by the 決裁箱拡張 module's parent-side publisher (`src/approval-box-entries.mjs`, uid 1001, folder 0755, file 0644, schema `bellteam.harness-entries.v1`, refreshed every minute from the seats' installed runtime, last file kept when the runtime cannot be read); the boot pass runs before any module child is up, so it is a file and not a command, and the seats' `~/.approval-box` is 0700 for the body, so the body cannot run the binary itself. Same content as the old command (the seats' runtime). A missing or unreadable file keeps the seat's current entries (the existing "E1 not usable" report), so a body that starts before the first publish changes nothing. The sitting's on-demand pass (integrations/apply-harness-entries) reads the same file after Delta's "install done".

Throughline step 3 (2026-11-14, Rivalin, Throughline >= 0.21.0, ADR 0074): `configureHarnesses` runs `throughline install --own-files`, which places only Throughline's own files (`~/.claude/commands/tl.md`, `sc-detail.md`, `~/.codex/skills/throughline/`) and writes no CLI file (`~/.claude/settings.json`, `~/.codex/hooks.json`, `~/.codex/config.toml`, `~/.cursor/hooks.json`, `~/.grok/hooks/throughline.json`). Throughline's hooks and codex `features.hooks` reach the seat only through its E1 (the `throughline` E2 item), so an explicit codex `hooks = false` now stays false. The image takes `throughline@latest`; the body that carries this call is built with Throughline >= 0.21.0 (checked in the build log), and an older body keeps plain `install`. A fresh seat's hook order follows E2 (Throughline's cursor sessionStart item after the Cursor instructions item, as noted at the third switch); existing seats keep every position.

Sixth switch (Caveat, 2026-11-14, Noah, caveat-cli >= 0.21.20, PR96): E2 item `{ "product": "caveat", "command": ["node", "/srv/bellteam/shared/tools/caveat/current/node_modules/caveat-cli/dist/caveat.js", "harness-entries", "--json", "--harness", "codex", "--harness", "grok"] }`, placed after `rtk` and before `approval-box`. `current` is a symlink in the shared tool directory (placed 2026-11-14 to 0.21.20, README there); Caveat's E1 names the path it was run from, so the seat entries point at `current/` and a Caveat upgrade or rollback re-points the link without a BellTeam body change or a seat rewrite. E1 carries the codex and grok MCP entry (`node --disable-warning=ExperimentalWarning <caveat.js> mcp-server`), the codex hooks UserPromptSubmit/PostToolUse/Stop (`owns.commandIncludes`: `caveat.js`, `caveat.mjs`) and codex `features.hooks` (allowlisted, absent-only). Seat-visible change (intended, the version upgrade itself): the codex/grok `caveat` MCP moves from `/usr/local/bin/node .../caveat/0.21.18/...` to `node .../caveat/current/...` (= 0.21.20), and the three codex Caveat hooks move in place from an old 0.21.4 copy under Noah's work directory to `node .../caveat/current/...`; their Codex trust is re-issued by the general trust row. Every other item stays byte-equal. After LIVE, Molly sends Noah ONE "applied"; Trony's startup maintainer (`maintain_caveat_entry`, which expects the 0.21.18 path) retires through its owner.

Seventh switch (Lattice code graph, 2026-11-16, a230; contract from Snow White a225): E2 item `{ "product": "lattice", "file": "/app/config/lattice-harness-entries.json" }`, placed before `throughline` (MCP only at first; the official `lattice hooks emit` prompt hook joined it on 2026-12-08 (t07: claude, codex, cursor; 0.124.0: grok and antigravity, Owner 5-harness symmetry), as one more E1 hook set of the same product, so the E2 position still does not move). E1 is a static file in the image, owned by the Lattice module (Flora): MCP server `lattice-code-graph` = `/usr/local/bin/lattice-mcp` for claude, codex, grok, cursor and gemini. The Dockerfile links that path to the bundled `@quolu/lattice` bin and installs `scripts/lattice-sensor-init` beside it ([Lattice L22, L23](../lattice/README.md)). Seat-visible change (intended): every seat gains one MCP server; nothing existing moves. Production proof for the task: a member seat answers `lattice_sensor_callers` on its own clone.

| Function | Role |
| --- | --- |
| `parseEntries(product, value)` | E1 v1.1 check: schema, product name, `mcpServers` shape, six accepted MCP harness keys, including the legacy Gemini alias. `hooks` (claude, codex, cursor, grok), `settings` (object of objects), `owns.commandIncludes`. `permissions.cursor.allow` (array of strings) is returned as `cursorAllow`; any other permissions harness or key is returned in `skipped` and reported by the caller (the rest of the product applies). A `permissions` that is not an object throws. |
| settings | Fixed allowlist: `codex` `features.hooks: true` only. Inside the codex app-server pass, `config/read` shows the key; only when it is absent (not `false`) `config/batchWrite` `features.hooks` `true` (`upsert`, `~/.codex/config.toml`) is sent. An explicit false stays false and is not recorded. Any other settings key or value is reported and skipped; the rest of the product still applies. Recorded as `codex:settings:features.hooks` in `applied.json`. |
| `mergeEntry(current, entry)` | The E1 merge rule: E1's declared keys win, existing undeclared keys stay, `env` merges by key (E1 wins), `env:{}` clears nothing. claude/grok/cursor/gemini/antigravity write the merged whole entry. |
| `configureHarnessEntries(home, deps)` | Per product (E2 order) and per (server, harness): read the seat's current entry, write only when it differs, then record `harness:server` in `applied.json`. An invalid or missing E1 leaves that product's state and record untouched (a missing file is reported as missing, not as a schema error). A failed entry is reported and not recorded; the rest continue. Reports are the seat child's stderr lines; `SeatRuntime.call` forwards them to the body log (docker logs), stdout carries only the JSON answer (Z8 lab (4), 2026-11-14). Because these lines reach docker logs, a report never quotes a failed CLI call's message or a JSON parse error (both can carry entry tokens/headers/env): `safeMessage` gives product, harness, program and exit code only; `codexAppServer` errors carry only the exit code (`CODEX_APP_SERVER_EXITED: <code>`, stderr is drained, never kept), the fixed `CODEX_APP_SERVER_TIMEOUT` (a request unanswered for 30 s: the child is killed and every later request fails at once) or the JSON-RPC error code (`CODEX_APP_SERVER_ERROR: <code>`), and every `configureHarnesses` report (products MCP and hooks, Cursor, Aiterm) goes through `safeMessage`. |
| claude | read `~/.claude.json` `mcpServers[name]`; write `claude mcp remove <name> --scope user` (only if present) then `claude mcp add-json <name> <json> --scope user` If that add fails after the remove, the previous entry is added back the same way (`replaceOrRestore`), and the error is reported. The same holds for grok's remove/add. The seat never loses the server. |
| codex | `codexAppServer` (exported from rtk-hooks.mjs): `config/read` compares only the keys E1 declares (env: only E1's env keys); write `config/batchWrite` `mcp_servers.<name>`, `upsert` (undeclared keys stay), then read back. |
| grok | read `grok mcp list --json` (scope `user`); write `grok mcp remove` then `grok mcp add --scope user` for `command`/`args`/`url`/`env`/`headers`/`enabled: true`. `grok mcp add` has no flag for `startup_timeout_sec` (or any other key): a differing entry with such a key is reported, never hand-edited into the TOML. An identical entry (today's xarticle, `startup_timeout_sec: 60`) is verified and written nothing. |
| cursor, gemini, antigravity | `~/.cursor/mcp.json` and `~/.gemini/config/mcp_config.json`: `mcpServers[name]` merged through `writeAtomic`, every other key kept. For a server with both targets, `antigravity` takes precedence over legacy `gemini`. |
| claude, codex hooks | `~/.claude/settings.json` `hooks.<event>` and `~/.codex/hooks.json` `hooks.<event>`: arrays of native groups. An existing item is the product's when its `command` equals an E1 command or contains an `owns.commandIncludes` substring. The i-th existing item is replaced in place by the i-th E1 item (`{...existing, ...E1}`: E1's declared fields win, undeclared item fields stay; the group's metadata stays, and so does its `matcher` unless the group holds only this product's items, in which case it takes E1's `matcher`, so a changed E1 matcher (Ratchet 0.2.0 wrapper v13: `Bash` to `Bash|Edit|Write|MultiEdit`) reaches a seat that already has the hook; a group shared with user hooks keeps its own `matcher`); E1 items beyond that are appended as E1 groups. More existing items than E1 items reports an error for that harness and writes nothing. Written through `writeAtomic` only when the content differs. |
| cursor hooks | `~/.cursor/hooks.json` `hooks.<event>`: arrays of native items, same matching and replacement; `version: 1` is added when the file is written and has none. |
| grok hooks | The whole E1 `hooks.grok` content is `~/.grok/hooks/<product>.json` (one writer per product, same 2-space JSON + newline as before), written only when the bytes differ. |
| Codex trust | After the codex hook pass, for each E1 codex command `trustCodexHook` reads `hooks/list` and writes `hooks.state.<key>.trusted_hash/enabled` through `config/batchWrite` only for an untrusted or disabled handler, then reads back. Items are only replaced in place or appended, so no other handler's position moves. An unchanged, trusted seat gets `hooks/list` only. |
| applied.json (hooks) | `<harness>:hooks:<event>` per applied event (`grok:hooks` for the grok file) under the product. Ownership of existing items is decided by the rule above, not by this record. |
| transform (`wrapEntry`) | For an E2 item with `wrap: 'mcp-lazy'` and a truthy `relay` (`configureHarnesses` passes `await relay()`: `aitermRelay`, the executable `/usr/local/bin/mcp-lazy` or `null`), each parsed MCP entry is replaced by the stdout of `<relay> wrap-entry --json --relay <relay> --env MCP_LAZY_CACHE_DIR=<home>/.cache/mcp-lazy/<product>-<harness> --env MCP_LAZY_IDLE_STOP=<the E2 item's optional `idleStop`, a Go duration such as `10m`; default `0`, never stop>` run through the injectable `run` (argv only, no shell; stdin = the raw entry JSON, written through the child's stdin and also given to an injected `run` as `options.input`, because `execFile` has no stdin option). A failed or non-object transform is reported with `safeMessage` (program and exit code, never the entry) and that entry is skipped: the seat keeps its current entry and the record omits it. No `relay`: the raw entry. A `wrap` value other than `mcp-lazy` makes the product's E1 unusable. The program part of an E2 `command` also takes `{home}`. |
| cursor permissions (`appendCursorAllow`) | `~/.cursor/cli-config.json` `permissions.allow`: each E1 item the seat lacks is appended in E1 order; other items, `deny`, every other key and key order stay. Written through `writeAtomic` (2-space JSON + newline, the same format the file holds today) only when an item is added; `deny: []` is added when absent and the file is created as `{ "permissions": { "allow": [...], "deny": [] } }`, the shape Approval Box's own setup wrote. A non-array `allow` is reported and the file stays. `cursor:permissions` is recorded in `applied.json` under the product. Nothing is removed. |


## Generic Aiterm entry (a532b2 stage 5, 2026-11-23)

Aiterm (aiterm-mcp 0.70.109) publishes one generic entry in place of the three execution entries and the E1 printer BellTeam used; BellTeam moves onto it before Aiterm drops the old ones (Aiterm drops them in one release after Molly reports one working period on the new entry and Kiro's stop is live).

| Function (src) | Input → output | Change |
| --- | --- | --- |
| `isNativeRegistration(args)`, `isGenericEntry(file)` (aiterm-native.mjs) | registration args → boolean | one test for "the parent's own Aiterm registration": the `--execution-interrupt` marker (old entry) or an `args[0]` named `native-entry.*` (new entry). Used by `relayedAiterm`/`configureHarnesses` (harness-config.mjs), `standbyAitermOptions` (aiterm-generation-client.mjs), `aitermConnectionRegistration`, `aitermEntryVars` |
| `nativeEntry(root)` (aiterm-hooks.mjs) | Aiterm root → `native-entry` path, else the old `execution-native-server` path | picks the entry from the root's `exports` |
| `aitermExecutionRegistration` | image root → `{command, args}` | with `native-entry`: args `[entry, --state-root, --socket, --steer-provider]` from its `localScope()` (no marker flag; the entry accepts and ignores it); without: the old args with `--execution-interrupt`, scope from `execution-parent-worker` |
| `aitermConnectionRegistration` | registration + captured runtime → per-connection args | `args[0]` = the captured runtime's `native-entry`, else its old entry (marker added); a runtime older than 0.70.109 therefore keeps working under a newer body |
| `aitermEntryVars` | registration args → E2 values | `parseNativeEntryArguments` of `native-entry`, else `parseNativeExecutionArguments` (same `expectedScope`/`providerFile`) |
| `parseEntries('aiterm', …)` (harness-entries.mjs) | E1 document | accepts schema `aiterm.hook-entries.v1` (same body as `bellteam.harness-entries.v1`) for product `aiterm` only |
| E2 `aiterm` (config/harness-products.json) | command | `aiterm-setup hook-entries --json …` (was `harness-entries`) |

Data flow: unchanged in shape. The image's Aiterm root → registration args (scope, provider) → seat MCP files (written by the single CLI-file writer) and, per connection, the captured runtime's entry; E2 reads the same args → `hook-entries` → E1 → CLI hook files. State: no new state; a seat registered with the old entry (marker flag) is still recognised until the next registration pass rewrites it with `native-entry`.
Failure and fallback: a root without `native-entry` takes the old path unchanged (nothing is refused). The Dockerfile fails the image build if the installed aiterm-mcp has no `./native-entry` export, so the E2 `hook-entries` call never runs on an Aiterm that lacks it. `restart_required`/trust handling is unchanged.
Proof: test/aiterm-hooks.test.mjs (new entry, old-root fallback, connection per runtime, entry vars), test/harness-entries.test.mjs (schema, E2 command, the frozen E1 through `hook-entries`).

No Codex binary in the home (a532b2s5f, 2026-11-23, Tronie's ruling): users install their own CLIs, so a home without Codex is normal. In `configureHarnessEntries` (src/harness-entries.mjs) the Codex app-server start fails with `spawn codex ENOENT`; the MCP/settings block and the hook trust step (`trustCodexHook`) then report the Codex step as skipped ("Codex が入っていないため … 省きました"), never as a failure. The hook file is still written and its entries are recorded; the next pass after Codex is installed trusts the hooks. Any other app-server error is still reported as before.
