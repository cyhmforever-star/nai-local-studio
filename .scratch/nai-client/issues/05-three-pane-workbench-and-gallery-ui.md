# 05: Three-Pane Desktop Workbench, 2D Character Stage & Fullscreen Gallery UI

**What to build**: Deliver the complete NovelAI-grade three-pane dark desktop workbench and one-click Fullscreen Gallery in React/TypeScript wired to `StudioCore` commands and live events, including bilingual tag autocomplete popups, `Cmd/Ctrl + Up/Down` tag weight shortcuts, interactive 2D Character Prompt coordinate canvas, Precise Reference & Vibe drawers, Anlas Guardrail breakdown confirmation modal, Generation Queue & Library/XY drawers, and window-wide PNG/Vibe drag-and-drop import.
**Blocked by**: #04 Modular Library, Bilingual Tag Autocomplete, Generation Queue & XY Matrix Sweep

## Acceptance Criteria
- [ ] Left pane dynamically adapts controls to the selected V5 / V4.5 model and Effort Mode (hiding custom UC/CFG rescale on V5 Medium, toggling Outfit & Prefer-Same-Outfit on V5 Precise Reference vs Fidelity on V4.5, suspending Vibes on V5 or when Precise References are active, and managing upload-only Img2Img).
- [ ] Center pane provides a live MessagePack denoising preview viewport, real-time Anlas cost badge, Guardrail confirmation dialog and entry to XY Matrix Sweep.
- [ ] Right inspector switches between the live Generation Queue (progress, `MaybeProcessed` warning state, pause/resume/cancel) and Base & UC editors with bilingual autocomplete, `Cmd/Ctrl + Up/Down` numeric weight shortcuts and a 2D stage for up to 32 free-positioned V5 or 6 grid-snapped V4.5 characters.
- [ ] Fullscreen Gallery filters Archived Images by tag, model, search text, and star rating, inspects full recipes, restores any image to the workbench in one click, and global drag-and-drop opens selective import for any NovelAI PNG (including stealth metadata) or `.naiv4vibe` / `.naiv4vibebundle`.
- [ ] Vitest component/logic tests and `pnpm build` pass with zero TypeScript errors.

## 0.4.0 workbench extension
- [x] Reach all six searchable library categories from the top of the left inspector. Provide keyboard navigation, confirmed deletion, recoverable errors and readable long names.
- [x] Save selected or full artist text and raw prompt pairs from the editor. Preview destructive replacements. Allow snippet copying without moving the original.
- [x] Target a specific character for outfit changes and reuse saved card snapshots after the original outfit changes or is deleted. Cover the flows in `src/__tests__/library-workflows.test.tsx`.
- [x] Keep drafts across navigation, detach stale snippet targets, protect edits during slow restores and show outfit snapshots in gallery details. Keep quick additions on multi-line XY axes separate from literal prompt text.

## Out of Scope
- Raster drawing tools, brush/eraser canvas, inpainting mask editor, and Director Tools / Enhance / Upscale UI.
