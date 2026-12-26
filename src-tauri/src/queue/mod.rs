//! Sequential Generation Queue with SQLite persistence, Anlas Guardrail preflight,
//! bounded 429 backoff, MaybeProcessed billing safety, and XY Matrix Sweep composition.
mod archive_recovery;
mod controls;
pub mod events;
pub mod store;
mod worker;

pub use events::{NoopEventSink, RecordingEventSink, StudioEventSink};

use crate::{
    domain::{CostEstimate, GenerationRecipe, QueueItem, QueueStatus, XyParameter, XySweepSpec},
    error::{StudioError, StudioResult},
    studio::StudioCore,
    xy::{expand_xy_sweep_with_library, XyCellPlan},
};
use chrono::Utc;
use parking_lot::{Mutex, RwLock};
use std::{collections::HashMap, time::Duration};
use tokio::sync::watch;
use uuid::Uuid;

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
    cancel_requested: Option<String>,
    sweeps: HashMap<String, SweepContext>,
}

impl QueueState {
    fn initial_status(&self) -> QueueStatus {
        if self.paused {
            QueueStatus::Paused
        } else {
            QueueStatus::Pending
        }
    }
}

pub(crate) struct GenerationQueue {
    state: Mutex<QueueState>,
    active_tx: watch::Sender<bool>,
    retry_base_backoff: RwLock<Duration>,
}

impl GenerationQueue {
    pub fn new() -> Self {
        let (active_tx, _) = watch::channel(false);
        Self {
            state: Mutex::default(),
            active_tx,
            retry_base_backoff: RwLock::new(Duration::from_millis(DEFAULT_RETRY_BASE_BACKOFF_MS)),
        }
    }

    pub fn set_retry_base_backoff(&self, duration: Duration) {
        *self.retry_base_backoff.write() = duration;
    }

    pub fn retry_base_backoff(&self) -> Duration {
        *self.retry_base_backoff.read()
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
}

pub(crate) fn validate_count(count: u32) -> StudioResult<()> {
    if !(1..=MAX_BATCH_COUNT).contains(&count) {
        return Err(StudioError::Validation(format!(
            "Generation count must be between 1 and {MAX_BATCH_COUNT}"
        )));
    }
    Ok(())
}

pub(crate) fn enqueue_generation(
    core: &StudioCore,
    recipe: GenerationRecipe,
    count: u32,
    token: Option<String>,
) -> StudioResult<Vec<QueueItem>> {
    validate_count(count)?;
    enqueue_recipes(core, vec![recipe; count as usize], token)
}

pub(crate) fn enqueue_recipes(
    core: &StudioCore,
    recipes: Vec<GenerationRecipe>,
    token: Option<String>,
) -> StudioResult<Vec<QueueItem>> {
    validate_count(u32::try_from(recipes.len()).unwrap_or(u32::MAX))?;
    submit(core, recipes, None, token.as_deref())
}

/// Hash the authored seed, not the randomly locked seed generated for this run.
/// The exact same recipe list is used for XY preview and submission.
fn xy_recipes(cells: Vec<XyCellPlan>, authored_seed: Option<u64>) -> Vec<GenerationRecipe> {
    cells
        .into_iter()
        .map(|cell| {
            let mut recipe = cell.cell_recipe;
            recipe.seed = authored_seed;
            recipe
        })
        .collect()
}

pub(crate) fn estimate_xy_sweep_cost(
    core: &StudioCore,
    spec: &XySweepSpec,
) -> StudioResult<CostEstimate> {
    let cells = expand_xy_sweep_with_library(core.db(), spec)?;
    let recipes = xy_recipes(cells, spec.recipe.seed);
    Ok(core.quote(&recipes.iter().collect::<Vec<_>>())?.estimate)
}

pub(crate) fn enqueue_xy_sweep(
    core: &StudioCore,
    spec: XySweepSpec,
    token: Option<String>,
) -> StudioResult<Vec<QueueItem>> {
    let cells = expand_xy_sweep_with_library(core.db(), &spec)?;
    let seed = cells[0].cell_recipe.seed.unwrap_or_default();
    let cols = spec.x.values.len();
    let rows = spec.y.as_ref().map_or(1, |y| y.values.len());
    let x_labels = cells.iter().take(cols).map(|c| c.x_label.clone()).collect();
    let y_labels = if spec.y.is_some() {
        cells
            .iter()
            .step_by(cols)
            .map(|c| c.y_label.clone())
            .collect()
    } else {
        Vec::new()
    };
    let recipes = xy_recipes(cells, spec.recipe.seed);
    let mut base_recipe = spec.recipe;
    base_recipe.seed = Some(seed);
    let sweep = SweepContext {
        sweep_id: Uuid::new_v4().simple().to_string(),
        base_recipe,
        seed,
        cols,
        rows,
        x_title: xy_parameter_title(spec.x.parameter).into(),
        y_title: spec
            .y
            .as_ref()
            .map(|y| xy_parameter_title(y.parameter).into()),
        x_labels,
        y_labels,
        item_ids: Vec::new(),
        cell_pngs: vec![None; cols * rows],
        composed: false,
    };
    submit(core, recipes, Some(sweep), token.as_deref())
}

/// Enqueue the entire authorized batch before a worker can claim its first item.
fn submit(
    core: &StudioCore,
    recipes: Vec<GenerationRecipe>,
    sweep: Option<SweepContext>,
    token: Option<&str>,
) -> StudioResult<Vec<QueueItem>> {
    let mut state = core.queue().state.lock();
    let prices = core.authorize_batch(&recipes.iter().collect::<Vec<_>>(), token)?;
    let now = Utc::now().timestamp();
    let items: Vec<_> = recipes
        .into_iter()
        .zip(prices)
        .map(|(mut recipe, estimated_anlas)| {
            if let Some(ctx) = &sweep {
                recipe.seed = Some(ctx.seed);
            }
            QueueItem {
                id: Uuid::new_v4().simple().to_string(),
                recipe,
                resolved: None,
                status: state.initial_status(),
                estimated_anlas,
                error: None,
                sweep_id: sweep.as_ref().map(|ctx| ctx.sweep_id.clone()),
                archived_image_ids: Vec::new(),
                created_at: now,
            }
        })
        .collect();
    store::insert_queue_items(core.db(), &items)?;
    if let Some(mut ctx) = sweep {
        ctx.item_ids = items.iter().map(|i| i.id.clone()).collect();
        state.sweeps.insert(ctx.sweep_id.clone(), ctx);
    }
    let all = core.list_queue()?;
    drop(state);
    core.event_sink().emit_queue(all);
    core.queue().start_worker_if_idle(core.clone());
    Ok(items)
}
