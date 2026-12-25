use crate::{
    domain::{
        EffortMode, EncodedVibePayload, GenerationRecipe, ModelId, PreciseReference, QualityTags,
        UcPreset, VibeItem,
    },
    imaging::validate_dimensions_and_samples,
    StudioError, StudioResult,
};
use sha2::{Digest, Sha256};

pub const MAX_SEED: u64 = 9_999_999_999;
pub const MAX_REFERENCES: usize = 16;
pub const EULER_A: &str = "k_euler_ancestral";
pub const SAMPLERS: [&str; 6] = [
    EULER_A,
    "k_euler",
    "k_dpmpp_2s_ancestral",
    "k_dpmpp_2m",
    "k_dpmpp_2m_sde",
    "k_dpmpp_sde",
];

pub fn quality_tags(model: ModelId, tier: QualityTags) -> &'static str {
    match tier {
        QualityTags::None => "",
        QualityTags::Light if model.is_v5() => "very aesthetic, amazing quality, no text",
        _ if model == ModelId::V45Curated => {
            "very aesthetic, masterpiece, no text, -0.8::feet::, rating:general"
        }
        _ => "very aesthetic, masterpiece, no text",
    }
}

pub(super) fn quality_id(tier: QualityTags) -> (&'static str, u8) {
    match tier {
        QualityTags::None => ("none", 0),
        QualityTags::Standard => ("standard", 1),
        QualityTags::Light => ("light", 3),
    }
}

pub(super) fn uc_id(preset: UcPreset) -> (&'static str, u8) {
    match preset {
        UcPreset::None => ("none", 0),
        UcPreset::Heavy => ("heavy", 2),
        UcPreset::Light => ("light", 3),
        UcPreset::Human => ("humanFocus", 4),
        UcPreset::Furry => ("furryFocus", 5),
    }
}

macro_rules! heavy {
    () => {
        concat!(
            "lowres, artistic error, film grain, scan artifacts, worst quality, bad quality, jpeg artifacts, ",
            "very displeasing, chromatic aberration, dithering, halftone, screentone, multiple views, logo, ",
            "too many watermarks, negative space, blank page"
        )
    };
}

pub fn uc_preset_text(model: ModelId, preset: UcPreset) -> &'static str {
    use UcPreset::*;
    match (model, preset) {
        (_, None) => "",
        (ModelId::V45Curated, Heavy | Furry) => concat!(
            "blurry, lowres, upscaled, artistic error, film grain, scan artifacts, worst quality, ",
            "bad quality, jpeg artifacts, very displeasing, chromatic aberration, halftone, multiple views, ",
            "logo, too many watermarks, negative space, blank page"
        ),
        (ModelId::V45Curated, Light) => concat!(
            "blurry, lowres, upscaled, artistic error, scan artifacts, jpeg artifacts, logo, ",
            "too many watermarks, negative space, blank page"
        ),
        (ModelId::V45Curated, Human) => concat!(
            "blurry, lowres, upscaled, artistic error, film grain, scan artifacts, bad anatomy, bad hands, ",
            "worst quality, bad quality, jpeg artifacts, very displeasing, chromatic aberration, halftone, ",
            "multiple views, logo, too many watermarks, @_@, mismatched pupils, glowing eyes, ",
            "negative space, blank page"
        ),
        (ModelId::V45Full, Light) => concat!(
            "lowres, artistic error, scan artifacts, worst quality, bad quality, jpeg artifacts, ",
            "multiple views, very displeasing, too many watermarks, negative space, blank page"
        ),
        (_, Light) => concat!(
            "lowres, bad hands, bad anatomy, artistic error, sepia, white haze, worst quality, ",
            "very displeasing, jpeg artifacts, 0::ai-generated::"
        ),
        (_, Furry) => concat!(
            "{worst quality}, distracting watermark, unfinished, bad quality, {widescreen}, upscale, {sequence}, ",
            "{{grandfathered content}}, blurred foreground, chromatic aberration, sketch, everyone, ",
            "[sketch background], simple, [flat colors], ych (character), outline, multiple scenes, ",
            "[[horror (theme)]], comic"
        ),
        (_, Human) => concat!(heavy!(), ", @_@, mismatched pupils, glowing eyes, bad anatomy"),
        (_, Heavy) => heavy!(),
    }
}

/// All decisions which affect the price or which conditioning sources are sent
/// are made once here, before drawing a seed or doing any image work.
pub(crate) struct GenerationPlan<'a> {
    pub model: ModelId,
    pub promoted: bool,
    pub width: u32,
    pub height: u32,
    pub steps: u32,
    pub sampler: &'a str,
    pub noise_schedule: &'a str,
    pub quality: QualityTags,
    pub uc: UcPreset,
    pub references: Vec<&'a PreciseReference>,
    pub vibes: Vec<&'a VibeItem>,
}

