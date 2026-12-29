# NAI Local Desktop Studio Specification

## Problem Statement

NovelAI's official web generator (`novelai.net/image`) delivers distinctive V5 and V4.5 anime and furry image generation through rich client-side preprocessing—automatic Quality Tags, Undesired Content presets, multi-character spatial prompting, Precise References, Vibe Transfer encodings, live MessagePack denoising previews, and embedded PNG metadata. However, working inside the official browser tab limits power users in four ways:

1. Ephemeral browser storage risks losing history and forces manual file management instead of archiving every image directly into an open local folder ready for external asset managers.
2. There is no background **Generation Queue** or **Anlas Guardrail** to run unattended batches or **XY Matrix Sweeps** without risking accidental Anlas expenditure when parameters step outside Opus free limits.
3. Reusable **Snippets**, **Character Cards** (bundling character tags, undesired content, spatial placement, and bound references), **Wildcards**, and bilingual Chinese-to-Danbooru tag lookup with keyboard weight shortcuts are absent.
4. Creators want to revise a saved image without losing earlier attempts, uploading unrelated material, or mixing every variation into the main gallery.

## Solution

Build a cross-platform native desktop application (macOS local build + Windows cloud CI installer) powered by Tauri v2 for NovelAI V5 and V4.5, with separate generation and retouch workspaces. Target the documented request behavior and verify protocol assumptions against offline fixtures.

1. **Official V5 & V4.5 Parity Engine**: Identical prompt assembly, Quality Tags, Undesired Content presets, inline `||a|b||` randomizers, multi-character coordinates (up to 32 free positions on V5; 5x5 grid up to 6 on V4.5), Txt2Img, Img2Img from an upload or an archived image, **Precise Reference** (including V5 Outfit and automatic Medium-to-High **Effort Mode** elevation), **Vibe** encoding with permanent local SHA-256 deduplication and `.naiv4vibe` / `.naiv4vibebundle` interoperability, and live MessagePack denoising previews.
2. **Generation Queue & Anlas Guardrail**: Sequential background batch execution with rate-limit backoff, exact per-run and whole-batch Anlas preflight calculation (accounting for Opus tier, V5 **Usage Battery**, resolution, steps, Precise References, and uncached/excess Vibes), and mandatory confirmation whenever the **Anlas Guardrail** is active and estimated spend exceeds 0 Anlas.
3. **Modular Preset & Wildcard Library**: Local CRUD, search and composition for **Artist Strings**, **Prompt Groups**, **Character Cards**, **Wardrobe Outfits**, **Snippets**, and `__name__` **Wildcards**.
4. **Bilingual Tag Autocomplete & Weight Shortcuts**: Instant offline Chinese/English Danbooru tag completion fused with NovelAI's live `/suggest-tags` endpoint, plus keyboard shortcuts (`Cmd/Ctrl + Up/Down`) to adjust `weight::tag::` numeric weights.
5. **Local PNG Archive, Reverse Metadata Import & XY Matrix Sweep**: Open-directory lossless PNG persistence preserving official text chunks, `naidata`, and stealth metadata alongside a fast local search index, drag-and-drop PNG recipe restoration, and seed-locked 1D/2D **XY Matrix Sweeps** producing labeled comparison sheets.

6. **Retouch Studio** lets users plan a change in Chinese, adjust a selection, submit a guarded edit and compare branches of the resulting work.

## User Stories

