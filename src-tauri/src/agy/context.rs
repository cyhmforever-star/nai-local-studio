//! The assistant sees a projection of *this* archived run. Never serialize an
//! ArchivedImage, GenerationRecipe, CharacterPrompt, Vibe or RetouchDraft here.
use super::invalid;
use crate::{
    archive::{indexed_image, read_indexed_png, was_reindexed},
    domain::{ArchivedImage, CharacterPrompt, ModelId, PreciseRefType},
    imaging::flatten,
    metadata::{extract_raw_metadata, png_dimensions, read_record},
    protocol::{presets::GenerationPlan, prompt::flatten_outfit},
    retouch::{RetouchDraft, RetouchTool},
    retouch_pixels::clean_wire_copy,
    StudioCore, StudioResult,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use image::{
    codecs::png::PngDecoder, metadata::Orientation, DynamicImage, ImageDecoder, ImageFormat,
};
use regex::Regex;
use serde_json::{json, Value};
use std::{collections::HashSet, io::Cursor, sync::LazyLock};

pub(super) struct Source {
    pub image: String,
    pub size: [u32; 2],
    pub parameters: Value,
}

pub(super) fn sensitive(text: &str) -> bool {
    // Only authored text is free-form. Reject pasted media, credentials and
    // paths as well, even when they occur *inside* that text.
    static PRIVATE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r#"(?i)pst-\S+|bearer\s+\S+|AIza[\w-]{20,}|(?:api[_-]?key|(?:access[_-]?)?token|password)\s*[:=：]|(?:data|file):|https?://|[a-z0-9+/=_-]{96,}|[a-z]:[\\/]|\\\\|(?:^|[\s"'(\[{,，：])(?:~?/|\.{1,2}[\\/])\S+|/(?:users|home|private|tmp|var|volumes|etc|root)/|[^\s/\\]+[/\\][^\s/\\]+\.(?:png|webp|jpg|jpeg|avif|json)\b"#,
        )
        .unwrap()
    });
    PRIVATE.is_match(text)
}

fn safe(text: &str) -> &str {
    if sensitive(text) {
        "[已隐去可能包含路径、素材或凭据的文本]"
    } else {
        text
    }
}

impl Source {
    pub(super) fn read(core: &StudioCore, id: &str) -> StudioResult<Self> {
        core.require_current_archive(id)?;
        let archive = indexed_image(core.db(), id)?;
        let png = read_indexed_png(core.db(), id)?;
        let size = [archive.width, archive.height];
        let image = visible_copy(&png)?;
        let historical = was_reindexed(core.db(), id)?;
        let version = core.retouch_version(id)?;
        let metadata = match historical {
            Some(value) => value,
            // Pre-v5 rows did not track reindexing. Treat an exact reconstruction
            // as an import, so the reverse importer's defaults stay unknown.
            None => read_record(&png, false).is_ok_and(|(record, resolved)| {
                record.recipe == archive.recipe && resolved == archive.resolved
            }),
        };
        let known = if metadata {
            Fields::imported(&png)
        } else {
            // GenerationRecipe has serde defaults. Check key presence before
            // inferring an effective setting from a legacy recipe.
            let conn = core.db().connection();
            let mut stmt = conn.prepare(
                "SELECT j.key FROM archived_images a, json_each(a.recipe_json) j WHERE a.id=?1",
            )?;
            let keys = stmt
                .query_map([id], |row| row.get::<_, String>(0))?
                .collect::<rusqlite::Result<_>>()?;
            Fields::Archived(keys)
        };
        let parameters = projection(&archive, &known, version.as_ref().map(|v| &v.draft));
        if parameters.to_string().len() > 128 * 1024 {
            return Err(invalid(
                "这张图的生成参数过长，未发送给助手。可继续手动微调。",
            ));
        }
        Ok(Self {
            image,
            size,
            parameters,
        })
    }
}

