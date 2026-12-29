use super::{
    is_local, plan::Plan, uses_generation, PreparedRetouch, RetouchEndpoint, RetouchRequest,
};
use crate::{
    domain::{CharacterPrompt, GenerationRecipe, ModelId, ResolvedPrompt},
    imaging::{clean_stealth_alpha, flatten, lanczos3_resize},
    protocol::{
        prompt::append_suffix,
        request::{captions, prepare_with_character_resolution, whole_numbers},
        CompiledRequest,
    },
    retouch::{RetouchDraft, RetouchTool},
    retouch_pixels, StudioError, StudioResult,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use image::{DynamicImage, ImageFormat};
use rand::{rngs::StdRng, SeedableRng};
use serde_json::{json, Value};
use std::io::Cursor;

/// Re-encode even when the dimensions are unchanged: text chunks, ancillary
/// metadata, alpha-channel payloads and invisible RGB are not image inputs.
fn whole_image(
    source_png: &[u8],
    recipe: &GenerationRecipe,
    keep_alpha: bool,
) -> StudioResult<String> {
    let mut rgba = clean_stealth_alpha(source_png)?.into_rgba8();
    retouch_pixels::clean_wire_copy(&mut rgba);
    let mut image = DynamicImage::ImageRgba8(rgba);
    if (image.width(), image.height()) != (recipe.width, recipe.height) {
        image = lanczos3_resize(&image, recipe.width, recipe.height);
    }
    if !keep_alpha {
        image = flatten(image, 255);
    }
    let mut output = Cursor::new(Vec::new());
    image
        .write_to(&mut output, ImageFormat::Png)
        .map_err(|_| StudioError::Validation("不能准备微调图像。".into()))?;
    Ok(STANDARD.encode(output.into_inner()))
}

fn generation(
    draft: &RetouchDraft,
    source_png: &[u8],
    recipe: &GenerationRecipe,
    source_resolved: bool,
) -> StudioResult<CompiledRequest> {
    let mut compiled =
        prepare_with_character_resolution(recipe, &mut StdRng::from_entropy(), source_resolved)?
            .finish(vec![])?;
    let model = compiled.effective_model;
    let seed = compiled.resolved.seed.saturating_sub(1);
    let body = &mut compiled.request;
    let p = &mut body["parameters"];
    p["extra_noise_seed"] = seed.into();
    if is_local(draft.tool) {
        let selection = draft
            .selection
            .as_ref()
            .ok_or_else(|| StudioError::Validation("请先选择修改区域。".into()))?;
        let focus = draft.tool == RetouchTool::Focus;
        let pixels = retouch_pixels::prepare(source_png, selection, focus, model.is_v5())?;
        if (pixels.plan.width, pixels.plan.height) != (recipe.width, recipe.height) {
            return Err(StudioError::Validation(
                "重绘尺寸与报价不一致，请重新选择。".into(),
            ));
        }
        p["image"] = STANDARD.encode(pixels.image).into();
        p["mask"] = STANDARD.encode(pixels.mask).into();
        p["add_original_image"] = false.into();
        p["inpaintImg2ImgStrength"] = draft.strength.into();
        // The API's inpaint conditioning lives in the nested img2img object.
        p["img2img"] = json!({
            "strength": draft.strength,
            "noise": 0,
            "extra_noise_seed": seed,
            "color_correct": false,
        });
        if focus {
            // Positions in the archived recipe stay on the full canvas. Only
            // project the copy sent to the cropped model, once, for all forms.
            let mut cropped = compiled.resolved.clone();
            for character in &mut cropped.characters {
                character.position = character.position.map(|p| pixels.plan.map_position(p));
            }
            captions(p, &cropped, model, recipe.use_coords);
        }
        body["model"] = format!("{}-inpainting", model.as_str()).into();
        body["action"] = "infill".into();
    } else {
        p["image"] = whole_image(source_png, recipe, model.is_v5())?.into();
        p["strength"] = draft.strength.into();
        p["noise"] = if draft.tool == RetouchTool::Variation || draft.strength >= 0.7 {
            0.1.into()
        } else {
            0.into()
        };
        p["color_correct"] = false.into();
        if draft.tool == RetouchTool::Enhance
            && !compiled.resolved.prompt.contains("upscaled, blurry")
        {
            compiled.resolved.prompt =
                append_suffix(&compiled.resolved.prompt, "-2::upscaled, blurry::,");
            captions(p, &compiled.resolved, model, recipe.use_coords);
            body["input"] = compiled.resolved.prompt.clone().into();
        }
        body["action"] = "img2img".into();
    }
    whole_numbers(body);
    Ok(compiled)
}

fn director(draft: &RetouchDraft, image: String, recipe: &GenerationRecipe) -> StudioResult<Value> {
    let kind = match draft.tool {
        RetouchTool::Emotion => "emotion",
        RetouchTool::Cleanup => "declutter",
        RetouchTool::Background => "bg-removal",
        RetouchTool::LineArt if draft.sketch => "sketch",
        RetouchTool::LineArt => "lineart",
        RetouchTool::Colorize => "colorize",
        _ => return Err(StudioError::Validation("不支持的导演工具。".into())),
    };
    let mut request = json!({ "req_type": kind, "use_new_shared_trial": true });
    match draft.tool {
        RetouchTool::Emotion => {
            request["prompt"] = format!("{};;{}", draft.emotion, draft.prompt).into();
            request["defry"] = draft.defry.into();
        }
        RetouchTool::Colorize => {
            request["prompt"] = draft.prompt.clone().into();
            request["defry"] = draft.defry.into();
        }
        _ => {}
    }
    request["width"] = recipe.width.into();
    request["height"] = recipe.height.into();
    request["image"] = image.into();
    Ok(request)
}

pub fn prepare(
    draft: &RetouchDraft,
    source_png: &[u8],
    source_recipe: Option<&GenerationRecipe>,
) -> StudioResult<PreparedRetouch> {
    prepare_with_resolved(draft, source_png, source_recipe, false)
}

pub fn prepare_with_resolved(
    draft: &RetouchDraft,
    source_png: &[u8],
    source_recipe: Option<&GenerationRecipe>,
    source_resolved: bool,
) -> StudioResult<PreparedRetouch> {
    let recipe = Plan::new(draft, source_png, source_recipe)?.recipe;
    if uses_generation(draft.tool) {
        let compiled = generation(draft, source_png, &recipe, source_resolved)?;
        return Ok(PreparedRetouch {
            request: RetouchRequest {
                endpoint: RetouchEndpoint::Generate,
                body: compiled.request,
            },
            resolved: compiled.resolved,
            effective_model: compiled.effective_model,
            recipe,
        });
    }

    let image = whole_image(source_png, &recipe, true)?;
    let request = if draft.tool == RetouchTool::Upscale {
        RetouchRequest {
            endpoint: RetouchEndpoint::Upscale,
            body: json!({
                "image": image,
                "model": ModelId::V5Curated,
                "declared_blur_sigma": 0,
            }),
        }
    } else {
        RetouchRequest {
            endpoint: RetouchEndpoint::Augment,
            body: director(draft, image, &recipe)?,
        }
    };
    // Director tools and standalone upscaling have no diffusion recipe to
    // replay. Preserve source provenance for the next edit. The draft records
    // their actual arguments separately, without inventing a prompt or seed.
    let resolved = ResolvedPrompt {
        prompt: recipe.prompt.clone(),
        negative_prompt: recipe.negative_prompt.clone(),
        seed: recipe.seed.unwrap_or_default(),
        characters: recipe
            .characters
            .iter()
            .map(|c| CharacterPrompt {
                source_card: None,
                ..c.clone()
            })
            .collect(),
    };
    Ok(PreparedRetouch {
        request,
        resolved,
        effective_model: recipe.model,
        recipe,
    })
}