1. **Credential & Account Status**: As a creator, I want to enter my NovelAI Persistent API Token (`pst-...`) once and store it in my OS credential vault, so that the studio displays my live Anlas balance, Opus subscription status, and V5 **Usage Battery** without exposing my token in plaintext config files.
2. **1:1 V5 & V4.5 Generation**: As a creator, I want to generate images on V5 (`V5 Full` High/Medium **Effort Mode**, `V5 Curated`) and V4.5 (`V4.5 Full`, `V4.5 Curated`) with identical Quality Tags, Undesired Content presets, furry mode, V5 transparent background, V5 automatic quoted `teXt:` extraction, and sampling defaults as the official web client, so that the same **Generation Recipe** and seed produce the same visual result.
3. **Live Denoising Preview**: As a creator, I want to watch live intermediate denoising frames via NovelAI's MessagePack stream (automatically falling back to ZIP generation if streaming fails), so that I get immediate visual feedback during each run.
4. **Multi-Character Spatial Prompting**: As a creator, I want to add up to 32 **Character Prompts** with free 2D drag-and-drop coordinates (or AI-decided placement) on V5, and up to 6 **Character Prompts** snapped to the official 5x5 grid on V4.5, so that multi-character scenes avoid attribute leakage.
5. **Upload-Only Img2Img**: As a creator, I want to drop an existing base image into the recipe and control Strength and Noise (with automatic official Lanczos3 resizing and `extra_noise_seed`), so that I can run image-to-image variations without opening a painting canvas.
6. **Precise Reference Conditioning**: As a creator, I want to attach up to 16 **Precise References** (Character, Style, Character & Style, plus V5 Outfit and same-outfit preference, or V4.5 fidelity slider) preprocessed to official aspect-ratio buckets, with V5 Medium **Effort Mode** automatically elevating to High when a reference is active, so that character identity, style, and costume match official fidelity.
7. **Vibe Transfer & Zero-Rebill Caching**: As a creator on V4.5, I want to attach up to 16 **Vibes** from images, `.naiv4vibe`, `.naiv4vibebundle`, or PNG `naidata` chunks, automatically caching `/ai/encode-vibe` outputs locally by SHA-256 hash and supporting strength normalization and export, so that I never pay the 2-Anlas encoding fee twice for the same source parameters.
8. **Bilingual Tag Autocomplete & Weight Editing**: As a creator, I want to type either Chinese tag aliases or English/Japanese fragments and pick from ranked Danbooru + official NovelAI tag suggestions, and adjust selected tag numeric weights (`1.2::tag::`) with `Cmd/Ctrl + Up/Down`, so that prompting is fast and accurate.
9. **Reusable local library**: As a creator, I want to save a selected artist mix, reuse both base fields together, dress one character without rewriting another, and save the result as a **Character Card**. I can still mount **Snippets**, compare them in XY, and use `__name__` **Wildcards** alongside inline `||a|b||` randomizers. I can see which items I am using, edit or remove one occurrence and save a library change without losing my place.
10. **Generation Queue & Batch Runner**: As a creator, I want to enqueue N runs of a recipe or queue multiple distinct **Generation Recipes** in the background, pause/resume/cancel pending items, and rely on safe rate-limit backoff that never resends a potentially billed request on ambiguous 5xx drops, so that I can run unattended sessions safely.
11. **Anlas Guardrail**: As a creator, I want to see the exact estimated Anlas cost before submitting any single run, queued batch, uncached Vibe encoding, or **XY Matrix Sweep**, and when **Anlas Guardrail** is enabled, have any submission costing `> 0 Anlas` pause with an itemized breakdown modal requiring explicit confirmation, so that I never accidentally spend paid Anlas.
12. **Open Local Archive & Searchable Gallery**: As a creator, I want every generated image saved automatically as a standard lossless PNG (preserving all NovelAI metadata chunks) in my chosen local folder while indexed locally by tags, model, seed, recipe, and star rating, so that I can search instantly in the fullscreen gallery or browse raw files in Finder, Explorer, or Eagle.
13. **Drag-and-Drop Metadata Reverse Import**: As a creator, I want to drag any NovelAI PNG (whether carrying `Comment` tEXt/iTXt/zTXt, `naidata` vibes, EXIF `UserComment`, or alpha-channel `stealth_pngcomp` / `stealth_pnginfo`) onto the window and choose whether to import prompts, **Character Prompts**, settings, seed, or embedded **Vibes**, so that any NovelAI artwork restores cleanly into an editable **Generation Recipe**.
14. **XY Matrix Sweep**: As a creator, I want to lock a base seed and vary 1 or 2 parameters (up to 40 cells across **Snippets**, samplers, guidance scale, steps, **Effort Mode**, or reference/vibe strength) to generate both individual **Archived Images** and an automatically composed, labeled comparison grid PNG, so that I can evaluate artist mixes and parameters systematically.
15. **Three-Pane Workbench & Cross-Platform Delivery**: As a creator using both macOS and Windows, I want a three-pane dark desktop studio (left parameters/references and library, center live viewport and generation/XY actions, right prompts, 2D character stage and queue, plus one-click fullscreen gallery) packaged natively for macOS locally and Windows via cloud CI.

