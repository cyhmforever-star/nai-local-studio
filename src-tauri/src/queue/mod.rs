//! Sequential Generation Queue with SQLite persistence, Anlas Guardrail preflight,
//! bounded 429 backoff, MaybeProcessed billing safety, and XY Matrix Sweep composition.
pub mod events;
pub mod store;

pub use events::{NoopEventSink, RecordingEventSink, StudioEventSink};

use crate::{
    archive::archive_generated_png,
    domain::{GenerationRecipe, QueueItem, QueueStatus, ResolvedPrompt, XyParameter, XySweepSpec},
    error::{StudioError, StudioResult},
    gateway::PreviewCallback,
    library::apply_snippets_and_wildcards,
    pricing::{estimate_batch_cost_with_cache, verify_guardrail_confirmation},
    protocol::compile_generation_request_with_rng,
    studio::StudioCore,
    vibe::{encode_or_get_cached_vibe, is_vibe_cached},
    xy::{compose_xy_grid_png, expand_xy_sweep_with_library},
};
use chrono::Utc;
use parking_lot::{Mutex, RwLock};
use rand::{rngs::StdRng, SeedableRng};
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
    time::Duration,
};
use tokio::sync::watch;
use uuid::Uuid;

const MAX_RATE_LIMIT_RETRIES: u32 = 3;
const DEFAULT_RETRY_BASE_BACKOFF_MS: u64 = 1500;
const MAX_BATCH_COUNT: u32 = 100;

pub fn xy_parameter_title(parameter: XyParameter) -> &'static str {
    match parameter {
        XyParameter::Snippet => "Snippet",
        XyParameter::Sampler => "Sampler",
        XyParameter::Scale => "Scale",
        XyParameter::Steps => "Steps",
        XyParameter::Effort => "Effort",
        XyParameter::ReferenceStrength => "Reference Strength",
        XyParameter::VibeStrength => "Vibe Strength",
    }
}

pub(crate) struct SweepContext {
    pub sweep_id: String,
    pub base_recipe: GenerationRecipe,
    pub seed: u64,
    pub cols: usize,
    pub rows: usize,
    pub x_title: String,
    pub y_title: Option<String>,
    pub x_labels: Vec<String>,
    pub y_labels: Vec<String>,
    pub item_ids: Vec<String>,
    pub cell_pngs: Vec<Option<Vec<u8>>>,
    pub composed: bool,
}

struct CompletedSweep {
    base_recipe: GenerationRecipe,
    seed: u64,
    cols: usize,
    rows: usize,
    x_title: String,
    y_title: Option<String>,
    x_labels: Vec<String>,
    y_labels: Vec<String>,
    cell_pngs: Vec<Vec<u8>>,
}

#[derive(Default)]
struct QueueState {
    paused: bool,
    worker_active: bool,
    cancelled_ids: HashSet<String>,
    sweeps: HashMap<String, SweepContext>,
}

pub(crate) struct GenerationQueue {
    state: Mutex<QueueState>,
    active_tx: watch::Sender<bool>,
    _active_rx: watch::Receiver<bool>,
    retry_base_backoff: RwLock<Duration>,
}

impl GenerationQueue {
    pub fn new() -> Self {
        let (active_tx, _active_rx) = watch::channel(false);
        Self {
            state: Mutex::default(),
            active_tx,
            _active_rx,
            retry_base_backoff: RwLock::new(Duration::from_millis(DEFAULT_RETRY_BASE_BACKOFF_MS)),
        }
    }

    pub fn set_retry_base_backoff(&self, duration: Duration) {
        *self.retry_base_backoff.write() = duration;
    }

    pub fn retry_base_backoff(&self) -> Duration {
        *self.retry_base_backoff.read()
    }

    pub fn is_paused(&self) -> bool {
        self.state.lock().paused
    }

    pub fn set_paused(&self, paused: bool) {
        self.state.lock().paused = paused;
    }

    pub fn mark_cancelled(&self, id: &str) {
        self.state.lock().cancelled_ids.insert(id.to_owned());
    }

    pub fn is_cancelled(&self, id: &str) -> bool {
        self.state.lock().cancelled_ids.contains(id)
    }

    pub fn clear_cancelled(&self, id: &str) {
        self.state.lock().cancelled_ids.remove(id);
    }

    pub fn register_sweep(&self, ctx: SweepContext) {
        self.state.lock().sweeps.insert(ctx.sweep_id.clone(), ctx);
    }

