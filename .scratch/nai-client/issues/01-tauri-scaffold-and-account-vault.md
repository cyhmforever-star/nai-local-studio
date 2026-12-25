# 01: Tauri v2 Scaffold, Hexagonal StudioCore Seam & OS Account Vault

**What to build**: Bootstrap the cross-platform Tauri v2 workspace (Rust core + React/TypeScript frontend), establish the hexagonal `StudioCore` facade with an injectable `NovelAiGateway` trait and zero-Anlas `FakeNovelAiGateway`, persist the user's Persistent API Token (`pst-...`) in the OS credential vault (with an isolated in-memory/file mock for headless tests), initialize the bundled SQLite store and open archive directory setting, and wire live account status (`GET /user/subscription`: Anlas balance, Opus tier, and V5 Usage Battery) to the desktop topbar and Settings/Vault modal.
**Blocked by**: None (can start immediately)

## Acceptance Criteria
- [ ] `cargo test` passes a headless integration test initializing `StudioCore` with `FakeNovelAiGateway`, saving/redacting a Persistent API Token without writing plaintext tokens to SQLite or config JSON, and decoding `/user/subscription` responses into Opus tier, Anlas balance, and V5 Usage Battery state.
- [ ] Bundled SQLite (`rusqlite` with `bundled` feature) initializes migrations cleanly on startup for settings, vibe cache, snippets, character cards, wildcards, queue history, and archived image index.
- [ ] Frontend (`pnpm build` & `pnpm test`) renders the desktop topbar showing connection status, Anlas balance, Opus badge, V5 Usage Battery indicator, Anlas Guardrail toggle, and Token Vault modal communicating via typed Tauri IPC commands.

## Out of Scope
- Image generation endpoints, prompt expansion, reference image preprocessing, queue execution, and gallery indexing.
