//! Conservative preflight: only single-image requests qualify for Opus.
//! A batch pays once per distinct missing Vibe encoding, not once per image.
use crate::{
    domain::{AccountState, CostEstimate, CostLineItem, GenerationRecipe, ModelId, VibeItem},
    protocol::presets::{matching_encoding, vibe_params_sha256, GenerationPlan},
    vibe::{base64_payload, params_sha256},
    StudioError, StudioResult,
};
use sha2::{Digest, Sha256};
use std::{borrow::Cow, collections::HashSet};

pub const AREA: f64 = 2.951823174884865e-6;
pub const STEP_AREA: f64 = 5.753298233447344e-7;
pub const MEDIUM_COST_STEPS: f64 = 23.0;
pub const MEDIUM_COST_DIVISOR: f64 = 1.75;
pub const MAX_PER_SAMPLE: u64 = 140;
pub const OPUS_FREE_MAX_PIXELS: u32 = 1_048_576;
pub const OPUS_FREE_MAX_STEPS: u32 = 28;

pub(crate) fn per_sample(plan: &GenerationPlan<'_>, strength: f64) -> StudioResult<u64> {
    let pixels = f64::from(plan.width * plan.height);
    // Only Medium skips the first ceil, and its divisor applies to the whole base.
    let base = if plan.model == ModelId::V5FullMedium {
        (AREA * pixels + STEP_AREA * pixels * MEDIUM_COST_STEPS) / MEDIUM_COST_DIVISOR
    } else {
        (AREA * pixels + STEP_AREA * pixels * f64::from(plan.steps)).ceil()
    };
    let multiplier = if plan.model.is_v5() { 1.5 } else { 1.0 };
    let cost = ((base * multiplier * strength).ceil() as u64).max(2);
    if cost > MAX_PER_SAMPLE {
        return Err(StudioError::Validation(format!(
            "{cost} Anlas exceeds the per-image limit of {MAX_PER_SAMPLE}"
        )));
    }
    Ok(cost)
}

pub(crate) fn has_opus_quota(account: Option<&AccountState>, model: ModelId) -> bool {
    account.is_some_and(|a| {
        !a.stale
            && a.is_opus
            && a.qualifies_for_opus()
            && (!model.is_v5() || a.usage_battery.available == Some(true))
    })
}

/// Whether one ordinary generation can use the Opus free-generation window.
///
/// Retouch generation tools deliberately call the same predicate after they
/// have built their sanitized generation recipe. This keeps the entitlement
/// rules identical for the generator and the retouch workbench while leaving
/// the request-specific retouch pricing in `retouch_tools`.
pub(crate) fn free_sample(plan: &GenerationPlan<'_>, account: Option<&AccountState>) -> bool {
    plan.width * plan.height <= OPUS_FREE_MAX_PIXELS
        && plan.steps <= OPUS_FREE_MAX_STEPS
        && has_opus_quota(account, plan.model)
}

pub(crate) fn add(estimate: &mut CostEstimate, label: &str, quantity: u32, unit_anlas: u64) {
    if quantity == 0 {
        return;
    }
    let total_anlas = unit_anlas * u64::from(quantity);
    if let Some(existing) = estimate
        .line_items
        .iter_mut()
        .find(|item| item.label == label && item.unit_anlas == unit_anlas)
    {
        existing.quantity += quantity;
        existing.total_anlas += total_anlas;
    } else {
        estimate.line_items.push(CostLineItem {
            label: label.into(),
            quantity,
            unit_anlas,
            total_anlas,
        });
    }
    estimate.total_anlas += total_anlas;
}

pub fn estimate_recipe_cost(
    recipe: &GenerationRecipe,
    account: Option<&AccountState>,
) -> StudioResult<CostEstimate> {
    estimate_batch_cost(std::slice::from_ref(recipe), account)
}

/// Use encodings attached to the recipes. Queue callers can either attach cache
/// hits before estimating, or supply a read-only lookup via estimate_batch_cost_with_cache.
pub fn estimate_batch_cost(
    recipes: &[GenerationRecipe],
    account: Option<&AccountState>,
) -> StudioResult<CostEstimate> {
    estimate_batch_cost_with_cache(recipes, account, |_, _, _| Ok(false))
}

pub fn estimate_batch_cost_with_cache(
    recipes: &[GenerationRecipe],
    account: Option<&AccountState>,
    cached: impl FnMut(&VibeItem, ModelId, &str) -> StudioResult<bool>,
) -> StudioResult<CostEstimate> {
    let recipes: Vec<_> = recipes.iter().collect();
    Ok(price_batch(&recipes, account, cached, None)?.estimate)
}

