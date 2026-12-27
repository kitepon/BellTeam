# Contributing to BellTeam

Thank you for your interest in contributing to BellTeam!

## Scope & Architecture

BellTeam is organized as a modular self-hosted server (`src/`) paired with native clients across 6 OSes (`ios/`, `android/`, `linux/`, `windows/`). Before making changes, review:
- [docs/current-design.md](docs/current-design.md) — current architecture and module contracts
- [docs/server-installation.md](docs/server-installation.md) — server installation and runtime layout

## Workflow

1. Fork or branch from `main`.
2. Keep each PR focused on one complete, self-contained fix or feature.
3. Update relevant tests and module documentation (`docs/`) in the same PR.
4. Run the test suite locally before opening a pull request:
   - Server/Node tests: `npm test`
   - Localization parity: keep `Strings.*.resx` and `Localizable.xcstrings` keys aligned across all 43 supported locales.
5. Open a pull request against `main` with a clear summary of the root cause (for bug fixes) and verification results.

## License

By contributing, you agree that your contributions will be licensed under the [MIT License](LICENSE).
