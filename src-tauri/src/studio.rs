use crate::{
    archive::{
        delete_archived_image_record, query_archived_images, reindex_archive_directory,
        set_archived_image_starred,
    },
    db::StudioDb,
    domain::{
        AccountState, ArchivedImage, BootstrapState, CharacterCard, CostEstimate,
        EncodedVibePayload, GenerationRecipe, ModelId, QueueItem, QueueStatus, ReverseImportResult,
        Snippet, StudioSettings, TagSuggestion, TagWeightAdjustment, TokenStatus, VibeItem,
        Wildcard, XySweepSpec,
    },
    error::{StudioError, StudioResult},
    gateway::NovelAiGateway,
    library::{
        delete_character_card, delete_snippet, delete_wildcard, list_character_cards,
        list_snippets, list_wildcards, upsert_character_card, upsert_snippet, upsert_wildcard,
    },
    metadata::reverse_import_from_bytes,
    pricing::{estimate_batch_cost_with_cache, verify_guardrail_confirmation},
    queue::{
        self,
        events::{NoopEventSink, StudioEventSink},
        store, GenerationQueue,
    },
    tags::{adjust_tag_weight, merge_tag_suggestions, search_offline_tags},
    vault::{redact_token, validate_token, CredentialVault},
    vibe::{
        export_naiv4vibe, export_naiv4vibebundle, image_sha256, image_vibe, import_vibes,
        is_vibe_cached, params_sha256,
    },
};
use base64::{engine::general_purpose::STANDARD, Engine};
use parking_lot::{Mutex, RwLock};
use rusqlite::{params, OptionalExtension};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use uuid::Uuid;

const TAG_SUGGESTION_LIMIT: usize = 30;

#[derive(Default)]
struct Session {
    revision: u64,
    account: Option<AccountState>,
}

struct CoreInner {
    db: StudioDb,
    gateway: Arc<dyn NovelAiGateway>,
    vault: Arc<dyn CredentialVault>,
    session: Mutex<Session>,
    settings: RwLock<StudioSettings>,
    event_sink: RwLock<Arc<dyn StudioEventSink>>,
    default_archive_dir: RwLock<PathBuf>,
    queue: GenerationQueue,
}

#[derive(Clone)]
pub struct StudioCore {
    inner: Arc<CoreInner>,
}

impl StudioCore {
    pub fn new(
        db: StudioDb,
        vault: Arc<dyn CredentialVault>,
        gateway: Arc<dyn NovelAiGateway>,
    ) -> StudioResult<Self> {
        let settings = RwLock::new(db.load_settings()?);
        // Crash recovery: never auto-re-run a potentially billed Running item.
        store::recover_interrupted_items(&db)?;
        let fallback_dir =
            std::env::temp_dir().join(format!("nai-studio-archive-{}", Uuid::new_v4().simple()));
        Ok(Self {
            inner: Arc::new(CoreInner {
                db,
                gateway,
                vault,
                session: Mutex::default(),
                settings,
                event_sink: RwLock::new(Arc::new(NoopEventSink)),
                default_archive_dir: RwLock::new(fallback_dir),
                queue: GenerationQueue::new(),
            }),
        })
    }

    pub fn with_event_sink(self, sink: Arc<dyn StudioEventSink>) -> Self {
        *self.inner.event_sink.write() = sink;
        self
    }

    pub fn with_default_archive_dir(self, dir: impl Into<PathBuf>) -> Self {
        *self.inner.default_archive_dir.write() = dir.into();
        self
    }

    pub fn with_retry_base_backoff(self, duration: Duration) -> Self {
        self.inner.queue.set_retry_base_backoff(duration);
        self
    }

    pub(crate) fn db(&self) -> &StudioDb {
        &self.inner.db
    }

    pub(crate) fn gateway(&self) -> &Arc<dyn NovelAiGateway> {
        &self.inner.gateway
    }

    pub(crate) fn event_sink(&self) -> Arc<dyn StudioEventSink> {
        self.inner.event_sink.read().clone()
    }

    pub(crate) fn queue(&self) -> &GenerationQueue {
        &self.inner.queue
    }

