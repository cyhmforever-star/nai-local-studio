# 03: Vibe SHA-256 Cache, Open PNG Archive & Stealth Metadata Reverse Import

**What to build**: Implement V4.5 `/ai/encode-vibe` encoding with permanent local SHA-256 deduplication, `.naiv4vibe` / `.naiv4vibebundle` / PNG `naidata` import and export, verbatim lossless PNG archiving to an open user folder with SQLite search indexing, and drag-and-drop reverse recipe extraction across PNG text chunks, EXIF, and column-major alpha-channel `stealth_pngcomp` / `stealth_pnginfo` metadata.
**Blocked by**: #01 Tauri v2 Scaffold, Hexagonal StudioCore Seam & OS Account Vault

## Acceptance Criteria
- [ ] Encoding a Vibe caches the vector permanently in SQLite keyed by `(image_sha256, model, sorted_params_sha256)` so repeated runs incur zero `/ai/encode-vibe` calls and 0 encoding Anlas; multi-vibe strengths normalize when absolute sum `> 1.0` and `normalize_reference_strength_multiple` is enabled.
- [ ] Importing and exporting `.naiv4vibe`, `.naiv4vibebundle`, and PNG uncompressed `iTXt` `naidata` chunks enforces 64-char lowercase SHA-256 IDs and `data:` URL thumbnails.
- [ ] Generated PNGs save verbatim to the open archive directory while indexing path, tags, recipe JSON, model, seed, dimensions, and star rating in SQLite for instant filtering.
- [ ] Reverse metadata parser extracts recipes from `tEXt` / `zTXt` / `iTXt` `Comment`, EXIF `UserComment`, and alpha-channel LSB `stealth_pngcomp` (gzip) / `stealth_pnginfo`, cleanly stripping auto-injected Quality Tags, UC Presets, `fur dataset, `, and `teXt:` blocks back into editable Generation Recipe fields, Character Prompts, and embedded Vibes.

## Out of Scope
- Custom raster Vibe mask drawing UI (imported masks inside existing `.naiv4vibe` bundles are preserved transparently).
