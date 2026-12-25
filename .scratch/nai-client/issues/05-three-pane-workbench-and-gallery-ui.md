# 05: Three-Pane Desktop Workbench, 2D Character Stage & Fullscreen Gallery UI

**What to build**: Deliver the complete NovelAI-grade three-pane dark desktop workbench and one-click Fullscreen Gallery in React/TypeScript wired to `StudioCore` commands and live events, including bilingual tag autocomplete popups, `Cmd/Ctrl + Up/Down` tag weight shortcuts, interactive 2D Character Prompt coordinate canvas, Precise Reference & Vibe drawers, Anlas Guardrail breakdown confirmation modal, Generation Queue & Library/XY drawers, and window-wide PNG/Vibe drag-and-drop import.
**Blocked by**: #04 Modular Library, Bilingual Tag Autocomplete, Generation Queue & XY Matrix Sweep

## Acceptance Criteria
- [ ] Left pane dynamically adapts controls to the selected V5 / V4.5 model and Effort Mode (hiding custom UC/CFG rescale on V5 Medium, toggling Outfit & Prefer-Same-Outfit on V5 Precise Reference vs Fidelity on V4.5, suspending Vibes on V5 or when Precise References are active, and managing upload-only Img2Img).
- [ ] Center pane provides Base & UC prompt editors with bilingual Chinese/English autocomplete dropdown and `Cmd/Ctrl + Up/Down` numeric weight shortcuts, an interactive 2D spatial stage for up to 32 free-positioned V5 characters or 6 5x5-snapped V4.5 characters, live MessagePack denoising preview viewport, and real-time Anlas cost badge + Guardrail confirmation dialog.
- [ ] Right collapsible drawer switches smoothly between live Generation Queue (progress, `MaybeProcessed` warning state, pause/resume/cancel), Snippets / Character Cards / Wildcards manager, and XY Matrix Sweep configurator + composite sheet viewer.
- [ ] Fullscreen Gallery filters Archived Images by tag, model, search text, and star rating, inspects full recipes, restores any image to the workbench in one click, and global drag-and-drop opens selective import for any NovelAI PNG (including stealth metadata) or `.naiv4vibe` / `.naiv4vibebundle`.
- [ ] Vitest component/logic tests and `pnpm build` pass with zero TypeScript errors.

## Out of Scope
- Raster drawing tools, brush/eraser canvas, inpainting mask editor, and Director Tools / Enhance / Upscale UI.
