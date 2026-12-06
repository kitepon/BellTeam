# Chrome Ops MCP との接点

担当：イサベル（`bot-2e8ca15c`）。製品正本は [kitepon/chrome-ops-mcp](https://github.com/kitepon/chrome-ops-mcp) の `docs/ARCHITECTURE.md`。内部図は複製しない。

Lattice や Aiterm と同じく単独で動作・配布される標準外部製品として扱い、BellTeam 本体は公開契約ポート `chrome-ops.mcp (page/snapshot/interact/devtools/extensions)` のみを参照する。

| 区分 | 内容 | BellTeam 側の使い手 |
| --- | --- | --- |
| ページ操作契約（`external` モード用） | タブ作成・遷移（`navigate`）、アクセシビリティ／DOM スナップショット（`snapshot`）、要素操作（`interact`）、スクリーンショット取得（`screenshot`） | `browser`（インク） |
| 開発者・監査契約（既存維持） | Console / Network 観測（秘密ヘッダ自動マスク済み）、`runtime_evaluate`、Unpacked Chrome 拡張の `extension_dev_load` / `reload` / `errors` / `remove` | Chrome 拡張開発・監査席 |

[接続情報](module.json) / [共通の変更手順](../../module-ownership.md)