As a creator I can open any archived result, discuss changes using the official Antigravity client or work manually, inspect cost and scope, keep every result and show selected versions in my gallery. I can hover over any button for two seconds to learn its purpose.

## Implementation Decisions (Module Interfaces, Contracts, Invariants)

### 1. Hexagonal `StudioCore` Boundary & `NovelAiGateway` Contract
- The UI communicates exclusively with a stateful Rust domain facade (`StudioCore`) through typed commands and event streams (`DenoisingFrame`, `QueueUpdated`, `AccountUpdated`, `GuardrailConfirmationRequired`, `ArchiveIndexed`).
- All network I/O to NovelAI is isolated behind the `NovelAiGateway` trait exposing four operations:
  - `fetch_account_state(token) -> AccountState` (`GET /user/subscription`: subscription tier, expiry, Anlas balance, V5 **Usage Battery** status).
  - `generate_image(token, request, stream_pref, on_preview) -> GeneratedArtifact` (`POST /ai/generate-image-stream` with `stream: "msgpack"`, falling back to `POST /ai/generate-image` ZIP unpacking).
  - `encode_vibe(token, model, image_bytes, info_extracted, optional_imported_mask) -> EncodedVibePayload` (`POST /ai/encode-vibe` multipart).
  - `suggest_tags(token, model, furry_mode, query) -> Vec<TagSuggestion>` (`GET /ai/generate-image/suggest-tags`).

### 2. Model Matrix & Dynamic Capability Invariants
- Supported models are strictly the modern V5 and V4.5 families (`params_version: 4`):
  - `nai-diffusion-5-full` (High **Effort Mode**: default CFG 7, 23 steps, Qwen3.5 1471-token budget, up to 32 characters freely placed, transparent background option, automatic quoted `teXt:` extraction, up to 16 **Precise References** including Outfit & same-outfit preference).
  - `nai-diffusion-5-full-medium` (Medium **Effort Mode**: fixed 14 steps, Euler Ancestral, Heavy UC preset, no custom negative prompt, no CFG rescale; **Invariant**: whenever one or more **Precise References** are active, execution automatically promotes to `nai-diffusion-5-full` High **Effort Mode** and prices accordingly).
  - `nai-diffusion-5-curated` (703-token budget, V5 capabilities without `nsfw` negative injection).
  - `nai-diffusion-4-5-full` and `nai-diffusion-4-5-curated` (default CFG 5, 23 steps, T5 512-token budget, up to 6 characters snapped to 5x5 grid in `char_captions` while retaining original coordinates in `characterPrompts`, selectable noise schedule, Variety+, up to 16 **Vibes** OR up to 16 **Precise References** with fidelity slider and without Outfit type).
- **Mutual-Exclusion Invariant**: Following official parity, **Vibes** are only sent and billed on V4.5 when no **Precise References** are active; switching to V5 hides/suspends **Vibes** without destroying stored recipe state if the user switches back.
- Whole-number parameters in JSON requests must serialize without trailing `.0` decimals, matching `JSON.stringify`.

