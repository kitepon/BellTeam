# BellTeam Brand App Icon Assets

オーナー確定デザイン（**パターン3：エージェント・メッシュ・ベル × 中央司令塔六角形コア**）のマスターベクター一式（`viewBox="0 0 1024 1024"`）。

## バリエーションと用途マッピング

| ファイル | バリエーション | 主な用途・配布先 |
|---|---|---|
| `bellteam-icon-dark.svg` | **メイン・ダーク版**（濃紺フルブリード背景） | iOS / macOS `AppIcon.appiconset` (`bellbot-icon.png` 正本)、Windows `BellTeam.ico`（`scripts/build-windows-icon.ps1` の入力元）、Linux `.desktop` / AppImage アイコン、App Store / Play Store 提出用 1024px |
| `bellteam-icon-transparent.svg` | **背景透過版**（エンブレム単体） | Android Adaptive Icon Foreground（背景レイヤーは `#0B0E1D` 単色または放射グラデ推奨）、Web UI ヘッダー・スプラッシュ画面、README・LP |
| `bellteam-icon-light.svg` | **ライトモード版**（`#F8FAFC` 背景 × `#0F172A` コア） | iOS 18+ / macOS ライト外観アイコン、白背景ドキュメント・プレゼン資料・ストアバナー |
| `bellteam-icon-monochrome.svg` | **単色モノクロ・テンプレート版**（`currentColor`） | macOS メニューバー（Template Image）、Windows システムトレイ、Android 通知ステータスバー（`ic_stat_bellteam`）、16px/32px モノクロファビコン |

## カラーパレット仕様

* **ダーク背景：** `#070914` → `#0D1126` → `#1E1B4B`（放射グラデーション）
* **メッシュ・グラデーション（ダーク/透過）：** `#4F46E5`（Indigo）→ `#8B5CF6`（Violet）→ `#E879A0` → `#FB7185`（Coral Rose）
* **ライト背景：** `#F8FAFC`（Soft White）
* **中央司令塔コア：** ダーク/透過 `#FFFFFF`、ライト `#0F172A`

## 各プラットフォーム展開メモ

1. **Apple（ラピ担当）：**
   * `bellteam-icon-dark.svg` を 1024×1024 PNG 化して `ios/BellBot/BellBot/Assets.xcassets/AppIcon.appiconset/bellbot-icon.png` を差し替え（iOS 18+ の Light / Dark / Tinted 対応を行う場合は `light` / `monochrome` も併用）。
   * macOS メニューバー用には `bellteam-icon-monochrome.svg` を Template 化して利用。
2. **Windows（アニス担当）：**
   * 上記 `bellbot-icon.png` 更新後、`pwsh scripts/build-windows-icon.ps1` を実行すると `windows/BellTeam.App/Assets/BellTeam.ico`（16〜256px 8サイズ）が自動生成される。
   * トレイアイコン・通知用には `bellteam-icon-monochrome.svg` を利用。
3. **Android / Linux（ネオン担当）：**
   * Android Adaptive Icon は `bellteam-icon-transparent.svg` を安全域（約 66% スケール）で Foreground、`#0B0E1D` を Background に配置。通知ステータスバーには `bellteam-icon-monochrome.svg` を白単色ベクタードロワブル化。
   * Linux は `bellteam-icon-dark.svg`（または 512px/256px PNG）をデスクトップアイコンへ配置。
4. **Web UI：**
   * `bellteam-icon-dark.svg` / `bellteam-icon-transparent.svg` をそのまま SVG favicon・ログイン画面ブランドマークに利用可能。

※ なお、オーナー手元のチャット上には同じ4種の高解像度ラスタ（AI生成版）も出力済み。ベクター SVG からのラスタライズ、またはオーナーから共有される高解像度 PNG 差し替えのどちらでも運用可能。