    pub(crate) fn effective_archive_dir(&self) -> StudioResult<PathBuf> {
        let configured = self.settings().archive_dir;
        let dir = if configured.trim().is_empty() {
            self.inner.default_archive_dir.read().clone()
        } else {
            PathBuf::from(configured)
        };
        if dir.as_os_str().is_empty() {
            return Err(StudioError::InvalidArchiveDirectory);
        }
        fs::create_dir_all(&dir)?;
        Ok(dir)
    }

    /// Waits until the sequential queue worker finishes all active/pending work.
    pub async fn wait_for_queue_idle(&self) {
        let mut rx = self.inner.queue.subscribe_active();
        while *rx.borrow_and_update() {
            if rx.changed().await.is_err() {
                break;
            }
        }
    }

    pub fn get_bootstrap_state(&self) -> StudioResult<BootstrapState> {
        let mut session = self.inner.session.lock();
        let token = self.inner.vault.get_token()?;
        if token.is_none() {
            // The entry may also have been removed from the OS vault directly.
            session.revision += 1;
            session.account = None;
        }
        Ok(BootstrapState {
            settings: self.settings(),
            token: redact_token(token.as_deref()),
            account: session.account.clone(),
        })
    }

    pub fn save_api_token(&self, token: &str) -> StudioResult<TokenStatus> {
        let token = token.trim();
        validate_token(token)?;
        {
            let mut session = self.inner.session.lock();
            self.inner.vault.save_token(token)?;
            session.revision += 1;
            session.account = None;
        }
        self.event_sink().emit_account(None);
        Ok(redact_token(Some(token)))
    }

    pub fn clear_api_token(&self) -> StudioResult<TokenStatus> {
        {
            let mut session = self.inner.session.lock();
            self.inner.vault.clear_token()?;
            session.revision += 1;
            session.account = None;
        }
        self.event_sink().emit_account(None);
        Ok(redact_token(None))
    }

    /// Rust-only access for gateway operations. Never register this as an IPC command.
    pub(crate) fn require_token(&self) -> StudioResult<String> {
        let token = self
            .inner
            .vault
            .get_token()?
            .ok_or(StudioError::MissingToken)?;
        validate_token(&token)?;
        Ok(token)
    }

    pub async fn refresh_account_state(&self) -> StudioResult<AccountState> {
        // Do not hold the vault/session lock across network I/O. A token change
        // or a newer refresh invalidates this request even if it finishes last.
        let (revision, token) = {
            let mut session = self.inner.session.lock();
            session.revision += 1;
            session.account = None;
            (session.revision, self.require_token()?)
        };
        let result = self.inner.gateway.fetch_account_state(&token).await;
        let account = {
            let mut session = self.inner.session.lock();
            if session.revision != revision {
                return Err(StudioError::AccountChanged);
            }
            match result {
                Ok(account) => {
                    session.account = Some(account.clone());
                    Ok(account)
                }
                Err(err) => Err(err),
            }
        };
        self.event_sink().emit_account(self.account_state());
        account
    }

    /// Best-effort post-spend account refresh that preserves existing cached account
    /// state if the poll fails transiently or when no subscription fixture is installed.
    pub(crate) async fn refresh_account_state_best_effort(&self) {
        let (revision, token) = {
            let session = self.inner.session.lock();
            let Ok(token) = self.require_token() else {
                return;
            };
            (session.revision, token)
        };
        let Ok(account) = self.inner.gateway.fetch_account_state(&token).await else {
            return;
        };
        let updated = {
            let mut session = self.inner.session.lock();
            if session.revision != revision {
                return;
            }
            session.account = Some(account.clone());
            account
        };
        self.event_sink().emit_account(Some(updated));
    }

    pub fn account_state(&self) -> Option<AccountState> {
        self.inner.session.lock().account.clone()
    }

    pub fn settings(&self) -> StudioSettings {
        self.inner.settings.read().clone()
    }

    pub fn update_settings(&self, settings: StudioSettings) -> StudioResult<StudioSettings> {
        let mut current = self.inner.settings.write();
        // A disconnected external archive must not prevent enabling the guardrail.
        if current.archive_dir != settings.archive_dir && !settings.archive_dir.is_empty() {
            let path = Path::new(&settings.archive_dir);
            if !path.is_absolute() || !path.is_dir() {
                return Err(StudioError::InvalidArchiveDirectory);
            }
        }
        self.inner.db.save_settings(&settings)?;
        *current = settings.clone();
        Ok(settings)
    }