/// Flatten *before* any resizing. Mapping each pair of alpha values to one
/// opacity prevents the original Stealth bits surviving as RGB differences.
fn visible_copy(bytes: &[u8]) -> StudioResult<String> {
    let (w, h) = png_dimensions(bytes)?;
    if w.max(h) > 65_536 || u64::from(w) * u64::from(h) > 64 * 1024 * 1024 {
        return Err(invalid(
            "图片过大，无法安全地制作分析副本。可继续手动微调。",
        ));
    }
    let failed = |_| invalid("无法制作去除隐藏信息的分析副本。可继续手动微调。");
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(w);
    limits.max_image_height = Some(h);
    limits.max_alloc = Some(256 * 1024 * 1024);
    let mut decoder = PngDecoder::with_limits(Cursor::new(bytes), limits).map_err(failed)?;
    if decoder.is_apng().map_err(failed)?
        || decoder.orientation().map_err(failed)? != Orientation::NoTransforms
    {
        return Err(invalid(
            "请使用未经旋转标记的静态 PNG，以免定位与原图不符。",
        ));
    }
    let mut pixels = DynamicImage::from_decoder(decoder)
        .map_err(failed)?
        .into_rgba8();
    clean_wire_copy(&mut pixels);
    let mut copy = flatten(DynamicImage::ImageRgba8(pixels), 255);
    // Stay below the inline attachment limit, without cropping a single edge.
    if w.max(h) > 2560 {
        copy = copy.thumbnail(2560, 2560);
    }
    let mut out = Cursor::new(Vec::new());
    copy.write_to(&mut out, ImageFormat::Png).map_err(failed)?;
    Ok(STANDARD.encode(out.into_inner()))
}

enum Fields {
    Archived(HashSet<String>),
    Imported { comment: Value, model_known: bool },
}

impl Fields {
    fn imported(png: &[u8]) -> Self {
        let map = extract_raw_metadata(png).unwrap_or_default();
        let comment = map
            .get("Comment")
            .and_then(|s| serde_json::from_str::<Value>(s).ok())
            .unwrap_or(Value::Null);
        let model_known = ["model_name", "model"]
            .iter()
            .filter_map(|k| comment[k].as_str())
            .chain(map.get("Source").map(String::as_str))
            .any(|s| crate::metadata::model_from_source(s).is_some());
        Self::Imported {
            comment,
            model_known,
        }
    }

    fn has(&self, key: &str) -> bool {
        let comment = match self {
            Self::Archived(keys) => return keys.contains(key),
            Self::Imported {
                comment,
                model_known,
            } => {
                if key == "model" {
                    return *model_known;
                }
                comment
            }
        };
        let direct = |k: &str| !comment[k].is_null();
        match key {
            "prompt" => {
                direct("prompt")
                    || direct("v4_prompt")
                    || !comment["actual_prompts"]["prompt"].is_null()
            }
            "negativePrompt" => {
                direct("uc")
                    || direct("negative_prompt")
                    || direct("v4_negative_prompt")
                    || !comment["actual_prompts"]["negative_prompt"].is_null()
            }
            "characters" => {
                direct("characterPrompts") || direct("v4_prompt") || direct("actual_prompts")
            }
            "qualityTags" => direct("qualityPresetId") || direct("tag_hint_qt"),
            "ucPreset" => direct("ucPresetId") || direct("tag_hint_uc_preset"),
            "useCoords" => direct("use_coords") || !comment["v4_prompt"]["use_coords"].is_null(),
            "noiseSchedule" => direct("noise_schedule"),
            "cfgRescale" => direct("cfg_rescale"),
            "nSamples" => direct("n_samples"),
            "straightAlpha" => direct("straight_alpha"),
            "varietyPlus" => direct("skip_cfg_above_sigma"),
            "transparent" => direct("tag_hint_transparent_background"),
            "normalizeReferenceStrengthMultiple" => direct("normalize_reference_strength_multiple"),
            "vibes" => direct("reference_image_multiple"),
            "seed" | "sampler" | "steps" | "scale" | "width" | "height" => direct(key),
            _ => false,
        }
    }
}

