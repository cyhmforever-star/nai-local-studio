use super::{
    presets::{matching_encoding, quality_id, uc_id, vibe_params_sha256, GenerationPlan, EULER_A},
    prompt::{resolve, snap},
};
use crate::{
    domain::{
        GenerationRecipe, ModelId, PreciseRefType, PreciseReference, ResolvedPrompt, VibeItem,
    },
    imaging::{
        prepare_img2img_for_model, prepare_v45_precise_reference, prepare_v5_precise_reference,
    },
    StudioError, StudioResult,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use rand::{rngs::StdRng, Rng, SeedableRng};
use serde_json::{json, Value};

#[derive(Debug, Clone, PartialEq)]
pub struct CompiledRequest {
    pub request: Value,
    pub resolved: ResolvedPrompt,
    pub effective_model: ModelId,
    pub warnings: Vec<String>,
}

pub fn compile_generation_request(recipe: &GenerationRecipe) -> StudioResult<CompiledRequest> {
    compile_generation_request_with_rng(recipe, &mut StdRng::from_entropy())
}

pub fn compile_generation_request_with_rng(
    recipe: &GenerationRecipe,
    rng: &mut impl Rng,
) -> StudioResult<CompiledRequest> {
    let prepared = prepare_generation_request(recipe, rng)?;
    let encodings = prepared
        .vibes
        .iter()
        .map(|vibe| {
            matching_encoding(
                vibe,
                prepared.compiled.effective_model,
                &vibe_params_sha256(vibe),
            )
            .map(|e| e.encoding.clone())
            .ok_or_else(|| {
                StudioError::Validation("Resolve missing Vibe encodings before generation".into())
            })
        })
        .collect::<StudioResult<_>>()?;
    prepared.finish(encodings)
}

/// Perform all local validation and image transformations before buying any
/// encodings. The incomplete payload cannot be sent until every slot is filled.
pub(crate) struct PreparedRequest<'a> {
    compiled: CompiledRequest,
    pub(crate) vibes: Vec<&'a VibeItem>,
}

impl PreparedRequest<'_> {
    pub(crate) fn finish(mut self, encodings: Vec<String>) -> StudioResult<CompiledRequest> {
        if encodings.len() != self.vibes.len() {
            return Err(StudioError::Validation("Missing Vibe encoding".into()));
        }
        if !encodings.is_empty() {
            self.compiled.request["parameters"]["reference_image_multiple"] =
                Value::Array(encodings.into_iter().map(Value::String).collect());
        }
        Ok(self.compiled)
    }
}

pub(crate) fn prepare_generation_request<'a>(
    recipe: &'a GenerationRecipe,
    rng: &mut impl Rng,
) -> StudioResult<PreparedRequest<'a>> {
    prepare_with_character_resolution(recipe, rng, false)
}

pub(crate) fn prepare_with_character_resolution<'a>(
    recipe: &'a GenerationRecipe,
    rng: &mut impl Rng,
    resolved_characters: bool,
) -> StudioResult<PreparedRequest<'a>> {
    let plan = GenerationPlan::new(recipe)?;
    let mut warnings = Vec::new();
    if plan.promoted {
        warnings.push("Precise Reference promotes V5 Full Medium to V5 Full High Effort".into());
    }
    if plan.model.is_v5() && !recipe.noise_schedule.is_empty() && recipe.noise_schedule != "karras"
    {
        warnings.push("V5 uses the karras noise schedule".into());
    }
    if plan.vibes.is_empty() && recipe.vibes.iter().any(|v| v.enabled) {
        warnings.push("Vibes are suspended on V5 and while Precise References are enabled".into());
    }
    let resolved = resolve(recipe, &plan, rng, &mut warnings, resolved_characters)?;
    let mut parameters = settings(recipe, &plan, resolved.seed);
    captions(&mut parameters, &resolved, plan.model, recipe.use_coords);
    submission(&mut parameters, recipe, &plan, resolved.seed)?;
    conditioning(&mut parameters, recipe, &plan, &mut warnings)?;
    if !resolved.negative_prompt.is_empty() {
        parameters["negative_prompt"] = json!(resolved.negative_prompt);
    }
    if plan.sampler == EULER_A {
        parameters["deliberate_euler_ancestral_bug"] = false.into();
        parameters["prefer_brownian"] = true.into();
    }
    if plan.model.is_v5() {
        parameters["noise_schedule"] = plan.noise_schedule.into();
    }
    parameters["image_format"] = "png".into();
    whole_numbers(&mut parameters);
    let action = if recipe.img2img.is_some() {
        "img2img"
    } else {
        "generate"
    };
    let mut request = json!({"input": resolved.prompt, "model": plan.model, "action": action});
    request["parameters"] = parameters;
    request["use_new_shared_trial"] = true.into();
    Ok(PreparedRequest {
        compiled: CompiledRequest {
            request,
            resolved,
            effective_model: plan.model,
            warnings,
        },
        vibes: plan.vibes,
    })
}

