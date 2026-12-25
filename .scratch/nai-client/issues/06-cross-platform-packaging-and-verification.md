# 06: Native macOS Bundle, Cloud Windows Installer CI & Adversarial Audit

**What to build**: Configure Tauri v2 icons, permissions, capabilities, and bundling metadata; build and verify the native macOS `.app` / `.dmg` bundle locally; add a reproducible GitHub Actions workflow (`.github/workflows/release.yml`) that compiles Windows x64 NSIS `-setup.exe` and `.msi` installers on `windows-latest` alongside macOS `.dmg` on `macos-latest`; and run end-to-end adversarial verification documented in `TESTING.md` and `README.md`.
**Blocked by**: #05 Three-Pane Desktop Workbench, 2D Character Stage & Fullscreen Gallery UI

## Acceptance Criteria
- [ ] `cargo test` and `pnpm test` pass 100% across all Wire Parity, Pricing & Guardrail, Metadata Round-Trip, Queue/XY, and UI suites with zero paid API calls.
- [ ] Local macOS Tauri production build (`pnpm tauri build` / `cargo tauri build`) succeeds and produces a working native macOS `.app` (and `.dmg`) bundle.
- [ ] `.github/workflows/release.yml` defines a complete matrix build for `windows-latest` (`x86_64-pc-windows-msvc` NSIS `.exe` + WiX `.msi`) and `macos-latest` (`aarch64-apple-darwin` `.dmg`) triggered on `workflow_dispatch` and `v*` tags, paired with `scripts/publish-github.sh` for one-command GitHub repository push & CI trigger.
- [ ] `README.md` and `TESTING.md` document setup, security guarantees (OS Vault token storage, open PNG archive), test execution outputs, and Windows installer build artifacts.

## Out of Scope
- Apple Developer ID notarization / Windows EV code-signing certificates (documented as optional CI secrets).
