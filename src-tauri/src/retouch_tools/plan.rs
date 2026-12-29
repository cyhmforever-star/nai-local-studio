use super::{is_local, uses_generation, EMOTIONS};
use crate::domain::AccountState;
use crate::{
    domain::{CostEstimate, GenerationRecipe, ModelId},
    imaging::{validate_dimensions_and_samples, MAX_PIXELS},
    metadata::png_dimensions,
    pricing::{add, free_sample, per_sample, AREA, OPUS_FREE_MAX_PIXELS, STEP_AREA},
    protocol::presets::{GenerationPlan, MAX_SEED},
    retouch::{RetouchDraft, RetouchTool},
    retouch_pixels, StudioError, StudioResult,
};
use sha2::{Digest, Sha256};
use uuid::Uuid;

pub(super) struct Plan {
    pub recipe: GenerationRecipe,
    quote: CostEstimate,
}

fn label(draft: &RetouchDraft) -> &'static str {
    match draft.tool {
        RetouchTool::Inpaint => "局部重绘",
        RetouchTool::Focus => "聚焦重绘",
        RetouchTool::Emotion => "表情调整",
        RetouchTool::Cleanup => "杂物清理",
        RetouchTool::Enhance => "画面增强",
        RetouchTool::Variation => "相似变体",
        RetouchTool::Upscale => "高清放大",
        RetouchTool::Background => "背景移除",
        RetouchTool::LineArt if draft.sketch => "草图",
        RetouchTool::LineArt => "线稿",
        RetouchTool::Colorize => "自动上色",
    }
}

fn invalid(message: &str) -> StudioError {
    StudioError::Validation(message.into())
}

fn validate(draft: &RetouchDraft) -> StudioResult<()> {
    if draft.request_id.trim().is_empty() || draft.source_id.trim().is_empty() {
        return Err(invalid("缺少微调请求编号或来源编号。"));
    }
    if !(1..=4).contains(&draft.count) || (draft.tool != RetouchTool::Variation && draft.count != 1)
    {
        return Err(invalid(
            "相似变体一次支持 1 到 4 张，其他工具一次提交一组。",
        ));
    }
    if !is_local(draft.tool) && (draft.selection.is_some() || draft.blend) {
        return Err(invalid("整图工具无法保护选区外的内容，请切换到局部重绘。"));
    }
    if !draft.strength.is_finite()
        || (is_local(draft.tool) && !(0.01..=1.0).contains(&draft.strength))
        || (matches!(draft.tool, RetouchTool::Enhance | RetouchTool::Variation)
            && !(0.01..=0.99).contains(&draft.strength))
    {
        return Err(invalid(
            "局部重绘强度为 0.01 到 1，整图变化幅度为 0.01 到 0.99。",
        ));
    }
    if draft.seed.is_some_and(|seed| seed > MAX_SEED) {
        return Err(invalid("种子须在 0 到 9999999999 之间。"));
    }
    if matches!(draft.tool, RetouchTool::Emotion | RetouchTool::Colorize) && draft.defry > 5 {
        return Err(invalid("表情和上色等级须在 0 到 5 之间。"));
    }
    if draft.tool == RetouchTool::Emotion && !EMOTIONS.contains(&draft.emotion.as_str()) {
        return Err(invalid("请选择支持的表情。"));
    }
    if draft.tool == RetouchTool::Upscale && draft.scale != 4 {
        return Err(invalid("独立放大工具不接受自定义倍率。"));
    }
    Ok(())
}

fn director_size(width: u32, height: u32) -> StudioResult<(u32, u32)> {
    // Historical editor thresholds are an input-size rule, not an Opus
    // entitlement. The common 832×1216 canvas stays at its original size.
    let pixels = width * height;
    let target = if pixels < 1_011_712 {
        OPUS_FREE_MAX_PIXELS
    } else if pixels > MAX_PIXELS - 2_000 {
        MAX_PIXELS - 2_000
    } else {
        return Ok((width, height));
    };
    let factor = (f64::from(target) / f64::from(pixels)).sqrt();
    let width = (f64::from(width) * factor).floor() as u32;
    let height = (f64::from(height) * factor).floor() as u32;
    if width == 0 || height == 0 || width.max(height) > 65_536 {
        return Err(invalid("原图长宽比超出导演工具的处理范围。"));
    }
    Ok((width, height))
}

