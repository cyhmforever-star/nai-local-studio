# 0001. Tauri v2 Native Desktop Runtime with Cloud Windows Packaging

Date: 2026-12-25
Status: Accepted

## Context

The client must run as a standalone desktop application on both macOS and Windows, storing Persistent API Tokens securely in OS-native credential vaults, reading and writing lossless PNGs directly to open user directories, indexing Archived Images and Snippets in a fast local relational store, decoding binary MessagePack denoising streams and alpha-channel LSB stealth metadata without UI frame drops, and avoiding browser CORS constraints against NovelAI endpoints.

Development and primary verification take place on macOS (Apple Silicon), while Windows installers must also be produced reliably without brittle C/C++ cross-linker workarounds on macOS.

## Decision

Adopt **Tauri v2** (Rust core engine + React/TypeScript workbench UI) as the desktop runtime:

1. Keep all NovelAI wire-protocol parity logic, MessagePack stream decoding, image Lanczos3 resizing/bucketing, PNG text/stealth metadata parsing, Generation Queue scheduling, Anlas Guardrail calculation, XY Matrix Sweep sheet composition, OS credential storage, and local relational indexing inside the Rust core behind the `StudioCore` boundary.
2. Build and verify the native macOS `.app` / `.dmg` bundle locally on macOS.
3. Produce signed/unsigned Windows `.msi` and NSIS `-setup.exe` installers (alongside macOS `.dmg`) via an automated GitHub Actions release matrix running natively on `windows-latest` and `macos-latest`.

## Alternatives Considered

- **Electron with Node built-in SQLite and `safeStorage`**: Enables single-machine packaging of Windows `.exe` artifacts directly from macOS without a Windows CI runner, but increases bundle size from ~15 MB to ~110 MB, adds ~150 MB baseline memory overhead, and sacrifices Rust's deterministic CPU throughput for Lanczos3 reference bucketing, column-major alpha LSB stealth extraction, and XY Matrix Sweep image stitching.
- **Local Web Server + System Browser**: Eliminates desktop packaging entirely, but fails the standalone native desktop window requirement and weakens OS-level file drag-and-drop and native credential integration.
- **Local macOS-to-Windows Rust Cross-Compilation (`cargo-xwin` + `nsis`)**: Avoids cloud CI, but linking Windows WebView2, native keyring bindings, and bundled SQLite from macOS introduces fragile toolchain drift compared to native `windows-latest` builds.

## Consequences

- **Easier**: Lightweight (~15 MB) native binaries on both macOS and Windows; high-speed binary image manipulation, MessagePack streaming, and PNG chunk/stealth parsing in Rust; clean hexagonal `StudioCore` unit and integration testing via `cargo test` with zero browser overhead.
- **Harder**: Requires a local Rust toolchain on the development Mac and pushing tags/branches to GitHub Actions whenever a fresh Windows installer artifact is needed.
- **Ruled out**: Pure static browser deployment without the Rust host process.
