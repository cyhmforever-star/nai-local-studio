use crate::{
    archive::{ArchiveDetails, ArchiveSummary},
    domain::{
        AccountState, ArchivedImage, BootstrapState, CharacterCard, CostEstimate, DenoisingFrame,
        GenerationRecipe, ModelId, QueueItem, QueueStatus, ReverseImportResult, Snippet,
        StudioSettings, TagSuggestion, TagWeightAdjustment, TextPreset, TokenStatus, VibeItem,
        Wildcard, XySweepSpec,
    },
    error::StudioError,
    protocol::presets::GenerationPlan,
    queue::StudioEventSink,
    retouch::RetouchDraft,
    retouch_history::RetouchVersion,
    studio::StudioCore,
};
use tauri::{AppHandle, Emitter, Manager, State};

/// Keep original conditioning images, masks and encoded vectors on the native side.
#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueSummary {
    id: String,
    local_retry_only: bool,
    model: ModelId,
    prompt: String,
    status: QueueStatus,
    estimated_anlas: u64,
    error: Option<String>,
    sweep_id: Option<String>,
    archived_image_ids: Vec<String>,
    created_at: i64,
}

fn summarize_queue(core: Option<&StudioCore>, items: Vec<QueueItem>) -> Vec<QueueSummary> {
    items
        .into_iter()
        .map(|item| QueueSummary {
            // This is display information, not authority to send. Retry checks
            // durable state again under the queue lock, regardless of the UI.
            local_retry_only: match item.status {
                QueueStatus::MaybeProcessed => core.is_some_and(|core| {
                    core.queue_item_has_staged_images(&item.id).unwrap_or(false)
                }),
                QueueStatus::Failed => {
                    item.sweep_id.is_some() && !item.archived_image_ids.is_empty()
                }
                _ => false,
            },
            id: item.id,
            model: GenerationPlan::new(&item.recipe).map_or(item.recipe.model, |plan| plan.model),
            prompt: item
                .resolved
                .as_ref()
                .map_or(&item.recipe.prompt, |r| &r.prompt)
                .chars()
                .take(200)
                .collect(),
            status: item.status,
            estimated_anlas: item.estimated_anlas,
            error: item.error,
            sweep_id: item.sweep_id,
            archived_image_ids: item.archived_image_ids,
            created_at: item.created_at,
        })
        .collect()
}

async fn blocking<T: Send + 'static>(
    core: State<'_, StudioCore>,
    job: impl FnOnce(StudioCore) -> Result<T, StudioError> + Send + 'static,
) -> Result<T, StudioError> {
    let core = core.inner().clone();
    tauri::async_runtime::spawn_blocking(move || job(core))
        .await
        .map_err(|_| StudioError::Database)?
}

pub struct TauriEventSink {
    app: AppHandle,
}

