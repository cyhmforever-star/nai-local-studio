# 02: V5 & V4.5 Official Wire-Protocol Parity, Reference Bucketing & Anlas Guardrail

**What to build**: Implement 1:1 official NovelAI V5 (`nai-diffusion-5-full` High/Medium Effort Mode, `nai-diffusion-5-curated`) and V4.5 (`nai-diffusion-4-5-full`, `nai-diffusion-4-5-curated`) request compilation, prompt resolution, Lanczos3 base/reference image preprocessing, live MessagePack denoising stream decoding (`/ai/generate-image-stream` with `/ai/generate-image` ZIP fallback), and exact Anlas Guardrail cost estimation and confirmation-token gating.
**Blocked by**: #01 Tauri v2 Scaffold, Hexagonal StudioCore Seam & OS Account Vault

## Acceptance Criteria
- [ ] Prompt resolver matches official V5/V4.5 behavior: inline `||a|b||` expansion, V5 transparent background injection, model-specific Quality Tags & UC Presets (including non-Curated conditional `nsfw, ` negative prefix), `fur dataset, ` prefix, V5 automatic quoted `teXt:` extraction, and multi-character `1girl`/`1boy` -> `girl`/`boy` normalization.
- [ ] Spatial & model invariants hold: V5 supports up to 32 free-coordinate Character Prompts; V4.5 supports up to 6 Character Prompts snapped to the 5x5 grid in `char_captions` while preserving authored coordinates in `characterPrompts`; activating any Precise Reference on V5 Medium automatically promotes execution and pricing to `nai-diffusion-5-full` High Effort Mode; whole-number JSON fields serialize without `.0`.
- [ ] Image pipeline clamps output dimensions to 64px multiples (`<= 3,145,728` px), cleans `stealth_pngcomp` alpha LSBs (`254->255`, `1->0`), resizes Img2Img inputs with Lanczos3 (`extra_noise_seed = seed - 1`), fits V4.5 Precise References onto black-padded `1024x1536` / `1536x1024` / `1472x1472` canvases, and cover-crops V5 Precise References into the closest of the 97 official 1-MP buckets (`256x4096`..`4096x256`).
- [ ] MessagePack streaming parser emits live `DenoisingFrame` events and final PNG bytes, automatically falling back to ZIP extraction when streaming fails.
- [ ] Anlas Guardrail computes exact per-image and batch Anlas costs (Opus free window, V5 1.5x multiplier & Medium `23/1.75` effective steps, V5 Usage Battery depletion, Img2Img strength factor, `+5` per Precise Reference, `+2` per Vibe `>4` and uncached Vibe encoding) and blocks `> 0 Anlas` runs behind `GuardrailConfirmationRequired` until confirmed with a matching `allow_paid_spend_token`.

## Out of Scope
- Legacy V3/V4.0 models, Inpainting (`infill`), Paint/Edit canvas, Enhance, 4x Upscale, and Director Tools.
