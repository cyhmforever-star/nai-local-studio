use base64::{engine::general_purpose::STANDARD, Engine};
use image::{DynamicImage, ImageFormat, RgbImage, Rgba, RgbaImage};
use nai_studio::{
    domain::{
        AccountState, CharacterPosition, CharacterPrompt, DenoisingFrame, EffortMode,
        EncodedVibePayload, GenerationRecipe, Img2Img, ModelId, PreciseRefType, PreciseReference,
        QualityTags, UcPreset, UsageBatteryState, VibeItem,
    },
    gateway::PreviewCallback,
    imaging::*,
    pricing::*,
    protocol::{presets::vibe_params_sha256, prompt::expand_inline_choices, *},
    StudioError,
};
use parking_lot::Mutex;
use rand::{rngs::StdRng, SeedableRng};
use rmpv::Value as MsgValue;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    io::{Cursor, Write},
    sync::Arc,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

const VALID_TOKEN: &str = "pst-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcd";

fn png(image: DynamicImage) -> Vec<u8> {
    let mut out = Cursor::new(Vec::new());
    image.write_to(&mut out, ImageFormat::Png).unwrap();
    out.into_inner()
}

fn solid(w: u32, h: u32, pixel: [u8; 4]) -> Vec<u8> {
    png(DynamicImage::ImageRgba8(RgbaImage::from_pixel(
        w,
        h,
        Rgba(pixel),
    )))
}

fn solid_b64(w: u32, h: u32, pixel: [u8; 4]) -> String {
    STANDARD.encode(solid(w, h, pixel))
}

fn char_prompt(prompt: &str, uc: &str, pos: Option<(f64, f64)>, enabled: bool) -> CharacterPrompt {
    CharacterPrompt {
        prompt: prompt.into(),
        source_card: None,
        outfit: None,
        uc: uc.into(),
        position: pos.map(|(x, y)| CharacterPosition { x, y }),
        enabled,
    }
}

fn precise_ref(
    kind: PreciseRefType,
    strength: f64,
    fidelity: f64,
    prefer_same_outfit: bool,
    enabled: bool,
) -> PreciseReference {
    PreciseReference {
        image_base64: solid_b64(64, 64, [200, 100, 50, 255]),
        kind,
        strength,
        fidelity,
        prefer_same_outfit,
        enabled,
    }
}

fn make_vibe(
    id: &str,
    image_base64: Option<String>,
    info_extracted: f64,
    strength: f64,
    encoded_for: Option<(ModelId, &str)>,
) -> VibeItem {
    let mut item = VibeItem {
        id: id.into(),
        name: id.into(),
        image_base64,
        thumbnail: None,
        information_extracted: info_extracted,
        strength,
        mask: None,
        encodings: vec![],
        enabled: true,
    };
    if let Some((model, encoding)) = encoded_for {
        let params_sha256 = vibe_params_sha256(&item);
        item.encodings.push(EncodedVibePayload {
            model,
            params_sha256,
            encoding: encoding.into(),
        });
    }
    item
}

fn opus_account(v5_battery: Option<bool>) -> AccountState {
    AccountState {
        tier: 3,
        active: true,
        expires_at: Some(4_102_444_800),
        is_opus: true,
        anlas_balance: 10_000,
        usage_battery: UsageBatteryState {
            available: v5_battery,
            ..Default::default()
        },
        ..Default::default()
    }
}

fn encode_msgpack_map(entries: Vec<(&str, MsgValue)>, length_prefixed: bool) -> Vec<u8> {
    let map = MsgValue::Map(
        entries
            .into_iter()
            .map(|(k, v)| (MsgValue::from(k), v))
            .collect(),
    );
    let mut payload = Vec::new();
    rmpv::encode::write_value(&mut payload, &map).unwrap();
    if length_prefixed {
        let mut framed = (payload.len() as u32).to_be_bytes().to_vec();
        framed.extend_from_slice(&payload);
        framed
    } else {
        payload
    }
}

fn build_zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
    let mut cursor = Cursor::new(Vec::new());
    {
        let mut writer = zip::ZipWriter::new(&mut cursor);
        let options = zip::write::SimpleFileOptions::default();
        for (name, bytes) in entries {
            writer.start_file(*name, options).unwrap();
            writer.write_all(bytes).unwrap();
        }
        writer.finish().unwrap();
    }
    cursor.into_inner()
}

// ============================================================================
// 1. IMAGING & CONDITIONING PREPROCESSING
// ============================================================================

#[test]
fn dimensions_round_ties_up_and_limit_samples_after_snapping() {
    assert_eq!(
        [0, 31, 64, 95, 96, 127].map(nearest_grid),
        [64, 64, 64, 64, 128, 128]
    );
    assert_eq!(
        validate_dimensions_and_samples(831, 1234, 4),
        Ok((832, 1216))
    );
    for (w, h, n) in [(512, 704, 8), (640, 640, 6), (640, 704, 4), (2048, 1536, 4)] {
        assert_eq!(validate_dimensions_and_samples(w, h, n), Ok((w, h)));
        assert!(validate_dimensions_and_samples(w, h, n + 1).is_err());
    }
    for (w, h, n) in [
        (0, 64, 1),
        (64, 64, 0),
        (2048, 1568, 1),
        (u32::MAX, u32::MAX, 1),
    ] {
        assert!(matches!(
            validate_dimensions_and_samples(w, h, n),
            Err(StudioError::Validation(_))
        ));
    }
}

#[test]
fn stealth_is_column_major_and_scrubbed_only_for_recognized_signatures() {
    for magic in [b"stealth_pngcomp", b"stealth_pnginfo", b"stealth_rgbinfo"] {
        let mut image = RgbaImage::from_pixel(17, 9, Rgba([1, 27, 0, 254]));
        for i in 0..120 {
            let bit = (magic[i / 8] >> (7 - i % 8)) & 1;
            image.get_pixel_mut(i as u32 / 9, i as u32 % 9)[3] |= bit;
        }
        image.get_pixel_mut(16, 2)[3] = 1;
        image.get_pixel_mut(16, 3)[3] = 129;
        let bytes = png(DynamicImage::ImageRgba8(image));
        let clean = clean_stealth_alpha(&bytes).unwrap().into_rgba8();
        let expected = magic != b"stealth_rgbinfo";
        assert_eq!(clean.get_pixel(16, 1)[3], if expected { 255 } else { 254 });
        assert_eq!(clean.get_pixel(16, 2)[3], if expected { 0 } else { 1 });
        assert_eq!(clean.get_pixel(16, 3).0, [1, 27, 0, 129]);
    }
    assert!(clean_stealth_alpha(b"broken").is_err());
}

#[test]
fn lanczos_matches_python_resample_pixel_digests() {
    // Independent fixtures from resample.py:lanczos on the byte pattern below.
    for (channels, w, h, x, y, expected) in [
        (
            3,
            47,
            33,
            13,
            16,
            "7fb0e29638e1539aa3cd2aa30b105ab2292c05772a31f7742e082f878bfce7db",
        ),
        (
            4,
            128,
            123,
            14,
            19,
            "a5c2122733f22c5b383459a44c6c0a5b362eeeacc573c9167b04a25d72d01740",
        ),
        (
            4,
            3,
            4,
            16,
            15,
            "1249cc40e9e5d33a6d2f8b74ab80e38981b1d7019e57f6757b3d72ef7a343fb7",
        ),
        (
            3,
            5,
            3,
            7,
            2,
            "fa82f59fc4108e4aa6b0a9db35ed45643ea29aa8ffb25966787301d9492b009f",
        ),
    ] {
        let pixels = (0..channels * w * h)
            .map(|i: u32| (i * 73 + 17 + (i / 4).pow(2)) as u8)
            .collect();
        let img = if channels == 3 {
            DynamicImage::ImageRgb8(RgbImage::from_raw(w, h, pixels).unwrap())
        } else {
            DynamicImage::ImageRgba8(RgbaImage::from_raw(w, h, pixels).unwrap())
        };
        let resized = lanczos3_resize(&img, x, y);
        assert_eq!(hex::encode(Sha256::digest(resized.as_bytes())), expected);
    }
    let opaque = DynamicImage::ImageRgba8(RgbaImage::from_pixel(3, 2, Rgba([0, 1, 2, 255])));
    assert!(lanczos3_resize(&opaque, 6, 4).as_rgb8().is_some());
}