/// Marginal prices must come from the same entitlement and cache snapshot as
/// the amount shown for confirmation. Only the first use pays for a new Vibe.
pub(crate) struct BatchPrice {
    pub estimate: CostEstimate,
    pub per_item: Vec<u64>,
    pub opus_discount: u64,
}

#[derive(PartialEq, Eq, Hash)]
enum EncodingSource<'a> {
    Image(Cow<'a, str>),
    // A standalone estimate may have only a placeholder. A supplied ID must
    // never collide with the actual bytes of a different paid encoding.
    Placeholder(&'a str),
}

pub(crate) fn price_batch(
    recipes: &[&GenerationRecipe],
    account: Option<&AccountState>,
    mut cached: impl FnMut(&VibeItem, ModelId, &str) -> StudioResult<bool>,
    credential_scope: Option<uuid::Uuid>,
) -> StudioResult<BatchPrice> {
    let mut estimate = CostEstimate::default();
    let mut per_item = Vec::with_capacity(recipes.len());
    let mut opus_discount = 0;
    let mut seen = HashSet::new();
    for &recipe in recipes {
        let before = estimate.total_anlas;
        let plan = GenerationPlan::new(recipe)?;
        let strength = recipe.img2img.as_ref().map_or(1.0, |img| img.strength);
        let unit = per_sample(&plan, strength)?;
        // NovelAI's Opus terms exclude generation with a base image.
        // Keep reference-only surcharges separate from Img2Img.
        let discount = u32::from(
            recipe.img2img.is_none() && recipe.n_samples == 1 && free_sample(&plan, account),
        );
        let paid = recipe.n_samples.saturating_sub(discount);
        opus_discount += u64::from(discount) * unit;
        add(&mut estimate, "Opus free generation", discount, 0);
        add(
            &mut estimate,
            &format!("Generation ({})", plan.model.as_str()),
            paid,
            unit,
        );
        add(
            &mut estimate,
            "Precise Reference per image",
            plan.references.len() as u32 * recipe.n_samples,
            5,
        );
        add(
            &mut estimate,
            "Vibe slots beyond four",
            plan.vibes.len().saturating_sub(4) as u32 * recipe.n_samples,
            2,
        );

        let mut uncached = 0;
        for vibe in plan.vibes {
            let portable = vibe_params_sha256(vibe);
            if matching_encoding(vibe, plan.model, &portable).is_some()
                || cached(vibe, plan.model, &portable)?
            {
                continue;
            }
            // After cache validation, strict STANDARD Base64 uniquely identifies
            // the decoded bytes. Borrow the payload instead of decoding it twice.
            let source = match vibe.image_base64.as_deref().filter(|s| !s.is_empty()) {
                Some(raw) => Some(EncodingSource::Image(base64_payload(raw))),
                None if !vibe.id.is_empty() => Some(EncodingSource::Placeholder(&vibe.id)),
                None => None,
            };
            if let Some(source) = source {
                let canonical = params_sha256(vibe.information_extracted, vibe.mask.as_deref());
                if !seen.insert((source, plan.model, canonical)) {
                    continue;
                }
            }
            uncached += 1;
        }
        add(&mut estimate, "New Vibe encodings", uncached, 2);
        per_item.push(estimate.total_anlas - before);
    }
    if estimate.total_anlas > 0 {
        // Bind consent to the ordered recipes and the actual line items. Two
        // unrelated batches with the same total must not share a confirmation.
        let mut hash = Sha256::new();
        hash.update(b"nai-studio/anlas/v1\0");
        if let Some(scope) = credential_scope {
            // A fresh random scope on credential changes; no token material leaves the vault.
            hash.update(scope.as_bytes());
        }
        serde_json::to_writer(&mut hash, &(recipes, &estimate.line_items)).map_err(|_| {
            StudioError::Validation("Cannot identify batch for confirmation".into())
        })?;
        estimate.allow_paid_spend_token = Some(hex::encode(hash.finalize()));
    }
    Ok(BatchPrice {
        estimate,
        per_item,
        opus_discount,
    })
}

pub fn verify_guardrail_confirmation(
    guardrail_enabled: bool,
    estimate: &CostEstimate,
    token: Option<&str>,
) -> StudioResult<()> {
    if guardrail_enabled
        && estimate.total_anlas > 0
        && (token.is_none_or(str::is_empty) || token != estimate.allow_paid_spend_token.as_deref())
    {
        return Err(StudioError::GuardrailConfirmationRequired(estimate.clone()));
    }
    Ok(())
}