    pub fn subscribe_active(&self) -> watch::Receiver<bool> {
        self.active_tx.subscribe()
    }

    fn record_sweep_cell(
        &self,
        sweep_id: &str,
        item_id: &str,
        png: Vec<u8>,
    ) -> Option<CompletedSweep> {
        let mut state = self.state.lock();
        let ready = {
            let ctx = state.sweeps.get_mut(sweep_id)?;
            if ctx.composed {
                return None;
            }
            let idx = ctx.item_ids.iter().position(|id| id == item_id)?;
            ctx.cell_pngs[idx] = Some(png);
            ctx.cell_pngs.iter().all(Option::is_some)
        };
        if !ready {
            return None;
        }
        let mut ctx = state.sweeps.remove(sweep_id)?;
        ctx.composed = true;
        let cell_pngs = ctx
            .cell_pngs
            .into_iter()
            .collect::<Option<Vec<Vec<u8>>>>()?;
        Some(CompletedSweep {
            base_recipe: ctx.base_recipe,
            seed: ctx.seed,
            cols: ctx.cols,
            rows: ctx.rows,
            x_title: ctx.x_title,
            y_title: ctx.y_title,
            x_labels: ctx.x_labels,
            y_labels: ctx.y_labels,
            cell_pngs,
        })
    }

    pub fn start_worker_if_idle(&self, core: StudioCore) {
        let mut state = self.state.lock();
        if state.paused || state.worker_active {
            return;
        }
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            return;
        };
        state.worker_active = true;
        self.active_tx.send_replace(true);
        drop(state);
        handle.spawn(run_worker(core));
    }

    fn claim_next_item(&self, core: &StudioCore) -> StudioResult<Option<QueueItem>> {
        let mut state = self.state.lock();
        if state.paused {
            state.worker_active = false;
            self.active_tx.send_replace(false);
            return Ok(None);
        }
        let Some(mut item) = store::next_pending_queue_item(core.db())? else {
            state.worker_active = false;
            self.active_tx.send_replace(false);
            return Ok(None);
        };
        state.cancelled_ids.remove(&item.id);
        item.status = QueueStatus::Running;
        item.error = None;
        store::update_queue_item(core.db(), &item)?;
        Ok(Some(item))
    }

    fn finish_worker_slot(&self) {
        let mut state = self.state.lock();
        state.worker_active = false;
        self.active_tx.send_replace(false);
    }
}

/// Ensures `worker_active` is always reset even if a task exits early or panics.
struct WorkerGuard {
    core: StudioCore,
}

impl Drop for WorkerGuard {
    fn drop(&mut self) {
        self.core.queue().finish_worker_slot();
    }
}

/// Computes per-item marginal costs across an ordered batch so each `QueueItem`
/// reflects its actual spend (charging each uncached Vibe only on the first item
/// that triggers encoding).
pub(crate) fn compute_per_item_estimates(
    core: &StudioCore,
    recipes: &[GenerationRecipe],
) -> StudioResult<Vec<u64>> {
    let account = core.account_state();
    let mut seen_vibes: HashSet<(String, crate::domain::ModelId, String)> = HashSet::new();
    let mut per_item = Vec::with_capacity(recipes.len());
    for recipe in recipes {
        let mut newly_seen = Vec::new();
        let est = estimate_batch_cost_with_cache(
            std::slice::from_ref(recipe),
            account.as_ref(),
            |vibe, model, params| {
                if is_vibe_cached(core.db(), vibe, model)? {
                    return Ok(true);
                }
                let src = vibe
                    .image_base64
                    .as_deref()
                    .filter(|s| !s.is_empty())
                    .or_else(|| (!vibe.id.is_empty()).then_some(vibe.id.as_str()));
                if let Some(src) = src {
                    let key = (src.to_owned(), model, params.to_owned());
                    if seen_vibes.contains(&key) {
                        return Ok(true);
                    }
                    newly_seen.push(key);
                }
                Ok(false)
            },
        )?;
        seen_vibes.extend(newly_seen);
        per_item.push(est.total_anlas);
    }
    Ok(per_item)
}

