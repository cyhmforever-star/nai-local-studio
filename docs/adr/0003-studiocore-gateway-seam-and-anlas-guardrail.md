# 0003. Hexagonal StudioCore Gateway Seam and Zero-Anlas Preflight Guardrail

Date: 2026-12-25
Status: Accepted

## Context

Achieving 1:1 parity with NovelAI's V5 and V4.5 web client requires complex client-side logic—model-specific Quality Tags and UC Presets, V5 automatic `teXt:` extraction, multi-character spatial coordinate normalization, V5 Medium-to-High Effort Mode promotion under Precise Reference, 97-bucket and 3-bucket Lanczos3 resizing, MessagePack stream parsing, alpha-channel LSB stealth metadata extraction, sequential queue backoff, and XY Matrix Sweep composition.

Testing this logic against live `image.novelai.net` endpoints on every test run would burn real paid Anlas, require live credentials in CI, and make rate-limit or `5xx` drop edge cases impossible to verify deterministically. At the same time, users with Opus subscriptions need hard protection against accidentally crossing out of the 0-Anlas free window during batch runs, Precise Reference conditioning, uncached Vibe encoding, or XY Matrix Sweeps.

## Decision

1. **Single Public Testing & Architecture Seam (`StudioCore` + `NovelAiGateway`)**:
   - Encapsulate all domain preprocessing, pricing, caching, metadata parsing, queue orchestration, and XY composition inside a stateful Rust `StudioCore` facade.
   - Route all NovelAI HTTP/MessagePack calls through an injectable `NovelAiGateway` trait (`fetch_account_state`, `generate_image`, `encode_vibe`, `suggest_tags`).
   - Provide a deterministic `FakeNovelAiGateway` for unit, integration, and CI test suites so 100% of wire-protocol formatting, binary stream decoding, metadata round-trips, and queue failure states run offline at 0 Anlas cost.
2. **Mandatory Preflight `Anlas Guardrail` & Non-Retry of Paid `5xx` Drops**:
   - Compute an exact itemized `CostEstimate` across the entire submission (single run, queued batch, uncached Vibes, or XY Matrix Sweep) before transmitting any network request.
   - When `Anlas Guardrail` is active and `total_anlas > 0`, halt submission with `GuardrailConfirmationRequired(CostEstimate)` until the user explicitly confirms a matching spend token.
   - Never automatically retry a transmitted paid (`estimated_anlas > 0`) request after a connection drop or `5xx` response; transition the item to `MaybeProcessed` to prevent double billing.

## Alternatives Considered

- **UI-Level Prompt & Pricing Calculation in TypeScript**: Duplicates domain invariants across frontend and backend and allows queued background tasks or IPC callers to bypass Guardrail checks.
- **Mocking Raw HTTP Sockets Only (`wiremock`)**: Useful for transport smoke tests, but slower and clumsier than a typed `NovelAiGateway` seam for simulating mid-stream MessagePack frame drops and multi-item queue interleaving.
- **Blind Exponential Retry on All Network Errors**: Acceptable for idempotent reads or `429` rate-limit responses prior to generation, but risks charging users twice if NovelAI billed a generation right before a `502`/`504` gateway timeout.

## Consequences

- **Easier**: Fast, deterministic `cargo test` verification of every NovelAI V5/V4.5 wire rule and Anlas formula with zero API spend; guaranteed protection against accidental Opus overage charges and double-billed retries.
- **Harder**: Local offline Anlas pricing formulas must be kept strictly aligned with NovelAI's V5 (`1.5x` multiplier, Medium `23/1.75` effective steps, Usage Battery) and V4.5 surcharge rules (`+5` per Precise Reference, `+2` per Vibe `>4` and uncached Vibe encode).
- **Ruled out**: Direct `fetch()` calls from the React UI to `novelai.net` or automatic retries of ambiguous `5xx` paid generation requests.
