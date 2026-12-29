//! Retouch shares the ordinary queue's single worker, credential lock, updater
//! reservation and cancellation semantics. The short queue row never doubles
//! as a generative recipe for a retouch job. Only the typed side table may
//! authorize that job's one operation.
use super::store;
use crate::{
    archive::read_indexed_png,
    db::StudioDb,
    domain::{
        CostEstimate, EffortMode, GenerationRecipe, ModelId, QualityTags, QueueItem,
        ResolvedPrompt, UcPreset,
    },
    pricing::verify_guardrail_confirmation,
    protocol::presets::GenerationPlan,
    retouch::RetouchDraft,
    retouch_tools,
    vibe::image_sha256,
    StudioCore, StudioError, StudioResult,
};
use chrono::Utc;
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;

pub(super) const PREFIX: &str = "rt-";

pub(super) fn is_id(id: &str) -> bool {
    id.starts_with(PREFIX)
}

fn queue_id(draft: &RetouchDraft) -> StudioResult<String> {
    let id = Uuid::parse_str(&draft.request_id)
        .ok()
        .filter(|id| !id.is_nil() && matches!(draft.request_id.len(), 32 | 36))
        .ok_or_else(|| StudioError::Validation("微调请求编号无效。".into()))?;
    Ok(format!("{PREFIX}{}", id.simple()))
}

fn fingerprint(draft: &RetouchDraft) -> StudioResult<String> {
    fingerprint_with_billing(draft, false)
}

fn fingerprint_with_billing(draft: &RetouchDraft, use_paid: bool) -> StudioResult<String> {
    let mut digest = Sha256::new_with_prefix(b"nai-studio/retouch-receipt/v1\0");
    serde_json::to_writer(&mut digest, draft).map_err(|_| StudioError::Database)?;
    // Keep the digest of legacy free-first submissions stable while making a
    // deliberate paid override part of the request identity.
    if use_paid {
        digest.update([1]);
    }
    Ok(hex::encode(digest.finalize()))
}

/// A retry of the same IPC after a lost reply returns the existing item. The
/// receipt outlives both queue cleanup and source deletion. Never recreate an
/// absent item under an already consumed request ID, even with the guard off.
fn replay(db: &StudioDb, id: &str, digest: &str) -> StudioResult<Option<QueueItem>> {
    let existing: Option<String> = db
        .connection()
        .query_row(
            "SELECT draft_sha256 FROM retouch_receipts WHERE item_id=?1",
            [id],
            |row| row.get(0),
        )
        .optional()?;
    match existing {
        None => Ok(None),
        Some(previous) if previous != digest => Err(StudioError::Validation(
            "微调请求编号已用于其他修改，请重新核对方案。".into(),
        )),
        Some(_) => store::load_queue_item(db, id)?.map(Some).ok_or_else(|| {
            StudioError::MaybeProcessed(
                "这次微调已登记，队列记录已移除。请查看微调历史和余额，不会重复发送。".into(),
            )
        }),
    }
}

pub(super) fn clear_inputs(recipe: &mut GenerationRecipe) {
    recipe.img2img = None;
    recipe.precise_references.clear();
    recipe.vibes.clear();
    recipe.snippet_ids.clear();
}

/// Use this artwork's actual model and chosen words. Do not replay a wildcard,
/// reapply automatic tags, or borrow the open generator's conditioning inputs.
fn source_recipe(db: &StudioDb, id: &str) -> StudioResult<(Option<GenerationRecipe>, bool)> {
    let (raw, resolved, model, seed, width, height): (String, String, String, u64, u32, u32) =
        db.connection().query_row(
            "SELECT recipe_json,resolved_json,model,seed,width,height FROM archived_images WHERE id=?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
        )?;
    if raw.trim() == "{}" {
        return Ok((None, false));
    }
    let Ok(mut recipe) = serde_json::from_str::<GenerationRecipe>(&raw) else {
        return Ok((None, false));
    };
    let model = serde_json::from_value(model.into()).map_err(|_| StudioError::Database)?;
    if let Ok(plan) = GenerationPlan::new(&recipe) {
        let (steps, sampler, noise) = (
            plan.steps,
            plan.sampler.to_owned(),
            plan.noise_schedule.to_owned(),
        );
        recipe.steps = steps;
        recipe.sampler = sampler;
        recipe.noise_schedule = noise;
    }
    clear_inputs(&mut recipe);
    recipe.model = model;
    recipe.effort = if model == ModelId::V5FullMedium {
        EffortMode::Medium
    } else {
        EffortMode::High
    };
    recipe.seed = Some(seed);
    recipe.width = width;
    recipe.height = height;
    let resolved = serde_json::from_str::<ResolvedPrompt>(&resolved);
    let source_resolved = resolved.is_ok();
    if let Ok(resolved) = resolved {
        recipe.prompt = resolved.prompt;
        recipe.negative_prompt = resolved.negative_prompt;
        recipe.characters = resolved.characters;
        recipe.quality_tags = QualityTags::None;
        recipe.uc_preset = UcPreset::None;
        recipe.negative_verbatim = true;
        recipe.furry_mode = false;
        recipe.auto_text = false;
        recipe.transparent = false;
    }
    Ok((Some(recipe), source_resolved))
}