pub(crate) fn enqueue_recipes(
    core: &StudioCore,
    recipes: Vec<GenerationRecipe>,
    allow_paid_spend_token: Option<String>,
) -> StudioResult<Vec<QueueItem>> {
    if recipes.is_empty() || recipes.len() > MAX_BATCH_COUNT as usize {
        return Err(StudioError::Validation(format!(
            "Batch size must be between 1 and {MAX_BATCH_COUNT}"
        )));
    }
    let account = core.account_state();
    let estimate = estimate_batch_cost_with_cache(&recipes, account.as_ref(), |vibe, model, _| {
        is_vibe_cached(core.db(), vibe, model)
    })?;
    let settings = core.settings();
    if let Err(StudioError::GuardrailConfirmationRequired(est)) = verify_guardrail_confirmation(
        settings.anlas_guardrail_enabled,
        &estimate,
        allow_paid_spend_token.as_deref(),
    ) {
        core.event_sink().emit_guardrail(est.clone());
        return Err(StudioError::GuardrailConfirmationRequired(est));
    }

    let per_item = compute_per_item_estimates(core, &recipes)?;
    let now = Utc::now().timestamp();
    let initial_status = if core.queue().is_paused() {
        QueueStatus::Paused
    } else {
        QueueStatus::Pending
    };
    let items: Vec<QueueItem> = recipes
        .into_iter()
        .zip(per_item)
        .map(|(recipe, estimated_anlas)| QueueItem {
            id: Uuid::new_v4().simple().to_string(),
            recipe,
            resolved: None,
            status: initial_status,
            estimated_anlas,
            error: None,
            sweep_id: None,
            archived_image_ids: Vec::new(),
            created_at: now,
        })
        .collect();
    store::insert_queue_items(core.db(), &items)?;
    let all = store::load_queue_items(core.db())?;
    core.event_sink().emit_queue(all);
    core.queue().start_worker_if_idle(core.clone());
    Ok(items)
}

pub(crate) fn enqueue_generation(
    core: &StudioCore,
    recipe: GenerationRecipe,
    count: u32,
    allow_paid_spend_token: Option<String>,
) -> StudioResult<Vec<QueueItem>> {
    if !(1..=MAX_BATCH_COUNT).contains(&count) {
        return Err(StudioError::Validation(format!(
            "Generation count must be between 1 and {MAX_BATCH_COUNT}"
        )));
    }
    let recipes = vec![recipe; count as usize];
    enqueue_recipes(core, recipes, allow_paid_spend_token)
}

pub(crate) fn estimate_xy_sweep_cost(
    core: &StudioCore,
    spec: &XySweepSpec,
) -> StudioResult<crate::domain::CostEstimate> {
    let cells = expand_xy_sweep_with_library(core.db(), spec)?;
    // Normalize seed to the authored spec seed so the guardrail confirmation token
    // is deterministic between `estimate_xy_cost` and `enqueue_xy_sweep` even when
    // `spec.recipe.seed` is `None`.
    let normalized_recipes: Vec<GenerationRecipe> = cells
        .iter()
        .map(|c| {
            let mut r = c.cell_recipe.clone();
            r.seed = spec.recipe.seed;
            r
        })
        .collect();
    let account = core.account_state();
    estimate_batch_cost_with_cache(&normalized_recipes, account.as_ref(), |vibe, model, _| {
        is_vibe_cached(core.db(), vibe, model)
    })
}