### 3. Prompt Resolution & Conditioning Preprocessing Contract
- **Library (0.4.0)**: Desktop SQLite schema v4 adds **Text Presets** without converting or resetting existing records. A blank ID creates; a supplied ID must match an existing item of the same kind. Names are trimmed and unique within a kind (SQLite `NOCASE`). Keep authored strings, including weights, line breaks and randomizers. The browser preview is page-local. CRUD and applying a preset never enqueue a generation.
- **Composition**: An **Artist String** appends only to Base. A **Prompt Group** replaces both raw fields (including an empty side or currently inactive UC); prompt before overwriting different nonempty content. Mounted Snippets, settings and characters remain unchanged. A **Wardrobe Outfit** replaces only the explicitly targeted snapshot. Removing or editing the source never mutates a recipe or saved card. Card edits retain placement, enabled state, snapshot and existing bindings by default.
- **Outfit resolution**: Resolve the snapshot's positive and negative text alongside character text. Merge once into the enabled character's outbound fields, respecting the model's UC policy. Never send library IDs or outfit names as prompt metadata. Older cards and recipes without a snapshot remain valid. Local gallery details keep the separate snapshot. Portable XY metadata flattens its text into the base character once, preserving authored choices and excluding private inputs.
- **Expansion Order**:
  1. Read mounted **Snippets** in recipe order when the worker starts each run. Resolve `__name__` **Wildcards** only in active fields. A missing snippet fails that run before generation. An unknown wildcard retains its literal placeholder.
  2. Resolve inline `||opt1|opt2||` randomizer groups uniformly at random per run (recording both authored recipe prompt and drawn actual prompt).
  3. Apply V5 transparent background prefix (`transparent background, ` + `tag_hint_transparent_background`) when enabled.
  4. Append model-specific Quality Tags to the first segment (before any case-insensitive `text:` marker):
     - V5 Standard: `very aesthetic, masterpiece, no text`; V5 Light: `very aesthetic, amazing quality, no text`
     - V4.5 Full: `very aesthetic, masterpiece, no text`
     - V4.5 Curated: `very aesthetic, masterpiece, no text, -0.8::feet::, rating:general`
  5. Prepend `fur dataset, ` when Furry Mode is active unless already starting with `fur dataset` or `background dataset`.
  6. Compute Negative Prompt: prepend the selected model's UC Preset to the first segment, and for non-Curated models with a UC preset enabled, prepend `nsfw, ` when the lowercased positive prompt (before `teXt:`) does not contain `nsfw` (unless verbatim negative mode is toggled).
  7. On V5, if the base prompt contains no explicit `text:` marker, extract quoted text from base and character prompts into a trailing `teXt: ...` block following official reading-order rules.
  8. Across **Character Prompts**, if any character prompt contains `1girl` or `1boy`, normalize the first occurrence in each character prompt to `girl` / `boy`.
- **Image Resizing & Reference Bucketing**:
  - Dimensions clamp to `64px` multiples within `3,145,728` maximum pixel area.
  - Img2Img base images resize via Lanczos3 (blending alpha onto white for models/modes without transparency), setting `color_correct: false` and `extra_noise_seed = seed - 1`.
  - Alpha LSB stealth cleanup (`254 -> 255`, `1 -> 0` when `stealth_pngcomp` is detected within `16,777,216` px) runs before reference or base-image resizing.
  - V4.5 **Precise References** fit via Lanczos3 onto centered black-background canvases of `1024x1536`, `1536x1024`, or `1472x1472` (closest aspect ratio).
  - V5 **Precise References** cover-resize via Lanczos3 and center-crop into the closest in log-aspect-ratio among NovelAI's 97 official 1-MP size buckets (`256x4096` through `4096x256`), preserving transparency.
- **Vibe Cache & Bundle Contract**:
  - Every `/ai/encode-vibe` result is cached permanently in the local relational store keyed by `(image_sha256, model, sorted_encoding_params_sha256)`.
  - When `normalize_reference_strength_multiple` is enabled (default) with multiple Vibes whose absolute strengths sum above `1.0`, scale them proportionally so absolute strengths sum to `1.0`.
  - `.naiv4vibe`, `.naiv4vibebundle`, and PNG `naidata` uncompressed `iTXt` chunks validate 64-hex SHA-256 IDs, data-URL thumbnails, and field ordering on export.

#### Current recipe and library editing (1.0.0)