#[test]
fn v5_uses_all_97_ordered_buckets_and_a_center_crop() {
    assert_eq!(V5_REFERENCE_BUCKETS.len(), 97);
    assert_eq!(V5_REFERENCE_BUCKETS[0], (256, 4096));
    assert_eq!(V5_REFERENCE_BUCKETS[48], (1024, 1024));
    assert_eq!(V5_REFERENCE_BUCKETS[96], (4096, 256));
    let mut last = 0.0;
    for (w, h) in V5_REFERENCE_BUCKETS {
        assert_eq!(reference_bucket(w, h), (w, h));
        assert!(w as f64 / h as f64 > last);
        last = w as f64 / h as f64;
    }
    let stripes = RgbaImage::from_fn(32, 1, |x, _| {
        if (7..25).contains(&x) {
            Rgba([240, 0, 0, 128])
        } else {
            Rgba([0, 0, 255, 255])
        }
    });
    let (bytes, w, h) =
        prepare_v5_precise_reference(&png(DynamicImage::ImageRgba8(stripes))).unwrap();
    assert_eq!((w, h), (4096, 256));
    let image = image::load_from_memory(&bytes).unwrap().into_rgb8();
    assert_eq!(image.dimensions(), (w, h));
    assert_eq!(image.get_pixel(w / 2, h / 2).0, [120, 0, 0]);
    assert!(image.get_pixel(0, 0)[2] < 32 && image.get_pixel(w - 1, 0)[2] < 32);
}

#[test]
fn v45_canvases_fit_with_opaque_black_margins() {
    for ((x, y), (cw, ch)) in [
        ((2, 4), (1024, 1536)),
        ((4, 2), (1536, 1024)),
        ((5, 6), (1472, 1472)),
    ] {
        let (bytes, w, h) =
            prepare_v45_precise_reference(&solid(x, y, [255, 128, 0, 128])).unwrap();
        assert_eq!((w, h), (cw, ch));
        let img = image::load_from_memory(&bytes).unwrap().into_rgba8();
        assert_eq!(img.dimensions(), (cw, ch));
        assert_eq!(img.get_pixel(0, 0).0, [0, 0, 0, 255]);
        assert_eq!(img.get_pixel(w / 2, h / 2).0, [128, 64, 0, 255]);
    }
}

#[test]
fn prepare_img2img_scrubs_stealth_snaps_grid_and_flattens_alpha_on_v45_wire() {
    let mut stealth = RgbaImage::from_pixel(64, 64, Rgba([0, 200, 100, 1]));
    let magic = b"stealth_pngcomp";
    for i in 0..120 {
        let bit = (magic[i / 8] >> (7 - i % 8)) & 1;
        stealth.get_pixel_mut(i as u32 / 64, i as u32 % 64)[3] = if bit == 1 { 1 } else { 0 };
    }
    let raw = png(DynamicImage::ImageRgba8(stealth));
    let prepared = prepare_img2img_image(&raw, 127, 193).unwrap();
    let decoded = image::load_from_memory(&prepared).unwrap().into_rgba8();
    assert_eq!(decoded.dimensions(), (128, 192));
    // Alpha 1 was scrubbed to 0 across the entire stealth image.
    assert!(decoded.pixels().all(|p| p[3] == 0));

    // On V4.5 wire compilation, semi-transparent Img2Img inputs composite onto white (#FFFFFF).
    let semi_b64 = format!(
        "data:image/png;base64,{}",
        solid_b64(64, 64, [200, 100, 0, 128])
    );
    let recipe = GenerationRecipe {
        model: ModelId::V45Full,
        width: 64,
        height: 64,
        seed: Some(100),
        img2img: Some(Img2Img {
            image_base64: semi_b64,
            strength: 0.7,
            noise: 0.1,
        }),
        ..Default::default()
    };
    let compiled = compile_generation_request(&recipe).unwrap();
    assert_eq!(compiled.request["action"], "img2img");
    assert_eq!(compiled.request["parameters"]["extra_noise_seed"], 99);
    assert_eq!(compiled.request["parameters"]["color_correct"], false);
    let wire_png = STANDARD
        .decode(compiled.request["parameters"]["image"].as_str().unwrap())
        .unwrap();
    let wire_rgb = image::load_from_memory(&wire_png).unwrap().into_rgb8();
    // (200*128 + 255*127 + 127)/255 = 227, (100*128 + 255*127 + 127)/255 = 177, (0 + 255*127 + 127)/255 = 127
    assert_eq!(wire_rgb.get_pixel(0, 0).0, [227, 177, 127]);

    // Seed 0 saturates extra_noise_seed to 0 rather than underflowing.
    let zero_seed = GenerationRecipe {
        seed: Some(0),
        ..recipe
    };
    let zero_compiled = compile_generation_request(&zero_seed).unwrap();
    assert_eq!(zero_compiled.request["parameters"]["extra_noise_seed"], 0);
}

// ============================================================================
// 2. PROTOCOL COMPILATION & V5 / V4.5 PROMPT PARITY
// ============================================================================

#[test]
fn inline_choice_groups_expand_deterministically_and_preserve_unclosed_delimiters() {
    let mut rng_a = StdRng::seed_from_u64(42);
    let mut rng_b = StdRng::seed_from_u64(42);
    let template = "||smile|grin|laugh||, ||red|blue|| eyes, ||unclosed | tail";
    let first = expand_inline_choices(template, &mut rng_a);
    let second = expand_inline_choices(template, &mut rng_b);
    assert_eq!(first, second);
    assert!(first.ends_with(", ||unclosed | tail"));
    assert!(!first.starts_with("||"));

    // Verify different RNG seeds explore multiple branches.
    let seen: std::collections::HashSet<String> = (0..32)
        .map(|s| expand_inline_choices("||alpha|beta|gamma||", &mut StdRng::seed_from_u64(s)))
        .collect();
    assert_eq!(
        seen,
        ["alpha", "beta", "gamma"]
            .into_iter()
            .map(String::from)
            .collect()
    );
}

