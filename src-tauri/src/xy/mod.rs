//! Seed-locked matrix expansion and comparison sheet composition.
mod grid;
pub use grid::{compose_xy_grid_png, MAX_GRID_PIXELS};
pub(crate) use grid::{encode_archival_grid, render_xy_grid, MAX_GRID_PNG_BYTES};

use crate::{
    db::StudioDb,
    domain::{EffortMode, GenerationRecipe, ModelId, Snippet, XyAxis, XyParameter, XySweepSpec},
    error::{StudioError, StudioResult},
    library::{append_prompt, list_snippets, prompt_fragment},
};
use rand::Rng;
use serde::{Deserialize, Serialize};

pub const MAX_CELLS: usize = 40;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct XyCellPlan {
    pub row: usize,
    pub col: usize,
    pub x_label: String,
    /// Empty for one-dimensional sweeps.
    pub y_label: String,
    pub cell_recipe: GenerationRecipe,
}

fn invalid(reason: &str) -> StudioError {
    StudioError::Validation(reason.into())
}

fn cell_count(cols: usize, rows: usize) -> StudioResult<usize> {
    cols.checked_mul(rows)
        .filter(|n| (1..=MAX_CELLS).contains(n))
        .ok_or_else(|| invalid("An XY sweep requires 1 to 40 cells"))
}

fn label(text: &str) -> String {
    let mut chars = text.chars();
    let mut result: String = chars.by_ref().take(39).collect();
    if let Some(last) = chars.next() {
        result.push(if chars.next().is_some() { '…' } else { last });
    }
    result
}

fn number(value: &str) -> StudioResult<f64> {
    value
        .parse::<f64>()
        .ok()
        .filter(|n| n.is_finite())
        .ok_or_else(|| invalid("Expected a finite XY value"))
}

fn sampler(value: &str) -> StudioResult<&'static str> {
    let name = value.to_ascii_lowercase();
    match name.strip_prefix("k_").unwrap_or(&name) {
        "euler" => Ok("k_euler"),
        "euler_ancestral" | "euler ancestral" | "euler_a" | "euler-a" => Ok("k_euler_ancestral"),
        "dpmpp_2s_ancestral" | "dpm++ 2s ancestral" => Ok("k_dpmpp_2s_ancestral"),
        "dpmpp_2m" | "dpm++ 2m" => Ok("k_dpmpp_2m"),
        "dpmpp_2m_sde" | "dpm++ 2m sde" => Ok("k_dpmpp_2m_sde"),
        "dpmpp_sde" | "dpm++ sde" => Ok("k_dpmpp_sde"),
        _ => Err(invalid("Unsupported XY sampler")),
    }
}