    // -------------------------------------------------------------------------
    // Cost Estimation & Generation Queue
    // -------------------------------------------------------------------------

    pub fn estimate_cost(&self, recipe: &GenerationRecipe) -> StudioResult<CostEstimate> {
        let account = self.account_state();
        estimate_batch_cost_with_cache(
            std::slice::from_ref(recipe),
            account.as_ref(),
            |vibe, model, _| is_vibe_cached(self.db(), vibe, model),
        )
    }

    pub fn estimate_xy_cost(&self, spec: &XySweepSpec) -> StudioResult<CostEstimate> {
        queue::estimate_xy_sweep_cost(self, spec)
    }

    pub fn enqueue_recipes(
        &self,
        recipes: Vec<GenerationRecipe>,
        allow_paid_spend_token: Option<String>,
    ) -> StudioResult<Vec<QueueItem>> {
        queue::enqueue_recipes(self, recipes, allow_paid_spend_token)
    }

    pub fn enqueue_generation(
        &self,
        recipe: GenerationRecipe,
        count: u32,
        allow_paid_spend_token: Option<String>,
    ) -> StudioResult<Vec<QueueItem>> {
        queue::enqueue_generation(self, recipe, count, allow_paid_spend_token)
    }

    pub fn enqueue_xy_sweep(
        &self,
        spec: XySweepSpec,
        allow_paid_spend_token: Option<String>,
    ) -> StudioResult<Vec<QueueItem>> {
        queue::enqueue_xy_sweep(self, spec, allow_paid_spend_token)
    }

    pub fn list_queue(&self) -> StudioResult<Vec<QueueItem>> {
        store::load_queue_items(self.db())
    }

    pub fn pause_queue(&self) -> StudioResult<Vec<QueueItem>> {
        self.queue().set_paused(true);
        let items =
            store::transition_status_bulk(self.db(), QueueStatus::Pending, QueueStatus::Paused)?;
        self.event_sink().emit_queue(items.clone());
        Ok(items)
    }

    pub fn resume_queue(
        &self,
        allow_paid_spend_token: Option<String>,
    ) -> StudioResult<Vec<QueueItem>> {
        let current = store::load_queue_items(self.db())?;
        let runnable_recipes: Vec<GenerationRecipe> = current
            .iter()
            .filter(|i| matches!(i.status, QueueStatus::Paused | QueueStatus::Pending))
            .map(|i| i.recipe.clone())
            .collect();
        if !runnable_recipes.is_empty() {
            let account = self.account_state();
            let estimate = estimate_batch_cost_with_cache(
                &runnable_recipes,
                account.as_ref(),
                |vibe, model, _| is_vibe_cached(self.db(), vibe, model),
            )?;
            let settings = self.settings();
            if let Err(StudioError::GuardrailConfirmationRequired(est)) =
                verify_guardrail_confirmation(
                    settings.anlas_guardrail_enabled,
                    &estimate,
                    allow_paid_spend_token.as_deref(),
                )
            {
                self.event_sink().emit_guardrail(est.clone());
                return Err(StudioError::GuardrailConfirmationRequired(est));
            }
        }
        self.queue().set_paused(false);
        let items =
            store::transition_status_bulk(self.db(), QueueStatus::Paused, QueueStatus::Pending)?;
        self.event_sink().emit_queue(items.clone());
        if items.iter().any(|i| i.status == QueueStatus::Pending) {
            self.queue().start_worker_if_idle(self.clone());
        }
        Ok(items)
    }

    pub fn cancel_queue_item(&self, id: &str) -> StudioResult<Vec<QueueItem>> {
        let mut item = store::load_queue_item(self.db(), id)?
            .ok_or_else(|| StudioError::NotFound("Queue item".into()))?;
        match item.status {
            QueueStatus::Running => {
                self.queue().mark_cancelled(id);
                item.status = QueueStatus::Cancelled;
                item.error = None;
                store::update_queue_item(self.db(), &item)?;
            }
            QueueStatus::Pending | QueueStatus::Paused => {
                item.status = QueueStatus::Cancelled;
                item.error = None;
                store::update_queue_item(self.db(), &item)?;
            }
            _ => {}
        }
        let items = store::load_queue_items(self.db())?;
        self.event_sink().emit_queue(items.clone());
        Ok(items)
    }