#[test]
fn v5_medium_enforces_fixed_settings_and_auto_promotes_to_high_on_precise_reference() {
    let mut rng = StdRng::seed_from_u64(7);
    let medium_recipe = GenerationRecipe {
        model: ModelId::V5Full,
        effort: EffortMode::Medium,
        prompt: "silver hair".into(),
        negative_prompt: "custom negative".into(),
        steps: 14,
        scale: 4.0,
        cfg_rescale: 0.4,
        sampler: "k_dpmpp_2m".into(),
        uc_preset: UcPreset::Heavy,
        characters: vec![char_prompt("1girl, blue dress", "bad hands", None, true)],
        // Disabled precise reference must NOT trigger promotion.
        precise_references: vec![precise_ref(
            PreciseRefType::Character,
            1.0,
            1.0,
            false,
            false,
        )],
        ..Default::default()
    };

    let compiled_med = compile_generation_request_with_rng(&medium_recipe, &mut rng).unwrap();
    assert_eq!(compiled_med.effective_model, ModelId::V5FullMedium);
    assert_eq!(compiled_med.request["model"], "nai-diffusion-5-full-medium");
    assert_eq!(compiled_med.request["parameters"]["steps"], 14);
    assert_eq!(
        compiled_med.request["parameters"]["sampler"],
        "k_euler_ancestral"
    );
    assert_eq!(compiled_med.request["parameters"]["ucPresetId"], "none");
    assert_eq!(compiled_med.request["parameters"]["tag_hint_uc_preset"], 0);
    assert_eq!(compiled_med.request["parameters"]["uc"], "");
    assert!(compiled_med.request["parameters"]
        .get("negative_prompt")
        .is_none());
    assert!(compiled_med.request["parameters"]
        .get("cfg_rescale")
        .is_none());
    assert_eq!(compiled_med.resolved.negative_prompt, "");
    assert_eq!(compiled_med.resolved.characters[0].uc, "");
    assert!(compiled_med
        .warnings
        .iter()
        .any(|w| w.contains("ignores custom negative")));

    // Enabling a Precise Reference promotes V5 Medium -> V5 Full High Effort and restores 14 -> 28 steps.
    let mut promoted_from_14 = medium_recipe.clone();
    promoted_from_14.precise_references[0].enabled = true;
    let compiled_high = compile_generation_request_with_rng(&promoted_from_14, &mut rng).unwrap();
    assert_eq!(compiled_high.effective_model, ModelId::V5Full);
    assert_eq!(compiled_high.request["model"], "nai-diffusion-5-full");
    assert_eq!(compiled_high.request["parameters"]["steps"], 28);
    assert_eq!(compiled_high.request["parameters"]["sampler"], "k_dpmpp_2m");
    assert_eq!(compiled_high.request["parameters"]["cfg_rescale"], 0.4);
    assert_eq!(compiled_high.request["parameters"]["ucPresetId"], "heavy");
    assert!(compiled_high
        .resolved
        .negative_prompt
        .starts_with("nsfw, lowres, "));
    assert!(compiled_high
        .resolved
        .negative_prompt
        .ends_with(", custom negative"));
    assert_eq!(compiled_high.resolved.characters[0].uc, "bad hands");
    assert!(compiled_high
        .warnings
        .iter()
        .any(|w| w.contains("High Effort")));

    // If recipe.steps != 14 (e.g. 23), auto-promotion preserves recipe.steps.
    let mut promoted_from_23 = promoted_from_14;
    promoted_from_23.model = ModelId::V5FullMedium;
    promoted_from_23.steps = 23;
    let compiled_23 = compile_generation_request_with_rng(&promoted_from_23, &mut rng).unwrap();
    assert_eq!(compiled_23.effective_model, ModelId::V5Full);
    assert_eq!(compiled_23.request["parameters"]["steps"], 23);
}

#[test]
fn prompt_rules_cover_furry_transparent_quality_uc_nsfw_and_v5_auto_text() {
    let mut rng = StdRng::seed_from_u64(99);

    // 1. V5 Full High with furry_mode, transparent, Light quality tags, Human UC, and quoted text.
    let v5_recipe = GenerationRecipe {
        model: ModelId::V5Full,
        effort: EffortMode::High,
        prompt: "wolf girl, don't blink, \"Welcome home\" | second segment \"ignored\"".into(),
        negative_prompt: "extra tail|blur".into(),
        quality_tags: QualityTags::Light,
        uc_preset: UcPreset::Human,
        furry_mode: true,
        transparent: true,
        straight_alpha: false,
        auto_text: true,
        use_coords: true,
        characters: vec![
            // Placed lower on canvas (y = 0.8) -> read second
            char_prompt("1boy, 'Good evening'", "", Some((0.2, 0.8)), true),
            // Placed higher on canvas (y = 0.1) -> read first
            char_prompt("1girl, 「Hello there」", "", Some((0.7, 0.1)), true),
        ],
        ..Default::default()
    };
    let v5 = compile_generation_request_with_rng(&v5_recipe, &mut rng).unwrap();
    assert_eq!(
        v5.resolved.prompt,
        "fur dataset, wolf girl, don't blink, \"Welcome home\" , transparent background, \
         very aesthetic, amazing quality, no text, teXt: Welcome home\n\nHello there\n\nGood evening| second segment \"ignored\""
    );
    assert_eq!(
        v5.request["parameters"]["tag_hint_transparent_background"],
        true
    );
    assert_eq!(v5.request["parameters"]["straight_alpha"], false);
    assert_eq!(v5.request["parameters"]["tag_hint_qt"], 3);
    assert_eq!(v5.request["parameters"]["ucPresetId"], "humanFocus");
    assert_eq!(v5.request["parameters"]["tag_hint_uc_preset"], 4);
    assert!(v5.resolved.negative_prompt.starts_with("nsfw, lowres, "));
    assert!(v5
        .resolved
        .negative_prompt
        .contains("@_@, mismatched pupils, glowing eyes, bad anatomy, extra tail|blur"));

    // 2. CJK-dominant quotes reverse within each prompt group; explicit `text:` suppresses `teXt:`.
    let cjk_recipe = GenerationRecipe {
        model: ModelId::V5Curated,
        effort: EffortMode::High,
        prompt: "「一番」、「二番」".into(),
        quality_tags: QualityTags::Standard,
        uc_preset: UcPreset::Heavy,
        auto_text: true,
        ..Default::default()
    };
    let cjk = compile_generation_request_with_rng(&cjk_recipe, &mut rng).unwrap();
    assert!(cjk.resolved.prompt.ends_with(", teXt: 二番\n\n一番"));
    // Curated models NEVER prepend `nsfw, ` to negative_prompt.
    assert!(!cjk.resolved.negative_prompt.starts_with("nsfw, "));

    let explicit_text = GenerationRecipe {
        prompt: "poster, TEXT: OPEN, \"quoted\", text: NOW".into(),
        ..cjk_recipe
    };
    let explicit = compile_generation_request_with_rng(&explicit_text, &mut rng).unwrap();
    assert_eq!(
        explicit.resolved.prompt,
        "poster,, very aesthetic, masterpiece, no text TEXT: OPEN, \"quoted\", TEXT: NOW"
    );
    assert!(!explicit.resolved.prompt.contains("teXt:"));

    // 3. Explicit rating/nsfw tags suppress `nsfw, ` on non-Curated models; negative_verbatim sends raw UC.
    let rated_recipe = GenerationRecipe {
        model: ModelId::V45Full,
        prompt: "1girl, rating:general, sunset".into(),
        negative_prompt: "hat".into(),
        quality_tags: QualityTags::Light, // V4.5 Light falls back to Standard
        uc_preset: UcPreset::Furry,
        ..Default::default()
    };
    let rated = compile_generation_request_with_rng(&rated_recipe, &mut rng).unwrap();
    assert_eq!(rated.request["parameters"]["qualityPresetId"], "standard");
    assert!(!rated.resolved.negative_prompt.starts_with("nsfw, "));
    assert!(rated
        .resolved
        .negative_prompt
        .starts_with("{worst quality}"));

    let verbatim_recipe = GenerationRecipe {
        negative_verbatim: true,
        ..rated_recipe
    };
    let verbatim = compile_generation_request_with_rng(&verbatim_recipe, &mut rng).unwrap();
    assert_eq!(verbatim.resolved.negative_prompt, "hat");
    assert!(verbatim.request["parameters"]
        .get("tag_hint_uc_preset")
        .is_none());

    // 4. V4.5 Curated quality tags include `-0.8::feet::, rating:general` and Furry UC falls back to Heavy.
    let v45_curated = GenerationRecipe {
        model: ModelId::V45Curated,
        prompt: "meadow".into(),
        uc_preset: UcPreset::Furry,
        ..Default::default()
    };
    let compiled_v45c = compile_generation_request_with_rng(&v45_curated, &mut rng).unwrap();
    assert_eq!(
        compiled_v45c.resolved.prompt,
        "meadow, very aesthetic, masterpiece, no text, -0.8::feet::, rating:general"
    );
    assert_eq!(compiled_v45c.request["parameters"]["ucPresetId"], "heavy");
    assert!(compiled_v45c
        .resolved
        .negative_prompt
        .starts_with("blurry, lowres, upscaled"));
}