pub(crate) fn enqueue_xy_sweep(
    core: &StudioCore,
    spec: XySweepSpec,
    allow_paid_spend_token: Option<String>,
) -> StudioResult<Vec<QueueItem>> {
    let cells = expand_xy_sweep_with_library(core.db(), &spec)?;
    let normalized_recipes: Vec<GenerationRecipe> = cells
        .iter()
        .map(|c| {
            let mut r = c.cell_recipe.clone();
            r.seed = spec.recipe.seed;
            r
        })
        .collect();
    let account = core.account_state();
    let estimate =
        estimate_batch_cost_with_cache(&normalized_recipes, account.as_ref(), |vibe, model, _| {
            is_vibe_cached(core.db(), vibe, model)
        })?;
    let settings = core.settings();
    if let Err(StudioError::GuardrailConfirmationRequired(est)) = verify_guardrail_confirmation(
        settings.anlas_guardrail_enabled,
        &estimate,
        allow_paid_spend_token.as_deref(),
    ) {
        core.event_sink().emit_guardrail(est.clone());
        return Err(StudioError::GuardrailConfirmationRequired(est));
    }

    let cell_recipes: Vec<GenerationRecipe> = cells.iter().map(|c| c.cell_recipe.clone()).collect();
    let locked_seed = cell_recipes[0].seed.unwrap_or(0);
    let per_item = compute_per_item_estimates(core, &cell_recipes)?;
    let cols = spec.x.values.len();
    let rows = spec.y.as_ref().map_or(1, |y| y.values.len());
    let x_labels: Vec<String> = cells.iter().take(cols).map(|c| c.x_label.clone()).collect();
    let y_labels: Vec<String> = if spec.y.is_some() {
        cells
            .iter()
            .step_by(cols)
            .map(|c| c.y_label.clone())
            .collect()
    } else {
        Vec::new()
    };

    let sweep_id = Uuid::new_v4().simple().to_string();
    let now = Utc::now().timestamp();
    let initial_status = if core.queue().is_paused() {
        QueueStatus::Paused
    } else {
        QueueStatus::Pending
    };
    let items: Vec<QueueItem> = cell_recipes
        .into_iter()
        .zip(per_item)
        .map(|(recipe, estimated_anlas)| QueueItem {
            id: Uuid::new_v4().simple().to_string(),
            recipe,
            resolved: None,
            status: initial_status,
            estimated_anlas,
            error: None,
            sweep_id: Some(sweep_id.clone()),
            archived_image_ids: Vec::new(),
            created_at: now,
        })
        .collect();
    let item_ids: Vec<String> = items.iter().map(|i| i.id.clone()).collect();
    let mut base_recipe = spec.recipe;
    base_recipe.seed = Some(locked_seed);
    core.queue().register_sweep(SweepContext {
        sweep_id,
        base_recipe,
        seed: locked_seed,
        cols,
        rows,
        x_title: xy_parameter_title(spec.x.parameter).into(),
        y_title: spec
            .y
            .as_ref()
            .map(|y| xy_parameter_title(y.parameter).into()),
        x_labels,
        y_labels,
        item_ids,
        cell_pngs: vec![None; cols * rows],
        composed: false,
    });

    store::insert_queue_items(core.db(), &items)?;
    let all = store::load_queue_items(core.db())?;
    core.event_sink().emit_queue(all);
    core.queue().start_worker_if_idle(core.clone());
    Ok(items)
}

async fn run_worker(core: StudioCore) {
    let _guard = WorkerGuard { core: core.clone() };
    while let Ok(Some(item)) = core.queue().claim_next_item(&core) {
        if let Ok(all) = store::load_queue_items(core.db()) {
            core.event_sink().emit_queue(all);
        }

        let paid_item = item.estimated_anlas > 0;
        let outcome = execute_single_item(&core, item).await;
        if let Ok(all) = store::load_queue_items(core.db()) {
            core.event_sink().emit_queue(all);
        }

        if outcome.pause_remaining {
            core.queue().set_paused(true);
            if let Ok(all) =
                store::transition_status_bulk(core.db(), QueueStatus::Pending, QueueStatus::Paused)
            {
                core.event_sink().emit_queue(all);
            }
            break;
        }

        if outcome.succeeded && paid_item {
            core.refresh_account_state_best_effort().await;
        }

        let has_more = matches!(store::next_pending_queue_item(core.db()), Ok(Some(_)));
        let interval_ms = core.settings().request_interval_ms;
        if has_more && !core.queue().is_paused() && interval_ms > 0 {
            tokio::time::sleep(Duration::from_millis(u64::from(interval_ms))).await;
        }
    }
}

struct ItemOutcome {
    succeeded: bool,
    pause_remaining: bool,
}

impl ItemOutcome {
    const fn ok() -> Self {
        Self {
            succeeded: true,
            pause_remaining: false,
        }
    }
    const fn fail(pause_remaining: bool) -> Self {
        Self {
            succeeded: false,
            pause_remaining,
        }
    }
}

fn persist_item_state(core: &StudioCore, item: &QueueItem) {
    let _ = store::update_queue_item(core.db(), item);
}