- **Current use (当前使用)** lists mounted Snippets in order, numbered characters including disabled ones, and the applied Prompt Group. The name opens the relevant editor. Removing one occurrence keeps the library original, other occurrences and attached references. A missing Snippet can still be detached. Editing a mounted Snippet updates the shared library entry for pending runs. Warn before discarding an unsaved draft to open a different entry.
- **Local sources** record the ID and name at the time a card or group was copied. Character edits retain the card source. Changing either base field clears the group source. Removing the group requires confirmation to clear both fields, including paused Medium UC. Preserve these optional sources in local recipes and accept older recipes without inferring a match. Exclude source metadata from resolved prompts, NovelAI requests, assistant input and portable XY metadata.
- **Prompt tags** give a compact preview with access to the original text. In editable fields, choosing a tag selects its exact span. Removing a tag affects only that occurrence and adjacent delimiters. Keep weighted groups, quoted text and inline randomizers intact. Treat each Wildcard candidate as one line. Respect read-only fields and input method composition.
- **Save position** applies across all six library categories. Edit Snippets, Character Cards and Wildcards directly in their rows. On success keep existing rows in order, return focus to the saved item and keep it visible below the sticky navigation. Preserve the search. Temporarily show a saved item outside the filter without counting it as a match. A later search or tab change takes precedence over a delayed save. Show errors with the editable draft and allow an explicit retry.

### 4. Anlas Pricing & Guardrail Invariants
- **Per-image base price.** Let `p` be output pixels after rounding each side to the nearest multiple of 64 (ties up). Use `k = 2.951823174884865e-6` and `m = 5.753298233447344e-7`.
  - Standard modes use `base = ceil(k*p + m*p*effective_steps)`.
  - V5 Full Medium samples at 14 steps but uses `base = (k*p + m*p*23) / 1.75` without the first rounding. An active Precise Reference promotes Medium to High before computing the effective steps and price.
  - The pre-discount cost is `max(2, ceil(base * model_multiplier * strength))`. Use 1.5 for V5 and 1 for V4.5. Strength defaults to 1 without Img2Img. Reject a per-image base cost above 140, then apply eligible discounts and separate surcharges.
- **Opus Free Window.** Use a fresh, verified Opus account (tier ≥ 3 with a known future expiry, or a recognized privileged account type). Renewal status alone cannot establish entitlement. A request needs **all** of the following for a zero base estimate:
  - No Img2Img source, exactly one sample, at most 1,048,576 aligned pixels and at most 28 effective steps. Compare each request separately if the user repeats a run.
  - For V5, current Usage Battery availability must be affirmative. A denial takes precedence over a positive gauge. A genuinely available amount that rounds to zero displays as `<1%`. V4.5 is independent of this battery.
- **Reference Surcharges** (added even when the base generation fee is waived):
  - `+ 5 Anlas` per active **Precise Reference** per generated image.
  - When no **Precise References** are active on V4.5: `+ 2 Anlas` per active **Vibe** beyond 4 per image, plus `+ 2 Anlas` once per distinct uncached **Vibe** encoding in the batch requiring `/ai/encode-vibe`.
- **Guardrail Enforcement**: Before enqueuing a run, batch, or **XY Matrix Sweep**, `StudioCore` computes an itemized `CostEstimate` across all runs and uncached Vibe encodings. If **Anlas Guardrail** is enabled and `total_anlas > 0`, `StudioCore` refuses immediate execution and returns `GuardrailConfirmationRequired(CostEstimate)`; execution proceeds only when resubmitted with an explicit `allow_paid_spend_token` matching that estimate.
- **Retry safety.** Use bounded backoff after an explicit 429. Recheck discounted quotes before sending, including after a rate-limit wait. Pause if the entitlement cannot be verified or the charge increases. Payment-ambiguous transmission or response failures are never automatically replayed. Keep the existing `MaybeProcessed` and local-only recovery paths.
- **Workbench quote.** Keep Anlas and V5 Usage Battery visible as separate values. Show the aligned area, effective steps, sample count, repetitions and itemized estimate before submission. A deliberate adjustment can reduce excess dimensions, steps and samples without discarding prompts, seeds, references, the base image or repetitions. Requote before submission. A previous quote, a delayed file read, a repeated click or a held key cannot authorize a different submission.