    pub fn retry_queue_item(
        &self,
        id: &str,
        allow_paid_spend_token: Option<String>,
    ) -> StudioResult<Vec<QueueItem>> {
        let mut item = store::load_queue_item(self.db(), id)?
            .ok_or_else(|| StudioError::NotFound("Queue item".into()))?;
        if matches!(
            item.status,
            QueueStatus::Pending | QueueStatus::Running | QueueStatus::Completed
        ) {
            return Err(StudioError::Validation(
                "Only failed, cancelled, paused, or uncertain items can be retried".into(),
            ));
        }
        let estimate = self.estimate_cost(&item.recipe)?;
        let settings = self.settings();
        if let Err(StudioError::GuardrailConfirmationRequired(est)) = verify_guardrail_confirmation(
            settings.anlas_guardrail_enabled,
            &estimate,
            allow_paid_spend_token.as_deref(),
        ) {
            self.event_sink().emit_guardrail(est.clone());
            return Err(StudioError::GuardrailConfirmationRequired(est));
        }
        self.queue().clear_cancelled(id);
        item.status = if self.queue().is_paused() {
            QueueStatus::Paused
        } else {
            QueueStatus::Pending
        };
        item.estimated_anlas = estimate.total_anlas;
        item.error = None;
        store::update_queue_item(self.db(), &item)?;
        let items = store::load_queue_items(self.db())?;
        self.event_sink().emit_queue(items.clone());
        if item.status == QueueStatus::Pending {
            self.queue().start_worker_if_idle(self.clone());
        }
        Ok(items)
    }

    pub fn remove_queue_item(&self, id: &str) -> StudioResult<Vec<QueueItem>> {
        let item = store::load_queue_item(self.db(), id)?
            .ok_or_else(|| StudioError::NotFound("Queue item".into()))?;
        if item.status == QueueStatus::Running {
            return Err(StudioError::Validation(
                "Cancel a running queue item before removing it".into(),
            ));
        }
        store::remove_queue_item(self.db(), id)?;
        let items = store::load_queue_items(self.db())?;
        self.event_sink().emit_queue(items.clone());
        Ok(items)
    }

    pub fn clear_finished_queue(&self) -> StudioResult<Vec<QueueItem>> {
        store::clear_finished_queue_items(self.db())?;
        let items = store::load_queue_items(self.db())?;
        self.event_sink().emit_queue(items.clone());
        Ok(items)
    }

    // -------------------------------------------------------------------------
    // Vibe Preparation, Interop & Reverse Metadata Import
    // -------------------------------------------------------------------------

    pub fn prepare_vibe_from_image(
        &self,
        image_base64: String,
        name: String,
        information_extracted: f64,
        strength: f64,
    ) -> StudioResult<VibeItem> {
        if !(0.01..=1.0).contains(&information_extracted) || !strength.is_finite() {
            return Err(StudioError::Validation(
                "Invalid Vibe information extracted or strength".into(),
            ));
        }
        let bytes = decode_base64_input(&image_base64)?;
        let model = self.default_v45_model();
        let display_name = if name.trim().is_empty() {
            "Vibe".into()
        } else {
            name.trim().to_owned()
        };
        let mut item = image_vibe(display_name, model, &bytes)?;
        item.information_extracted = information_extracted;
        item.strength = strength;
        attach_cached_vibe_encodings(self.db(), &mut item)?;
        Ok(item)
    }

    pub fn import_vibe_file(
        &self,
        bytes_base64: String,
        file_name: String,
    ) -> StudioResult<Vec<VibeItem>> {
        let bytes = decode_base64_input(&bytes_base64)?;
        let model = self.default_v45_model();
        let mut items = import_vibes(&bytes, model)?;
        if items.len() == 1 && items[0].name == "Vibe" {
            if let Some(stem) = Path::new(&file_name)
                .file_stem()
                .and_then(|s| s.to_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                items[0].name = stem.to_owned();
            }
        }
        for item in &mut items {
            attach_cached_vibe_encodings(self.db(), item)?;
        }
        Ok(items)
    }

