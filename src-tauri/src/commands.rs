use crate::{
    domain::{
        AccountState, ArchivedImage, BootstrapState, CharacterCard, CostEstimate, DenoisingFrame,
        GenerationRecipe, ModelId, QueueItem, ReverseImportResult, Snippet, StudioSettings,
        TagSuggestion, TagWeightAdjustment, TokenStatus, VibeItem, Wildcard, XySweepSpec,
    },
    error::StudioError,
    queue::StudioEventSink,
    studio::StudioCore,
};
use tauri::{AppHandle, Emitter, State};

pub struct TauriEventSink {
    app: AppHandle,
}

impl TauriEventSink {
    pub fn new(app: AppHandle) -> Self {
        Self { app }
    }
}

impl StudioEventSink for TauriEventSink {
    fn emit_account(&self, account: Option<AccountState>) {
        let _ = self.app.emit("AccountUpdated", account);
    }

    fn emit_denoising_frame(&self, frame: DenoisingFrame) {
        let _ = self.app.emit("DenoisingFrame", frame);
    }

    fn emit_queue(&self, items: Vec<QueueItem>) {
        let _ = self.app.emit("QueueUpdated", items);
    }

    fn emit_guardrail(&self, estimate: CostEstimate) {
        let _ = self.app.emit("GuardrailConfirmationRequired", estimate);
    }

    fn emit_archive_indexed(&self, image: ArchivedImage) {
        let _ = self.app.emit("ArchiveIndexed", image);
    }
}

// -------------------------------------------------------------------------
// Bootstrap, Vault & Settings
// -------------------------------------------------------------------------

#[tauri::command]
pub fn get_bootstrap_state(core: State<'_, StudioCore>) -> Result<BootstrapState, StudioError> {
    core.get_bootstrap_state()
}

#[tauri::command]
pub fn save_api_token(
    core: State<'_, StudioCore>,
    token: String,
) -> Result<TokenStatus, StudioError> {
    core.save_api_token(&token)
}

#[tauri::command]
pub fn clear_api_token(core: State<'_, StudioCore>) -> Result<TokenStatus, StudioError> {
    core.clear_api_token()
}

#[tauri::command]
pub async fn refresh_account_state(
    core: State<'_, StudioCore>,
) -> Result<AccountState, StudioError> {
    core.refresh_account_state().await
}

#[tauri::command]
pub fn update_settings(
    core: State<'_, StudioCore>,
    settings: StudioSettings,
) -> Result<StudioSettings, StudioError> {
    core.update_settings(settings)
}

// -------------------------------------------------------------------------
// Cost Estimation & Generation Queue
// -------------------------------------------------------------------------

#[tauri::command(async)]
pub fn estimate_cost(
    core: State<'_, StudioCore>,
    recipe: GenerationRecipe,
    count: Option<u32>,
) -> Result<CostEstimate, StudioError> {
    core.estimate_generation_cost(&recipe, count.unwrap_or(1))
}

#[tauri::command(async)]
pub fn estimate_xy_cost(
    core: State<'_, StudioCore>,
    spec: XySweepSpec,
) -> Result<CostEstimate, StudioError> {
    core.estimate_xy_cost(&spec)
}

#[tauri::command(async)]
pub fn enqueue_generation(
    core: State<'_, StudioCore>,
    recipe: GenerationRecipe,
    count: u32,
    allow_paid_spend_token: Option<String>,
) -> Result<Vec<QueueItem>, StudioError> {
    core.enqueue_generation(recipe, count, allow_paid_spend_token)
}

#[tauri::command(async)]
pub fn enqueue_xy_sweep(
    core: State<'_, StudioCore>,
    spec: XySweepSpec,
    allow_paid_spend_token: Option<String>,
) -> Result<Vec<QueueItem>, StudioError> {
    core.enqueue_xy_sweep(spec, allow_paid_spend_token)
}

#[tauri::command]
pub fn list_queue(core: State<'_, StudioCore>) -> Result<Vec<QueueItem>, StudioError> {
    core.list_queue()
}

#[tauri::command]
pub fn pause_queue(core: State<'_, StudioCore>) -> Result<Vec<QueueItem>, StudioError> {
    core.pause_queue()
}

#[tauri::command(async)]
pub fn resume_queue(
    core: State<'_, StudioCore>,
    allow_paid_spend_token: Option<String>,
) -> Result<Vec<QueueItem>, StudioError> {
    core.resume_queue(allow_paid_spend_token)
}

#[tauri::command]
pub fn cancel_queue_item(
    core: State<'_, StudioCore>,
    id: String,
) -> Result<Vec<QueueItem>, StudioError> {
    core.cancel_queue_item(&id)
}

#[tauri::command(async)]
pub fn retry_queue_item(
    core: State<'_, StudioCore>,
    id: String,
    allow_paid_spend_token: Option<String>,
) -> Result<Vec<QueueItem>, StudioError> {
    core.retry_queue_item(&id, allow_paid_spend_token)
}

#[tauri::command]
pub fn remove_queue_item(
    core: State<'_, StudioCore>,
    id: String,
) -> Result<Vec<QueueItem>, StudioError> {
    core.remove_queue_item(&id)
}