fn upscale_cost(area: u32) -> StudioResult<u64> {
    match area {
        1..=1_048_576 => Ok(1),
        1_048_577..=1_747_627 => Ok(2),
        1_747_628..=2_446_678 => Ok(3),
        2_446_679..=MAX_PIXELS => Ok(4),
        _ => Err(invalid("高清放大的来源图不得超过 3,145,728 像素。")),
    }
}

impl Plan {
    pub(super) fn new(
        draft: &RetouchDraft,
        source_png: &[u8],
        source_recipe: Option<&GenerationRecipe>,
    ) -> StudioResult<Self> {
        validate(draft)?;
        let (width, height) = png_dimensions(source_png)?;
        let area = width.saturating_mul(height);
        if area > 64 * 1024 * 1024 || width.max(height) > 65_536 {
            return Err(invalid("来源图像过大，无法安全处理。"));
        }
        let mut recipe = source_recipe.cloned().unwrap_or_default();
        recipe.img2img = None;
        recipe.precise_references.clear();
        recipe.vibes.clear();
        recipe.snippet_ids.clear();
        recipe.prompt_group = None;
        recipe.n_samples = draft.count;
        let mut quote = CostEstimate::default();
        let name = label(draft);
        if uses_generation(draft.tool) {
            recipe.prompt.clone_from(&draft.prompt);
            recipe.negative_prompt.clone_from(&draft.negative_prompt);
            recipe.seed = draft.seed;
            let fallback = is_local(draft.tool) && recipe.model == ModelId::V5Curated;
            if fallback {
                if recipe.characters.iter().filter(|c| c.enabled).count() > 6 {
                    return Err(invalid(
                        "V5 Curated 的局部重绘使用 V4.5 Curated，最多支持 6 个角色。请选择其他作品。",
                    ));
                }
                recipe.model = ModelId::V45Curated;
            }
            (recipe.width, recipe.height) = if is_local(draft.tool) {
                let selection = draft
                    .selection
                    .as_ref()
                    .ok_or_else(|| invalid("请先选择修改区域。"))?;
                if (selection.width, selection.height) != (width, height) {
                    return Err(invalid("选区与来源图像尺寸不同，请重新选择。"));
                }
                let plan = retouch_pixels::plan(selection, draft.tool == RetouchTool::Focus)?;
                (plan.width, plan.height)
            } else {
                if area > MAX_PIXELS {
                    return Err(invalid("整图重绘的来源图不得超过 3,145,728 像素。"));
                }
                validate_dimensions_and_samples(width, height, draft.count)?
            };
            let generation = GenerationPlan::new(&recipe)?;
            let model_note = if fallback {
                " · V5 Curated 局部使用 V4.5 Curated"
            } else if source_recipe.is_none() {
                " · 缺少来源参数，采用默认设置"
            } else {
                ""
            };
            let label = format!(
                "{name} · {} · {}×{}{} · 按收费估算",
                generation.model.as_str(),
                generation.width,
                generation.height,
                model_note,
            );
            add(
                &mut quote,
                &label,
                draft.count,
                per_sample(&generation, draft.strength)?,
            );
        } else if draft.tool == RetouchTool::Upscale {
            (recipe.width, recipe.height) = (width, height);
            add(
                &mut quote,
                &format!("{name} · V5 Curated · 按原图 {width}×{height} 面积估算"),
                1,
                upscale_cost(area)?,
            );
        } else {
            let (w, h) = director_size(width, height)?;
            (recipe.width, recipe.height) = (w, h);
            let pixels = f64::from(w * h);
            let unit = (AREA * pixels + STEP_AREA * pixels * 28.0).ceil() as u64;
            let background = draft.tool == RetouchTool::Background;
            add(
                &mut quote,
                &format!("{name} · 导演工具 {w}×{h} · 按收费估算"),
                if background { 3 } else { 1 },
                unit.max(2),
            );
            if background {
                add(&mut quote, "背景移除附加费估算", 1, 5);
            }
        }
        Ok(Self { recipe, quote })
    }
}

/// Bind approval to both the immutable source pixels and the exact proposed
/// edit, including the selection, blend permission and active credential scope.
/// Never infer that a tool is free from a subscription or an absent price.
pub fn estimate(
    draft: &RetouchDraft,
    source_png: &[u8],
    source_recipe: Option<&GenerationRecipe>,
    scope: Uuid,
) -> StudioResult<CostEstimate> {
    estimate_with_resolved(draft, source_png, source_recipe, false, scope)
}

pub fn estimate_with_resolved(
    draft: &RetouchDraft,
    source_png: &[u8],
    source_recipe: Option<&GenerationRecipe>,
    source_resolved: bool,
    scope: Uuid,
) -> StudioResult<CostEstimate> {
    quote_with_recipe(draft, source_png, source_recipe, source_resolved, scope)
        .map(|(quote, _)| quote)
}