    pub fn export_vibe_bundle(
        &self,
        vibes: Vec<VibeItem>,
        as_bundle: bool,
    ) -> StudioResult<String> {
        if vibes.is_empty() {
            return Err(StudioError::Validation(
                "At least one Vibe is required to export".into(),
            ));
        }
        let model = vibes
            .iter()
            .flat_map(|v| v.encodings.iter())
            .find(|e| !e.model.is_v5())
            .map(|e| e.model)
            .unwrap_or_else(|| self.default_v45_model());
        let bytes = if as_bundle || vibes.len() > 1 {
            export_naiv4vibebundle(&vibes, model)?
        } else {
            export_naiv4vibe(&vibes[0], model)?
        };
        String::from_utf8(bytes)
            .map_err(|_| StudioError::Validation("Exported Vibe JSON is not valid UTF-8".into()))
    }

    pub fn reverse_import_image(&self, bytes_base64: String) -> StudioResult<ReverseImportResult> {
        let bytes = decode_base64_input(&bytes_base64)?;
        reverse_import_from_bytes(&bytes, false)
    }

    fn default_v45_model(&self) -> ModelId {
        let default = self.settings().default_model;
        if default.is_v5() {
            ModelId::V45Full
        } else {
            default
        }
    }

    // -------------------------------------------------------------------------
    // Local PNG Archive & Safe Indexed Image Reading
    // -------------------------------------------------------------------------

    pub fn list_archived_images(
        &self,
        search_query: Option<String>,
        tag: Option<String>,
        model: Option<ModelId>,
        starred_only: bool,
        limit: usize,
        offset: usize,
    ) -> StudioResult<Vec<ArchivedImage>> {
        query_archived_images(
            self.db(),
            search_query.as_deref(),
            tag.as_deref(),
            model,
            starred_only,
            limit,
            offset,
        )
    }

    /// Reads PNG bytes strictly for an `archived_images` row indexed in SQLite.
    /// Never accepts arbitrary filesystem paths from IPC callers.
    pub fn read_archived_image_data_url(&self, id: &str) -> StudioResult<String> {
        let path: String = self
            .db()
            .connection()
            .query_row(
                "SELECT path FROM archived_images WHERE id=?1",
                [id],
                |row| row.get(0),
            )
            .optional()?
            .ok_or_else(|| StudioError::NotFound("Archived image".into()))?;
        let file_path = Path::new(&path);
        if !file_path.is_file() {
            return Err(StudioError::NotFound("Archived image file".into()));
        }
        let bytes = fs::read(file_path)?;
        Ok(format!("data:image/png;base64,{}", STANDARD.encode(bytes)))
    }

    pub fn toggle_archived_star(&self, id: &str, starred: bool) -> StudioResult<ArchivedImage> {
        set_archived_image_starred(self.db(), id, starred)
    }

    pub fn delete_archived_image(&self, id: &str, delete_file: bool) -> StudioResult<()> {
        delete_archived_image_record(self.db(), id, delete_file)
    }

    pub fn reindex_archive(&self) -> StudioResult<usize> {
        let dir = self.effective_archive_dir()?;
        reindex_archive_directory(self.db(), &dir)
    }

    // -------------------------------------------------------------------------
    // Modular Library & Bilingual Tags
    // -------------------------------------------------------------------------

    pub fn list_snippets(&self) -> StudioResult<Vec<Snippet>> {
        list_snippets(self.db())
    }

    pub fn upsert_snippet(&self, mut snippet: Snippet) -> StudioResult<Snippet> {
        if snippet.id.trim().is_empty() {
            snippet.id = Uuid::new_v4().simple().to_string();
        }
        upsert_snippet(self.db(), &snippet)?;
        Ok(snippet)
    }

    pub fn delete_snippet(&self, id: &str) -> StudioResult<()> {
        delete_snippet(self.db(), id)
    }

    pub fn list_character_cards(&self) -> StudioResult<Vec<CharacterCard>> {
        list_character_cards(self.db())
    }

    pub fn upsert_character_card(&self, mut card: CharacterCard) -> StudioResult<CharacterCard> {
        if card.id.trim().is_empty() {
            card.id = Uuid::new_v4().simple().to_string();
        }
        upsert_character_card(self.db(), &card)?;
        Ok(card)
    }