#[tauri::command]
pub fn clear_finished_queue(core: State<'_, StudioCore>) -> Result<Vec<QueueItem>, StudioError> {
    core.clear_finished_queue()
}

// -------------------------------------------------------------------------
// Vibe & Reverse Metadata Import
// -------------------------------------------------------------------------

#[tauri::command(async)]
pub fn prepare_vibe_from_image(
    core: State<'_, StudioCore>,
    image_base64: String,
    name: String,
    information_extracted: f64,
    strength: f64,
) -> Result<VibeItem, StudioError> {
    core.prepare_vibe_from_image(image_base64, name, information_extracted, strength)
}

#[tauri::command(async)]
pub fn import_vibe_file(
    core: State<'_, StudioCore>,
    bytes_base64: String,
    file_name: String,
) -> Result<Vec<VibeItem>, StudioError> {
    core.import_vibe_file(bytes_base64, file_name)
}

#[tauri::command(async)]
pub fn export_vibe_bundle(
    core: State<'_, StudioCore>,
    vibes: Vec<VibeItem>,
    as_bundle: bool,
) -> Result<String, StudioError> {
    core.export_vibe_bundle(vibes, as_bundle)
}

#[tauri::command(async)]
pub fn reverse_import_image(
    core: State<'_, StudioCore>,
    bytes_base64: String,
) -> Result<ReverseImportResult, StudioError> {
    core.reverse_import_image(bytes_base64)
}

// -------------------------------------------------------------------------
// Local PNG Archive & Safe Image Reading
// -------------------------------------------------------------------------

#[tauri::command(async)]
pub fn list_archived_images(
    core: State<'_, StudioCore>,
    search_query: Option<String>,
    tag: Option<String>,
    model: Option<ModelId>,
    starred_only: bool,
    limit: usize,
    offset: usize,
) -> Result<Vec<ArchivedImage>, StudioError> {
    core.list_archived_images(search_query, tag, model, starred_only, limit, offset)
}

#[tauri::command(async)]
pub fn read_archived_image_data_url(
    core: State<'_, StudioCore>,
    id: String,
) -> Result<String, StudioError> {
    core.read_archived_image_data_url(&id)
}

#[tauri::command]
pub fn toggle_archived_star(
    core: State<'_, StudioCore>,
    id: String,
    starred: bool,
) -> Result<ArchivedImage, StudioError> {
    core.toggle_archived_star(&id, starred)
}

#[tauri::command(async)]
pub fn delete_archived_image(
    core: State<'_, StudioCore>,
    id: String,
    delete_file: bool,
) -> Result<(), StudioError> {
    core.delete_archived_image(&id, delete_file)
}

#[tauri::command(async)]
pub fn reindex_archive(core: State<'_, StudioCore>) -> Result<usize, StudioError> {
    core.reindex_archive()
}

// -------------------------------------------------------------------------
// Modular Library & Bilingual Tags
// -------------------------------------------------------------------------

#[tauri::command]
pub fn list_snippets(core: State<'_, StudioCore>) -> Result<Vec<Snippet>, StudioError> {
    core.list_snippets()
}

#[tauri::command]
pub fn upsert_snippet(
    core: State<'_, StudioCore>,
    snippet: Snippet,
) -> Result<Snippet, StudioError> {
    core.upsert_snippet(snippet)
}

#[tauri::command]
pub fn delete_snippet(core: State<'_, StudioCore>, id: String) -> Result<(), StudioError> {
    core.delete_snippet(&id)
}

#[tauri::command]
pub fn list_character_cards(
    core: State<'_, StudioCore>,
) -> Result<Vec<CharacterCard>, StudioError> {
    core.list_character_cards()
}

#[tauri::command]
pub fn upsert_character_card(
    core: State<'_, StudioCore>,
    card: CharacterCard,
) -> Result<CharacterCard, StudioError> {
    core.upsert_character_card(card)
}

#[tauri::command]
pub fn delete_character_card(core: State<'_, StudioCore>, id: String) -> Result<(), StudioError> {
    core.delete_character_card(&id)
}

#[tauri::command]
pub fn list_wildcards(core: State<'_, StudioCore>) -> Result<Vec<Wildcard>, StudioError> {
    core.list_wildcards()
}

#[tauri::command]
pub fn upsert_wildcard(
    core: State<'_, StudioCore>,
    wildcard: Wildcard,
) -> Result<Wildcard, StudioError> {
    core.upsert_wildcard(wildcard)
}

#[tauri::command]
pub fn delete_wildcard(core: State<'_, StudioCore>, id: String) -> Result<(), StudioError> {
    core.delete_wildcard(&id)
}

#[tauri::command]
pub async fn suggest_tags(
    core: State<'_, StudioCore>,
    query: String,
    model: ModelId,
    furry_mode: bool,
    online: bool,
) -> Result<Vec<TagSuggestion>, StudioError> {
    core.suggest_tags(&query, model, furry_mode, online).await
}

#[tauri::command]
pub fn adjust_tag_weight(
    core: State<'_, StudioCore>,
    prompt: String,
    selection_start: usize,
    selection_end: usize,
    delta: f64,
) -> TagWeightAdjustment {
    core.adjust_tag_weight(&prompt, selection_start, selection_end, delta)
}