#[test]
fn character_limits_freeform_v5_coords_snapped_v45_grid_and_empty_slot_preservation() {
    let mut rng = StdRng::seed_from_u64(12);

    // V5: 32 enabled characters allowed (+ disabled ones ignored), exact freeform coordinates preserved.
    let mut v5_chars: Vec<CharacterPrompt> = (0..32)
        .map(|i| {
            let t = f64::from(i) / 31.0;
            char_prompt(
                &format!("1girl, 1girl_dup, char_{i}"),
                "bad anatomy",
                Some((t, 1.0 - t)),
                true,
            )
        })
        .collect();
    v5_chars.push(char_prompt("disabled extra", "", Some((0.5, 0.5)), false));

    let v5_recipe = GenerationRecipe {
        model: ModelId::V5Full,
        effort: EffortMode::High,
        prompt: "1girl in base stays 1girl".into(),
        use_coords: true,
        characters: v5_chars,
        ..Default::default()
    };
    let v5 = compile_generation_request_with_rng(&v5_recipe, &mut rng).unwrap();
    assert!(v5.resolved.prompt.starts_with("1girl in base stays 1girl,"));
    let v5_captions = v5.request["parameters"]["v4_prompt"]["caption"]["char_captions"]
        .as_array()
        .unwrap();
    assert_eq!(v5_captions.len(), 32);
    // Only the first `1girl` in each character prompt becomes `girl`.
    assert_eq!(v5_captions[0]["char_caption"], "girl, 1girl_dup, char_0");
    assert_eq!(v5_captions[0]["centers"][0], json!({"x": 0, "y": 1}));
    let expected_x = 1.0 / 31.0;
    assert!((v5_captions[1]["centers"][0]["x"].as_f64().unwrap() - expected_x).abs() < 1e-12);

    // 33rd enabled character on V5 is rejected.
    let mut v5_too_many = v5_recipe.clone();
    v5_too_many
        .characters
        .push(char_prompt("extra", "", Some((0.2, 0.2)), true));
    assert!(matches!(
        compile_generation_request_with_rng(&v5_too_many, &mut rng),
        Err(StudioError::Validation(_))
    ));

    // V4.5: max 6 enabled characters; empty-prompt character reserves slot (0.5, 0.5) before being dropped,
    // and authored coords stay unsnapped in `characterPrompts` while `char_captions` snap to 5x5 grid.
    let v45_recipe = GenerationRecipe {
        model: ModelId::V45Full,
        prompt: "duel".into(),
        use_coords: false,
        characters: vec![
            char_prompt("", "", None, true), // occupies (0.5, 0.5) then dropped
            char_prompt("1boy, knight", "helmet", None, true), // gets next default slot (0.3, 0.5)
            char_prompt("1girl, mage", "staff", Some((0.24, 0.83)), true), // snaps to (0.3, 0.9)
            char_prompt("archer", "", Some((0.0, 1.0)), true), // snaps to (0.1, 0.9)
            char_prompt("healer", "", Some((0.55, 0.41)), true), // snaps to (0.5, 0.5)
            char_prompt("bard", "", Some((0.79, 0.19)), true), // snaps to (0.7, 0.1)
        ],
        ..Default::default()
    };
    let v45 = compile_generation_request_with_rng(&v45_recipe, &mut rng).unwrap();
    assert!(v45
        .warnings
        .iter()
        .any(|w| w.contains("Character 1 has an empty prompt")));
    let pos_caps = v45.request["parameters"]["v4_prompt"]["caption"]["char_captions"]
        .as_array()
        .unwrap();
    let neg_caps = v45.request["parameters"]["v4_negative_prompt"]["caption"]["char_captions"]
        .as_array()
        .unwrap();
    let authored = v45.request["parameters"]["characterPrompts"]
        .as_array()
        .unwrap();
    assert_eq!(pos_caps.len(), 5);
    assert_eq!(pos_caps[0]["char_caption"], "boy, knight");
    assert_eq!(pos_caps[0]["centers"][0], json!({"x": 0.3, "y": 0.5}));
    // Mage: snapped in char_captions & v4_negative_prompt, unsnapped in characterPrompts!
    assert_eq!(pos_caps[1]["char_caption"], "girl, mage");
    assert_eq!(pos_caps[1]["centers"][0], json!({"x": 0.3, "y": 0.9}));
    assert_eq!(neg_caps[1]["centers"][0], json!({"x": 0.3, "y": 0.9}));
    assert_eq!(authored[1]["center"], json!({"x": 0.24, "y": 0.83}));
    assert_eq!(pos_caps[2]["centers"][0], json!({"x": 0.1, "y": 0.9}));
    assert_eq!(authored[2]["center"], json!({"x": 0, "y": 1}));

    // 7th enabled character on V4.5 is rejected.
    let mut v45_too_many = v45_recipe;
    v45_too_many
        .characters
        .push(char_prompt("seventh", "", None, true));
    assert!(matches!(
        compile_generation_request_with_rng(&v45_too_many, &mut rng),
        Err(StudioError::Validation(_))
    ));
}