    pub fn delete_character_card(&self, id: &str) -> StudioResult<()> {
        delete_character_card(self.db(), id)
    }

    pub fn list_wildcards(&self) -> StudioResult<Vec<Wildcard>> {
        list_wildcards(self.db())
    }

    pub fn upsert_wildcard(&self, mut wildcard: Wildcard) -> StudioResult<Wildcard> {
        if wildcard.id.trim().is_empty() {
            wildcard.id = Uuid::new_v4().simple().to_string();
        }
        wildcard.name = wildcard
            .name
            .trim()
            .trim_start_matches("__")
            .trim_end_matches("__")
            .trim()
            .to_owned();
        wildcard.entries = wildcard
            .entries
            .into_iter()
            .map(|e| e.trim().to_owned())
            .filter(|e| !e.is_empty())
            .collect();
        upsert_wildcard(self.db(), &wildcard)?;
        Ok(wildcard)
    }

    pub fn delete_wildcard(&self, id: &str) -> StudioResult<()> {
        delete_wildcard(self.db(), id)
    }

    pub async fn suggest_tags(
        &self,
        query: &str,
        model: ModelId,
        furry_mode: bool,
        online: bool,
    ) -> StudioResult<Vec<TagSuggestion>> {
        let offline = search_offline_tags(query, TAG_SUGGESTION_LIMIT);
        if online && !query.trim().is_empty() {
            if let Ok(token) = self.require_token() {
                if let Ok(online_results) = self
                    .inner
                    .gateway
                    .suggest_tags(&token, model, furry_mode, query)
                    .await
                {
                    return Ok(merge_tag_suggestions(
                        offline,
                        online_results,
                        TAG_SUGGESTION_LIMIT,
                    ));
                }
            }
        }
        Ok(offline)
    }

    pub fn adjust_tag_weight(
        &self,
        prompt: &str,
        selection_start: usize,
        selection_end: usize,
        delta: f64,
    ) -> TagWeightAdjustment {
        let (prompt, selection_start, selection_end) =
            adjust_tag_weight(prompt, selection_start, selection_end, delta);
        TagWeightAdjustment {
            prompt,
            selection_start,
            selection_end,
        }
    }
}

fn decode_base64_input(value: &str) -> StudioResult<Vec<u8>> {
    let invalid = || StudioError::Validation("Invalid base64 payload".into());
    let data = if value.starts_with("data:") {
        value.split_once(";base64,").ok_or_else(invalid)?.1
    } else {
        value
    };
    let bytes = if data.bytes().any(|b| b.is_ascii_whitespace()) {
        STANDARD.decode(data.split_ascii_whitespace().collect::<String>())
    } else {
        STANDARD.decode(data)
    }
    .map_err(|_| invalid())?;
    if bytes.is_empty() {
        return Err(invalid());
    }
    Ok(bytes)
}

fn attach_cached_vibe_encodings(db: &StudioDb, vibe: &mut VibeItem) -> StudioResult<()> {
    let Some(image_b64) = vibe.image_base64.as_deref().filter(|s| !s.is_empty()) else {
        return Ok(());
    };
    let Ok(bytes) = decode_base64_input(image_b64) else {
        return Ok(());
    };
    let img_sha = image_sha256(&bytes);
    let p_sha = params_sha256(vibe.information_extracted, vibe.mask.as_deref());
    let conn = db.connection();
    let mut stmt = conn.prepare_cached(
        "SELECT model, encoding FROM vibe_cache WHERE image_sha256=?1 AND params_sha256=?2",
    )?;
    let mut rows = stmt.query(params![img_sha, p_sha])?;
    while let Some(row) = rows.next()? {
        let model_str: String = row.get(0)?;
        let encoding: String = row.get(1)?;
        let Ok(model) = serde_json::from_value::<ModelId>(model_str.into()) else {
            continue;
        };
        if !vibe
            .encodings
            .iter()
            .any(|e| e.model == model && e.params_sha256 == p_sha)
        {
            vibe.encodings.push(EncodedVibePayload {
                model,
                params_sha256: p_sha.clone(),
                encoding,
            });
        }
    }
    Ok(())
}
