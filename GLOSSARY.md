# NAI Local Desktop Client Glossary

A native desktop studio for NovelAI V5 and V4.5 image generation that pairs 1:1 official generation fidelity with local batch, preset, and archive workflows.

## Language

**Generation Recipe**:
A user-authored specification for producing images—comprising the target model, effort mode, resolution, sampling parameters, base prompt, undesired content, preset toggles, character prompts, Precise References, and Vibes—prior to randomizer expansion or preset injection.
_Avoid_: config, payload, request

**Resolved Prompt**:
The concrete prompt text, undesired content text, and fixed seed produced from a Generation Recipe for a single generation run after expanding randomizers/wildcards and applying official Quality Tags and Undesired Content presets.
_Avoid_: compiled prompt, raw string

**Character Prompt**:
An isolated sub-prompt (with its own undesired content and optional spatial position or AI-decided placement) describing one individual character in a scene to minimize attribute leakage across characters.
_Avoid_: regional prompt, layer

**Precise Reference**:
A conditioning image attached to a V5 or V4.5 Generation Recipe that locks Character appearance, visual Style, Character & Style together, or Outfit (with optional outfit preference and fidelity strength).
_Avoid_: ControlNet, IP-Adapter, vibe

**Vibe**:
An extracted aesthetic and feature vector encoded from a reference image for V4.5 generation, parameterized by Information Extracted and Reference Strength and reusable without re-encoding.
_Avoid_: style reference, LoRA

**Effort Mode**:
The V5 Full model switch between High (full capability and maximum fidelity) and Medium (distilled lower-cost generation with fixed 14-step Euler Ancestral settings, automatically superseded by High whenever Precise Reference is active).
_Avoid_: quality tier, speed mode

**Img2Img base image**:
The image used as the starting point for a redraw, together with strength and noise. The workbench displays it separately from results, Precise References and Vibes. Removing it affects only the editable recipe. Studio estimates redraws as paid.

**Anlas**:
NovelAI generation points, including the remaining subscription allocation and separately purchased points. The workbench shows the total and a breakdown. Fees may include generation, references and uncached encodings.

**Usage Battery**:
NovelAI's replenishing Opus allowance for eligible V5 generation. V4.5 operates independently of the battery. An unknown or unavailable allowance cannot authorize a zero-cost V5 base estimate.
_Avoid_: free credits, trial quota

**Anlas Guardrail**:
A local policy that conservatively estimates Anlas consumption (accounting for subscription tier, Opus free eligibility, resolution, steps, uncached Vibe encoding, multi-vibe count, and Precise Reference usage) and blocks or warns before paid Anlas are spent. The service determines actual charges.
_Avoid_: quota limiter

**Snippet** (词条) is a named, reusable fragment of prompt text stored locally for mounting, insertion or XY Matrix Sweep comparison.
_Avoid_: template, macro

**Mounted Snippet** (挂载词条) is a library entry referenced by ID in a Generation Recipe. Each run reads its current text when execution starts. Inserting a Snippet instead copies the text once.

**Prompt Tag** (提示词标签) is a selectable span of authored text. It can include several comma-separated words inside a weight group, quotation or randomizer. Identical spans at different positions remain separate.

**Library Source** (素材来源) records the ID and name of a Character Card or Prompt Group when copied into a local recipe. Renaming or deleting the original leaves the copy intact.

**Text Preset**:
A named, locally stored copy of authored text, classified as an Artist String, Prompt Group, or Wardrobe Outfit. Applying it copies text into a Generation Recipe; it creates no live link to the library.

**Artist String** (画师串):
A positive-only Text Preset appended to the base prompt. No artist prefix is inferred or added. Unlike a Snippet, it is not mounted or used as an XY axis.

**Prompt Group** (提示词组):
A pair of positive and negative base fields applied together, excluding mounted Snippets, characters and generation settings. Either field may be empty, but not both.

**Wardrobe Outfit** (穿搭):
A positive and optional negative clothing description copied onto exactly one Character Prompt as a replaceable snapshot. It does not edit the character's handwritten text or select a Precise Reference's Outfit mode.

**Character Card**:
A reusable preset bundling a Character Prompt, character-specific undesired content, enabled state, default spatial coordinates or automatic placement, an optional Wardrobe Outfit snapshot, and optional bound Precise References or Vibes.
_Avoid_: persona, bot card

**Wildcard**:
A named local list of alternative prompt entries referenced via `__name__` placeholder syntax that resolves to one concrete entry per Resolved Prompt.
_Avoid_: randomizer (reserved for NovelAI inline `||a|b||` syntax)

**Generation Queue**:
An ordered local backlog of pending runs (expanded from single batches, multi-recipe submissions, or XY Matrix Sweeps) executed sequentially with rate-limit pacing and Anlas Guardrail enforcement.
_Avoid_: job pool, worker thread

**XY Matrix Sweep**:
A controlled experiment generated from a seed-locked base Generation Recipe by varying one or two parameters (such as Snippets, samplers, guidance, steps, Effort Mode, or reference strength) across a grid and composing a labeled comparison sheet.
_Avoid_: batch run

**Archived Image**:
A locally persisted lossless PNG indexed by tags, recipe fields, and stars. Ordinary generation keeps the returned PNG intact. Locally composited retouches keep provenance in separate records to preserve protected pixels.
_Avoid_: cache file, export

**Retouch Draft** describes the selected tool, its parameters and the immutable source image ID. An assistant proposal becomes an editable draft only at the user’s direction.

**Selection** records painted and protected runs of source pixels. The larger focus crop provides context. Protection has precedence even when blending is enabled.

**Retouch History** keeps all stored attempts. Each **Version** has one source and one root. Multiple outputs of a single request form a group, ordered by response ordinal with a role for each output.

**Gallery visibility** records a user’s decision to show a version in the main gallery, recent results, searches and starred filters. Removing visibility keeps the version and its star.

## Relationships

- A **Generation Recipe** contains zero or many **Character Prompts** (optionally instantiated from **Character Cards**), **Snippets**, **Wildcards**, **Precise References**, and **Vibes**.
- Submitting a **Generation Recipe** or **XY Matrix Sweep** enqueues one or many **Resolved Prompts** into the **Generation Queue**, each subject to the **Anlas Guardrail** and producing an **Archived Image**.
