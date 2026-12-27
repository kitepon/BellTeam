# Changelog

All notable changes to BellTeam are documented in this file.

## [Unreleased]

### Added
- **Android Tablet 2-Pane Layout (`>= 600dp`)**: Responsive split-pane conversation and settings layout on Android tablets, matching iPad multi-pane ergonomics.
- **GitHub OSS Showcase & Documentation**: Full `README.md` / `README.ja.md` parity, Observed Worlds banner (`.github/og.png`), `SECURITY.md`, `CONTRIBUTING.md`, and `CHANGELOG.md`.

### Changed
- **Cross-OS Post-Removal Parity (`F19`)**: Unified child-device revocation across all 6 OSes (iPhone, iPad, Mac, Android, Windows, Linux) to return removed devices to the first screen with consistent 43-locale confirmation copy.
- **WCAG AA `>= 4.5:1` Contrast Across 6 OSes (`F11`)**: Darkened active status, badge, inline-code, and placeholder tokens across Apple (`ShareExtension` included), Android, Linux (`Theme.axaml`), and Windows.
- **Server-Side `/api/models` Localization (`F27`)**: Localized `GET /api/models` error responses across all 43 locales via `Accept-Language`.

### Fixed
- **Parent Handover & Role Polling (`F8`, `F9`)**: Unified `PassStore` on Apple Settings handover so subscription and approval controls refresh immediately, and added 5-second parent-demotion polling on Android and Linux.
- **Edit Member Wrapping & Return-Link Clarity (`F21`, `F26`)**: Switched `Edit Member` status rows to a wrapping 2-column `Grid` on Android/Linux/Windows and removed contradictory same-LAN error text from the Android cross-network return-link card.
- **Apple AI Status Spacing & Japanese Copy (`F24`, `F27`)**: Added space separation before `(N more)` in space-delimited locales and unified Japanese `詳細設定` copy to `決裁箱`.