fn characters(chars: &[CharacterPrompt], snap: bool) -> Value {
    let fixed = |x: f64| ((x * 5.).floor().clamp(0., 4.) * 2. + 1.) / 10.;
    Value::Array(
        chars
            .iter()
            .filter(|c| c.enabled)
            .map(|c| {
                let c = flatten_outfit(c);
                let position = c.position.map(|mut pos| {
                    if snap {
                        pos.x = fixed(pos.x);
                        pos.y = fixed(pos.y);
                    }
                    pos
                });
                json!({"prompt": safe(&c.prompt), "uc": safe(&c.uc), "position": position})
            })
            .collect(),
    )
}

fn retouch_controls(d: &RetouchDraft) -> Value {
    use RetouchTool::*;
    // A draft can retain controls from a previous tab. Only the controls
    // actually used by the selected tool describe this image.
    let mut result = json!({"tool": d.tool});
    match d.tool {
        Inpaint | Focus => {
            result["strength"] = d.strength.into();
            result["hasSelection"] = d.selection.is_some().into();
            result["blend"] = d.blend.into();
        }
        Enhance | Variation => {
            result["strength"] = d.strength.into();
            if d.tool == Variation {
                result["count"] = d.count.into();
            }
        }
        Emotion | Colorize => {
            result["prompt"] = safe(&d.prompt).into();
            result["defry"] = d.defry.into();
            if d.tool == Emotion {
                result["emotion"] = safe(&d.emotion).into();
            }
        }
        LineArt => result["sketch"] = d.sketch.into(),
        Upscale => {
            // The standalone endpoint takes a fixed model and blur setting;
            // neither the source model nor a scale is sent as its argument.
            result["model"] = json!(ModelId::V5Curated);
            result["declaredBlurSigma"] = 0.into();
        }
        Background | Cleanup => {}
    }
    result
}