#### Img2Img source in the 0.5.0 workbench

- Keep the editable source independent of the selected output. A local file, selected result or gallery image can become the source without importing its recipe. Reveal a persistent thumbnail, preview at actual size or fit, settings shortcut and explicit removal. Before the first result the canvas can show the source.
- Removal clears only the draft source. Keep one in-memory undo for the removed image and its strength and noise. Preserve later edits to other fields. Dismissing the notice, choosing another source or replacing the whole recipe invalidates this undo. Never mutate an archived file or an already queued recipe.
- Cancel or supersede stale image reads. Apply the latest slider values at completion. Pending attachment or recipe imports invalidate both normal and XY quotes until all selected inputs settle. Keep primary actions keyboard accessible and dialogs dismissible at the 920×620 minimum.

### 5. Archive, Reverse Import & XY Matrix Sweep Contracts
- **Open Archive Persistence**: Ordinary generation PNG bytes from NovelAI are written verbatim (preserving original `Comment` / `Description` / `Software` / stealth LSB bits, and optionally injecting `naidata` when exporting vibe-Bearing PNGs) into the user-configured output directory using sanitized filename templates, while indexing recipe JSON, resolved tags, model hash/slug, seed, star flag, and file path in SQLite.
- **Metadata Extraction Fallback Chain**: Drag-and-drop import inspects (1) PNG `Comment` (`tEXt`, `iTXt`, `zTXt`), (2) WebP/EXIF `UserComment`, and (3) column-major alpha-channel LSB `stealth_pngcomp` (gzip) / `stealth_pnginfo`, plus `naidata` vibe bundles; it strips auto-injected Quality Tags, UC Presets, `fur dataset, `, and `teXt:` blocks back into clean user-editable **Generation Recipe** fields.
- **XY Matrix Sweep**: Accepts a base **Generation Recipe** (drawing and locking one shared random seed if seed is unset) plus X-axis and optional Y-axis parameter lists (`1..=40` total cells, rejecting duplicate parameters across axes). Each cell runs sequentially through the **Generation Queue**; upon completion, a composite comparison PNG is rendered with crisp column/row headers (truncated cleanly at 39 chars + `…`) and archived alongside the cell images.

### 6. Retouch Studio (0.6.0)

- Open from the canvas or gallery. An independent gallery history entry works even with no visible image. Display the current source and distinguish changes to the whole picture from a local edit. Every button, including disabled controls, gets one Chinese explanation after 2,000 ms on the same target. Moving to a new target starts over. Leaving, clicking and Escape dismiss help and cancel pending timers. Suppress competing native titles.
- The official `agy acp` process is the only assistant. Require informed opt-in per running client before proactive analysis. Limit analysis to explicitly opened sources. Isolate the profile, check inline image capability and refuse file, terminal and tool access. Supply visible image data and an allowlist of archived authored and effective values, preserving unknowns. Exclude unrelated sources, paths, credentials and hidden image data. Follow-up requests use the same session. Discard stale results on source or selection changes. Never let an assistant call the generation queue.
- Support one editable plan, two or three alternatives with a recommendation, and clarification. Accept validated normalized boxes or simple contours. Check target and exclusion points. Keep user edits on failure. Preserve manual painting and protection through suggestion changes. Empty or downsampled-away selections cannot submit.
- Store runs at source resolution. Strict inpainting and focused inpainting preserve every outside RGBA value. Only explicit blending can affect the displayed eight-pixel outer band. Protected pixels always retain their original values. The enlarged crop is separate from edit permission.
- The other tools operate on the whole image. Provide emotion with intensity, cleanup, enhance, variations, independent upscale, background removal, line art or sketch, and colorize. Record actual returned variants. Estimate the selected operation, display its cost, and validate consent again at dispatch through the shared queue. Never automatically repeat a possibly processed request.
- SQLite v5 associates every attempt with its parent, root, request, ordinal, role, draft and gallery visibility. Write independent PNGs and recovery records beneath `.nai-retouch`. Preserve responses for local-only retries. Compare branches, inspect changes, select multiple results, and resume from a saved version when the parent is missing. Filter before search and pagination. Keep stars independent and leave the ordinary canvas untouched by retouch events.

