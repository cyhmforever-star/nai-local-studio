use super::*;
use crate::{
    domain::{
        CharacterPosition, CharacterPrompt, EffortMode, Img2Img, PreciseRefType, PreciseReference,
        QualityTags, UcPreset, VibeItem,
    },
    gateway::{FakeNovelAiGateway, GatewayCall, NovelAiGateway},
    metadata::{embed_png_text_chunks, embed_stealth_pngcomp, extract_raw_metadata},
    pricing::verify_guardrail_confirmation,
    retouch::Selection,
    StudioError,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use image::{ImageFormat, Rgba, RgbaImage};
use serde_json::json;
use std::io::Cursor;
use uuid::Uuid;

fn png(w: u32, h: u32, red: u8) -> Vec<u8> {
    let image = RgbaImage::from_pixel(w, h, Rgba([red, 160, 230, 255]));
    let mut out = Cursor::new(Vec::new());
    image.write_to(&mut out, ImageFormat::Png).unwrap();
    out.into_inner()
}

fn payload(value: &Value) -> Vec<u8> {
    STANDARD.decode(value.as_str().unwrap()).unwrap()
}

fn draft(tool: RetouchTool) -> RetouchDraft {
    RetouchDraft {
        request_id: Uuid::new_v4().to_string(),
        source_id: "fixture-only".into(),
        tool,
        prompt: "star hairclip".into(),
        negative_prompt: "large hairclip".into(),
        strength: 0.8,
        count: if tool == RetouchTool::Variation { 3 } else { 1 },
        emotion: "happy".into(),
        defry: 2,
        scale: 4,
        sketch: false,
        selection: is_local(tool).then_some(Selection {
            width: 512,
            height: 512,
            paint: (16..48).map(|row| [row * 512 + 16, 32]).collect(),
            protect: vec![],
        }),
        blend: false,
        seed: Some(71),
    }
}

fn recipe(model: ModelId) -> GenerationRecipe {
    GenerationRecipe {
        model,
        effort: EffortMode::High,
        prompt: "archived source".into(),
        negative_prompt: "noise".into(),
        seed: Some(91),
        quality_tags: QualityTags::None,
        uc_preset: UcPreset::None,
        negative_verbatim: true,
        ..Default::default()
    }
}

#[test]
fn inpaint_prices_and_sends_the_same_model_mask_and_strength() {
    let source = png(512, 512, 0);
    let mut edit = draft(RetouchTool::Inpaint);
    edit.strength = 1.;
    for (model, actual, price) in [
        (ModelId::V5Full, ModelId::V5Full, 8),
        (ModelId::V5FullMedium, ModelId::V5FullMedium, 4),
        (ModelId::V5Curated, ModelId::V45Curated, 5),
        (ModelId::V45Curated, ModelId::V45Curated, 5),
        (ModelId::V45Full, ModelId::V45Full, 5),
    ] {
        let source_recipe = recipe(model);
        let quote = estimate(&edit, &source, Some(&source_recipe), Uuid::nil()).unwrap();
        assert_eq!(quote.total_anlas, price);
        assert!(quote.line_items[0].label.contains(actual.as_str()));
        if model == ModelId::V5Curated {
            assert!(quote.line_items[0].label.contains("V4.5 Curated"));
        }
        let result = prepare(&edit, &source, Some(&source_recipe)).unwrap();
        assert_eq!(result.effective_model, actual);
        assert_eq!(result.request.endpoint, RetouchEndpoint::Generate);
        let body = result.request.body;
        assert_eq!(body["action"], "infill");
        assert_eq!(body["model"], format!("{}-inpainting", actual.as_str()));
        let p = &body["parameters"];
        assert_eq!(p["add_original_image"], false);
        assert_eq!(p["inpaintImg2ImgStrength"], 1);
        assert_eq!(
            p["img2img"],
            json!({
                "strength": 1, "extra_noise_seed": 70, "noise": 0, "color_correct": false
            })
        );
        assert!(p.get("strength").is_none());
        assert_eq!(p.get("straight_alpha").is_some(), actual.is_v5());
        assert_eq!(p["n_samples"], 1);
        assert_eq!(
            (p["width"].as_u64(), p["height"].as_u64()),
            (Some(512), Some(512))
        );
        let mask = image::load_from_memory(&payload(&p["mask"]))
            .unwrap()
            .into_luma8();
        assert_eq!(mask.dimensions(), (512, 512));
        assert_eq!(mask.get_pixel(24, 24)[0], 255);
        assert_eq!(mask.get_pixel(80, 80)[0], 0);
    }
}

#[test]
fn focus_projects_only_the_cropped_wire_coordinates_and_bills_the_working_size() {
    let source = png(512, 512, 5);
    let mut old = recipe(ModelId::V5Full);
    old.use_coords = true;
    let point = CharacterPosition { x: 0.125, y: 0.125 };
    old.characters.push(CharacterPrompt {
        prompt: "girl".into(),
        uc: "hat".into(),
        source_card: Some(crate::domain::LibrarySource {
            id: "private-card-id".into(),
            name: "private-card-name".into(),
        }),
        outfit: None,
        enabled: true,
        position: Some(point),
    });
    let edit = draft(RetouchTool::Focus);
    let quote = estimate(&edit, &source, Some(&old), Uuid::nil()).unwrap();
    assert_eq!(quote.total_anlas, 21);
    assert!(quote.line_items[0].label.contains("1024×1024"));
    let result = prepare(&edit, &source, Some(&old)).unwrap();
    let p = &result.request.body["parameters"];
    assert_eq!(p["width"], 1024);
    assert_eq!(p["height"], 1024);
    assert_eq!(result.resolved.characters[0].position, Some(point));
    assert_eq!(result.recipe.characters[0].position, Some(point));
    assert!(result.resolved.characters[0].source_card.is_none());
    assert!(!result.request.body.to_string().contains("private-card-"));
    let center = json!({"x":0.5,"y":0.5});
    assert_eq!(p["characterPrompts"][0]["center"], center);
    for key in ["v4_prompt", "v4_negative_prompt"] {
        assert_eq!(p[key]["caption"]["char_captions"][0]["centers"][0], center);
    }
    let director = prepare(&draft(RetouchTool::Cleanup), &source, Some(&old)).unwrap();
    assert!(director.resolved.characters[0].source_card.is_none());
    assert!(!director.request.body.to_string().contains("private-card-"));
}

#[test]
fn resolved_character_text_is_not_normalized_again_and_raw_inputs_still_resolve() {
    let source = png(128, 128, 3);
    let scope = Uuid::new_v4();
    let edit = draft(RetouchTool::Variation);
    let mut old = recipe(ModelId::V5Full);
    old.characters.push(CharacterPrompt {
        prompt: "girl, poster reading 1girl, 1boy".into(),
        uc: "hat".into(),
        enabled: true,
        source_card: None,
        outfit: None,
        position: Some(CharacterPosition { x: 0.3, y: 0.5 }),
    });
    let preserved = prepare_with_resolved(&edit, &source, Some(&old), true).unwrap();
    assert_eq!(preserved.resolved.characters, old.characters);
    old.characters[0].source_card = Some(crate::domain::LibrarySource {
        id: "private-card-id".into(),
        name: "private-card-name".into(),
    });
    let replay = prepare_with_resolved(&edit, &source, Some(&old), true).unwrap();
    assert_eq!(replay.resolved.characters, preserved.resolved.characters);
    assert!(!replay.request.body.to_string().contains("private-card-"));
    assert_eq!(
        preserved.request.body["parameters"]["v4_prompt"]["caption"]["char_captions"][0]
            ["char_caption"],
        old.characters[0].prompt,
    );
    let raw = prepare(&edit, &source, Some(&old)).unwrap();
    assert_eq!(
        raw.resolved.characters[0].prompt,
        "girl, poster reading girl, boy"
    );
    let left = estimate_with_resolved(&edit, &source, Some(&old), true, scope).unwrap();
    let right = estimate_with_resolved(&edit, &source, Some(&old), false, scope).unwrap();
    assert_eq!(left.total_anlas, right.total_anlas);
    assert_ne!(left.allow_paid_spend_token, right.allow_paid_spend_token);

    old.quality_tags = QualityTags::Standard;
    old.uc_preset = UcPreset::Heavy;
    old.negative_verbatim = false;
    let raw = prepare(&edit, &source, Some(&old)).unwrap();
    assert!(raw.resolved.prompt.contains("masterpiece"));
    assert!(raw.resolved.negative_prompt.contains("lowres"));
    assert!(raw
        .resolved
        .negative_prompt
        .ends_with(&edit.negative_prompt));
}

#[test]
fn curated_inpaint_fallback_never_drops_extra_characters() {
    let source = png(512, 512, 3);
    let mut old = recipe(ModelId::V5Curated);
    old.characters = vec![
        CharacterPrompt {
            prompt: "traveler".into(),
            uc: String::new(),
            enabled: true,
            source_card: None,
            outfit: None,
            position: None,
        };
        7
    ];
    for tool in [RetouchTool::Inpaint, RetouchTool::Focus] {
        let edit = draft(tool);
        let error = estimate(&edit, &source, Some(&old), Uuid::nil()).unwrap_err();
        assert!(error.to_string().contains("V4.5 Curated"));
        assert!(prepare(&edit, &source, Some(&old)).is_err());
    }
    assert!(estimate(
        &draft(RetouchTool::Variation),
        &source,
        Some(&old),
        Uuid::nil()
    )
    .is_ok());
}

#[test]
fn img2img_enhance_and_variations_use_one_paid_request_without_old_conditioning() {
    let source = png(128, 188, 70);
    let mut old = recipe(ModelId::V5Full);
    old.img2img = Some(Img2Img {
        image_base64: "private-source".into(),
        strength: 0.5,
        noise: 0.1,
    });
    old.precise_references.push(PreciseReference {
        image_base64: "private-reference".into(),
        kind: PreciseRefType::Character,
        strength: 1.,
        fidelity: 1.,
        prefer_same_outfit: true,
        enabled: true,
    });
    old.vibes.push(VibeItem {
        name: "private-vibe".into(),
        id: "fixture".into(),
        image_base64: Some("private-image".into()),
        thumbnail: Some("private-thumb".into()),
        information_extracted: 1.,
        strength: 1.,
        mask: None,
        encodings: vec![],
        enabled: true,
    });
    old.snippet_ids.push("private-snippet".into());
    for tool in [RetouchTool::Enhance, RetouchTool::Variation] {
        let mut edit = draft(tool);
        edit.prompt = "smile text: 星星".into();
        edit.strength = 0.4;
        let quote = estimate(&edit, &source, Some(&old), Uuid::nil()).unwrap();
        assert_eq!(quote.total_anlas, 2 * u64::from(edit.count));
        let result = prepare(&edit, &source, Some(&old)).unwrap();
        assert_eq!(result.request.endpoint, RetouchEndpoint::Generate);
        let body = result.request.body;
        let p = &body["parameters"];
        assert_eq!(body["action"], "img2img");
        assert_eq!(p["width"], 128);
        assert_eq!(p["height"], 192);
        assert_eq!(p["strength"], 0.4);
        assert_eq!(p["n_samples"], edit.count);
        assert_eq!(p["extra_noise_seed"], 70);
        assert_eq!(p["color_correct"], false);
        assert!(p.get("mask").is_none());
        assert_eq!(p["v4_prompt"]["caption"]["base_caption"], body["input"]);
        assert_eq!(body["input"], result.resolved.prompt);
        assert!(!body.to_string().contains("private-"));
        assert!(!serde_json::to_string(&result.recipe)
            .unwrap()
            .contains("private-"));
        if tool == RetouchTool::Enhance {
            assert_eq!(p["noise"], 0);
            assert_eq!(body["input"], "smile, -2::upscaled, blurry::, text: 星星");
            edit.prompt = result.resolved.prompt;
            let next = prepare(&edit, &source, Some(&old)).unwrap();
            assert_eq!(next.resolved.prompt, edit.prompt);
        } else {
            assert_eq!(p["noise"], 0.1);
            assert_eq!(body["input"], edit.prompt);
            assert!(valid_count(&edit, 3));
            assert!(!valid_count(&edit, 2));
        }
    }
}

#[test]
fn all_director_tools_include_only_their_own_parameters() {
    let source = png(832, 1216, 81);
    let old = recipe(ModelId::V45Full);
    for (tool, kind) in [
        (RetouchTool::Emotion, "emotion"),
        (RetouchTool::Cleanup, "declutter"),
        (RetouchTool::Background, "bg-removal"),
        (RetouchTool::LineArt, "lineart"),
        (RetouchTool::LineArt, "sketch"),
        (RetouchTool::Colorize, "colorize"),
    ] {
        let mut edit = draft(tool);
        edit.sketch = kind == "sketch";
        let quote = estimate(&edit, &source, Some(&old), Uuid::nil()).unwrap();
        assert_eq!(
            quote.total_anlas,
            if tool == RetouchTool::Background {
                65
            } else {
                20
            }
        );
        let result = prepare(&edit, &source, Some(&old)).unwrap();
        assert_eq!(result.request.endpoint, RetouchEndpoint::Augment);
        let body = result.request.body;
        assert_eq!(body["req_type"], kind);
        assert_eq!(body["width"], 832);
        assert_eq!(body["height"], 1216);
        assert_eq!(body["use_new_shared_trial"], true);
        assert!(body["image"].is_string());
        for key in [
            "input",
            "model",
            "negative_prompt",
            "strength",
            "seed",
            "mask",
            "scale",
            "parameters",
        ] {
            assert!(body.get(key).is_none(), "{kind}: unexpected {key}");
        }
        if matches!(tool, RetouchTool::Emotion | RetouchTool::Colorize) {
            assert_eq!(body["defry"], 2);
            assert_eq!(
                body["prompt"],
                if tool == RetouchTool::Emotion {
                    "happy;;star hairclip"
                } else {
                    "star hairclip"
                }
            );
        } else {
            assert!(body.get("prompt").is_none());
            assert!(body.get("defry").is_none());
        }
        assert_eq!(result.resolved.prompt, old.prompt);
        assert_eq!(result.resolved.seed, 91);
        if tool == RetouchTool::Background {
            assert!(!valid_count(&edit, 0));
            assert!(valid_count(&edit, 2));
            assert!(valid_count(&edit, 3));
        }
    }
}

#[test]
fn standalone_upscale_keeps_source_size_and_strips_hidden_content() {
    let mut image = RgbaImage::from_pixel(73, 91, Rgba([40, 55, 65, 255]));
    image.put_pixel(8, 12, Rgba([45, 35, 25, 0]));
    let png = embed_stealth_pngcomp(&image, r#"{"Comment":"private payload"}"#).unwrap();
    let png = embed_png_text_chunks(&png, &[("Comment", "private metadata")]).unwrap();
    assert!(extract_raw_metadata(&png).is_ok());
    let edit = draft(RetouchTool::Upscale);
    let result = prepare(&edit, &png, None).unwrap();
    assert_eq!(result.request.endpoint, RetouchEndpoint::Upscale);
    let body = result.request.body;
    assert_eq!(body.as_object().unwrap().len(), 3);
    assert_eq!(body["model"], "nai-diffusion-5-curated");
    assert_eq!(body["declared_blur_sigma"], 0);
    let uploaded = payload(&body["image"]);
    assert!(extract_raw_metadata(&uploaded).is_err());
    let uploaded = image::load_from_memory(&uploaded).unwrap().into_rgba8();
    assert_eq!(uploaded.dimensions(), (73, 91));
    assert_eq!(uploaded.get_pixel(8, 12).0, [0; 4]);
    let quote = estimate(&edit, &png, None, Uuid::nil()).unwrap();
    assert_eq!(quote.total_anlas, 1);
    assert!(quote.line_items[0].label.contains("V5 Curated"));
    assert!(quote.line_items[0].label.contains("73×91"));
}

#[test]
fn guard_binds_source_pixels_recipe_selection_and_user_intent_at_equal_prices() {
    let source = png(512, 512, 99);
    let other = png(512, 512, 98);
    let scope = Uuid::new_v4();
    let old = recipe(ModelId::V45Full);
    let edit = draft(RetouchTool::Inpaint);
    let quote = estimate(&edit, &source, Some(&old), scope).unwrap();
    assert_eq!(quote, estimate(&edit, &source, Some(&old), scope).unwrap());
    let token = quote.allow_paid_spend_token.as_deref();
    verify_guardrail_confirmation(true, &quote, token).unwrap();
    assert!(verify_guardrail_confirmation(true, &quote, None).is_err());
    let mut changes = vec![
        estimate(&edit, &other, Some(&old), scope).unwrap(),
        estimate(&edit, &source, Some(&old), Uuid::new_v4()).unwrap(),
        estimate(
            &edit,
            &source,
            Some(&GenerationRecipe {
                scale: 5.5,
                ..old.clone()
            }),
            scope,
        )
        .unwrap(),
    ];
    for mut changed in [
        RetouchDraft {
            blend: true,
            ..edit.clone()
        },
        RetouchDraft {
            prompt: "new".into(),
            ..edit.clone()
        },
        RetouchDraft {
            seed: Some(72),
            ..edit.clone()
        },
        RetouchDraft {
            request_id: Uuid::new_v4().to_string(),
            ..edit.clone()
        },
        edit.clone(),
    ] {
        if changed == edit {
            changed
                .selection
                .as_mut()
                .unwrap()
                .protect
                .push([16 * 512 + 19, 3]);
        }
        changes.push(estimate(&changed, &source, Some(&old), scope).unwrap());
    }
    for changed in changes {
        assert_eq!(changed.total_anlas, quote.total_anlas);
        assert!(matches!(
            verify_guardrail_confirmation(true, &changed, token),
            Err(StudioError::GuardrailConfirmationRequired(_))
        ));
    }
}

#[test]
fn invalid_edits_fail_before_payment_or_generation() {
    use RetouchTool::*;
    let source = png(512, 512, 91);
    let edit = draft(Inpaint);
    let region = edit.selection.clone().unwrap();
    for bad in [
        RetouchDraft {
            selection: None,
            ..edit.clone()
        },
        RetouchDraft {
            selection: Some(Selection {
                paint: vec![],
                ..region.clone()
            }),
            ..edit.clone()
        },
        RetouchDraft {
            selection: Some(Selection {
                height: 511,
                ..region.clone()
            }),
            ..edit.clone()
        },
        RetouchDraft {
            selection: Some(Selection {
                protect: region.paint.clone(),
                ..region
            }),
            ..edit.clone()
        },
        RetouchDraft {
            strength: 0.,
            ..edit.clone()
        },
        RetouchDraft {
            strength: 1.,
            ..draft(Enhance)
        },
        RetouchDraft {
            strength: f64::NAN,
            ..draft(Variation)
        },
        RetouchDraft {
            count: 0,
            ..draft(Variation)
        },
        RetouchDraft {
            count: 5,
            ..draft(Variation)
        },
        RetouchDraft {
            count: 2,
            ..draft(Cleanup)
        },
        RetouchDraft {
            scale: 2,
            ..draft(Upscale)
        },
        RetouchDraft {
            seed: Some(10_000_000_000),
            ..draft(Focus)
        },
        RetouchDraft {
            emotion: "happy;;override".into(),
            ..draft(Emotion)
        },
        RetouchDraft {
            defry: 6,
            ..draft(Colorize)
        },
        RetouchDraft {
            blend: true,
            ..draft(Background)
        },
        RetouchDraft {
            tool: Emotion,
            ..edit
        },
    ] {
        assert!(estimate(&bad, &source, None, Uuid::nil()).is_err());
        assert!(prepare(&bad, &source, None).is_err());
    }
}

#[tokio::test]
async fn fake_gateway_tracks_only_the_request_and_requires_a_fixture() {
    let gateway = FakeNovelAiGateway::default();
    let edit = draft(RetouchTool::Upscale);
    let source = png(64, 64, 4);
    let request = prepare(&edit, &source, None).unwrap().request;
    assert_eq!(
        gateway.retouch_image("fixture", request.clone()).await,
        Err(StudioError::MissingFixture("retouch_image"))
    );
    gateway.clear_calls();
    gateway.set_retouch(Err(StudioError::InsufficientAnlas));
    gateway.push_retouch(Ok(RetouchResponse {
        artifact: GeneratedArtifact {
            images: vec![source],
        },
        roles: vec!["成图".to_owned()],
        interrupted: false,
    }));
    let response = gateway
        .retouch_image("fixture", request.clone())
        .await
        .unwrap();
    assert_eq!(response.roles, ["成图"]);
    assert_eq!(
        gateway.calls(),
        [GatewayCall::RetouchImage {
            request: request.clone()
        }]
    );
    assert_eq!(
        gateway.retouch_image("fixture", request).await,
        Err(StudioError::InsufficientAnlas)
    );
    assert_eq!(gateway.calls().len(), 2);
}