// Insert in submission order. serde_json has preserve_order enabled in this workspace.
fn settings(r: &GenerationRecipe, plan: &GenerationPlan<'_>, seed: u64) -> Value {
    let mut p = json!({
        "params_version": 4,
        "width": plan.width,
        "height": plan.height,
        "scale": r.scale,
        "sampler": plan.sampler,
        "steps": plan.steps,
        "seed": seed,
        "n_samples": r.n_samples,
    });
    if let Some(img) = &r.img2img {
        p["strength"] = img.strength.into();
        p["noise"] = img.noise.into();
    }
    p["ucPresetId"] = uc_id(plan.uc).0.into();
    p["qualityPresetId"] = quality_id(plan.quality).0.into();
    if plan.model.is_v5() && r.transparent {
        p["tag_hint_transparent_background"] = true.into();
    }
    p["autoSmea"] = false.into();
    p["dynamic_thresholding"] = false.into();
    p["controlnet_strength"] = 1.into();
    p["legacy"] = false.into();
    p["add_original_image"] = true.into();
    if plan.model != ModelId::V5FullMedium {
        p["cfg_rescale"] = r.cfg_rescale.into();
    }
    if !plan.model.is_v5() {
        p["noise_schedule"] = plan.noise_schedule.into();
    }
    p["legacy_v3_extend"] = false.into();
    if !plan.model.is_v5() {
        p["skip_cfg_above_sigma"] = if r.variety_plus {
            let ratio = f64::from(plan.width * plan.height) / (832.0 * 1216.0);
            (58.0 * ratio.sqrt()).into()
        } else {
            Value::Null
        };
    }
    p["use_coords"] = r.use_coords.into();
    p["normalize_reference_strength_multiple"] = r.normalize_reference_strength_multiple.into();
    p["inpaintImg2ImgStrength"] = 1.into();
    p
}

pub(crate) fn captions(p: &mut Value, resolved: &ResolvedPrompt, model: ModelId, use_coords: bool) {
    let mut positive = Vec::new();
    let mut negative = Vec::new();
    let mut authored = Vec::new();
    for c in &resolved.characters {
        let pos = c.position.expect("resolved characters have centers");
        let center = if model.is_v5() {
            json!(pos)
        } else {
            json!({"x":snap(pos.x), "y":snap(pos.y)})
        };
        positive.push(json!({"char_caption": c.prompt, "centers": [center]}));
        negative.push(json!({"char_caption": c.uc, "centers": [center]}));
        authored.push(json!({"prompt": c.prompt, "uc": c.uc, "center": pos, "enabled": true}));
    }
    p["v4_prompt"] = json!({
        "caption": {"base_caption": resolved.prompt, "char_captions": positive},
        "use_coords": use_coords,
        "use_order": true
    });
    p["v4_negative_prompt"] = json!({
        "caption": {"base_caption": resolved.negative_prompt, "char_captions": negative},
        "legacy_uc": false
    });
    if resolved.negative_prompt.is_empty() {
        p["uc"] = "".into();
    }
    p["legacy_uc"] = false.into();
    p["characterPrompts"] = Value::Array(authored);
}

fn image_bytes(data: &str) -> StudioResult<Vec<u8>> {
    let invalid = || StudioError::Validation("Invalid base64 image".into());
    let data = if data.starts_with("data:") {
        data.split_once(";base64,").ok_or_else(invalid)?.1
    } else {
        data
    };
    let decoded = if data.bytes().any(|b| b.is_ascii_whitespace()) {
        STANDARD.decode(data.split_ascii_whitespace().collect::<String>())
    } else {
        STANDARD.decode(data)
    };
    decoded.map_err(|_| invalid())
}