#[test]
fn precise_references_vibes_whole_numbers_and_parameter_key_order_match_official_wire() {
    let mut rng = StdRng::seed_from_u64(5);

    // 1. V5 Precise References: outfit & prefer_same_outfit descriptions, secondary_strength = 0, Vibes suspended.
    let v5_refs = GenerationRecipe {
        model: ModelId::V5Full,
        effort: EffortMode::High,
        prompt: "studio portrait".into(),
        scale: 5.0,
        cfg_rescale: 0.0,
        seed: Some(12345),
        noise_schedule: "exponential".into(), // V5 forces karras at tail with warning
        precise_references: vec![
            precise_ref(PreciseRefType::Character, 1.0, 0.7, true, true),
            precise_ref(PreciseRefType::CharacterAndStyle, 0.8, 1.0, true, true),
            precise_ref(PreciseRefType::Outfit, 1.0, 1.0, false, true),
            precise_ref(PreciseRefType::Style, 0.5, 1.0, true, true),
        ],
        vibes: vec![make_vibe(
            "v1",
            None,
            0.7,
            0.6,
            Some((ModelId::V45Full, "enc-1")),
        )],
        ..Default::default()
    };
    let v5 = compile_generation_request_with_rng(&v5_refs, &mut rng).unwrap();
    let p_v5 = &v5.request["parameters"];
    assert!(p_v5.get("reference_image_multiple").is_none());
    let descs: Vec<&str> = p_v5["director_reference_descriptions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|d| d["caption"]["base_caption"].as_str().unwrap())
        .collect();
    assert_eq!(
        descs,
        vec![
            "character, prefer_same_outfit",
            "character&style, prefer_same_outfit",
            "outfit",
            "style"
        ]
    );
    assert_eq!(
        p_v5["director_reference_information_extracted"],
        json!([1, 1, 1, 1])
    );
    assert_eq!(
        p_v5["director_reference_strength_values"],
        json!([1, 0.8, 1, 0.5])
    );
    assert_eq!(
        p_v5["director_reference_secondary_strength_values"],
        json!([0, 0, 0, 0])
    );

    // Whole-number JSON check & V5 tail key ordering (`noise_schedule` right before `image_format`).
    let serialized_v5 = serde_json::to_string(&v5.request).unwrap();
    assert!(serialized_v5.contains("\"scale\":5,"));
    assert!(serialized_v5.contains("\"cfg_rescale\":0,"));
    assert!(serialized_v5.contains("\"controlnet_strength\":1,"));
    assert!(serialized_v5.contains("\"director_reference_secondary_strength_values\":[0,0,0,0]"));
    assert!(!serialized_v5.contains(":5.0"));
    assert!(!serialized_v5.contains(":0.0"));
    assert!(!serialized_v5.contains(":1.0"));
    let v5_keys: Vec<&str> = p_v5
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    assert_eq!(
        &v5_keys[v5_keys.len() - 2..],
        &["noise_schedule", "image_format"]
    );

    // 2. V4.5 Precise References: strips outfit/prefer_same_outfit with warning and sets secondary = 1 - fidelity.
    let v45_refs = GenerationRecipe {
        model: ModelId::V45Full,
        prompt: "portrait".into(),
        sampler: "ddim".into(), // retired sampler maps to k_euler_ancestral
        variety_plus: true,
        width: 832,
        height: 1216,
        precise_references: vec![
            precise_ref(PreciseRefType::Character, 1.0, 0.75, true, true),
            precise_ref(PreciseRefType::Outfit, 0.6, 1.0, false, true),
        ],
        vibes: vec![make_vibe(
            "v1",
            None,
            0.7,
            0.6,
            Some((ModelId::V45Full, "enc-1")),
        )],
        ..Default::default()
    };
    let v45 = compile_generation_request_with_rng(&v45_refs, &mut rng).unwrap();
    let p_v45 = &v45.request["parameters"];
    assert_eq!(p_v45["sampler"], "k_euler_ancestral");
    assert_eq!(p_v45["skip_cfg_above_sigma"], json!(58));
    assert!(p_v45.get("reference_image_multiple").is_none());
    assert!(v45.warnings.iter().any(|w| w.contains("outfit")));
    assert!(v45.warnings.iter().any(|w| w.contains("Vibes")));
    let v45_descs: Vec<&str> = p_v45["director_reference_descriptions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|d| d["caption"]["base_caption"].as_str().unwrap())
        .collect();
    assert_eq!(v45_descs, vec!["character", "character"]);
    assert_eq!(
        p_v45["director_reference_secondary_strength_values"],
        json!([0.25, 0])
    );
    // On V4.5, `noise_schedule` sits right after `cfg_rescale` and before `legacy_v3_extend`.
    let v45_keys: Vec<&str> = p_v45
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    let cfg_pos = v45_keys.iter().position(|&k| k == "cfg_rescale").unwrap();
    assert_eq!(
        &v45_keys[cfg_pos..cfg_pos + 3],
        &["cfg_rescale", "noise_schedule", "legacy_v3_extend"]
    );

    // 3. V4.5 Vibes: strength normalization by sum(|s|) when len >= 2 and sum(|s|) > 1.0.
    let v45_vibes = GenerationRecipe {
        model: ModelId::V45Full,
        sampler: "k_dpmpp_2m".into(),
        noise_schedule: String::new(), // k_dpmpp_2m defaults to exponential
        normalize_reference_strength_multiple: true,
        vibes: vec![
            make_vibe("v1", None, 0.7, 1.2, Some((ModelId::V45Full, "enc-a"))),
            make_vibe("v2", None, 0.7, -0.8, Some((ModelId::V45Full, "enc-b"))),
        ],
        ..Default::default()
    };
    let compiled_vibes = compile_generation_request_with_rng(&v45_vibes, &mut rng).unwrap();
    let p_vibes = &compiled_vibes.request["parameters"];
    assert_eq!(p_vibes["noise_schedule"], "exponential");
    assert_eq!(
        p_vibes["reference_image_multiple"],
        json!(["enc-a", "enc-b"])
    );
    assert_eq!(p_vibes["reference_strength_multiple"], json!([0.6, -0.4]));
}

// ============================================================================
// 3. STREAMING MESSAGEPACK, ZIP FALLBACK & HTTP LOOPBACK TRANSPORT
// ============================================================================

#[test]
fn msgpack_stream_decodes_prefixed_unprefixed_and_chunked_frames_and_validates_png() {
    let preview_bytes = solid(8, 8, [10, 20, 30, 255]);
    let final_0 = solid(64, 64, [100, 150, 200, 255]);
    let final_1 = solid(64, 64, [200, 50, 10, 255]);

    // Mix 4-byte length-prefixed and unprefixed concatenated MessagePack map frames, with out-of-order samp_ix.
    let mut stream = Vec::new();
    stream.extend_from_slice(&encode_msgpack_map(
        vec![
            ("event_type", MsgValue::from("intermediate")),
            ("step_ix", MsgValue::from(3u64)),
            ("image", MsgValue::Binary(preview_bytes.clone())),
        ],
        true,
    ));
    stream.extend_from_slice(&encode_msgpack_map(
        vec![
            ("event_type", MsgValue::from("final")),
            ("samp_ix", MsgValue::from(1u64)),
            ("image", MsgValue::Binary(final_1.clone())),
        ],
        false,
    ));
    stream.extend_from_slice(&encode_msgpack_map(
        vec![
            ("event_type", MsgValue::from("final")),
            ("samp_ix", MsgValue::from(0u64)),
            ("image", MsgValue::Binary(final_0.clone())),
        ],
        true,
    ));

    // Also verify rmp_serde struct-encoded frames (base64 image string) decode seamlessly.
    #[derive(serde::Serialize)]
    struct SerdePreviewFrame<'a> {
        event_type: &'a str,
        step: u32,
        total_steps: u32,
        image_base64: String,
    }
    let serde_preview = rmp_serde::to_vec_named(&SerdePreviewFrame {
        event_type: "preview",
        step: 1,
        total_steps: 14,
        image_base64: STANDARD.encode(&preview_bytes),
    })
    .unwrap();
    let mut serde_stream = serde_preview;
    serde_stream.extend_from_slice(&encode_msgpack_map(
        vec![
            ("event_type", MsgValue::from("final")),
            ("image", MsgValue::Binary(final_0.clone())),
        ],
        false,
    ));
    let seen_serde = Arc::new(Mutex::new(Vec::<DenoisingFrame>::new()));
    let cb_serde: PreviewCallback = {
        let seen = Arc::clone(&seen_serde);
        Arc::new(move |frame| seen.lock().push(frame))
    };
    assert_eq!(
        decode_msgpack_stream(&serde_stream, &cb_serde).unwrap(),
        vec![final_0.clone()]
    );
    assert_eq!(seen_serde.lock().len(), 1);
    assert_eq!(seen_serde.lock()[0].step, 1);
    let seen_oneshot = Arc::new(Mutex::new(Vec::<DenoisingFrame>::new()));
    let cb_oneshot: PreviewCallback = {
        let seen = Arc::clone(&seen_oneshot);
        Arc::new(move |frame| seen.lock().push(frame))
    };
    let images = decode_msgpack_stream(&stream, &cb_oneshot).unwrap();
    assert_eq!(images, vec![final_0.clone(), final_1.clone()]);
    assert_eq!(seen_oneshot.lock().len(), 1);
    assert_eq!(seen_oneshot.lock()[0].step, 3);
    assert_eq!(
        seen_oneshot.lock()[0].image_base64,
        STANDARD.encode(&preview_bytes)
    );

    // 2. Incremental 3-byte chunked decode inheriting total_steps = 14.
    let seen_chunked = Arc::new(Mutex::new(Vec::<DenoisingFrame>::new()));
    let cb_chunked: PreviewCallback = {
        let seen = Arc::clone(&seen_chunked);
        Arc::new(move |frame| seen.lock().push(frame))
    };
    let mut decoder = MsgpackStreamDecoder::with_total_steps(14);
    for chunk in stream.chunks(3) {
        decoder.feed(chunk, &cb_chunked).unwrap();
    }
    assert_eq!(decoder.finish().unwrap(), vec![final_0, final_1]);
    assert_eq!(
        seen_chunked.lock().as_slice(),
        &[DenoisingFrame {
            step: 3,
            total_steps: 14,
            image_base64: STANDARD.encode(&preview_bytes),
        }]
    );

    // 3. Invalid PNG signature in final frame & error event frames fail with Protocol error.
    let bad_final = encode_msgpack_map(
        vec![
            ("event_type", MsgValue::from("final")),
            ("image", MsgValue::Binary(b"not-a-png".to_vec())),
        ],
        false,
    );
    assert!(matches!(
        decode_msgpack_stream(&bad_final, &cb_oneshot),
        Err(StudioError::Protocol(_))
    ));
    let err_event = encode_msgpack_map(
        vec![
            ("event_type", MsgValue::from("error")),
            ("message", MsgValue::from("internal failure")),
        ],
        true,
    );
    assert!(matches!(
        decode_msgpack_stream(&err_event, &cb_oneshot),
        Err(StudioError::Protocol(_))
    ));
}

#[test]
fn zip_response_extracts_ordered_png_entries_and_rejects_corrupt_archives() {
    let img_a = solid(64, 64, [12, 34, 56, 255]);
    let img_b = solid(64, 64, [78, 90, 12, 255]);
    let zip_bytes = build_zip(&[
        ("readme.txt", b"ignored metadata"),
        ("image_0.png", &img_a),
        ("image_1.PNG", &img_b),
    ]);
    let unpacked = decode_zip_response(&zip_bytes).unwrap();
    assert_eq!(unpacked, vec![img_a, img_b]);

    let empty_zip = build_zip(&[("notes.txt", b"no pngs")]);
    assert!(matches!(
        decode_zip_response(&empty_zip),
        Err(StudioError::Protocol(_))
    ));
    let damaged_png_zip = build_zip(&[("image_0.png", b"\x89PNG\r\n\x1a\ntruncated")]);
    assert!(matches!(
        decode_zip_response(&damaged_png_zip),
        Err(StudioError::Protocol(_))
    ));
}

#[tokio::test]
async fn http_transport_streams_msgpack_and_falls_back_to_zip_on_404() {
    let id = generate_correlation_id();
    assert_eq!(id.len(), 6);
    assert!(id.chars().all(|c| c.is_ascii_alphanumeric()));

    let preview_img = solid(8, 8, [1, 2, 3, 255]);
    let final_img = solid(64, 64, [40, 80, 120, 255]);
    let zip_payload = build_zip(&[("image_0.png", &final_img)]);

    let mut msgpack_payload = encode_msgpack_map(
        vec![
            ("event_type", MsgValue::from("intermediate")),
            ("step_ix", MsgValue::from(7u64)),
            ("image", MsgValue::Binary(preview_img.clone())),
        ],
        true,
    );
    msgpack_payload.extend_from_slice(&encode_msgpack_map(
        vec![
            ("event_type", MsgValue::from("final")),
            ("samp_ix", MsgValue::from(0u64)),
            ("image", MsgValue::Binary(final_img.clone())),
        ],
        true,
    ));

    // Spin up a local loopback HTTP server handling:
    // 1st connection: /generate-image-stream -> 200 OK chunked msgpack
    // 2nd connection: /generate-image-stream -> 404 Not Found (triggers automatic fallback)
    // 3rd connection: /generate-image        -> 200 OK ZIP (verifying `"stream"` was stripped!)
    // 4th connection: /generate-image-stream -> 402 Payment Required -> InsufficientAnlas
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let recorded = Arc::new(Mutex::new(Vec::<(String, Value)>::new()));
    let recorded_srv = Arc::clone(&recorded);
    let server = tokio::spawn(async move {
        let responses: Vec<(u16, &str, Vec<u8>)> = vec![
            (200, "application/x-msgpack", msgpack_payload),
            (404, "text/plain", b"not found".to_vec()),
            (200, "application/zip", zip_payload),
            (402, "application/json", b"{}".to_vec()),
        ];
        for (status, content_type, body) in responses {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buf = Vec::new();
            let mut header_end = None;
            while header_end.is_none() {
                let mut chunk = [0u8; 4096];
                let n = socket.read(&mut chunk).await.unwrap();
                if n == 0 {
                    break;
                }
                buf.extend_from_slice(&chunk[..n]);
                header_end = buf.windows(4).position(|w| w == b"\r\n\r\n").map(|p| p + 4);
            }
            let split = header_end.unwrap();
            let headers = String::from_utf8_lossy(&buf[..split]).into_owned();
            let first_line = headers.lines().next().unwrap().to_owned();
            assert!(headers.to_ascii_lowercase().contains(&format!(
                "authorization: bearer {}",
                VALID_TOKEN.to_ascii_lowercase()
            )));
            assert!(headers.to_ascii_lowercase().contains("x-correlation-id:"));
            let content_len: usize = headers
                .lines()
                .find_map(|l| {
                    let (k, v) = l.split_once(':')?;
                    k.eq_ignore_ascii_case("content-length")
                        .then(|| v.trim().parse().ok())
                        .flatten()
                })
                .unwrap_or(0);
            while buf.len() < split + content_len {
                let mut chunk = [0u8; 4096];
                let n = socket.read(&mut chunk).await.unwrap();
                buf.extend_from_slice(&chunk[..n]);
            }
            let json_body: Value =
                serde_json::from_slice(&buf[split..split + content_len]).unwrap();
            recorded_srv.lock().push((first_line, json_body));

            let reason = match status {
                200 => "OK",
                402 => "Payment Required",
                404 => "Not Found",
                _ => "Error",
            };
            let head = format!(
                "HTTP/1.1 {status} {reason}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            socket.write_all(head.as_bytes()).await.unwrap();
            socket.write_all(&body).await.unwrap();
            socket.shutdown().await.unwrap();
        }
    });

    let client = reqwest::Client::new();
    let base_url = format!("http://{addr}");
    let compiled = compile_generation_request(&GenerationRecipe {
        seed: Some(777),
        ..Default::default()
    })
    .unwrap();

    // Run 1: Streaming MessagePack succeeds and emits preview with effective steps = 14.
    let frames = Arc::new(Mutex::new(Vec::new()));
    let cb: PreviewCallback = {
        let frames = Arc::clone(&frames);
        Arc::new(move |f| frames.lock().push(f))
    };
    let art_1 = send_generate_http_at(
        &base_url,
        &client,
        VALID_TOKEN,
        compiled.request.clone(),
        true,
        cb.clone(),
    )
    .await
    .unwrap();
    assert_eq!(art_1.images, vec![final_img.clone()]);
    assert_eq!(frames.lock().len(), 1);
    assert_eq!(frames.lock()[0].step, 7);
    assert_eq!(frames.lock()[0].total_steps, 14);

    // Run 2: Stream route returns 404 -> automatically falls back to /generate-image ZIP without `"stream"`.
    let art_2 = send_generate_http_at(
        &base_url,
        &client,
        VALID_TOKEN,
        compiled.request.clone(),
        true,
        cb.clone(),
    )
    .await
    .unwrap();
    assert_eq!(art_2.images, vec![final_img]);

    // Run 3: 402 maps to InsufficientAnlas.
    let err_402 =
        send_generate_http_at(&base_url, &client, VALID_TOKEN, compiled.request, true, cb)
            .await
            .unwrap_err();
    assert_eq!(err_402, StudioError::InsufficientAnlas);

    server.await.unwrap();
    let calls = recorded.lock();
    assert_eq!(calls.len(), 4);
    assert!(calls[0].0.starts_with("POST /generate-image-stream "));
    assert_eq!(calls[0].1["parameters"]["stream"], "msgpack");
    assert!(calls[1].0.starts_with("POST /generate-image-stream "));
    assert_eq!(calls[1].1["parameters"]["stream"], "msgpack");
    assert!(calls[2].0.starts_with("POST /generate-image "));
    assert!(calls[2].1["parameters"].get("stream").is_none());
}

// ============================================================================
// 4. ANLAS PRICING, SURCHARGES & GUARDRAIL CONFIRMATION VERIFICATION
// ============================================================================

#[test]
fn opus_uses_the_snapped_area_and_current_entitlement_at_quote_time() {
    let opus = opus_account(Some(true));
    let recipe = GenerationRecipe {
        effort: EffortMode::High,
        width: 1055, // rounds to 1024
        height: 1024,
        steps: 28,
        ..Default::default()
    };
    let cost = |recipe: &GenerationRecipe, account: &AccountState| {
        estimate_recipe_cost(recipe, Some(account))
            .unwrap()
            .total_anlas
    };
    assert_eq!(cost(&recipe, &opus), 0);
    for over in [
        GenerationRecipe {
            width: 1056,
            ..recipe.clone()
        },
        GenerationRecipe {
            steps: 29,
            ..recipe.clone()
        },
        GenerationRecipe {
            n_samples: 2,
            ..recipe.clone()
        },
    ] {
        assert!(cost(&over, &opus) > 0);
    }
    for invalid in [
        AccountState {
            stale: true,
            ..opus.clone()
        },
        AccountState {
            expires_at: None,
            ..opus.clone()
        },
        AccountState {
            tier: 2,
            ..opus.clone()
        },
        AccountState {
            expires_at: Some(1),
            account_type: Some(nai_studio::domain::AccountType::Named("unknown".into())),
            ..opus.clone()
        },
    ] {
        assert!(cost(&recipe, &invalid) > 0, "{invalid:?}");
    }
}

#[test]
fn pricing_applies_opus_usage_battery_and_conservative_surcharges() {
    // 1. Non-Opus / Missing account base pricing across V4.5, V5 High, V5 Medium, Img2Img, and >140 limit.
    let v45_std = GenerationRecipe {
        model: ModelId::V45Full,
        width: 832,
        height: 1216,
        steps: 28,
        ..Default::default()
    };
    let est_v45 = estimate_recipe_cost(&v45_std, None).unwrap();
    assert_eq!(est_v45.total_anlas, 20);
    assert_eq!(
        est_v45
            .line_items
            .iter()
            .map(|i| i.total_anlas)
            .sum::<u64>(),
        20
    );

    let v45_img2img = GenerationRecipe {
        img2img: Some(Img2Img {
            image_base64: solid_b64(64, 64, [0, 0, 0, 255]),
            strength: 0.5,
            noise: 0.0,
        }),
        ..v45_std.clone()
    };
    assert_eq!(
        estimate_recipe_cost(&v45_img2img, None)
            .unwrap()
            .total_anlas,
        10
    );

    // An active subscription waives ordinary text-to-image, not Img2Img.
    for (model, effort, expected) in [
        (ModelId::V45Full, EffortMode::High, 10),
        (ModelId::V5Full, EffortMode::High, 15),
        (ModelId::V5Full, EffortMode::Medium, 8),
    ] {
        let recipe = GenerationRecipe {
            model,
            effort,
            ..v45_img2img.clone()
        };
        let estimate = estimate_recipe_cost(&recipe, Some(&opus_account(Some(true)))).unwrap();
        assert_eq!(estimate.total_anlas, expected);
        assert!(estimate.allow_paid_spend_token.is_some());
        assert!(verify_guardrail_confirmation(true, &estimate, None).is_err());
    }
    // Minimum floor of 2 Anlas on tiny low-strength Img2Img.
    let tiny = GenerationRecipe {
        width: 64,
        height: 64,
        steps: 1,
        img2img: Some(Img2Img {
            image_base64: solid_b64(64, 64, [0, 0, 0, 255]),
            strength: 0.01,
            noise: 0.0,
        }),
        ..v45_std.clone()
    };
    assert_eq!(estimate_recipe_cost(&tiny, None).unwrap().total_anlas, 2);

    // V5 High Effort applies 1.5x multiplier (20 * 1.5 = 30 Anlas).
    let v5_high = GenerationRecipe {
        model: ModelId::V5Full,
        effort: EffortMode::High,
        width: 832,
        height: 1216,
        steps: 28,
        ..Default::default()
    };
    assert_eq!(
        estimate_recipe_cost(&v5_high, None).unwrap().total_anlas,
        30
    );

    // V5 Medium uses unrounded (AREA*px + STEP_AREA*px*23)/1.75 * 1.5 -> 11 Anlas at 768x1024 (pre-rounding would give 12!).
    let v5_med_768 = GenerationRecipe {
        model: ModelId::V5Full,
        effort: EffortMode::Medium,
        width: 768,
        height: 1024,
        steps: 28,
        ..Default::default()
    };
    assert_eq!(
        estimate_recipe_cost(&v5_med_768, None).unwrap().total_anlas,
        11
    );

    // Exceeding MAX_PER_SAMPLE (140): 2048x1536 @ 50 steps on V5 High = 150 -> Validation error.
    let over_limit = GenerationRecipe {
        width: 2048,
        height: 1536,
        steps: 50,
        ..v5_high.clone()
    };
    assert!(matches!(
        estimate_recipe_cost(&over_limit, None),
        Err(StudioError::Validation(_))
    ));

    // 2. Opus Free Window & V5 Usage Battery invariants.
    // Unexpired Opus with cancelled renewal (`is_opus: true, active: false`) is STILL free on V4.5!
    let mut cancelled_opus = opus_account(None);
    cancelled_opus.active = false;
    let free_v45 = estimate_recipe_cost(&v45_std, Some(&cancelled_opus)).unwrap();
    assert_eq!(free_v45.total_anlas, 0);
    assert_eq!(free_v45.allow_paid_spend_token, None);

    // V5 requires `usage_battery.available == Some(true)` for free Opus generation; None or Some(false) is billed!
    assert_eq!(
        estimate_recipe_cost(&v5_high, Some(&opus_account(Some(true))))
            .unwrap()
            .total_anlas,
        0
    );
    assert_eq!(
        estimate_recipe_cost(&v5_high, Some(&opus_account(Some(false))))
            .unwrap()
            .total_anlas,
        30
    );
    assert_eq!(
        estimate_recipe_cost(&v5_high, Some(&opus_account(None)))
            .unwrap()
            .total_anlas,
        30
    );

    // A multi-image request, unlike a batch of single-image requests, is not free.
    let over_steps = GenerationRecipe {
        steps: 29,
        ..v45_std.clone()
    };
    assert!(
        estimate_recipe_cost(&over_steps, Some(&opus_account(Some(true))))
            .unwrap()
            .total_anlas
            > 0
    );
    let multi_samples = GenerationRecipe {
        n_samples: 4,
        ..v45_std.clone()
    };
    // Budget for every image in the request.
    assert_eq!(
        estimate_recipe_cost(&multi_samples, Some(&opus_account(Some(true))))
            .unwrap()
            .total_anlas,
        80
    );

    // 3. Auto-promotion + Precise Reference surcharge (+5 Anlas per enabled ref * n_samples).
    let promoted_paid = GenerationRecipe {
        model: ModelId::V5Full,
        effort: EffortMode::Medium,
        width: 832,
        height: 1216,
        steps: 14, // auto-promoted to V5 Full High @ 28 steps (30 Anlas/sample when battery depleted)
        n_samples: 2,
        precise_references: vec![
            precise_ref(PreciseRefType::Character, 1.0, 1.0, true, true),
            precise_ref(PreciseRefType::Outfit, 1.0, 1.0, false, true),
            precise_ref(PreciseRefType::Style, 1.0, 1.0, false, false), // disabled -> not billed
        ],
        // Suspended V5 vibes -> not billed!
        vibes: (0..6)
            .map(|i| make_vibe(&format!("v{i}"), Some(format!("img-{i}")), 0.7, 0.5, None))
            .collect(),
        ..Default::default()
    };
    // Even with V5 battery available, budget for both samples and four references.
    let est_prom_avail =
        estimate_recipe_cost(&promoted_paid, Some(&opus_account(Some(true)))).unwrap();
    assert_eq!(est_prom_avail.total_anlas, 80);
    // With V5 battery depleted: 2 samples * 30 + 20 = 80 Anlas.
    let est_prom_depl =
        estimate_recipe_cost(&promoted_paid, Some(&opus_account(Some(false)))).unwrap();
    assert_eq!(est_prom_depl.total_anlas, 80);

    // 4. V4.5 Vibe surcharges (>4 slots = +2 each per image, uncached = +2 one-time deduplicated across batch).
    let shared_uncached = make_vibe("shared", Some("raw-b64-shared".into()), 0.7, 0.4, None);
    let cached_vibe = make_vibe(
        "cached-inline",
        Some("raw-b64-cached".into()),
        0.7,
        0.4,
        Some((ModelId::V45Full, "vec-1")),
    );
    let db_cached = make_vibe("db-hit", Some("raw-b64-db".into()), 0.7, 0.4, None);
    let v45_with_6_vibes = GenerationRecipe {
        vibes: vec![
            shared_uncached.clone(),
            cached_vibe.clone(),
            db_cached.clone(),
            make_vibe("c3", None, 0.7, 0.4, Some((ModelId::V45Full, "vec-3"))),
            make_vibe("c4", None, 0.7, 0.4, Some((ModelId::V45Full, "vec-4"))),
            make_vibe("u2", Some("raw-b64-u2".into()), 0.7, 0.4, None),
        ],
        ..v45_std
    };
    // Run a 2-recipe batch on Opus V4.5 where `db-hit` is already in SQLite cache:
    // - Base samples: 0 Anlas for both recipes (1 sample each within Opus window)
    // - Vibe slots > 4: (6 - 4) * 2 = 4 Anlas per recipe * 2 recipes = 8 Anlas
    // - Uncached Vibes: `shared` (paid once = 2) + `u2` (paid once = 2) = 4 Anlas (`db-hit` is cached!)
    // Total = 12 Anlas!
    let batch = [v45_with_6_vibes.clone(), v45_with_6_vibes];
    let batch_est =
        estimate_batch_cost_with_cache(&batch, Some(&opus_account(None)), |v, model, _| {
            Ok(v.id == "db-hit" && model == ModelId::V45Full)
        })
        .unwrap();
    assert_eq!(batch_est.total_anlas, 12);
    assert_eq!(
        batch_est
            .line_items
            .iter()
            .map(|i| i.total_anlas)
            .sum::<u64>(),
        batch_est.total_anlas
    );
}

#[test]
fn multi_image_quote_is_not_a_batch_of_opus_single_image_requests() {
    let account = opus_account(None);
    let mut recipe = GenerationRecipe {
        model: ModelId::V45Full,
        width: 832,
        height: 1216,
        steps: 28,
        n_samples: 2,
        vibes: (0..5)
            .map(|i| {
                make_vibe(
                    &format!("v{i}"),
                    None,
                    0.7,
                    0.4,
                    Some((ModelId::V45Full, "vec")),
                )
            })
            .collect(),
        ..Default::default()
    };
    let pair = estimate_recipe_cost(&recipe, Some(&account)).unwrap();
    assert_eq!(pair.total_anlas, 44); // 20×2 base + 2×2 excess Vibe slots
    assert_eq!(pair.line_items.len(), 2);
    assert!(pair.line_items.iter().all(|line| line.quantity == 2));
    recipe.n_samples = 1;
    let batch = estimate_batch_cost(&[recipe.clone(), recipe], Some(&account)).unwrap();
    assert_eq!(batch.total_anlas, 4);
}

#[test]
fn guardrail_confirmation_blocks_unconfirmed_paid_spend_and_binds_tokens_to_recipes() {
    let free_recipe = GenerationRecipe {
        model: ModelId::V45Full,
        width: 832,
        height: 1216,
        steps: 23,
        ..Default::default()
    };
    let free_est = estimate_recipe_cost(&free_recipe, Some(&opus_account(None))).unwrap();
    assert_eq!(free_est.total_anlas, 0);
    assert_eq!(free_est.allow_paid_spend_token, None);
    assert_eq!(verify_guardrail_confirmation(true, &free_est, None), Ok(()));

    let paid_a = GenerationRecipe {
        prompt: "astronaut".into(),
        ..free_recipe.clone()
    };
    let paid_b = GenerationRecipe {
        prompt: "deep sea diver".into(),
        ..free_recipe
    };
    let est_a = estimate_recipe_cost(&paid_a, None).unwrap();
    let est_a_repeat = estimate_recipe_cost(&paid_a, None).unwrap();
    let est_b = estimate_recipe_cost(&paid_b, None).unwrap();
    assert_eq!(est_a.total_anlas, 17);
    assert_eq!(est_b.total_anlas, 17);
    assert_eq!(
        est_a.allow_paid_spend_token,
        est_a_repeat.allow_paid_spend_token
    );
    // Distinct recipes with identical Anlas totals produce distinct confirmation tokens!
    assert_ne!(est_a.allow_paid_spend_token, est_b.allow_paid_spend_token);

    // Guardrail enabled: blocks None, empty, or mismatched recipe tokens with GuardrailConfirmationRequired.
    assert_eq!(
        verify_guardrail_confirmation(true, &est_a, None),
        Err(StudioError::GuardrailConfirmationRequired(est_a.clone()))
    );
    assert_eq!(
        verify_guardrail_confirmation(true, &est_a, Some("")),
        Err(StudioError::GuardrailConfirmationRequired(est_a.clone()))
    );
    assert_eq!(
        verify_guardrail_confirmation(true, &est_a, est_b.allow_paid_spend_token.as_deref()),
        Err(StudioError::GuardrailConfirmationRequired(est_a.clone()))
    );

    // Guardrail enabled + matching token succeeds; guardrail disabled allows None.
    assert_eq!(
        verify_guardrail_confirmation(true, &est_a, est_a.allow_paid_spend_token.as_deref()),
        Ok(())
    );
    assert_eq!(verify_guardrail_confirmation(false, &est_a, None), Ok(()));
}

#[tokio::test]
async fn vibe_batch_quotes_follow_sqlite_and_the_number_of_encode_requests() {
    use nai_studio::{
        db::StudioDb,
        gateway::FakeNovelAiGateway,
        vibe::{count_uncached_vibes, encode_or_get_cached_vibe, is_vibe_cached},
    };

    let db = StudioDb::in_memory().unwrap();
    let gateway = FakeNovelAiGateway::default();
    let model = ModelId::V45Full;
    let image = solid_b64(8, 8, [4, 42, 84, 255]);
    let mask = solid_b64(8, 8, [255, 255, 255, 255]);
    let wrap = |s: &str| format!("data:image/png;base64,{}\r\n{}", &s[..16], &s[16..]);
    let mut plain = make_vibe("plain", Some(image.clone()), 0.7, 0.6, None);
    plain.mask = Some(mask.clone());
    let mut wrapped = make_vibe("wrapped", Some(wrap(&image)), 0.7, 0.4, None);
    wrapped.mask = Some(wrap(&mask));
    let mut mixed = wrapped.clone();
    mixed.mask = plain.mask.clone();
    let first = GenerationRecipe {
        model,
        vibes: vec![plain, mixed],
        ..Default::default()
    };
    let second = GenerationRecipe {
        model,
        vibes: vec![wrapped],
        ..Default::default()
    };
    let batch = [first, second];
    let quote = || {
        estimate_batch_cost_with_cache(&batch, Some(&opus_account(None)), |v, m, _| {
            is_vibe_cached(&db, v, m)
        })
        .unwrap()
    };
    assert_eq!(
        count_uncached_vibes(&db, &batch[0].vibes, model).unwrap(),
        1
    );
    assert_eq!(quote().total_anlas, 2);
    gateway.set_vibe(Ok(EncodedVibePayload {
        model,
        params_sha256: String::new(),
        encoding: "encoded".into(),
    }));
    for vibe in batch.iter().flat_map(|r| &r.vibes) {
        encode_or_get_cached_vibe(&db, &gateway, VALID_TOKEN, vibe, model)
            .await
            .unwrap();
    }
    assert_eq!(gateway.calls().len(), 1);
    assert_eq!(quote().total_anlas, 0);
}

#[test]
fn vibe_batch_keeps_distinct_inputs_and_portable_mask_spelling() {
    let model = ModelId::V45Full;
    let mut plain = make_vibe("same-id", Some("AQIDBA==".into()), 0.7, 0.6, None);
    plain.mask = Some("BAUG".into());
    let mut wrapped = plain.clone();
    wrapped.mask = Some("BA\tUG".into());
    let portable = EncodedVibePayload {
        model,
        params_sha256: vibe_params_sha256(&wrapped),
        encoding: "portable".into(),
    };
    let recipe = |model, vibes| GenerationRecipe {
        model,
        vibes,
        ..Default::default()
    };
    let change = |mask: Option<&str>| VibeItem {
        mask: mask.map(str::to_owned),
        ..plain.clone()
    };
    let batch = [
        recipe(
            model,
            vec![VibeItem {
                encodings: vec![portable.clone()],
                ..wrapped.clone()
            }],
        ),
        recipe(
            model,
            vec![
                VibeItem {
                    encodings: vec![portable],
                    ..plain.clone()
                },
                wrapped,
            ],
        ),
        recipe(
            model,
            vec![change(None), change(Some("")), change(Some("BAUH"))],
        ),
        recipe(
            model,
            vec![
                VibeItem {
                    image_base64: Some("AQIDBQ==".into()),
                    ..plain.clone()
                },
                VibeItem {
                    information_extracted: 1.0,
                    ..plain.clone()
                },
            ],
        ),
        recipe(ModelId::V45Curated, vec![plain]),
    ];
    let account = opus_account(None);
    assert_eq!(
        estimate_recipe_cost(&batch[0], Some(&account))
            .unwrap()
            .total_anlas,
        0
    );
    assert_eq!(
        estimate_batch_cost(&batch, Some(&account))
            .unwrap()
            .total_anlas,
        14
    );
}
