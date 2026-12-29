use super::{extract_with, prompts, RawMetadata};
use crate::{
    domain::{
        CharacterPosition, CharacterPrompt, EffortMode, GenerationRecipe, ModelId, QualityTags,
        ResolvedPrompt, ReverseImportResult, UcPreset, VibeItem,
    },
    vibe, StudioError, StudioResult,
};
use serde_json::Value;

fn bad_settings() -> StudioError {
    StudioError::NoMetadata("Invalid generation settings in Comment".into())
}

pub fn model_from_source(source: &str) -> Option<ModelId> {
    let hash = source.split_whitespace().last()?;
    if source.contains("NovelAI Diffusion V5") {
        return Some(match hash {
            "657484A5" | "0ADF9AB7" => ModelId::V5Full,
            "93F4BD30" | "70AB5786" => ModelId::V5FullMedium,
            _ => ModelId::V5Curated,
        });
    }
    if source.contains("NovelAI Diffusion V4.5")
        || source.contains("DiffusionModelMetaName.NAIv4next")
    {
        return Some(match hash {
            "4BDE2A90" | "1229B44F" | "B9F340FD" | "F3D95188" => ModelId::V45Full,
            _ => ModelId::V45Curated,
        });
    }
    if source.contains("NovelAI Diffusion V4 ") && matches!(hash, "5AB81C7C" | "B5A2A797") {
        return Some(ModelId::V45Curated);
    }
    named_model(source)
}

fn named_model(name: &str) -> Option<ModelId> {
    match name.trim().to_ascii_lowercase().as_str() {
        "v5" | "v5-full" | "nai-diffusion-5-full" => Some(ModelId::V5Full),
        "v5-medium" | "v5-full-medium" | "nai-diffusion-5-full-medium" => {
            Some(ModelId::V5FullMedium)
        }
        "v5-curated" | "custom" | "nai-diffusion-5-curated" => Some(ModelId::V5Curated),
        "v4.5" | "v4.5-full" | "v4-5full" | "nai-diffusion-4-5-full" => Some(ModelId::V45Full),
        "v4.5-curated" | "v4-5curated" | "nai-diffusion-4-5-curated" => Some(ModelId::V45Curated),
        _ => None,
    }
}

fn number(value: &Value) -> StudioResult<Option<f64>> {
    if value.is_null() {
        return Ok(None);
    }
    value.as_f64().map(Some).ok_or_else(bad_settings)
}

fn whole(value: &Value, max: u64) -> StudioResult<Option<u64>> {
    match number(value)? {
        Some(v) if v.fract() == 0.0 && v >= 0.0 && v <= max as f64 => Ok(Some(v as u64)),
        None => Ok(None),
        _ => Err(bad_settings()),
    }
}

fn array(value: &Value) -> StudioResult<&[Value]> {
    match value {
        Value::Null => Ok(&[]),
        Value::Array(values) => Ok(values),
        _ => Err(bad_settings()),
    }
}

fn text(values: &[&Value]) -> StudioResult<String> {
    match values.iter().find(|v| !v.is_null()) {
        Some(value) => value.as_str().map(str::to_owned).ok_or_else(bad_settings),
        None => Ok(String::new()),
    }
}

fn position(value: &Value) -> Option<CharacterPosition> {
    let x = value["x"].as_f64()?;
    let y = value["y"].as_f64()?;
    ((0.0..=1.0).contains(&x) && (0.0..=1.0).contains(&y)).then_some(CharacterPosition { x, y })
}

fn captions<'a>(settings: &'a Value, actual: bool, key: &str, fallback: &str) -> &'a Value {
    let drawn = &settings["actual_prompts"][key];
    if actual && drawn.is_object() {
        drawn.get("caption").unwrap_or(drawn)
    } else {
        &settings[fallback]["caption"]
    }
}