/// Parse both axes before cloning any potentially large image-bearing recipes.
enum Change<'a> {
    SnippetId(&'a str),
    Text(&'a str),
    Sampler(&'static str),
    Scale(f64),
    Steps(u32),
    Effort(EffortMode),
    ReferenceStrength(f64),
    VibeStrength(f64),
}

impl Change<'_> {
    fn apply(&self, recipe: &mut GenerationRecipe) {
        match *self {
            Self::SnippetId(id) => recipe.snippet_ids.push(id.to_owned()),
            Self::Text(text) => {
                append_prompt(&mut recipe.prompt, text);
                recipe.prompt_group = None;
            }
            Self::Sampler(name) => recipe.sampler = name.into(),
            Self::Scale(scale) => recipe.scale = scale,
            Self::Steps(steps) => recipe.steps = steps,
            Self::Effort(effort) => {
                recipe.effort = effort;
                recipe.model = match effort {
                    EffortMode::High => ModelId::V5Full,
                    EffortMode::Medium => ModelId::V5FullMedium,
                };
            }
            Self::ReferenceStrength(n) => {
                for reference in recipe.precise_references.iter_mut().filter(|r| r.enabled) {
                    reference.strength = n;
                }
            }
            Self::VibeStrength(n) => {
                for vibe in recipe.vibes.iter_mut().filter(|v| v.enabled) {
                    vibe.strength = n;
                }
            }
        }
    }
}

fn parse_axis<'a>(
    axis: &'a XyAxis,
    base: &GenerationRecipe,
    snippets: Option<&'a [Snippet]>,
) -> StudioResult<Vec<(String, Change<'a>)>> {
    let has_reference = base.precise_references.iter().any(|r| r.enabled);
    let mut parsed = Vec::with_capacity(axis.values.len());
    for raw in &axis.values {
        let value = raw.trim();
        let mut title = value;
        let change = match axis.parameter {
            XyParameter::Snippet => {
                let explicit_id = value.strip_prefix("id:").map(str::trim);
                let id = explicit_id.unwrap_or(value);
                let text = value.strip_prefix("text:");
                let saved = snippets.and_then(|items| items.iter().find(|s| s.id == id));
                if text.is_none() && (explicit_id.is_some() || saved.is_some()) {
                    if id.is_empty() {
                        return Err(invalid("Empty XY snippet ID"));
                    }
                    if snippets.is_some() && saved.is_none() {
                        return Err(StudioError::NotFound("XY snippet".into()));
                    }
                    title = saved.map_or(id, |s| s.name.as_str());
                    Change::SnippetId(id)
                } else {
                    title = prompt_fragment(text.unwrap_or(value));
                    if title.is_empty() {
                        return Err(invalid("Empty XY snippet"));
                    }
                    Change::Text(title)
                }
            }
            XyParameter::Sampler => Change::Sampler(sampler(value)?),
            XyParameter::Scale => {
                let scale = number(value)?;
                if scale < 0.0 {
                    return Err(invalid("XY scale must be non-negative"));
                }
                Change::Scale(scale)
            }
            XyParameter::Steps => Change::Steps(
                value
                    .parse::<u32>()
                    .ok()
                    .filter(|n| (1..=50).contains(n))
                    .ok_or_else(|| invalid("XY steps must be in 1..=50"))?,
            ),
            XyParameter::Effort => {
                if !matches!(base.model, ModelId::V5Full | ModelId::V5FullMedium) {
                    return Err(invalid("Effort requires V5 Full"));
                }
                Change::Effort(match value.to_ascii_lowercase().as_str() {
                    "high" => EffortMode::High,
                    "medium" => EffortMode::Medium,
                    _ => return Err(invalid("XY effort must be high or medium")),
                })
            }
            XyParameter::ReferenceStrength => {
                if !has_reference {
                    return Err(invalid("Reference strength requires an enabled reference"));
                }
                Change::ReferenceStrength(number(value)?)
            }
            XyParameter::VibeStrength => {
                if base.model.is_v5() || has_reference || !base.vibes.iter().any(|v| v.enabled) {
                    return Err(invalid("Vibe strength requires active Vibes on V4.5"));
                }
                Change::VibeStrength(number(value)?)
            }
        };
        parsed.push((label(title), change));
    }
    Ok(parsed)
}

/// Pure planning. Snippet values are literal text or `id:<snippet-id>` references;
/// their contents and wildcard draws are resolved only when preparing each run.
pub fn expand_xy_sweep(spec: &XySweepSpec) -> StudioResult<Vec<XyCellPlan>> {
    plan(spec, None)
}

/// Also recognize bare saved snippet IDs, label them by name, and reject missing
/// explicit IDs up front. `text:` forces a literal even when it matches an ID.
pub fn expand_xy_sweep_with_library(
    db: &StudioDb,
    spec: &XySweepSpec,
) -> StudioResult<Vec<XyCellPlan>> {
    if spec.x.parameter == XyParameter::Snippet
        || spec
            .y
            .as_ref()
            .is_some_and(|y| y.parameter == XyParameter::Snippet)
    {
        plan(spec, Some(&list_snippets(db)?))
    } else {
        expand_xy_sweep(spec)
    }
}

fn plan(spec: &XySweepSpec, snippets: Option<&[Snippet]>) -> StudioResult<Vec<XyCellPlan>> {
    let rows = spec.y.as_ref().map_or(1, |y| y.values.len());
    let total = cell_count(spec.x.values.len(), rows)?;
    if spec
        .y
        .as_ref()
        .is_some_and(|y| y.parameter == spec.x.parameter)
    {
        return Err(invalid("XY axes must vary different parameters"));
    }
    let x = parse_axis(&spec.x, &spec.recipe, snippets)?;
    let y = spec
        .y
        .as_ref()
        .map(|a| parse_axis(a, &spec.recipe, snippets))
        .transpose()?;
    // Match NovelAI's official 32-bit random seed range (0..=4_294_967_294),
    // which always fits within the 10-digit wire limit (<= 9_999_999_999).
    let seed = spec
        .recipe
        .seed
        .unwrap_or_else(|| rand::thread_rng().gen_range(0..u64::from(u32::MAX)));
    let mut cells = Vec::with_capacity(total);
    for row in 0..rows {
        for (col, (x_label, change)) in x.iter().enumerate() {
            let mut recipe = spec.recipe.clone();
            recipe.seed = Some(seed);
            recipe.n_samples = 1;
            change.apply(&mut recipe);
            let mut y_label = String::new();
            if let Some(y) = &y {
                y[row].1.apply(&mut recipe);
                y_label.clone_from(&y[row].0);
            }
            cells.push(XyCellPlan {
                row,
                col,
                x_label: x_label.clone(),
                y_label,
                cell_recipe: recipe,
            });
        }
    }
    Ok(cells)
}