#[derive(Serialize, Deserialize)]
pub(super) struct Snapshot {
    pub draft: RetouchDraft,
    pub root_id: String,
    pub source_sha256: String,
    pub recipe: Option<GenerationRecipe>,
    #[serde(default = "legacy_paid_mode")]
    pub use_paid: bool,
    // Older archives can contain the editable recipe without resolved words.
    #[serde(default)]
    pub source_resolved: bool,
}

fn legacy_paid_mode() -> bool {
    true
}

impl Snapshot {
    pub(super) fn load(db: &StudioDb, id: &str) -> StudioResult<Self> {
        let (json, digest): (String, String) = db.connection().query_row(
            "SELECT q.details_json,r.draft_sha256 FROM queue_retouch q
             JOIN retouch_receipts r ON q.item_id=r.item_id WHERE q.item_id=?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        let snapshot: Self = serde_json::from_str(&json).map_err(|_| StudioError::Database)?;
        let current_digest = fingerprint_with_billing(&snapshot.draft, snapshot.use_paid)?;
        let legacy_digest = fingerprint(&snapshot.draft)?;
        if queue_id(&snapshot.draft)? != id || (current_digest != digest && legacy_digest != digest)
        {
            return Err(StudioError::Database);
        }
        Ok(snapshot)
    }

    pub(super) fn quote_source(
        &self,
        core: &StudioCore,
        scope: Uuid,
    ) -> StudioResult<(CostEstimate, Vec<u8>)> {
        core.require_current_archive(&self.draft.source_id)?;
        let source = read_indexed_png(core.db(), &self.draft.source_id)?;
        if image_sha256(&source) != self.source_sha256 {
            return Err(StudioError::Validation(
                "微调起点已更换，请重新选择作品。".into(),
            ));
        }
        let quote = retouch_tools::estimate_with_account(
            &self.draft,
            &source,
            self.recipe.as_ref(),
            self.source_resolved,
            scope,
            core.account_state().as_ref(),
            self.use_paid,
        )?;
        Ok((quote, source))
    }
}

fn confirm(core: &StudioCore, quote: &CostEstimate, token: Option<&str>) -> StudioResult<()> {
    if let Err(error) =
        verify_guardrail_confirmation(core.settings().anlas_guardrail_enabled, quote, token)
    {
        core.event_sink().emit_guardrail(quote.clone());
        return Err(error);
    }
    Ok(())
}

impl StudioCore {
    pub fn estimate_retouch_cost(&self, draft: &RetouchDraft) -> StudioResult<CostEstimate> {
        // The legacy Rust API predates the UI billing selector and has always
        // meant an explicit paid quote. Desktop IPC uses the new method with
        // `false` for the free-first default.
        self.estimate_retouch_cost_with_billing(draft, true)
    }

    pub fn estimate_retouch_cost_with_billing(
        &self,
        draft: &RetouchDraft,
        use_paid: bool,
    ) -> StudioResult<CostEstimate> {
        queue_id(draft)?;
        self.require_current_archive(&draft.source_id)?;
        let source = read_indexed_png(self.db(), &draft.source_id)?;
        let (recipe, source_resolved) = source_recipe(self.db(), &draft.source_id)?;
        retouch_tools::estimate_with_account(
            draft,
            &source,
            recipe.as_ref(),
            source_resolved,
            self.credential_scope(),
            self.account_state().as_ref(),
            use_paid,
        )
    }

    pub fn enqueue_retouch(
        &self,
        draft: RetouchDraft,
        allow_paid_spend_token: Option<String>,
    ) -> StudioResult<QueueItem> {
        // The legacy Rust API predates the UI billing selector and has always
        // meant an explicit paid submission. Desktop IPC uses the new method
        // with `false` for the free-first default.
        self.enqueue_retouch_with_billing(draft, allow_paid_spend_token, true)
    }