fn read_prompts(settings: &Value, actual: bool, seed: u64) -> StudioResult<ResolvedPrompt> {
    let pos = captions(settings, actual, "prompt", "v4_prompt");
    let neg = captions(settings, actual, "negative_prompt", "v4_negative_prompt");
    let positives = array(&pos["char_captions"])?;
    let negatives = array(&neg["char_captions"])?;
    let editors = array(&settings["characterPrompts"])?;
    let count = positives.len().max(editors.len());
    if count > 32 {
        return Err(bad_settings());
    }
    let mut characters = Vec::with_capacity(count);
    if !editors.is_empty() && !positives.is_empty() && editors.len() != positives.len() {
        let mut pos_idx = 0usize;
        for editor in editors {
            let enabled = editor["enabled"].as_bool().unwrap_or(true);
            let has_prompt = !editor["prompt"].as_str().unwrap_or_default().is_empty();
            if enabled && has_prompt && pos_idx < positives.len() {
                let c = &positives[pos_idx];
                let n = negatives.get(pos_idx).unwrap_or(&Value::Null);
                pos_idx += 1;
                characters.push(CharacterPrompt {
                    prompt: text(&[&c["char_caption"], &editor["prompt"]])?,
                    uc: text(&[&n["char_caption"], &editor["uc"]])?,
                    position: position(&editor["center"]).or_else(|| position(&c["centers"][0])),
                    source_card: None,
                    outfit: None,
                    enabled,
                });
            } else {
                characters.push(CharacterPrompt {
                    prompt: text(&[&editor["prompt"]])?,
                    source_card: None,
                    outfit: None,
                    uc: text(&[&editor["uc"]])?,
                    position: position(&editor["center"]),
                    enabled,
                });
            }
        }
    } else {
        for i in 0..count {
            let c = positives.get(i).unwrap_or(&Value::Null);
            let n = negatives.get(i).unwrap_or(&Value::Null);
            let editor = editors.get(i).unwrap_or(&Value::Null);
            // The editor retains unsnapped V4.5 centers. Captions own the text,
            // including the drawn randomizer choices when requested.
            characters.push(CharacterPrompt {
                prompt: text(&[&c["char_caption"], &editor["prompt"]])?,
                uc: text(&[&n["char_caption"], &editor["uc"]])?,
                position: position(&editor["center"]).or_else(|| position(&c["centers"][0])),
                enabled: editor["enabled"].as_bool().unwrap_or(true),
                source_card: None,
                outfit: None,
            });
        }
    }
    Ok(ResolvedPrompt {
        prompt: text(&[&pos["base_caption"], &settings["prompt"]])?,
        negative_prompt: text(&[
            &neg["base_caption"],
            &settings["uc"],
            &settings["negative_prompt"],
        ])?,
        characters,
        seed,
    })
}

fn read_vibes(fields: &RawMetadata, cm: &Value, model: ModelId) -> StudioResult<Vec<VibeItem>> {
    let mut vibes = match fields.get("naidata") {
        Some(data) => vibe::decode_naidata(data, model)?,
        None => Vec::new(),
    };
    let embedded = vibes.len();
    if !model.is_v5() {
        for (i, encoding) in array(&cm["reference_image_multiple"])?.iter().enumerate() {
            let encoding = encoding.as_str().ok_or_else(bad_settings)?;
            if vibes[..embedded].iter().any(|item| {
                item.encodings
                    .iter()
                    .any(|entry| entry.model == model && entry.encoding == encoding)
            }) {
                continue;
            }
            let strength = number(&cm["reference_strength_multiple"][i])?.unwrap_or(0.6);
            let info = number(&cm["reference_information_extracted_multiple"][i])?
                .unwrap_or_else(|| vibe::default_information_extracted(model));
            vibes.push(vibe::encoding_vibe(
                format!("Vibe {}", i + 1),
                model,
                encoding,
                info,
                strength,
            )?);
        }
    }
    Ok(vibes)
}

fn normalized(cm: &Value) -> bool {
    let explicit = cm["normalize_reference_strength_multiple"].as_bool();
    let total = cm["reference_strength_multiple"]
        .as_array()
        .filter(|s| s.len() >= 2)
        .and_then(|s| {
            s.iter()
                .map(|v| v.as_f64().map(f64::abs))
                .sum::<Option<f64>>()
        });
    match total {
        Some(sum) if (0.99..=1.01).contains(&sum) => true,
        Some(sum) if sum > 1.01 => false,
        _ => explicit.unwrap_or(true),
    }
}