#### Retouch history and login (1.0.0)

- The official CLI resolves the signed-in OS user's account. Keep the workspace, customization and tool settings isolated. Do not import credentials into the studio or its releases. Login failures must leave manual edits available.
- Moving a result back to history keeps its files. Permanent deletion requires a separate confirmation identifying the current or checked versions and their gallery status. A changed selection invalidates confirmation. Keep active editing sources and queue dependencies protected.
- Accept only indexed retouch versions from the active directory. Check the whole selection before removal. Delete the selected PNGs, recovery records and gallery picks. Preserve originals, siblings, descendants and request receipts. Reindexing must not repopulate deleted versions.

## Testing Decisions (Agreed Public Seams)

- **Primary Public Seam**: `StudioCore` initialized with an in-memory/temp-dir SQLite store, temp archive directory, mock credential store, and an injectable `FakeNovelAiGateway` (recording outbound JSON/multipart wire payloads and replaying deterministic MessagePack stream chunks, ZIP responses, `/encode-vibe` vectors, `/user/subscription` tiers, and `/suggest-tags` payloads).
- **Zero-Anlas End-to-End Coverage**:
  1. **Wire Parity Suite**: Asserts exact JSON payload structure, integer serialization, Quality Tag & UC Preset injection, V5 `teXt:` extraction, multi-character `1girl -> girl` normalization, V4.5 5x5 snapping vs V5 32-char free coordinates, V5 Medium-to-High promotion on Precise Reference, and 97-bucket / 3-bucket image dimensions.
  2. **Pricing & Guardrail Suite**: Verifies exact Anlas calculations across Opus/non-Opus, V5 Usage Battery depleted vs available, Img2Img strength scaling, Precise Reference `+5` surcharges, Vibe `>4` & uncached `+2` surcharges, Guardrail blocking & confirmation token release, and non-retry of `5xx` paid requests.
  3. **Metadata Round-Trip Suite**: Verifies reading and reconstructing recipes from `tEXt`, `iTXt` (`naidata`), `zTXt`, and `stealth_pngcomp` PNG fixtures.
  4. **Queue & XY Matrix Suite**: Verifies batch expansion, `__wildcard__` and `||a|b||` resolution, Vibe SHA-256 cache hits on repeat runs, and XY composite PNG dimensions and headers.
  5. **UI State & Shortcut Suite**: Frontend Vitest suite verifying bilingual tag autocomplete ranking, `Cmd/Ctrl + Up/Down` `weight::tag::` editing, model-driven control visibility, and Guardrail modal flows against a typed `StudioCore` IPC mock.
  6. **Creative Library Suite**: Exercise v3 migration, reopen, typed CRUD and resolved character payloads with temporary storage. Test selection capture, overwrite confirmation, search, error recovery, slow reads, independent outfit snapshots and card reuse through the React workbench. Cover cursor invalidation, switching views mid-edit, selective restoration and multi-line XY snippet axes.

## Out of Scope

- Legacy NovelAI models (`Anime V3`, `Furry V3`, `V4.0`, `V2`, `V1`), V3 Prompt Mixing (`cat|frog` vector averaging), and SMEA / DYN toggles.
- Built-in raster drawing/editing canvas (`Paint New Image` / `Edit Image` pen, bucket, lasso, layers).
- Browser pixel snapping, standalone segmentation models, alternative assistant providers and automatic submission of assistant-generated plans.
- NovelAI text/story generation (`/oa/v1`, `/ai/generate`) and TTS (`/ai/generate-voice`).