#[cfg(test)]
#[test]
fn queue_payload_is_a_bounded_display_projection() {
    let items = summarize_queue(
        None,
        vec![QueueItem {
            id: "q".into(),
            recipe: GenerationRecipe {
                prompt: "画".repeat(2048),
                negative_prompt: "private".repeat(2048),
                ..Default::default()
            },
            status: QueueStatus::Pending,
            resolved: None,
            estimated_anlas: 4,
            error: None,
            sweep_id: None,
            archived_image_ids: vec![],
            created_at: 1,
        }],
    );
    let json = serde_json::to_string(&items).unwrap();
    assert!(json.len() < 1024);
    assert!(!json.contains("recipe") && !json.contains("private"));
    assert_eq!(items[0].prompt.chars().count(), 200);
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
        let core = self.app.try_state::<StudioCore>();
        let _ = self
            .app
            .emit("QueueUpdated", summarize_queue(core.as_deref(), items));
    }

    fn emit_guardrail(&self, estimate: CostEstimate) {
        let _ = self.app.emit("GuardrailConfirmationRequired", estimate);
    }

    fn emit_archive_indexed(&self, image: ArchivedImage) {
        let _ = self.app.emit("ArchiveIndexed", image.id);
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
pub async fn estimate_cost(
    core: State<'_, StudioCore>,
    recipe: GenerationRecipe,
    count: Option<u32>,
) -> Result<CostEstimate, StudioError> {
    blocking(core, move |core| {
        core.estimate_generation_cost(&recipe, count.unwrap_or(1))
    })
    .await
}

#[tauri::command(async)]
pub async fn estimate_xy_cost(
    core: State<'_, StudioCore>,
    spec: XySweepSpec,
) -> Result<CostEstimate, StudioError> {
    blocking(core, move |core| core.estimate_xy_cost(&spec)).await
}

#[tauri::command(async)]
pub fn enqueue_generation(
    core: State<'_, StudioCore>,
    recipe: GenerationRecipe,
    count: u32,
    allow_paid_spend_token: Option<String>,
) -> Result<Vec<QueueSummary>, StudioError> {
    core.enqueue_generation(recipe, count, allow_paid_spend_token)
        .map(|items| summarize_queue(Some(&core), items))
}

#[tauri::command(async)]
pub fn enqueue_xy_sweep(
    core: State<'_, StudioCore>,
    spec: XySweepSpec,
    allow_paid_spend_token: Option<String>,
) -> Result<Vec<QueueSummary>, StudioError> {
    core.enqueue_xy_sweep(spec, allow_paid_spend_token)
        .map(|items| summarize_queue(Some(&core), items))
}

#[tauri::command(async)]
pub fn list_queue(core: State<'_, StudioCore>) -> Result<Vec<QueueSummary>, StudioError> {
    core.list_queue()
        .map(|items| summarize_queue(Some(&core), items))
}

#[tauri::command(async)]
pub fn pause_queue(core: State<'_, StudioCore>) -> Result<Vec<QueueSummary>, StudioError> {
    core.pause_queue()
        .map(|items| summarize_queue(Some(&core), items))
}

#[tauri::command(async)]
pub fn resume_queue(
    core: State<'_, StudioCore>,
    allow_paid_spend_token: Option<String>,
) -> Result<Vec<QueueSummary>, StudioError> {
    core.resume_queue(allow_paid_spend_token)
        .map(|items| summarize_queue(Some(&core), items))
}

#[tauri::command(async)]
pub fn cancel_queue_item(
    core: State<'_, StudioCore>,
    id: String,
) -> Result<Vec<QueueSummary>, StudioError> {
    core.cancel_queue_item(&id)
        .map(|items| summarize_queue(Some(&core), items))
}

#[tauri::command(async)]
pub fn retry_queue_item(
    core: State<'_, StudioCore>,
    id: String,
    allow_paid_spend_token: Option<String>,
) -> Result<Vec<QueueSummary>, StudioError> {
    core.retry_queue_item(&id, allow_paid_spend_token)
        .map(|items| summarize_queue(Some(&core), items))
}

#[tauri::command(async)]
pub fn remove_queue_item(
    core: State<'_, StudioCore>,
    id: String,
) -> Result<Vec<QueueSummary>, StudioError> {
    core.remove_queue_item(&id)
        .map(|items| summarize_queue(Some(&core), items))
}

#[tauri::command(async)]
pub fn clear_finished_queue(core: State<'_, StudioCore>) -> Result<Vec<QueueSummary>, StudioError> {
    core.clear_finished_queue()
        .map(|items| summarize_queue(Some(&core), items))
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

#[tauri::command]
pub async fn list_archived_images(
    core: State<'_, StudioCore>,
    search_query: Option<String>,
    tag: Option<String>,
    model: Option<ModelId>,
    starred_only: bool,
    limit: usize,
    offset: usize,
) -> Result<Vec<ArchiveSummary>, StudioError> {
    blocking(core, move |core| {
        core.archive_summaries(
            search_query.as_deref(),
            tag.as_deref(),
            model,
            starred_only,
            limit,
            offset,
        )
    })
    .await
}

#[tauri::command]
pub async fn read_archive_thumbnail(
    core: State<'_, StudioCore>,
    id: String,
) -> Result<String, StudioError> {
    blocking(core, move |core| core.archive_thumbnail(&id)).await
}

#[tauri::command]
pub async fn get_archive_details(
    core: State<'_, StudioCore>,
    id: String,
) -> Result<ArchiveDetails, StudioError> {
    blocking(core, move |core| core.archive_details(&id)).await
}

#[tauri::command]
pub async fn get_archived_recipe(
    core: State<'_, StudioCore>,
    id: String,
) -> Result<GenerationRecipe, StudioError> {
    blocking(core, move |core| core.archived_recipe(&id)).await
}

#[tauri::command]
pub async fn read_archived_image_data_url(
    core: State<'_, StudioCore>,
    id: String,
) -> Result<String, StudioError> {
    blocking(core, move |core| core.read_archived_image_data_url(&id)).await
}

#[tauri::command]
pub async fn toggle_archived_star(
    core: State<'_, StudioCore>,
    id: String,
    starred: bool,
) -> Result<ArchiveSummary, StudioError> {
    blocking(core, move |core| core.star_archive_summary(&id, starred)).await
}

#[tauri::command]
pub async fn delete_archived_image(
    core: State<'_, StudioCore>,
    id: String,
    delete_file: bool,
) -> Result<(), StudioError> {
    blocking(core, move |core| {
        core.delete_archived_image(&id, delete_file)
    })
    .await
}

#[tauri::command]
pub async fn reindex_archive(core: State<'_, StudioCore>) -> Result<usize, StudioError> {
    blocking(core, |core| core.reindex_archive()).await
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
pub fn list_text_presets(core: State<'_, StudioCore>) -> Result<Vec<TextPreset>, StudioError> {
    core.list_text_presets()
}

#[tauri::command]
pub fn upsert_text_preset(
    core: State<'_, StudioCore>,
    preset: TextPreset,
) -> Result<TextPreset, StudioError> {
    core.upsert_text_preset(preset)
}

#[tauri::command]
pub fn delete_text_preset(core: State<'_, StudioCore>, id: String) -> Result<(), StudioError> {
    core.delete_text_preset(&id)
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

// Retouch IPC accepts archive IDs, never paths or source image bytes. Keep
// source validation, mask processing and history I/O off the UI thread.
#[tauri::command(async)]
pub async fn estimate_retouch_cost(
    core: State<'_, StudioCore>,
    draft: RetouchDraft,
    use_paid: Option<bool>,
) -> Result<CostEstimate, StudioError> {
    blocking(core, move |core| {
        core.estimate_retouch_cost_with_billing(&draft, use_paid.unwrap_or(false))
    })
    .await
}

#[tauri::command(async)]
pub async fn enqueue_retouch(
    core: State<'_, StudioCore>,
    draft: RetouchDraft,
    allow_paid_spend_token: Option<String>,
    use_paid: Option<bool>,
) -> Result<QueueSummary, StudioError> {
    blocking(core, move |core| {
        let item = core.enqueue_retouch_with_billing(
            draft,
            allow_paid_spend_token,
            use_paid.unwrap_or(false),
        )?;
        summarize_queue(Some(&core), vec![item])
            .pop()
            .ok_or(StudioError::Database)
    })
    .await
}

#[tauri::command(async)]
pub async fn retouch_history(
    core: State<'_, StudioCore>,
    root_id: Option<String>,
    limit: usize,
    offset: usize,
) -> Result<Vec<RetouchVersion>, StudioError> {
    blocking(core, move |core| {
        core.retouch_history(root_id.as_deref(), limit.min(100), offset)
    })
    .await
}

#[tauri::command(async)]
pub async fn retouch_source(
    core: State<'_, StudioCore>,
    id: String,
) -> Result<ArchiveSummary, StudioError> {
    blocking(core, move |core| core.retouch_source(&id)).await
}

#[tauri::command(async)]
pub async fn retouch_version(
    core: State<'_, StudioCore>,
    id: String,
) -> Result<Option<RetouchVersion>, StudioError> {
    blocking(core, move |core| core.retouch_version(&id)).await
}

#[tauri::command(async)]
pub async fn set_retouch_gallery(
    core: State<'_, StudioCore>,
    ids: Vec<String>,
    in_gallery: bool,
) -> Result<(), StudioError> {
    blocking(core, move |core| core.set_retouch_gallery(&ids, in_gallery)).await
}

#[tauri::command(async)]
pub async fn delete_retouch_versions(
    core: State<'_, StudioCore>,
    ids: Vec<String>,
) -> Result<Option<String>, StudioError> {
    blocking(core, move |core| core.delete_retouch_versions(&ids)).await
}