impl<'a> GenerationPlan<'a> {
    pub fn new(r: &'a GenerationRecipe) -> StudioResult<Self> {
        let (width, height) = validate_dimensions_and_samples(r.width, r.height, r.n_samples)?;
        let references: Vec<_> = r.precise_references.iter().filter(|v| v.enabled).collect();
        let requested_medium = r.model == ModelId::V5FullMedium
            || (r.model == ModelId::V5Full && r.effort == EffortMode::Medium);
        let promoted = requested_medium && !references.is_empty();
        let model = if promoted {
            ModelId::V5Full
        } else if requested_medium {
            ModelId::V5FullMedium
        } else {
            r.model
        };
        let medium = model == ModelId::V5FullMedium;
        let steps = if medium {
            14
        } else if promoted && r.steps == 14 {
            28
        } else {
            r.steps
        };
        let sampler = match r.sampler.as_str() {
            _ if medium => EULER_A,
            "ddim" | "ddim_v3" => EULER_A,
            s if SAMPLERS.contains(&s) => s,
            _ => return Err(StudioError::Validation("Unsupported sampler".into())),
        };
        let noise_schedule = match r.noise_schedule.as_str() {
            _ if model.is_v5() => "karras",
            "" if sampler == "k_dpmpp_2m" => "exponential",
            "" => "karras",
            s @ ("exponential" | "polyexponential" | "karras") => s,
            _ => return Err(StudioError::Validation("Unsupported noise schedule".into())),
        };
        let quality = match r.quality_tags {
            QualityTags::Light if !model.is_v5() => QualityTags::Standard,
            tier => tier,
        };
        let uc = match r.uc_preset {
            _ if medium => UcPreset::None,
            UcPreset::Furry if model == ModelId::V45Curated => UcPreset::Heavy,
            preset => preset,
        };
        let vibes: Vec<_> = if model.is_v5() || !references.is_empty() {
            vec![]
        } else {
            r.vibes.iter().filter(|v| v.enabled).collect()
        };
        if references.len() > MAX_REFERENCES || vibes.len() > MAX_REFERENCES {
            return Err(StudioError::Validation(
                "At most 16 active Precise References or Vibes".into(),
            ));
        }
        if references
            .iter()
            .any(|v| !v.strength.is_finite() || !v.fidelity.is_finite())
            || vibes.iter().any(|v| {
                !v.strength.is_finite() || !(0.01..=1.0).contains(&v.information_extracted)
            })
        {
            return Err(StudioError::Validation(
                "Invalid conditioning parameters".into(),
            ));
        }
        if !(1..=50).contains(&steps) || r.seed.is_some_and(|s| s > MAX_SEED) {
            return Err(StudioError::Validation(
                "Steps must be 1–50 and seed at most 10 digits".into(),
            ));
        }
        if !r.scale.is_finite() || r.scale < 0.0 || !(0.0..=1.0).contains(&r.cfg_rescale) {
            return Err(StudioError::Validation("Invalid CFG or CFG rescale".into()));
        }
        if let Some(base) = &r.img2img {
            if !(0.01..=0.99).contains(&base.strength) || !(0.0..=0.99).contains(&base.noise) {
                return Err(StudioError::Validation(
                    "Invalid Img2Img strength or noise".into(),
                ));
            }
        }
        let max_characters = if model.is_v5() { 32 } else { 6 };
        if r.characters.iter().filter(|c| c.enabled).count() > max_characters {
            return Err(StudioError::Validation(format!(
                "At most {max_characters} enabled characters"
            )));
        }
        Ok(Self {
            model,
            promoted,
            width,
            height,
            steps,
            sampler,
            noise_schedule,
            quality,
            uc,
            references,
            vibes,
        })
    }
}

/// Sorted, non-null encoding parameters, including an explicitly empty mask.
pub fn vibe_params_sha256(vibe: &VibeItem) -> String {
    let mut hash = Sha256::new();
    hash.update(format!(
        "information_extracted:{}",
        vibe.information_extracted
    ));
    if let Some(mask) = &vibe.mask {
        hash.update(b",mask:");
        hash.update(mask);
    }
    hex::encode(hash.finalize())
}

fn vibe_params_masked_sha256(vibe: &VibeItem) -> Option<String> {
    let mask = vibe.mask.as_ref()?;
    let mask_digest = hex::encode(Sha256::digest(mask.as_bytes()));
    let mut hash = Sha256::new();
    hash.update(format!(
        "information_extracted:{},mask:{mask_digest}",
        vibe.information_extracted
    ));
    Some(hex::encode(hash.finalize()))
}

/// Encoding-only imports can use the stored variant for their model. With
/// source pixels, changing information extracted or mask requires a new variant.
pub(crate) fn matching_encoding<'a>(
    vibe: &'a VibeItem,
    model: ModelId,
    params: &str,
) -> Option<&'a EncodedVibePayload> {
    let alt_params = vibe_params_masked_sha256(vibe);
    let matching = || {
        vibe.encodings
            .iter()
            .filter(|e| e.model == model && !e.encoding.is_empty() && !e.encoding.contains('\0'))
    };
    matching()
        .find(|e| {
            e.params_sha256 == params
                || e.params_sha256.is_empty()
                || alt_params.as_deref() == Some(e.params_sha256.as_str())
        })
        .or_else(|| {
            if vibe.image_base64.is_none() {
                matching().next()
            } else {
                None
            }
        })
}
