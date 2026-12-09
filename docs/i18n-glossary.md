# BellTeam Canonical i18n Glossary & Translation Rules

Canonical source of truth for Step 2 multi-language localization across Apple (`ios/`), Windows (`windows/`), Linux (`linux/`), Android (`android/`), Workspace & Browser Web Panel (`src/workspace/`), Server/Onboarding (`src/onboarding.mjs`, `config/setup-guide.json`), Store listings (App Store Connect & Google Play Console), and product pages.

Target locale list: [`config/i18n-locales.json`](../config/i18n-locales.json) — **43 LTR locales** (`ja` source + 42 target LTR languages = App Store Connect ∩ Google Play Console, excluding RTL).

## 1. Global Rules (Owner Ruling 2026-11-28)
1. **Source language**: Japanese (`ja`). All catalogs derive from the `ja` source strings.
2. **OS locale by default, plus an in-app picker** (Owner Ruling 2026-12-09): Display language follows the OS / browser locale automatically (`CurrentUICulture` / `Locale.current` / `navigator.language`) while the Settings choice is `System`. Every client also has an in-app Settings language picker listing `System` + all locales of `config/i18n-locales.json` in their native autonyms (日本語, English, 한국어, 简体中文, Deutsch, ...). The choice is persisted locally on the device and, when it overrides `System`, sent as the `Accept-Language` header on BellTeam API calls. **Switching MUST apply immediately, with no app restart, on every client** (Owner Ruling 2026-12-09 09:49 JST): every screen, label, navigation title, button and alert changes at once, and the API is re-read with the new `Accept-Language`. An "applies at next launch" footnote is not allowed. Apple (`ios/BellBot/BellBot/Core/AppLanguage.swift`): stored in `UserDefaults` and `AppleLanguages`; `LiveBundle` answers every lookup from the chosen `.lproj`, the app-wide `String(localized:)` reads that same bundle and locale, `LiveLanguage` rebuilds each window root, and no localized string is cached in a `static let`; autonyms come from `Locale.localizedString(forIdentifier:)` of each locale itself.
3. **Never change UI layouts per language**: Every translation must fit within the UI slot constraints recorded in `.resx` `<comment>` annotations (`scripts/i18n --annotate`) or Apple `scripts/apple-string-sites.py`. Prefer concise, natural phrasing over literal word-for-word translation when buttons/tabs/badges have tight widths.
4. **Preserve all format placeholders**: Keep `{0}`, `{1}`, `%@`, `%lld`, `\(...)`, `{{name}}`, URLs, and code identifiers exact. Never translate keys, protocol strings, or CLI flags.
5. **Do not translate user/AI conversation content**: Only product UI, system notices, error messages, onboarding guides, and store/web copy are localized.
6. **Legal pages**: Japanese remains the legally binding source; localized legal/privacy text must be marked as a reference translation.

## 2. Canonical Product Terminology

### Proper Nouns — Keep Unchanged Across All Languages
| Term | Rule |
|---|---|
| `BellTeam` | Never translate or transliterate |
| `Lattice` | Never translate (product/chart engine name) |
| `Approval Box` | Keep `Approval Box` in English & Latin-script locales; Japanese keeps `決裁箱` |
| `Aiterm` / `Throughline` / `Call Bridge` | Proper tool names; keep unchanged |
| `Claude Code` / `Codex` / `Grok` / `Cursor` / `Antigravity` | AI harness names; never translate |
| `App Store` / `Google Play` / `TestFlight` / `GitHub` / `Docker` / `Tailscale` / `Cloudflare Access` | Third-party product names; keep unchanged |
| `MCP` / `SSH` / `QR` / `LAN` / `JSON` / `Markdown` / `Git` / `Diff` | Technical acronyms; keep standard form |

### Core UI Concepts (Japanese Source -> English Reference -> Guidance for Other Locales)
| Japanese (`ja`) | English (`en`) | Guidance |
|---|---|---|
| オーナー | Owner | Human administrator of the BellTeam server |
| メンバー / Bot | Member / Bot | Keep consistent with surrounding context (`Bot` when referring to AI seat, `Member` in team roster) |
| 席 | Seat | Running AI instance/slot for a Bot |
| ルーム | Room | Group view/broadcast channel |
| 予定 / 自動実行予定 | Schedule | Recurring or one-shot scheduled task |
| 工程表 | Chart / Plan Chart | Lattice dependency chart (use short label on tabs/buttons) |
| 工程 | Task | Single task on a Lattice chart |
| 前工程 | Predecessor | Same-chart dependency |
| 接続 | Connection | Cross-chart or schedule dependency |
| ブロック | Blocked | Last-resort external wait state |
| 決裁箱 | Approval Box | Owner decision/approval queue |
| ワークスペース | Workspace | Bot file tree, editor, diff, preview, and browser panel |
| 内蔵ブラウザ | Built-in Browser | Isolated Chromium sidecar browser |
| 変更ファイル | Changed Files | Git diff bottom dock in Workspace |
| 共有 / オーナー専用 / Botごと | Shared / Owner only / Per Bot | Built-in browser profile modes |
| 操作を引き継ぐ / 引き継ぎ完了 | Take over / Hand back | Live browser owner handoff controls |
| ユーザー規範 | User Rules | Owner's custom rules applied to all Bots |
| 共通規範 | Common Rules | BellTeam built-in product rules |
| 購読 / 購読する / 購入を復元 | Subscription / Subscribe / Restore Purchases | Use platform-standard store terminology |
| 参加コード | Join Code | Copyable LAN entitlement verification code |
| 更新 | Update | BellTeam container/module self-update |
| 端末 | Device / Machine | Registered remote host machine (Mac/Windows/Linux) |
| 権限 / 承認 | Permission / Approval | Runtime tool execution approval |

## 3. Overflow & QA Checklist (Required Before PR)
- Every locale in `config/i18n-locales.json` has 100% key coverage and matching placeholder arity.
- Automated no-hardcoded-Japanese guard tests pass.
- Representative long-string locales (e.g., `de`, `fr`, `ru`, `el`, `fi`, `vi`) plus `en`, `zh-Hans`, `ko` are checked via automated screenshot/render tests for truncation or overflow.
