# 0002. Open PNG Archive Directory, Bundled SQLite Index, and OS Credential Vault

Date: 2026-12-25
Status: Accepted

## Context

Creators running high-volume NovelAI sessions need three local persistence guarantees that the official web tab cannot offer simultaneously:

1. **Zero Lock-In Image Persistence**: Every generated image must remain a standard lossless PNG carrying NovelAI's embedded metadata chunks (`Comment`, `Description`, `Software`, `naidata`, and alpha LSB stealth payloads) inside an ordinary user-selected folder accessible directly from Finder, Windows Explorer, Eagle, or Pixcall.
2. **Instant Structured Querying & Deduplicated Caching**: Searching thousands of Archived Images by Danbooru tag, model, seed, or star rating—and permanently caching `/ai/encode-vibe` vectors by SHA-256 hash—cannot rely on rescanning raw PNG headers on every query.
3. **Zero Plaintext Credential Exposure**: The user's NovelAI Persistent API Token (`pst-...`) grants direct paid Anlas spending authority and must never be written to plaintext JSON files, environment dumps, or SQLite tables.

## Decision

Split local persistence across three purpose-built stores:

1. **OS Credential Vault (`keyring`)**: Store and retrieve the Persistent API Token exclusively via macOS Keychain and Windows Credential Manager (with an isolated ephemeral mock implementation injected only during headless automated tests).
2. **Open Lossless PNG Directory**: Write generated PNG bytes verbatim to the user-configured archive folder without re-encoding pixels or stripping metadata chunks.
3. **Sidecar Bundled SQLite Database (`rusqlite` bundled)**: Maintain structured relational tables for settings (non-secret), permanent SHA-256 Vibe encodings, Snippets, Character Cards, Wildcards, Generation Queue state, and Archived Image search metadata pointing to file paths in the open archive directory.

## Alternatives Considered

- **Private Blob Database / IndexedDB Only**: Fast to query inside one app, but locks artwork inside an opaque database container and breaks external asset managers and drag-and-drop sharing.
- **Filesystem-Only Scanning Without Sidecar Database**: Avoids index synchronization, but makes tag search, multi-recipe queue crash recovery, and `(image_sha256, model, params_sha256)` Vibe cache lookups O(N) over disk files.
- **Encrypted Local Config File With App-Embedded Key**: Simpler cross-platform code path than OS keyrings, but security through an app-embedded symmetric key is trivially reversible compared to macOS Keychain and Windows Credential Manager.

## Consequences

- **Easier**: Instant sub-10ms gallery filtering, permanent zero-rebill Vibe caching, seamless interoperability with external art tools, and OS-enforced secret storage.
- **Harder**: Index queries must gracefully tolerate files moved or deleted externally by the user in Finder or Explorer (marking missing files or re-indexing on demand).
- **Ruled out**: Storing API tokens in SQLite or re-compressing NovelAI output PNGs during archiving.