async fn execute_single_item(core: &StudioCore, mut item: QueueItem) -> ItemOutcome {
    if core.queue().is_cancelled(&item.id) {
        item.status = QueueStatus::Cancelled;
        persist_item_state(core, &item);
        return ItemOutcome::fail(false);
    }

    let token = match core.require_token() {
        Ok(token) => token,
        Err(err) => {
            item.status = QueueStatus::Failed;
            item.error = Some(err.to_string());
            persist_item_state(core, &item);
            return ItemOutcome::fail(true);
        }
    };

    // 1. Expand local Snippets & __name__ Wildcards uniquely for this run.
    let mut rng = StdRng::from_entropy();
    let mut expanded_recipe = match apply_snippets_and_wildcards(core.db(), &item.recipe, &mut rng)
    {
        Ok(recipe) => recipe,
        Err(err) => {
            item.status = QueueStatus::Failed;
            item.error = Some(err.to_string());
            persist_item_state(core, &item);
            return ItemOutcome::fail(false);
        }
    };

    // 2. Resolve active V4.5 Vibes via SHA-256 SQLite cache before compiling wire JSON.
    let has_active_refs = expanded_recipe.precise_references.iter().any(|r| r.enabled);
    if !expanded_recipe.model.is_v5() && !has_active_refs {
        let model = expanded_recipe.model;
        let base_backoff = core.queue().retry_base_backoff();
        for vibe in expanded_recipe.vibes.iter_mut().filter(|v| v.enabled) {
            if core.queue().is_cancelled(&item.id) {
                item.status = QueueStatus::Cancelled;
                persist_item_state(core, &item);
                return ItemOutcome::fail(false);
            }
            let mut attempt = 0_u32;
            let encoded = loop {
                match encode_or_get_cached_vibe(
                    core.db(),
                    core.gateway().as_ref(),
                    &token,
                    vibe,
                    model,
                )
                .await
                {
                    Ok(payload) => break payload,
                    Err(StudioError::RateLimited) if attempt < MAX_RATE_LIMIT_RETRIES => {
                        let delay = base_backoff * (1_u32 << attempt);
                        attempt += 1;
                        tokio::time::sleep(delay).await;
                        if core.queue().is_cancelled(&item.id) {
                            item.status = QueueStatus::Cancelled;
                            persist_item_state(core, &item);
                            return ItemOutcome::fail(false);
                        }
                    }
                    Err(StudioError::MaybeProcessed(msg)) => {
                        item.status = QueueStatus::MaybeProcessed;
                        item.error = Some(msg);
                        persist_item_state(core, &item);
                        return ItemOutcome::fail(false);
                    }
                    Err(StudioError::Network) => {
                        // Uncached Vibe encoding is always a paid call (2 Anlas); never auto-retry.
                        item.status = QueueStatus::MaybeProcessed;
                        item.error = Some(
                            "Network error during Vibe encoding; verify balance before retrying"
                                .into(),
                        );
                        persist_item_state(core, &item);
                        return ItemOutcome::fail(false);
                    }
                    Err(StudioError::HttpStatus(code)) if (500..=599).contains(&code) => {
                        item.status = QueueStatus::MaybeProcessed;
                        item.error = Some(format!(
                            "NovelAI returned HTTP {code} during Vibe encoding; verify balance before retrying"
                        ));
                        persist_item_state(core, &item);
                        return ItemOutcome::fail(false);
                    }
                    Err(err @ (StudioError::InsufficientAnlas | StudioError::Unauthorized)) => {
                        item.status = QueueStatus::Failed;
                        item.error = Some(err.to_string());
                        persist_item_state(core, &item);
                        return ItemOutcome::fail(true);
                    }
                    Err(err) => {
                        item.status = QueueStatus::Failed;
                        item.error = Some(err.to_string());
                        persist_item_state(core, &item);
                        return ItemOutcome::fail(false);
                    }
                }
            };
            if let Some(existing) = vibe
                .encodings
                .iter_mut()
                .find(|e| e.model == encoded.model && e.params_sha256 == encoded.params_sha256)
            {
                *existing = encoded;
            } else {
                vibe.encodings.push(encoded);
            }
        }
    }

    // 3. Compile official wire request (resizes img2img and Precise References via Lanczos3).
    let compiled = match compile_generation_request_with_rng(&expanded_recipe, &mut rng) {
        Ok(compiled) => compiled,
        Err(err) => {
            item.status = QueueStatus::Failed;
            item.error = Some(err.to_string());
            persist_item_state(core, &item);
            return ItemOutcome::fail(false);
        }
    };
    item.resolved = Some(compiled.resolved.clone());
    persist_item_state(core, &item);
    if let Ok(all) = store::load_queue_items(core.db()) {
        core.event_sink().emit_queue(all);
    }

    if core.queue().is_cancelled(&item.id) {
        item.status = QueueStatus::Cancelled;
        persist_item_state(core, &item);
        return ItemOutcome::fail(false);
    }

    // 4. Send generation request with live denoising previews and billing-safe retry policy.
    let sink = core.event_sink();
    let preview_cb: PreviewCallback = Arc::new(move |frame| {
        sink.emit_denoising_frame(frame);
    });
    let stream_previews = core.settings().stream_previews;
    let base_backoff = core.queue().retry_base_backoff();
    let mut attempt = 0_u32;
    let artifact = loop {
        match core
            .gateway()
            .generate_image(
                &token,
                compiled.request.clone(),
                stream_previews,
                preview_cb.clone(),
            )
            .await
        {
            Ok(artifact) => break artifact,
            Err(StudioError::RateLimited) if attempt < MAX_RATE_LIMIT_RETRIES => {
                let delay = base_backoff * (1_u32 << attempt);
                attempt += 1;
                tokio::time::sleep(delay).await;
                if core.queue().is_cancelled(&item.id) {
                    item.status = QueueStatus::Cancelled;
                    persist_item_state(core, &item);
                    return ItemOutcome::fail(false);
                }
            }
            Err(StudioError::MaybeProcessed(msg)) => {
                item.status = QueueStatus::MaybeProcessed;
                item.error = Some(msg);
                persist_item_state(core, &item);
                return ItemOutcome::fail(false);
            }
            Err(StudioError::Network) if item.estimated_anlas > 0 => {
                item.status = QueueStatus::MaybeProcessed;
                item.error = Some(
                    "Connection failed during paid generation; verify balance before retrying"
                        .into(),
                );
                persist_item_state(core, &item);
                return ItemOutcome::fail(false);
            }
            Err(StudioError::HttpStatus(code))
                if (500..=599).contains(&code) && item.estimated_anlas > 0 =>
            {
                item.status = QueueStatus::MaybeProcessed;
                item.error = Some(format!(
                    "NovelAI returned HTTP {code} during paid generation; verify balance before retrying"
                ));
                persist_item_state(core, &item);
                return ItemOutcome::fail(false);
            }
            Err(err @ (StudioError::InsufficientAnlas | StudioError::Unauthorized)) => {
                item.status = QueueStatus::Failed;
                item.error = Some(err.to_string());
                persist_item_state(core, &item);
                return ItemOutcome::fail(true);
            }
            Err(err) => {
                item.status = QueueStatus::Failed;
                item.error = Some(err.to_string());
                persist_item_state(core, &item);
                return ItemOutcome::fail(false);
            }
        }
    };

    // 5. Archive every returned PNG verbatim and emit ArchiveIndexed.
    let archive_dir = match core.effective_archive_dir() {
        Ok(dir) => dir,
        Err(err) => {
            item.status = QueueStatus::Failed;
            item.error = Some(err.to_string());
            persist_item_state(core, &item);
            return ItemOutcome::fail(false);
        }
    };

    for png_bytes in &artifact.images {
        match archive_generated_png(
            core.db(),
            &archive_dir,
            png_bytes,
            &item.recipe,
            &compiled.resolved,
            None,
        ) {
            Ok(archived) => {
                item.archived_image_ids.push(archived.id.clone());
                core.event_sink().emit_archive_indexed(archived);
            }
            Err(err) => {
                item.status = QueueStatus::Failed;
                item.error = Some(err.to_string());
                persist_item_state(core, &item);
                return ItemOutcome::fail(false);
            }
        }
    }

    item.status = QueueStatus::Completed;
    item.error = None;
    persist_item_state(core, &item);

    // 6. When all cells of an XY Matrix Sweep complete, render & archive the composite comparison PNG.
    if let (Some(sweep_id), Some(first_png)) = (item.sweep_id.as_deref(), artifact.images.first()) {
        if let Some(done) = core
            .queue()
            .record_sweep_cell(sweep_id, &item.id, first_png.clone())
        {
            if let Ok(grid_png) = compose_xy_grid_png(
                done.cols,
                done.rows,
                &done.x_title,
                done.y_title.as_deref(),
                &done.x_labels,
                &done.y_labels,
                &done.cell_pngs,
            ) {
                let grid_prompt = if done.base_recipe.prompt.trim().is_empty() {
                    "xy-grid".to_owned()
                } else {
                    format!("xy-grid, {}", done.base_recipe.prompt.trim())
                };
                let grid_resolved = ResolvedPrompt {
                    prompt: grid_prompt,
                    negative_prompt: done.base_recipe.negative_prompt.clone(),
                    seed: done.seed,
                    characters: done.base_recipe.characters.clone(),
                };
                if let Ok(archived_grid) = archive_generated_png(
                    core.db(),
                    &archive_dir,
                    &grid_png,
                    &done.base_recipe,
                    &grid_resolved,
                    None,
                ) {
                    core.event_sink().emit_archive_indexed(archived_grid);
                }
            }
        }
    }

    ItemOutcome::ok()
}
