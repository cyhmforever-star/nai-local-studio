# 04: Modular Library, Bilingual Tag Autocomplete, Generation Queue & XY Matrix Sweep

**What to build**: Implement local CRUD and prompt resolution for Snippets, Character Cards (with bound Precise References/Vibes), and `__name__` Wildcards; bilingual Chinese/English Danbooru + live `/suggest-tags` autocomplete and `weight::tag::` keyboard adjustment logic; sequential background Generation Queue with `429` backoff and `MaybeProcessed` non-retry safety on paid `5xx` drops; and seed-locked 1D/2D XY Matrix Sweeps (`1..=40` cells) rendering a labeled composite comparison PNG.
**Blocked by**: #02 V5 & V4.5 Official Wire-Protocol Parity, Reference Bucketing & Anlas Guardrail, #03 Vibe SHA-256 Cache, Open PNG Archive & Stealth Metadata Reverse Import

## Acceptance Criteria
- [ ] Snippets, Character Cards, and `__name__` Wildcards persist in SQLite; Wildcards expand per queued Resolved Prompt before inline `||a|b||` randomizers; Character Cards instantiate Character Prompts along with bound coordinates and references.
- [ ] Bilingual tag engine ranks offline Chinese/English Danbooru entries alongside NovelAI `/ai/generate-image/suggest-tags` (`type=animev5`/`furryv5` on V5, `nai-diffusion-furry-3` on V4.5 furry, automatic `lang=jp` when `>30%` UTF-16 code units are CJK, stripping `[/[{}]]`), and weight adjustment cleanly increments/decrements/unwraps `weight::tag::` spans.
- [ ] Generation Queue executes single batches, multi-recipe queues, and XY Matrix Sweeps sequentially with pause/resume/cancel, whole-batch Anlas Guardrail preflight check, `429` backoff retry, and strict `MaybeProcessed` halt (zero auto-resend) on `5xx` or connection drop when `estimated_anlas > 0`.
- [ ] XY Matrix Sweep locks a shared seed, validates `1..=40` cells and distinct X/Y axes (Snippets, sampler, guidance, steps, Effort Mode, reference/vibe strength), archives every cell PNG, and composes a labeled comparison grid PNG with column/row headers truncated cleanly at 39 chars + `…`.

## 0.4.0 library extension
- [x] SQLite schema v4 adds typed Artist Strings, Prompt Groups and Wardrobe Outfits, retains the v3 library and supports reopening. Reject duplicate names within a kind and invalid update IDs.
- [x] Apply a clothing snapshot only to its target. Preserve handwritten character fields and resolve clothing text once per enabled character, respecting model UC policy and existing expansion rules.
- [x] Preserve legacy queue recovery during migration. Reject incompatible schema changes before advancing the database version.
- [x] Retain outfits once in portable XY captions and skip inactive Medium negatives. Cover the public behavior in `creative_library_tests.rs`, `library_migration_tests.rs` and `xy_persistence_tests.rs`.

## Out of Scope
- Multi-account concurrent parallel API flooding against NovelAI endpoints.