/// Account-aware variant used by the desktop queue. The compatibility wrapper
/// above intentionally keeps the old no-account pricing contract for offline
/// callers and tests.
pub fn estimate_with_account(
    draft: &RetouchDraft,
    source_png: &[u8],
    source_recipe: Option<&GenerationRecipe>,
    source_resolved: bool,
    scope: Uuid,
    account: Option<&AccountState>,
    use_paid: bool,
) -> StudioResult<CostEstimate> {
    quote_with_recipe_account(
        draft,
        source_png,
        source_recipe,
        source_resolved,
        scope,
        account,
        use_paid,
    )
    .map(|(quote, _)| quote)
}

/// The pending queue row displays the very same portable settings it priced.
pub(crate) fn quote_with_recipe(
    draft: &RetouchDraft,
    source_png: &[u8],
    source_recipe: Option<&GenerationRecipe>,
    source_resolved: bool,
    scope: Uuid,
) -> StudioResult<(CostEstimate, GenerationRecipe)> {
    quote_with_recipe_account(
        draft,
        source_png,
        source_recipe,
        source_resolved,
        scope,
        None,
        false,
    )
}

/// Build a retouch quote and apply the same one-sample Opus free window used by
/// ordinary generation. Any remaining base cost stays in the Anlas estimate,
/// so a retouch can consume the free battery and Anlas in the same submission.
pub(crate) fn quote_with_recipe_account(
    draft: &RetouchDraft,
    source_png: &[u8],
    source_recipe: Option<&GenerationRecipe>,
    source_resolved: bool,
    scope: Uuid,
    account: Option<&AccountState>,
    use_paid: bool,
) -> StudioResult<(CostEstimate, GenerationRecipe)> {
    let Plan { recipe, mut quote } = Plan::new(draft, source_png, source_recipe)?;
    let mut free_samples = 0;
    if !use_paid && uses_generation(draft.tool) {
        let plan = GenerationPlan::new(&recipe)?;
        if recipe.n_samples == 1 && free_sample(&plan, account) {
            free_samples = 1;
        }
    }
    if free_samples > 0 {
        // Generation tools have one positive-cost line. Move the waived sample
        // out of it and record the reduction explicitly for the UI and token.
        if let Some(index) = quote.line_items.iter().position(|line| line.unit_anlas > 0) {
            let (unit_anlas, waived) = {
                let line = &mut quote.line_items[index];
                let waived = free_samples.min(line.quantity);
                line.quantity -= waived;
                line.total_anlas -= line.unit_anlas * u64::from(waived);
                (line.unit_anlas, waived)
            };
            quote.total_anlas -= unit_anlas * u64::from(waived);
            quote.line_items.insert(
                0,
                crate::domain::CostLineItem {
                    label: "Opus free generation".into(),
                    quantity: waived,
                    unit_anlas: 0,
                    total_anlas: 0,
                },
            );
        }
        quote.line_items.retain(|line| line.quantity > 0);
    }
    let mut hash = Sha256::new();
    hash.update(b"nai-studio/retouch/anlas/v1\0");
    hash.update(scope.as_bytes());
    hash.update(Sha256::digest(source_png));
    hash.update([u8::from(source_resolved)]);
    serde_json::to_writer(&mut hash, &(draft, &recipe, &quote.line_items, use_paid))
        .map_err(|_| invalid("无法确认本次微调的预计费用。"))?;
    quote.allow_paid_spend_token = (quote.total_anlas > 0).then(|| hex::encode(hash.finalize()));
    Ok((quote, recipe))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn standalone_price_brackets_and_director_input_caps_are_separate() {
        for (area, cost) in [
            (1, 1),
            (1_048_576, 1),
            (1_048_577, 2),
            (1_747_627, 2),
            (1_747_628, 3),
            (2_446_678, 3),
            (2_446_679, 4),
            (MAX_PIXELS, 4),
        ] {
            assert_eq!(upscale_cost(area).unwrap(), cost);
        }
        assert!(upscale_cost(MAX_PIXELS + 1).is_err());
        assert_eq!(director_size(64, 64).unwrap(), (1024, 1024));
        assert_eq!(director_size(832, 1216).unwrap(), (832, 1216));
        let (w, h) = director_size(4096, 2048).unwrap();
        assert!(w * h <= MAX_PIXELS - 2000);
        assert!(w.abs_diff(h * 2) < 2);
    }
}