/// Also return the actual wire prompts for re-indexing, without decoding an
/// image twice or replacing authored randomizers in the archived recipe.
pub(crate) fn read_record(
    bytes: &[u8],
    prefer_actual_prompts: bool,
) -> StudioResult<(ReverseImportResult, ResolvedPrompt)> {
    let (fields, cm) = extract_with(bytes, |candidate| {
        let cm: Value = serde_json::from_str(candidate.get("Comment")?).ok()?;
        let keys = [
            "v4_prompt",
            "prompt",
            "uc",
            "characterPrompts",
            "actual_prompts",
            "seed",
            "steps",
        ];
        keys.iter().any(|key| cm.get(*key).is_some()).then_some(cm)
    })?;
    let source = fields.get("Source").cloned().unwrap_or_default();
    let mut warnings = Vec::new();
    let model = cm["model_name"]
        .as_str()
        .and_then(named_model)
        .or_else(|| cm["model"].as_str().and_then(named_model))
        .or_else(|| model_from_source(&source))
        .unwrap_or_else(|| {
            warnings.push("Unknown model, using the closest supported default".into());
            if source.contains("NovelAI Diffusion V4 ") {
                let hash = source.split_whitespace().last().unwrap_or_default();
                if matches!(
                    hash,
                    "37442FCA" | "4F49EC75" | "CA4B7203" | "79F47848" | "F6302A9D"
                ) {
                    ModelId::V45Full
                } else {
                    ModelId::V45Curated
                }
            } else if cm["reference_image_multiple"].is_array() {
                ModelId::V45Full
            } else {
                ModelId::V5Full
            }
        });
    let medium = model == ModelId::V5FullMedium;
    let mut recipe = GenerationRecipe {
        model,
        effort: if medium {
            EffortMode::Medium
        } else {
            EffortMode::High
        },
        steps: if medium { 14 } else { 23 },
        scale: if model.is_v5() { 7.0 } else { 5.0 },
        seed: whole(&cm["seed"], 9_999_999_999)?,
        quality_tags: QualityTags::None,
        uc_preset: UcPreset::None,
        auto_text: model.is_v5(),
        straight_alpha: cm["straight_alpha"].as_bool().unwrap_or(true),
        variety_plus: !cm["skip_cfg_above_sigma"].is_null(),
        use_coords: cm["v4_prompt"]["use_coords"]
            .as_bool()
            .or_else(|| cm["use_coords"].as_bool())
            .unwrap_or(false),
        normalize_reference_strength_multiple: normalized(&cm),
        vibes: read_vibes(&fields, &cm, model)?,
        ..GenerationRecipe::default()
    };
    for (key, field, max) in [
        ("width", &mut recipe.width, u32::MAX),
        ("height", &mut recipe.height, u32::MAX),
        ("steps", &mut recipe.steps, 50),
        ("n_samples", &mut recipe.n_samples, 8),
    ] {
        if let Some(value) = whole(&cm[key], u64::from(max))? {
            if value == 0 {
                return Err(bad_settings());
            }
            *field = value as u32;
        }
    }
    recipe.scale = number(&cm["scale"])?.unwrap_or(recipe.scale);
    recipe.cfg_rescale = number(&cm["cfg_rescale"])?.unwrap_or(recipe.cfg_rescale);
    if recipe.scale < 0.0 || !(0.0..=1.0).contains(&recipe.cfg_rescale) {
        return Err(bad_settings());
    }
    if let Some(sampler) = cm["sampler"].as_str() {
        recipe.sampler = match sampler {
            "ddim" | "ddim_v3" => "k_euler_ancestral",
            other => other,
        }
        .to_owned();
    }
    if let Some(schedule) = cm["noise_schedule"].as_str() {
        recipe.noise_schedule = schedule.to_owned();
    } else if !model.is_v5() && recipe.sampler == "k_dpmpp_2m" {
        recipe.noise_schedule = "exponential".into();
    }
    let resolved = read_prompts(&cm, true, recipe.seed.unwrap_or_default())?;
    let typed = if prefer_actual_prompts || !cm["actual_prompts"].is_object() {
        resolved.clone()
    } else {
        read_prompts(&cm, false, resolved.seed)?
    };
    recipe.prompt = typed.prompt;
    recipe.negative_prompt = typed.negative_prompt;
    recipe.characters = typed.characters;
    let drawn = (!prefer_actual_prompts && cm["actual_prompts"].is_object())
        .then_some((resolved.prompt.as_str(), resolved.characters.as_slice()));
    prompts::recover(&mut recipe, &cm, drawn);
    Ok((
        ReverseImportResult {
            recipe,
            source,
            warnings,
        },
        resolved,
    ))
}

pub fn reverse_import_from_bytes(
    bytes: &[u8],
    prefer_actual_prompts: bool,
) -> StudioResult<ReverseImportResult> {
    read_record(bytes, prefer_actual_prompts).map(|(result, _)| result)
}
