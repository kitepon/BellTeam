# 内蔵ブラウザ（browser）

担当：インク（`bot-16925e6c`）。BellTeam のオンデマンド隔離 Chromium サイドカー制御、`builtin` / `external` 切替、3 種のプロファイル（`owner` 直接ログイン / `shared` / `per_bot`）分離、Bot 向けブラウザ操作 MCP（`seat-mcp` 相乗り）、および指揮官向けライブ映像配信・操作引き継ぎ（案A：CDP Screencast ＋ パネル側アドレスバー・タブ切替・OAuth ポップアップ自動追従）を所有する。

全体計画とデータフローは [workspace-files-and-html-preview-plan.md](../../workspace-files-and-html-preview-plan.md) を参照。接続情報は [module.json](module.json) から [全体機能図](../../feature-map.md) へ合成する。

## 公開窓口（`provides`）

| 公開窓口 | 入力 | 出力・所有 |
| --- | --- | --- |
| `browser-mcp` | 内部 `seat-mcp` 経由の `browser_open`, `browser_navigate`, `browser_snapshot`, `browser_interact`, `browser_screenshot`, `browser_handoff_to_owner`, `browser_close` | `(builtin \| external) × (owner \| shared \| per_bot)` を解決し、タブ所有権バインディングの下でページ操作を実行 |
| `browser-live-ws` | オーナー認証済み `/api/browser/sessions*` および `WS /api/browser/sessions/:id/ws` | CDP Screencast フレーム配信、マウス／キー／タッチ／1行テキスト流し込み入力、URL・戻る/進む・タブ切替（OAuth ポップアップ追従）、プロファイル 1（`owner`）の直接ログイン起動を提供 |
| `browser-settings` | `GET/PATCH /api/settings/browser` および Bot 個別 `browser` 上書き設定 | 共通ブラウザ設定（既定 `builtin` × `shared`）と Bot 単位の上書きスキーマ・検証 |

[接続情報](module.json) / [共通の変更手順](../../module-ownership.md)