fn projection(image: &ArchivedImage, fields: &Fields, draft: Option<&RetouchDraft>) -> Value {
    let r = &image.recipe;
    let actual = &image.resolved;
    let model = image.model;
    let medium = model == ModelId::V5FullMedium;
    let v5 = model.is_v5();
    let has = |key| fields.has(key);
    let plan = GenerationPlan::new(r).ok().filter(|p| p.model == model);
    let references: Vec<_> = r
        .precise_references
        .iter()
        .filter(|r| r.enabled)
        .map(|reference| {
            let kind = match reference.kind {
                PreciseRefType::Outfit if !v5 => PreciseRefType::Character,
                other => other,
            };
            json!({
                "kind": kind, "strength": reference.strength,
                "fidelity": if v5 { 1.0 } else { reference.fidelity },
                "preferSameOutfit": v5 && reference.prefer_same_outfit
                    && matches!(kind, PreciseRefType::Character | PreciseRefType::CharacterAndStyle)
            })
        })
        .collect();
    let active_vibes = !v5 && references.is_empty();
    let enabled: Vec<_> = r.vibes.iter().filter(|v| v.enabled).collect();
    let divisor = if enabled.len() > 1 && r.normalize_reference_strength_multiple {
        enabled
            .iter()
            .map(|v| v.strength.abs())
            .sum::<f64>()
            .max(1.)
    } else {
        1.
    };
    let vibes: Vec<_> = enabled
        .iter()
        .map(|v| {
            json!({
                "active": active_vibes, "strength": v.strength / divisor,
                "informationExtracted": v.information_extracted, "hasMask": v.mask.is_some()
            })
        })
        .collect();
    let img2img = match fields {
        Fields::Imported { comment, .. } => comment["strength"].as_f64().map(|strength| {
            json!({
                "strength": strength, "noise": comment["noise"].as_f64()
            })
        }),
        _ => r
            .img2img
            .as_ref()
            .map(|img| json!({"strength": img.strength, "noise": img.noise})),
    };
    let retouch = draft.map(retouch_controls);
    let diffusion = draft.is_none_or(|d| {
        matches!(
            d.tool,
            RetouchTool::Inpaint
                | RetouchTool::Focus
                | RetouchTool::Enhance
                | RetouchTool::Variation
        )
    });
    let mut result = json!({
        "width": image.width, "height": image.height, "retouch": retouch,
        "authored": {
            "model": has("model").then_some(r.model),
            "effort": has("effort").then_some(r.effort),
            "prompt": has("prompt").then(|| safe(&r.prompt)),
            "negativePrompt": has("negativePrompt").then(|| safe(&r.negative_prompt)),
            "characters": has("characters").then(|| characters(&r.characters, false)),
            "steps": has("steps").then_some(r.steps),
            "sampler": has("sampler").then(|| safe(&r.sampler)),
            "noiseSchedule": has("noiseSchedule").then(|| safe(&r.noise_schedule)),
            "seed": has("seed").then_some(r.seed)
        }
    });
    if diffusion {
        // Resolved strings and seed are mandatory archive columns even if a
        // sparse old recipe omitted the corresponding *authored* controls.
        // A reverse import may, instead, have invented its default seed.
        let stored = matches!(fields, Fields::Archived(_));
        result["effective"] = json!({
            "model": has("model").then_some(model),
            "width": has("width").then(|| plan.as_ref().map_or(r.width, |p| p.width)),
            "height": has("height").then(|| plan.as_ref().map_or(r.height, |p| p.height)),
            "steps": has("steps").then(|| if medium { 14 } else { plan.as_ref().map_or(r.steps, |p| p.steps) }),
            "sampler": has("sampler").then(|| if medium { "k_euler_ancestral" } else {
                plan.as_ref().map_or_else(|| safe(&r.sampler), |p| p.sampler)
            }),
            "noiseSchedule": has("noiseSchedule").then(|| if v5 { "karras" } else {
                plan.as_ref().map_or_else(|| safe(&r.noise_schedule), |p| p.noise_schedule)
            }),
            "scale": has("scale").then_some(r.scale),
            "cfgRescale": (has("cfgRescale") && !medium).then_some(r.cfg_rescale),
            "seed": (stored || has("seed")).then_some(image.seed),
            "nSamples": has("nSamples").then_some(r.n_samples),
            "prompt": (stored || has("prompt")).then(|| safe(&actual.prompt)),
            "negativePrompt": (stored || has("negativePrompt")).then(|| safe(&actual.negative_prompt)),
            "characters": (stored || has("characters")).then(|| characters(&actual.characters, !v5)),
            "qualityTags": has("qualityTags").then(|| plan.as_ref().map_or(r.quality_tags, |p| p.quality)),
            "ucPreset": has("ucPreset").then(|| plan.as_ref().map_or(r.uc_preset, |p| p.uc)),
            "useCoords": has("useCoords").then_some(r.use_coords),
            "negativeVerbatim": (has("negativeVerbatim") && !medium).then_some(r.negative_verbatim),
            "furryMode": has("furryMode").then_some(r.furry_mode),
            "transparent": (has("transparent") && v5).then_some(r.transparent),
            "straightAlpha": (has("straightAlpha") && v5).then_some(r.straight_alpha),
            "autoText": (has("autoText") && v5).then_some(r.auto_text),
            "varietyPlus": (has("varietyPlus") && !v5).then_some(r.variety_plus),
            "preciseReferences": has("preciseReferences").then_some(references),
            "vibes": (has("vibes") || !vibes.is_empty()).then_some(vibes),
            "normalizeReferenceStrengthMultiple": (has("normalizeReferenceStrengthMultiple") && active_vibes)
                .then_some(r.normalize_reference_strength_multiple),
            "img2img": img2img
        });
    }
    result
}