fn submission(
    p: &mut Value,
    r: &GenerationRecipe,
    plan: &GenerationPlan<'_>,
    seed: u64,
) -> StudioResult<()> {
    if let Some(base) = &r.img2img {
        let image = prepare_img2img_for_model(
            &image_bytes(&base.image_base64)?,
            plan.width,
            plan.height,
            plan.model.is_v5(),
        )?;
        p["image"] = STANDARD.encode(image).into();
    }
    if plan.model.is_v5() {
        p["straight_alpha"] = r.straight_alpha.into();
    }
    p["tag_hint_qt"] = quality_id(plan.quality).1.into();
    if !r.negative_verbatim || plan.model == ModelId::V5FullMedium {
        p["tag_hint_uc_preset"] = uc_id(plan.uc).1.into();
    }
    if r.img2img.is_some() {
        p["extra_noise_seed"] = seed.saturating_sub(1).into();
        p["color_correct"] = false.into();
    }
    Ok(())
}

fn reference_kind(r: &PreciseReference, v5: bool) -> &'static str {
    match r.kind {
        PreciseRefType::Character if v5 && r.prefer_same_outfit => "character, prefer_same_outfit",
        PreciseRefType::CharacterAndStyle if v5 && r.prefer_same_outfit => {
            "character&style, prefer_same_outfit"
        }
        PreciseRefType::CharacterAndStyle => "character&style",
        PreciseRefType::Style => "style",
        PreciseRefType::Outfit if v5 => "outfit",
        PreciseRefType::Character | PreciseRefType::Outfit => "character",
    }
}

fn conditioning(
    p: &mut Value,
    recipe: &GenerationRecipe,
    plan: &GenerationPlan<'_>,
    warnings: &mut Vec<String>,
) -> StudioResult<()> {
    if !plan.references.is_empty() {
        let v5 = plan.model.is_v5();
        if !v5
            && plan
                .references
                .iter()
                .any(|r| r.prefer_same_outfit || r.kind == PreciseRefType::Outfit)
        {
            warnings.push(
                "V4.5 strips outfit preferences and treats Outfit references as Character".into(),
            );
        }
        if v5 && plan.references.iter().any(|r| r.fidelity != 1.0) {
            warnings.push("V5 uses fixed Precise Reference fidelity 1".into());
        }
        let mut images = Vec::new();
        let mut descriptions = Vec::new();
        let mut strengths = Vec::new();
        let mut secondary = Vec::new();
        for r in &plan.references {
            let source = image_bytes(&r.image_base64)?;
            let (png, _, _) = if v5 {
                prepare_v5_precise_reference(&source)?
            } else {
                prepare_v45_precise_reference(&source)?
            };
            images.push(Value::String(STANDARD.encode(png)));
            descriptions.push(json!({
                "caption": {"base_caption": reference_kind(r, v5), "char_captions": []},
                "legacy_uc": false
            }));
            strengths.push(Value::from(r.strength));
            secondary.push(Value::from(if v5 { 0.0 } else { 1.0 - r.fidelity }));
        }
        p["director_reference_images"] = Value::Array(images);
        p["director_reference_descriptions"] = Value::Array(descriptions);
        p["director_reference_information_extracted"] =
            Value::Array(vec![1.into(); plan.references.len()]);
        p["director_reference_strength_values"] = Value::Array(strengths);
        p["director_reference_secondary_strength_values"] = Value::Array(secondary);
    } else if !plan.vibes.is_empty() {
        let mut strengths: Vec<_> = plan.vibes.iter().map(|v| v.strength).collect();
        if recipe.normalize_reference_strength_multiple && strengths.len() >= 2 {
            let sum = strengths.iter().map(|v| v.abs()).sum::<f64>();
            if !sum.is_finite() {
                return Err(StudioError::Validation(
                    "Combined Vibe strength is too large".into(),
                ));
            }
            if sum > 1.0 {
                for v in &mut strengths {
                    *v /= sum;
                }
            }
        }
        // Reserve insertion order before the paid encoding step.
        p["reference_image_multiple"] = Value::Array(Vec::new());
        p["reference_strength_multiple"] = json!(strengths);
    }
    Ok(())
}

/// Match JSON.stringify throughout the object, including nested centers and arrays.
pub(crate) fn whole_numbers(value: &mut Value) {
    match value {
        Value::Number(n) if n.is_f64() => {
            let v = n.as_f64().unwrap();
            if v.fract() == 0.0 && v.abs() < (1u64 << 53) as f64 {
                *value = Value::from(v as i64);
            }
        }
        Value::Array(array) => array.iter_mut().for_each(whole_numbers),
        Value::Object(obj) => obj.values_mut().for_each(whole_numbers),
        _ => (),
    }
}