    pub fn enqueue_retouch_with_billing(
        &self,
        draft: RetouchDraft,
        allow_paid_spend_token: Option<String>,
        use_paid: bool,
    ) -> StudioResult<QueueItem> {
        let id = queue_id(&draft)?;
        let digest = fingerprint_with_billing(&draft, use_paid)?;
        let state = self.queue().lock_submission()?;
        if let Some(item) = replay(self.db(), &id, &digest)? {
            return Ok(item);
        }
        self.require_current_archive(&draft.source_id)?;
        let source = read_indexed_png(self.db(), &draft.source_id)?;
        let (recipe, source_resolved) = source_recipe(self.db(), &draft.source_id)?;
        let (quote, display) = retouch_tools::quote_with_recipe_account(
            &draft,
            &source,
            recipe.as_ref(),
            source_resolved,
            self.credential_scope(),
            self.account_state().as_ref(),
            use_paid,
        )?;
        if !use_paid && quote.total_anlas > 0 {
            return Err(StudioError::Validation(
                "本次仍有付费项目，请手动选择付费点数后再提交。".into(),
            ));
        }
        confirm(self, &quote, allow_paid_spend_token.as_deref())?;
        let root_id = self
            .retouch_version(&draft.source_id)?
            .map(|version| version.root_id)
            .unwrap_or_else(|| draft.source_id.clone());
        let item = QueueItem {
            id,
            recipe: display,
            resolved: None,
            status: state.initial_status(),
            estimated_anlas: quote.total_anlas,
            error: None,
            sweep_id: None,
            archived_image_ids: Vec::new(),
            created_at: Utc::now().timestamp(),
        };
        let snapshot = Snapshot {
            draft,
            root_id,
            source_sha256: image_sha256(&source),
            recipe,
            source_resolved,
            use_paid,
        };
        let json = serde_json::to_string(&snapshot).map_err(|_| StudioError::Database)?;
        {
            let mut conn = self.db().connection();
            let tx = conn.transaction()?;
            store::insert_items(&tx, std::slice::from_ref(&item))?;
            if tx.execute(
                "INSERT INTO retouch_receipts(item_id,draft_sha256) VALUES (?1,?2)",
                params![item.id, digest],
            )? != 1
                || tx.execute(
                    "INSERT INTO queue_retouch(item_id,details_json) VALUES (?1,?2)",
                    params![item.id, json],
                )? != 1
            {
                return Err(StudioError::Database);
            }
            tx.commit()?;
        }
        let all = self.list_queue()?;
        drop(state);
        self.event_sink().emit_queue(all);
        self.queue().start_worker_if_idle(self.clone());
        Ok(item)
    }
}

/// The ordinary subset still shares one Vibe cache/entitlement snapshot. The
/// mixed approval also binds every retouch's own quote in queue order. Local
/// recovery never enters this function, and can never be turned into a POST.
pub(super) fn authorize_queue(
    core: &StudioCore,
    items: &[&QueueItem],
    token: Option<&str>,
) -> StudioResult<Vec<u64>> {
    let ordinary: Vec<_> = items
        .iter()
        .filter(|i| !is_id(&i.id))
        .map(|i| &i.recipe)
        .collect();
    if ordinary.len() == items.len() {
        return core.authorize_batch(&ordinary, token);
    }
    let scope = core.credential_scope();
    let batch = core.quote(&ordinary)?;
    let mut quote = batch.estimate;
    let mut ordinary_prices = batch.per_item.into_iter();
    let mut prices = Vec::with_capacity(items.len());
    let mut digest = Sha256::new_with_prefix(b"nai-studio/mixed-queue/v1\0");
    digest.update(scope.as_bytes());
    digest.update(quote.allow_paid_spend_token.as_deref().unwrap_or_default());
    for item in items {
        digest.update(item.id.as_bytes());
        if !is_id(&item.id) {
            prices.push(ordinary_prices.next().ok_or(StudioError::Database)?);
            continue;
        }
        let snapshot = Snapshot::load(core.db(), &item.id)?;
        let (cost, _) = snapshot.quote_source(core, scope)?;
        prices.push(cost.total_anlas);
        if items.len() == 1 {
            confirm(core, &cost, token)?;
            return Ok(prices);
        }
        digest.update(cost.allow_paid_spend_token.as_deref().unwrap_or_default());
        quote.total_anlas = quote
            .total_anlas
            .checked_add(cost.total_anlas)
            .ok_or(StudioError::Database)?;
        quote.line_items.extend(cost.line_items);
    }
    quote.allow_paid_spend_token = Some(hex::encode(digest.finalize()));
    confirm(core, &quote, token)?;
    Ok(prices)
}

#[cfg(test)]
mod tests;
